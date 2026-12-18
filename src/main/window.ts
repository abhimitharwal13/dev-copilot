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
    // With click-through, the mouse reaches the overlay only over its controls; one click should press them.
    acceptFirstMouse: true,
    title: 'Dev Copilot',
    // No vibrancy: its blur hides the page behind. Translucency comes from the CSS alpha alone.
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  // Ask the OS to exclude this window from screen capture where supported.
  win.setContentProtection(true)
  applyOverlaySettings(win, overlay)
  // macOS can drop the ignore-mouse flag and the window level when a hidden or minimized window
  // comes back (or another app goes full screen), so set both again.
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

/** The page reports whether the pointer is over one of its controls. */
export function setPointerOverControls(win: BrowserWindow, over: boolean): void {
  if (over === overControls) return
  overControls = over
  applyMouse(win)
}

export function applyOverlaySettings(win: BrowserWindow, overlay: OverlaySettings): void {
  zoom = overlay.zoom
  win.webContents.setZoomFactor(zoom)
  // Click-through: the mouse works the app behind (drawing, scrolling) except over the overlay's controls.
  clickThrough = overlay.clickThrough
  applyMouse(win)
  // macOS gives each full-screen app (a full-screen Chrome, say) its own Space; without this the overlay
  // stays behind on the desktop Space and never shows over it.
  // Only when it changes: each call briefly turns the app into a background (UI element) process,
  // which on every opacity or zoom change knocked the overlay out of keyboard focus.
  if (process.platform === 'darwin' && onAllWorkspaces !== overlay.alwaysOnTop) {
    onAllWorkspaces = overlay.alwaysOnTop
    win.setVisibleOnAllWorkspaces(overlay.alwaysOnTop, { visibleOnFullScreen: overlay.alwaysOnTop })
  }
  // After the Spaces call, which can drop the window back to the normal level.
  // 'screen-saver' keeps the overlay above other windows, including a full-screen browser.
  alwaysOnTop = overlay.alwaysOnTop
  win.setAlwaysOnTop(overlay.alwaysOnTop, 'screen-saver')
}

/** Brings the overlay forward and gives it keyboard focus. */
export function showAndFocus(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore()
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
