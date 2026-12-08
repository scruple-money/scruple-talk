import type { AddressAllocator, AddressAllocatorMode, ScrupleNetwork } from '@scruple-talk/shared';
import type { PaymentStore } from '../store.js';
import { CliWalletAddressAllocator } from './cli-wallet.js';
import { MockAddressAllocator } from './mock.js';
import { PoolAddressAllocator } from './pool.js';

export {
  PoolAddressAllocator,
  AddressPoolExhaustedError,
  type PoolImportResult,
  type PoolAddressAllocatorOptions,
} from './pool.js';
export {
  CliWalletAddressAllocator,
  parseCliWalletOutput,
  type CliExecFn,
  type CliWalletAddressAllocatorOptions,
} from './cli-wallet.js';
export { MockAddressAllocator, type MockAddressAllocatorOptions } from './mock.js';

export interface CreateAddressAllocatorOptions {
  store?: PaymentStore;
  network: ScrupleNetwork;
  mode?: AddressAllocatorMode | 'auto';
  poolFile?: string;
  walletPath?: string;
  scrupleBin?: string;
  passphrase?: string;
  env?: Record<string, string | undefined>;
}

function parseAllocatorMode(raw?: string): AddressAllocatorMode | 'auto' | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'pool' || v === 'cli-wallet' || v === 'mock' || v === 'auto') {
    return v;
  }
  return null;
}

/**
 * Factory selecting `pool` > `cli-wallet` > `mock` based on explicit options
 * or environment variables (`SCRUPLE_ADDRESS_ALLOCATOR` / `SCRUPLE_ALLOCATOR`,
 * `SCRUPLE_ADDRESS_POOL_FILE`, `SCRUPLE_WALLET_PATH`).
 */
export function createAddressAllocator(options: CreateAddressAllocatorOptions): AddressAllocator {
  const env = options.env ?? process.env;
  const poolFile = options.poolFile ?? env.SCRUPLE_ADDRESS_POOL_FILE?.trim() ?? '';
  const walletPath = options.walletPath ?? env.SCRUPLE_WALLET_PATH?.trim() ?? '';
  const scrupleBin = options.scrupleBin ?? env.SCRUPLE_BIN?.trim() ?? 'scruple';
  const passphrase = options.passphrase ?? env.SCRUPLE_PASSPHRASE;

  const explicitMode =
    options.mode ??
    parseAllocatorMode(env.SCRUPLE_ADDRESS_ALLOCATOR ?? env.SCRUPLE_ALLOCATOR) ??
    'auto';

  let resolvedMode: AddressAllocatorMode;
  if (explicitMode === 'auto') {
    if (poolFile) {
      resolvedMode = 'pool';
    } else if (walletPath) {
      resolvedMode = 'cli-wallet';
    } else {
      resolvedMode = 'mock';
    }
  } else {
    resolvedMode = explicitMode;
  }

  if (resolvedMode === 'pool') {
    if (!options.store) {
      throw new Error('Pool address allocator requires a PaymentStore instance.');
    }
    return new PoolAddressAllocator({
      store: options.store,
      network: options.network,
      filePath: poolFile || undefined,
    });
  }

  if (resolvedMode === 'cli-wallet') {
    if (!walletPath) {
      throw new Error('CLI wallet address allocator requires SCRUPLE_WALLET_PATH.');
    }
    return new CliWalletAddressAllocator({
      walletPath,
      network: options.network,
      scrupleBin,
      passphrase,
    });
  }

  return new MockAddressAllocator({ network: options.network });
}
