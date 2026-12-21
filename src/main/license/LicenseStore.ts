import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { checkLicenseKey, type LicenseCheck } from './licenseKey'

export interface LicenseStoreOptions {
  path: string
  publicKeyPem: string
  revoked: readonly string[]
  getMachineCode: () => Promise<string>
}

/** Keeps the activated key in userData/license.json and re-checks it on every launch. */
export class LicenseStore {
  constructor(private readonly opts: LicenseStoreOptions) {}

  /** The activated key as saved, or null. */
  savedKey(): string | null {
    try {
      const data = JSON.parse(readFileSync(this.opts.path, 'utf8')) as { key?: unknown }
      return typeof data.key === 'string' ? data.key : null
    } catch {
      return null
    }
  }

  async check(key: string): Promise<LicenseCheck> {
    return checkLicenseKey(key, {
      publicKeyPem: this.opts.publicKeyPem,
      machineCode: await this.opts.getMachineCode(),
      revoked: this.opts.revoked
    })
  }

  /** The saved key's state, or null when no key was ever activated here. */
  async current(): Promise<LicenseCheck | null> {
    const key = this.savedKey()
    return key ? this.check(key) : null
  }

  /** Removes the saved key from this computer. */
  clear(): void {
    rmSync(this.opts.path, { force: true })
  }

  /** Checks a key and saves it when valid. */
  async activate(key: string): Promise<LicenseCheck> {
    const result = await this.check(key)
    if (result.ok) writeFileSync(this.opts.path, JSON.stringify({ key: key.replace(/\s+/g, '') }, null, 2))
    return result
  }
}
