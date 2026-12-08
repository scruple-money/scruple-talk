import {
  normalizePubkey,
  type AllocatedDepositAddress,
  type InvoiceStatus,
  type ScrupleNetwork,
  type WhitelistEntry,
  type WhitelistGrantReason,
  type WhitelistStore,
} from '@scruple-talk/shared';
import type { DatabaseSync } from '@scruple-talk/shared/db';

export interface InvoiceRecord {
  id: string;
  pubkey: string;
  depositAddress: string;
  legacyAddress: string;
  addrHash: string;
  network: ScrupleNetwork;
  requiredGrains: number;
  receivedGrains: number;
  confirmedGrains: number;
  confirmations: number;
  doubleSpendDetected: boolean;
  status: InvoiceStatus;
  txid: string | null;
  backendMeta: string | null;
  createdAt: number;
  updatedAt: number;
  paidAt: number | null;
  confirmedAt: number | null;
}

export interface CreateInvoiceInput {
  id: string;
  pubkey: string;
  address: AllocatedDepositAddress;
  requiredGrains: number;
  backendMeta?: string | null;
  nowSec?: number;
}

export interface UpdateInvoiceProgressInput {
  invoiceId: string;
  receivedGrains: number;
  confirmedGrains: number;
  confirmations: number;
  doubleSpendDetected: boolean;
  txid: string | null;
  nowSec?: number;
}

export interface MarkInvoicePaidInput {
  invoiceId: string;
  status: 'mempool' | 'confirmed';
  receivedGrains: number;
  confirmedGrains: number;
  confirmations: number;
  doubleSpendDetected: boolean;
  txid: string | null;
  nowSec?: number;
}

export interface MarkInvoicePaidResult {
  invoice: InvoiceRecord;
  whitelistEntry: WhitelistEntry;
  newlyWhitelisted: boolean;
}

export interface PoolStats {
  total: number;
  available: number;
  claimed: number;
}

interface InvoiceRow {
  id: string;
  pubkey: string;
  deposit_address: string;
  legacy_address: string;
  addr_hash: string;
  network: string;
  required_grains: number;
  received_grains: number;
  confirmed_grains: number;
  confirmations: number;
  double_spend_detected: number;
  status: string;
  txid: string | null;
  backend_meta: string | null;
  created_at: number;
  updated_at: number;
  paid_at: number | null;
  confirmed_at: number | null;
}

interface WhitelistRow {
  pubkey: string;
  granted_at: number;
  grant_reason: string;
  invoice_id: string | null;
  paid_grains: number;
  txid: string | null;
}

interface PoolRow {
  addr_hash: string;
  bech32m_address: string;
  legacy_address: string;
  network: string;
  claimed_by_pubkey: string | null;
  claimed_at: number | null;
}

function nowUnixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function mapInvoiceRow(row: InvoiceRow): InvoiceRecord {
  return {
    id: row.id,
    pubkey: row.pubkey,
    depositAddress: row.deposit_address,
    legacyAddress: row.legacy_address,
    addrHash: row.addr_hash,
    network: row.network as ScrupleNetwork,
    requiredGrains: Number(row.required_grains),
    receivedGrains: Number(row.received_grains),
    confirmedGrains: Number(row.confirmed_grains),
    confirmations: Number(row.confirmations),
    doubleSpendDetected: Number(row.double_spend_detected) !== 0,
    status: row.status as InvoiceStatus,
    txid: row.txid ?? null,
    backendMeta: row.backend_meta ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    paidAt: row.paid_at === null || row.paid_at === undefined ? null : Number(row.paid_at),
    confirmedAt:
      row.confirmed_at === null || row.confirmed_at === undefined ? null : Number(row.confirmed_at),
  };
}

function mapWhitelistRow(row: WhitelistRow): WhitelistEntry {
  return {
    pubkey: row.pubkey,
    grantedAt: Number(row.granted_at),
    grantReason: row.grant_reason as WhitelistGrantReason,
    invoiceId: row.invoice_id ?? null,
    paidGrains: Number(row.paid_grains),
    txid: row.txid ?? null,
  };
}

