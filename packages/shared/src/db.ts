import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export { DatabaseSync } from 'node:sqlite';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS deposit_address_pool (
  addr_hash         TEXT PRIMARY KEY,
  bech32m_address   TEXT NOT NULL UNIQUE,
  legacy_address    TEXT NOT NULL,
  network           TEXT NOT NULL,
  claimed_by_pubkey TEXT UNIQUE,
  claimed_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pool_unclaimed
  ON deposit_address_pool(network, claimed_by_pubkey)
  WHERE claimed_by_pubkey IS NULL;

CREATE TABLE IF NOT EXISTS invoices (
  id                    TEXT PRIMARY KEY,
  pubkey                TEXT NOT NULL,
  deposit_address       TEXT NOT NULL UNIQUE,
  legacy_address        TEXT NOT NULL,
  addr_hash             TEXT NOT NULL UNIQUE,
  network               TEXT NOT NULL DEFAULT 'devnet',
  required_grains       INTEGER NOT NULL,
  received_grains       INTEGER NOT NULL DEFAULT 0,
  confirmed_grains      INTEGER NOT NULL DEFAULT 0,
  confirmations         INTEGER NOT NULL DEFAULT 0,
  double_spend_detected INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'mempool', 'confirmed')),
  txid                  TEXT,
  backend_meta          TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  paid_at               INTEGER,
  confirmed_at          INTEGER
);

CREATE INDEX IF NOT EXISTS idx_invoices_pubkey ON invoices(pubkey);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

CREATE TABLE IF NOT EXISTS whitelist (
  pubkey       TEXT PRIMARY KEY,
  granted_at   INTEGER NOT NULL,
  grant_reason TEXT NOT NULL DEFAULT 'payment' CHECK (grant_reason IN ('payment', 'seed', 'admin')),
  invoice_id   TEXT REFERENCES invoices(id),
  paid_grains  INTEGER NOT NULL DEFAULT 0,
  txid         TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  pubkey     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind       INTEGER NOT NULL,
  d_tag      TEXT,
  tags_json  TEXT NOT NULL,
  content    TEXT NOT NULL,
  sig        TEXT NOT NULL,
  raw_json   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON events(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind ON events(pubkey, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_addressable ON events(pubkey, kind, d_tag) WHERE d_tag IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_tags (
  event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  tag_name   TEXT NOT NULL COLLATE BINARY,
  tag_value  TEXT NOT NULL COLLATE BINARY
);

CREATE INDEX IF NOT EXISTS idx_event_tags_lookup ON event_tags(tag_name, tag_value, event_id);
CREATE INDEX IF NOT EXISTS idx_event_tags_event ON event_tags(event_id);

CREATE TABLE IF NOT EXISTS deleted_events (
  target_id     TEXT PRIMARY KEY,
  author_pubkey TEXT NOT NULL,
  deletion_id   TEXT NOT NULL,
  deleted_at    INTEGER NOT NULL
);
`;

export function runMigrations(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
}

/**
 * Open a SQLite database via Node's built-in `node:sqlite` (`DatabaseSync`),
 * enabling WAL mode (for file-backed DBs), foreign keys, and idempotent schema migrations.
 */
export function openDatabase(dbPath: string): DatabaseSync {
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  runMigrations(db);
  return db;
}
