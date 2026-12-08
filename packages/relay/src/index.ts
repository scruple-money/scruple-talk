import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import type { HttpHandler, WhitelistStore } from '@scruple-talk/shared';
import {
  createNip11Handler,
  DEFAULT_RELAY_LIMITS,
  type Nip11Options,
  type RelayLimits,
} from './nip11.js';
import { NostrRelay } from './relay.js';
import { SQLiteEventStore } from './store.js';
import { SQLiteWhitelistStore } from './whitelist.js';

export {
  DEFAULT_AUTH_WINDOW_SECONDS,
  generateAuthChallenge,
  isValidNostrEventShape,
  normalizeRelayUrl,
  timingSafeStringEqual,
  verifyAuthEvent,
  verifyEventSignature,
  type AuthVerificationResult,
  type VerifyAuthOptions,
} from './nip42.js';

export {
  PROTECTED_AUTHOR_MISMATCH_MESSAGE,
  PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
  PROTECTED_TAG_REQUIRED_MESSAGE,
  validateNip70Event,
  type Nip70ValidationResult,
} from './nip70.js';

export {
  buildNip11Document,
  createNip11Handler,
  DEFAULT_RELAY_LIMITS,
  SUPPORTED_NIPS,
  type Nip11Document,
  type Nip11FeeEntry,
  type Nip11Options,
  type RelayLimits,
} from './nip11.js';

export {
  SQLiteWhitelistStore,
  type AddWhitelistOptions,
} from './whitelist.js';

export {
  compileFilterToSql,
  matchesAnyFilter,
  matchesFilter,
  validateFilter,
  type CompiledSqlQuery,
  type FilterValidationResult,
} from './filters.js';

export {
  extractDTag,
  isAddressableKind,
  isEphemeralKind,
  isReplaceableKind,
  SQLiteEventStore,
  type StoreEventResult,
} from './store.js';

export {
  EVENT_AUTH_REQUIRED_MESSAGE,
  MAX_FUTURE_DRIFT_SECONDS,
  MIN_EVENT_CREATED_AT,
  NostrRelay,
  REQ_AUTH_REQUIRED_MESSAGE,
  WHITELIST_REQUIRED_MESSAGE,
  type NostrRelayOptions,
  type RelayConnectionState,
} from './relay.js';

export {
  startStandaloneRelay,
  type StandaloneRelayInstance,
  type StandaloneRelayOptions,
} from './standalone.js';

export interface RelayModuleConfig {
  db: DatabaseSync;
  relayPublicUrl: string;
  additionalAllowedRelayUrls?: readonly string[];
  wsPaths?: readonly string[];
  authWindowSeconds?: number;
  maxConnections?: number;
  pingIntervalMs?: number;
  limits?: Partial<RelayLimits>;
  nip11?: Omit<Nip11Options, 'limits' | 'paths'>;
  whitelistStore?: WhitelistStore;
  eventStore?: SQLiteEventStore;
}

export interface RelayModule {
  relay: NostrRelay;
  eventStore: SQLiteEventStore;
  whitelistStore: WhitelistStore;
  nip11Handler: HttpHandler;
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  attachToServer: (server: HttpServer) => void;
  close: () => Promise<void>;
}

/**
 * Factory creating a complete exclusive Nostr relay module wired to a shared
 * SQLite database (`node:sqlite` `DatabaseSync`), ready to be mounted in
 * `packages/server` alongside `@scruple-talk/payment`.
 */
export function createRelayModule(config: RelayModuleConfig): RelayModule {
  const limits: RelayLimits = {
    ...DEFAULT_RELAY_LIMITS,
    ...config.limits,
  };
  const wsPaths = config.wsPaths ?? ['/', '/ws'];
  const eventStore = config.eventStore ?? new SQLiteEventStore(config.db);
  const whitelistStore = config.whitelistStore ?? new SQLiteWhitelistStore(config.db);

  const relay = new NostrRelay({
    relayPublicUrl: config.relayPublicUrl,
    additionalAllowedRelayUrls: config.additionalAllowedRelayUrls,
    eventStore,
    whitelistStore,
    wsPaths,
    authWindowSeconds: config.authWindowSeconds,
    maxConnections: config.maxConnections,
    pingIntervalMs: config.pingIntervalMs,
    limits,
  });

  const nip11Handler = createNip11Handler({
    ...config.nip11,
    limits,
    paths: wsPaths,
  });

  return {
    relay,
    eventStore,
    whitelistStore,
    nip11Handler,
    handleUpgrade: (req, socket, head) => relay.handleUpgrade(req, socket, head),
    attachToServer: (server) => relay.attachToServer(server),
    close: () => relay.close(),
  };
}
