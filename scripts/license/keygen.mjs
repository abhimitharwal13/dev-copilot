#!/usr/bin/env node
// Makes Dev Copilot license keys. Only the person holding the private key can run this.
//
//   node scripts/license/keygen.mjs init                     one time: make the signing key pair
//   node scripts/license/keygen.mjs issue --to "Riya" --machine ABCD-EFGH-JKMN-PQRS [--days 365]
//   node scripts/license/keygen.mjs list                     every key issued so far
//   node scripts/license/keygen.mjs revoke <key id>          stop a key working in the next build
//   node scripts/license/keygen.mjs this-machine             this computer's machine code
//
// The private key and the issue log live in $DEV_COPILOT_LICENSE_DIR (default ~/.dev-copilot-license).
// Never commit that folder. Key format: see src/main/license/licenseKey.ts.
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = process.env.DEV_COPILOT_LICENSE_DIR || join(homedir(), '.dev-copilot-license')
const PRIVATE = join(DIR, 'private.pem')
const LOG = join(DIR, 'issued.jsonl')
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const APP_PUBLIC_KEY = join(REPO, 'src/main/license/publicKey.ts')
const APP_REVOKED = join(REPO, 'src/main/license/revoked.ts')

function fail(message) {
  console.error(message)
  process.exit(1)
}

function args(list) {
  const out = { _: [] }
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) {
      const next = list[i + 1]
      if (next === undefined || next.startsWith('--')) out[list[i].slice(2)] = true
      else out[list[i].slice(2)] = list[++i]
    } else out._.push(list[i])
  }
  return out
}

function normalizeMachineCode(code) {
  const clean = String(code).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(clean)) fail(`"${code}" is not a machine code (expected XXXX-XXXX-XXXX-XXXX).`)
  return clean.match(/.{4}/g).join('-')
}

// Same as machineCodeFrom() and getMachineCode() in src/main/license; test/license.test.ts keeps them in step.
function thisMachineCode() {
  let id = ''
  if (process.platform === 'darwin') {
    const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' })
    const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1]
    const serial = /"IOPlatformSerialNumber"\s*=\s*"([^"]+)"/.exec(out)?.[1] ?? ''
    if (uuid) id = `${uuid}|${serial}`
  } else if (process.platform === 'win32') {
    const query = (key, value) => {
      try {
        const out = execFileSync('reg', ['query', key, '/v', value], { encoding: 'utf8' })
        return new RegExp(`${value}\\s+REG_SZ\\s+(\\S+)`, 'i').exec(out)?.[1] ?? ''
      } catch {
        return ''
      }
    }
    const guid = query('HKLM\\SOFTWARE\\Microsoft\\Cryptography', 'MachineGuid')
    if (guid) id = `${guid}|${query('HKLM\\SYSTEM\\HardwareConfig', 'LastConfig').replace(/[{}]/g, '')}`
  } else {
    for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) if (!id && existsSync(path)) id = readFileSync(path, 'utf8').trim()
  }
  if (!id) fail('Could not read this computer’s hardware id.')
  const digest = createHash('sha256').update(`dev-copilot-machine:${id.trim().toLowerCase()}`).digest()
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  let bits = 0, value = 0, out = ''
  for (const byte of digest.subarray(0, 10)) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out.match(/.{4}/g).join('-')
}

function readLog() {
  if (!existsSync(LOG)) return []
  return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function writePublicKeyIntoApp(pem) {
  if (!existsSync(APP_PUBLIC_KEY)) return false
  const src = readFileSync(APP_PUBLIC_KEY, 'utf8').replace(/LICENSE_PUBLIC_KEY_PEM = `[^`]*`/, `LICENSE_PUBLIC_KEY_PEM = \`${pem.trim()}\``)
  writeFileSync(APP_PUBLIC_KEY, src)
  return true
}

const [command, ...rest] = process.argv.slice(2)
const opts = args(rest)

