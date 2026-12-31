import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_PUBLIC_INDEXER_RELAYS,
  DEFAULT_PUBLIC_SEARCH_RELAYS,
  DEFAULT_PUBLIC_SEED_RELAYS,
  hasProtectedTag,
  inspectScashToken,
  isTestnetOrLocalMint,
  isValidScrupleMintUrl,
  KNOWN_TESTNET_FEDERATION_IDS,
  matchScrupleDiscourse,
  normalizePubkey,
  normalizeRelayUrl,
  parseKind0MetadataEvent,
  parseNip65RelayListEvent,
  parsePublicThreadReply,
  parseScrupleTipConfigEvent,
  parseScrupleTipEvent,
  pubkeyToNpub,
  safeExcerpt,
  SCRUPLE_TIP_CONFIG_KIND,
  SCRUPLE_TIP_KIND,
  validateScrupleTipForObserver,
  verifyPublicNostrEvent,
  type NostrDirectoryEntryDTO,
  type NostrDirectoryResponseDTO,
  type NostrEvent,
  type NostrFeedItemDTO,
  type NostrFeedResponseDTO,
  type NostrMintStatDTO,
  type NostrProfileDetailDTO,
  type NostrPublicProfileDTO,
  type NostrReactionSummaryDTO,
  type NostrRelayCursorDTO,
  type NostrRelayInfoDTO,
  type NostrReplyNodeDTO,
  type NostrTimeBucketDTO,
  type NostrTipLeaderboardRowDTO,
  type NostrTipLedgerItemDTO,
  type NostrTipLedgerNoteProofDTO,
  type NostrTipLedgerResponseDTO,
  type NostrTipPeriod,
  type NostrTipStatsDTO,
  type NostrTipSummaryItemDTO,
  type ScrupleMintEntry,
  type TipValidationStatus,
} from '@scruple-talk/shared';

