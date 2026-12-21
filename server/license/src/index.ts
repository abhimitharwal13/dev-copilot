/**
 * Dev Copilot license server (Cloudflare Worker + D1).
 *
 * The app asks for a key here, Abhi approves it on /admin, and the Worker signs a `DCK1.` key with
 * the same Ed25519 key that scripts/license/keygen.mjs uses, so the app checks it offline exactly as
 * before. The app also calls /v1/check on launch and every few hours, so a key revoked here stops
 * working on every computer, not just in the next build.
 *
 * Public API (called by the app):
 *   POST /v1/requests            { name, contact?, note?, machine, platform? } -> { id, token, status: 'pending' }
 *                                (or { status: 'approved', key } when this computer already has a working key)
 *   GET  /v1/requests/:id        Authorization: Bearer <token>              -> { status, key? }
 *   POST /v1/check               { key, machine }                           -> { status: valid|revoked|expired|invalid }
 *   POST /v1/report              { key, machine, reason }                   tamper report: revokes the key
 * Admin API (Authorization: Bearer <ADMIN_TOKEN>), used by the /admin page:
 *   GET  /v1/admin/requests?status=pending|approved|rejected|all
 *   POST /v1/admin/requests/:id/approve { days?, name?, replace? }
 *   POST /v1/admin/requests/:id/reject
 *   GET  /v1/admin/keys
 *   POST /v1/admin/keys/:id/revoke      { reason? }
 *   POST /v1/admin/issue                { to, machine, days?, replace? }
 *   GET  /v1/admin/events
 */
import { ADMIN_HTML } from './admin'

// Just the D1 surface this Worker uses, so it needs no type packages.
interface D1Result<T> {
  results: T[]
  meta: { changes: number }
}
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>
  run(): Promise<D1Result<unknown>>
}
interface D1Database {
  prepare(sql: string): D1Prepared
  batch(statements: D1Prepared[]): Promise<D1Result<unknown>[]>
}

export interface Env {
  DB: D1Database
  LICENSE_PUBLIC_KEY: string
  LICENSE_PRIVATE_KEY: string
  ADMIN_TOKEN: string
  NOTIFY_URL?: string
}

interface KeyRow {
  id: string
  to_name: string
  machine: string
  issued_at: number
  expires_at: number | null
  key: string
  request_id: string | null
  revoked_at: number | null
  revoke_reason: string | null
  last_seen_at: number | null
  last_seen_ip: string | null
}
interface RequestRow {
  id: string
  token_hash: string
  name: string
  contact: string | null
  note: string | null
  machine: string
  platform: string | null
  ip: string | null
  status: 'pending' | 'approved' | 'rejected'
  created_at: number
  decided_at: number | null
  key_id: string | null
}

// ---------- small helpers ----------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' }

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } })
}

const now = (): number => Math.floor(Date.now() / 1000)
const enc = new TextEncoder()

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  let s = ''
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}
function pemBody(pem: string): Uint8Array<ArrayBuffer> {
  const s = atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}
function randomId(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes))
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}
async function sha256(text: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)))
}

/** Compares two strings without leaking where they differ. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)])
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.min(x.length, y.length); i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i)
  return diff === 0
}

/** Same rules as normalizeMachineCode() in the app. Throws on anything that is not a machine code. */
export function normalizeMachineCode(code: unknown): string {
  const clean = String(code ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(clean)) throw new HttpError(400, 'That is not a machine code (XXXX-XXXX-XXXX-XXXX).')
  return clean.match(/.{4}/g)!.join('-')
}

function text(value: unknown, max: number, field: string, required = false): string | null {
  const s = typeof value === 'string' ? value.trim().replace(/[\u0000-\u001f\u007f]/g, ' ') : ''
  if (!s) {
    if (required) throw new HttpError(400, `Please fill in ${field}.`)
    return null
  }
  return s.slice(0, max)
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = (await request.json()) as unknown
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function log(env: Env, kind: string, keyId: string | null, machine: string | null, detail?: string): Promise<void> {
  await env.DB.prepare('INSERT INTO events (at, kind, key_id, machine, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(now(), kind, keyId, machine, detail ?? null)
    .run()
}

// ---------- keys ----------

interface Payload {
  v: 1
  id: string
  to: string
  m: string
  iat: number
  exp?: number
}

let signingKey: Promise<CryptoKey> | null = null
let verifyKey: Promise<CryptoKey> | null = null

async function signKey(env: Env, payload: Payload): Promise<string> {
  signingKey ??= crypto.subtle.importKey('pkcs8', pemBody(env.LICENSE_PRIVATE_KEY), { name: 'Ed25519' }, false, ['sign'])
  const encoded = b64url(enc.encode(JSON.stringify(payload)))
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, await signingKey, enc.encode(`DCK1.${encoded}`))
  return `DCK1.${encoded}.${b64url(sig)}`
}

/** The key's payload when its signature is good, otherwise null. */
async function readKey(env: Env, key: unknown): Promise<Payload | null> {
  if (typeof key !== 'string') return null
  const parts = key.replace(/\s+/g, '').split('.')
  if (parts.length !== 3 || parts[0] !== 'DCK1') return null
  verifyKey ??= crypto.subtle.importKey('spki', pemBody(env.LICENSE_PUBLIC_KEY), { name: 'Ed25519' }, false, ['verify'])
  try {
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, await verifyKey, fromB64url(parts[2]), enc.encode(`DCK1.${parts[1]}`))
    if (!ok) return null
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1]))) as Payload
    return payload.v === 1 && typeof payload.id === 'string' && typeof payload.m === 'string' ? payload : null
  } catch {
    return null
  }
}

