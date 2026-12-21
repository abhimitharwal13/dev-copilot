import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { IPC, type LicenseRequestInput, type LicenseStatus } from '../../shared/ipc'
import { debuggingAttempt } from '../hardening'
import type { LicenseCheck } from './licenseKey'
import { LicenseStore } from './LicenseStore'
import { getMachineCode } from './machineId'
import { LICENSE_PUBLIC_KEY_PEM } from './publicKey'
import { REVOKED_KEY_IDS } from './revoked'
import { LicenseServer, OFFLINE_GRACE_MS, type PendingRequest, PendingRequestStore, RECHECK_MS } from './server'
import { LICENSE_SERVER_URL } from './serverUrl'
import { TamperStore } from './tamper'

/**
 * Installed builds need a license key. Running from source (`npm run dev`, tests) does not,
 * unless DEV_COPILOT_REQUIRE_LICENSE=1 is set to try the activation screen.
 */
export function licenseRequired(): boolean {
  return app.isPackaged || process.env.DEV_COPILOT_REQUIRE_LICENSE === '1'
}

/** The license server's address. Only a build run from source may point it elsewhere. */
function serverUrl(): string {
  if (!app.isPackaged && process.env.DEV_COPILOT_LICENSE_SERVER) return process.env.DEV_COPILOT_LICENSE_SERVER
  return LICENSE_SERVER_URL
}

const BLOCKED_MESSAGE =
  'This license key was blocked on this computer after an attempt to tamper with Dev Copilot. Ask Abhi for a new key.'

const WITHDRAWN_MESSAGE = 'This license key has been withdrawn. Request a new one, or ask Abhi.'

/** Key ids blocked on this computer, each with the message to show for it. */
type Locked = ReadonlyMap<string, string>

function toStatus(machineCode: string, check: LicenseCheck | null, locked: Locked): LicenseStatus {
  if (!check) return { machineCode, licensed: false }
  if (!check.ok) return { machineCode, licensed: false, error: check.message }
  const blocked = locked.get(check.license.id)
  if (blocked) return { machineCode, licensed: false, error: blocked }
  return {
    machineCode,
    licensed: true,
    licensedTo: check.license.to,
    expires: check.license.exp ? new Date(check.license.exp * 1000).toISOString() : undefined
  }
}

let licenses: LicenseStore
let tamper: TamperStore
let server: LicenseServer
let machineCode = 'unavailable'
let activeKeyId: string | undefined
let activeKey: string | undefined

/**
 * The response to tampering: block the key on this computer, delete the saved key, tell the user, quit.
 * The person then needs a new key from Abhi, which tells him something happened. The lock-down is also
 * reported to the license server on the next launch, which revokes the key everywhere.
 */
export function lockDown(reason: string): never {
  tamper?.lock(activeKeyId, reason, server?.configured ? activeKey : undefined)
  licenses?.clear()
  for (const win of BrowserWindow.getAllWindows()) win.destroy()
  dialog.showErrorBox(
    'Dev Copilot has been locked',
    `Dev Copilot detected an attempt to tamper with it (${reason}). Its license on this computer has been removed and the key blocked.\n\nAsk Abhi for a new key.`
  )
  app.exit(1)
  throw new Error('locked')
}

/** The license server says the key no longer works: block it here too, forget it, tell the user, quit. */
function withdraw(message: string): never {
  tamper.lock(activeKeyId, `withdrawn: ${message}`)
  licenses.clear()
  for (const win of BrowserWindow.getAllWindows()) win.destroy()
  dialog.showErrorBox('Dev Copilot license withdrawn', `${message}\n\nOpen Dev Copilot again to request a new key.`)
  app.exit(0)
  throw new Error('withdrawn')
}

/** Sends lock-downs that happened while offline (or just before the app quit) to the license server. */
async function sendReports(): Promise<void> {
  for (const { key, reason } of tamper.unreported()) {
    if (await server.report(key, machineCode, reason)) tamper.markReported(key)
  }
}