if (command === 'init') {
  if (existsSync(PRIVATE) && !opts.force) {
    fail(`A signing key already exists in ${DIR}. Making a new one would break every key already issued.`)
  }
  mkdirSync(DIR, { recursive: true, mode: 0o700 })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(PRIVATE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  writeFileSync(join(DIR, 'public.pem'), pem)
  console.log(`Signing key saved in ${DIR}. Keep a backup of private.pem somewhere safe.`)
  if (writePublicKeyIntoApp(pem)) console.log(`Public key written into ${APP_PUBLIC_KEY}. Rebuild the app.`)
  else console.log(pem)
} else if (command === 'issue') {
  if (!existsSync(PRIVATE)) fail(`No signing key in ${DIR}. Run "init" first, or point DEV_COPILOT_LICENSE_DIR at it.`)
  if (!opts.to || opts.to === true) fail('Say who the key is for: --to "Name"')
  if (!opts.machine || opts.machine === true) fail('Give the machine code the app shows: --machine XXXX-XXXX-XXXX-XXXX')
  const machine = normalizeMachineCode(opts.machine)
  const earlier = readLog().filter((entry) => entry.machine === machine && !entry.revoked)
  if (earlier.length && !opts.again) {
    fail(
      `Machine ${machine} already has key ${earlier[0].id} (issued to ${earlier[0].to}). ` +
        'Add --again to issue another one for the same computer anyway.'
    )
  }
  const iat = Math.floor(Date.now() / 1000)
  const payload = { v: 1, id: randomBytes(6).toString('hex'), to: String(opts.to), m: machine, iat }
  if (opts.days) payload.exp = iat + Math.round(Number(opts.days) * 86400)
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = sign(null, Buffer.from(`DCK1.${body}`), createPrivateKey(readFileSync(PRIVATE)))
  const key = `DCK1.${body}.${signature.toString('base64url')}`
  appendFileSync(LOG, `${JSON.stringify({ id: payload.id, to: payload.to, machine, issued: new Date(iat * 1000).toISOString(), expires: payload.exp ? new Date(payload.exp * 1000).toISOString() : null, key })}\n`)
  if (opts.json) console.log(JSON.stringify({ ...payload, key }))
  else {
    console.log(`Key ${payload.id} for ${payload.to}, machine ${machine}${payload.exp ? `, expires ${new Date(payload.exp * 1000).toDateString()}` : ''}:\n`)
    console.log(key)
  }
} else if (command === 'this-machine') {
  console.log(thisMachineCode())
} else if (command === 'list') {
  const log = readLog()
  if (!log.length) console.log('No keys issued yet.')
  for (const e of log) console.log(`${e.id}  ${e.machine}  ${e.issued.slice(0, 10)}  ${e.expires ? `until ${e.expires.slice(0, 10)}` : 'no expiry'}  ${e.revoked ? 'REVOKED  ' : ''}${e.to}`)
} else if (command === 'revoke') {
  const id = opts._[0]
  if (!id) fail('Which key? revoke <key id> (see "list").')
  const log = readLog()
  if (!log.some((e) => e.id === id)) fail(`No key ${id} in the issue log.`)
  writeFileSync(LOG, log.map((e) => JSON.stringify(e.id === id ? { ...e, revoked: new Date().toISOString() } : e)).join('\n') + '\n')
  const src = readFileSync(APP_REVOKED, 'utf8')
  const match = /REVOKED_KEY_IDS: readonly string\[\] = \[([^\]]*)\]/.exec(src)
  const ids = new Set((match?.[1] ?? '').split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean))
  ids.add(id)
  writeFileSync(APP_REVOKED, src.replace(/REVOKED_KEY_IDS: readonly string\[\] = \[[^\]]*\]/, `REVOKED_KEY_IDS: readonly string[] = [${[...ids].map((i) => `'${i}'`).join(', ')}]`))
  console.log(`Key ${id} revoked. Rebuild and ship the app so it stops working.`)
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 10).join('\n').replace(/^\/\/ ?/gm, ''))
  if (command) process.exit(1)
}