/** Signs and stores a key. Refuses when the computer already has a working key, unless `replace`. */
async function issueKey(
  env: Env,
  opts: { to: string; machine: string; days?: number; requestId?: string; replace?: boolean }
): Promise<KeyRow> {
  const live = await env.DB.prepare('SELECT * FROM keys WHERE machine = ? AND revoked_at IS NULL').bind(opts.machine).first<KeyRow>()
  if (live && !opts.replace) {
    throw new HttpError(409, `Computer ${opts.machine} already has key ${live.id} (issued to ${live.to_name}). Revoke it first, or approve with "replace".`)
  }
  const iat = now()
  const payload: Payload = { v: 1, id: randomId(6), to: opts.to, m: opts.machine, iat }
  if (opts.days && opts.days > 0) payload.exp = iat + Math.round(opts.days * 86400)
  const key = await signKey(env, payload)
  const statements = []
  if (live) {
    statements.push(env.DB.prepare('UPDATE keys SET revoked_at = ?, revoke_reason = ? WHERE id = ?').bind(iat, `replaced by ${payload.id}`, live.id))
  }
  statements.push(
    env.DB.prepare('INSERT INTO keys (id, to_name, machine, issued_at, expires_at, key, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
      payload.id,
      payload.to,
      payload.m,
      iat,
      payload.exp ?? null,
      key,
      opts.requestId ?? null
    )
  )
  await env.DB.batch(statements)
  await log(env, 'issued', payload.id, payload.m, `${payload.to}${payload.exp ? `, ${opts.days} days` : ''}${live ? `, replaced ${live.id}` : ''}`)
  return (await env.DB.prepare('SELECT * FROM keys WHERE id = ?').bind(payload.id).first<KeyRow>())!
}

async function revokeKey(env: Env, id: string, reason: string): Promise<boolean> {
  const r = await env.DB.prepare('UPDATE keys SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL').bind(now(), reason, id).run()
  if (r.meta.changes) await log(env, 'revoked', id, null, reason)
  return r.meta.changes > 0
}

async function notify(env: Env, message: string): Promise<void> {
  if (!env.NOTIFY_URL) return
  const discordOrSlack = /discord(app)?\.com\/api\/webhooks|hooks\.slack\.com/.test(env.NOTIFY_URL)
  await fetch(env.NOTIFY_URL, {
    method: 'POST',
    headers: { 'content-type': discordOrSlack ? 'application/json' : 'text/plain' },
    body: discordOrSlack ? JSON.stringify({ content: message, text: message }) : message
  }).catch(() => undefined)
}

// ---------- public API ----------

const MAX_REQUESTS_PER_IP_PER_HOUR = 5
const MAX_PENDING = 200

