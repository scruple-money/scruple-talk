import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  normalizePubkey,
  type WhitelistEntry,
  type WhitelistGrantReason,
  type WhitelistStore,
} from '@scruple-talk/shared';

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;

function toLowerHexPubkey(input: string): string | null {
  if (LOWER_HEX_64_RE.test(input)) {
    return input;
  }
  return normalizePubkey(input);
}

interface WhitelistRow {
  pubkey: string;
  granted_at: number;
  grant_reason: WhitelistGrantReason;
  invoice_id: string | null;
  paid_grains: number;
  txid: string | null;
}

export interface AddWhitelistOptions {
  grantReason?: WhitelistGrantReason;
  invoiceId?: string | null;
  paidGrains?: number;
  txid?: string | null;
  grantedAt?: number;
}

/**
 * Live SQLite-backed whitelist store reading directly from the shared `whitelist`
 * table (`node:sqlite` `DatabaseSync`). Because every lookup executes an indexed
 * primary-key query directly against SQLite (WAL mode), newly whitelisted pubkeys
 * gain immediate read/write access on existing or new WebSocket connections with
 * zero restarts or stale cache invalidation.
 */
export class SQLiteWhitelistStore implements WhitelistStore {
  private readonly db: DatabaseSync;
  private readonly stmtExists: StatementSync;
  private readonly stmtGet: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtDelete: StatementSync;
  private readonly stmtCount: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.stmtExists = db.prepare('SELECT 1 AS found FROM whitelist WHERE pubkey = ? LIMIT 1');
    this.stmtGet = db.prepare(
      'SELECT pubkey, granted_at, grant_reason, invoice_id, paid_grains, txid FROM whitelist WHERE pubkey = ? LIMIT 1',
    );
    this.stmtInsert = db.prepare(
      `INSERT OR IGNORE INTO whitelist (pubkey, granted_at, grant_reason, invoice_id, paid_grains, txid)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtDelete = db.prepare('DELETE FROM whitelist WHERE pubkey = ?');
    this.stmtCount = db.prepare('SELECT COUNT(*) AS cnt FROM whitelist');
  }

  isWhitelisted(pubkey: string): boolean {
    const hex = toLowerHexPubkey(pubkey);
    if (!hex) return false;
    const row = this.stmtExists.get(hex);
    return row !== undefined;
  }

  hasAnyWhitelisted(pubkeys: Iterable<string>): boolean {
    for (const pk of pubkeys) {
      if (this.isWhitelisted(pk)) {
        return true;
      }
    }
    return false;
  }

  getWhitelistEntry(pubkey: string): WhitelistEntry | null {
    const hex = toLowerHexPubkey(pubkey);
    if (!hex) return null;
    const row = this.stmtGet.get(hex) as WhitelistRow | undefined;
    if (!row) return null;
    return {
      pubkey: row.pubkey,
      grantedAt: Number(row.granted_at),
      grantReason: row.grant_reason,
      invoiceId: row.invoice_id,
      paidGrains: Number(row.paid_grains),
      txid: row.txid,
    };
  }

  addPubkey(pubkey: string, options: AddWhitelistOptions = {}): boolean {
    const hex = toLowerHexPubkey(pubkey);
    if (!hex) return false;
    const grantedAt = options.grantedAt ?? Math.floor(Date.now() / 1000);
    const grantReason = options.grantReason ?? 'admin';
    const invoiceId = options.invoiceId ?? null;
    const paidGrains = options.paidGrains ?? 0;
    const txid = options.txid ?? null;
    const res = this.stmtInsert.run(hex, grantedAt, grantReason, invoiceId, paidGrains, txid);
    return Number(res.changes) > 0;
  }

  removePubkey(pubkey: string): boolean {
    const hex = toLowerHexPubkey(pubkey);
    if (!hex) return false;
    const res = this.stmtDelete.run(hex);
    return Number(res.changes) > 0;
  }

  seedPubkeys(pubkeys: string[]): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of pubkeys) {
        const hex = toLowerHexPubkey(raw);
        if (!hex) continue;
        this.stmtInsert.run(hex, now, 'seed', null, 0, null);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  count(): number {
    const row = this.stmtCount.get() as { cnt: number } | undefined;
    return row ? Number(row.cnt) : 0;
  }
}
