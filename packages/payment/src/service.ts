import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  extractScashToken,
  isHex64,
  isValidTradeId,
  normalizePubkey,
  parseScrupleAddress,
  pubkeyToNpub,
  type EcashConfigDTO,
  type EcashPaymentDTO,
  type HealthResponse,
  type InvoiceDTO,
  type InvoiceStatusResponse,
  type PayWithEcashRequest,
  type PaymentBackend,
  type SimulatePaymentRequest,
  type SimulateTradeTxRequest,
  type SimulateTradeTxResponse,
  type TradeAttestRequest,
  type TradeAttestResponse,
  type TradeAttestationsResponse,
  type TradeVerifyTxResponse,
  type WhitelistEntry,
} from '@scruple-talk/shared';
import { AddressPoolExhaustedError } from './allocators/pool.js';
import { EcashRedemptionError, type EcashRedeemer } from './ecash.js';
import type { EcashPaymentRecord, InvoiceRecord, PaymentStore } from './store.js';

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
  ecashRedeemer?: EcashRedeemer | null;
  requiredGrains?: number | bigint;
  statusCheckDebounceMs?: number;
  onWhitelist?: (event: WhitelistEvent) => void;
  nowSecFn?: () => number;
  nowMsFn?: () => number;
}

export interface WhitelistEvent {
  pubkey: string;
  invoiceId: string;
  status: 'mempool' | 'confirmed' | 'ecash';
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

export function toEcashPaymentDTO(record: EcashPaymentRecord): EcashPaymentDTO {
  return {
    id: record.id,
    network: record.network,
    federationId: record.federationId,
    gatewayUrl: record.gatewayUrl,
    grossGrains: record.grossGrains,
    feeGrains: record.feeGrains,
    netGrains: record.netGrains,
    receivedNoteId: record.receivedNoteId,
    receivedAt: record.receivedAt,
  };
}

function buildStatusResponse(
  pubkey: string,
  whitelistEntry: WhitelistEntry | null,
  invoice: InvoiceRecord | null,
  ecashPayment: EcashPaymentRecord | null = null,
): InvoiceStatusResponse {
  return {
    pubkey,
    npub: pubkeyToNpub(pubkey),
    whitelisted: whitelistEntry !== null,
    whitelistedAt: whitelistEntry?.grantedAt ?? null,
    grantReason: whitelistEntry?.grantReason ?? null,
    invoice: invoice ? toInvoiceDTO(invoice) : null,
    ...(ecashPayment ? { ecashPayment: toEcashPaymentDTO(ecashPayment) } : {}),
  };
}

export class PaymentService {
  readonly store: PaymentStore;
  readonly backend: PaymentBackend;
  readonly ecashRedeemer: EcashRedeemer | null;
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
    this.ecashRedeemer = options.ecashRedeemer ?? null;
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
      const existingEcash = this.store.getEcashPaymentByPubkey(pubkey);
      return {
        created: false,
        status: buildStatusResponse(pubkey, existingWhitelist, existingInvoice, existingEcash),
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
        const ecash = this.store.getEcashPaymentByPubkey(pubkey);
        return {
          created: false,
          status: buildStatusResponse(pubkey, recheckWhitelist, inv, ecash),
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

    const ecashPayment = this.store.getEcashPaymentByPubkey(pubkey);
    return buildStatusResponse(pubkey, whitelistEntry, invoice, ecashPayment);
  }

  getEcashConfig(): EcashConfigDTO {
    if (!this.ecashRedeemer || !this.ecashRedeemer.enabled) {
      return {
        enabled: false,
        acceptedNetworks: [],
        mints: [],
      };
    }
    return this.ecashRedeemer.getConfigDTO();
  }

  /**
   * Redeem a SIP-0002 Scruple eCash bearer token (`scashA...`, mainnet)
   * and atomically whitelist the bound Nostr pubkey.
   */
  async payWithEcash(req: PayWithEcashRequest): Promise<InvoiceStatusResponse> {
    if (!this.ecashRedeemer || !this.ecashRedeemer.enabled) {
      throw new PaymentError(
        'ecash_disabled',
        'Scruple eCash admission is not enabled on this relay.',
        503,
      );
    }

    const pubkey = normalizePubkey(req.pubkey);
    if (!pubkey) {
      throw new PaymentError(
        'invalid_pubkey',
        'Invalid Nostr pubkey. Provide an npub1... identifier or 64-character hex pubkey.',
        400,
      );
    }

    if (typeof req.token !== 'string' || !req.token.trim()) {
      throw new PaymentError(
        'invalid_ecash_token',
        'Request body must include a non-empty scashA... eCash "token".',
        400,
      );
    }

    // Never consume a user's eCash token if their pubkey is already whitelisted
    const existingWhitelist = this.store.getWhitelistEntry(pubkey);
    if (existingWhitelist) {
      throw new PaymentError(
        'already_whitelisted',
        'This Nostr pubkey is already whitelisted; your eCash token was not redeemed.',
        409,
      );
    }

    const extracted = extractScashToken(req.token);
    if (!extracted) {
      throw new PaymentError(
        'invalid_ecash_token',
        'Provide a valid SIP-0002 Scruple eCash token starting with scashA...',
        400,
      );
    }

    const tokenSha = createHash('sha256').update(extracted, 'utf8').digest('hex');
    if (this.store.hasEcashTokenSha256(tokenSha)) {
      throw new PaymentError(
        'ecash_token_spent',
        'This eCash token has already been redeemed for admission.',
        409,
      );
    }

    let redeemed;
    try {
      redeemed = await this.ecashRedeemer.redeemToken(extracted, this.requiredGrains);
    } catch (err) {
      if (err instanceof EcashRedemptionError) {
        throw new PaymentError(err.code, err.message, err.statusCode);
      }
      throw new PaymentError(
        'ecash_redeem_failed',
        err instanceof Error ? err.message : 'Failed to redeem eCash token.',
        502,
      );
    }

    const paymentId = randomUUID();
    const recorded = this.store.recordEcashPaymentAndWhitelist({
      id: paymentId,
      pubkey,
      network: redeemed.network,
      federationId: redeemed.federationId,
      gatewayUrl: redeemed.gatewayUrl,
      tokenSha256: redeemed.tokenSha256,
      grossGrains: redeemed.grossGrains,
      feeGrains: redeemed.feeGrains,
      netGrains: redeemed.netGrains,
      receivedNoteId: redeemed.receivedNoteId,
      treeId: redeemed.treeId,
      leafIndex: redeemed.leafIndex,
      nowSec: this.nowSecFn(),
    });

    if (recorded.newlyWhitelisted) {
      this.onWhitelist?.({
        pubkey,
        invoiceId: paymentId,
        status: 'ecash',
        receivedGrains: recorded.ecashPayment.netGrains,
        txid: recorded.whitelistEntry.txid,
      });
    }

    const invoice = this.store.getInvoiceByPubkey(pubkey);
    return buildStatusResponse(pubkey, recorded.whitelistEntry, invoice, recorded.ecashPayment);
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

  // ---------------------------------------------------------------------------
  // P2P Trade Transaction Verification & Privacy-Safe Attestations
  // ---------------------------------------------------------------------------

  private resolveOptionalAddrHash(rawAddress?: string): string | null {
    if (rawAddress === undefined || rawAddress === null) return null;
    const trimmed = rawAddress.trim();
    if (!trimmed) return null;
    if (isHex64(trimmed)) {
      return trimmed.toLowerCase();
    }
    const parsed = parseScrupleAddress(trimmed);
    if (!parsed.ok) {
      throw new PaymentError('invalid_address', parsed.error, 400);
    }
    return parsed.addrHash;
  }

  /**
   * Live Scruple tx verification for the private P2P trade workbench.
   * Checks mempool/confirmed outputs and active 0-conf double-spend proofs.
   */
  async verifyTradeTx(params: {
    txid: string;
    address?: string;
    minGrains?: number;
  }): Promise<TradeVerifyTxResponse> {
    if (typeof params.txid !== 'string' || !isHex64(params.txid.trim())) {
      throw new PaymentError(
        'invalid_txid',
        'txid must be a 64-character hexadecimal transaction ID.',
        400,
      );
    }

    const txid = params.txid.trim().toLowerCase();
    const targetAddrHash = this.resolveOptionalAddrHash(params.address);

    if (
      params.minGrains !== undefined &&
      (typeof params.minGrains !== 'number' ||
        !Number.isSafeInteger(params.minGrains) ||
        params.minGrains <= 0)
    ) {
      throw new PaymentError(
        'invalid_input',
        'minGrains must be a positive safe integer.',
        400,
      );
    }

    if (typeof this.backend.verifyTransaction !== 'function') {
      throw new PaymentError(
        'unsupported',
        'Transaction verification is not supported by the active payment backend.',
        501,
      );
    }

    let result;
    try {
      result = await this.backend.verifyTransaction(txid);
    } catch (err) {
      throw new PaymentError(
        'backend_error',
        `Failed to verify transaction: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    }

    const outputs = result.outputs.map((o) => ({
      addrHash: o.addrHash.toLowerCase(),
      amountGrains: toSafeGrainsNumber(o.amountGrains),
    }));

    const response: TradeVerifyTxResponse = {
      found: result.found,
      txid,
      confirmations: result.confirmations,
      inMempool: result.inMempool,
      doubleSpendDetected: result.doubleSpendDetected,
      outputs,
    };

    if (targetAddrHash !== null) {
      let sumForAddress = 0n;
      let hasAddressMatch = false;
      for (const out of result.outputs) {
        if (out.addrHash.toLowerCase() === targetAddrHash) {
          hasAddressMatch = true;
          sumForAddress += out.amountGrains;
        }
      }
      response.matchedAddress = result.found && hasAddressMatch;
      response.matchedGrains = result.found ? toSafeGrainsNumber(sumForAddress) : 0;
    } else if (params.minGrains !== undefined) {
      let totalSum = 0n;
      for (const out of result.outputs) {
        totalSum += out.amountGrains;
      }
      response.matchedGrains = result.found ? toSafeGrainsNumber(totalSum) : 0;
    }

    return response;
  }

  /**
   * Verify a Scruple L1 trade transaction and record a privacy-safe attestation
   * storing ONLY `(trade_id, sha256(txid), confirmations, verified_at)`.
   * Prevents reusing a single txid across multiple trades while never storing raw txids,
   * addresses, or grain amounts.
   */
  async attestTradeTx(req: TradeAttestRequest): Promise<TradeAttestResponse> {
    if (!isValidTradeId(req.tradeId)) {
      throw new PaymentError(
        'invalid_trade_id',
        'tradeId must be 1–128 URL-safe characters.',
        400,
      );
    }
    const tradeId = req.tradeId.trim();

    const verified = await this.verifyTradeTx({
      txid: req.txid,
      address: req.recipientAddress,
      minGrains: req.minGrains,
    });

    if (!verified.found) {
      return {
        tradeId,
        verified: false,
        confirmations: 0,
        verifiedAt: 0,
        reason: 'Transaction not found on Scruple chain or mempool.',
      };
    }

    if (verified.doubleSpendDetected) {
      return {
        tradeId,
        verified: false,
        confirmations: 0,
        verifiedAt: 0,
        doubleSpendDetected: true,
        reason: 'Zero-conf double-spend proof detected for this transaction.',
      };
    }

    const hasRecipientCheck =
      typeof req.recipientAddress === 'string' && req.recipientAddress.trim().length > 0;
    if (hasRecipientCheck && !verified.matchedAddress) {
      return {
        tradeId,
        verified: false,
        confirmations: verified.confirmations,
        verifiedAt: 0,
        reason: 'Transaction does not pay the expected Scruple recipient address.',
      };
    }

    if (req.minGrains !== undefined && (verified.matchedGrains ?? 0) < req.minGrains) {
      return {
        tradeId,
        verified: false,
        confirmations: verified.confirmations,
        verifiedAt: 0,
        reason: 'Transaction output amount is below the required minimum grains.',
      };
    }

    const txidHash = createHash('sha256').update(verified.txid, 'utf8').digest('hex');
    const recorded = this.store.upsertTradeAttestation({
      tradeId,
      txidHash,
      confirmations: verified.confirmations,
      verifiedAt: this.nowSecFn(),
    });

    if (!recorded.ok) {
      if (recorded.conflict === 'txid_already_used') {
        throw new PaymentError(
          'txid_already_attested',
          'This transaction has already been attested for another trade.',
          409,
        );
      }
      throw new PaymentError(
        'trade_already_attested',
        'This trade has already been attested with a different transaction.',
        409,
      );
    }

    return {
      tradeId: recorded.record.tradeId,
      verified: true,
      confirmations: recorded.record.confirmations,
      verifiedAt: recorded.record.verifiedAt,
    };
  }

  /**
   * Public batch lookup of verified trade attestations.
   * PRIVACY INVARIANT: Returns ONLY `{ verified: true, confirmations, verifiedAt }` per tradeId
   * — zero amounts, zero txids, zero txid hashes, zero addresses, zero pubkeys.
   */
  getTradeAttestations(tradeIds: string[]): TradeAttestationsResponse {
    const unique = Array.from(new Set(tradeIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length > 250) {
      throw new PaymentError(
        'too_many_trade_ids',
        'At most 250 tradeIds may be queried per request.',
        400,
      );
    }

    const records = this.store.getTradeAttestations(unique);
    const attestations: TradeAttestationsResponse['attestations'] = {};
    for (const [tradeId, rec] of records.entries()) {
      attestations[tradeId] = {
        verified: true,
        confirmations: rec.confirmations,
        verifiedAt: rec.verifiedAt,
      };
    }
    return { attestations };
  }

  /**
   * Dev/mock-only helper: register a simulated Scruple txid to any valid Scruple address/grains
   * for local P2P trade verification & attestation testing.
   */
  async simulateTradeTx(req: SimulateTradeTxRequest): Promise<SimulateTradeTxResponse> {
    if (typeof this.backend.simulateDeposit !== 'function') {
      throw new PaymentError(
        'forbidden',
        'Simulated trade transactions are only supported when using the mock payment backend.',
        403,
      );
    }

    if (typeof req.address !== 'string' || !req.address.trim()) {
      throw new PaymentError('invalid_input', 'address must be a non-empty string.', 400);
    }

    const trimmedAddr = req.address.trim();
    let addrHash: string;
    let canonicalAddress: string;
    if (isHex64(trimmedAddr)) {
      addrHash = trimmedAddr.toLowerCase();
      canonicalAddress = addrHash;
    } else {
      const parsed = parseScrupleAddress(trimmedAddr);
      if (!parsed.ok) {
        throw new PaymentError('invalid_address', parsed.error, 400);
      }
      addrHash = parsed.addrHash;
      canonicalAddress = parsed.address;
    }

    if (typeof req.grains !== 'number' || !Number.isSafeInteger(req.grains) || req.grains <= 0) {
      throw new PaymentError('invalid_input', 'grains must be a positive safe integer.', 400);
    }

    const confirmations = req.confirmations ?? 0;
    if (
      typeof confirmations !== 'number' ||
      !Number.isSafeInteger(confirmations) ||
      confirmations < 0
    ) {
      throw new PaymentError(
        'invalid_input',
        'confirmations must be a non-negative safe integer.',
        400,
      );
    }

    let txid: string;
    if (req.txid !== undefined) {
      if (typeof req.txid !== 'string' || !isHex64(req.txid.trim())) {
        throw new PaymentError(
          'invalid_txid',
          'txid must be a 64-character hexadecimal string.',
          400,
        );
      }
      txid = req.txid.trim().toLowerCase();
    } else {
      txid = randomBytes(32).toString('hex');
    }

    const doubleSpendDetected = confirmations === 0 && Boolean(req.doubleSpendDetected);

    try {
      await this.backend.simulateDeposit({
        addressOrHash: addrHash,
        amountGrains: BigInt(req.grains),
        confirmations,
        txid,
        doubleSpendDetected,
      });
    } catch (err) {
      throw new PaymentError(
        'invalid_input',
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    return {
      txid,
      address: canonicalAddress,
      addrHash,
      grains: req.grains,
      confirmations,
      inMempool: confirmations === 0,
      doubleSpendDetected,
    };
  }
}
