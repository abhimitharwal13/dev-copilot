/**
 * The /admin page: Abhi approves or rejects key requests, sees every key, revokes keys.
 * One self-contained page; the admin password stays in this browser's localStorage only.
 * Everything a user typed (names, notes) is set with textContent, never as HTML.
 */
export const ADMIN_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dev Copilot licenses</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --panel:#171a21; --line:#272b35; --text:#e6e8ee; --muted:#8a90a0; --accent:#6aa8ff; --ok:#4cc38a; --err:#ff6b6b; --warn:#f0b44c; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin:0; font:14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; gap:12px; align-items:center; padding:14px 20px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  header h1 { font-size:16px; margin:0 12px 0 0; }
  nav button { background:none; border:1px solid transparent; color:var(--muted); padding:6px 10px; border-radius:6px; cursor:pointer; font:inherit; }
  nav button.on { color:var(--text); border-color:var(--line); background:var(--panel); }
  main { padding:20px; max-width:1100px; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:500; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  code { font:12px ui-monospace, SFMono-Regular, Menlo, monospace; white-space:nowrap; }
  .muted { color:var(--muted); }
  .warn { color:var(--warn); }
  .err { color:var(--err); }
  .ok { color:var(--ok); }
  button.act { font:inherit; padding:5px 10px; border-radius:6px; border:1px solid var(--line); background:var(--panel); color:var(--text); cursor:pointer; margin-right:6px; }
  button.act.primary { background:var(--accent); border-color:var(--accent); color:#0b1020; font-weight:600; }
  button.act.danger { color:var(--err); }
  input { font:inherit; padding:6px 8px; border-radius:6px; border:1px solid var(--line); background:var(--panel); color:var(--text); }
  input.days { width:70px; }
  form.row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:16px; }
  #msg { min-height:20px; margin-bottom:12px; }
  .keytext { word-break:break-all; max-width:420px; display:inline-block; }
  .empty { padding:30px 0; color:var(--muted); }
</style>
</head>
<body>
<header>
  <h1>Dev Copilot licenses</h1>
  <nav>
    <button data-tab="pending" class="on">Requests <span id="pending-count"></span></button>
    <button data-tab="keys">Keys</button>
    <button data-tab="issue">Issue a key</button>
    <button data-tab="history">History</button>
  </nav>
  <span style="flex:1"></span>
  <button class="act" id="logout">Sign out</button>
</header>
<main>
  <form id="login" class="row" hidden>
    <label for="pw">Admin password</label>
    <input id="pw" type="password" autocomplete="current-password" size="32" autofocus>
    <button class="act primary">Sign in</button>
  </form>
  <div id="msg" role="status"></div>
  <section id="view"></section>
</main>
<script>
const $ = (sel) => document.querySelector(sel)
let token = localStorage.getItem('dc-admin') || ''
let tab = 'pending'

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else e.setAttribute(k, v)
  }
  for (const kid of kids) if (kid != null) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
  return e
}
const when = (s) => s ? new Date(s * 1000).toLocaleString() : ''
function say(text, tone = '') { const m = $('#msg'); m.textContent = text; m.className = tone }

async function api(path, opts = {}) {
  const res = await fetch('/v1/admin/' + path, {
    method: opts.body ? 'POST' : (opts.method || 'GET'),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) { token = ''; localStorage.removeItem('dc-admin'); showLogin(); throw new Error(data.error || 'Sign in again.') }
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status))
  return data
}

function showLogin() { $('#login').hidden = false; $('#view').replaceChildren(); $('#pw').focus() }

