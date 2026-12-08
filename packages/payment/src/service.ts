import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  normalizePubkey,
  parseScrupleAddress,
  pubkeyToNpub,
  type HealthResponse,
  type InvoiceDTO,
  type InvoiceStatusResponse,
  type PaymentBackend,
  type SimulatePaymentRequest,
  type WhitelistEntry,
} from '@scruple-talk/shared';
import { AddressPoolExhaustedError } from './allocators/pool.js';
import type { InvoiceRecord, PaymentStore } from './store.js';

export class PaymentError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PaymentServiceOptions {
  store: PaymentStore;
  backend: PaymentBackend;
  requiredGrains?: number | bigint;
  statusCheckDebounceMs?: number;
  onWhitelist?: (event: WhitelistEvent) => void;
  nowSecFn?: () => number;
  nowMsFn?: () => number;
}

export interface WhitelistEvent {
  pubkey: string;
  invoiceId: string;
  status: 'mempool' | 'confirmed';
  receivedGrains: number;
  txid: string | null;
}

export interface ProcessedInvoiceUpdate {
  invoice: InvoiceRecord;
  newlyWhitelisted: boolean;
  whitelistEntry: WhitelistEntry | null;
}

function toSafeGrainsNumber(grains: bigint): number {
  if (grains <= 0n) return 0;
  if (grains > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(grains);
}

export function toInvoiceDTO(record: InvoiceRecord): InvoiceDTO {
  return {
    id: record.id,
    pubkey: record.pubkey,
    npub: pubkeyToNpub(record.pubkey),
    depositAddress: record.depositAddress,
    legacyAddress: record.legacyAddress,
    addrHash: record.addrHash,
    network: record.network,
    requiredGrains: record.requiredGrains,
    receivedGrains: record.receivedGrains,
    confirmedGrains: record.confirmedGrains,
    remainingGrains: Math.max(0, record.requiredGrains - record.receivedGrains),
    confirmations: record.confirmations,
    doubleSpendDetected: record.doubleSpendDetected,
    status: record.status,
    txid: record.txid,
    createdAt: record.createdAt,
    paidAt: record.paidAt,
    confirmedAt: record.confirmedAt,
  };
}

function buildStatusResponse(
  pubkey: string,
  whitelistEntry: WhitelistEntry | null,
  invoice: InvoiceRecord | null,
): InvoiceStatusResponse {
  return {
    pubkey,
    npub: pubkeyToNpub(pubkey),
    whitelisted: whitelistEntry !== null,
    whitelistedAt: whitelistEntry?.grantedAt ?? null,
    grantReason: whitelistEntry?.grantReason ?? null,
    invoice: invoice ? toInvoiceDTO(invoice) : null,
  };
}

export class PaymentService {
  readonly store: PaymentStore;
  readonly backend: PaymentBackend;
  readonly requiredGrains: number;

  private readonly statusCheckDebounceMs: number;
  private readonly onWhitelist?: (event: WhitelistEvent) => void;
  private readonly nowSecFn: () => number;
  private readonly nowMsFn: () => number;

  private readonly lastCheckedMs = new Map<string, number>();
  private readonly inflightCreation = new Map<
    string,
    Promise<{ created: boolean; status: InvoiceStatusResponse }>
  >();

  constructor(options: PaymentServiceOptions) {
    this.store = options.store;
    this.backend = options.backend;
    const reqGrains =
      options.requiredGrains !== undefined
        ? typeof options.requiredGrains === 'bigint'
          ? toSafeGrainsNumber(options.requiredGrains)
          : Math.trunc(options.requiredGrains)
        : DEFAULT_MIN_PAYMENT_GRAINS_NUMBER;

    if (!Number.isSafeInteger(reqGrains) || reqGrains <= 0) {
      throw new Error(`requiredGrains must be a positive safe integer (got ${reqGrains}).`);
    }

    this.requiredGrains = reqGrains;
    this.statusCheckDebounceMs = Math.max(0, options.statusCheckDebounceMs ?? 2_000);
    this.onWhitelist = options.onWhitelist;
    this.nowSecFn = options.nowSecFn ?? (() => Math.floor(Date.now() / 1000));
    this.nowMsFn = options.nowMsFn ?? (() => Date.now());
  }

  /**
   * Idempotently create or return a pending invoice for a Nostr pubkey (`npub1...` or 64-hex).
   * If already whitelisted, returns `created: false` and `whitelisted: true` without allocating.
   */
  async createOrGetInvoice(
    rawPubkey: string,
  ): Promise<{ created: boolean; status: InvoiceStatusResponse }> {
    const pubkey = normalizePubkey(rawPubkey);
    if (!pubkey) {
      throw new PaymentError(
        'invalid_pubkey',
        'Invalid Nostr pubkey. Provide an npub1... identifier or 64-character hex pubkey.',
        400,
      );
    }

    const existingWhitelist = this.store.getWhitelistEntry(pubkey);
    if (existingWhitelist) {
      const existingInvoice = this.store.getInvoiceByPubkey(pubkey);
      return {
        created: false,
        status: buildStatusResponse(pubkey, existingWhitelist, existingInvoice),
      };
    }

    const existingPending = this.store.getPendingInvoiceByPubkey(pubkey);
    if (existingPending) {
      return {
        created: false,
        status: buildStatusResponse(pubkey, null, existingPending),
      };
    }

    const inflight = this.inflightCreation.get(pubkey);
    if (inflight) {
      const result = await inflight;
      return { created: false, status: result.status };
    }

    const creationPromise = (async () => {
      // Re-check inside serialized path
      const recheckWhitelist = this.store.getWhitelistEntry(pubkey);
      if (recheckWhitelist) {
        const inv = this.store.getInvoiceByPubkey(pubkey);
        return {
          created: false,
          status: buildStatusResponse(pubkey, recheckWhitelist, inv),
        };
      }

      const recheckPending = this.store.getPendingInvoiceByPubkey(pubkey);
      if (recheckPending) {
        return {
          created: false,
          status: buildStatusResponse(pubkey, null, recheckPending),
        };
      }

      let allocated;
      try {
        allocated = await this.backend.allocateAddress(pubkey);
      } catch (err) {
        if (err instanceof AddressPoolExhaustedError) {
          throw new PaymentError('pool_exhausted', err.message, 503);
        }
        throw new PaymentError(
          'backend_error',
          `Failed to allocate deposit address: ${err instanceof Error ? err.message : String(err)}`,
          502,
        );
      }

      const invoice = this.store.createInvoice({
        id: randomUUID(),
        pubkey,
        address: allocated,
        requiredGrains: this.requiredGrains,
        nowSec: this.nowSecFn(),
      });

      return {
        created: true,
        status: buildStatusResponse(pubkey, null, invoice),
      };
    })();

    this.inflightCreation.set(pubkey, creationPromise);
    try {
      return await creationPromise;
    } finally {
      this.inflightCreation.delete(pubkey);
    }
  }

  /**
   * Look up whitelist and invoice status for `npub1...` or 64-hex pubkey.
   * Performs a per-address debounced live deposit check when an invoice is `pending`.
   */
  async getStatus(
    rawPubkey: string,
    options?: { skipLiveCheck?: boolean; forceLiveCheck?: boolean },
  ): Promise<InvoiceStatusResponse> {
    const pubkey = normalizePubkey(rawPubkey);
    if (!pubkey) {
      throw new PaymentError(
        'invalid_pubkey',
        'Invalid Nostr pubkey. Provide an npub1... identifier or 64-character hex pubkey.',
        400,
      );
    }

    let whitelistEntry = this.store.getWhitelistEntry(pubkey);
    let invoice = this.store.getInvoiceByPubkey(pubkey);

    if (invoice && invoice.status === 'pending' && !options?.skipLiveCheck) {
      const nowMs = this.nowMsFn();
      const lastMs = this.lastCheckedMs.get(invoice.addrHash) ?? 0;
      const shouldCheck =
        Boolean(options?.forceLiveCheck) || nowMs - lastMs >= this.statusCheckDebounceMs;

      if (shouldCheck) {
        this.lastCheckedMs.set(invoice.addrHash, nowMs);
        try {
          await this.checkAndProcessInvoices([invoice]);
          whitelistEntry = this.store.getWhitelistEntry(pubkey);
          invoice = this.store.getInvoiceByPubkey(pubkey);
        } catch {
          // Return last known DB status gracefully if chain backend is transiently unreachable
        }
      }
    }

    return buildStatusResponse(pubkey, whitelistEntry, invoice);
  }

  /**
   * Batch-check a set of invoices against the configured `PaymentBackend`,
   * updating progress and atomically whitelisting qualifying 0-conf or confirmed payments.
   */
  async checkAndProcessInvoices(invoices: InvoiceRecord[]): Promise<ProcessedInvoiceUpdate[]> {
    if (invoices.length === 0) return [];

    const checkMap = await this.backend.checkDeposits(
      invoices.map((inv) => ({ addrHash: inv.addrHash, address: inv.depositAddress })),
    );

    const nowSec = this.nowSecFn();
    const updates: ProcessedInvoiceUpdate[] = [];

    for (const invoice of invoices) {
      const check = checkMap.get(invoice.addrHash.toLowerCase());
      if (!check) continue;

      const required = BigInt(invoice.requiredGrains);
      const totalValid = check.totalReceivedGrains;
      const confirmed = check.confirmedGrains;
      const receivedNum = toSafeGrainsNumber(totalValid);
      const confirmedNum = toSafeGrainsNumber(confirmed);

      if (confirmed >= required) {
        const result = this.store.markInvoicePaidAndWhitelist({
          invoiceId: invoice.id,
          status: 'confirmed',
          receivedGrains: receivedNum,
          confirmedGrains: confirmedNum,
          confirmations: check.confirmations,
          doubleSpendDetected: check.doubleSpendDetected,
          txid: check.txid,
          nowSec,
        });
        updates.push(result);
        if (result.newlyWhitelisted) {
          this.onWhitelist?.({
            pubkey: result.invoice.pubkey,
            invoiceId: result.invoice.id,
            status: 'confirmed',
            receivedGrains: result.invoice.receivedGrains,
            txid: result.invoice.txid,
          });
        }
        continue;
      }

      if (totalValid >= required && !check.doubleSpendDetected) {
        const result = this.store.markInvoicePaidAndWhitelist({
          invoiceId: invoice.id,
          status: 'mempool',
          receivedGrains: receivedNum,
          confirmedGrains: confirmedNum,
          confirmations: check.confirmations,
          doubleSpendDetected: false,
          txid: check.txid,
          nowSec,
        });
        updates.push(result);
        if (result.newlyWhitelisted) {
          this.onWhitelist?.({
            pubkey: result.invoice.pubkey,
            invoiceId: result.invoice.id,
            status: 'mempool',
            receivedGrains: result.invoice.receivedGrains,
            txid: result.invoice.txid,
          });
        }
        continue;
      }

      // Underpaid (< requiredGrains) or 0-conf double-spend detected: keep pending, update progress
      const hasChange =
        receivedNum !== invoice.receivedGrains ||
        confirmedNum !== invoice.confirmedGrains ||
        check.confirmations !== invoice.confirmations ||
        check.doubleSpendDetected !== invoice.doubleSpendDetected ||
        (check.txid !== null && check.txid !== invoice.txid);

      if (hasChange) {
        const updated = this.store.updateInvoiceProgress({
          invoiceId: invoice.id,
          receivedGrains: receivedNum,
          confirmedGrains: confirmedNum,
          confirmations: check.confirmations,
          doubleSpendDetected: check.doubleSpendDetected,
          txid: check.txid,
          nowSec,
        });
        if (updated) {
          updates.push({
            invoice: updated,
            newlyWhitelisted: false,
            whitelistEntry: this.store.getWhitelistEntry(updated.pubkey),
          });
        }
      }
    }

    return updates;
  }

  /**
   * Dev/test helper: credit a simulated deposit to an existing invoice via `MockPaymentBackend`
   * and immediately process it against SQLite & whitelist.
   */
  async simulatePayment(req: SimulatePaymentRequest): Promise<InvoiceStatusResponse> {
    if (typeof this.backend.simulateDeposit !== 'function') {
      throw new PaymentError(
        'forbidden',
        'Simulated payments are only supported when using the mock payment backend.',
        403,
      );
    }

    if (typeof req.address !== 'string' || !req.address.trim()) {
      throw new PaymentError('invalid_input', 'address must be a non-empty string.', 400);
    }

    if (typeof req.grains !== 'number' || !Number.isSafeInteger(req.grains) || req.grains <= 0) {
      throw new PaymentError('invalid_input', 'grains must be a positive safe integer.', 400);
    }

    if (
      req.confirmations !== undefined &&
      (typeof req.confirmations !== 'number' ||
        !Number.isSafeInteger(req.confirmations) ||
        req.confirmations < 0)
    ) {
      throw new PaymentError(
        'invalid_input',
        'confirmations must be a non-negative integer.',
        400,
      );
    }

    let invoice = this.store.getInvoiceByAddress(req.address);
    if (!invoice) {
      const parsed = parseScrupleAddress(req.address);
      if (parsed.ok) {
        invoice = this.store.getInvoiceByAddress(parsed.addrHash);
      }
    }

    if (!invoice) {
      throw new PaymentError(
        'not_found',
        'No invoice found matching the provided deposit address.',
        404,
      );
    }

    try {
      await this.backend.simulateDeposit({
        addressOrHash: invoice.addrHash,
        amountGrains: BigInt(req.grains),
        confirmations: req.confirmations ?? 0,
        txid: req.txid,
        doubleSpendDetected: req.doubleSpendDetected ?? false,
      });
    } catch (err) {
      throw new PaymentError(
        'invalid_input',
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    await this.checkAndProcessInvoices([invoice]);
    return this.getStatus(invoice.pubkey, { skipLiveCheck: true });
  }

  async getHealth(): Promise<HealthResponse> {
    const chain = await this.backend.getHealth();
    return {
      ok: true,
      chain,
      whitelistedCount: this.store.count(),
      pendingInvoices: this.store.countPendingInvoices(),
    };
  }
}
