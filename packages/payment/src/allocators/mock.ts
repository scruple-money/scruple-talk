import { createHash } from 'node:crypto';
import {
  formatAddressBech32m,
  formatAddressLegacy,
  type AddressAllocator,
  type AllocatedDepositAddress,
  type ScrupleNetwork,
} from '@scruple-talk/shared';

export interface MockAddressAllocatorOptions {
  network?: ScrupleNetwork;
  domainPrefix?: string;
}

/**
 * Deterministic mock address allocator deriving a 32-byte SHA-256 hash from
 * `scruple-talk-mock-v1:<pubkeyHex>` and encoding it as a valid BIP-350 Bech32m
 * Scruple address (`xsl1p...` / `txsl1p...` / `dxsl1p...`).
 */
export class MockAddressAllocator implements AddressAllocator {
  readonly mode = 'mock' as const;
  readonly network: ScrupleNetwork;
  private readonly domainPrefix: string;

  constructor(options: MockAddressAllocatorOptions = {}) {
    this.network = options.network ?? 'devnet';
    this.domainPrefix = options.domainPrefix ?? 'scruple-talk-mock-v1:';
  }

  async allocateAddress(pubkeyHex: string): Promise<AllocatedDepositAddress> {
    const normalizedPubkey = pubkeyHex.trim().toLowerCase();
    const addrHash = createHash('sha256')
      .update(`${this.domainPrefix}${normalizedPubkey}`)
      .digest('hex');

    const address = formatAddressBech32m(this.network, 1, addrHash);
    const legacyAddress = formatAddressLegacy(1, addrHash);
    if (!address || !legacyAddress) {
      throw new Error(`Failed to encode mock Bech32m address for network "${this.network}".`);
    }

    return {
      address,
      legacyAddress,
      addrHash,
      addrVersion: 1,
      network: this.network,
    };
  }
}
