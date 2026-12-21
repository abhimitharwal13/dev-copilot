# License keys

Installed builds of Dev Copilot open an **Activate** window until a valid license key is entered.
Running from source (`npm run dev`) needs no key; set `DEV_COPILOT_REQUIRE_LICENSE=1` to try the activation window there.

## How it works

- Each key is signed with an Ed25519 **private key** that only you hold. The app contains only the matching **public key** (`src/main/license/publicKey.ts`), so it can check keys but nobody can make new ones from the app.
- Each key is **bound to one computer**. The app shows a machine code (`XXXX-XXXX-XXXX-XXXX`, derived from the OS hardware id). A key works only on the computer whose code it names, so passing a key to a friend, or copying the app's data folder, does not work.
- Keys can carry an **expiry** (`--days`) and can be **revoked** (the id goes into `src/main/license/revoked.ts`, effective from the next build).
- Keys are checked offline, in the main process, before any window, shortcut or provider starts. With the license server set up, the app also re-checks the key online (see below).

## Giving someone access

1. They install and open the app, press **Copy** and send you their machine code.
2. You run:

   ```bash
   npm run license -- issue --to "Riya" --machine ABCD-EFGH-JKMN-PQRS            # forever
   npm run license -- issue --to "Riya" --machine ABCD-EFGH-JKMN-PQRS --days 30  # 30 days
   ```

3. Send them the `DCK1.…` key it prints. They paste it and press Enter.

`issue` refuses a second key for a machine that already has one (add `--again` when someone reinstalled their OS or lost the key). Other commands: `list`, `revoke <id>`, `this-machine`.

## The signing key

Kept in `$DEV_COPILOT_LICENSE_DIR`, default `~/.dev-copilot-license/` (`scripts/install-mac.sh` also looks in `~/claude/dev-copilot-license/` and licenses the owner's Mac automatically). The folder holds `private.pem` and `issued.jsonl`, the log of every key issued. **Never commit it and keep a backup**: losing `private.pem` means no new keys can be made for existing builds; leaking it means anyone can make keys. `init` makes a new pair, which invalidates every key issued so far.

## Online: requests, approvals and revocation

`server/license/` is a Cloudflare Worker that does this for you: people press **Request** in the Activate window, you approve on its `/admin` page, and the app activates itself. Revoking there stops a key on every computer within hours (no new build needed). See `server/license/README.md`. Once `src/main/license/serverUrl.ts` holds its address, this script is only needed for the odd manual key; the server adopts such keys the first time the app checks them.

## Source protection and tamper response (installed builds)

- **Bytecode + obfuscation.** The main process (prompts, providers, the license check) is first scrambled with javascript-obfuscator (every string moved into an RC4-encrypted table, names replaced, control flow shuffled), then compiled to **V8 bytecode** (`out/main/index.jsc`). `strings` on it shows no prompt text. The preload and page are minified, with no source maps.
- **Electron fuses** (`package.json` → `build.electronFuses`): no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, the app loads only from its `app.asar`, and on macOS and Windows the asar's hash is checked at startup, so an edited `app.asar` refuses to run. DevTools are off in every window.
- **Machine binding** uses two hardware ids where the OS has them (macOS: platform UUID + serial number; Windows: MachineGuid + SMBIOS UUID), so faking one is not enough.
- **Lock-down on tampering** (`src/main/license/gate.ts`, `tamper.ts`): starting the app with a debugger flag, a debugger attaching later (checked every 2 s), DevTools opening, dylib injection on macOS, editing the app's tamper record, or turning the clock back to stretch an expiring key all do the same thing: the key is **blocked on that computer**, the saved license is deleted, the user sees "Dev Copilot has been locked, ask Abhi for a new key", and the app quits. Pasting the same key again is refused. The record lives one folder above the app's data (`<appData>/.dc-ks`) and is sealed with an HMAC, so it survives deleting the app's settings and can't be edited by hand.

What this does not stop: someone skilled can still reverse-engineer V8 bytecode, patch the binary and re-sign it, or delete the hidden record by hand to unblock a key on their own computer. Offline protection can only raise the cost. The license server narrows this: a lock-down is reported and the key revoked on the server, so it stays blocked on every computer.
