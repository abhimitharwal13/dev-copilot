# License keys

Installed builds of Dev Copilot open an **Activate** window until a valid license key is entered.
Running from source (`npm run dev`) needs no key; set `DEV_COPILOT_REQUIRE_LICENSE=1` to try the activation window there.

## How it works

- Each key is signed with an Ed25519 **private key** that only you hold. The app contains only the matching **public key** (`src/main/license/publicKey.ts`), so it can check keys but nobody can make new ones from the app.
- Each key is **bound to one computer**. The app shows a machine code (`XXXX-XXXX-XXXX-XXXX`, derived from the OS hardware id). A key works only on the computer whose code it names, so passing a key to a friend, or copying the app's data folder, does not work.
- Keys can carry an **expiry** (`--days`) and can be **revoked** (the id goes into `src/main/license/revoked.ts`, effective from the next build).
- Everything is checked offline, in the main process, before any window, shortcut or provider starts. There is no server and no database yet.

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

## Later: automatic keys

The format is ready for a small server: a "request access" form sends the machine code, you approve, the server runs the same signing step and emails the key, and its database replaces `issued.jsonl` (one row per machine, which is what stops a key being reused).

## Source protection (what an installed build does)

- The main process (prompts, providers, the license check) ships as **V8 bytecode** (`out/main/index.jsc`), not JavaScript. The preload and page are minified, with no source maps.
- **Electron fuses** (`package.json` → `build.electronFuses`): no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, the app loads only from its `app.asar`, and on macOS and Windows the asar's hash is checked at startup, so an edited `app.asar` refuses to run.
- DevTools are off in every window, and the app exits if started with `--remote-debugging-port` or `--inspect`.

No desktop app can be made impossible to crack: someone skilled and determined can still decompile bytecode or patch the binary, and prompt text inside the bytecode can be read as strings. These steps stop casual copying, unzipping the app to read its source, and simple key sharing.
