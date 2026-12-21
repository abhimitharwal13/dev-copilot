import inspector from 'node:inspector'
import { app } from 'electron'

const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk', 'js-flags']

/**
 * Signs that someone is attaching a debugger or injecting code into an installed build, or null.
 * The Electron fuses in package.json already make most of these do nothing; seeing one means
 * someone tried, and the license gate treats that as tampering (see license/tamper.ts).
 */
export function debuggingAttempt(): string | null {
  if (!app.isPackaged) return null
  const flag = DEBUG_SWITCHES.find((name) => app.commandLine.hasSwitch(name))
  if (flag) return `started with --${flag}`
  const arg = process.argv.find((a) => /^--(remote-debugging|inspect|js-flags)/.test(a))
  if (arg) return `started with ${arg.split('=')[0]}`
  if (inspector.url()) return 'a debugger is attached'
  // Code injected into the process at launch (macOS dylib injection).
  if (process.platform === 'darwin' && process.env.DYLD_INSERT_LIBRARIES) return 'code injection (DYLD_INSERT_LIBRARIES)'
  return null
}
