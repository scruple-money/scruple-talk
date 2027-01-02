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
DROP INDEX IF EXISTS idx_events_kind_created;
CREATE INDEX IF NOT EXISTS idx_events_kind_created_id ON events(kind, created_at DESC, id ASC);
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

CREATE TABLE IF NOT EXISTS blossom_blobs (
  sha256      TEXT PRIMARY KEY,
  pubkey      TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  extension   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blossom_blobs_pubkey_uploaded
  ON blossom_blobs(pubkey, uploaded_at DESC);

CREATE TABLE IF NOT EXISTS ecash_payments (
  id               TEXT PRIMARY KEY,
  pubkey           TEXT NOT NULL,
  network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet', 'devnet')),
  federation_id    TEXT NOT NULL,
  gateway_url      TEXT NOT NULL,
  token_sha256     TEXT NOT NULL UNIQUE,
  gross_grains     INTEGER NOT NULL,
  fee_grains       INTEGER NOT NULL DEFAULT 0,
  net_grains       INTEGER NOT NULL,
  received_note_id TEXT,
  tree_id          INTEGER,
  leaf_index       INTEGER,
  received_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ecash_payments_pubkey
  ON ecash_payments(pubkey, received_at DESC);

CREATE TABLE IF NOT EXISTS trade_attestations (
  trade_id      TEXT PRIMARY KEY,
  txid_hash     TEXT NOT NULL UNIQUE,
  confirmations INTEGER NOT NULL DEFAULT 0,
  verified_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS server_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nip29_groups (
  group_id      TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  about         TEXT NOT NULL DEFAULT '',
  picture       TEXT NOT NULL DEFAULT '',
  is_private    INTEGER NOT NULL DEFAULT 0,
  is_closed     INTEGER NOT NULL DEFAULT 0,
  is_restricted INTEGER NOT NULL DEFAULT 0,
  is_hidden     INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_nip29_groups_deleted_at
  ON nip29_groups(deleted_at);

CREATE TABLE IF NOT EXISTS nip29_group_members (
  group_id   TEXT NOT NULL REFERENCES nip29_groups(group_id) ON DELETE CASCADE,
  pubkey     TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '[]',
  added_by   TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (group_id, pubkey)
);

CREATE INDEX IF NOT EXISTS idx_nip29_group_members_pubkey
  ON nip29_group_members(pubkey);

CREATE TABLE IF NOT EXISTS nip29_group_bans (
  group_id  TEXT NOT NULL REFERENCES nip29_groups(group_id) ON DELETE CASCADE,
  pubkey    TEXT NOT NULL,
  reason    TEXT NOT NULL DEFAULT '',
  banned_by TEXT NOT NULL,
  banned_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, pubkey)
);

CREATE INDEX IF NOT EXISTS idx_nip29_group_bans_pubkey
  ON nip29_group_bans(pubkey);

CREATE TABLE IF NOT EXISTS nip29_group_invites (
  group_id   TEXT NOT NULL REFERENCES nip29_groups(group_id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  max_uses   INTEGER,
  uses       INTEGER NOT NULL DEFAULT 0,
  revoked    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, code)
);

CREATE TABLE IF NOT EXISTS community_ads (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  tagline     TEXT NOT NULL DEFAULT '',
  badge       TEXT NOT NULL DEFAULT 'COMMUNITY',
  target_url  TEXT NOT NULL,
  image_url   TEXT NOT NULL DEFAULT '',
  layout      TEXT NOT NULL DEFAULT 'card' CHECK (layout IN ('card', 'banner')),
  active      INTEGER NOT NULL DEFAULT 1,
  weight      INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  starts_at   INTEGER,
  ends_at     INTEGER,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks      INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_ads_active_order
  ON community_ads(active, sort_order ASC, created_at DESC);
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