/** Acts on the server's answer about the active key. */
function applyOnline(result: { status: string; message?: string }): void {
  if (result.status === 'valid') tamper.markChecked()
  else if (result.status !== 'offline') withdraw(result.message ?? 'This license key has been withdrawn.')
}

/** Re-checks the key every few hours while the app runs. */
function startOnlineChecks(key: string): void {
  if (!server.configured) return
  setInterval(() => {
    void server.check(key, machineCode).then(applyOnline)
  }, RECHECK_MS).unref()
}

/**
 * At launch: within the offline grace period the key is re-checked in the background; past it (or
 * after the clock was turned back) the app waits until the server confirms the key.
 */
async function confirmOnline(key: string, mustReach: boolean): Promise<void> {
  const state = tamper.read()
  const last = state === 'edited' ? 0 : state.checked
  if (!mustReach && Date.now() - last < OFFLINE_GRACE_MS) {
    void server.check(key, machineCode).then(applyOnline)
    return
  }
  for (;;) {
    const result = await server.check(key, machineCode)
    if (result.status !== 'offline') return applyOnline(result)
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Try again', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      message: 'Dev Copilot needs to check its license',
      detail: `It has not been able to reach the license server for over ${OFFLINE_GRACE_MS / 86400_000} days. Connect to the internet and try again.`
    })
    if (response === 1) {
      app.exit(0)
      throw new Error('quit')
    }
  }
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
  server = new LicenseServer(serverUrl())

  const saved = await licenses.current().catch(() => null)
  activeKeyId = saved?.ok ? saved.license.id : undefined
  activeKey = saved?.ok ? (licenses.savedKey() ?? undefined) : undefined

  const attempt = debuggingAttempt()
  if (attempt) lockDown(attempt)
  const state = tamper.read()
  if (state === 'edited') lockDown('the license record was edited')
  // Turning the clock back stretches an expiring key, or the offline grace period.
  const rolledBack = tamper.touch()
  if (rolledBack && saved?.ok && saved.license.exp) lockDown('the clock was turned back')

  try {
    machineCode = await getMachineCode()
  } catch (err) {
    console.error(err)
  }
  if (server.configured) void sendReports()
  const locked = (): Locked => {
    const s = tamper.read()
    if (s === 'edited') return new Map()
    // A key the server withdrew reads differently from one blocked for tampering.
    const withdrawn = new Set(s.events.filter((e) => e.key && e.reason.startsWith('withdrawn:')).map((e) => e.key!))
    return new Map(s.locked.map((id) => [id, withdrawn.has(id) ? WITHDRAWN_MESSAGE : BLOCKED_MESSAGE]))
  }
  let status = toStatus(machineCode, saved, locked())
  if (status.licensed && activeKey) {
    if (server.configured) await confirmOnline(activeKey, rolledBack)
    if (app.isPackaged) startWatchdog()
    startOnlineChecks(activeKey)
    return status
  }
  if (saved?.ok) licenses.clear() // a blocked key: forget it, so only a new key gets in

  const requests = new PendingRequestStore(join(app.getPath('userData'), 'license-request.json'))
  let pending: PendingRequest | null = server.configured ? requests.read() : null
  let requestState: LicenseStatus['request'] = pending ? { status: 'pending', name: pending.name } : undefined
  const decorate = (s: LicenseStatus): LicenseStatus => ({ ...s, online: server.configured, request: requestState })
  status = decorate(status)

  return new Promise<LicenseStatus>((resolve) => {
    const win = new BrowserWindow({
      width: 560,
      height: server.configured ? 560 : 410,
      useContentSize: true,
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
    let pollTimer: NodeJS.Timeout | undefined
    const push = (s: LicenseStatus): void => {
      if (!win.isDestroyed()) win.webContents.send(IPC.licenseChanged, s)
    }

    /** Checks a key (pasted, or handed out by the server) and opens the app when it is good. */
    const tryKey = async (key: string, fromServer: boolean): Promise<LicenseStatus> => {
      const check = await licenses.check(key).catch(() => null)
      status = decorate(toStatus(machineCode, check, locked()))
      if (!status.licensed || !check?.ok) return status
      if (server.configured && !fromServer) {
        // A pasted key may have been revoked since it was made. Offline, accept it for the grace period.
        const online = await server.check(key, machineCode)
        if (online.status !== 'valid' && online.status !== 'offline') {
          status = decorate({ machineCode, licensed: false, error: online.message ?? 'This license key has been withdrawn.' })
          return status
        }
      }
      tamper.markChecked()
      await licenses.activate(key)
      activeKeyId = check.license.id
      activeKey = key.replace(/\s+/g, '')
      requests.clear()
      pending = null
      if (pollTimer) clearInterval(pollTimer)
      done = true
      ipcMain.removeHandler(IPC.licenseStatus)
      ipcMain.removeHandler(IPC.licenseActivate)
      ipcMain.removeHandler(IPC.licenseRequest)
      ipcMain.removeAllListeners(IPC.licenseQuit)
      if (app.isPackaged) startWatchdog()
      startOnlineChecks(activeKey)
      // Open the overlay first and close this window after, so there is never a moment with no window
      // (which would quit the app on Windows and Linux).
      setTimeout(() => {
        resolve(status)
        setTimeout(() => win.destroy(), 300)
      }, 900)
      return status
    }

    /** Asks the server whether Abhi has decided on the open request. */
    const poll = async (): Promise<void> => {
      if (!pending || done) return
      const asked = pending
      const result = await server.poll(asked)
      if (done || pending !== asked) return
      if (result.status === 'approved' && result.key) {
        push(await tryKey(result.key, true))
      } else if (result.status === 'rejected' || result.status === 'unknown') {
        requests.clear()
        pending = null
        requestState = result.status === 'rejected' ? { status: 'rejected', name: asked.name } : undefined
        if (pollTimer) clearInterval(pollTimer)
        status = decorate({
          machineCode,
          licensed: false,
          error: result.status === 'unknown' ? 'Your key request was not found on the license server. Send it again.' : undefined
        })
        push(status)
      }
    }
    const startPolling = (): void => {
      if (pollTimer) clearInterval(pollTimer)
      pollTimer = setInterval(() => void poll(), 10_000)
      void poll()
    }

    ipcMain.handle(IPC.licenseStatus, () => status)
    ipcMain.handle(IPC.licenseActivate, async (_event, key: unknown) => {
      if (typeof key !== 'string' || !key.trim()) return { ...status, error: 'Paste your license key first.' }
      return tryKey(key, false)
    })
    ipcMain.handle(IPC.licenseRequest, async (_event, input: unknown) => {
      const { name, contact, note } = (input ?? {}) as Partial<LicenseRequestInput>
      if (!server.configured) return { ...status, error: 'Requesting a key is not available in this build. Send Abhi your machine code.' }
      if (typeof name !== 'string' || !name.trim()) return { ...status, error: 'Type your name first.' }
      try {
        const sent = await server.request({
          name: name.trim(),
          contact: typeof contact === 'string' ? contact.trim() : undefined,
          note: typeof note === 'string' ? note.trim() : undefined,
          machine: machineCode,
          platform: process.platform
        })
        if ('key' in sent) return await tryKey(sent.key, true)
        pending = sent
        requests.save(sent)
        requestState = { status: 'pending', name: sent.name }
        status = decorate({ machineCode, licensed: false })
        startPolling()
        return status
      } catch (err) {
        return { ...status, error: err instanceof Error ? err.message : String(err) }
      }
    })
    ipcMain.on(IPC.licenseQuit, () => app.quit())
    win.on('closed', () => {
      if (pollTimer) clearInterval(pollTimer)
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
    if (pending) startPolling()
    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/activate.html`)
    else void win.loadFile(join(__dirname, '../renderer/activate.html'))
  })
}
