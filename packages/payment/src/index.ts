import {
  DEFAULT_FORUM_CATEGORIES,
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  DEFAULT_PROFILE_RELAYS,
  normalizePubkey,
  type AddressAllocator,
  type ForumCategory,
  type HttpHandler,
  type PaymentBackend,
  type PaymentBackendMode,
  type ScrupleNetwork,
} from '@scruple-talk/shared';
import type { DatabaseSync } from '@scruple-talk/shared/db';
import { createPaymentBackend } from './backends/index.js';
import { createEcashRedeemerFromEnv, type EcashRedeemer } from './ecash.js';
import { PaymentPoller } from './poller.js';
import { createPaymentRouter, type PaymentRouterOptions } from './router.js';
import { PaymentService, type WhitelistEvent } from './service.js';
import { PaymentStore } from './store.js';

export {
  PaymentStore,
  type InvoiceRecord,
  type CreateInvoiceInput,
  type UpdateInvoiceProgressInput,
  type MarkInvoicePaidInput,
  type MarkInvoicePaidResult,
  type PoolStats,
  type EcashPaymentRecord,
  type RecordEcashPaymentInput,
  type RecordEcashPaymentResult,
  type TradeAttestationRecord,
  type UpsertTradeAttestationInput,
  type RecordTradeAttestationResult,
} from './store.js';

export {
  CliEcashRedeemer,
  MockEcashRedeemer,
  EcashRedemptionError,
  createEcashRedeemerFromEnv,
  isAllowedMintUrl,
  DEFAULT_MAINNET_MINT_URL,
  DEFAULT_ACCEPTED_ECASH_NETWORKS,
  type EcashRedeemer,
  type EcashRedemptionResult,
  type TrustedEcashMint,
  type CliEcashRedeemerOptions,
  type MockEcashRedeemerOptions,
  type EcashCliExecFn,
  type EcashFetchFn,
  type CreateEcashRedeemerOptions,
} from './ecash.js';

export {
  createAddressAllocator,
  PoolAddressAllocator,
  AddressPoolExhaustedError,
  CliWalletAddressAllocator,
  parseCliWalletOutput,
  MockAddressAllocator,
  type CreateAddressAllocatorOptions,
  type PoolImportResult,
  type PoolAddressAllocatorOptions,
  type CliExecFn,
  type CliWalletAddressAllocatorOptions,
  type MockAddressAllocatorOptions,
} from './allocators/index.js';

export {
  createPaymentBackend,
  aggregateDepositOutputs,
  createEmptyDepositResult,
  ScrupleRpcPaymentBackend,
  ScrupleExplorerPaymentBackend,
  MockPaymentBackend,
  type CreatePaymentBackendOptions,
  type ScrupleRpcBackendOptions,
  type ScrupleExplorerBackendOptions,
  type MockPaymentBackendOptions,
} from './backends/index.js';

export {
  PaymentService,
  PaymentError,
  toInvoiceDTO,
  toEcashPaymentDTO,
  type PaymentServiceOptions,
  type WhitelistEvent,
  type ProcessedInvoiceUpdate,
} from './service.js';

export {
  PaymentPoller,
  type PaymentPollerOptions,
  type PollCycleResult,
} from './poller.js';

export { createPaymentRouter, type PaymentRouterOptions } from './router.js';

export interface CreatePaymentModuleOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  relayUrl?: string;
  requiredGrains?: number | bigint;
  pollIntervalMs?: number;
  statusCheckDebounceMs?: number;
  corsOrigin?: string;
  categories?: readonly ForumCategory[];
  profileRelays?: readonly string[];
  /** Base URL (absolute or relative) of the Blossom media server, if enabled. */
  blossomUrl?: string;
  /** Maximum accepted Blossom upload size in bytes. */
  blossomUploadMaxBytes?: number;
  /** Relay admin pubkeys (npub1... or 64-char hex), exposed via GET /api/config. */
  adminPubkeys?: readonly string[];
  /** Relay's 64-char lowercase hex NIP-29 signing pubkey, exposed via GET /api/config. */
  relayPubkey?: string;
  network?: ScrupleNetwork;
  backendMode?: PaymentBackendMode;
  backend?: PaymentBackend;
  ecashRedeemer?: EcashRedeemer | null;
  allocator?: AddressAllocator;
  devSimulateEnabled?: boolean;
  seedPubkeys?: string[];
  invoiceRateLimit?: PaymentRouterOptions['invoiceRateLimit'];
  onWhitelist?: (event: WhitelistEvent) => void;
  onError?: (error: unknown) => void;
}

