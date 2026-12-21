import { join } from 'node:path'
import { app, BrowserWindow, screen, shell } from 'electron'
import type { OverlaySettings } from '../shared/types'

/**
 * A frameless, transparent, always-on-top overlay. The page paints a
 * semi-transparent background (see `--bg-alpha` in app.css) so the screen
 * behind stays visible while text stays fully opaque.
 */
export function createOverlayWindow(overlay: OverlaySettings): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay()
  const width = Math.min(1100, Math.round(workArea.width * 0.6))
  const height = Math.min(820, Math.round(workArea.height * 0.85))
  const win = new BrowserWindow({
    width,
    height,
    x: workArea.x + workArea.width - width - 24,
    y: workArea.y + 24,
    minWidth: 560,
    minHeight: 400,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    alwaysOnTop: overlay.alwaysOnTop,
    // A HUD, not an app window: Ctrl/⌘+Shift+Space brings it back.
    skipTaskbar: true,
    // macOS: an NSPanel, like Spotlight. A panel can float over another app's full-screen Space and
    // take the keyboard without macOS switching Spaces; an ordinary window gets pulled back to the desktop.
    ...(process.platform === 'darwin' ? { type: 'panel' as const, fullscreenable: false } : {}),
    // With click-through, the mouse reaches the overlay only over its controls; one click should press them.
    acceptFirstMouse: true,
    title: 'Dev Copilot',
    // No vibrancy: its blur hides the page behind. Translucency comes from the CSS alpha alone.
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // No DevTools in installed builds, so the page's code and memory can't be inspected.
      devTools: !app.isPackaged
    }
  })
  // Ask the OS to exclude this window from screen capture where supported.
  win.setContentProtection(true)
  applyOverlaySettings(win, overlay)
  // macOS can drop the ignore-mouse flag and the window level when a hidden or minimized window
  // comes back (or another app goes full screen), so set both again.
  win.on('hide', () => setPointerOverControls(win, false))
  for (const event of ['show', 'restore', 'focus'] as const) {
    win.on(event as 'show', () => {
      applyMouse(win)
      if (alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver')
    })
  }
  // Chromium resets zoom on navigation and can remember a stray zoom per page; the setting always wins.
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(zoom))
  win.once('ready-to-show', () => win.show())

  // Links in answers open in the system browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
  return win
}

/** Text size from settings, re-applied after every page load. */
let zoom = 1
let clickThrough = true
/** True while the pointer is over a button, the prompt box or another control (reported by the page). */
let overControls = false
let alwaysOnTop = true
let onAllWorkspaces: boolean | undefined

/**
 * Click-through lets the mouse work the app behind, except over the overlay's own controls.
 * `forward` keeps mouse-move events coming to the page, so it can say when the pointer is over one.
 */
function applyMouse(win: BrowserWindow): void {
  win.setIgnoreMouseEvents(clickThrough && !overControls, { forward: true })
}

let watchdog: ReturnType<typeof setInterval> | undefined

/** The page reports whether the pointer is over one of its controls. */
export function setPointerOverControls(win: BrowserWindow, over: boolean): void {
  if (over === overControls) return
  overControls = over
  applyMouse(win)
  clearInterval(watchdog)
  watchdog = undefined
  if (!over) return
  // The page can miss the pointer leaving (a fast exit, the window hiding). While the overlay is
  // taking the mouse, check that the pointer is really still on it, so clicks never stay blocked.
  watchdog = setInterval(() => {
    if (win.isDestroyed()) return clearInterval(watchdog)
    const p = screen.getCursorScreenPoint()
    const b = win.getBounds()
    const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
    if (!win.isVisible() || !inside) setPointerOverControls(win, false)
  }, 150)
}

export function applyOverlaySettings(win: BrowserWindow, overlay: OverlaySettings): void {
  zoom = overlay.zoom
  win.webContents.setZoomFactor(zoom)
  // Click-through: the mouse works the app behind (drawing, scrolling) except over the overlay's controls.
  clickThrough = overlay.clickThrough
  applyMouse(win)
  // macOS gives each full-screen app (a full-screen Chrome, say) its own Space; without this the overlay
  // stays behind on the desktop Space and never shows over it.
  if (process.platform === 'darwin' && onAllWorkspaces !== overlay.alwaysOnTop) {
    onAllWorkspaces = overlay.alwaysOnTop
    joinAllSpaces(win, overlay.alwaysOnTop)
  }
  // After the Spaces call, which can drop the window back to the normal level.
  // 'screen-saver' keeps the overlay above other windows, including a full-screen browser.
  alwaysOnTop = overlay.alwaysOnTop
  win.setAlwaysOnTop(overlay.alwaysOnTop, 'screen-saver')
}

/**
 * macOS: show the window on every Space, full-screen ones included. The app runs as a dock-less
 * accessory (see index.ts), so the process-type switch Electron would otherwise do is skipped:
 * that switch made the app a regular one again, and activating a regular app makes macOS jump
 * to the Space it last used (e.g. away from Chrome to the Space with Zoom).
 */
export function joinAllSpaces(win: BrowserWindow, on = true): void {
  win.setVisibleOnAllWorkspaces(on, { visibleOnFullScreen: on, skipTransformProcessType: true })
}

/** Brings the overlay forward, on the Space you are in, and gives it keyboard focus. */
export function showAndFocus(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore()
  if (process.platform === 'darwin' && alwaysOnTop) joinAllSpaces(win)
  win.show()
  // macOS only lets a background app take the keyboard when it asks to steal focus; without
  // this the overlay shows but keys (Esc, typing) still go to the app underneath.
  if (process.platform === 'darwin') app.focus({ steal: true })
  if (alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver')
  win.moveTop()
  win.focus()
  win.webContents.focus()
}

const MOVE_STEP = 48

/** Moves the window by one step, keeping it on the display it is on. */
export function nudgeWindow(win: BrowserWindow, direction: 'Left' | 'Right' | 'Up' | 'Down'): void {
  const bounds = win.getBounds()
  const { workArea } = screen.getDisplayMatching(bounds)
  const dx = direction === 'Left' ? -MOVE_STEP : direction === 'Right' ? MOVE_STEP : 0
  const dy = direction === 'Up' ? -MOVE_STEP : direction === 'Down' ? MOVE_STEP : 0
  const x = Math.min(Math.max(bounds.x + dx, workArea.x), workArea.x + workArea.width - bounds.width)
  const y = Math.min(Math.max(bounds.y + dy, workArea.y), workArea.y + workArea.height - bounds.height)
  win.setPosition(x, y)
}
