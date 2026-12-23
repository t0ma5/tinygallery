-- The owner panel's own database (binding OWNER_DB), on a site with several clients and an owner panel:
--   npx wrangler d1 execute <owner database> --remote --file owner-schema.sql
-- See README, "Owner panel". The clients' galleries never read this database: what a client's site needs
-- from it (status, storage limit, prices, bills) is copied into that client's own database by the panel.

-- One row per client id of CLIENTS, made the first time the panel sees the client.
-- status: active, paused or closed. limit_bytes: NULL for no storage limit.
-- rates: JSON [{ "from": "YYYY-MM", "per_gb": 0.15, "vat": 25.5 }], vat optional (the BILLING setting's then).
-- version: goes up with every change that is copied to the client; the copy holds the same number.
CREATE TABLE IF NOT EXISTS clients (
	id TEXT PRIMARY KEY,
	status TEXT NOT NULL DEFAULT 'active',
	limit_bytes INTEGER,
	rates TEXT NOT NULL DEFAULT '[]',
	version INTEGER NOT NULL DEFAULT 1,
	note TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One row per client and finished month, written once and never worked out again: a later change of price or
-- of the recorded sizes does not touch it. Amounts in cents. paid_at: when it was marked paid (ms), or NULL.
CREATE TABLE IF NOT EXISTS bills (
	client_id TEXT NOT NULL,
	month TEXT NOT NULL,
	gb INTEGER NOT NULL,
	peak_bytes INTEGER NOT NULL,
	per_gb REAL NOT NULL,
	vat REAL NOT NULL,
	net INTEGER NOT NULL,
	tax INTEGER NOT NULL,
	total INTEGER NOT NULL,
	paid_at INTEGER,
	PRIMARY KEY (client_id, month)
);

-- What the owner did and when (ms). Never a password, a token or a link.
CREATE TABLE IF NOT EXISTS log (
	id INTEGER PRIMARY KEY,
	at INTEGER NOT NULL,
	client_id TEXT,
	action TEXT NOT NULL,
	detail TEXT
);

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT
);

CREATE TABLE IF NOT EXISTS login_attempts (
	ip TEXT NOT NULL,
	at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts(ip, at);
