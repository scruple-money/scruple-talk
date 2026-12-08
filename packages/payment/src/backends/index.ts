import {
  normalizeNetwork,
  type AddressAllocator,
  type PaymentBackend,
  type PaymentBackendMode,
  type ScrupleNetwork,
} from '@scruple-talk/shared';
import { createAddressAllocator } from '../allocators/index.js';
import type { PaymentStore } from '../store.js';
import { ScrupleExplorerPaymentBackend } from './explorer.js';
import { MockPaymentBackend } from './mock.js';
import { ScrupleRpcPaymentBackend } from './rpc.js';

export { aggregateDepositOutputs, createEmptyDepositResult } from './aggregate.js';
export { ScrupleRpcPaymentBackend, type ScrupleRpcBackendOptions } from './rpc.js';
export { ScrupleExplorerPaymentBackend, type ScrupleExplorerBackendOptions } from './explorer.js';
export { MockPaymentBackend, type MockPaymentBackendOptions } from './mock.js';

export interface CreatePaymentBackendOptions {
  store?: PaymentStore;
  mode?: PaymentBackendMode;
  network?: ScrupleNetwork;
  allocator?: AddressAllocator;
  rpcUrl?: string;
  cookie?: string;
  cookieFile?: string;
  dataDir?: string;
  explorerUrl?: string;
  env?: Record<string, string | undefined>;
}

function parseBackendMode(raw?: string): PaymentBackendMode | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'rpc' || v === 'explorer' || v === 'mock') {
    return v;
  }
  return null;
}

/**
 * Factory selecting `rpc` | `explorer` | `mock` backend from options or environment.
 */
export function createPaymentBackend(options: CreatePaymentBackendOptions = {}): PaymentBackend {
  const env = options.env ?? process.env;
  const mode: PaymentBackendMode =
    options.mode ?? parseBackendMode(env.SCRUPLE_PAYMENT_BACKEND) ?? 'mock';

  const network: ScrupleNetwork =
    options.network ??
    normalizeNetwork(env.SCRUPLE_NETWORK) ??
    (mode === 'mock' ? 'devnet' : 'mainnet');

  const allocator =
    options.allocator ??
    createAddressAllocator({
      store: options.store,
      network,
      env,
    });

  if (mode === 'rpc') {
    return new ScrupleRpcPaymentBackend({
      network,
      allocator,
      rpcUrl: options.rpcUrl ?? env.SCRUPLE_RPC_URL,
      cookie: options.cookie ?? env.SCRUPLE_COOKIE,
      cookieFile: options.cookieFile ?? env.SCRUPLE_COOKIE_FILE,
      dataDir: options.dataDir ?? env.SCRUPLE_DATA_DIR,
    });
  }

  if (mode === 'explorer') {
    return new ScrupleExplorerPaymentBackend({
      network,
      allocator,
      explorerUrl: options.explorerUrl ?? env.SCRUPLE_EXPLORER_URL,
    });
  }

  return new MockPaymentBackend({
    network,
    allocator,
  });
}
