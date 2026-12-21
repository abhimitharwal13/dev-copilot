import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { IPC, type LicenseStatus } from '../../shared/ipc'
import { debuggingAttempt } from '../hardening'
import type { LicenseCheck } from './licenseKey'
import { LicenseStore } from './LicenseStore'
import { getMachineCode } from './machineId'
import { LICENSE_PUBLIC_KEY_PEM } from './publicKey'
import { REVOKED_KEY_IDS } from './revoked'
import { TamperStore } from './tamper'

/**
 * Installed builds need a license key. Running from source (`npm run dev`, tests) does not,
 * unless DEV_COPILOT_REQUIRE_LICENSE=1 is set to try the activation screen.
 */
export function licenseRequired(): boolean {
  return app.isPackaged || process.env.DEV_COPILOT_REQUIRE_LICENSE === '1'
}

const BLOCKED_MESSAGE =
  'This license key was blocked on this computer after an attempt to tamper with Dev Copilot. Ask Abhi for a new key.'

function toStatus(machineCode: string, check: LicenseCheck | null, locked: readonly string[]): LicenseStatus {
  if (!check) return { machineCode, licensed: false }
  if (!check.ok) return { machineCode, licensed: false, error: check.message }
  if (locked.includes(check.license.id)) return { machineCode, licensed: false, error: BLOCKED_MESSAGE }
  return {
    machineCode,
    licensed: true,
    licensedTo: check.license.to,
    expires: check.license.exp ? new Date(check.license.exp * 1000).toISOString() : undefined
  }
}

let licenses: LicenseStore
let tamper: TamperStore
let activeKeyId: string | undefined

/**
 * The response to tampering: block the key on this computer, delete the saved key, tell the user, quit.
 * The person then needs a new key from Abhi, which tells him something happened.
 */
export function lockDown(reason: string): never {
  tamper?.lock(activeKeyId, reason)
  licenses?.clear()
  for (const win of BrowserWindow.getAllWindows()) win.destroy()
  dialog.showErrorBox(
    'Dev Copilot has been locked',
    `Dev Copilot detected an attempt to tamper with it (${reason}). Its license on this computer has been removed and the key blocked.\n\nAsk Abhi for a new key.`
  )
  app.exit(1)
  throw new Error('locked')
}

/** Keeps checking for a debugger or DevTools for as long as the app runs. */
function startWatchdog(): void {
  const check = (): void => {
    const attempt = debuggingAttempt()
    if (attempt) lockDown(attempt)
  }
  setInterval(check, 2000).unref()
  app.on('web-contents-created', (_event, contents) => {
    contents.on('devtools-opened', () => lockDown('DevTools opened'))
  })
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.on('devtools-opened', () => lockDown('DevTools opened'))
  }
}

/**
 * Resolves once this computer has a valid key, showing the activation window until then.
 * The rest of the app (its windows, shortcuts and IPC) is only set up after this resolves,
 * so editing the page cannot skip the check.
 */
export async function ensureLicensed(): Promise<LicenseStatus> {
  licenses = new LicenseStore({
    path: join(app.getPath('userData'), 'license.json'),
    publicKeyPem: LICENSE_PUBLIC_KEY_PEM,
    revoked: REVOKED_KEY_IDS,
    getMachineCode
  })
  // One level above the app's own folder, so deleting the app's settings does not clear it.
  tamper = new TamperStore(join(app.getPath('appData'), '.dc-ks'))

  const saved = await licenses.current().catch(() => null)
  activeKeyId = saved?.ok ? saved.license.id : undefined

  const attempt = debuggingAttempt()
  if (attempt) lockDown(attempt)
  const state = tamper.read()
  if (state === 'edited') lockDown('the license record was edited')
  // Turning the clock back only matters for keys that expire.
  if (tamper.touch() && saved?.ok && saved.license.exp) lockDown('the clock was turned back')

  let machineCode = 'unavailable'
  try {
    machineCode = await getMachineCode()
  } catch (err) {
    console.error(err)
  }
  const locked = (): string[] => {
    const s = tamper.read()
    return s === 'edited' ? [] : s.locked
  }
  let status = toStatus(machineCode, saved, locked())
  if (status.licensed) {
    if (app.isPackaged) startWatchdog()
    return status
  }
  if (saved?.ok) licenses.clear() // a blocked key: forget it, so only a new key gets in

  return new Promise<LicenseStatus>((resolve) => {
    const win = new BrowserWindow({
      width: 560,
      height: 410,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: 'Activate Dev Copilot',
      backgroundColor: '#0f1115',
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: !app.isPackaged
      }
    })
    let done = false
    ipcMain.handle(IPC.licenseStatus, () => status)
    ipcMain.handle(IPC.licenseActivate, async (_event, key: unknown) => {
      if (typeof key !== 'string' || !key.trim()) return { ...status, error: 'Paste your license key first.' }
      const check = await licenses.check(key).catch(() => null)
      status = toStatus(machineCode, check, locked())
      if (status.licensed && check?.ok) {
        await licenses.activate(key)
        activeKeyId = check.license.id
        done = true
        ipcMain.removeHandler(IPC.licenseStatus)
        ipcMain.removeHandler(IPC.licenseActivate)
        ipcMain.removeAllListeners(IPC.licenseQuit)
        if (app.isPackaged) startWatchdog()
        // Open the overlay first and close this window after, so there is never a moment with no window
        // (which would quit the app on Windows and Linux).
        setTimeout(() => {
          resolve(status)
          setTimeout(() => win.destroy(), 300)
        }, 900)
      }
      return status
    })
    ipcMain.on(IPC.licenseQuit, () => app.quit())
    win.on('closed', () => {
      if (!done) app.quit()
    })
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:|^mailto:/.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    win.once('ready-to-show', () => {
      // The app has no Dock icon on macOS, so pull the window forward explicitly.
      if (process.platform === 'darwin') app.focus({ steal: true })
      win.show()
      win.focus()
    })
    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/activate.html`)
    else void win.loadFile(join(__dirname, '../renderer/activate.html'))
  })
}
