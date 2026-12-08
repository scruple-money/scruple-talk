import { randomBytes } from 'node:crypto';
import {
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  isHex64,
  parseScrupleAddress,
  type AddressAllocator,
  type AllocatedDepositAddress,
  type ChainHealthStatus,
  type DepositCheckResult,
  type DetectedTxOutput,
  type PaymentBackend,
  type ScrupleNetwork,
} from '@scruple-talk/shared';
import { MockAddressAllocator } from '../allocators/mock.js';
import { aggregateDepositOutputs, createEmptyDepositResult } from './aggregate.js';

export interface MockPaymentBackendOptions {
  network?: ScrupleNetwork;
  allocator?: AddressAllocator;
  initialHeight?: number;
}

export class MockPaymentBackend implements PaymentBackend {
  readonly mode = 'mock' as const;
  readonly network: ScrupleNetwork;

  private readonly allocator: AddressAllocator;
  private readonly ledger = new Map<string, DetectedTxOutput[]>();
  private blockHeight: number;

  constructor(options: MockPaymentBackendOptions = {}) {
    this.network = options.network ?? 'devnet';
    this.allocator = options.allocator ?? new MockAddressAllocator({ network: this.network });
    this.blockHeight = options.initialHeight ?? 100;
  }

  private resolveAddrHash(addressOrHash: string): string {
    const trimmed = addressOrHash.trim();
    if (isHex64(trimmed)) {
      return trimmed.toLowerCase();
    }
    const parsed = parseScrupleAddress(trimmed);
    if (!parsed.ok) {
      throw new Error(`Invalid Scruple address or hash: ${addressOrHash}`);
    }
    return parsed.addrHash;
  }

  async allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress> {
    return this.allocator.allocateAddress(pubkeyHex);
  }

  async simulateDeposit(params: {
    addressOrHash: string;
    amountGrains: bigint;
    confirmations?: number;
    txid?: string;
    doubleSpendDetected?: boolean;
  }): Promise<DepositCheckResult> {
    if (params.amountGrains <= 0n) {
      throw new Error('Simulated deposit amountGrains must be greater than 0.');
    }

    const confirmations = Math.max(0, Math.trunc(params.confirmations ?? 0));
    const addrHash = this.resolveAddrHash(params.addressOrHash);
    const txid = params.txid?.trim()
      ? params.txid.trim().toLowerCase()
      : randomBytes(32).toString('hex');

    if (!isHex64(txid)) {
      throw new Error('Simulated deposit txid must be a 64-char hex string.');
    }

    const bucket = this.ledger.get(addrHash) ?? [];
    const existingForTx = bucket.filter((o) => o.txid === txid).length;
    const inMempool = confirmations === 0;
    const doubleSpendDetected = inMempool && Boolean(params.doubleSpendDetected);

    if (confirmations > 0) {
      this.blockHeight += 1;
    }

    bucket.push({
      txid,
      outIndex: existingForTx,
      amountGrains: params.amountGrains,
      confirmations,
      inMempool,
      doubleSpendDetected,
      blockHeight: confirmations > 0 ? Math.max(1, this.blockHeight - confirmations + 1) : null,
    });

    this.ledger.set(addrHash, bucket);
    return aggregateDepositOutputs(addrHash, bucket);
  }

  /** Promote all 0-conf outputs for a given txid to confirmed (helper for tests). */
  confirmTransaction(txid: string, confirmations = 1): void {
    const targetTxid = txid.trim().toLowerCase();
    const confs = Math.max(1, Math.trunc(confirmations));
    this.blockHeight += 1;
    const blockHeight = Math.max(1, this.blockHeight - confs + 1);

    for (const [addrHash, outputs] of this.ledger.entries()) {
      let changed = false;
      const updated = outputs.map((o) => {
        if (o.txid === targetTxid) {
          changed = true;
          return {
            ...o,
            confirmations: Math.max(o.confirmations, confs),
            inMempool: false,
            doubleSpendDetected: false,
            blockHeight,
          };
        }
        return o;
      });
      if (changed) {
        this.ledger.set(addrHash, updated);
      }
    }
  }

  /** Clear all simulated ledger state (helper for tests). */
  reset(): void {
    this.ledger.clear();
  }

  async checkDeposits(
    addresses: Array<{ addrHash: string; address: string }>,
  ): Promise<Map<string, DepositCheckResult>> {
    const results = new Map<string, DepositCheckResult>();
    for (const item of addresses) {
      const hash = item.addrHash.trim().toLowerCase();
      const outputs = this.ledger.get(hash);
      if (!outputs || outputs.length === 0) {
        results.set(hash, createEmptyDepositResult(hash));
      } else {
        results.set(hash, aggregateDepositOutputs(hash, outputs));
      }
    }
    return results;
  }

  async getHealth(): Promise<ChainHealthStatus> {
    let mempoolLen = 0;
    const mempoolTxids = new Set<string>();
    for (const outputs of this.ledger.values()) {
      for (const out of outputs) {
        if (out.inMempool) {
          mempoolTxids.add(out.txid);
        }
      }
    }
    mempoolLen = mempoolTxids.size;

    return {
      mode: this.mode,
      network: this.network,
      reachable: true,
      height: this.blockHeight,
      mempoolLen,
      dustFloorGrains: DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
    };
  }
}
