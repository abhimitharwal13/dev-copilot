import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { machineCodeFrom } from './licenseKey'

const run = promisify(execFile)

/**
 * Install-wide hardware ids: survive app reinstalls and user changes, differ per computer.
 * Two ids where the OS has them, so faking one (e.g. editing Windows' MachineGuid) is not enough.
 * macOS: IOPlatformUUID + serial number. Windows: MachineGuid + SMBIOS UUID. Linux: /etc/machine-id.
 * scripts/license/keygen.mjs (this-machine) reads the same values.
 */
async function hardwareId(): Promise<string> {
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
    const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1]
    const serial = /"IOPlatformSerialNumber"\s*=\s*"([^"]+)"/.exec(stdout)?.[1] ?? ''
    if (uuid) return `${uuid}|${serial}`
  } else if (process.platform === 'win32') {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    const query = (key: string, value: string): Promise<string> =>
      run(reg, ['query', key, '/v', value]).then(
        ({ stdout }) => new RegExp(`${value}\\s+REG_SZ\\s+(\\S+)`, 'i').exec(stdout)?.[1] ?? '',
        () => ''
      )
    const guid = await query('HKLM\\SOFTWARE\\Microsoft\\Cryptography', 'MachineGuid')
    const smbios = await query('HKLM\\SYSTEM\\HardwareConfig', 'LastConfig')
    if (guid) return `${guid}|${smbios.replace(/[{}]/g, '')}`
  } else {
    for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      const id = (await readFile(path, 'utf8').catch(() => '')).trim()
      if (id) return id
    }
  }
  throw new Error('Could not read this computer’s hardware id')
}

let cached: Promise<string> | undefined

/** This computer's machine code, `XXXX-XXXX-XXXX-XXXX`. */
export function getMachineCode(): Promise<string> {
  cached ??= hardwareId().then(machineCodeFrom)
  return cached
}