async function createRequest(env: Env, request: Request, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  const data = await body(request)
  const machine = normalizeMachineCode(data.machine)
  const name = text(data.name, 80, 'your name', true)!
  const contact = text(data.contact, 120, 'contact')
  const note = text(data.note, 500, 'note')
  const platform = text(data.platform, 20, 'platform')
  const ip = request.headers.get('cf-connecting-ip')

  // This computer already has a working key (the app's data was wiped, or the OS reinstalled): hand the
  // same key back. Safe, because a key only works on the computer it names.
  const live = await env.DB.prepare('SELECT id, key FROM keys WHERE machine = ? AND revoked_at IS NULL').bind(machine).first<{ id: string; key: string }>()
  if (live) {
    await log(env, 'resent', live.id, machine, name)
    return json({ status: 'approved', key: live.key })
  }
  if (ip) {
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM requests WHERE ip = ? AND created_at > ?').bind(ip, now() - 3600).first<{ n: number }>()
    if ((recent?.n ?? 0) >= MAX_REQUESTS_PER_IP_PER_HOUR) throw new HttpError(429, 'Too many requests from this network. Try again in an hour.')
  }

  const token = randomId(24)
  const tokenHash = await sha256(token)
  const pending = await env.DB.prepare("SELECT id FROM requests WHERE machine = ? AND status = 'pending'").bind(machine).first<{ id: string }>()
  let id: string
  if (pending) {
    // Asked again from the same computer (e.g. after a reinstall): refresh the open request and hand out a new token.
    id = pending.id
    await env.DB.prepare('UPDATE requests SET token_hash = ?, name = ?, contact = ?, note = ?, platform = ?, ip = ? WHERE id = ?')
      .bind(tokenHash, name, contact, note, platform, ip, id)
      .run()
  } else {
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending'").first<{ n: number }>()
    if ((open?.n ?? 0) >= MAX_PENDING) throw new HttpError(503, 'Too many requests are waiting. Ask Abhi directly.')
    id = randomId(8)
    await env.DB.prepare(
      'INSERT INTO requests (id, token_hash, name, contact, note, machine, platform, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(id, tokenHash, name, contact, note, machine, platform, ip, now())
      .run()
    await log(env, 'requested', null, machine, `${name}${contact ? ` (${contact})` : ''}`)
    ctx.waitUntil(notify(env, `Dev Copilot: ${name}${contact ? ` (${contact})` : ''} asked for a key for ${machine}. Approve at ${new URL('/admin', request.url)}`))
  }
  return json({ id, token, status: 'pending' }, 201)
}

async function requestStatus(env: Env, request: Request, id: string): Promise<Response> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
  const row = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<RequestRow>()
  if (!row || !token || !(await sameSecret(await sha256(token), row.token_hash))) throw new HttpError(404, 'No such request.')
  if (row.status !== 'approved' || !row.key_id) return json({ status: row.status })
  const key = await env.DB.prepare('SELECT key, revoked_at FROM keys WHERE id = ?').bind(row.key_id).first<{ key: string; revoked_at: number | null }>()
  if (!key || key.revoked_at) return json({ status: 'rejected' })
  return json({ status: 'approved', key: key.key })
}

async function checkKey(env: Env, request: Request): Promise<Response> {
  const data = await body(request)
  const payload = await readKey(env, data.key)
  if (!payload) return json({ status: 'invalid', message: 'This license key is not valid.' })
  let machine: string
  try {
    machine = normalizeMachineCode(data.machine)
  } catch {
    return json({ status: 'invalid', message: 'This license key is not valid.' })
  }
  if (normalizeMachineCode(payload.m) !== machine) {
    await log(env, 'wrong-machine', payload.id, machine)
    return json({ status: 'invalid', message: 'This key was issued for a different computer.' })
  }
  let row = await env.DB.prepare('SELECT * FROM keys WHERE id = ?').bind(payload.id).first<KeyRow>()
  if (!row) {
    // A key made offline with keygen.mjs: genuine (the signature checked out), so start tracking it here.
    await env.DB.prepare('INSERT OR IGNORE INTO keys (id, to_name, machine, issued_at, expires_at, key) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(payload.id, payload.to, payload.m, payload.iat, payload.exp ?? null, String(data.key).replace(/\s+/g, ''))
      .run()
      .catch(() => undefined) // another live key for this machine: the insert fails, the key stays unknown and is refused below
    await log(env, 'adopted', payload.id, payload.m, payload.to)
    row = await env.DB.prepare('SELECT * FROM keys WHERE id = ?').bind(payload.id).first<KeyRow>()
    if (!row) return json({ status: 'revoked', message: 'This computer already has another key.' })
  }
  await env.DB.prepare('UPDATE keys SET last_seen_at = ?, last_seen_ip = ? WHERE id = ?').bind(now(), request.headers.get('cf-connecting-ip'), row.id).run()
  if (row.revoked_at) return json({ status: 'revoked', message: 'This license key has been withdrawn.' })
  if (row.expires_at && now() > row.expires_at) return json({ status: 'expired', message: 'This license key has expired.' })
  return json({ status: 'valid' })
}

async function report(env: Env, request: Request): Promise<Response> {
  const data = await body(request)
  const payload = await readKey(env, data.key)
  const reason = text(data.reason, 200, 'reason') ?? 'tampering'
  if (!payload) return json({ ok: true })
  // Only the computer the key belongs to can report it, so a leaked key id can't be used to kill someone else's key.
  let machine = ''
  try {
    machine = normalizeMachineCode(data.machine)
  } catch {
    return json({ ok: true })
  }
  if (machine !== normalizeMachineCode(payload.m)) return json({ ok: true })
  await log(env, 'tamper', payload.id, machine, reason)
  await revokeKey(env, payload.id, `tamper: ${reason}`)
  return json({ ok: true })
}

// ---------- admin API ----------

async function requireAdmin(env: Env, request: Request): Promise<void> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) throw new HttpError(500, 'ADMIN_TOKEN is not set on the server (at least 16 characters).')
  if (!token || !(await sameSecret(token, env.ADMIN_TOKEN))) {
    await new Promise((r) => setTimeout(r, 400)) // slow down guessing
    throw new HttpError(401, 'Wrong admin password.')
  }
}

