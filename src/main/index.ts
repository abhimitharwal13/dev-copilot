import { join } from 'node:path'
import { app, BrowserWindow, globalShortcut, ipcMain, Menu, safeStorage } from 'electron'
import { IPC } from '../shared/ipc'
import type { UiCommand } from '../shared/types'
import { ContextBuffer } from './inputs/ContextBuffer'
import { ElectronScreenCapture } from './inputs/ScreenCapture'
import { registerShortcuts } from './inputs/shortcuts'
import { registerIpcHandlers } from './ipc/handlers'
import { SolvePipeline } from './pipeline/pipeline'
import { ensureLicensed, licenseRequired } from './license/gate'
import { blockDebuggingInPackagedApp } from './hardening'
import { createProvider } from './providers/registry'
import { type SecretCodec, SettingsStore } from './settings/SettingsStore'
import { applyOverlaySettings, createOverlayWindow, showAndFocus } from './window'

let mainWindow: BrowserWindow | null = null

/** `CommandOrControl+Shift+M` → `⌘⇧M` (Ctrl+Shift+M elsewhere). */
function prettyKeys(accelerator: string): string {
  if (process.platform !== 'darwin') return accelerator.replace('CommandOrControl', 'Ctrl')
  return accelerator
    .replace('CommandOrControl', '⌘')
    .replace('Control', '⌃')
    .replace('Alt', '⌥')
    .replace('Shift', '⇧')
    .split('+')
    .join('')
}

/** Uses the OS keychain when available; otherwise keys stay base64 on disk with a warning. */
const secretCodec: SecretCodec = {
  encrypt: (plain) =>
    safeStorage.isEncryptionAvailable()
      ? `enc:${safeStorage.encryptString(plain).toString('base64')}`
      : `b64:${Buffer.from(plain, 'utf8').toString('base64')}`,
  decrypt: (encoded) => {
    const [scheme, payload] = [encoded.slice(0, 4), encoded.slice(4)]
    if (scheme === 'enc:') return safeStorage.decryptString(Buffer.from(payload, 'base64'))
    if (scheme === 'b64:') return Buffer.from(payload, 'base64').toString('utf8')
    throw new Error('Unknown secret encoding')
  }
}

blockDebuggingInPackagedApp()

// Launching the app again (e.g. double-clicking its icon) focuses the running overlay.
if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => {
  if (mainWindow) showAndFocus(mainWindow)
})

void app.whenReady().then(async () => {
  // macOS: a dock-less accessory app, like Spotlight. Bringing it forward then never switches Spaces,
  // so the overlay opens over whatever you are in (a full-screen Chrome) instead of jumping elsewhere.
  if (process.platform === 'darwin') app.setActivationPolicy('accessory')
  // Only the app and Edit menus (copy, paste, quit). Electron's default View menu
  // zooms the page on ⌘ + / -, which fights the app's own text size setting.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      { role: 'editMenu' as const }
      // ⌘ / Ctrl + M (minimize) is a global shortcut instead of a menu item, so it also restores.
    ])
  )
  // Nothing else starts (overlay, shortcuts, providers) until this computer has a valid key.
  if (licenseRequired()) await ensureLicensed()

  const settings = new SettingsStore(join(app.getPath('userData'), 'settings.json'), secretCodec)
  const buffer = new ContextBuffer()
  const pipeline = new SolvePipeline({
    getSettings: () => settings.get(),
    getProvider: () => {
      const s = settings.get()
      return createProvider(s.activeProvider, s.providers[s.activeProvider])
    },
    getContext: (ids) => buffer.select(ids),
    emit: (event) => mainWindow?.webContents.send(IPC.solveEvent, event)
  })

  const openWindow = (): BrowserWindow => {
    const win = createOverlayWindow(settings.get().overlay)
    win.on('closed', () => (mainWindow = null))
    return win
  }

  registerIpcHandlers({ settings, buffer, pipeline, getWindow: () => mainWindow })
  mainWindow = openWindow()

  let failedShortcuts: string[] = []
  ipcMain.handle(IPC.shortcutsFailed, () => failedShortcuts)
  const shortcutDeps = {
    buffer,
    getWindow: () => mainWindow,
    screenCapture: new ElectronScreenCapture(() => mainWindow),
    sendCommand: (command: UiCommand) => mainWindow?.webContents.send(IPC.uiCommand, command),
    toggleClickThrough: () => {
      const on = !settings.get().overlay.clickThrough
      settings.update({ overlay: { clickThrough: on } })
      // Switching to the overlay means "let me write": bring it forward with the prompt box focused.
      if (!on && mainWindow) {
        showAndFocus(mainWindow)
        mainWindow.webContents.send(IPC.uiCommand, { type: 'focusPrompt' } satisfies UiCommand)
      }
    }
  }
  // Rebinding from inside a global shortcut's own handler (e.g. click-through toggling a setting)
  // can hang on Linux, so only rebind when the shortcuts themselves changed.
  let boundShortcuts = ''
  const bindShortcuts = (): void => {
    const next = JSON.stringify(settings.get().shortcuts)
    if (next === boundShortcuts) return
    boundShortcuts = next
    failedShortcuts = registerShortcuts(settings.get().shortcuts, shortcutDeps)
    if (failedShortcuts.length) {
      console.warn(`Could not register shortcuts: ${failedShortcuts.join(', ')}`)
      // Another app (Zoom, for one, uses ⌘⇧M) already owns these keys, so they silently do nothing: say so.
      const say = (): void =>
        void mainWindow?.webContents.send(IPC.uiCommand, {
          type: 'notice',
          tone: 'error',
          message: `Another app already uses ${failedShortcuts.map(prettyKeys).join(', ')}, so ${
            failedShortcuts.length === 1 ? 'it does' : 'they do'
          } nothing here. Pick different keys in Settings (${process.platform === 'darwin' ? '⌘' : 'Ctrl'} + ,).`
        } satisfies UiCommand)
      if (mainWindow?.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(say, 1500))
      else say()
    }
  }
  bindShortcuts()
  settings.onChange((s) => {
    bindShortcuts()
    if (mainWindow) applyOverlaySettings(mainWindow, s.overlay)
    // Keep the page in step (its mouse-mode chip), also for changes made by global shortcuts.
    mainWindow?.webContents.send(IPC.settingsChanged, settings.getPublic())
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = openWindow()
  })
})

app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
