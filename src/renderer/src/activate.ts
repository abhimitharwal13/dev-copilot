import './styles/activate.css'
import type { LicenseStatus } from '../../shared/ipc'

/** The activation window: shows the machine code, takes a key. Works from the keyboard alone. */
const api = window.devCopilot.license
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const codeEl = $('machine-code')
const keyEl = $<HTMLTextAreaElement>('key')
const messageEl = $('message')
const activateBtn = $<HTMLButtonElement>('activate')
const isMac = navigator.userAgent.includes('Mac')
$('copy-keys').textContent = isMac ? '⌘⇧C' : 'Ctrl+Shift+C'

function say(text: string, tone: 'ok' | 'err' | '' = ''): void {
  messageEl.textContent = text
  messageEl.className = `message ${tone}`
}

function show(status: LicenseStatus): void {
  codeEl.textContent = status.machineCode
  if (status.licensed) say(`Activated for ${status.licensedTo}. Opening Dev Copilot…`, 'ok')
  else if (status.error) say(status.error, 'err')
}

async function copyCode(): Promise<void> {
  await navigator.clipboard.writeText(codeEl.textContent ?? '')
  say('Machine code copied. Send it to Abhi to get your key.', 'ok')
}

async function activate(): Promise<void> {
  activateBtn.disabled = true
  say('Checking…')
  try {
    show(await api.activate(keyEl.value))
  } finally {
    activateBtn.disabled = false
  }
}

$('copy').addEventListener('click', () => void copyCode())
activateBtn.addEventListener('click', () => void activate())
$('quit').addEventListener('click', () => api.quit())
document.addEventListener('keydown', (event) => {
  const mod = isMac ? event.metaKey : event.ctrlKey
  if (event.key === 'Escape') api.quit()
  else if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void activate()
  } else if (mod && event.shiftKey && event.key.toLowerCase() === 'c') {
    event.preventDefault()
    void copyCode()
  }
})

void api.status().then(show)
keyEl.focus()