function mapPoolRow(row: PoolRow): AllocatedDepositAddress {
  const addrVersion: 1 | 2 = row.legacy_address.toLowerCase().startsWith('xsl2:') ? 2 : 1;
  return {
    address: row.bech32m_address,
    legacyAddress: row.legacy_address,
    addrHash: row.addr_hash,
    addrVersion,
    network: row.network as ScrupleNetwork,
  };
}

export class PaymentStore implements WhitelistStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Run a synchronous callback inside an atomic SQLite `BEGIN IMMEDIATE` transaction. */
  withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if transaction was already closed by SQLite
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Deposit Address Pool CRUD
  // ---------------------------------------------------------------------------

  importPoolAddresses(addresses: AllocatedDepositAddress[]): { inserted: number; skipped: number } {
    if (addresses.length === 0) {
      return { inserted: 0, skipped: 0 };
    }
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO deposit_address_pool (
        addr_hash,
        bech32m_address,
        legacy_address,
        network
      ) VALUES (?, ?, ?, ?)
    `);

    let inserted = 0;
    let skipped = 0;

    this.withTransaction(() => {
      for (const addr of addresses) {
        const res = stmt.run(
          addr.addrHash.toLowerCase(),
          addr.address.toLowerCase(),
          addr.legacyAddress.toLowerCase(),
          addr.network,
        );
        if (Number(res.changes) > 0) {
          inserted += 1;
        } else {
          skipped += 1;
        }
      }
    });

    return { inserted, skipped };
  }

  claimPoolAddress(
    pubkeyHex: string,
    network: ScrupleNetwork,
    nowSec = nowUnixSeconds(),
  ): AllocatedDepositAddress | null {
    const pubkey = pubkeyHex.toLowerCase();

    return this.withTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT addr_hash, bech32m_address, legacy_address, network, claimed_by_pubkey, claimed_at
           FROM deposit_address_pool
           WHERE claimed_by_pubkey = ? AND network = ?
           LIMIT 1`,
        )
        .get(pubkey, network) as PoolRow | undefined;

      if (existing) {
        return mapPoolRow(existing);
      }

      const next = this.db
        .prepare(
          `SELECT addr_hash, bech32m_address, legacy_address, network, claimed_by_pubkey, claimed_at
           FROM deposit_address_pool
           WHERE network = ? AND claimed_by_pubkey IS NULL
           ORDER BY rowid ASC
           LIMIT 1`,
        )
        .get(network) as PoolRow | undefined;

      if (!next) {
        return null;
      }

      const updated = this.db
        .prepare(
          `UPDATE deposit_address_pool
           SET claimed_by_pubkey = ?, claimed_at = ?
           WHERE addr_hash = ? AND claimed_by_pubkey IS NULL`,
        )
        .run(pubkey, nowSec, next.addr_hash);

      if (Number(updated.changes) === 0) {
        return null;
      }

      return mapPoolRow(next);
    });
  }

  getPoolStats(network?: ScrupleNetwork): PoolStats {
    const sql = network
      ? `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN claimed_by_pubkey IS NULL THEN 1 ELSE 0 END) AS available,
           SUM(CASE WHEN claimed_by_pubkey IS NOT NULL THEN 1 ELSE 0 END) AS claimed
         FROM deposit_address_pool
         WHERE network = ?`
      : `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN claimed_by_pubkey IS NULL THEN 1 ELSE 0 END) AS available,
           SUM(CASE WHEN claimed_by_pubkey IS NOT NULL THEN 1 ELSE 0 END) AS claimed
         FROM deposit_address_pool`;

    const row = (network ? this.db.prepare(sql).get(network) : this.db.prepare(sql).get()) as
      | { total: number; available: number | null; claimed: number | null }
      | undefined;

    return {
      total: Number(row?.total ?? 0),
      available: Number(row?.available ?? 0),
      claimed: Number(row?.claimed ?? 0),
    };
  }

  // ---------------------------------------------------------------------------
  // Invoices CRUD
  // ---------------------------------------------------------------------------

  createInvoice(input: CreateInvoiceInput): InvoiceRecord {
    const now = input.nowSec ?? nowUnixSeconds();
    const pubkey = input.pubkey.toLowerCase();
    const depositAddress = input.address.address.toLowerCase();
    const legacyAddress = input.address.legacyAddress.toLowerCase();
    const addrHash = input.address.addrHash.toLowerCase();
    const backendMeta =
      input.backendMeta ??
      (input.address.hdIndex !== undefined
        ? JSON.stringify({ hdIndex: input.address.hdIndex })
        : null);

    this.db
      .prepare(
        `INSERT INTO invoices (
          id,
          pubkey,
          deposit_address,
          legacy_address,
          addr_hash,
          network,
          required_grains,
          received_grains,
          confirmed_grains,
          confirmations,
          double_spend_detected,
          status,
          txid,
          backend_meta,
          created_at,
          updated_at,
          paid_at,
          confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 'pending', NULL, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        input.id,
        pubkey,
        depositAddress,
        legacyAddress,
        addrHash,
        input.address.network,
        input.requiredGrains,
        backendMeta,
        now,
        now,
      );

    const created = this.getInvoiceById(input.id);
    if (!created) {
      throw new Error(`Failed to reload newly created invoice ${input.id}`);
    }
    return created;
  }

  getInvoiceById(id: string): InvoiceRecord | null {
    const row = this.db.prepare('SELECT * FROM invoices WHERE id = ? LIMIT 1').get(id) as
      | InvoiceRow
      | undefined;
    return row ? mapInvoiceRow(row) : null;
  }

  getInvoiceByPubkey(pubkey: string): InvoiceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE pubkey = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(pubkey.toLowerCase()) as InvoiceRow | undefined;
    return row ? mapInvoiceRow(row) : null;
  }

  getPendingInvoiceByPubkey(pubkey: string): InvoiceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE pubkey = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(pubkey.toLowerCase()) as InvoiceRow | undefined;
    return row ? mapInvoiceRow(row) : null;
  }

  getInvoiceByAddress(addressOrHash: string): InvoiceRecord | null {
    const needle = addressOrHash.trim().toLowerCase();
    if (!needle) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE deposit_address = ? OR legacy_address = ? OR addr_hash = ?
         LIMIT 1`,
      )
      .get(needle, needle, needle) as InvoiceRow | undefined;
    return row ? mapInvoiceRow(row) : null;
  }

  listInvoicesByStatus(statuses: InvoiceStatus[]): InvoiceRecord[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE status IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...statuses) as unknown as InvoiceRow[];
    return rows.map(mapInvoiceRow);
  }

  countPendingInvoices(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM invoices WHERE status = 'pending'")
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  updateInvoiceProgress(input: UpdateInvoiceProgressInput): InvoiceRecord | null {
    const now = input.nowSec ?? nowUnixSeconds();
    this.db
      .prepare(
        `UPDATE invoices
         SET received_grains = ?,
             confirmed_grains = ?,
             confirmations = ?,
             double_spend_detected = ?,
             txid = COALESCE(?, txid),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.receivedGrains,
        input.confirmedGrains,
        input.confirmations,
        input.doubleSpendDetected ? 1 : 0,
        input.txid,
        now,
        input.invoiceId,
      );
    return this.getInvoiceById(input.invoiceId);
  }

  /**
   * Atomically transitions an invoice to `'mempool'` or `'confirmed'` and inserts
   * the invoice's pubkey into `whitelist` in a single `BEGIN IMMEDIATE` transaction.
   */
  markInvoicePaidAndWhitelist(input: MarkInvoicePaidInput): MarkInvoicePaidResult {
    const now = input.nowSec ?? nowUnixSeconds();

    return this.withTransaction(() => {
      const existingRow = this.db
        .prepare('SELECT * FROM invoices WHERE id = ? LIMIT 1')
        .get(input.invoiceId) as InvoiceRow | undefined;

      if (!existingRow) {
        throw new Error(`Invoice not found: ${input.invoiceId}`);
      }

      const nextStatus: 'mempool' | 'confirmed' =
        existingRow.status === 'confirmed' || input.status === 'confirmed'
          ? 'confirmed'
          : 'mempool';
      const paidAt = existingRow.paid_at ?? now;
      const confirmedAt =
        nextStatus === 'confirmed' ? (existingRow.confirmed_at ?? now) : existingRow.confirmed_at;
      const nextTxid = input.txid ?? existingRow.txid;

      this.db
        .prepare(
          `UPDATE invoices
           SET status = ?,
               received_grains = ?,
               confirmed_grains = ?,
               confirmations = ?,
               double_spend_detected = ?,
               txid = ?,
               updated_at = ?,
               paid_at = ?,
               confirmed_at = ?
           WHERE id = ?`,
        )
        .run(
          nextStatus,
          input.receivedGrains,
          input.confirmedGrains,
          input.confirmations,
          input.doubleSpendDetected ? 1 : 0,
          nextTxid,
          now,
          paidAt,
          confirmedAt,
          input.invoiceId,
        );

      const insertResult = this.db
        .prepare(
          `INSERT OR IGNORE INTO whitelist (
            pubkey,
            granted_at,
            grant_reason,
            invoice_id,
            paid_grains,
            txid
          ) VALUES (?, ?, 'payment', ?, ?, ?)`,
        )
        .run(
          existingRow.pubkey,
          paidAt,
          existingRow.id,
          input.receivedGrains,
          nextTxid,
        );

      const newlyWhitelisted = Number(insertResult.changes) > 0;

      if (!newlyWhitelisted) {
        this.db
          .prepare(
            `UPDATE whitelist
             SET paid_grains = MAX(paid_grains, ?),
                 txid = COALESCE(?, txid)
             WHERE pubkey = ? AND invoice_id = ?`,
          )
          .run(input.receivedGrains, nextTxid, existingRow.pubkey, existingRow.id);
      }

      const updatedInvoice = this.db
        .prepare('SELECT * FROM invoices WHERE id = ? LIMIT 1')
        .get(input.invoiceId) as unknown as InvoiceRow;
      const whitelistRow = this.db
        .prepare('SELECT * FROM whitelist WHERE pubkey = ? LIMIT 1')
        .get(existingRow.pubkey) as unknown as WhitelistRow;

      return {
        invoice: mapInvoiceRow(updatedInvoice),
        whitelistEntry: mapWhitelistRow(whitelistRow),
        newlyWhitelisted,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // WhitelistStore implementation
  // ---------------------------------------------------------------------------

  isWhitelisted(pubkey: string): boolean {
    const normalized = pubkey.trim().toLowerCase();
    if (!normalized) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM whitelist WHERE pubkey = ? LIMIT 1')
      .get(normalized) as { ok: number } | undefined;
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
    const normalized = pubkey.trim().toLowerCase();
    if (!normalized) return null;
    const row = this.db
      .prepare('SELECT * FROM whitelist WHERE pubkey = ? LIMIT 1')
      .get(normalized) as WhitelistRow | undefined;
    return row ? mapWhitelistRow(row) : null;
  }

  seedPubkeys(pubkeys: string[]): void {
    if (pubkeys.length === 0) return;
    const now = nowUnixSeconds();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO whitelist (
        pubkey,
        granted_at,
        grant_reason,
        invoice_id,
        paid_grains,
        txid
      ) VALUES (?, ?, 'seed', NULL, 0, NULL)`,
    );

    this.withTransaction(() => {
      for (const raw of pubkeys) {
        const normalized = normalizePubkey(raw);
        if (normalized) {
          stmt.run(normalized, now);
        }
      }
    });
  }

  grantAdminWhitelist(pubkey: string, nowSec = nowUnixSeconds()): WhitelistEntry {
    const normalized = normalizePubkey(pubkey);
    if (!normalized) {
      throw new Error(`Invalid pubkey for admin whitelist: ${pubkey}`);
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO whitelist (
          pubkey,
          granted_at,
          grant_reason,
          invoice_id,
          paid_grains,
          txid
        ) VALUES (?, ?, 'admin', NULL, 0, NULL)`,
      )
      .run(normalized, nowSec);

    const entry = this.getWhitelistEntry(normalized);
    if (!entry) {
      throw new Error(`Failed to grant admin whitelist for ${normalized}`);
    }
    return entry;
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM whitelist').get() as
      | { cnt: number }
      | undefined;
    return Number(row?.cnt ?? 0);
  }
}