export const NOSTR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS nostr_events (
  id               TEXT PRIMARY KEY,
  pubkey           TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  kind             INTEGER NOT NULL,
  tags_json        TEXT NOT NULL,
  content          TEXT NOT NULL,
  sig              TEXT NOT NULL,
  first_seen_relay TEXT,
  ingested_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_events_kind_created
  ON nostr_events(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_events_pubkey_kind
  ON nostr_events(pubkey, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS nostr_event_tags (
  event_id  TEXT NOT NULL REFERENCES nostr_events(id) ON DELETE CASCADE,
  tag_name  TEXT NOT NULL COLLATE BINARY,
  tag_value TEXT NOT NULL COLLATE BINARY
);

CREATE INDEX IF NOT EXISTS idx_nostr_event_tags_lookup
  ON nostr_event_tags(tag_name, tag_value, event_id);
CREATE INDEX IF NOT EXISTS idx_nostr_event_tags_event
  ON nostr_event_tags(event_id);

CREATE TABLE IF NOT EXISTS nostr_profiles (
  pubkey                     TEXT PRIMARY KEY,
  name                       TEXT,
  display_name               TEXT,
  about                      TEXT,
  picture                    TEXT,
  banner                     TEXT,
  nip05                      TEXT,
  lud16                      TEXT,
  legacy_scruple_pk          TEXT,
  legacy_scruple_mints_json  TEXT NOT NULL DEFAULT '[]',
  event_id                   TEXT NOT NULL,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_profiles_legacy_pk
  ON nostr_profiles(legacy_scruple_pk)
  WHERE legacy_scruple_pk IS NOT NULL;

CREATE TABLE IF NOT EXISTS nostr_tip_configs (
  pubkey                TEXT PRIMARY KEY,
  active_sqisign_pk     TEXT NOT NULL,
  prev_sqisign_pks_json TEXT NOT NULL DEFAULT '[]',
  mints_json            TEXT NOT NULL DEFAULT '[]',
  relays_json           TEXT NOT NULL DEFAULT '[]',
  event_id              TEXT NOT NULL,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_tip_configs_created
  ON nostr_tip_configs(created_at DESC);

CREATE TABLE IF NOT EXISTS nostr_relay_lists (
  pubkey            TEXT PRIMARY KEY,
  read_relays_json  TEXT NOT NULL DEFAULT '[]',
  write_relays_json TEXT NOT NULL DEFAULT '[]',
  event_id          TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nostr_relays (
  url               TEXT PRIMARY KEY,
  roles_json        TEXT NOT NULL DEFAULT '[]',
  inbox_user_count  INTEGER NOT NULL DEFAULT 0,
  outbox_user_count INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'idle',
  last_connected_at INTEGER,
  last_sync_at      INTEGER,
  last_error        TEXT,
  fail_count        INTEGER NOT NULL DEFAULT 0,
  cooldown_until    INTEGER,
  events_received   INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms    REAL,
  supports_nip50    INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_relays_inbox_count
  ON nostr_relays(inbox_user_count DESC, events_received DESC);

CREATE TABLE IF NOT EXISTS nostr_relay_cursors (
  relay_url         TEXT NOT NULL REFERENCES nostr_relays(url) ON DELETE CASCADE,
  stream_key        TEXT NOT NULL,
  newest_event_at   INTEGER NOT NULL DEFAULT 0,
  oldest_event_at   INTEGER NOT NULL DEFAULT 0,
  backfill_complete INTEGER NOT NULL DEFAULT 0,
  last_synced_at    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (relay_url, stream_key)
);

CREATE TABLE IF NOT EXISTS nostr_tips (
  event_id               TEXT PRIMARY KEY,
  sender_pubkey          TEXT NOT NULL,
  recipient_pubkey       TEXT NOT NULL,
  created_at             INTEGER NOT NULL,
  fed_id                 TEXT NOT NULL,
  fed_url                TEXT,
  declared_amount_grains INTEGER,
  decoded_amount_grains  INTEGER NOT NULL DEFAULT 0,
  claimable_grains       INTEGER NOT NULL DEFAULT 0,
  verified_grains        INTEGER NOT NULL DEFAULT 0,
  note_count             INTEGER NOT NULL DEFAULT 0,
  token_valid            INTEGER NOT NULL DEFAULT 0,
  p2pk_valid             INTEGER NOT NULL DEFAULT 0,
  recipient_pk_match     INTEGER,
  mint_accepted          INTEGER,
  salt                   TEXT,
  salt_verified          INTEGER,
  validation_status      TEXT NOT NULL,
  validation_reason      TEXT,
  target_event_id        TEXT,
  target_a_tag           TEXT,
  target_kind            INTEGER,
  message                TEXT NOT NULL DEFAULT '',
  raw_token              TEXT NOT NULL,
  relay_seen             TEXT
);

CREATE INDEX IF NOT EXISTS idx_nostr_tips_created
  ON nostr_tips(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tips_status_created
  ON nostr_tips(validation_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tips_recipient
  ON nostr_tips(recipient_pubkey, validation_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tips_sender
  ON nostr_tips(sender_pubkey, validation_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tips_target
  ON nostr_tips(target_event_id)
  WHERE target_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS nostr_tip_notes (
  cm                  TEXT PRIMARY KEY,
  nf                  TEXT NOT NULL,
  fed_id              TEXT NOT NULL,
  tree_id             INTEGER NOT NULL,
  leaf_index          INTEGER NOT NULL,
  amount_grains       INTEGER NOT NULL,
  receiver_pk         TEXT NOT NULL,
  locktime            INTEGER NOT NULL,
  first_event_id      TEXT NOT NULL,
  attributed_event_id TEXT NOT NULL,
  sender_pubkey       TEXT NOT NULL,
  recipient_pubkey    TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  is_attributed       INTEGER NOT NULL DEFAULT 0,
  counted_in_stats    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_counted_time
  ON nostr_tip_notes(counted_in_stats, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_recipient
  ON nostr_tip_notes(recipient_pubkey, counted_in_stats, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_sender
  ON nostr_tip_notes(sender_pubkey, counted_in_stats, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_fed
  ON nostr_tip_notes(fed_id, counted_in_stats, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_event
  ON nostr_tip_notes(first_event_id);
CREATE INDEX IF NOT EXISTS idx_nostr_tip_notes_attr_event
  ON nostr_tip_notes(attributed_event_id);

CREATE TABLE IF NOT EXISTS nostr_tip_rollups_hourly (
  bucket_ts              INTEGER NOT NULL,
  fed_id                 TEXT NOT NULL,
  verified_grains        INTEGER NOT NULL DEFAULT 0,
  note_count             INTEGER NOT NULL DEFAULT 0,
  tip_event_count        INTEGER NOT NULL DEFAULT 0,
  salt_attributed_grains INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, fed_id)
);

CREATE TABLE IF NOT EXISTS nostr_tip_rollups_daily (
  bucket_ts              INTEGER NOT NULL,
  fed_id                 TEXT NOT NULL,
  verified_grains        INTEGER NOT NULL DEFAULT 0,
  note_count             INTEGER NOT NULL DEFAULT 0,
  tip_event_count        INTEGER NOT NULL DEFAULT 0,
  salt_attributed_grains INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, fed_id)
);

CREATE TABLE IF NOT EXISTS nostr_feed_items (
  event_id             TEXT PRIMARY KEY,
  pubkey               TEXT NOT NULL,
  kind                 INTEGER NOT NULL,
  created_at           INTEGER NOT NULL,
  root_id              TEXT,
  parent_id            TEXT,
  is_reply             INTEGER NOT NULL DEFAULT 0,
  match_reason         TEXT NOT NULL,
  content              TEXT NOT NULL,
  relay_hint           TEXT,
  reply_count          INTEGER NOT NULL DEFAULT 0,
  kind1_reply_count    INTEGER NOT NULL DEFAULT 0,
  kind1111_reply_count INTEGER NOT NULL DEFAULT 0,
  reaction_count       INTEGER NOT NULL DEFAULT 0,
  tip_count            INTEGER NOT NULL DEFAULT 0,
  tip_grains_total     INTEGER NOT NULL DEFAULT 0,
  last_activity_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_feed_created
  ON nostr_feed_items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_feed_activity
  ON nostr_feed_items(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_feed_tips
  ON nostr_feed_items(tip_grains_total DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nostr_feed_pubkey
  ON nostr_feed_items(pubkey, created_at DESC);

CREATE TABLE IF NOT EXISTS nostr_replies (
  event_id        TEXT PRIMARY KEY,
  kind            INTEGER NOT NULL,
  pubkey          TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  root_event_id   TEXT NOT NULL,
  root_kind       INTEGER,
  root_pubkey     TEXT,
  parent_event_id TEXT NOT NULL,
  parent_kind     INTEGER,
  parent_pubkey   TEXT,
  content         TEXT NOT NULL,
  relay_hint      TEXT
);

CREATE INDEX IF NOT EXISTS idx_nostr_replies_root
  ON nostr_replies(root_event_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_nostr_replies_parent
  ON nostr_replies(parent_event_id, created_at ASC);

CREATE TABLE IF NOT EXISTS nostr_reactions (
  event_id        TEXT PRIMARY KEY,
  pubkey          TEXT NOT NULL,
  target_event_id TEXT NOT NULL,
  target_pubkey   TEXT,
  target_kind     INTEGER,
  emoji           TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nostr_reactions_target
  ON nostr_reactions(target_event_id, created_at DESC);

CREATE TABLE IF NOT EXISTS nostr_mints (
  fed_id       TEXT PRIMARY KEY,
  url          TEXT,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nostr_known_sqisign_pks (
  pubkey        TEXT NOT NULL,
  sqisign_pk    TEXT NOT NULL,
  source        TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (pubkey, sqisign_pk)
);

CREATE TABLE IF NOT EXISTS nostr_known_user_mints (
  pubkey        TEXT NOT NULL,
  fed_id        TEXT NOT NULL,
  url           TEXT,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (pubkey, fed_id)
);

CREATE TABLE IF NOT EXISTS nostr_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openNostrDatabase(dbPath: string): DatabaseSync {
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(NOSTR_SCHEMA_SQL);
  return db;
}

const SINGLE_LETTER_RE = /^[a-zA-Z]$/;

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Reject localhost, private LAN IPs, link-local, and non-wss schemes to prevent SSRF. */
export function isSafePublicRelayUrl(raw: string, allowLoopback = false): string | null {
  const norm = normalizeRelayUrl(raw);
  if (!norm) return null;
  let parsed: URL;
  try {
    parsed = new URL(norm);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.length > 253) return null;
  if (!allowLoopback) {
    if (parsed.protocol !== 'wss:') return null;
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.onion') ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('[') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host)
    ) {
      return null;
    }
    if (!host.includes('.')) return null;
  }
  return norm;
}

export interface IngestEventOptions {
  /** Force indexing a kind:1/1111 event into feed_items even without hashtag match (e.g. tipped target note or NIP-50 hit). */
  forceFeedMatchReason?: string;
  /** Skip signature check ONLY when caller already verified. Default: false (always verifies). */
  alreadyVerified?: boolean;
  /** Allow loopback ws:// relay URLs (used in unit tests). */
  allowLoopbackRelays?: boolean;
}

export interface IngestEventResult {
  accepted: boolean;
  duplicate: boolean;
  reason?: string;
  kind?: number;
  eventId?: string;
  tipVerifiedGrainsAdded?: number;
  feedItemAdded?: boolean;
}

export interface InboxRelayTarget {
  relayUrl: string;
  pubkeys: string[];
  isSeed: boolean;
}

export interface RelayCoveragePlan {
  inboxTargets: InboxRelayTarget[];
  outboxTargets: InboxRelayTarget[];
  coveredUserCount: number;
}

const PERIOD_SECONDS: Record<NostrTipPeriod, number | null> = {
  '24h': 24 * 3600,
  '7d': 7 * 86400,
  '30d': 30 * 86400,
  '90d': 90 * 86400,
  '1y': 365 * 86400,
  all: null,
};

export function normalizeTipPeriod(raw?: string | null): NostrTipPeriod {
  const v = (raw ?? '30d').trim().toLowerCase();
  if (v === '24h' || v === '7d' || v === '30d' || v === '90d' || v === '1y' || v === 'all') {
    return v;
  }
  return '30d';
}

export class NostrStore {
  readonly db: DatabaseSync;
  private readonly allowLoopbackRelays: boolean;
  private readonly seedRelaySet: Set<string>;

  constructor(db: DatabaseSync, options?: { allowLoopbackRelays?: boolean; extraSeedRelays?: readonly string[] }) {
    this.db = db;
    this.allowLoopbackRelays = options?.allowLoopbackRelays ?? false;
    this.seedRelaySet = new Set<string>();
    this.seedInitialRelays(options?.extraSeedRelays ?? []);
    this.runStartupMigrations();
  }

  private runStartupMigrations(): void {
    // Migration v2: backfill historical SQIsign pubkeys & mints from all stored kind:0 / kind:10022
    // events so users who migrated from kind:0 -> kind:10022 or rotated keys keep historical tips verified.
    if (this.getKv('schema_migration_v2_historical_pks') !== '1') {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const keyEvents = this.db
          .prepare('SELECT id, pubkey, created_at, kind, tags_json, content, sig FROM nostr_events WHERE kind IN (0, 10022)')
          .all() as unknown as RawEventRow[];

        for (const row of keyEvents) {
          const ev: NostrEvent = {
            id: row.id,
            pubkey: row.pubkey,
            created_at: row.created_at,
            kind: row.kind,
            tags: safeParseJson<string[][]>(row.tags_json, []),
            content: row.content,
            sig: row.sig,
          };
          if (ev.kind === 10022) {
            const parsed = parseScrupleTipConfigEvent(ev);
            if (!parsed) continue;
            this.recordKnownRecipientKey(parsed.pubkey, parsed.activeSqisignPk, 'kind10022', parsed.updatedAt);
            for (const prev of parsed.prevSqisignPks) {
              this.recordKnownRecipientKey(parsed.pubkey, prev, 'kind10022_prev', parsed.updatedAt);
            }
            for (const mint of parsed.mints) {
              this.recordKnownRecipientMint(parsed.pubkey, mint.fedId, mint.url, parsed.updatedAt);
            }
          } else if (ev.kind === 0) {
            const parsed = parseKind0MetadataEvent(ev);
            if (!parsed?.legacyScruplePk) continue;
            this.recordKnownRecipientKey(parsed.pubkey, parsed.legacyScruplePk, 'kind0', parsed.updatedAt);
            for (const mint of parsed.legacyScrupleMints) {
              this.recordKnownRecipientMint(parsed.pubkey, mint.fedId, mint.url, parsed.updatedAt);
            }
          }
        }

        const pendingRecipients = this.db
          .prepare(
            `SELECT DISTINCT recipient_pubkey
             FROM nostr_tips
             WHERE validation_status IN ('pending_config', 'mismatch') AND token_valid = 1`,
          )
          .all() as Array<{ recipient_pubkey: string }>;

        for (const r of pendingRecipients) {
          this.revalidateTipsForRecipientInternal(r.recipient_pubkey);
        }

        this.setKv('schema_migration_v2_historical_pks', '1');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Migration v3: re-evaluate stored kind:1/kind:1111 notes for new "grains" & stego peanut matching
    if (this.getKv('schema_migration_v3_grains_recheck') !== '1') {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const tipEnabledSet = new Set(this.getAllTipEnabledPubkeys());
        const noteRows = this.db
          .prepare(
            `SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags_json, e.content, e.sig, e.first_seen_relay
             FROM nostr_events e
             LEFT JOIN nostr_feed_items f ON f.event_id = e.id
             WHERE e.kind IN (1, 1111)
               AND (f.event_id IS NULL OR f.match_reason = 'tipped')`,
          )
          .all() as unknown as RawEventRow[];

        for (const row of noteRows) {
          const ev: NostrEvent = {
            id: row.id,
            pubkey: row.pubkey,
            created_at: row.created_at,
            kind: row.kind,
            tags: safeParseJson<string[][]>(row.tags_json, []),
            content: row.content,
            sig: row.sig,
          };
          const match = matchScrupleDiscourse(ev, {
            authorIsTipEnabled: tipEnabledSet.has(ev.pubkey.toLowerCase()),
          });
          if (match) {
            this.indexFeedItem(ev, match, row.first_seen_relay);
          }
        }

        this.setKv('schema_migration_v3_grains_recheck', '1');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Migration v4: purge all testnet & local devnet mints, tips, rollups, and testnet-only legacy profiles,
    // then rebuild rollups and feed tip totals strictly from mainnet verified notes.
    if (this.getKv('schema_migration_v4_purge_testnet_data') !== '1') {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const badFeds = new Set<string>(KNOWN_TESTNET_FEDERATION_IDS);
        const goodFeds = new Set<string>();

        const scanUrlRows = (
          rows: Array<{ fed_id: string; url: string | null }>,
        ): void => {
          for (const r of rows) {
            const fed = r.fed_id.toLowerCase();
            if (r.url && isValidScrupleMintUrl(r.url) && !isTestnetOrLocalMint({ fedId: fed, url: r.url })) {
              goodFeds.add(fed);
            } else if (isTestnetOrLocalMint({ fedId: fed, url: r.url })) {
              badFeds.add(fed);
            }
          }
        };

        scanUrlRows(
          this.db.prepare('SELECT fed_id, url FROM nostr_mints').all() as Array<{
            fed_id: string;
            url: string | null;
          }>,
        );
        scanUrlRows(
          this.db
            .prepare('SELECT DISTINCT fed_id, fed_url AS url FROM nostr_tips')
            .all() as Array<{ fed_id: string; url: string | null }>,
        );
        scanUrlRows(
          this.db.prepare('SELECT fed_id, url FROM nostr_known_user_mints').all() as Array<{
            fed_id: string;
            url: string | null;
          }>,
        );

        // Keep any federation known to be mainnet (unless explicitly listed in KNOWN_TESTNET_FEDERATION_IDS)
        for (const gf of goodFeds) {
          if (!KNOWN_TESTNET_FEDERATION_IDS.has(gf)) badFeds.delete(gf);
        }

        const badFedList = [...badFeds];
        if (badFedList.length > 0) {
          const badFedJson = JSON.stringify(badFedList);
          const badTipIds = (
            this.db
              .prepare(
                `SELECT event_id FROM nostr_tips
                 WHERE fed_id IN (SELECT value FROM json_each(?))`,
              )
              .all(badFedJson) as Array<{ event_id: string }>
          ).map((r) => r.event_id);

          if (badTipIds.length > 0) {
            const badTipJson = JSON.stringify(badTipIds);
            this.db
              .prepare('DELETE FROM nostr_feed_items WHERE event_id IN (SELECT value FROM json_each(?))')
              .run(badTipJson);
            this.db
              .prepare('DELETE FROM nostr_events WHERE id IN (SELECT value FROM json_each(?))')
              .run(badTipJson);
          }

          this.db
            .prepare('DELETE FROM nostr_tips WHERE fed_id IN (SELECT value FROM json_each(?))')
            .run(badFedJson);
          this.db
            .prepare('DELETE FROM nostr_tip_notes WHERE fed_id IN (SELECT value FROM json_each(?))')
            .run(badFedJson);
          this.db
            .prepare('DELETE FROM nostr_mints WHERE fed_id IN (SELECT value FROM json_each(?))')
            .run(badFedJson);
          this.db
            .prepare('DELETE FROM nostr_known_user_mints WHERE fed_id IN (SELECT value FROM json_each(?))')
            .run(badFedJson);
        }

        // Strip testnet/local mints from legacy kind:0 profiles & kind:10022 configs
        const profRows = this.db
          .prepare("SELECT pubkey, legacy_scruple_mints_json FROM nostr_profiles WHERE legacy_scruple_mints_json != '[]'")
          .all() as Array<{ pubkey: string; legacy_scruple_mints_json: string }>;
        for (const pr of profRows) {
          const kept = safeParseJson<ScrupleMintEntry[]>(pr.legacy_scruple_mints_json, []).filter(
            (m) => isValidScrupleMintUrl(m.url) && !isTestnetOrLocalMint({ fedId: m.fedId, url: m.url }),
          );
          if (kept.length === 0) {
            this.db
              .prepare("UPDATE nostr_profiles SET legacy_scruple_pk = NULL, legacy_scruple_mints_json = '[]' WHERE pubkey = ?")
              .run(pr.pubkey);
          } else {
            this.db
              .prepare('UPDATE nostr_profiles SET legacy_scruple_mints_json = ? WHERE pubkey = ?')
              .run(JSON.stringify(kept), pr.pubkey);
          }
        }

        const cfgRows = this.db
          .prepare('SELECT pubkey, mints_json FROM nostr_tip_configs')
          .all() as Array<{ pubkey: string; mints_json: string }>;
        for (const cr of cfgRows) {
          const kept = safeParseJson<ScrupleMintEntry[]>(cr.mints_json, []).filter(
            (m) => isValidScrupleMintUrl(m.url) && !isTestnetOrLocalMint({ fedId: m.fedId, url: m.url }),
          );
          if (kept.length === 0) {
            this.db.prepare('DELETE FROM nostr_tip_configs WHERE pubkey = ?').run(cr.pubkey);
          } else {
            this.db
              .prepare('UPDATE nostr_tip_configs SET mints_json = ? WHERE pubkey = ?')
              .run(JSON.stringify(kept), cr.pubkey);
          }
        }

        // Rebuild hourly and daily rollup tables cleanly from remaining mainnet counted tip notes
        this.db.exec('DELETE FROM nostr_tip_rollups_hourly');
        this.db.exec('DELETE FROM nostr_tip_rollups_daily');

        const noteRows = this.db
          .prepare(
            `SELECT created_at, fed_id, amount_grains, is_attributed, attributed_event_id
             FROM nostr_tip_notes
             WHERE counted_in_stats = 1`,
          )
          .all() as Array<{
          created_at: number;
          fed_id: string;
          amount_grains: number;
          is_attributed: number;
          attributed_event_id: string;
        }>;

        const seenHourEvent = new Set<string>();
        const seenDayEvent = new Set<string>();
        for (const n of noteRows) {
          const hourTs = Math.floor(n.created_at / 3600) * 3600;
          const dayTs = Math.floor(n.created_at / 86400) * 86400;
          const fed = n.fed_id.toLowerCase();
          const saltGrains = n.is_attributed === 1 ? n.amount_grains : 0;

          for (const k of ['ALL', fed]) {
            const hKey = `${hourTs}:${k}:${n.attributed_event_id}`;
            const hEvDelta = seenHourEvent.has(hKey) ? 0 : 1;
            seenHourEvent.add(hKey);
            this.db
              .prepare(
                `INSERT INTO nostr_tip_rollups_hourly
                   (bucket_ts, fed_id, verified_grains, note_count, tip_event_count, salt_attributed_grains)
                 VALUES (?, ?, ?, 1, ?, ?)
                 ON CONFLICT(bucket_ts, fed_id) DO UPDATE SET
                   verified_grains = verified_grains + excluded.verified_grains,
                   note_count = note_count + 1,
                   tip_event_count = tip_event_count + excluded.tip_event_count,
                   salt_attributed_grains = salt_attributed_grains + excluded.salt_attributed_grains`,
              )
              .run(hourTs, k, n.amount_grains, hEvDelta, saltGrains);

            const dKey = `${dayTs}:${k}:${n.attributed_event_id}`;
            const dEvDelta = seenDayEvent.has(dKey) ? 0 : 1;
            seenDayEvent.add(dKey);
            this.db
              .prepare(
                `INSERT INTO nostr_tip_rollups_daily
                   (bucket_ts, fed_id, verified_grains, note_count, tip_event_count, salt_attributed_grains)
                 VALUES (?, ?, ?, 1, ?, ?)
                 ON CONFLICT(bucket_ts, fed_id) DO UPDATE SET
                   verified_grains = verified_grains + excluded.verified_grains,
                   note_count = note_count + 1,
                   tip_event_count = tip_event_count + excluded.tip_event_count,
                   salt_attributed_grains = salt_attributed_grains + excluded.salt_attributed_grains`,
              )
              .run(dayTs, k, n.amount_grains, dEvDelta, saltGrains);
          }
        }

        // Recompute tip counts & totals on nostr_feed_items and prune orphaned testnet-only 'tipped' notes
        this.db.exec(`
          UPDATE nostr_feed_items
          SET tip_count = COALESCE((
                SELECT COUNT(*) FROM nostr_tips t
                WHERE t.target_event_id = nostr_feed_items.event_id
                  AND t.validation_status = 'verified' AND t.verified_grains > 0
              ), 0),
              tip_grains_total = COALESCE((
                SELECT SUM(t.verified_grains) FROM nostr_tips t
                WHERE t.target_event_id = nostr_feed_items.event_id
                  AND t.validation_status = 'verified' AND t.verified_grains > 0
              ), 0)
          WHERE kind IN (1, 1111)
        `);
        this.db.exec(
          "DELETE FROM nostr_feed_items WHERE match_reason = 'tipped' AND tip_count = 0",
        );

        this.setKv('schema_migration_v4_purge_testnet_data', '1');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  private seedInitialRelays(extraSeeds: readonly string[]): void {
    for (const u of [...DEFAULT_PUBLIC_SEED_RELAYS, ...extraSeeds]) {
      const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
      if (safe) {
        this.seedRelaySet.add(safe);
        this.registerRelay(safe, ['seed'], false);
      }
    }
    for (const u of DEFAULT_PUBLIC_INDEXER_RELAYS) {
      const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
      if (safe) {
        this.seedRelaySet.add(safe);
        this.registerRelay(safe, ['indexer'], false);
      }
    }
    for (const u of DEFAULT_PUBLIC_SEARCH_RELAYS) {
      const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
      if (safe) {
        this.registerRelay(safe, ['search'], true);
      }
    }
  }

  registerRelay(rawUrl: string, addRoles: readonly string[], supportsNip50?: boolean): string | null {
    const url = isSafePublicRelayUrl(rawUrl, this.allowLoopbackRelays);
    if (!url) return null;

    const existing = this.db
      .prepare('SELECT roles_json, supports_nip50 FROM nostr_relays WHERE url = ?')
      .get(url) as { roles_json: string; supports_nip50: number } | undefined;

    if (!existing) {
      const roles = Array.from(new Set(addRoles));
      this.db
        .prepare(
          `INSERT INTO nostr_relays (url, roles_json, supports_nip50, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(url, JSON.stringify(roles), supportsNip50 ? 1 : 0, nowSec());
    } else {
      const roles = new Set<string>(safeParseJson<string[]>(existing.roles_json, []));
      let changed = false;
      for (const r of addRoles) {
        if (!roles.has(r)) {
          roles.add(r);
          changed = true;
        }
      }
      const nextNip50 = supportsNip50 ? 1 : existing.supports_nip50;
      if (changed || nextNip50 !== existing.supports_nip50) {
        this.db
          .prepare('UPDATE nostr_relays SET roles_json = ?, supports_nip50 = ? WHERE url = ?')
          .run(JSON.stringify([...roles]), nextNip50, url);
      }
    }
    return url;
  }

  getRelayCursor(relayUrl: string, streamKey: string): NostrRelayCursorDTO {
    const row = this.db
      .prepare(
        `SELECT stream_key, newest_event_at, oldest_event_at, backfill_complete, last_synced_at
         FROM nostr_relay_cursors
         WHERE relay_url = ? AND stream_key = ?`,
      )
      .get(relayUrl, streamKey) as
      | {
          stream_key: string;
          newest_event_at: number;
          oldest_event_at: number;
          backfill_complete: number;
          last_synced_at: number;
        }
      | undefined;

    if (!row) {
      return {
        streamKey,
        newestEventAt: 0,
        oldestEventAt: 0,
        backfillComplete: false,
        lastSyncedAt: 0,
      };
    }
    return {
      streamKey: row.stream_key,
      newestEventAt: row.newest_event_at,
      oldestEventAt: row.oldest_event_at,
      backfillComplete: row.backfill_complete === 1,
      lastSyncedAt: row.last_synced_at,
    };
  }

  updateRelayCursor(
    relayUrl: string,
    streamKey: string,
    update: {
      newestEventAt?: number;
      oldestEventAt?: number;
      backfillComplete?: boolean;
      lastSyncedAt?: number;
    },
  ): void {
    const existing = this.getRelayCursor(relayUrl, streamKey);
    const newest = Math.max(existing.newestEventAt, update.newestEventAt ?? 0);
    const oldest =
      update.oldestEventAt && update.oldestEventAt > 0
        ? existing.oldestEventAt === 0
          ? update.oldestEventAt
          : Math.min(existing.oldestEventAt, update.oldestEventAt)
        : existing.oldestEventAt;
    const backfill = existing.backfillComplete || Boolean(update.backfillComplete);
    const syncedAt = update.lastSyncedAt ?? nowSec();

    this.db
      .prepare(
        `INSERT INTO nostr_relay_cursors
           (relay_url, stream_key, newest_event_at, oldest_event_at, backfill_complete, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(relay_url, stream_key) DO UPDATE SET
           newest_event_at = excluded.newest_event_at,
           oldest_event_at = excluded.oldest_event_at,
           backfill_complete = excluded.backfill_complete,
           last_synced_at = excluded.last_synced_at`,
      )
      .run(relayUrl, streamKey, newest, oldest, backfill ? 1 : 0, syncedAt);
  }

  recordRelaySuccess(relayUrl: string, eventsDelta: number, latencyMs: number): void {
    const ts = nowSec();
    const row = this.db
      .prepare('SELECT avg_latency_ms FROM nostr_relays WHERE url = ?')
      .get(relayUrl) as { avg_latency_ms: number | null } | undefined;
    if (!row) return;
    const nextLatency =
      row.avg_latency_ms === null ? latencyMs : row.avg_latency_ms * 0.7 + latencyMs * 0.3;
    this.db
      .prepare(
        `UPDATE nostr_relays
         SET status = CASE WHEN status = 'connected' THEN 'connected' ELSE 'idle' END,
             last_connected_at = ?,
             last_sync_at = ?,
             last_error = NULL,
             fail_count = 0,
             cooldown_until = NULL,
             events_received = events_received + ?,
             avg_latency_ms = ?
         WHERE url = ?`,
      )
      .run(ts, ts, Math.max(0, eventsDelta), Math.round(nextLatency), relayUrl);
  }

  recordRelayFailure(relayUrl: string, errorMessage: string): void {
    const ts = nowSec();
    const row = this.db
      .prepare('SELECT fail_count FROM nostr_relays WHERE url = ?')
      .get(relayUrl) as { fail_count: number } | undefined;
    const nextFails = (row?.fail_count ?? 0) + 1;
    // Exponential cooldown: 2m, 5m, 15m, 30m, 60m cap
    const backoffSec =
      nextFails === 1 ? 120 : nextFails === 2 ? 300 : nextFails === 3 ? 900 : nextFails === 4 ? 1800 : 3600;
    this.db
      .prepare(
        `UPDATE nostr_relays
         SET status = 'cooldown',
             last_error = ?,
             fail_count = ?,
             cooldown_until = ?
         WHERE url = ?`,
      )
      .run(errorMessage.slice(0, 240), nextFails, ts + backoffSec, relayUrl);
  }

  setRelayLiveStatus(relayUrl: string, connected: boolean): void {
    const ts = nowSec();
    if (connected) {
      this.db
        .prepare(
          `UPDATE nostr_relays
           SET status = 'connected',
               last_connected_at = ?,
               last_error = NULL,
               fail_count = 0,
               cooldown_until = NULL
           WHERE url = ?`,
        )
        .run(ts, relayUrl);
    } else {
      this.db
        .prepare(`UPDATE nostr_relays SET status = 'idle' WHERE url = ? AND status = 'connected'`)
        .run(relayUrl);
    }
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO nostr_kv (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getKv(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM nostr_kv WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  private upsertMint(fedId: string, url: string | null, seenAt: number): void {
    const cleanUrl = url && isValidScrupleMintUrl(url) ? url.trim().replace(/\/+$/, '') : null;
    if (!cleanUrl || isTestnetOrLocalMint({ fedId, url: cleanUrl })) return;
    this.db
      .prepare(
        `INSERT INTO nostr_mints (fed_id, url, last_seen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(fed_id) DO UPDATE SET
           url = COALESCE(NULLIF(excluded.url, ''), nostr_mints.url),
           last_seen_at = MAX(nostr_mints.last_seen_at, excluded.last_seen_at)`,
      )
      .run(fedId.toLowerCase(), cleanUrl, seenAt);
  }

  private recordKnownRecipientKey(
    pubkey: string,
    sqisignPk: string,
    source: string,
    seenAt: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO nostr_known_sqisign_pks (pubkey, sqisign_pk, source, first_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pubkey, sqisign_pk) DO NOTHING`,
      )
      .run(pubkey.toLowerCase(), sqisignPk.toLowerCase(), source, seenAt);
  }

  private recordKnownRecipientMint(
    pubkey: string,
    fedId: string,
    url: string | null,
    seenAt: number,
  ): void {
    if (isTestnetOrLocalMint({ fedId, url })) return;
    const cleanUrl = url && isValidScrupleMintUrl(url) ? url.trim().replace(/\/+$/, '') : null;
    this.db
      .prepare(
        `INSERT INTO nostr_known_user_mints (pubkey, fed_id, url, first_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pubkey, fed_id) DO UPDATE SET
           url = COALESCE(NULLIF(excluded.url, ''), nostr_known_user_mints.url)`,
      )
      .run(pubkey.toLowerCase(), fedId.toLowerCase(), cleanUrl, seenAt);
  }

  private getRecipientTipConfigForValidation(
    recipientPubkey: string,
  ): { validSqisignPks: Set<string>; acceptedFedIds: Set<string> } | null {
    const pk = recipientPubkey.toLowerCase();
    const pks = new Set<string>();
    const feds = new Set<string>();

    const cfgRow = this.db
      .prepare(
        `SELECT active_sqisign_pk, prev_sqisign_pks_json, mints_json
         FROM nostr_tip_configs
         WHERE pubkey = ?`,
      )
      .get(pk) as
      | { active_sqisign_pk: string; prev_sqisign_pks_json: string; mints_json: string }
      | undefined;

    if (cfgRow) {
      pks.add(cfgRow.active_sqisign_pk.toLowerCase());
      for (const prev of safeParseJson<string[]>(cfgRow.prev_sqisign_pks_json, [])) {
        pks.add(prev.toLowerCase());
      }
      for (const m of safeParseJson<ScrupleMintEntry[]>(cfgRow.mints_json, [])) {
        feds.add(m.fedId.toLowerCase());
      }
    }

    const profRow = this.db
      .prepare(
        `SELECT legacy_scruple_pk, legacy_scruple_mints_json
         FROM nostr_profiles
         WHERE pubkey = ? AND legacy_scruple_pk IS NOT NULL`,
      )
      .get(pk) as
      | { legacy_scruple_pk: string; legacy_scruple_mints_json: string }
      | undefined;

    if (profRow) {
      pks.add(profRow.legacy_scruple_pk.toLowerCase());
      for (const m of safeParseJson<ScrupleMintEntry[]>(profRow.legacy_scruple_mints_json, [])) {
        feds.add(m.fedId.toLowerCase());
      }
    }

    // Union any historical SQIsign pubkeys & mints ever signed by this Nostr pubkey
    const histPks = this.db
      .prepare('SELECT sqisign_pk FROM nostr_known_sqisign_pks WHERE pubkey = ?')
      .all(pk) as Array<{ sqisign_pk: string }>;
    for (const r of histPks) pks.add(r.sqisign_pk.toLowerCase());

    const histFeds = this.db
      .prepare('SELECT fed_id FROM nostr_known_user_mints WHERE pubkey = ?')
      .all(pk) as Array<{ fed_id: string }>;
    for (const r of histFeds) feds.add(r.fed_id.toLowerCase());

    if (pks.size === 0 || feds.size === 0) {
      return null;
    }

    return { validSqisignPks: pks, acceptedFedIds: feds };
  }

  private addRollupDelta(
    createdAt: number,
    fedId: string,
    delta: {
      verifiedGrains: number;
      noteCount: number;
      tipEventCount: number;
      saltAttributedGrains: number;
    },
  ): void {
    const hourTs = Math.floor(createdAt / 3600) * 3600;
    const dayTs = Math.floor(createdAt / 86400) * 86400;
    const keys = ['ALL', fedId.toLowerCase()];

    for (const k of keys) {
      this.db
        .prepare(
          `INSERT INTO nostr_tip_rollups_hourly
             (bucket_ts, fed_id, verified_grains, note_count, tip_event_count, salt_attributed_grains)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_ts, fed_id) DO UPDATE SET
             verified_grains = verified_grains + excluded.verified_grains,
             note_count = note_count + excluded.note_count,
             tip_event_count = tip_event_count + excluded.tip_event_count,
             salt_attributed_grains = salt_attributed_grains + excluded.salt_attributed_grains`,
        )
        .run(
          hourTs,
          k,
          delta.verifiedGrains,
          delta.noteCount,
          delta.tipEventCount,
          delta.saltAttributedGrains,
        );

      this.db
        .prepare(
          `INSERT INTO nostr_tip_rollups_daily
             (bucket_ts, fed_id, verified_grains, note_count, tip_event_count, salt_attributed_grains)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_ts, fed_id) DO UPDATE SET
             verified_grains = verified_grains + excluded.verified_grains,
             note_count = note_count + excluded.note_count,
             tip_event_count = tip_event_count + excluded.tip_event_count,
             salt_attributed_grains = salt_attributed_grains + excluded.salt_attributed_grains`,
        )
        .run(
          dayTs,
          k,
          delta.verifiedGrains,
          delta.noteCount,
          delta.tipEventCount,
          delta.saltAttributedGrains,
        );
    }
  }

  /**
   * Verify and ingest any public Nostr event into SQLite.
   * Rejects NIP-70 protected events so private Scruple Talk forum posts never enter the public index.
   */
  ingestEvent(
    event: NostrEvent,
    sourceRelay: string | null = null,
    options?: IngestEventOptions,
  ): IngestEventResult {
    if (hasProtectedTag(event)) {
      return { accepted: false, duplicate: false, reason: 'NIP-70 protected event ignored.' };
    }
    if (!options?.alreadyVerified && !verifyPublicNostrEvent(event)) {
      return { accepted: false, duplicate: false, reason: 'Invalid Nostr event signature or id.' };
    }

    // Reject testnet and localhost/devnet kind:9322 tips before storing anything in SQLite
    if (event.kind === SCRUPLE_TIP_KIND) {
      const parsedTip = parseScrupleTipEvent(event);
      if (!parsedTip) {
        return { accepted: false, duplicate: false, reason: 'Invalid or non-mainnet Scruple tip event ignored.' };
      }
      const inspected = inspectScashToken(parsedTip.token);
      const tokenGatewayUrl = inspected.ok ? inspected.token.raw.gatewayUrl || null : null;
      if (
        isTestnetOrLocalMint({
          fedId: parsedTip.fedId,
          url: parsedTip.fedUrl ?? tokenGatewayUrl,
        })
      ) {
        return { accepted: false, duplicate: false, reason: 'Testnet or local development mint tip ignored.' };
      }
    }

    const eventId = event.id.toLowerCase();
    const pubkey = event.pubkey.toLowerCase();
    const createdAt = Math.floor(event.created_at);
    const now = nowSec();
    const normRelay = sourceRelay
      ? isSafePublicRelayUrl(sourceRelay, options?.allowLoopbackRelays ?? this.allowLoopbackRelays)
      : null;

    const existing = this.db
      .prepare('SELECT id FROM nostr_events WHERE id = ?')
      .get(eventId) as { id: string } | undefined;

    if (existing) {
      // If event already exists, check if caller wants to promote it into feed_items (e.g. tipped target note)
      if (
        options?.forceFeedMatchReason &&
        (event.kind === 1 || event.kind === 1111)
      ) {
        const inFeed = this.db
          .prepare('SELECT event_id FROM nostr_feed_items WHERE event_id = ?')
          .get(eventId) as { event_id: string } | undefined;
        if (!inFeed) {
          this.indexFeedItem(event, options.forceFeedMatchReason, normRelay);
          return {
            accepted: true,
            duplicate: true,
            kind: event.kind,
            eventId,
            feedItemAdded: true,
          };
        }
      }
      return { accepted: true, duplicate: true, kind: event.kind, eventId };
    }

    let tipVerifiedGrainsAdded = 0;
    let feedItemAdded = false;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO nostr_events (id, pubkey, created_at, kind, tags_json, content, sig, first_seen_relay, ingested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          pubkey,
          createdAt,
          event.kind,
          JSON.stringify(event.tags),
          event.content,
          event.sig,
          normRelay,
          now,
        );

      const tagInsert = this.db.prepare(
        'INSERT INTO nostr_event_tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)',
      );
      for (const tag of event.tags) {
        if (
          Array.isArray(tag) &&
          tag.length >= 2 &&
          typeof tag[0] === 'string' &&
          SINGLE_LETTER_RE.test(tag[0]) &&
          typeof tag[1] === 'string' &&
          tag[1].length > 0 &&
          tag[1].length <= 512
        ) {
          tagInsert.run(eventId, tag[0], tag[1]);
        }
      }

      if (event.kind === 0) {
        this.handleKind0(event, now);
      } else if (event.kind === SCRUPLE_TIP_CONFIG_KIND) {
        this.handleKind10022(event, now);
      } else if (event.kind === 10002) {
        this.handleKind10002(event, now);
      } else if (event.kind === SCRUPLE_TIP_KIND) {
        tipVerifiedGrainsAdded = this.handleKind9322(event, normRelay);
      } else if (event.kind === 1 || event.kind === 1111) {
        feedItemAdded = this.handleKind1Or1111(event, normRelay, options?.forceFeedMatchReason);
      } else if (event.kind === 7) {
        this.handleKind7(event);
      } else if (event.kind === 5) {
        this.handleKind5(event);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      accepted: true,
      duplicate: false,
      kind: event.kind,
      eventId,
      tipVerifiedGrainsAdded,
      feedItemAdded,
    };
  }

  private handleKind0(event: NostrEvent, now: number): void {
    const parsed = parseKind0MetadataEvent(event);
    if (!parsed) return;

    // Only record legacy kind:0 tip credentials when at least one valid mainnet mint is advertised
    let recordedHistoricalKey = false;
    const validLegacyPk =
      parsed.legacyScruplePk && parsed.legacyScrupleMints.length > 0
        ? parsed.legacyScruplePk
        : null;
    if (validLegacyPk) {
      this.recordKnownRecipientKey(parsed.pubkey, validLegacyPk, 'kind0', parsed.updatedAt);
      recordedHistoricalKey = true;
      for (const mint of parsed.legacyScrupleMints) {
        this.recordKnownRecipientMint(parsed.pubkey, mint.fedId, mint.url, parsed.updatedAt);
        this.upsertMint(mint.fedId, mint.url, parsed.updatedAt);
      }
    }

    const existing = this.db
      .prepare('SELECT created_at FROM nostr_profiles WHERE pubkey = ?')
      .get(parsed.pubkey) as { created_at: number } | undefined;

    if (existing && existing.created_at > parsed.updatedAt) {
      if (recordedHistoricalKey) {
        this.revalidateTipsForRecipientInternal(parsed.pubkey);
      }
      return;
    }

    this.db
      .prepare(
        `INSERT INTO nostr_profiles
           (pubkey, name, display_name, about, picture, banner, nip05, lud16,
            legacy_scruple_pk, legacy_scruple_mints_json, event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET
           name = excluded.name,
           display_name = excluded.display_name,
           about = excluded.about,
           picture = excluded.picture,
           banner = excluded.banner,
           nip05 = excluded.nip05,
           lud16 = excluded.lud16,
           legacy_scruple_pk = excluded.legacy_scruple_pk,
           legacy_scruple_mints_json = excluded.legacy_scruple_mints_json,
           event_id = excluded.event_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        parsed.pubkey,
        parsed.name,
        parsed.displayName,
        parsed.about,
        parsed.picture,
        parsed.banner,
        parsed.nip05,
        parsed.lud16,
        validLegacyPk,
        JSON.stringify(validLegacyPk ? parsed.legacyScrupleMints : []),
        parsed.eventId,
        parsed.updatedAt,
        now,
      );

    if (recordedHistoricalKey) {
      this.revalidateTipsForRecipientInternal(parsed.pubkey);
    }
  }

  private handleKind10022(event: NostrEvent, now: number): void {
    const parsed = parseScrupleTipConfigEvent(event);
    if (!parsed) return;

    // Always record keys + mints into historical registry (covers rotated keys across older kind:10022 events)
    this.recordKnownRecipientKey(parsed.pubkey, parsed.activeSqisignPk, 'kind10022', parsed.updatedAt);
    for (const prev of parsed.prevSqisignPks) {
      this.recordKnownRecipientKey(parsed.pubkey, prev, 'kind10022_prev', parsed.updatedAt);
    }
    for (const mint of parsed.mints) {
      this.recordKnownRecipientMint(parsed.pubkey, mint.fedId, mint.url, parsed.updatedAt);
      this.upsertMint(mint.fedId, mint.url, parsed.updatedAt);
    }

    const existing = this.db
      .prepare('SELECT created_at FROM nostr_tip_configs WHERE pubkey = ?')
      .get(parsed.pubkey) as { created_at: number } | undefined;

    if (existing && existing.created_at > parsed.updatedAt) {
      this.revalidateTipsForRecipientInternal(parsed.pubkey);
      return;
    }

    this.db
      .prepare(
        `INSERT INTO nostr_tip_configs
           (pubkey, active_sqisign_pk, prev_sqisign_pks_json, mints_json, relays_json, event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET
           active_sqisign_pk = excluded.active_sqisign_pk,
           prev_sqisign_pks_json = excluded.prev_sqisign_pks_json,
           mints_json = excluded.mints_json,
           relays_json = excluded.relays_json,
           event_id = excluded.event_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        parsed.pubkey,
        parsed.activeSqisignPk,
        JSON.stringify(parsed.prevSqisignPks),
        JSON.stringify(parsed.mints),
        JSON.stringify(parsed.relays),
        parsed.eventId,
        parsed.updatedAt,
        now,
      );

    // Register the user's advertised tip relays (up to first 12 to avoid polluting registry with 60-relay spam lists)
    for (const relayUrl of parsed.relays.slice(0, 12)) {
      this.registerRelay(relayUrl, ['inbox']);
    }

    this.revalidateTipsForRecipientInternal(parsed.pubkey);
  }

  private handleKind10002(event: NostrEvent, now: number): void {
    const parsed = parseNip65RelayListEvent(event);
    if (!parsed) return;

    const existing = this.db
      .prepare('SELECT created_at FROM nostr_relay_lists WHERE pubkey = ?')
      .get(parsed.pubkey) as { created_at: number } | undefined;

    if (existing && existing.created_at > parsed.updatedAt) {
      return;
    }

    this.db
      .prepare(
        `INSERT INTO nostr_relay_lists
           (pubkey, read_relays_json, write_relays_json, event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET
           read_relays_json = excluded.read_relays_json,
           write_relays_json = excluded.write_relays_json,
           event_id = excluded.event_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        parsed.pubkey,
        JSON.stringify(parsed.readRelays),
        JSON.stringify(parsed.writeRelays),
        parsed.eventId,
        parsed.updatedAt,
        now,
      );

    // If this user is tip-enabled, ensure their top inbox & outbox relays are registered
    if (this.isPubkeyTipEnabled(parsed.pubkey)) {
      for (const r of parsed.readRelays.slice(0, 8)) {
        this.registerRelay(r, ['inbox']);
      }
      for (const r of parsed.writeRelays.slice(0, 6)) {
        this.registerRelay(r, ['outbox']);
      }
    }
  }

  private handleKind9322(event: NostrEvent, relaySeen: string | null): number {
    const parsed = parseScrupleTipEvent(event);
    if (!parsed) return 0;

    if (parsed.targetRelayHint) {
      this.registerRelay(parsed.targetRelayHint, ['hint']);
    }

    const recipientCfg = this.getRecipientTipConfigForValidation(parsed.recipientPubkey);
    const validation = validateScrupleTipForObserver(parsed, recipientCfg);
    const effectiveFedUrl = parsed.fedUrl ?? validation.tokenGatewayUrl;
    this.upsertMint(parsed.fedId, effectiveFedUrl, parsed.createdAt);

    let verifiedGrainsAdded = 0;

    this.db
      .prepare(
        `INSERT INTO nostr_tips (
           event_id, sender_pubkey, recipient_pubkey, created_at,
           fed_id, fed_url, declared_amount_grains, decoded_amount_grains,
           claimable_grains, verified_grains, note_count,
           token_valid, p2pk_valid, recipient_pk_match, mint_accepted,
           salt, salt_verified, validation_status, validation_reason,
           target_event_id, target_a_tag, target_kind, message, raw_token, relay_seen
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.eventId,
        parsed.senderPubkey,
        parsed.recipientPubkey,
        parsed.createdAt,
        parsed.fedId,
        effectiveFedUrl,
        parsed.declaredAmountGrains,
        validation.decodedAmountGrains,
        validation.claimableGrains,
        0,
        validation.notes.length,
        validation.tokenValid ? 1 : 0,
        validation.p2pkValid ? 1 : 0,
        validation.recipientPkMatch === null ? null : validation.recipientPkMatch ? 1 : 0,
        validation.mintAccepted === null ? null : validation.mintAccepted ? 1 : 0,
        parsed.salt,
        validation.saltVerified === null ? null : validation.saltVerified ? 1 : 0,
        validation.status,
        validation.reason,
        parsed.targetEventId,
        parsed.targetATag,
        parsed.targetKind,
        parsed.message,
        parsed.token,
        relaySeen,
      );

    // Record decoded notes for audit trail; promote into stats ONLY when verified & claimable
    verifiedGrainsAdded = this.recordAndCountTipNotesInternal(
      parsed.eventId,
      parsed.senderPubkey,
      parsed.recipientPubkey,
      parsed.createdAt,
      parsed.fedId,
      validation.status === 'verified',
      validation.saltVerified === true,
      validation.notes,
      parsed.targetEventId,
    );

    // Also add tip event to feed_items (kind 9322) when valid token (so Tips Stream tab shows it)
    if (validation.tokenValid && validation.claimableGrains > 0) {
      this.db
        .prepare(
          `INSERT INTO nostr_feed_items (
             event_id, pubkey, kind, created_at, root_id, parent_id, is_reply,
             match_reason, content, relay_hint, tip_count, tip_grains_total, last_activity_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, 'tip', ?, ?, 1, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
             tip_grains_total = excluded.tip_grains_total`,
        )
        .run(
          parsed.eventId,
          parsed.senderPubkey,
          SCRUPLE_TIP_KIND,
          parsed.createdAt,
          parsed.targetEventId,
          parsed.targetEventId,
          parsed.message,
          parsed.targetRelayHint ?? relaySeen,
          verifiedGrainsAdded > 0 ? verifiedGrainsAdded : validation.claimableGrains,
          parsed.createdAt,
        );
    }

    return verifiedGrainsAdded;
  }

  private recordAndCountTipNotesInternal(
    eventId: string,
    senderPubkey: string,
    recipientPubkey: string,
    createdAt: number,
    fedId: string,
    isVerified: boolean,
    isAttributed: boolean,
    notes: ReadonlyArray<{
      cm: string;
      nf: string;
      fedId: string;
      treeId: number;
      leafIndex: number;
      amountGrains: number;
      receiverPk: string;
      locktime: number;
      isClaimableNow: boolean;
    }>,
    targetEventId: string | null,
  ): number {
    let addedGrains = 0;
    let addedNotes = 0;
    let addedSaltGrains = 0;

    for (const note of notes) {
      const existing = this.db
        .prepare(
          'SELECT counted_in_stats, is_attributed, amount_grains FROM nostr_tip_notes WHERE cm = ?',
        )
        .get(note.cm) as
        | { counted_in_stats: number; is_attributed: number; amount_grains: number }
        | undefined;

      const shouldCount = isVerified && note.isClaimableNow;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO nostr_tip_notes (
               cm, nf, fed_id, tree_id, leaf_index, amount_grains, receiver_pk, locktime,
               first_event_id, attributed_event_id, sender_pubkey, recipient_pubkey,
               created_at, is_attributed, counted_in_stats
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            note.cm,
            note.nf,
            note.fedId,
            note.treeId,
            note.leafIndex,
            note.amountGrains,
            note.receiverPk,
            note.locktime,
            eventId,
            eventId,
            senderPubkey,
            recipientPubkey,
            createdAt,
            isAttributed ? 1 : 0,
            shouldCount ? 1 : 0,
          );

        if (shouldCount) {
          addedGrains += note.amountGrains;
          addedNotes += 1;
          if (isAttributed) addedSaltGrains += note.amountGrains;
        }
      } else if (shouldCount && existing.counted_in_stats === 0) {
        // Note was previously stored uncounted (pending_config) -> now verified!
        this.db
          .prepare(
            `UPDATE nostr_tip_notes
             SET counted_in_stats = 1,
                 attributed_event_id = CASE WHEN ? = 1 THEN ? ELSE attributed_event_id END,
                 sender_pubkey = CASE WHEN ? = 1 THEN ? ELSE sender_pubkey END,
                 is_attributed = CASE WHEN ? = 1 THEN 1 ELSE is_attributed END
             WHERE cm = ?`,
          )
          .run(
            isAttributed ? 1 : 0,
            eventId,
            isAttributed ? 1 : 0,
            senderPubkey,
            isAttributed ? 1 : 0,
            note.cm,
          );
        addedGrains += note.amountGrains;
        addedNotes += 1;
        if (isAttributed) addedSaltGrains += note.amountGrains;
      } else if (shouldCount && existing.counted_in_stats === 1 && existing.is_attributed === 0 && isAttributed) {
        // Appendix E step 6: upgrade attribution to salt-verified event without double-counting grains!
        this.db
          .prepare(
            `UPDATE nostr_tip_notes
             SET attributed_event_id = ?,
                 sender_pubkey = ?,
                 is_attributed = 1
             WHERE cm = ?`,
          )
          .run(eventId, senderPubkey, note.cm);
        addedSaltGrains += existing.amount_grains;
      }
    }

    if (addedGrains > 0 || addedSaltGrains > 0) {
      if (addedGrains > 0) {
        this.db
          .prepare('UPDATE nostr_tips SET verified_grains = verified_grains + ? WHERE event_id = ?')
          .run(addedGrains, eventId);
      }
      this.addRollupDelta(createdAt, fedId, {
        verifiedGrains: addedGrains,
        noteCount: addedNotes,
        tipEventCount: addedGrains > 0 ? 1 : 0,
        saltAttributedGrains: addedSaltGrains,
      });

      if (addedGrains > 0 && targetEventId) {
        this.db
          .prepare(
            `UPDATE nostr_feed_items
             SET tip_count = tip_count + 1,
                 tip_grains_total = tip_grains_total + ?,
                 last_activity_at = MAX(last_activity_at, ?)
             WHERE event_id = ?`,
          )
          .run(addedGrains, createdAt, targetEventId);
      }
    }

    return addedGrains;
  }

  /**
   * Re-validate `pending_config` (or `mismatch` after key rotation) tips for a recipient
   * once their `kind:10022` or legacy `kind:0` config is discovered/updated.
   */
  private revalidateTipsForRecipientInternal(recipientPubkey: string): number {
    const recipientCfg = this.getRecipientTipConfigForValidation(recipientPubkey);
    if (!recipientCfg) return 0;

    const rows = this.db
      .prepare(
        `SELECT t.event_id, e.pubkey, e.created_at, e.kind, e.tags_json, e.content, e.sig
         FROM nostr_tips t
         JOIN nostr_events e ON e.id = t.event_id
         WHERE t.recipient_pubkey = ?
           AND t.validation_status IN ('pending_config', 'mismatch')
           AND t.token_valid = 1`,
      )
      .all(recipientPubkey) as Array<{
      event_id: string;
      pubkey: string;
      created_at: number;
      kind: number;
      tags_json: string;
      content: string;
      sig: string;
    }>;

    let totalNewlyVerified = 0;
    for (const row of rows) {
      const event: NostrEvent = {
        id: row.event_id,
        pubkey: row.pubkey,
        created_at: row.created_at,
        kind: row.kind,
        tags: safeParseJson<string[][]>(row.tags_json, []),
        content: row.content,
        sig: row.sig,
      };
      const parsed = parseScrupleTipEvent(event);
      if (!parsed) continue;
      const validation = validateScrupleTipForObserver(parsed, recipientCfg);

      this.db
        .prepare(
          `UPDATE nostr_tips
           SET validation_status = ?,
               validation_reason = ?,
               recipient_pk_match = ?,
               mint_accepted = ?,
               salt_verified = ?
           WHERE event_id = ?`,
        )
        .run(
          validation.status,
          validation.reason,
          validation.recipientPkMatch === null ? null : validation.recipientPkMatch ? 1 : 0,
          validation.mintAccepted === null ? null : validation.mintAccepted ? 1 : 0,
          validation.saltVerified === null ? null : validation.saltVerified ? 1 : 0,
          parsed.eventId,
        );

      if (validation.status === 'verified') {
        const added = this.recordAndCountTipNotesInternal(
          parsed.eventId,
          parsed.senderPubkey,
          parsed.recipientPubkey,
          parsed.createdAt,
          parsed.fedId,
          true,
          validation.saltVerified === true,
          validation.notes,
          parsed.targetEventId,
        );
        totalNewlyVerified += added;
      }
    }
    return totalNewlyVerified;
  }

  private handleKind1Or1111(
    event: NostrEvent,
    relaySeen: string | null,
    forceMatchReason?: string,
  ): boolean {
    const replyRef = parsePublicThreadReply(event);

    if (replyRef) {
      if (replyRef.relayHint) {
        this.registerRelay(replyRef.relayHint, ['hint']);
      }
      this.db
        .prepare(
          `INSERT INTO nostr_replies (
             event_id, kind, pubkey, created_at,
             root_event_id, root_kind, root_pubkey,
             parent_event_id, parent_kind, parent_pubkey,
             content, relay_hint
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO NOTHING`,
        )
        .run(
          replyRef.eventId,
          replyRef.kind,
          replyRef.pubkey,
          replyRef.createdAt,
          replyRef.rootEventId,
          replyRef.rootKind,
          replyRef.rootPubkey,
          replyRef.parentEventId,
          replyRef.parentKind,
          replyRef.parentPubkey,
          replyRef.content,
          replyRef.relayHint ?? relaySeen,
        );

      // Update denormalized reply counts on root (and parent if distinct)
      const k1Delta = replyRef.kind === 1 ? 1 : 0;
      const k1111Delta = replyRef.kind === 1111 ? 1 : 0;
      const targets =
        replyRef.rootEventId === replyRef.parentEventId
          ? [replyRef.rootEventId]
          : [replyRef.rootEventId, replyRef.parentEventId];
      for (const tid of targets) {
        this.db
          .prepare(
            `UPDATE nostr_feed_items
             SET reply_count = reply_count + 1,
                 kind1_reply_count = kind1_reply_count + ?,
                 kind1111_reply_count = kind1111_reply_count + ?,
                 last_activity_at = MAX(last_activity_at, ?)
             WHERE event_id = ?`,
          )
          .run(k1Delta, k1111Delta, replyRef.createdAt, tid);
      }
    }

    const authorIsTipEnabled = this.isPubkeyTipEnabled(event.pubkey);
    const discourseMatch = matchScrupleDiscourse(event, { authorIsTipEnabled });
    const matchReason = discourseMatch ?? forceMatchReason;
    // Also store tipped target notes with match_reason = 'tipped' so the Tipped Notes tab
    // and Tip Ledger can display them without polluting Scruple Talk discourse feeds.
    const hasTips = this.db
      .prepare('SELECT COUNT(*) AS c FROM nostr_tips WHERE target_event_id = ?')
      .get(event.id.toLowerCase()) as { c: number };

    if (matchReason || hasTips.c > 0) {
      this.indexFeedItem(event, matchReason ?? 'tipped', relaySeen);
      return Boolean(discourseMatch || forceMatchReason === 'client');
    }
    return false;
  }

  private indexFeedItem(event: NostrEvent, matchReason: string, relayHint: string | null): void {
    const eventId = event.id.toLowerCase();
    const replyRef = parsePublicThreadReply(event);

    // Back-compute existing replies, reactions, and verified tips targeting this event
    const repCounts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN kind = 1 THEN 1 ELSE 0 END) AS k1,
           SUM(CASE WHEN kind = 1111 THEN 1 ELSE 0 END) AS k1111,
           MAX(created_at) AS max_at
         FROM nostr_replies
         WHERE root_event_id = ? OR parent_event_id = ?`,
      )
      .get(eventId, eventId) as {
      total: number;
      k1: number | null;
      k1111: number | null;
      max_at: number | null;
    };

    const reactCount = this.db
      .prepare('SELECT COUNT(*) AS c FROM nostr_reactions WHERE target_event_id = ?')
      .get(eventId) as { c: number };

    const tipAgg = this.db
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(verified_grains), 0) AS grains, MAX(created_at) AS max_at
         FROM nostr_tips
         WHERE target_event_id = ? AND validation_status = 'verified' AND verified_grains > 0`,
      )
      .get(eventId) as { c: number; grains: number; max_at: number | null };

    const lastActivity = Math.max(
      event.created_at,
      repCounts.max_at ?? 0,
      tipAgg.max_at ?? 0,
    );

    this.db
      .prepare(
        `INSERT INTO nostr_feed_items (
           event_id, pubkey, kind, created_at, root_id, parent_id, is_reply,
           match_reason, content, relay_hint,
           reply_count, kind1_reply_count, kind1111_reply_count,
           reaction_count, tip_count, tip_grains_total, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET
           match_reason = CASE
             WHEN nostr_feed_items.match_reason = 'tipped'
               AND excluded.match_reason IN ('hashtag', 'content', 'client')
             THEN excluded.match_reason
             ELSE nostr_feed_items.match_reason
           END`,
      )
      .run(
        eventId,
        event.pubkey.toLowerCase(),
        event.kind,
        event.created_at,
        replyRef?.rootEventId ?? null,
        replyRef?.parentEventId ?? null,
        replyRef ? 1 : 0,
        matchReason,
        event.content,
        replyRef?.relayHint ?? relayHint,
        repCounts.total ?? 0,
        repCounts.k1 ?? 0,
        repCounts.k1111 ?? 0,
        reactCount.c ?? 0,
        tipAgg.c ?? 0,
        tipAgg.grains ?? 0,
        lastActivity,
      );
  }

  private handleKind7(event: NostrEvent): void {
    const eTag = [...event.tags]
      .reverse()
      .find((t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string' && /^[0-9a-f]{64}$/i.test(t[1]));
    if (!eTag) return;
    const targetEventId = eTag[1].toLowerCase();
    const pTag = [...event.tags].reverse().find((t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string');
    const kTag = event.tags.find((t) => Array.isArray(t) && t[0] === 'k' && typeof t[1] === 'string');
    const targetKind = kTag ? Number.parseInt(kTag[1], 10) : null;
    const rawEmoji = (event.content ?? '').trim();
    const emoji = !rawEmoji || rawEmoji === '+' ? '❤️' : rawEmoji === '-' ? '👎' : rawEmoji;

    this.db
      .prepare(
        `INSERT INTO nostr_reactions (event_id, pubkey, target_event_id, target_pubkey, target_kind, emoji, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(
        event.id.toLowerCase(),
        event.pubkey.toLowerCase(),
        targetEventId,
        normalizePubkey(pTag?.[1]),
        targetKind !== null && !Number.isNaN(targetKind) ? targetKind : null,
        emoji,
        event.created_at,
      );

    this.db
      .prepare('UPDATE nostr_feed_items SET reaction_count = reaction_count + 1 WHERE event_id = ?')
      .run(targetEventId);
  }

  private handleKind5(event: NostrEvent): void {
    const author = event.pubkey.toLowerCase();
    for (const tag of event.tags) {
      if (!Array.isArray(tag) || tag[0] !== 'e' || typeof tag[1] !== 'string') continue;
      const targetId = tag[1].toLowerCase();
      // Only honor deletion when author matches
      const reactRow = this.db
        .prepare('SELECT target_event_id FROM nostr_reactions WHERE event_id = ? AND pubkey = ?')
        .get(targetId, author) as { target_event_id: string } | undefined;
      if (reactRow) {
        this.db.prepare('DELETE FROM nostr_reactions WHERE event_id = ?').run(targetId);
        this.db
          .prepare(
            'UPDATE nostr_feed_items SET reaction_count = MAX(0, reaction_count - 1) WHERE event_id = ?',
          )
          .run(reactRow.target_event_id);
      }

      const replyRow = this.db
        .prepare('SELECT kind, root_event_id, parent_event_id FROM nostr_replies WHERE event_id = ? AND pubkey = ?')
        .get(targetId, author) as
        | { kind: number; root_event_id: string; parent_event_id: string }
        | undefined;
      if (replyRow) {
        this.db.prepare('DELETE FROM nostr_replies WHERE event_id = ?').run(targetId);
        const k1 = replyRow.kind === 1 ? 1 : 0;
        const k1111 = replyRow.kind === 1111 ? 1 : 0;
        const targets =
          replyRow.root_event_id === replyRow.parent_event_id
            ? [replyRow.root_event_id]
            : [replyRow.root_event_id, replyRow.parent_event_id];
        for (const tid of targets) {
          this.db
            .prepare(
              `UPDATE nostr_feed_items
               SET reply_count = MAX(0, reply_count - 1),
                   kind1_reply_count = MAX(0, kind1_reply_count - ?),
                   kind1111_reply_count = MAX(0, kind1111_reply_count - ?)
               WHERE event_id = ?`,
            )
            .run(k1, k1111, tid);
        }
      }

      this.db
        .prepare('DELETE FROM nostr_feed_items WHERE event_id = ? AND pubkey = ?')
        .run(targetId, author);
    }
  }

  isPubkeyTipEnabled(pubkey: string): boolean {
    const pk = pubkey.toLowerCase();
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM nostr_tip_configs WHERE pubkey = ?
         UNION ALL
         SELECT 1 AS ok FROM nostr_profiles
           WHERE pubkey = ? AND legacy_scruple_pk IS NOT NULL AND legacy_scruple_mints_json != '[]'
         LIMIT 1`,
      )
      .get(pk, pk);
    return Boolean(row);
  }

  getAllTipEnabledPubkeys(): string[] {
    const rows = this.db
      .prepare(
        `SELECT pubkey FROM nostr_tip_configs
         UNION
         SELECT pubkey FROM nostr_profiles
         WHERE legacy_scruple_pk IS NOT NULL AND legacy_scruple_mints_json != '[]'`,
      )
      .all() as Array<{ pubkey: string }>;
    return rows.map((r) => r.pubkey);
  }

  /**
   * Pubkeys we know about (tip-enabled, tip senders/recipients, feed authors)
   * that are missing or have stale metadata / NIP-65 relay lists.
   */
  getPubkeysNeedingMetadata(limit = 200, staleBeforeSec = nowSec() - 6 * 3600): string[] {
    const rows = this.db
      .prepare(
        `WITH tracked(pubkey) AS (
           SELECT pubkey FROM nostr_tip_configs
           UNION SELECT recipient_pubkey FROM nostr_tips
           UNION SELECT sender_pubkey FROM nostr_tips
           UNION SELECT pubkey FROM nostr_feed_items
           UNION SELECT pubkey FROM nostr_replies
         )
         SELECT t.pubkey
         FROM tracked t
         LEFT JOIN nostr_profiles p ON p.pubkey = t.pubkey
         LEFT JOIN nostr_relay_lists r ON r.pubkey = t.pubkey
         WHERE p.pubkey IS NULL OR r.pubkey IS NULL OR p.updated_at < ?
         LIMIT ?`,
      )
      .all(staleBeforeSec, limit) as Array<{ pubkey: string }>;
    return rows.map((r) => r.pubkey);
  }

  /** Missing `e`-tagged target event IDs referenced by Scruple tips. */
  getMissingTipTargetEventIds(limit = 100): Array<{ eventId: string; relayHint: string | null; recipientPubkey: string }> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.target_event_id AS event_id, t.relay_seen, t.recipient_pubkey
         FROM nostr_tips t
         LEFT JOIN nostr_events e ON e.id = t.target_event_id
         WHERE t.target_event_id IS NOT NULL AND e.id IS NULL
         ORDER BY t.created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ event_id: string; relay_seen: string | null; recipient_pubkey: string }>;

    return rows.map((r) => ({
      eventId: r.event_id,
      relayHint: r.relay_seen,
      recipientPubkey: r.recipient_pubkey,
    }));
  }

  /**
   * Smart Inbox/Outbox Relay Coverage Planner:
   * - For every tip-enabled user (`kind:10022` or legacy `kind:0`), gathers their priority-ordered
   *   inbox relays (`kind:10022` `relay` tags first, then NIP-65 `kind:10002` `read` relays).
   * - Prioritizes personal/community non-seed relays so tips sent only to niche inboxes are caught,
   *   while capping per-user fan-out and respecting relay cooldown health.
   * - Updates `inbox_user_count` and `outbox_user_count` in `nostr_relays`.
   */
  computeRelayCoveragePlan(options?: {
    maxPersonalPerUser?: number;
    maxSeedPerUser?: number;
    maxOutboxPerUser?: number;
  }): RelayCoveragePlan {
    const maxPersonal = options?.maxPersonalPerUser ?? 4;
    const maxSeed = options?.maxSeedPerUser ?? 2;
    const maxOutbox = options?.maxOutboxPerUser ?? 2;
    const ts = nowSec();

    // Load relay health / cooldown map
    const relayRows = this.db
      .prepare('SELECT url, cooldown_until, fail_count, events_received FROM nostr_relays')
      .all() as Array<{
      url: string;
      cooldown_until: number | null;
      fail_count: number;
      events_received: number;
    }>;
    const relayHealth = new Map(relayRows.map((r) => [r.url, r]));

    const tipUsers = this.db
      .prepare(
        `WITH enabled(pubkey) AS (
           SELECT pubkey FROM nostr_tip_configs
           UNION
           SELECT pubkey FROM nostr_profiles
           WHERE legacy_scruple_pk IS NOT NULL AND legacy_scruple_mints_json != '[]'
         )
         SELECT
           e.pubkey,
           tc.relays_json AS tip_relays_json,
           rl.read_relays_json,
           rl.write_relays_json
         FROM enabled e
         LEFT JOIN nostr_tip_configs tc ON tc.pubkey = e.pubkey
         LEFT JOIN nostr_relay_lists rl ON rl.pubkey = e.pubkey`,
      )
      .all() as Array<{
      pubkey: string;
      tip_relays_json: string | null;
      read_relays_json: string | null;
      write_relays_json: string | null;
    }>;

    const inboxMap = new Map<string, Set<string>>();
    const outboxMap = new Map<string, Set<string>>();
    const allInboxCounts = new Map<string, number>();
    const allOutboxCounts = new Map<string, number>();

    const isCoolingDown = (url: string): boolean => {
      const h = relayHealth.get(url);
      return Boolean(h?.cooldown_until && h.cooldown_until > ts);
    };

    for (const user of tipUsers) {
      const tipRelays = safeParseJson<string[]>(user.tip_relays_json, []);
      const nip65Read = safeParseJson<string[]>(user.read_relays_json, []);
      const nip65Write = safeParseJson<string[]>(user.write_relays_json, []);

      // Priority order: kind:10022 relays first (explicit tip delivery relays), then NIP-65 read
      const orderedInbox: string[] = [];
      const seen = new Set<string>();
      for (const raw of [...tipRelays, ...nip65Read]) {
        const safe = isSafePublicRelayUrl(raw, this.allowLoopbackRelays);
        if (safe && !seen.has(safe)) {
          seen.add(safe);
          orderedInbox.push(safe);
        }
      }

      // Count total users referencing top relays (first 12) for accurate visibility metrics
      for (const url of orderedInbox.slice(0, 12)) {
        this.registerRelay(url, ['inbox']);
        allInboxCounts.set(url, (allInboxCounts.get(url) ?? 0) + 1);
      }

      // Select healthy personal relays + healthy seed relays for active monitoring
      let personalPicked = 0;
      let seedPicked = 0;
      for (const url of orderedInbox) {
        if (isCoolingDown(url)) continue;
        const isSeed = this.seedRelaySet.has(url);
        if (!isSeed && personalPicked < maxPersonal) {
          personalPicked += 1;
          let set = inboxMap.get(url);
          if (!set) {
            set = new Set();
            inboxMap.set(url, set);
          }
          set.add(user.pubkey);
        } else if (isSeed && seedPicked < maxSeed) {
          seedPicked += 1;
          let set = inboxMap.get(url);
          if (!set) {
            set = new Set();
            inboxMap.set(url, set);
          }
          set.add(user.pubkey);
        }
        if (personalPicked >= maxPersonal && seedPicked >= maxSeed) break;
      }

      // Outbox relays for catching Scruple posts & replies from tip-enabled community members
      let outboxPicked = 0;
      for (const raw of nip65Write.slice(0, 8)) {
        const safe = isSafePublicRelayUrl(raw, this.allowLoopbackRelays);
        if (!safe) continue;
        this.registerRelay(safe, ['outbox']);
        allOutboxCounts.set(safe, (allOutboxCounts.get(safe) ?? 0) + 1);
        if (!isCoolingDown(safe) && !this.seedRelaySet.has(safe) && outboxPicked < maxOutbox) {
          outboxPicked += 1;
          let set = outboxMap.get(safe);
          if (!set) {
            set = new Set();
            outboxMap.set(safe, set);
          }
          set.add(user.pubkey);
        }
      }
    }

    // Persist updated inbox/outbox counts in a single transaction
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE nostr_relays SET inbox_user_count = 0, outbox_user_count = 0').run();
      const updInbox = this.db.prepare('UPDATE nostr_relays SET inbox_user_count = ? WHERE url = ?');
      for (const [url, count] of allInboxCounts.entries()) {
        updInbox.run(count, url);
      }
      const updOutbox = this.db.prepare('UPDATE nostr_relays SET outbox_user_count = ? WHERE url = ?');
      for (const [url, count] of allOutboxCounts.entries()) {
        updOutbox.run(count, url);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const inboxTargets: InboxRelayTarget[] = Array.from(inboxMap.entries())
      .map(([relayUrl, set]) => ({
        relayUrl,
        pubkeys: [...set],
        isSeed: this.seedRelaySet.has(relayUrl),
      }))
      .sort((a, b) => {
        // Prioritize non-seed personal/community relays first, then higher user coverage
        if (a.isSeed !== b.isSeed) return a.isSeed ? 1 : -1;
        return b.pubkeys.length - a.pubkeys.length;
      });

    const outboxTargets: InboxRelayTarget[] = Array.from(outboxMap.entries())
      .map(([relayUrl, set]) => ({
        relayUrl,
        pubkeys: [...set],
        isSeed: false,
      }))
      .sort((a, b) => b.pubkeys.length - a.pubkeys.length);

    return {
      inboxTargets,
      outboxTargets,
      coveredUserCount: tipUsers.length,
    };
  }

  /** Build a `profiles` dictionary for any list of pubkeys in one batched SQL query. */
  getProfilesMap(pubkeys: Iterable<string>): Record<string, NostrPublicProfileDTO> {
    const unique = Array.from(
      new Set(Array.from(pubkeys).map((p) => p.toLowerCase()).filter((p) => /^[0-9a-f]{64}$/.test(p))),
    );
    const out: Record<string, NostrPublicProfileDTO> = {};
    if (unique.length === 0) return out;

    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT
           k.pubkey,
           p.name, p.display_name, p.about, p.picture, p.banner, p.nip05, p.lud16,
           p.legacy_scruple_pk, p.legacy_scruple_mints_json, p.created_at AS p_created,
           tc.active_sqisign_pk, tc.mints_json AS tc_mints_json, tc.created_at AS tc_created
         FROM (SELECT value AS pubkey FROM json_each(?)) k
         LEFT JOIN nostr_profiles p ON p.pubkey = k.pubkey
         LEFT JOIN nostr_tip_configs tc ON tc.pubkey = k.pubkey`,
      )
      .all(JSON.stringify(unique)) as Array<{
      pubkey: string;
      name: string | null;
      display_name: string | null;
      about: string | null;
      picture: string | null;
      banner: string | null;
      nip05: string | null;
      lud16: string | null;
      legacy_scruple_pk: string | null;
      legacy_scruple_mints_json: string | null;
      p_created: number | null;
      active_sqisign_pk: string | null;
      tc_mints_json: string | null;
      tc_created: number | null;
    }>;

    // Suppress unused placeholder warning (we used json_each for unbounded batch sizes cleanly!)
    void placeholders;

    for (const r of rows) {
      const has10022 = Boolean(r.active_sqisign_pk);
      const legacyMints = safeParseJson<ScrupleMintEntry[]>(r.legacy_scruple_mints_json, []);
      const hasLegacy = !has10022 && Boolean(r.legacy_scruple_pk) && legacyMints.length > 0;
      const mints = has10022
        ? safeParseJson<ScrupleMintEntry[]>(r.tc_mints_json, [])
        : hasLegacy
          ? legacyMints
          : [];

      out[r.pubkey] = {
        pubkey: r.pubkey,
        npub: pubkeyToNpub(r.pubkey),
        name: r.name,
        displayName: r.display_name,
        about: r.about,
        picture: r.picture,
        banner: r.banner,
        nip05: r.nip05,
        lud16: r.lud16,
        tipsEnabled: has10022 || hasLegacy,
        tipConfigSource: has10022 ? 'kind10022' : hasLegacy ? 'kind0' : null,
        sqisignPk: has10022 ? r.active_sqisign_pk : hasLegacy ? r.legacy_scruple_pk : null,
        mints,
        updatedAt: Math.max(r.p_created ?? 0, r.tc_created ?? 0),
      };
    }

    return out;
  }

  /** Fast pre-aggregated Scruple Tip statistics over any time period (`24h`, `7d`, `30d`, `90d`, `1y`, `all`), optionally scoped to one `fedId`. */
  getTipStats(
    periodInput?: string | null,
    nowTs = nowSec(),
    fedIdInput?: string | null,
  ): NostrTipStatsDTO {
    const period = normalizeTipPeriod(periodInput);
    const fedFilter =
      fedIdInput && /^[0-9a-f]{64}$/i.test(fedIdInput.trim())
        ? fedIdInput.trim().toLowerCase()
        : null;
    const rollupFedKey = fedFilter ?? 'ALL';
    const windowSec = PERIOD_SECONDS[period];
    const periodStartTs = windowSec === null ? 0 : nowTs - windowSec;
    const bucketSize: 'hour' | 'day' = period === '24h' ? 'hour' : 'day';
    const rollupTable =
      bucketSize === 'hour' ? 'nostr_tip_rollups_hourly' : 'nostr_tip_rollups_daily';
    const bucketStep = bucketSize === 'hour' ? 3600 : 86400;
    const alignedStart =
      periodStartTs > 0 ? Math.floor(periodStartTs / bucketStep) * bucketStep : 0;

    // 1. Read bucketed series directly from pre-aggregated rollup table!
    const rawBuckets = this.db
      .prepare(
        `SELECT bucket_ts, verified_grains, tip_event_count, note_count, salt_attributed_grains
         FROM ${rollupTable}
         WHERE fed_id = ? AND bucket_ts >= ?
         ORDER BY bucket_ts ASC`,
      )
      .all(rollupFedKey, alignedStart) as Array<{
      bucket_ts: number;
      verified_grains: number;
      tip_event_count: number;
      note_count: number;
      salt_attributed_grains: number;
    }>;

    // Fill zero buckets for clean continuous time-series charts
    const bucketMap = new Map(rawBuckets.map((b) => [b.bucket_ts, b]));
    const buckets: NostrTimeBucketDTO[] = [];
    const endBucket = Math.floor(nowTs / bucketStep) * bucketStep;
    const startBucket =
      windowSec !== null
        ? alignedStart
        : rawBuckets.length > 0
          ? rawBuckets[0].bucket_ts
          : endBucket - 29 * bucketStep;

    const maxPoints = 366;
    const spanSteps = Math.floor((endBucket - startBucket) / bucketStep);
    const effectiveStart =
      spanSteps > maxPoints ? endBucket - maxPoints * bucketStep : startBucket;

    for (let ts = effectiveStart; ts <= endBucket; ts += bucketStep) {
      const b = bucketMap.get(ts);
      buckets.push({
        bucketTs: ts,
        verifiedGrains: b?.verified_grains ?? 0,
        tipCount: b?.tip_event_count ?? 0,
        noteCount: b?.note_count ?? 0,
        saltAttributedGrains: b?.salt_attributed_grains ?? 0,
      });
    }

    // 2. Period totals from indexed nostr_tip_notes (exact, cm-deduplicated!) + validation audit counts from nostr_tips
    const fedNoteClause = fedFilter ? ' AND fed_id = ?' : '';
    const fedArgs: SQLInputValue[] = fedFilter ? [periodStartTs, fedFilter] : [periodStartTs];

    const noteTotals = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(amount_grains), 0) AS grains,
           COUNT(*) AS note_count,
           COALESCE(SUM(CASE WHEN is_attributed = 1 THEN amount_grains ELSE 0 END), 0) AS salt_grains,
           COUNT(DISTINCT attributed_event_id) AS tip_count,
           COUNT(DISTINCT CASE WHEN is_attributed = 1 THEN attributed_event_id END) AS salt_tip_count,
           COUNT(DISTINCT sender_pubkey) AS unique_tippers,
           COUNT(DISTINCT recipient_pubkey) AS unique_recipients
         FROM nostr_tip_notes
         WHERE counted_in_stats = 1 AND created_at >= ?${fedNoteClause}`,
      )
      .get(...fedArgs) as {
      grains: number;
      note_count: number;
      salt_grains: number;
      tip_count: number;
      salt_tip_count: number;
      unique_tippers: number;
      unique_recipients: number;
    };

    const tipAudit = this.db
      .prepare(
        `SELECT
           COALESCE(MAX(CASE WHEN validation_status = 'verified' THEN verified_grains ELSE 0 END), 0) AS max_tip,
           SUM(CASE WHEN validation_status = 'pending_config' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN validation_status = 'mismatch' THEN 1 ELSE 0 END) AS mismatch_cnt,
           SUM(CASE WHEN validation_status = 'refundable_only' THEN 1 ELSE 0 END) AS refund_cnt,
           SUM(CASE WHEN validation_status = 'invalid_token' THEN 1 ELSE 0 END) AS invalid_cnt
         FROM nostr_tips
         WHERE created_at >= ?${fedNoteClause}`,
      )
      .get(...fedArgs) as {
      max_tip: number;
      pending_cnt: number | null;
      mismatch_cnt: number | null;
      refund_cnt: number | null;
      invalid_cnt: number | null;
    };

    // 3. Previous period comparison (for finite periods)
    let previousPeriod: NostrTipStatsDTO['previousPeriod'] = null;
    if (windowSec !== null) {
      const prevStart = periodStartTs - windowSec;
      const prevArgs: SQLInputValue[] = fedFilter
        ? [prevStart, periodStartTs, fedFilter]
        : [prevStart, periodStartTs];
      const prevRow = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(amount_grains), 0) AS grains,
             COUNT(DISTINCT attributed_event_id) AS tip_count
           FROM nostr_tip_notes
           WHERE counted_in_stats = 1 AND created_at >= ? AND created_at < ?${fedNoteClause}`,
        )
        .get(...prevArgs) as { grains: number; tip_count: number };

      const grainsChangePct =
        prevRow.grains > 0
          ? Math.round(((noteTotals.grains - prevRow.grains) / prevRow.grains) * 1000) / 10
          : noteTotals.grains > 0
            ? 100
            : null;
      previousPeriod = {
        verifiedGrains: prevRow.grains,
        verifiedTipCount: prevRow.tip_count,
        grainsChangePct,
      };
    }

    // 4. Per-mint breakdown
    const mintRows = this.db
      .prepare(
        `SELECT
           m.fed_id,
           m.url,
           COALESCE(agg.grains, 0) AS verified_grains,
           COALESCE(agg.tip_count, 0) AS tip_count,
           COALESCE(agg.note_count, 0) AS note_count
         FROM nostr_mints m
         LEFT JOIN (
           SELECT
             fed_id,
             SUM(amount_grains) AS grains,
             COUNT(DISTINCT attributed_event_id) AS tip_count,
             COUNT(*) AS note_count
           FROM nostr_tip_notes
           WHERE counted_in_stats = 1 AND created_at >= ?
           GROUP BY fed_id
         ) agg ON agg.fed_id = m.fed_id
         ORDER BY verified_grains DESC, m.last_seen_at DESC`,
      )
      .all(periodStartTs) as Array<{
      fed_id: string;
      url: string | null;
      verified_grains: number;
      tip_count: number;
      note_count: number;
    }>;

    // Count tip-enabled users per mint (hide empty dead mints)
    const mintUserCounts = this.countUsersPerMint();
    const mints: NostrMintStatDTO[] = mintRows
      .map((m) => ({
        fedId: m.fed_id,
        url: m.url,
        verifiedGrains: m.verified_grains,
        tipCount: m.tip_count,
        noteCount: m.note_count,
        enabledUserCount: mintUserCounts.get(m.fed_id) ?? 0,
      }))
      .filter((m) => m.verifiedGrains > 0 || m.enabledUserCount > 0);

    // 5. Top recipients & top tippers
    const topRecipients = (
      this.db
        .prepare(
          `SELECT
             recipient_pubkey AS pubkey,
             SUM(amount_grains) AS verified_grains,
             COUNT(DISTINCT attributed_event_id) AS tip_count,
             COUNT(*) AS note_count,
             MAX(created_at) AS last_tip_at
           FROM nostr_tip_notes
           WHERE counted_in_stats = 1 AND created_at >= ?${fedNoteClause}
           GROUP BY recipient_pubkey
           ORDER BY verified_grains DESC
           LIMIT 10`,
        )
        .all(...fedArgs) as Array<{
        pubkey: string;
        verified_grains: number;
        tip_count: number;
        note_count: number;
        last_tip_at: number;
      }>
    ).map<NostrTipLeaderboardRowDTO>((r) => ({
      pubkey: r.pubkey,
      verifiedGrains: r.verified_grains,
      tipCount: r.tip_count,
      noteCount: r.note_count,
      lastTipAt: r.last_tip_at,
    }));

    const topTippers = (
      this.db
        .prepare(
          `SELECT
             sender_pubkey AS pubkey,
             SUM(amount_grains) AS verified_grains,
             COUNT(DISTINCT attributed_event_id) AS tip_count,
             COUNT(*) AS note_count,
             MAX(created_at) AS last_tip_at
           FROM nostr_tip_notes
           WHERE counted_in_stats = 1 AND created_at >= ?${fedNoteClause}
           GROUP BY sender_pubkey
           ORDER BY verified_grains DESC
           LIMIT 10`,
        )
        .all(...fedArgs) as Array<{
        pubkey: string;
        verified_grains: number;
        tip_count: number;
        note_count: number;
        last_tip_at: number;
      }>
    ).map<NostrTipLeaderboardRowDTO>((r) => ({
      pubkey: r.pubkey,
      verifiedGrains: r.verified_grains,
      tipCount: r.tip_count,
      noteCount: r.note_count,
      lastTipAt: r.last_tip_at,
    }));

    // 6. Largest verified tips in period (with clean target excerpts)
    const largestRows = this.db
      .prepare(
        `SELECT t.event_id, t.sender_pubkey, t.recipient_pubkey, t.created_at, t.verified_grains,
                t.decoded_amount_grains, t.declared_amount_grains, t.fed_id, t.fed_url,
                t.salt_verified, t.validation_status, t.message, t.target_event_id, t.target_kind,
                te.content AS target_content
         FROM nostr_tips t
         LEFT JOIN nostr_events te ON te.id = t.target_event_id
         WHERE t.validation_status = 'verified' AND t.verified_grains > 0 AND t.created_at >= ?${fedFilter ? ' AND t.fed_id = ?' : ''}
         ORDER BY t.verified_grains DESC, t.created_at DESC
         LIMIT 8`,
      )
      .all(...fedArgs) as unknown as TipSummaryRow[];

    const largestTips = largestRows.map(mapTipSummaryRow);

    const profileKeys = new Set<string>();
    for (const r of topRecipients) profileKeys.add(r.pubkey);
    for (const r of topTippers) profileKeys.add(r.pubkey);
    for (const t of largestTips) {
      profileKeys.add(t.senderPubkey);
      profileKeys.add(t.recipientPubkey);
    }

    return {
      period,
      periodStartTs,
      generatedAt: nowTs,
      bucketSize,
      totals: {
        verifiedGrains: noteTotals.grains,
        verifiedTipCount: noteTotals.tip_count,
        verifiedNoteCount: noteTotals.note_count,
        saltAttributedGrains: noteTotals.salt_grains,
        saltAttributedTipCount: noteTotals.salt_tip_count,
        uniqueTippers: noteTotals.unique_tippers,
        uniqueRecipients: noteTotals.unique_recipients,
        averageTipGrains:
          noteTotals.tip_count > 0 ? Math.round(noteTotals.grains / noteTotals.tip_count) : 0,
        largestTipGrains: tipAudit.max_tip,
        pendingConfigCount: tipAudit.pending_cnt ?? 0,
        mismatchCount: tipAudit.mismatch_cnt ?? 0,
        refundableOnlyCount: tipAudit.refund_cnt ?? 0,
        invalidTokenCount: tipAudit.invalid_cnt ?? 0,
      },
      previousPeriod,
      buckets,
      mints,
      topRecipients,
      topTippers,
      largestTips,
      profiles: this.getProfilesMap(profileKeys),
    };
  }

  private countUsersPerMint(): Map<string, number> {
    const counts = new Map<string, number>();
    const cfgRows = this.db.prepare('SELECT pubkey, mints_json FROM nostr_tip_configs').all() as Array<{
      pubkey: string;
      mints_json: string;
    }>;
    const seenUsers = new Set<string>();
    for (const r of cfgRows) {
      seenUsers.add(r.pubkey);
      for (const m of safeParseJson<ScrupleMintEntry[]>(r.mints_json, [])) {
        counts.set(m.fedId, (counts.get(m.fedId) ?? 0) + 1);
      }
    }
    const legRows = this.db
      .prepare(
        `SELECT pubkey, legacy_scruple_mints_json
         FROM nostr_profiles
         WHERE legacy_scruple_pk IS NOT NULL AND legacy_scruple_mints_json != '[]'`,
      )
      .all() as Array<{ pubkey: string; legacy_scruple_mints_json: string }>;
    for (const r of legRows) {
      if (seenUsers.has(r.pubkey)) continue;
      for (const m of safeParseJson<ScrupleMintEntry[]>(r.legacy_scruple_mints_json, [])) {
        counts.set(m.fedId, (counts.get(m.fedId) ?? 0) + 1);
      }
    }
    return counts;
  }

  private getReactionsByTargetIds(
    targetIds: readonly string[],
    viewerPubkey?: string | null,
  ): Map<string, NostrReactionSummaryDTO[]> {
    const out = new Map<string, NostrReactionSummaryDTO[]>();
    if (targetIds.length === 0) return out;
    const viewer = viewerPubkey?.toLowerCase() ?? null;

    const rows = this.db
      .prepare(
        `SELECT event_id, pubkey, target_event_id, emoji
         FROM nostr_reactions
         WHERE target_event_id IN (SELECT value FROM json_each(?))
         ORDER BY created_at ASC`,
      )
      .all(JSON.stringify(targetIds)) as Array<{
      event_id: string;
      pubkey: string;
      target_event_id: string;
      emoji: string;
    }>;

    const grouped = new Map<
      string,
      Map<string, { pubkeys: string[]; seen: Set<string>; myEventId: string | null }>
    >();

    for (const r of rows) {
      let byEmoji = grouped.get(r.target_event_id);
      if (!byEmoji) {
        byEmoji = new Map();
        grouped.set(r.target_event_id, byEmoji);
      }
      let entry = byEmoji.get(r.emoji);
      if (!entry) {
        entry = { pubkeys: [], seen: new Set(), myEventId: null };
        byEmoji.set(r.emoji, entry);
      }
      if (!entry.seen.has(r.pubkey)) {
        entry.seen.add(r.pubkey);
        entry.pubkeys.push(r.pubkey);
      }
      if (viewer && r.pubkey === viewer) {
        entry.myEventId = r.event_id;
      }
    }

    for (const [tid, byEmoji] of grouped.entries()) {
      out.set(
        tid,
        Array.from(byEmoji.entries())
          .map(([emoji, info]) => ({
            emoji,
            count: info.pubkeys.length,
            pubkeys: info.pubkeys,
            myEventId: info.myEventId,
          }))
          .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji)),
      );
    }

    return out;
  }

  private getTipsByTargetIds(targetIds: readonly string[]): Map<string, NostrTipSummaryItemDTO[]> {
    const out = new Map<string, NostrTipSummaryItemDTO[]>();
    if (targetIds.length === 0) return out;

    const rows = this.db
      .prepare(
        `SELECT event_id, sender_pubkey, recipient_pubkey, created_at, verified_grains,
                decoded_amount_grains, declared_amount_grains, fed_id, fed_url,
                salt_verified, validation_status, message, target_event_id, target_kind
         FROM nostr_tips
         WHERE target_event_id IN (SELECT value FROM json_each(?))
           AND token_valid = 1
         ORDER BY created_at DESC`,
      )
      .all(JSON.stringify(targetIds)) as unknown as TipSummaryRow[];

    for (const r of rows) {
      if (!r.target_event_id) continue;
      let list = out.get(r.target_event_id);
      if (!list) {
        list = [];
        out.set(r.target_event_id, list);
      }
      list.push(mapTipSummaryRow(r));
    }

    return out;
  }

  getFeed(params: {
    filter?: string;
    sort?: string;
    search?: string;
    limit?: number;
    offset?: number;
    viewerPubkey?: string | null;
  }): NostrFeedResponseDTO {
    const filter = (params.filter ?? 'all').toLowerCase();
    const sort = (params.sort ?? 'recent').toLowerCase();
    const search = (params.search ?? '').trim();
    const limit = Math.min(Math.max(params.limit ?? 30, 1), 100);
    const offset = Math.max(params.offset ?? 0, 0);

    const where: string[] = [];
    const bind: SQLInputValue[] = [];

    if (filter === 'all') {
      where.push("f.kind IN (1, 1111) AND f.match_reason IN ('hashtag', 'content', 'client')");
    } else if (filter === 'tipped') {
      where.push('f.kind IN (1, 1111) AND f.tip_grains_total > 0');
    } else if (filter === 'tips') {
      where.push(`f.kind = ${SCRUPLE_TIP_KIND}`);
    } else if (filter === 'discussions') {
      where.push("(f.kind = 1111 OR f.reply_count > 0) AND f.match_reason IN ('hashtag', 'content', 'client')");
    }

    if (search) {
      where.push(
        '(LOWER(f.content) LIKE ? OR EXISTS (SELECT 1 FROM nostr_profiles p WHERE p.pubkey = f.pubkey AND (LOWER(COALESCE(p.name,\'\')) LIKE ? OR LOWER(COALESCE(p.display_name,\'\')) LIKE ? OR LOWER(COALESCE(p.nip05,\'\')) LIKE ?)))',
      );
      const like = `%${search.toLowerCase()}%`;
      bind.push(like, like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const orderSql =
      sort === 'tipped'
        ? 'ORDER BY f.tip_grains_total DESC, f.created_at DESC'
        : sort === 'discussed'
          ? 'ORDER BY f.reply_count DESC, f.reaction_count DESC, f.created_at DESC'
          : 'ORDER BY f.created_at DESC';

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM nostr_feed_items f ${whereSql}`)
      .get(...bind) as { c: number };

    const rows = this.db
      .prepare(
        `SELECT f.*, e.tags_json
         FROM nostr_feed_items f
         JOIN nostr_events e ON e.id = f.event_id
         ${whereSql}
         ${orderSql}
         LIMIT ? OFFSET ?`,
      )
      .all(...bind, limit, offset) as unknown as Array<FeedItemRow & { tags_json: string }>;

    const eventIds = rows.map((r) => r.event_id);
    const reactionsMap = this.getReactionsByTargetIds(eventIds, params.viewerPubkey);
    const tipsByTarget = this.getTipsByTargetIds(eventIds);

    // Hydrate tipDetail for kind:9322 cards + targetNoteSnippets
    const tipEventIds = rows.filter((r) => r.kind === SCRUPLE_TIP_KIND).map((r) => r.event_id);
    const tipDetailMap = new Map<string, NostrTipSummaryItemDTO>();
    const targetSnippetIds = new Set<string>();

    if (tipEventIds.length > 0) {
      const tipRows = this.db
        .prepare(
          `SELECT event_id, sender_pubkey, recipient_pubkey, created_at, verified_grains,
                  decoded_amount_grains, declared_amount_grains, fed_id, fed_url,
                  salt_verified, validation_status, message, target_event_id, target_kind
           FROM nostr_tips
           WHERE event_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(tipEventIds)) as unknown as TipSummaryRow[];

      for (const tr of tipRows) {
        const mapped = mapTipSummaryRow(tr);
        tipDetailMap.set(tr.event_id, mapped);
        if (tr.target_event_id) targetSnippetIds.add(tr.target_event_id);
      }
    }

    const snippetMap = new Map<
      string,
      { eventId: string; pubkey: string; kind: number; content: string; createdAt: number }
    >();
    if (targetSnippetIds.size > 0) {
      const evRows = this.db
        .prepare(
          `SELECT id, pubkey, kind, content, created_at
           FROM nostr_events
           WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify([...targetSnippetIds])) as Array<{
        id: string;
        pubkey: string;
        kind: number;
        content: string;
        created_at: number;
      }>;
      for (const er of evRows) {
        snippetMap.set(er.id, {
          eventId: er.id,
          pubkey: er.pubkey,
          kind: er.kind,
          content: er.content,
          createdAt: er.created_at,
        });
      }
    }

    const profileKeys = new Set<string>();
    const items: NostrFeedItemDTO[] = rows.map((r) => {
      profileKeys.add(r.pubkey);
      const reactions = reactionsMap.get(r.event_id) ?? [];
      for (const rx of reactions) {
        for (const pk of rx.pubkeys.slice(0, 5)) profileKeys.add(pk);
      }
      const recentTips = (tipsByTarget.get(r.event_id) ?? []).slice(0, 8);
      for (const tp of recentTips) {
        profileKeys.add(tp.senderPubkey);
        profileKeys.add(tp.recipientPubkey);
      }
      const tipDetail = tipDetailMap.get(r.event_id) ?? null;
      if (tipDetail) {
        profileKeys.add(tipDetail.senderPubkey);
        profileKeys.add(tipDetail.recipientPubkey);
      }
      const snippet = tipDetail?.targetEventId ? snippetMap.get(tipDetail.targetEventId) ?? null : null;
      if (snippet) profileKeys.add(snippet.pubkey);

      return {
        eventId: r.event_id,
        pubkey: r.pubkey,
        kind: r.kind,
        createdAt: r.created_at,
        content: r.content,
        rootId: r.root_id,
        parentId: r.parent_id,
        isReply: r.is_reply === 1,
        matchReason: r.match_reason,
        replyCount: r.reply_count,
        kind1ReplyCount: r.kind1_reply_count,
        kind1111ReplyCount: r.kind1111_reply_count,
        reactionCount: r.reaction_count,
        tipCount: r.tip_count,
        tipGrainsTotal: r.tip_grains_total,
        lastActivityAt: r.last_activity_at,
        tags: safeParseJson<string[][]>(r.tags_json, []),
        relayHint: r.relay_hint,
        reactions,
        recentTips,
        tipDetail,
        targetNoteSnippet: snippet,
      };
    });

    return {
      items,
      profiles: this.getProfilesMap(profileKeys),
      total: countRow.c,
      hasMore: offset + items.length < countRow.c,
      offset,
      limit,
    };
  }

  /**
   * Fetch a full thread rooted at `eventId` (or resolving up to its root if `eventId` is a reply),
   * returning BOTH `kind:1` (NIP-10) AND `kind:1111` (NIP-22) replies, reactions, and tips.
   */
  getThread(
    focusEventIdInput: string,
    viewerPubkey?: string | null,
  ): {
    root: NostrFeedItemDTO | null;
    focusEventId: string;
    replies: NostrReplyNodeDTO[];
    profiles: Record<string, NostrPublicProfileDTO>;
    targetRelays: string[];
  } {
    const focusId = focusEventIdInput.trim().toLowerCase();

    // Check if focusId is itself a reply; if so, resolve rootEventId if we have that root stored
    let rootId = focusId;
    const replyLookup = this.db
      .prepare('SELECT root_event_id FROM nostr_replies WHERE event_id = ?')
      .get(focusId) as { root_event_id: string } | undefined;
    if (replyLookup) {
      const hasRoot = this.db
        .prepare('SELECT id FROM nostr_events WHERE id = ?')
        .get(replyLookup.root_event_id);
      if (hasRoot) {
        rootId = replyLookup.root_event_id;
      }
    }

    const rootEvRow = this.db
      .prepare('SELECT * FROM nostr_events WHERE id = ?')
      .get(rootId) as RawEventRow | undefined;

    // Fetch all replies (BOTH kind:1 and kind:1111) belonging to this thread
    const replyRows = this.db
      .prepare(
        `SELECT r.*, e.tags_json
         FROM nostr_replies r
         JOIN nostr_events e ON e.id = r.event_id
         WHERE r.root_event_id = ? OR r.parent_event_id = ?
         ORDER BY r.created_at ASC`,
      )
      .all(rootId, rootId) as unknown as Array<ReplyTableRow & { tags_json: string }>;

    const allEventIds = new Set<string>();
    if (rootEvRow) allEventIds.add(rootEvRow.id);
    for (const r of replyRows) allEventIds.add(r.event_id);

    const idList = [...allEventIds];
    const reactionsMap = this.getReactionsByTargetIds(idList, viewerPubkey);
    const tipsMap = this.getTipsByTargetIds(idList);

    const profileKeys = new Set<string>();
    let root: NostrFeedItemDTO | null = null;
    if (rootEvRow) {
      profileKeys.add(rootEvRow.pubkey);
      const reactions = reactionsMap.get(rootEvRow.id) ?? [];
      for (const rx of reactions) for (const pk of rx.pubkeys.slice(0, 5)) profileKeys.add(pk);
      const rootTips = tipsMap.get(rootEvRow.id) ?? [];
      for (const tp of rootTips) {
        profileKeys.add(tp.senderPubkey);
        profileKeys.add(tp.recipientPubkey);
      }
      const verifiedRootTips = rootTips.filter((t) => t.status === 'verified' && t.verifiedGrains > 0);
      const k1Count = replyRows.filter((r) => r.kind === 1).length;
      const k1111Count = replyRows.filter((r) => r.kind === 1111).length;

      let tipDetail: NostrTipSummaryItemDTO | null = null;
      if (rootEvRow.kind === SCRUPLE_TIP_KIND) {
        const tr = this.db
          .prepare(
            `SELECT event_id, sender_pubkey, recipient_pubkey, created_at, verified_grains,
                    decoded_amount_grains, declared_amount_grains, fed_id, fed_url,
                    salt_verified, validation_status, message, target_event_id, target_kind
             FROM nostr_tips WHERE event_id = ?`,
          )
          .get(rootEvRow.id) as TipSummaryRow | undefined;
        if (tr) {
          tipDetail = mapTipSummaryRow(tr);
          profileKeys.add(tipDetail.senderPubkey);
          profileKeys.add(tipDetail.recipientPubkey);
        }
      }

      root = {
        eventId: rootEvRow.id,
        pubkey: rootEvRow.pubkey,
        kind: rootEvRow.kind,
        createdAt: rootEvRow.created_at,
        content: rootEvRow.content,
        rootId: null,
        parentId: null,
        isReply: false,
        matchReason: 'thread',
        replyCount: replyRows.length,
        kind1ReplyCount: k1Count,
        kind1111ReplyCount: k1111Count,
        reactionCount: reactions.reduce((sum, rx) => sum + rx.count, 0),
        tipCount: verifiedRootTips.length,
        tipGrainsTotal: verifiedRootTips.reduce((sum, t) => sum + t.verifiedGrains, 0),
        lastActivityAt: Math.max(
          rootEvRow.created_at,
          ...replyRows.map((r) => r.created_at),
          ...rootTips.map((t) => t.createdAt),
        ),
        tags: safeParseJson<string[][]>(rootEvRow.tags_json, []),
        relayHint: rootEvRow.first_seen_relay,
        reactions,
        recentTips: rootTips,
        tipDetail,
      };
    }

    const replies: NostrReplyNodeDTO[] = replyRows.map((r) => {
      profileKeys.add(r.pubkey);
      if (r.parent_pubkey) profileKeys.add(r.parent_pubkey);
      const reactions = reactionsMap.get(r.event_id) ?? [];
      for (const rx of reactions) for (const pk of rx.pubkeys.slice(0, 5)) profileKeys.add(pk);
      const nodeTips = tipsMap.get(r.event_id) ?? [];
      for (const tp of nodeTips) {
        profileKeys.add(tp.senderPubkey);
        profileKeys.add(tp.recipientPubkey);
      }
      const verifiedNodeTips = nodeTips.filter((t) => t.status === 'verified' && t.verifiedGrains > 0);
      return {
        eventId: r.event_id,
        kind: r.kind === 1111 ? 1111 : 1,
        pubkey: r.pubkey,
        createdAt: r.created_at,
        rootEventId: r.root_event_id,
        rootKind: r.root_kind,
        rootPubkey: r.root_pubkey,
        parentEventId: r.parent_event_id,
        parentKind: r.parent_kind,
        parentPubkey: r.parent_pubkey,
        content: r.content,
        relayHint: r.relay_hint,
        tags: safeParseJson<string[][]>(r.tags_json, []),
        reactions,
        tipCount: verifiedNodeTips.length,
        tipGrainsTotal: verifiedNodeTips.reduce((sum, t) => sum + t.verifiedGrains, 0),
        tips: nodeTips,
      };
    });

    // Collect recommended publish relays (root author's inbox + hint + seeds) for the mini-client!
    const targetRelays = this.getRecommendedRelaysForPubkeys(
      root ? [root.pubkey] : [],
      root?.relayHint ?? null,
    );

    return {
      root,
      focusEventId: focusId,
      replies,
      profiles: this.getProfilesMap(profileKeys),
      targetRelays,
    };
  }

  /** Collect recommended inbox/hint/seed relays for publishing a reply/reaction to given pubkeys. */
  getRecommendedRelaysForPubkeys(pubkeys: readonly string[], relayHint?: string | null): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (u?: string | null) => {
      if (!u) return;
      const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        out.push(safe);
      }
    };

    push(relayHint);
    for (const pk of pubkeys) {
      const rl = this.db
        .prepare('SELECT read_relays_json FROM nostr_relay_lists WHERE pubkey = ?')
        .get(pk.toLowerCase()) as { read_relays_json: string } | undefined;
      for (const r of safeParseJson<string[]>(rl?.read_relays_json, []).slice(0, 4)) {
        push(r);
      }
      const tc = this.db
        .prepare('SELECT relays_json FROM nostr_tip_configs WHERE pubkey = ?')
        .get(pk.toLowerCase()) as { relays_json: string } | undefined;
      for (const r of safeParseJson<string[]>(tc?.relays_json, []).slice(0, 3)) {
        push(r);
      }
    }
    for (const seed of DEFAULT_PUBLIC_SEED_RELAYS.slice(0, 5)) {
      push(seed);
    }
    return out.slice(0, 10);
  }

  getDirectory(params: {
    search?: string;
    source?: string;
    fedId?: string;
    sort?: string;
    limit?: number;
    offset?: number;
  }): NostrDirectoryResponseDTO {
    const search = (params.search ?? '').trim().toLowerCase();
    const sourceFilter = (params.source ?? 'all').toLowerCase();
    const fedFilter = (params.fedId ?? '').trim().toLowerCase();
    const sort = (params.sort ?? 'received').toLowerCase();
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);

    const rows = this.db
      .prepare(
        `WITH enabled AS (
           SELECT
             tc.pubkey,
             'kind10022' AS source,
             tc.active_sqisign_pk,
             tc.prev_sqisign_pks_json,
             tc.mints_json,
             tc.relays_json AS tip_relays_json,
             tc.created_at AS config_updated_at
           FROM nostr_tip_configs tc
           UNION ALL
           SELECT
             p.pubkey,
             'kind0' AS source,
             p.legacy_scruple_pk AS active_sqisign_pk,
             '[]' AS prev_sqisign_pks_json,
             p.legacy_scruple_mints_json AS mints_json,
             '[]' AS tip_relays_json,
             p.created_at AS config_updated_at
           FROM nostr_profiles p
           WHERE p.legacy_scruple_pk IS NOT NULL
             AND p.legacy_scruple_mints_json != '[]'
             AND NOT EXISTS (SELECT 1 FROM nostr_tip_configs tc2 WHERE tc2.pubkey = p.pubkey)
         )
         SELECT
           e.*,
           p.name, p.display_name, p.about, p.picture, p.banner, p.nip05, p.lud16, p.created_at AS profile_updated_at,
           rl.read_relays_json, rl.write_relays_json,
           COALESCE(recv.grains, 0) AS received_grains,
           COALESCE(recv.tip_count, 0) AS received_tip_count,
           recv.last_at AS last_recv_at,
           COALESCE(sent.grains, 0) AS sent_grains,
           COALESCE(sent.tip_count, 0) AS sent_tip_count,
           sent.last_at AS last_sent_at
         FROM enabled e
         LEFT JOIN nostr_profiles p ON p.pubkey = e.pubkey
         LEFT JOIN nostr_relay_lists rl ON rl.pubkey = e.pubkey
         LEFT JOIN (
           SELECT recipient_pubkey, SUM(amount_grains) AS grains, COUNT(DISTINCT attributed_event_id) AS tip_count, MAX(created_at) AS last_at
           FROM nostr_tip_notes WHERE counted_in_stats = 1 GROUP BY recipient_pubkey
         ) recv ON recv.recipient_pubkey = e.pubkey
         LEFT JOIN (
           SELECT sender_pubkey, SUM(amount_grains) AS grains, COUNT(DISTINCT attributed_event_id) AS tip_count, MAX(created_at) AS last_at
           FROM nostr_tip_notes WHERE counted_in_stats = 1 GROUP BY sender_pubkey
         ) sent ON sent.sender_pubkey = e.pubkey`,
      )
      .all() as Array<{
      pubkey: string;
      source: 'kind10022' | 'kind0';
      active_sqisign_pk: string;
      prev_sqisign_pks_json: string;
      mints_json: string;
      tip_relays_json: string;
      config_updated_at: number;
      name: string | null;
      display_name: string | null;
      about: string | null;
      picture: string | null;
      banner: string | null;
      nip05: string | null;
      lud16: string | null;
      profile_updated_at: number | null;
      read_relays_json: string | null;
      write_relays_json: string | null;
      received_grains: number;
      received_tip_count: number;
      last_recv_at: number | null;
      sent_grains: number;
      sent_tip_count: number;
      last_sent_at: number | null;
    }>;

    let kind10022Count = 0;
    let legacyKind0Count = 0;
    const allEntries: NostrDirectoryEntryDTO[] = [];

    for (const r of rows) {
      if (r.source === 'kind10022') kind10022Count += 1;
      else legacyKind0Count += 1;

      const mints = safeParseJson<ScrupleMintEntry[]>(r.mints_json, []);
      const tipRelays = safeParseJson<string[]>(r.tip_relays_json, []);
      const nip65ReadRelays = safeParseJson<string[]>(r.read_relays_json, []);
      const nip65WriteRelays = safeParseJson<string[]>(r.write_relays_json, []);
      const npub = pubkeyToNpub(r.pubkey);

      const monitoredInboxSet = new Set<string>();
      for (const u of [...tipRelays, ...nip65ReadRelays]) {
        const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
        if (safe) monitoredInboxSet.add(safe);
      }

      if (sourceFilter === '10022' && r.source !== 'kind10022') continue;
      if (sourceFilter === '0' && r.source !== 'kind0') continue;
      if (fedFilter && !mints.some((m) => m.fedId.toLowerCase() === fedFilter)) continue;

      if (search) {
        const hay = [
          r.name ?? '',
          r.display_name ?? '',
          r.nip05 ?? '',
          r.about ?? '',
          r.pubkey,
          npub,
          r.active_sqisign_pk,
          ...mints.map((m) => `${m.fedId} ${m.url}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }

      const lastTipAt =
        r.last_recv_at || r.last_sent_at
          ? Math.max(r.last_recv_at ?? 0, r.last_sent_at ?? 0)
          : null;

      allEntries.push({
        pubkey: r.pubkey,
        npub,
        profile: {
          pubkey: r.pubkey,
          npub,
          name: r.name,
          displayName: r.display_name,
          about: r.about,
          picture: r.picture,
          banner: r.banner,
          nip05: r.nip05,
          lud16: r.lud16,
          tipsEnabled: true,
          tipConfigSource: r.source,
          sqisignPk: r.active_sqisign_pk,
          mints,
          updatedAt: Math.max(r.profile_updated_at ?? 0, r.config_updated_at),
        },
        source: r.source,
        activeSqisignPk: r.active_sqisign_pk,
        prevSqisignPks: safeParseJson<string[]>(r.prev_sqisign_pks_json, []),
        mints,
        tipRelays,
        nip65ReadRelays,
        nip65WriteRelays,
        monitoredInboxCount: monitoredInboxSet.size,
        configUpdatedAt: r.config_updated_at,
        receivedGrains: r.received_grains,
        receivedTipCount: r.received_tip_count,
        sentGrains: r.sent_grains,
        sentTipCount: r.sent_tip_count,
        lastTipAt,
      });
    }

    allEntries.sort((a, b) => {
      if (sort === 'sent') {
        return b.sentGrains - a.sentGrains || b.configUpdatedAt - a.configUpdatedAt;
      }
      if (sort === 'recent') {
        return b.configUpdatedAt - a.configUpdatedAt;
      }
      if (sort === 'name') {
        const na = (a.profile.displayName || a.profile.name || a.npub).toLowerCase();
        const nb = (b.profile.displayName || b.profile.name || b.npub).toLowerCase();
        return na.localeCompare(nb);
      }
      // Default: received grains desc, then config updated desc
      return b.receivedGrains - a.receivedGrains || b.receivedTipCount - a.receivedTipCount || b.configUpdatedAt - a.configUpdatedAt;
    });

    const mints = this.getTipStats('all').mints;
    const paged = allEntries.slice(offset, offset + limit);

    return {
      entries: paged,
      total: allEntries.length,
      kind10022Count,
      legacyKind0Count,
      mints,
      hasMore: offset + paged.length < allEntries.length,
      offset,
      limit,
    };
  }

  getTipLedger(params: {
    period?: string;
    status?: string;
    fedId?: string;
    pubkey?: string;
    limit?: number;
    offset?: number;
  }): NostrTipLedgerResponseDTO {
    const period = normalizeTipPeriod(params.period ?? 'all');
    const windowSec = PERIOD_SECONDS[period];
    const startTs = windowSec === null ? 0 : nowSec() - windowSec;
    const status = (params.status ?? 'all').toLowerCase();
    const fedId = (params.fedId ?? '').trim().toLowerCase();
    const pubkey = normalizePubkey(params.pubkey ?? '');
    const limit = Math.min(Math.max(params.limit ?? 40, 1), 150);
    const offset = Math.max(params.offset ?? 0, 0);

    const where: string[] = ['t.created_at >= ?'];
    const bind: SQLInputValue[] = [startTs];

    if (status === 'verified' || status === 'pending_config' || status === 'mismatch' || status === 'refundable_only' || status === 'invalid_token') {
      where.push('t.validation_status = ?');
      bind.push(status);
    }
    if (fedId) {
      where.push('t.fed_id = ?');
      bind.push(fedId);
    }
    if (pubkey) {
      where.push('(t.sender_pubkey = ? OR t.recipient_pubkey = ?)');
      bind.push(pubkey, pubkey);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM nostr_tips t ${whereSql}`)
      .get(...bind) as { c: number };

    const rows = this.db
      .prepare(
        `SELECT t.*, te.content AS target_content
         FROM nostr_tips t
         LEFT JOIN nostr_events te ON te.id = t.target_event_id
         ${whereSql}
         ORDER BY t.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...bind, limit, offset) as unknown as Array<TipLedgerRow>;

    const eventIds = rows.map((r) => r.event_id);
    const notesByEvent = new Map<string, NostrTipLedgerNoteProofDTO[]>();
    if (eventIds.length > 0) {
      const noteRows = this.db
        .prepare(
          `SELECT cm, tree_id, leaf_index, amount_grains, receiver_pk, locktime,
                  first_event_id, attributed_event_id, counted_in_stats
           FROM nostr_tip_notes
           WHERE first_event_id IN (SELECT value FROM json_each(?))
              OR attributed_event_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(eventIds), JSON.stringify(eventIds)) as Array<{
        cm: string;
        tree_id: number;
        leaf_index: number;
        amount_grains: number;
        receiver_pk: string;
        locktime: number;
        first_event_id: string;
        attributed_event_id: string;
        counted_in_stats: number;
      }>;

      for (const nr of noteRows) {
        const proof: NostrTipLedgerNoteProofDTO = {
          cm: nr.cm,
          treeId: nr.tree_id,
          leafIndex: nr.leaf_index,
          amountGrains: nr.amount_grains,
          receiverPk: nr.receiver_pk,
          locktime: nr.locktime,
          countedInStats: nr.counted_in_stats === 1,
        };
        const keys = new Set([nr.first_event_id, nr.attributed_event_id]);
        for (const eid of keys) {
          let list = notesByEvent.get(eid);
          if (!list) {
            list = [];
            notesByEvent.set(eid, list);
          }
          if (!list.some((x) => x.cm === proof.cm)) {
            list.push(proof);
          }
        }
      }
    }

    const profileKeys = new Set<string>();
    const items: NostrTipLedgerItemDTO[] = rows.map((r) => {
      profileKeys.add(r.sender_pubkey);
      profileKeys.add(r.recipient_pubkey);
      return {
        eventId: r.event_id,
        senderPubkey: r.sender_pubkey,
        recipientPubkey: r.recipient_pubkey,
        createdAt: r.created_at,
        verifiedGrains: r.verified_grains,
        decodedAmountGrains: r.decoded_amount_grains,
        declaredAmountGrains: r.declared_amount_grains,
        claimableGrains: r.claimable_grains,
        noteCount: r.note_count,
        fedId: r.fed_id,
        fedUrl: r.fed_url,
        saltVerified: r.salt_verified === null ? null : r.salt_verified === 1,
        recipientPkMatch: r.recipient_pk_match === null ? null : r.recipient_pk_match === 1,
        mintAccepted: r.mint_accepted === null ? null : r.mint_accepted === 1,
        status: r.validation_status as TipValidationStatus,
        message: r.message,
        targetEventId: r.target_event_id,
        targetKind: r.target_kind,
        relaySeen: r.relay_seen,
        notes: notesByEvent.get(r.event_id) ?? [],
        targetExcerpt: r.target_content ? safeExcerpt(r.target_content, 180) : null,
      };
    });

    return {
      items,
      profiles: this.getProfilesMap(profileKeys),
      total: countRow.c,
      hasMore: offset + items.length < countRow.c,
      offset,
      limit,
    };
  }

  getProfileDetail(pubkeyInput: string, viewerPubkey?: string | null): NostrProfileDetailDTO | null {
    const pubkey = normalizePubkey(pubkeyInput);
    if (!pubkey) return null;

    const profiles = this.getProfilesMap([pubkey]);
    const profile = profiles[pubkey];

    const tcRow = this.db
      .prepare('SELECT * FROM nostr_tip_configs WHERE pubkey = ?')
      .get(pubkey) as
      | {
          active_sqisign_pk: string;
          prev_sqisign_pks_json: string;
          mints_json: string;
          relays_json: string;
          created_at: number;
        }
      | undefined;

    const profRow = this.db
      .prepare('SELECT legacy_scruple_pk, legacy_scruple_mints_json, created_at FROM nostr_profiles WHERE pubkey = ?')
      .get(pubkey) as
      | { legacy_scruple_pk: string | null; legacy_scruple_mints_json: string; created_at: number }
      | undefined;

    let tipConfig: NostrProfileDetailDTO['tipConfig'] = null;
    if (tcRow) {
      tipConfig = {
        source: 'kind10022',
        activeSqisignPk: tcRow.active_sqisign_pk,
        prevSqisignPks: safeParseJson<string[]>(tcRow.prev_sqisign_pks_json, []),
        mints: safeParseJson<ScrupleMintEntry[]>(tcRow.mints_json, []),
        tipRelays: safeParseJson<string[]>(tcRow.relays_json, []),
        updatedAt: tcRow.created_at,
      };
    } else if (profRow?.legacy_scruple_pk) {
      const legacyMints = safeParseJson<ScrupleMintEntry[]>(profRow.legacy_scruple_mints_json, []);
      if (legacyMints.length > 0) {
        tipConfig = {
          source: 'kind0',
          activeSqisignPk: profRow.legacy_scruple_pk,
          prevSqisignPks: [],
          mints: legacyMints,
          tipRelays: [],
          updatedAt: profRow.created_at,
        };
      }
    }

    const rlRow = this.db
      .prepare('SELECT read_relays_json, write_relays_json, created_at FROM nostr_relay_lists WHERE pubkey = ?')
      .get(pubkey) as
      | { read_relays_json: string; write_relays_json: string; created_at: number }
      | undefined;

    const recvAgg = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_grains), 0) AS grains, COUNT(DISTINCT attributed_event_id) AS cnt
         FROM nostr_tip_notes WHERE recipient_pubkey = ? AND counted_in_stats = 1`,
      )
      .get(pubkey) as { grains: number; cnt: number };

    const sentAgg = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_grains), 0) AS grains, COUNT(DISTINCT attributed_event_id) AS cnt
         FROM nostr_tip_notes WHERE sender_pubkey = ? AND counted_in_stats = 1`,
      )
      .get(pubkey) as { grains: number; cnt: number };

    const noteCountRow = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM nostr_feed_items WHERE pubkey = ? AND kind IN (1, 1111) AND match_reason IN ('hashtag', 'content', 'client')",
      )
      .get(pubkey) as { c: number };

    const recentReceived = (
      this.db
        .prepare(
          `SELECT event_id, sender_pubkey, recipient_pubkey, created_at, verified_grains,
                  decoded_amount_grains, declared_amount_grains, fed_id, fed_url,
                  salt_verified, validation_status, message, target_event_id, target_kind
           FROM nostr_tips WHERE recipient_pubkey = ? AND token_valid = 1
           ORDER BY created_at DESC LIMIT 10`,
        )
        .all(pubkey) as unknown as TipSummaryRow[]
    ).map(mapTipSummaryRow);

    const recentSent = (
      this.db
        .prepare(
          `SELECT event_id, sender_pubkey, recipient_pubkey, created_at, verified_grains,
                  decoded_amount_grains, declared_amount_grains, fed_id, fed_url,
                  salt_verified, validation_status, message, target_event_id, target_kind
           FROM nostr_tips WHERE sender_pubkey = ? AND token_valid = 1
           ORDER BY created_at DESC LIMIT 10`,
        )
        .all(pubkey) as unknown as TipSummaryRow[]
    ).map(mapTipSummaryRow);

    const noteRows = this.db
      .prepare(
        `SELECT f.*, e.tags_json
         FROM nostr_feed_items f
         JOIN nostr_events e ON e.id = f.event_id
         WHERE f.pubkey = ? AND f.kind IN (1, 1111) AND f.match_reason IN ('hashtag', 'content', 'client')
         ORDER BY f.created_at DESC
         LIMIT 10`,
      )
      .all(pubkey) as unknown as Array<FeedItemRow & { tags_json: string }>;

    const noteIds = noteRows.map((r) => r.event_id);
    const reactionsMap = this.getReactionsByTargetIds(noteIds, viewerPubkey);
    const tipsMap = this.getTipsByTargetIds(noteIds);

    const extraPks = new Set<string>([pubkey]);
    for (const t of [...recentReceived, ...recentSent]) {
      extraPks.add(t.senderPubkey);
      extraPks.add(t.recipientPubkey);
    }

    const recentNotes: NostrFeedItemDTO[] = noteRows.map((r) => ({
      eventId: r.event_id,
      pubkey: r.pubkey,
      kind: r.kind,
      createdAt: r.created_at,
      content: r.content,
      rootId: r.root_id,
      parentId: r.parent_id,
      isReply: r.is_reply === 1,
      matchReason: r.match_reason,
      replyCount: r.reply_count,
      kind1ReplyCount: r.kind1_reply_count,
      kind1111ReplyCount: r.kind1111_reply_count,
      reactionCount: r.reaction_count,
      tipCount: r.tip_count,
      tipGrainsTotal: r.tip_grains_total,
      lastActivityAt: r.last_activity_at,
      tags: safeParseJson<string[][]>(r.tags_json, []),
      relayHint: r.relay_hint,
      reactions: reactionsMap.get(r.event_id) ?? [],
      recentTips: (tipsMap.get(r.event_id) ?? []).slice(0, 5),
    }));

    return {
      pubkey,
      npub: pubkeyToNpub(pubkey),
      profile,
      tipConfig,
      nip65: rlRow
        ? {
            readRelays: safeParseJson<string[]>(rlRow.read_relays_json, []),
            writeRelays: safeParseJson<string[]>(rlRow.write_relays_json, []),
            updatedAt: rlRow.created_at,
          }
        : null,
      stats: {
        receivedGrains: recvAgg.grains,
        receivedTipCount: recvAgg.cnt,
        sentGrains: sentAgg.grains,
        sentTipCount: sentAgg.cnt,
        scrupleNoteCount: noteCountRow.c,
      },
      recentReceivedTips: recentReceived,
      recentSentTips: recentSent,
      recentNotes,
      profiles: this.getProfilesMap(extraPks),
    };
  }

  getRelaysList(liveUrls: ReadonlySet<string>): NostrRelayInfoDTO[] {
    const relayRows = this.db
      .prepare(
        `SELECT * FROM nostr_relays
         ORDER BY
           CASE WHEN status = 'connected' THEN 0 ELSE 1 END,
           inbox_user_count DESC,
           events_received DESC,
           url ASC`,
      )
      .all() as Array<{
      url: string;
      roles_json: string;
      inbox_user_count: number;
      outbox_user_count: number;
      status: string;
      last_connected_at: number | null;
      last_sync_at: number | null;
      last_error: string | null;
      fail_count: number;
      cooldown_until: number | null;
      events_received: number;
      avg_latency_ms: number | null;
      supports_nip50: number;
    }>;

    const cursorRows = this.db
      .prepare('SELECT * FROM nostr_relay_cursors')
      .all() as Array<{
      relay_url: string;
      stream_key: string;
      newest_event_at: number;
      oldest_event_at: number;
      backfill_complete: number;
      last_synced_at: number;
    }>;

    const cursorsByRelay = new Map<string, NostrRelayCursorDTO[]>();
    for (const c of cursorRows) {
      let list = cursorsByRelay.get(c.relay_url);
      if (!list) {
        list = [];
        cursorsByRelay.set(c.relay_url, list);
      }
      list.push({
        streamKey: c.stream_key,
        newestEventAt: c.newest_event_at,
        oldestEventAt: c.oldest_event_at,
        backfillComplete: c.backfill_complete === 1,
        lastSyncedAt: c.last_synced_at,
      });
    }

    return relayRows.map((r) => ({
      url: r.url,
      roles: safeParseJson<string[]>(r.roles_json, []),
      inboxUserCount: r.inbox_user_count,
      outboxUserCount: r.outbox_user_count,
      status: liveUrls.has(r.url) ? 'connected' : r.status,
      isLiveConnected: liveUrls.has(r.url),
      lastConnectedAt: r.last_connected_at,
      lastSyncAt: r.last_sync_at,
      lastError: r.last_error,
      failCount: r.fail_count,
      cooldownUntil: r.cooldown_until,
      eventsReceived: r.events_received,
      avgLatencyMs: r.avg_latency_ms !== null ? Math.round(r.avg_latency_ms) : null,
      supportsNip50: r.supports_nip50 === 1,
      cursors: cursorsByRelay.get(r.url) ?? [],
    }));
  }

  getCountsSummary(): {
    totalEvents: number;
    totalFeedNotes: number;
    tipEnabledCount: number;
    monitoredRelayCount: number;
    inboxRelayCount: number;
  } {
    const ev = this.db.prepare('SELECT COUNT(*) AS c FROM nostr_events').get() as { c: number };
    const feed = this.db
      .prepare("SELECT COUNT(*) AS c FROM nostr_feed_items WHERE kind IN (1, 1111) AND match_reason IN ('hashtag', 'content', 'client')")
      .get() as { c: number };
    const enabled = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM (
           SELECT pubkey FROM nostr_tip_configs
           UNION
           SELECT pubkey FROM nostr_profiles
           WHERE legacy_scruple_pk IS NOT NULL AND legacy_scruple_mints_json != '[]'
         )`,
      )
      .get() as { c: number };
    const relays = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN inbox_user_count > 0 THEN 1 ELSE 0 END) AS inbox_cnt
         FROM nostr_relays`,
      )
      .get() as { total: number; inbox_cnt: number | null };

    return {
      totalEvents: ev.c,
      totalFeedNotes: feed.c,
      tipEnabledCount: enabled.c,
      monitoredRelayCount: relays.total,
      inboxRelayCount: relays.inbox_cnt ?? 0,
    };
  }
}

interface TipSummaryRow {
  event_id: string;
  sender_pubkey: string;
  recipient_pubkey: string;
  created_at: number;
  verified_grains: number;
  decoded_amount_grains: number;
  declared_amount_grains: number | null;
  fed_id: string;
  fed_url: string | null;
  salt_verified: number | null;
  validation_status: string;
  message: string;
  target_event_id: string | null;
  target_kind: number | null;
  target_content?: string | null;
}

interface TipLedgerRow extends TipSummaryRow {
  claimable_grains: number;
  note_count: number;
  recipient_pk_match: number | null;
  mint_accepted: number | null;
  relay_seen: string | null;
  target_content: string | null;
}

interface FeedItemRow {
  event_id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  root_id: string | null;
  parent_id: string | null;
  is_reply: number;
  match_reason: string;
  content: string;
  relay_hint: string | null;
  reply_count: number;
  kind1_reply_count: number;
  kind1111_reply_count: number;
  reaction_count: number;
  tip_count: number;
  tip_grains_total: number;
  last_activity_at: number;
}

interface RawEventRow {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags_json: string;
  content: string;
  sig: string;
  first_seen_relay: string | null;
}

interface ReplyTableRow {
  event_id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  root_event_id: string;
  root_kind: number | null;
  root_pubkey: string | null;
  parent_event_id: string;
  parent_kind: number | null;
  parent_pubkey: string | null;
  content: string;
  relay_hint: string | null;
}

function mapTipSummaryRow(r: TipSummaryRow): NostrTipSummaryItemDTO {
  return {
    eventId: r.event_id,
    senderPubkey: r.sender_pubkey,
    recipientPubkey: r.recipient_pubkey,
    createdAt: r.created_at,
    verifiedGrains: r.verified_grains,
    decodedAmountGrains: r.decoded_amount_grains,
    declaredAmountGrains: r.declared_amount_grains,
    fedId: r.fed_id,
    fedUrl: r.fed_url,
    saltVerified: r.salt_verified === null ? null : r.salt_verified === 1,
    status: r.validation_status as TipValidationStatus,
    message: r.message,
    targetEventId: r.target_event_id,
    targetKind: r.target_kind,
    targetExcerpt: r.target_content ? safeExcerpt(r.target_content, 180) : null,
  };
}