function days(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

async function admin(env: Env, request: Request, path: string[]): Promise<Response> {
  await requireAdmin(env, request)
  const [resource, id, action] = path
  const method = request.method

  if (resource === 'requests' && method === 'GET' && !id) {
    const status = new URL(request.url).searchParams.get('status') ?? 'pending'
    const sql =
      status === 'all'
        ? 'SELECT * FROM requests ORDER BY created_at DESC LIMIT 200'
        : 'SELECT * FROM requests WHERE status = ? ORDER BY created_at DESC LIMIT 200'
    const stmt = status === 'all' ? env.DB.prepare(sql) : env.DB.prepare(sql).bind(status)
    const { results } = await stmt.all<RequestRow>()
    // Show whether each computer already has a working key, so a duplicate is obvious before approving.
    const rows = await Promise.all(
      results.map(async ({ token_hash: _hidden, ...r }) => ({
        ...r,
        liveKey: await env.DB.prepare('SELECT id, to_name FROM keys WHERE machine = ? AND revoked_at IS NULL').bind(r.machine).first()
      }))
    )
    return json(rows)
  }
  if (resource === 'requests' && method === 'POST' && id && (action === 'approve' || action === 'reject')) {
    const row = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<RequestRow>()
    if (!row) throw new HttpError(404, 'No such request.')
    if (row.status !== 'pending') throw new HttpError(409, `This request was already ${row.status}.`)
    if (action === 'reject') {
      await env.DB.prepare("UPDATE requests SET status = 'rejected', decided_at = ? WHERE id = ?").bind(now(), id).run()
      await log(env, 'rejected', null, row.machine, row.name)
      return json({ ok: true })
    }
    const data = await body(request)
    const key = await issueKey(env, {
      to: text(data.name, 80, 'name') ?? row.name,
      machine: row.machine,
      days: days(data.days),
      requestId: row.id,
      replace: data.replace === true
    })
    await env.DB.prepare("UPDATE requests SET status = 'approved', decided_at = ?, key_id = ? WHERE id = ?").bind(now(), key.id, id).run()
    return json(key)
  }
  if (resource === 'keys' && method === 'GET' && !id) {
    const { results } = await env.DB.prepare('SELECT * FROM keys ORDER BY issued_at DESC LIMIT 500').all<KeyRow>()
    return json(results)
  }
  if (resource === 'keys' && method === 'POST' && id && action === 'revoke') {
    const data = await body(request)
    if (!(await revokeKey(env, id, text(data.reason, 200, 'reason') ?? 'revoked by Abhi'))) throw new HttpError(404, 'No working key with that id.')
    return json({ ok: true })
  }
  if (resource === 'issue' && method === 'POST') {
    const data = await body(request)
    const key = await issueKey(env, {
      to: text(data.to, 80, 'who the key is for', true)!,
      machine: normalizeMachineCode(data.machine),
      days: days(data.days),
      replace: data.replace === true
    })
    return json(key)
  }
  if (resource === 'events' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 200').all()
    return json(results)
  }
  throw new HttpError(404, 'Not found.')
}

// ---------- router ----------

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.split('/').filter(Boolean)
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET, POST' } })
      if (url.pathname === '/admin' || url.pathname === '/admin/') {
        return new Response(ADMIN_HTML, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
            'x-robots-tag': 'noindex',
            'referrer-policy': 'no-referrer'
          }
        })
      }
      if (path[0] !== 'v1') return new Response('Dev Copilot license server\n', { headers: { 'content-type': 'text/plain' } })
      const [, resource, id] = path
      if (resource === 'requests' && request.method === 'POST' && !id) return await createRequest(env, request, ctx)
      if (resource === 'requests' && request.method === 'GET' && id) return await requestStatus(env, request, id)
      if (resource === 'check' && request.method === 'POST') return await checkKey(env, request)
      if (resource === 'report' && request.method === 'POST') return await report(env, request)
      if (resource === 'admin') return await admin(env, request, path.slice(2))
      throw new HttpError(404, 'Not found.')
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status)
      console.error(err)
      return json({ error: 'Something went wrong on the license server.' }, 500)
    }
  }
}
