import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ScrupleNetwork } from './scruple-address.js';

export type PaymentBackendMode = 'rpc' | 'explorer' | 'mock';
export type AddressAllocatorMode = 'pool' | 'cli-wallet' | 'mock';

export interface AllocatedDepositAddress {
  /** Canonical BIP-350 Bech32m address (xsl1p..., txsl1p..., dxsl1p...) */
  address: string;
  /** Legacy address string (xsl1:<64-hex> or xsl2:<64-hex>) */
  legacyAddress: string;
  /** 64-char lowercase hex 32-byte BLAKE3 address hash */
  addrHash: string;
  /** Address version (1 = SQIsign v1 single-sig, 2 = v2 multisig) */
  addrVersion: 1 | 2;
  network: ScrupleNetwork;
  /** Optional HD derivation index if allocated via CLI wallet */
  hdIndex?: number;
}

export interface DetectedTxOutput {
  txid: string;
  outIndex: number;
  amountGrains: bigint;
  confirmations: number; // 0 = in mempool, >= 1 = confirmed
  inMempool: boolean;
  doubleSpendDetected: boolean;
  blockHeight: number | null;
}

export interface DepositCheckResult {
  addrHash: string;
  /** Total valid (non-double-spent) grains received across mempool + confirmed */
  totalReceivedGrains: bigint;
  /** Grains currently confirmed (confirmations >= 1) */
  confirmedGrains: bigint;
  /** Grains currently in mempool (confirmations === 0, not double-spent) */
  mempoolGrains: bigint;
  /** True if any 0-conf tx to this address has an active double-spend proof */
  doubleSpendDetected: boolean;
  /** Primary qualifying txid */
  txid: string | null;
  confirmations: number;
  outputs: DetectedTxOutput[];
}

export interface ChainHealthStatus {
  mode: PaymentBackendMode;
  network: ScrupleNetwork;
  reachable: boolean;
  height?: number;
  mempoolLen?: number;
  dustFloorGrains?: number;
  error?: string;
}

export interface AddressAllocator {
  readonly mode: AddressAllocatorMode;
  allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress>;
}

export interface PaymentBackend {
  readonly mode: PaymentBackendMode;
  readonly network: ScrupleNetwork;

  /** Allocate a fresh unique Scruple deposit address for a Nostr pubkey (hex). */
  allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress>;

  /**
   * Batch-check mempool (0-conf) and confirmed deposits for pending addresses.
   * Returns a map keyed by 64-char lowercase addrHash.
   */
  checkDeposits(
    addresses: Array<{ addrHash: string; address: string }>,
  ): Promise<Map<string, DepositCheckResult>>;

  /** Report backend reachability and current chain tip / mempool stats. */
  getHealth(): Promise<ChainHealthStatus>;

  /**
   * Optional dev/test hook implemented ONLY by MockPaymentBackend.
   * Credits simulated mempool or confirmed grains to a deposit address.
   */
  simulateDeposit?(params: {
    addressOrHash: string;
    amountGrains: bigint;
    confirmations?: number;
    txid?: string;
    doubleSpendDetected?: boolean;
  }): Promise<DepositCheckResult>;
}

export type HttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean>;

export type WhitelistGrantReason = 'payment' | 'seed' | 'admin';

export interface WhitelistEntry {
  pubkey: string;
  grantedAt: number;
  grantReason: WhitelistGrantReason;
  invoiceId: string | null;
  paidGrains: number;
  txid: string | null;
}

export interface WhitelistStore {
  isWhitelisted(pubkey: string): boolean;
  hasAnyWhitelisted(pubkeys: Iterable<string>): boolean;
  getWhitelistEntry(pubkey: string): WhitelistEntry | null;
  seedPubkeys(pubkeys: string[]): void;
  count(): number;
}
