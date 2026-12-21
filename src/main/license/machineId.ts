import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { machineCodeFrom } from './licenseKey'

const run = promisify(execFile)

/**
 * The OS's own install-wide hardware id: survives app reinstalls and user changes, differs per computer.
 * macOS: IOPlatformUUID. Windows: MachineGuid. Linux: /etc/machine-id.
 */
async function hardwareId(): Promise<string> {
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
    const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)
    if (match) return match[1]
  } else if (process.platform === 'win32') {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    const { stdout } = await run(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'])
    const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(stdout)
    if (match) return match[1]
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