function table(headers, rows) {
  if (!rows.length) return el('p', { class: 'empty' }, 'Nothing here yet.')
  return el('table', {}, el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', {}, h)))), el('tbody', {}, ...rows))
}

async function renderPending() {
  const rows = await api('requests?status=pending')
  $('#pending-count').textContent = rows.length ? '(' + rows.length + ')' : ''
  $('#view').replaceChildren(table(['Who', 'Computer', 'Asked', 'Expires after', ''], rows.map((r) => {
    const daysInput = el('input', { class: 'days', type: 'number', min: '1', placeholder: 'never', title: 'Days until the key expires; empty = never' })
    const approve = async (replace) => {
      try {
        const k = await api('requests/' + r.id + '/approve', { body: { days: daysInput.value || undefined, replace } })
        say('Approved. Key ' + k.id + ' issued to ' + k.to_name + '; their app picks it up within a few seconds.', 'ok')
        render()
      } catch (e) { say(e.message, 'err') }
    }
    return el('tr', {},
      el('td', {}, el('strong', {}, r.name), r.contact ? el('div', { class: 'muted' }, r.contact) : null, r.note ? el('div', {}, r.note) : null),
      el('td', {}, el('code', {}, r.machine), el('div', { class: 'muted' }, r.platform || ''),
        r.liveKey ? el('div', { class: 'warn' }, 'Already has key ' + r.liveKey.id + ' (' + r.liveKey.to_name + ')') : null),
      el('td', {}, when(r.created_at), el('div', { class: 'muted' }, r.ip || '')),
      el('td', {}, daysInput, el('span', { class: 'muted' }, ' days')),
      el('td', {},
        r.liveKey
          ? el('button', { class: 'act primary', onclick: () => confirm('Revoke key ' + r.liveKey.id + ' and issue a new one?') && approve(true) }, 'Replace key')
          : el('button', { class: 'act primary', onclick: () => approve(false) }, 'Approve'),
        el('button', { class: 'act danger', onclick: async () => {
          try { await api('requests/' + r.id + '/reject', { body: {} }); say('Rejected ' + r.name + '.'); render() } catch (e) { say(e.message, 'err') }
        } }, 'Reject'))
    )
  })))
}

async function renderKeys() {
  const rows = await api('keys')
  $('#view').replaceChildren(table(['Key', 'Issued to', 'Computer', 'Issued', 'Last seen', 'State', ''], rows.map((k) => {
    const expired = k.expires_at && k.expires_at * 1000 < Date.now()
    const state = k.revoked_at
      ? el('span', { class: 'err' }, 'Revoked ' + when(k.revoked_at), el('div', { class: 'muted' }, k.revoke_reason || ''))
      : expired ? el('span', { class: 'warn' }, 'Expired') : el('span', { class: 'ok' }, k.expires_at ? 'Until ' + when(k.expires_at) : 'Active')
    return el('tr', {},
      el('td', {}, el('code', {}, k.id)),
      el('td', {}, k.to_name),
      el('td', {}, el('code', {}, k.machine)),
      el('td', {}, when(k.issued_at)),
      el('td', {}, when(k.last_seen_at), el('div', { class: 'muted' }, k.last_seen_ip || '')),
      el('td', {}, state),
      el('td', {},
        el('button', { class: 'act', onclick: async () => { await navigator.clipboard.writeText(k.key); say('Key ' + k.id + ' copied.', 'ok') } }, 'Copy key'),
        k.revoked_at ? null : el('button', { class: 'act danger', onclick: async () => {
          const reason = prompt('Revoke key ' + k.id + ' (' + k.to_name + ')? It stops working on their computer the next time the app checks (within 6 hours, or at launch). Reason:', 'revoked by Abhi')
          if (reason === null) return
          try { await api('keys/' + k.id + '/revoke', { body: { reason } }); say('Revoked ' + k.id + '.', 'ok'); render() } catch (e) { say(e.message, 'err') }
        } }, 'Revoke'))
    )
  })))
}

function renderIssue() {
  const to = el('input', { placeholder: 'Name', required: '' })
  const machine = el('input', { placeholder: 'XXXX-XXXX-XXXX-XXXX', required: '', size: '22' })
  const d = el('input', { class: 'days', type: 'number', min: '1', placeholder: 'never' })
  const out = el('div')
  const form = el('form', { class: 'row', onsubmit: async (e) => {
    e.preventDefault()
    try {
      const k = await api('issue', { body: { to: to.value, machine: machine.value, days: d.value || undefined } })
      out.replaceChildren(el('p', { class: 'ok' }, 'Key ' + k.id + ' for ' + k.to_name + ':'), el('code', { class: 'keytext' }, k.key))
      say('')
    } catch (err) { say(err.message, 'err') }
  } }, to, machine, d, el('span', { class: 'muted' }, 'days'), el('button', { class: 'act primary' }, 'Issue key'))
  $('#view').replaceChildren(el('p', { class: 'muted' }, 'For someone who sent you their machine code directly. Usually they request from the app instead.'), form, out)
  to.focus()
}

async function renderHistory() {
  const rows = await api('events')
  $('#view').replaceChildren(table(['When', 'What', 'Key', 'Computer', 'Detail'], rows.map((e) =>
    el('tr', {}, el('td', {}, when(e.at)), el('td', {}, e.kind), el('td', {}, el('code', {}, e.key_id || '')), el('td', {}, el('code', {}, e.machine || '')), el('td', {}, e.detail || ''))
  )))
}

async function render() {
  if (!token) return showLogin()
  $('#login').hidden = true
  for (const b of document.querySelectorAll('nav button')) b.classList.toggle('on', b.dataset.tab === tab)
  try {
    if (tab === 'pending') await renderPending()
    else if (tab === 'keys') await renderKeys()
    else if (tab === 'issue') renderIssue()
    else await renderHistory()
  } catch (e) { say(e.message, 'err') }
}

$('#login').addEventListener('submit', (e) => { e.preventDefault(); token = $('#pw').value; localStorage.setItem('dc-admin', token); say(''); render() })
$('#logout').addEventListener('click', () => { token = ''; localStorage.removeItem('dc-admin'); showLogin() })
for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', () => { tab = b.dataset.tab; say(''); render() })
setInterval(() => { if (token && tab === 'pending' && !document.hidden) renderPending().catch(() => {}) }, 20000)
render()
</script>
</body>
</html>`
