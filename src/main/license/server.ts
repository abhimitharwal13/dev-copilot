import { readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Talks to the license server (server/license, a Cloudflare Worker):
 * asks for a key, waits for Abhi to approve it, and re-checks the active key so a key revoked on
 * the server stops working everywhere. Every call has a timeout; a server that can't be reached
 * reads as 'offline', never as an error that stops the app.
 */
export type OnlineStatus = 'valid' | 'revoked' | 'expired' | 'invalid' | 'offline'

export interface RequestInput {
  name: string
  contact?: string
  note?: string
  machine: string
  platform?: string
}

export interface PendingRequest {
  id: string
  token: string
  name: string
}

type Fetch = typeof fetch

export class LicenseServer {
  constructor(
    readonly baseUrl: string,
    private readonly fetchImpl: Fetch = (...args) => fetch(...args),
    private readonly timeoutMs = 8000
  ) {}

  get configured(): boolean {
    return /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(this.baseUrl)
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await this.fetchImpl(this.baseUrl.replace(/\/+$/, '') + path, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(this.timeoutMs)
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return { status: res.status, data }
  }

  /** Sends a key request. Throws an Error with a message fit for the user. */
  async request(input: RequestInput): Promise<PendingRequest | { key: string }> {
    let r
    try {
      r = await this.call('/v1/requests', { method: 'POST', body: JSON.stringify(input) })
    } catch {
      throw new Error('Could not reach the license server. Check your internet connection and try again.')
    }
    // This computer already had a key (e.g. the app's data was wiped): the server hands it straight back.
    if (r.status === 200 && r.data.status === 'approved' && typeof r.data.key === 'string') return { key: r.data.key }
    if (r.status !== 201 || typeof r.data.id !== 'string' || typeof r.data.token !== 'string') {
      throw new Error(typeof r.data.error === 'string' ? r.data.error : 'The license server could not take the request. Try again later.')
    }
    return { id: r.data.id, token: r.data.token, name: input.name }
  }

  /** Where a request stands. 'unknown' means the server forgot it (or the token is wrong): ask again. */
  async poll(req: PendingRequest): Promise<{ status: 'pending' | 'approved' | 'rejected' | 'unknown' | 'offline'; key?: string }> {
    try {
      const r = await this.call(`/v1/requests/${encodeURIComponent(req.id)}`, { headers: { authorization: `Bearer ${req.token}` } })
      if (r.status === 404) return { status: 'unknown' }
      if (r.status !== 200) return { status: 'offline' }
      const status = r.data.status
      if (status === 'approved' && typeof r.data.key === 'string') return { status, key: r.data.key }
      if (status === 'pending' || status === 'rejected') return { status }
      return { status: 'offline' }
    } catch {
      return { status: 'offline' }
    }
  }

  /** Asks whether a key is still good. */
  async check(key: string, machine: string): Promise<{ status: OnlineStatus; message?: string }> {
    try {
      const r = await this.call('/v1/check', { method: 'POST', body: JSON.stringify({ key, machine }) })
      const status = r.data.status
      if (r.status === 200 && (status === 'valid' || status === 'revoked' || status === 'expired' || status === 'invalid')) {
        return { status, message: typeof r.data.message === 'string' ? r.data.message : undefined }
      }
      return { status: 'offline' }
    } catch {
      return { status: 'offline' }
    }
  }

  /** Reports a tamper lock-down so the server revokes the key everywhere. True once delivered. */
  async report(key: string, machine: string, reason: string): Promise<boolean> {
    try {
      const r = await this.call('/v1/report', { method: 'POST', body: JSON.stringify({ key, machine, reason }) })
      return r.status === 200
    } catch {
      return false
    }
  }
}

/** The open key request, kept on disk so closing the activation window doesn't lose it. */
export class PendingRequestStore {
  constructor(private readonly path: string) {}

  read(): PendingRequest | null {
    try {
      const d = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<PendingRequest>
      return typeof d.id === 'string' && typeof d.token === 'string' ? { id: d.id, token: d.token, name: String(d.name ?? '') } : null
    } catch {
      return null
    }
  }

  save(req: PendingRequest): void {
    writeFileSync(this.path, JSON.stringify(req, null, 2))
  }

  clear(): void {
    rmSync(this.path, { force: true })
  }
}

/** How long the app keeps working without reaching the license server. */
export const OFFLINE_GRACE_MS = 14 * 86400_000
/** How often a running app re-checks its key. */
export const RECHECK_MS = 6 * 3600_000