export interface PaymentModule {
  store: PaymentStore;
  backend: PaymentBackend;
  service: PaymentService;
  poller: PaymentPoller;
  router: HttpHandler;
  devSimulateEnabled: boolean;
  start(): void;
  stop(): void;
}

function parseBooleanFlag(raw?: string): boolean | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return null;
}

function parseCommaList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Determine whether `POST /api/dev/simulate-payment` should be enabled.
 * Strictly disabled whenever `backend.mode !== 'mock'`, `backend.simulateDeposit`
 * is missing, or `NODE_ENV === 'production'`.
 */
export function resolveDevSimulateEnabled(
  backend: PaymentBackend,
  explicit?: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (backend.mode !== 'mock' || typeof backend.simulateDeposit !== 'function') {
    return false;
  }
  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  if (nodeEnv === 'production') {
    return false;
  }
  if (explicit !== undefined) {
    return explicit;
  }
  const envFlag = parseBooleanFlag(
    env.ENABLE_DEV_PAYMENT_SIMULATOR ?? env.ENABLE_DEV_SIMULATE,
  );
  return envFlag ?? true;
}

/**
 * High-level composition factory for `packages/server` wiring SQLite store,
 * address allocator, chain backend, payment service, mempool poller, and `/api/*` router.
 */
export function createPaymentModule(options: CreatePaymentModuleOptions): PaymentModule {
  const env = options.env ?? process.env;
  const store = new PaymentStore(options.db);

  const backend =
    options.backend ??
    createPaymentBackend({
      store,
      mode: options.backendMode,
      network: options.network,
      allocator: options.allocator,
      env,
    });

  const requiredGrains =
    options.requiredGrains ??
    parsePositiveInt(env.SCRUPLE_MIN_PAYMENT_GRAINS, DEFAULT_MIN_PAYMENT_GRAINS_NUMBER);

  const pollIntervalMs =
    options.pollIntervalMs ?? parsePositiveInt(env.SCRUPLE_POLL_INTERVAL_MS, 5_000);

  const relayUrl = options.relayUrl ?? env.RELAY_PUBLIC_URL?.trim() ?? 'ws://localhost:3001';
  const corsOrigin = options.corsOrigin ?? env.CORS_ORIGIN?.trim() ?? '*';

  const envProfileRelays = parseCommaList(env.PROFILE_RELAYS);
  const profileRelays =
    options.profileRelays ??
    (envProfileRelays.length > 0 ? envProfileRelays : DEFAULT_PROFILE_RELAYS);

  const seedPubkeys = options.seedPubkeys ?? parseCommaList(env.WHITELIST_SEED_PUBKEYS);
  if (seedPubkeys.length > 0) {
    store.seedPubkeys(seedPubkeys);
  }

  const ecashRedeemer =
    options.ecashRedeemer !== undefined
      ? options.ecashRedeemer
      : createEcashRedeemerFromEnv({ env, backendMode: backend.mode });

  const service = new PaymentService({
    store,
    backend,
    ecashRedeemer,
    requiredGrains,
    statusCheckDebounceMs: options.statusCheckDebounceMs,
    onWhitelist: options.onWhitelist,
  });

  const poller = new PaymentPoller({
    store,
    service,
    intervalMs: pollIntervalMs,
    onError: options.onError,
  });

  const devSimulateEnabled = resolveDevSimulateEnabled(
    backend,
    options.devSimulateEnabled,
    env,
  );

  const rawAdminPubkeys =
    options.adminPubkeys ?? [
      ...parseCommaList(env.ADMIN_NPUBS),
      ...parseCommaList(env.ADMIN_PUBKEYS),
    ];
  const adminPubkeys = Array.from(
    new Set(
      rawAdminPubkeys
        .map((pk) => normalizePubkey(pk))
        .filter((pk): pk is string => Boolean(pk)),
    ),
  );

  const router = createPaymentRouter({
    service,
    relayUrl,
    devSimulateEnabled,
    corsOrigin,
    categories: options.categories ?? DEFAULT_FORUM_CATEGORIES,
    profileRelays,
    blossomUrl: options.blossomUrl,
    blossomUploadMaxBytes: options.blossomUploadMaxBytes,
    adminPubkeys,
    relayPubkey: options.relayPubkey ?? '',
    invoiceRateLimit: options.invoiceRateLimit,
  });

  return {
    store,
    backend,
    service,
    poller,
    router,
    devSimulateEnabled,
    start() {
      poller.start();
    },
    stop() {
      poller.stop();
    },
  };
}
