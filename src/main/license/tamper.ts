import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

/**
 * A small signed record kept outside the app's data folder (one level up, in the OS's
 * application-data folder), so deleting the app's own settings does not clear it:
 *
 * - `locked`: key ids blocked on this computer after a tamper attempt. A blocked key is refused
 *   here even if pasted again; the user needs a fresh key from Abhi.
 * - `seen`: the latest time the app has run, to catch the clock being turned back to stretch
 *   an expiring key.
 *
 * - `checked`: when the license server last confirmed the key (ms). Past the offline grace period
 *   the app must reach the server again before it opens.
 *
 * The record carries an HMAC, so editing it (to unblock a key) is detected and counts as tampering.
 */
export interface TamperState {
  locked: string[]
  seen: number
  checked: number
  /** `full` is the whole key, kept only until the lock-down has been reported to the license server. */
  events: { at: string; key?: string; reason: string; full?: string; reported?: boolean }[]
}

// Not a real secret (it ships in the app), but it lives in obfuscated bytecode, so the file
// cannot be edited by hand without first digging this out.
const SEAL = ['dc', 'k5', '9f', 'Q2', 'vR', '7x', 'Lm', 'T0', 'sh', 'W4'].reverse().join('~')

function mac(body: string): Buffer {
  return createHmac('sha256', SEAL).update(body).digest()
}

const EMPTY: TamperState = { locked: [], seen: 0, checked: 0, events: [] }
const fresh = (): TamperState => ({ ...EMPTY, locked: [], events: [] })

export class TamperStore {
  constructor(private readonly path: string) {}

  /** The record, a fresh one when there is none, or 'edited' when its seal does not match. */
  read(): TamperState | 'edited' {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8').trim()
    } catch {
      return fresh()
    }
    const [body, seal] = text.split('.')
    if (!body || !seal) return 'edited'
    const expected = mac(body)
    const given = Buffer.from(seal, 'base64url')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'edited'
    try {
      const state = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TamperState
      return { locked: state.locked ?? [], seen: state.seen ?? 0, checked: state.checked ?? 0, events: state.events ?? [] }
    } catch {
      return 'edited'
    }
  }

  write(state: TamperState): void {
    const body = Buffer.from(JSON.stringify({ ...state, events: state.events.slice(-20) })).toString('base64url')
    try {
      writeFileSync(this.path, `${body}.${mac(body).toString('base64url')}`)
    } catch (err) {
      console.error(err)
    }
  }

  /**
   * Blocks a key on this computer and records why. Pass the whole key to have the lock-down reported
   * to the license server (which then revokes the key everywhere) the next time the app can reach it.
   */
  lock(keyId: string | undefined, reason: string, fullKey?: string): void {
    const current = this.read()
    const state = current === 'edited' ? fresh() : current
    if (keyId && !state.locked.includes(keyId)) state.locked.push(keyId)
    state.events.push({ at: new Date().toISOString(), key: keyId, reason, ...(fullKey ? { full: fullKey, reported: false } : {}) })
    this.write(state)
  }

  /** Lock-downs not yet reported to the license server. */
  unreported(): { key: string; reason: string }[] {
    const s = this.read()
    if (s === 'edited') return []
    return s.events.filter((e) => e.full && !e.reported).map((e) => ({ key: e.full!, reason: e.reason }))
  }

  /** Marks a lock-down as reported and drops the stored key. */
  markReported(fullKey: string): void {
    const s = this.read()
    if (s === 'edited') return
    this.write({ ...s, events: s.events.map((e) => (e.full === fullKey ? { at: e.at, key: e.key, reason: e.reason, reported: true } : e)) })
  }

  /** Records that the license server confirmed the key just now. */
  markChecked(now = Date.now()): void {
    const s = this.read()
    if (s !== 'edited') this.write({ ...s, checked: now })
  }

  /** Records that the app ran now. Returns true when the clock was turned back by more than two days. */
  touch(now = Date.now()): boolean {
    const current = this.read()
    if (current === 'edited') return false
    const rolledBack = current.seen > 0 && now < current.seen - 2 * 86400_000
    if (!rolledBack && now > current.seen) this.write({ ...current, seen: now })
    return rolledBack
  }
}
