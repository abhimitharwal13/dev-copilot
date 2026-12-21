import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { LicenseStore } from '../src/main/license/LicenseStore'
import { checkLicenseKey, machineCodeFrom, normalizeMachineCode } from '../src/main/license/licenseKey'

const KEYGEN = resolve(__dirname, '../scripts/license/keygen.mjs')
const MACHINE = machineCodeFrom('2B5E1C4A-1111-2222-3333-ABCDEF012345')
const OTHER = machineCodeFrom('another-computer')
let dir: string
let publicKeyPem: string

function keygen(...args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [KEYGEN, ...args], { env: { ...process.env, DEV_COPILOT_LICENSE_DIR: dir }, encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

function issue(...args: string[]): { id: string; key: string } {
  const r = keygen('issue', '--json', ...args)
  expect(r.err).toBe('')
  return JSON.parse(r.out) as { id: string; key: string }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dc-license-'))
  // A throwaway key pair: init would also rewrite the app's public key, so make it here instead.
  execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', join(dir, 'private.pem')])
  publicKeyPem = execFileSync('openssl', ['pkey', '-in', join(dir, 'private.pem'), '-pubout'], { encoding: 'utf8' })
})

describe('machine codes', () => {
  it('are short, stable and differ per computer', () => {
    expect(MACHINE).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
    expect(machineCodeFrom('2b5e1c4a-1111-2222-3333-abcdef012345')).toBe(MACHINE)
    expect(OTHER).not.toBe(MACHINE)
  })
  it('match between the app and keygen on this computer', async () => {
    const { getMachineCode } = await import('../src/main/license/machineId')
    expect(keygen('this-machine').out.trim()).toBe(await getMachineCode())
  })
  it('accept sloppy typing', () => {
    expect(normalizeMachineCode(MACHINE.toLowerCase().replace(/-/g, ' '))).toBe(MACHINE)
  })
})

describe('keys from keygen', () => {
  it('work on the machine they were issued for', () => {
    const { key, id } = issue('--to', 'Riya', '--machine', MACHINE)
    const result = checkLicenseKey(key, { publicKeyPem, machineCode: MACHINE })
    expect(result).toMatchObject({ ok: true, license: { to: 'Riya', id, m: MACHINE } })
  })

  it('are refused on any other computer', () => {
    const { key } = issue('--to', 'Sam', '--machine', OTHER)
    expect(checkLicenseKey(key, { publicKeyPem, machineCode: MACHINE })).toMatchObject({ ok: false, reason: 'machine' })
  })

  it('cannot be edited to name another machine', () => {
    const { key } = issue('--to', 'Ana', '--machine', machineCodeFrom('ana'), '--again')
    const [prefix, body, sig] = key.split('.')
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString())
    const forged = `${prefix}.${Buffer.from(JSON.stringify({ ...payload, m: MACHINE })).toString('base64url')}.${sig}`
    expect(checkLicenseKey(forged, { publicKeyPem, machineCode: MACHINE })).toMatchObject({ ok: false, reason: 'signature' })
  })

  it('are refused when signed by another private key', () => {
    const { key } = issue('--to', 'Bo', '--machine', machineCodeFrom('bo'))
    const otherPem = execFileSync('openssl', ['pkey', '-pubout'], {
      input: execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519']),
      encoding: 'utf8'
    })
    expect(checkLicenseKey(key, { publicKeyPem: otherPem, machineCode: machineCodeFrom('bo') })).toMatchObject({ ok: false, reason: 'signature' })
  })

  it('expire and can be revoked', () => {
    const m = machineCodeFrom('temp')
    const { key, id } = issue('--to', 'Temp', '--machine', m, '--days', '30')
    expect(checkLicenseKey(key, { publicKeyPem, machineCode: m }).ok).toBe(true)
    const later = new Date(Date.now() + 31 * 86400_000)
    expect(checkLicenseKey(key, { publicKeyPem, machineCode: m, now: later })).toMatchObject({ ok: false, reason: 'expired' })
    expect(checkLicenseKey(key, { publicKeyPem, machineCode: m, revoked: [id] })).toMatchObject({ ok: false, reason: 'revoked' })
  })

  it('are not issued twice for one computer without --again', () => {
    const m = machineCodeFrom('once')
    issue('--to', 'First', '--machine', m)
    const second = keygen('issue', '--to', 'Second', '--machine', m)
    expect(second.status).toBe(1)
    expect(second.err).toContain('already has key')
  })

  it('are logged with unique ids', () => {
    const ids = readFileSync(join(dir, 'issued.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('reject junk', () => {
    expect(checkLicenseKey('hello', { publicKeyPem, machineCode: MACHINE })).toMatchObject({ ok: false, reason: 'malformed' })
  })
})

describe('LicenseStore', () => {
  it('saves a valid key and finds it on the next launch, but never saves a bad one', async () => {
    const path = join(dir, 'license.json')
    const store = new LicenseStore({ path, publicKeyPem, revoked: [], getMachineCode: async () => MACHINE })
    expect(await store.current()).toBeNull()
    const { key: wrong } = issue('--to', 'X', '--machine', machineCodeFrom('x'))
    expect((await store.activate(wrong)).ok).toBe(false)
    expect(await store.current()).toBeNull()
    const { key } = issue('--to', 'Me', '--machine', MACHINE, '--again')
    expect((await store.activate(`  ${key.slice(0, 40)}\n${key.slice(40)} `)).ok).toBe(true)
    expect(await new LicenseStore({ path, publicKeyPem, revoked: [], getMachineCode: async () => MACHINE }).current()).toMatchObject({ ok: true })
    // The same file copied to another computer is refused there.
    expect(await new LicenseStore({ path, publicKeyPem, revoked: [], getMachineCode: async () => OTHER }).current()).toMatchObject({ ok: false, reason: 'machine' })
    writeFileSync(path, 'not json')
    expect(await store.current()).toBeNull()
  })
})

describe('TamperStore', () => {
  it('blocks keys, survives reloads and catches hand edits and clock rollback', async () => {
    const { TamperStore } = await import('../src/main/license/tamper')
    const path = join(dir, '.dc-ks')
    const store = new TamperStore(path)
    expect(store.read()).toMatchObject({ locked: [], seen: 0 })
    store.lock('abc123', 'test')
    expect(new TamperStore(path).read()).toMatchObject({ locked: ['abc123'] })
    // Clock: first run records the time; a run three days earlier is a rollback.
    const now = Date.now()
    expect(store.touch(now)).toBe(false)
    expect(store.touch(now - 3 * 86400_000)).toBe(true)
    expect(store.touch(now - 3600_000)).toBe(false)
    // Removing the blocked id by hand breaks the seal.
    const [body, seal] = readFileSync(path, 'utf8').split('.')
    const state = JSON.parse(Buffer.from(body, 'base64url').toString())
    writeFileSync(path, `${Buffer.from(JSON.stringify({ ...state, locked: [] })).toString('base64url')}.${seal}`)
    expect(store.read()).toBe('edited')
  })
})
