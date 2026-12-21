import './styles/activate.css'
import type { LicenseStatus } from '../../shared/ipc'

/**
 * The activation window: request a key from the license server (when one is set up), or show the
 * machine code and take a pasted key. Works from the keyboard alone: Tab moves between fields,
 * Enter in the name or contact field sends the request, Enter in the key box activates.
 */
const api = window.devCopilot.license
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const codeEl = $('machine-code')
const keyEl = $<HTMLTextAreaElement>('key')
const nameEl = $<HTMLInputElement>('name')
const contactEl = $<HTMLInputElement>('contact')
const requestBtn = $<HTMLButtonElement>('request')
const requestStateEl = $('request-state')
const messageEl = $('message')
const activateBtn = $<HTMLButtonElement>('activate')
const isMac = navigator.userAgent.includes('Mac')
$('copy-keys').textContent = isMac ? '⌘⇧C' : 'Ctrl+Shift+C'
let online = false
let firstStatus = true

function say(text: string, tone: 'ok' | 'err' | '' = ''): void {
  messageEl.textContent = text
  messageEl.className = `message ${tone}`
}

function sayRequest(text: string, tone: 'ok' | 'err' | 'wait' | '' = ''): void {
  requestStateEl.textContent = text
  requestStateEl.className = `request-state ${tone}`
}

function show(status: LicenseStatus): void {
  codeEl.textContent = status.machineCode
  if (status.online && !online) {
    online = true
    $('request-section').hidden = false
    $('code-label').textContent = "Or send this computer's code to Abhi yourself"
    $('key-label').textContent = 'Paste a key you received'
  }
  const waiting = status.request?.status === 'pending'
  nameEl.disabled = contactEl.disabled = requestBtn.disabled = waiting || status.licensed
  if (status.licensed) {
    sayRequest('')
    say(`Activated for ${status.licensedTo}. Opening Dev Copilot…`, 'ok')
    return
  }
  if (waiting) {
    if (!nameEl.value) nameEl.value = status.request!.name
    sayRequest(`Request sent as ${status.request!.name}. Waiting for Abhi to approve it; this window opens the app as soon as he does.`, 'wait')
  } else if (status.request?.status === 'rejected') {
    sayRequest('Abhi declined this request. Contact him directly, or send a new request.', 'err')
  } else {
    sayRequest('')
  }
  if (status.error) say(status.error, 'err')
  if (firstStatus) {
    firstStatus = false
    ;(online && !waiting ? nameEl : keyEl).focus()
  }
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

async function request(): Promise<void> {
  if (!nameEl.value.trim()) {
    say('Type your name first.', 'err')
    nameEl.focus()
    return
  }
  requestBtn.disabled = true
  say('')
  sayRequest('Sending…')
  const status = await api.request({ name: nameEl.value, contact: contactEl.value })
  if (status.error && !status.request) sayRequest('')
  requestBtn.disabled = false
  show(status)
}

$('copy').addEventListener('click', () => void copyCode())
activateBtn.addEventListener('click', () => void activate())
requestBtn.addEventListener('click', () => void request())
$('quit').addEventListener('click', () => api.quit())
document.addEventListener('keydown', (event) => {
  const mod = isMac ? event.metaKey : event.ctrlKey
  const inRequest = event.target === nameEl || event.target === contactEl || event.target === requestBtn
  if (event.key === 'Escape') api.quit()
  else if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void (inRequest ? request() : activate())
  } else if (mod && event.shiftKey && event.key.toLowerCase() === 'c') {
    event.preventDefault()
    void copyCode()
  }
})

api.onChanged(show)
void api.status().then(show)
