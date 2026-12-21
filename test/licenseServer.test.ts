import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LicenseServer, PendingRequestStore } from '../src/main/license/server'

/** A fetch that answers from a table of path -> [status, body], and records what was sent. */
function fakeFetch(routes: Record<string, [number, unknown] | 'down'>) {
  const calls: { url: string; init?: RequestInit }[] = []
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    const route = routes[new URL(url).pathname]
    if (!route || route === 'down') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(route[1]), { status: route[0] })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('LicenseServer client', () => {
  it('is only on for https (or localhost) addresses', () => {
    expect(new LicenseServer('').configured).toBe(false)
    expect(new LicenseServer('http://example.com').configured).toBe(false)
    expect(new LicenseServer('https://x.workers.dev').configured).toBe(true)
    expect(new LicenseServer('http://localhost:8787').configured).toBe(true)
  })

  it('sends a request and returns the polling token, or the key when the computer already has one', async () => {
    const f = fakeFetch({ '/v1/requests': [201, { id: 'r1', token: 't1', status: 'pending' }] })
    const s = new LicenseServer('https://x.workers.dev/', f.impl)
    expect(await s.request({ name: 'Riya', machine: 'AAAA-BBBB-CCCC-DDDD' })).toEqual({ id: 'r1', token: 't1', name: 'Riya' })
    expect(f.calls[0].url).toBe('https://x.workers.dev/v1/requests')
    const again = new LicenseServer('https://x.workers.dev', fakeFetch({ '/v1/requests': [200, { status: 'approved', key: 'DCK1.a.b' }] }).impl)
    expect(await again.request({ name: 'Riya', machine: 'AAAA-BBBB-CCCC-DDDD' })).toEqual({ key: 'DCK1.a.b' })
  })

  it('turns server errors and outages into messages for the user', async () => {
    const busy = new LicenseServer('https://x.workers.dev', fakeFetch({ '/v1/requests': [429, { error: 'Too many requests from this network.' }] }).impl)
    await expect(busy.request({ name: 'R', machine: 'M' })).rejects.toThrow('Too many requests')
    const down = new LicenseServer('https://x.workers.dev', fakeFetch({ '/v1/requests': 'down' }).impl)
    await expect(down.request({ name: 'R', machine: 'M' })).rejects.toThrow('Could not reach the license server')
  })

  it('polls with the token and reads approved, rejected, unknown and offline', async () => {
    const f = fakeFetch({ '/v1/requests/r1': [200, { status: 'approved', key: 'DCK1.k.s' }], '/v1/requests/r2': [200, { status: 'rejected' }], '/v1/requests/r3': [404, {}] })
    const s = new LicenseServer('https://x.workers.dev', f.impl)
    expect(await s.poll({ id: 'r1', token: 'secret', name: '' })).toEqual({ status: 'approved', key: 'DCK1.k.s' })
    expect((f.calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer secret')
    expect((await s.poll({ id: 'r2', token: 't', name: '' })).status).toBe('rejected')
    expect((await s.poll({ id: 'r3', token: 't', name: '' })).status).toBe('unknown')
    expect((await s.poll({ id: 'r9', token: 't', name: '' })).status).toBe('offline')
  })

  it('reads key checks, treating anything unexpected as offline', async () => {
    const revoked = new LicenseServer('https://x.workers.dev', fakeFetch({ '/v1/check': [200, { status: 'revoked', message: 'withdrawn' }] }).impl)
    expect(await revoked.check('k', 'm')).toEqual({ status: 'revoked', message: 'withdrawn' })
    const odd = new LicenseServer('https://x.workers.dev', fakeFetch({ '/v1/check': [500, { error: 'x' }] }).impl)
    expect((await odd.check('k', 'm')).status).toBe('offline')
    const down = new LicenseServer('https://x.workers.dev', fakeFetch({}).impl)
    expect((await down.check('k', 'm')).status).toBe('offline')
  })
})

describe('PendingRequestStore', () => {
  it('keeps the open request across restarts', () => {
    const store = new PendingRequestStore(join(mkdtempSync(join(tmpdir(), 'dc-req-')), 'license-request.json'))
    expect(store.read()).toBeNull()
    store.save({ id: 'r1', token: 't1', name: 'Riya' })
    expect(store.read()).toEqual({ id: 'r1', token: 't1', name: 'Riya' })
    store.clear()
    expect(store.read()).toBeNull()
  })
})
