# Dev Copilot license server

A Cloudflare Worker with a D1 (SQLite) database, on Cloudflare's free plan and a free `*.workers.dev` address.

- People press **Request** in the app's Activate window. The request lands on **`/admin`**, where you approve (optionally with an expiry in days) or reject it.
- On approval the Worker signs a `DCK1.` key with the same Ed25519 key as `scripts/license/keygen.mjs`. The waiting app picks it up within about 10 seconds and opens. Keys still verify offline in the app; the server only issues and revokes them.
- **One working key per computer** (a database rule). A second key for the same computer needs the first revoked, or "Replace key" on the admin page. If someone wipes the app's data, asking again from the same computer hands back their existing key (harmless: it only works on that computer).
- **Revocation works everywhere.** The app re-checks its key at launch and every 6 hours. A revoked key is deleted and blocked on that computer and the app asks for a new key. Offline, the app keeps working for 14 days since its last successful check, then needs to reach the server once.
- **Tamper lock-downs are reported.** When the app locks itself (debugger, DevTools, edited record), it reports the key on its next launch and the server revokes it.
- Keys made offline with `keygen.mjs` are adopted automatically the first time an app checks them.

## Free-tier limits

100,000 Worker requests a day and 5 GB of D1. Each running app makes about 5 calls a day, so this covers thousands of users.

## First-time setup (once)

```bash
cd server/license
npm install
npx wrangler login                                   # opens the browser: sign up / sign in to Cloudflare
npx wrangler d1 create dev-copilot-licenses          # paste the printed database_id into wrangler.toml
npm run db:init                                      # creates the tables
npx wrangler secret put LICENSE_PRIVATE_KEY < ~/claude/dev-copilot-license/private.pem
npx wrangler secret put ADMIN_TOKEN                  # type a long password for /admin
npm run deploy                                       # prints https://dev-copilot-license.<you>.workers.dev
```

Then put that address into `src/main/license/serverUrl.ts` and rebuild the app. Builds without an address keep working offline-only.

Optional: `npx wrangler secret put NOTIFY_URL` with an [ntfy.sh](https://ntfy.sh) topic URL (free push notifications to your phone) or a Discord/Slack webhook, to get pinged on every new request.

## Day to day

- Open `https://dev-copilot-license.<you>.workers.dev/admin`, sign in with `ADMIN_TOKEN`.
- **Requests**: approve or reject. Leave "days" empty for a key that never expires.
- **Keys**: every key, when each computer last checked in, revoke.
- **Issue a key**: for someone who sent you their machine code directly.
- **History**: requests, approvals, revokes, tamper reports.

Changing the Worker later: edit `src/`, then `npm run deploy`. Changing the tables: add `IF NOT EXISTS` statements to `schema.sql` and run `npm run db:init` again.

## Testing locally

```bash
openssl genpkey -algorithm ed25519 -out /tmp/test.pem && openssl pkey -in /tmp/test.pem -pubout -out /tmp/test.pub
# .dev.vars (git-ignored): LICENSE_PRIVATE_KEY="<test.pem>", LICENSE_PUBLIC_KEY="<test.pub>", ADMIN_TOKEN="test-admin-token-1234567890"
npm run db:init:local && npx wrangler dev --port 8787
LICENSE_SERVER=http://localhost:8787 ADMIN_TOKEN=test-admin-token-1234567890 PUBLIC_KEY_FILE=/tmp/test.pub npm test
```

Point a source build of the app at it with `DEV_COPILOT_REQUIRE_LICENSE=1 DEV_COPILOT_LICENSE_SERVER=http://localhost:8787 npm run dev` (installed builds ignore that variable).

## Keeping the signing key safe

`LICENSE_PRIVATE_KEY` lives only as a Cloudflare secret (encrypted, never shown again) and in your own backup of `private.pem`. Never commit it or paste it into `wrangler.toml`. Anyone with it can make keys. If it leaks: run `keygen.mjs init --force`, ship a build with the new public key, update both the secret and `LICENSE_PUBLIC_KEY` in `wrangler.toml`, and re-issue keys.
