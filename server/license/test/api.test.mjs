// End-to-end test of the license server against a running Worker.
//
//   npx wrangler d1 execute dev-copilot-licenses --local --file=schema.sql
//   npx wrangler dev --port 8787          (with .dev.vars holding a throwaway key pair and ADMIN_TOKEN)
//   LICENSE_SERVER=http://localhost:8787 ADMIN_TOKEN=... PUBLIC_KEY_FILE=/path/public.pem npm test
import assert from 'node:assert/strict'
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const BASE = process.env.LICENSE_SERVER ?? 'http://localhost:8787'
const ADMIN = process.env.ADMIN_TOKEN ?? ''
const PUBLIC = process.env.PUBLIC_KEY_FILE ? readFileSync(process.env.PUBLIC_KEY_FILE, 'utf8') : null

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const machine = () => [...randomBytes(16)].map((b) => ALPHABET[b & 31]).join('').match(/.{4}/g).join('-')

async function call(path, { body, token, method } = {}) {
  const res = await fetch(BASE + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: res.status, data: await res.json().catch(() => ({})) }
}
const admin = (path, body) => call(`/v1/admin/${path}`, { body, token: ADMIN })

function verifyKey(key, expectMachine) {
  const [prefix, payload, sig] = key.split('.')
  assert.equal(prefix, 'DCK1')
  if (PUBLIC) assert.ok(verify(null, Buffer.from(`DCK1.${payload}`), createPublicKey(PUBLIC), Buffer.from(sig, 'base64url')), 'signature checks with node:crypto, like the app')
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString())
  assert.equal(data.m, expectMachine)
  return data
}

test('request, approve, poll, check, revoke', async () => {
  const m = machine()
  const req = await call('/v1/requests', { body: { name: 'Riya', contact: 'riya@example.com', machine: m.toLowerCase().replace(/-/g, ' '), platform: 'darwin' } })
  assert.equal(req.status, 201)
  assert.equal(req.data.status, 'pending')

  // The same computer asking again refreshes the request instead of making a second one.
  const again = await call('/v1/requests', { body: { name: 'Riya S', machine: m } })
  assert.equal(again.data.id, req.data.id)
  assert.equal((await call(`/v1/requests/${req.data.id}`, { token: req.data.token })).status, 404, 'old token no longer works')
  const token = again.data.token

  assert.equal((await call(`/v1/requests/${req.data.id}`, { token })).data.status, 'pending')
  assert.equal((await call(`/v1/requests/${req.data.id}`, { token: 'wrong' })).status, 404)

  const pending = await admin('requests?status=pending')
  const row = pending.data.find((r) => r.id === req.data.id)
  assert.ok(row && row.name === 'Riya S' && row.machine === m && !('token_hash' in row))

  const approved = await admin(`requests/${req.data.id}/approve`, { days: 30 })
  assert.equal(approved.status, 200)
  assert.ok(approved.data.expires_at > approved.data.issued_at)
  assert.equal((await admin(`requests/${req.data.id}/approve`, {})).status, 409, 'cannot approve twice')

  const polled = await call(`/v1/requests/${req.data.id}`, { token })
  assert.equal(polled.data.status, 'approved')
  const payload = verifyKey(polled.data.key, m)
  assert.equal(payload.to, 'Riya S')
  assert.ok(payload.exp)

  assert.equal((await call('/v1/check', { body: { key: polled.data.key, machine: m } })).data.status, 'valid')
  assert.equal((await call('/v1/check', { body: { key: polled.data.key, machine: machine() } })).data.status, 'invalid')
  assert.equal((await call('/v1/check', { body: { key: polled.data.key.slice(0, -4) + 'AAAA', machine: m } })).data.status, 'invalid')

  // Lost the key (app data wiped): asking again from the same computer hands back the same key.
  const resent = await call('/v1/requests', { body: { name: 'Riya', machine: m } })
  assert.equal(resent.status, 200)
  assert.equal(resent.data.key, polled.data.key)

  assert.equal((await admin(`keys/${payload.id}/revoke`, { reason: 'test' })).status, 200)
  assert.equal((await call('/v1/check', { body: { key: polled.data.key, machine: m } })).data.status, 'revoked')
  assert.equal((await call(`/v1/requests/${req.data.id}`, { token })).data.status, 'rejected', 'a revoked key is not handed out')

  // After a revoke, the computer can ask again, and needs approval again.
  const fresh = await call('/v1/requests', { body: { name: 'Riya', machine: m } })
  assert.equal(fresh.status, 201)
  assert.notEqual(fresh.data.id, req.data.id)
  assert.equal((await admin(`requests/${fresh.data.id}/reject`, {})).status, 200)
  assert.equal((await call(`/v1/requests/${fresh.data.id}`, { token: fresh.data.token })).data.status, 'rejected')
})

test('one working key per computer', async () => {
  const m = machine()
  const first = await admin('issue', { to: 'Dev', machine: m })
  assert.equal(first.status, 200)
  const second = await admin('issue', { to: 'Dev', machine: m })
  assert.equal(second.status, 409)
  const replaced = await admin('issue', { to: 'Dev', machine: m, replace: true })
  assert.equal(replaced.status, 200)
  const keys = (await admin('keys')).data.filter((k) => k.machine === m)
  assert.equal(keys.filter((k) => !k.revoked_at).length, 1)
  assert.match(keys.find((k) => k.id === first.data.id).revoke_reason, /replaced/)
  assert.equal((await call('/v1/check', { body: { key: first.data.key, machine: m } })).data.status, 'revoked')
})

test('a tamper report from the key’s own computer revokes it everywhere', async () => {
  const m = machine()
  const k = (await admin('issue', { to: 'T', machine: m })).data
  await call('/v1/report', { body: { key: k.key, machine: machine(), reason: 'someone else' } })
  assert.equal((await call('/v1/check', { body: { key: k.key, machine: m } })).data.status, 'valid', 'another computer cannot kill it')
  await call('/v1/report', { body: { key: k.key, machine: m, reason: 'DevTools opened' } })
  assert.equal((await call('/v1/check', { body: { key: k.key, machine: m } })).data.status, 'revoked')
  const events = (await admin('events')).data
  assert.ok(events.some((e) => e.kind === 'tamper' && e.key_id === k.id))
})

test('admin needs the password; bad input is refused', async () => {
  assert.equal((await call('/v1/admin/keys', { token: 'nope-nope-nope-nope' })).status, 401)
  assert.equal((await call('/v1/admin/keys')).status, 401)
  assert.equal((await call('/v1/requests', { body: { name: 'x', machine: 'not a code' } })).status, 400)
  assert.equal((await call('/v1/requests', { body: { machine: machine() } })).status, 400)
  const page = await fetch(BASE + '/admin')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Dev Copilot licenses/)
})
