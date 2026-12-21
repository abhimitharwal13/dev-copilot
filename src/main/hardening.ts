import { app } from 'electron'

const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk', 'js-flags']

/**
 * An installed build refuses to start with a debugger attached, which would let someone read
 * the page's memory or step around the license check. Together with the Electron fuses set in
 * package.json (no ELECTRON_RUN_AS_NODE, no NODE_OPTIONS, no --inspect, asar integrity) and
 * DevTools turned off in every window. Running from source is unaffected.
 */
export function blockDebuggingInPackagedApp(): void {
  if (!app.isPackaged) return
  const attached =
    DEBUG_SWITCHES.some((name) => app.commandLine.hasSwitch(name)) ||
    process.argv.some((arg) => /^--(remote-debugging|inspect|js-flags)/.test(arg))
  if (attached) app.exit(1)
}
