import { readFileSync } from 'node:fs';
import {
  normalizeScrupleAddress,
  type AddressAllocator,
  type AllocatedDepositAddress,
  type ScrupleNetwork,
} from '@scruple-talk/shared';
import type { PaymentStore } from '../store.js';

export class AddressPoolExhaustedError extends Error {
  readonly code = 'pool_exhausted';

  constructor(network: ScrupleNetwork) {
    super(`Deposit address pool for network "${network}" is exhausted.`);
    this.name = 'AddressPoolExhaustedError';
  }
}

export interface PoolImportResult {
  inserted: number;
  skipped: number;
  rejected: Array<{ line: number; value: string; reason: string }>;
}

export interface PoolAddressAllocatorOptions {
  store: PaymentStore;
  network: ScrupleNetwork;
  filePath?: string;
  addresses?: string[];
}

/**
 * Extract a candidate address from a pool file line.
 * Supports plain addresses (`xsl1p...` / `xsl1:<64-hex>`), lines with `#` comments,
 * and `scruple wallet list` format (`[0] xsl1:<64-hex>` or `[0] xsl1p...`).
 */
function extractAddressCandidate(rawLine: string): string | null {
  const withoutComment = rawLine.replace(/#.*$/, '').trim();
  if (!withoutComment) return null;

  const listMatch = withoutComment.match(/^\[\d+\]\s+(\S+)/);
  if (listMatch) {
    return listMatch[1].trim();
  }

  return withoutComment.split(/\s+/)[0] ?? null;
}

export class PoolAddressAllocator implements AddressAllocator {
  readonly mode = 'pool' as const;
  readonly network: ScrupleNetwork;
  private readonly store: PaymentStore;

  constructor(options: PoolAddressAllocatorOptions) {
    this.store = options.store;
    this.network = options.network;

    if (options.filePath) {
      this.loadFromFile(options.filePath);
    }
    if (options.addresses && options.addresses.length > 0) {
      this.loadFromLines(options.addresses);
    }
  }

  loadFromFile(filePath: string): PoolImportResult {
    const content = readFileSync(filePath, 'utf8');
    return this.loadFromLines(content.split(/\r?\n/));
  }

  loadFromLines(lines: string[]): PoolImportResult {
    const valid: AllocatedDepositAddress[] = [];
    const rejected: Array<{ line: number; value: string; reason: string }> = [];

    for (let i = 0; i < lines.length; i += 1) {
      const candidate = extractAddressCandidate(lines[i]);
      if (!candidate) continue;

      const normalized = normalizeScrupleAddress(candidate, this.network);
      if (!normalized) {
        rejected.push({
          line: i + 1,
          value: candidate,
          reason: `Invalid Scruple address or network mismatch (expected ${this.network}).`,
        });
        continue;
      }

      valid.push({
        address: normalized.address,
        legacyAddress: normalized.legacyAddress,
        addrHash: normalized.addrHash,
        addrVersion: normalized.addrVersion,
        network: normalized.network,
      });
    }

    const { inserted, skipped } = this.store.importPoolAddresses(valid);
    return { inserted, skipped, rejected };
  }

  async allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress> {
    const claimed = this.store.claimPoolAddress(pubkeyHex, this.network);
    if (!claimed) {
      throw new AddressPoolExhaustedError(this.network);
    }
    return claimed;
  }
}
