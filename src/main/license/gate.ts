import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { IPC, type LicenseStatus } from '../../shared/ipc'
import type { LicenseCheck } from './licenseKey'
import { LicenseStore } from './LicenseStore'
import { getMachineCode } from './machineId'
import { LICENSE_PUBLIC_KEY_PEM } from './publicKey'
import { REVOKED_KEY_IDS } from './revoked'

/**
 * Installed builds need a license key. Running from source (`npm run dev`, tests) does not,
 * unless DEV_COPILOT_REQUIRE_LICENSE=1 is set to try the activation screen.
 */
export function licenseRequired(): boolean {
  return app.isPackaged || process.env.DEV_COPILOT_REQUIRE_LICENSE === '1'
}

function toStatus(machineCode: string, check: LicenseCheck | null): LicenseStatus {
  if (!check) return { machineCode, licensed: false }
  if (!check.ok) return { machineCode, licensed: false, error: check.message }
  return {
    machineCode,
    licensed: true,
    licensedTo: check.license.to,
    expires: check.license.exp ? new Date(check.license.exp * 1000).toISOString() : undefined
  }
}

/**
 * Resolves once this computer has a valid key, showing the activation window until then.
 * The rest of the app (its windows, shortcuts and IPC) is only set up after this resolves,
 * so editing the page cannot skip the check.
 */
export async function ensureLicensed(): Promise<LicenseStatus> {
  const store = new LicenseStore({
    path: join(app.getPath('userData'), 'license.json'),
    publicKeyPem: LICENSE_PUBLIC_KEY_PEM,
    revoked: REVOKED_KEY_IDS,
    getMachineCode
  })
  let machineCode = 'unavailable'
  try {
    machineCode = await getMachineCode()
  } catch (err) {
    console.error(err)
  }
  let status = toStatus(machineCode, await store.current().catch(() => null))
  if (status.licensed) return status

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
      status = toStatus(machineCode, await store.activate(key).catch(() => null))
      if (status.licensed) {
        done = true
        ipcMain.removeHandler(IPC.licenseStatus)
        ipcMain.removeHandler(IPC.licenseActivate)
        ipcMain.removeAllListeners(IPC.licenseQuit)
        // Let the page show "Activated" for a moment before the overlay opens.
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
