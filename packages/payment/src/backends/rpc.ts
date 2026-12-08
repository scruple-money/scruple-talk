import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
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

export interface ScrupleRpcBackendOptions {
  rpcUrl?: string;
  network?: ScrupleNetwork;
  allocator: AddressAllocator;
  /** Explicit 64-hex cookie override (highest precedence). */
  cookie?: string;
  /** Path to node `.cookie` file (re-read dynamically on each call / 401). */
  cookieFile?: string;
  /** Alternative to `cookieFile`: reads `<dataDir>/.cookie`. */
  dataDir?: string;
  timeoutMs?: number;
}

interface RpcEnvelope<T> {
  ok: boolean;
  result?: T;
  error?: string;
}

interface RpcInfoResult {
  network?: string;
  height?: number;
  mempool_len?: number;
  dust_floor?: number;
}

interface RpcWalletOutput {
  out_index: number;
  addr_hash: string;
  amount: number | string;
}

interface RpcAddressHistoryEntry {
  txid: string;
  direction?: string;
  amount?: number | string;
  confirmations?: number;
  block_height?: number | null;
  double_spend_detected?: boolean;
  wallet_outputs?: RpcWalletOutput[];
}

interface RpcDsProofEntry {
  outpoint?: unknown;
  original_txid?: string;
  conflicting_txid?: string;
}

class RpcHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RpcHttpError';
    this.statusCode = statusCode;
  }
}

const MAX_SEEN_BATCH = 1000;

export class ScrupleRpcPaymentBackend implements PaymentBackend {
  readonly mode = 'rpc' as const;
  readonly network: ScrupleNetwork;

  private readonly rpcUrl: string;
  private readonly allocator: AddressAllocator;
  private readonly explicitCookie?: string;
  private readonly cookieFilePath?: string;
  private readonly timeoutMs: number;

  constructor(options: ScrupleRpcBackendOptions) {
    this.network = options.network ?? 'mainnet';
    this.rpcUrl =
      options.rpcUrl?.trim() ||
      (this.network === 'testnet' ? 'http://127.0.0.1:28332' : 'http://127.0.0.1:18332');
    this.allocator = options.allocator;
    this.explicitCookie = options.cookie?.trim() || undefined;
    this.cookieFilePath =
      options.cookieFile?.trim() ||
      (options.dataDir?.trim() ? join(options.dataDir.trim(), '.cookie') : undefined);
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private readCookie(): string | undefined {
    if (this.explicitCookie) {
      return this.explicitCookie;
    }
    if (!this.cookieFilePath) {
      return undefined;
    }
    try {
      const token = readFileSync(this.cookieFilePath, 'utf8').trim();
      return token || undefined;
    } catch {
      return undefined;
    }
  }

  private postRaw(payload: Buffer, cookie?: string): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
      const url = new URL(this.rpcUrl);
      const isHttps = url.protocol === 'https:';
      const requester = isHttps ? httpsRequest : httpRequest;

      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Content-Length': payload.byteLength,
        Accept: 'application/json',
      };
      if (cookie) {
        headers['X-Scruple-Cookie'] = cookie;
      }

