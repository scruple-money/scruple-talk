import {
  normalizeNetwork,
  type AddressAllocator,
  type AllocatedDepositAddress,
  type ChainHealthStatus,
  type DepositCheckResult,
  type DetectedTxOutput,
  type PaymentBackend,
  type ScrupleNetwork,
} from '@scruple-talk/shared';
import { aggregateDepositOutputs, createEmptyDepositResult } from './aggregate.js';

export interface ScrupleExplorerBackendOptions {
  explorerUrl?: string;
  network?: ScrupleNetwork;
  allocator: AddressAllocator;
  concurrency?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

interface ExplorerInfoResponse {
  network?: string;
  height?: number;
  mempool_len?: number;
  dust_floor?: number;
}

interface ExplorerWalletOutput {
  addr_hash: string;
  amount: number | string;
  out_index?: number;
}

interface ExplorerHistoryEntry {
  txid: string;
  direction?: string;
  amount?: number | string;
  confirmations?: number;
  block_height?: number | null;
  double_spend_detected?: boolean;
  wallet_outputs?: ExplorerWalletOutput[];
}

interface ExplorerAddressResponse {
  bech32m?: string;
  legacy?: string;
  hash?: string;
  network?: string;
  balance?: string | number;
  received?: string | number;
  pending?: number;
  txCount?: number;
  history?: ExplorerHistoryEntry[];
}

interface ExplorerTxResponse {
  txid?: string;
  confirmations?: number;
  double_spend_detected?: boolean;
}

function defaultExplorerUrl(network: ScrupleNetwork): string {
  return network === 'testnet'
    ? 'https://explorer.scruple.money/testnet'
    : 'https://explorer.scruple.money';
}

export class ScrupleExplorerPaymentBackend implements PaymentBackend {
  readonly mode = 'explorer' as const;
  readonly network: ScrupleNetwork;

  private readonly baseUrl: string;
  private readonly allocator: AddressAllocator;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: ScrupleExplorerBackendOptions) {
    this.network = options.network ?? 'mainnet';
    const rawUrl = options.explorerUrl?.trim() || defaultExplorerUrl(this.network);
    this.baseUrl = rawUrl.replace(/\/+$/, '');
    this.allocator = options.allocator;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async getJson<T>(path: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `Scruple Explorer GET ${path} failed with HTTP ${res.status}: ${text.slice(0, 200)}`,
        );
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress> {
    return this.allocator.allocateAddress(pubkeyHex);
  }

  async checkDeposits(
    addresses: Array<{ addrHash: string; address: string }>,
  ): Promise<Map<string, DepositCheckResult>> {
    const results = new Map<string, DepositCheckResult>();
    if (addresses.length === 0) {
      return results;
    }

    const dedupedAddresses: Array<{ addrHash: string; address: string }> = [];
    const seen = new Set<string>();
    for (const item of addresses) {
      const hash = item.addrHash.trim().toLowerCase();
      if (!seen.has(hash)) {
        seen.add(hash);
        dedupedAddresses.push({ addrHash: hash, address: item.address.trim() });
        results.set(hash, createEmptyDepositResult(hash));
      }
    }

    // Cache `/api/tx/<txid>` double-spend checks across the batch
    const txDoubleSpendCache = new Map<string, Promise<boolean>>();

    const isTxDoubleSpent = (txid: string): Promise<boolean> => {
      const normalizedTxid = txid.toLowerCase();
      const cached = txDoubleSpendCache.get(normalizedTxid);
      if (cached) return cached;

      const checkPromise = this.getJson<ExplorerTxResponse>(
        `/api/tx/${encodeURIComponent(normalizedTxid)}`,
      )
        .then((tx) => Boolean(tx?.double_spend_detected))
        .catch(() => false);

      txDoubleSpendCache.set(normalizedTxid, checkPromise);
      return checkPromise;
    };

    const checkOne = async (item: { addrHash: string; address: string }): Promise<void> => {
      const addrData = await this.getJson<ExplorerAddressResponse>(
        `/api/address/${encodeURIComponent(item.address)}`,
      );
      const history = Array.isArray(addrData?.history) ? addrData.history : [];
      if (history.length === 0) {
        results.set(item.addrHash, createEmptyDepositResult(item.addrHash));
        return;
      }

      const rawOutputs: DetectedTxOutput[] = [];

      for (const entry of history) {
        if (!entry || typeof entry.txid !== 'string') continue;
        const txid = entry.txid.toLowerCase();
        const confirmations = Math.max(0, Number(entry.confirmations ?? 0));
        const inMempool = confirmations === 0;
        const blockHeight =
          entry.block_height === null || entry.block_height === undefined
            ? null
            : Number(entry.block_height);

        const matchingOutputs: Array<{ outIndex: number; amountGrains: bigint }> = [];

        if (Array.isArray(entry.wallet_outputs) && entry.wallet_outputs.length > 0) {
          for (const out of entry.wallet_outputs) {
            if (!out || typeof out.addr_hash !== 'string') continue;
            if (out.addr_hash.toLowerCase() !== item.addrHash) continue;
            const amountGrains = BigInt(out.amount);
            if (amountGrains > 0n) {
              matchingOutputs.push({
                outIndex: Number(out.out_index ?? 0),
                amountGrains,
              });
            }
          }
        } else if (entry.direction === 'received' && entry.amount !== undefined) {
          const amountGrains = BigInt(entry.amount);
          if (amountGrains > 0n) {
            matchingOutputs.push({ outIndex: 0, amountGrains });
          }
        }

        if (matchingOutputs.length === 0) continue;

        let doubleSpendDetected = Boolean(entry.double_spend_detected);
        if (inMempool && !doubleSpendDetected) {
          doubleSpendDetected = await isTxDoubleSpent(txid);
        }

        for (const out of matchingOutputs) {
          rawOutputs.push({
            txid,
            outIndex: out.outIndex,
            amountGrains: out.amountGrains,
            confirmations,
            inMempool,
            doubleSpendDetected: inMempool && doubleSpendDetected,
            blockHeight,
          });
        }
      }

      results.set(item.addrHash, aggregateDepositOutputs(item.addrHash, rawOutputs));
    };

    // Execute with bounded concurrency
    let nextIdx = 0;
    const workerCount = Math.min(this.concurrency, dedupedAddresses.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIdx < dedupedAddresses.length) {
        const idx = nextIdx;
        nextIdx += 1;
        await checkOne(dedupedAddresses[idx]);
      }
    });

    await Promise.all(workers);
    return results;
  }

  async getHealth(): Promise<ChainHealthStatus> {
    try {
      const info = await this.getJson<ExplorerInfoResponse>('/api/info');
      return {
        mode: this.mode,
        network: normalizeNetwork(info?.network) ?? this.network,
        reachable: true,
        height: typeof info?.height === 'number' ? info.height : undefined,
        mempoolLen: typeof info?.mempool_len === 'number' ? info.mempool_len : undefined,
        dustFloorGrains: typeof info?.dust_floor === 'number' ? info.dust_floor : undefined,
      };
    } catch (err) {
      return {
        mode: this.mode,
        network: this.network,
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
