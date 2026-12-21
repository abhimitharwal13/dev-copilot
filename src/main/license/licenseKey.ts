import { createHash, createPublicKey, verify } from 'node:crypto'

/**
 * Offline license keys.
 *
 * A key is `DCK1.<payload>.<signature>`, both parts base64url. The payload is JSON signed with
 * Abhi's Ed25519 private key, which never ships: the app only holds the public key, so it can
 * check a key but cannot make one. Each key names the one machine it was issued for, so a key
 * copied to another computer is refused there.
 *
 * scripts/license/keygen.mjs makes keys in the same format; test/license.test.ts checks the two agree.
 */
export const KEY_PREFIX = 'DCK1'

export interface LicensePayload {
  /** Format version. */
  v: 1
  /** Unique key id, used for revocation and the issue log. */
  id: string
  /** Who the key was issued to (shown in the app). */
  to: string
  /** Machine code the key is bound to, as `XXXX-XXXX-XXXX-XXXX`. */
  m: string
  /** Issued at, Unix seconds. */
  iat: number
  /** Optional expiry, Unix seconds. */
  exp?: number
}

export type LicenseCheck =
  | { ok: true; license: LicensePayload }
  | { ok: false; reason: 'malformed' | 'signature' | 'machine' | 'expired' | 'revoked'; message: string }

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford base32: no I, L, O, U

/** Turns a stable hardware id into the short code a user reads out: `XXXX-XXXX-XXXX-XXXX`. */
export function machineCodeFrom(hardwareId: string): string {
  const digest = createHash('sha256').update(`dev-copilot-machine:${hardwareId.trim().toLowerCase()}`).digest()
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of digest.subarray(0, 10)) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out.match(/.{4}/g)!.join('-')
}

/** Accepts the code however it was typed or pasted (lower case, spaces, missing dashes). */
export function normalizeMachineCode(code: string): string {
  const clean = code
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  return clean.length === 16 ? clean.match(/.{4}/g)!.join('-') : clean
}

function fromBase64Url(text: string): Buffer {
  return Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

/** Checks a key's signature, machine, expiry and revocation. Pure, so tests need no Electron. */
export function checkLicenseKey(
  key: string,
  opts: { publicKeyPem: string; machineCode: string; revoked?: readonly string[]; now?: Date }
): LicenseCheck {
  const parts = key.replace(/\s+/g, '').split('.')
  if (parts.length !== 3 || parts[0] !== KEY_PREFIX) {
    return { ok: false, reason: 'malformed', message: 'That is not a Dev Copilot license key. Paste the whole key, starting with DCK1.' }
  }
  const [, body, sig] = parts
  let valid = false
  try {
    valid = verify(null, Buffer.from(`${KEY_PREFIX}.${body}`), createPublicKey(opts.publicKeyPem), fromBase64Url(sig))
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'signature', message: 'This license key is not valid. Check that it was pasted in full.' }

  let payload: LicensePayload
  try {
    payload = JSON.parse(fromBase64Url(body).toString('utf8')) as LicensePayload
  } catch {
    return { ok: false, reason: 'malformed', message: 'This license key is damaged.' }
  }
  if (payload.v !== 1 || typeof payload.id !== 'string' || typeof payload.m !== 'string') {
    return { ok: false, reason: 'malformed', message: 'This license key needs a newer version of Dev Copilot.' }
  }
  if (normalizeMachineCode(payload.m) !== normalizeMachineCode(opts.machineCode)) {
    return { ok: false, reason: 'machine', message: 'This key was issued for a different computer. Each key works on one computer only.' }
  }
  if (opts.revoked?.includes(payload.id)) {
    return { ok: false, reason: 'revoked', message: 'This license key has been withdrawn.' }
  }
  const now = Math.floor((opts.now ?? new Date()).getTime() / 1000)
  if (payload.exp !== undefined && now > payload.exp) {
    return { ok: false, reason: 'expired', message: 'This license key has expired. Ask for a new one.' }
  }
  return { ok: true, license: payload }
}
