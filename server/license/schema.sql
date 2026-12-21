-- Dev Copilot license server database (Cloudflare D1, SQLite).
-- Safe to run again: every statement is IF NOT EXISTS.

-- Someone asked for a key from the app's activation window. Abhi approves or rejects each one.
CREATE TABLE IF NOT EXISTS requests (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL,              -- sha256 of the secret the app polls with
  name        TEXT NOT NULL,
  contact     TEXT,
  note        TEXT,
  machine     TEXT NOT NULL,              -- XXXX-XXXX-XXXX-XXXX
  platform    TEXT,
  ip          TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  created_at  INTEGER NOT NULL,           -- Unix seconds
  decided_at  INTEGER,
  key_id      TEXT
);
CREATE INDEX IF NOT EXISTS requests_status ON requests(status, created_at);
CREATE INDEX IF NOT EXISTS requests_ip ON requests(ip, created_at);
-- At most one open request per computer.
CREATE UNIQUE INDEX IF NOT EXISTS requests_one_pending_per_machine ON requests(machine) WHERE status = 'pending';

-- Every key ever issued. This replaces issued.jsonl.
CREATE TABLE IF NOT EXISTS keys (
  id            TEXT PRIMARY KEY,
  to_name       TEXT NOT NULL,
  machine       TEXT NOT NULL,
  issued_at     INTEGER NOT NULL,
  expires_at    INTEGER,
  key           TEXT NOT NULL,
  request_id    TEXT,
  revoked_at    INTEGER,
  revoke_reason TEXT,
  last_seen_at  INTEGER,
  last_seen_ip  TEXT
);
-- One working key per computer: a second one can only be issued after the first is revoked.
CREATE UNIQUE INDEX IF NOT EXISTS keys_one_live_per_machine ON keys(machine) WHERE revoked_at IS NULL;

-- What happened, for the admin page.
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,
  key_id   TEXT,
  machine  TEXT,
  detail   TEXT
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