      const req = requester(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number(url.port) : isHttps ? 443 : 80,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Scruple RPC request timed out after ${this.timeoutMs}ms`));
      });
      req.on('error', reject);

      req.write(payload);
      req.end();
    });
  }

  /**
   * Call Scruple Node's custom JSON-RPC (`{ method, params }` with explicit `Content-Length`
   * and dynamic `.cookie` authentication via `X-Scruple-Cookie`).
   */
  async rpcCall<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const payload = Buffer.from(JSON.stringify({ method, params }), 'utf8');

    let cookie = this.readCookie();
    let response = await this.postRaw(payload, cookie);

    // Retry once on 401/403 after re-reading `.cookie` (handles node restarts)
    if (
      (response.statusCode === 401 || response.statusCode === 403) &&
      !this.explicitCookie &&
      this.cookieFilePath
    ) {
      cookie = this.readCookie();
      response = await this.postRaw(payload, cookie);
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new RpcHttpError(
        response.statusCode,
        `Scruple RPC "${method}" failed with HTTP ${response.statusCode}: ${response.body.slice(0, 200)}`,
      );
    }

    let parsed: RpcEnvelope<T>;
    try {
      parsed = JSON.parse(response.body) as RpcEnvelope<T>;
    } catch {
      throw new Error(`Scruple RPC "${method}" returned invalid JSON.`);
    }

    if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
      throw new Error(`Scruple RPC "${method}" error: ${parsed?.error ?? 'unknown error'}`);
    }

    return parsed.result as T;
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

    const uniqueHashes: string[] = [];
    const requestedSet = new Set<string>();
    for (const item of addresses) {
      const hash = item.addrHash.trim().toLowerCase();
      if (!requestedSet.has(hash)) {
        requestedSet.add(hash);
        uniqueHashes.push(hash);
        results.set(hash, createEmptyDepositResult(hash));
      }
    }

    // Stage 1: O(1) `seen_addresses` pre-filter in chunks of up to 1,000
    const seenHashes: string[] = [];
    for (let i = 0; i < uniqueHashes.length; i += MAX_SEEN_BATCH) {
      const chunk = uniqueHashes.slice(i, i + MAX_SEEN_BATCH);
      const seen = await this.rpcCall<string[]>('seen_addresses', { addr_hashes: chunk });
      if (Array.isArray(seen)) {
        for (const h of seen) {
          if (typeof h === 'string') {
            const norm = h.trim().toLowerCase();
            if (requestedSet.has(norm)) {
              seenHashes.push(norm);
            }
          }
        }
      }
    }

    if (seenHashes.length === 0) {
      return results;
    }

    // Stage 2: Fetch mempool + confirmed `address_history` and active `dsproofs` in parallel
    const [historyEntries, dsproofEntries] = await Promise.all([
      this.rpcCall<RpcAddressHistoryEntry[]>('address_history', {
        addr_hashes: seenHashes,
        include_mempool: true,
        limit: 100,
      }),
      this.rpcCall<RpcDsProofEntry[]>('dsproofs', {}).catch(() => [] as RpcDsProofEntry[]),
    ]);

    const dsproofTxids = new Set<string>();
    if (Array.isArray(dsproofEntries)) {
      for (const proof of dsproofEntries) {
        if (typeof proof?.original_txid === 'string' && proof.original_txid) {
          dsproofTxids.add(proof.original_txid.toLowerCase());
        }
        if (typeof proof?.conflicting_txid === 'string' && proof.conflicting_txid) {
          dsproofTxids.add(proof.conflicting_txid.toLowerCase());
        }
      }
    }

    const outputsByHash = new Map<string, DetectedTxOutput[]>();
    for (const hash of seenHashes) {
      outputsByHash.set(hash, []);
    }

    if (Array.isArray(historyEntries)) {
      for (const entry of historyEntries) {
        if (!entry || typeof entry.txid !== 'string') continue;
        const txid = entry.txid.toLowerCase();
        const confirmations = Math.max(0, Number(entry.confirmations ?? 0));
        const inMempool = confirmations === 0;
        const blockHeight =
          entry.block_height === null || entry.block_height === undefined
            ? null
            : Number(entry.block_height);
        const doubleSpendDetected =
          inMempool && (dsproofTxids.has(txid) || Boolean(entry.double_spend_detected));

        if (Array.isArray(entry.wallet_outputs)) {
          for (const out of entry.wallet_outputs) {
            if (!out || typeof out.addr_hash !== 'string') continue;
            const targetHash = out.addr_hash.toLowerCase();
            const bucket = outputsByHash.get(targetHash);
            if (!bucket) continue;
            const amountGrains = BigInt(out.amount);
            if (amountGrains <= 0n) continue;
            bucket.push({
              txid,
              outIndex: Number(out.out_index ?? 0),
              amountGrains,
              confirmations,
              inMempool,
              doubleSpendDetected,
              blockHeight,
            });
          }
        }
      }
    }

    for (const [hash, outputs] of outputsByHash.entries()) {
      results.set(hash, aggregateDepositOutputs(hash, outputs));
    }

    return results;
  }

  async getHealth(): Promise<ChainHealthStatus> {
    try {
      const info = await this.rpcCall<RpcInfoResult>('info', {});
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
