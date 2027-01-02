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
import { Nip29Manager } from './nip29.js';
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
  isNip70ProtectedTagOptional,
  PROTECTED_AUTHOR_MISMATCH_MESSAGE,
  PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
  PROTECTED_TAG_REQUIRED_MESSAGE,
  validateNip70Event,
  type Nip70ValidationResult,
  type ValidateNip70Options,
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
  ADMIN_ONLY_MODERATION_MESSAGE,
  BANNED_FROM_GROUP_MESSAGE,
  CANNOT_DELETE_MODERATION_EVENT_MESSAGE,
  CANNOT_REMOVE_ADMIN_MESSAGE,
  FORGED_GROUP_METADATA_MESSAGE,
  GROUP_ALREADY_EXISTS_MESSAGE,
  GROUP_ID_INVALID_MESSAGE,
  GROUP_NOT_FOUND_MESSAGE,
  MEMBERSHIP_REQUIRED_MESSAGE,
  MULTIPLE_H_TAGS_MESSAGE,
  Nip29Manager,
  RELAY_NIP29_SECRET_KEY_KV_KEY,
  type Nip29BroadcastItem,
  type Nip29EventResult,
  type Nip29GroupRecord,
  type Nip29ManagerOptions,
} from './nip29.js';

export {
  compileFilterToSql,
  matchesAnyFilter,
  matchesFilter,
  validateFilter,
  type CompileFilterOptions,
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
  FORGED_PRESENCE_EVENT_MESSAGE,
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
  relaySecretKey?: Uint8Array | string;
  adminPubkeys?: readonly string[];
}

export interface RelayModule {
  relay: NostrRelay;
  nip29: Nip29Manager;
  relayPubkey: string;
  adminPubkeys: readonly string[];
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
  const nip29 = new Nip29Manager({
    db: config.db,
    eventStore,
    relaySecretKey: config.relaySecretKey,
    adminPubkeys: config.adminPubkeys,
  });

  const relay = new NostrRelay({
    relayPublicUrl: config.relayPublicUrl,
    additionalAllowedRelayUrls: config.additionalAllowedRelayUrls,
    eventStore,
    whitelistStore,
    nip29,
    wsPaths,
    authWindowSeconds: config.authWindowSeconds,
    maxConnections: config.maxConnections,
    pingIntervalMs: config.pingIntervalMs,
    limits,
  });

  const configuredNip11Pubkey = config.nip11?.pubkey?.trim();
  const nip11Handler = createNip11Handler({
    ...config.nip11,
    pubkey: configuredNip11Pubkey || nip29.relayPubkey,
    limits,
    paths: wsPaths,
  });

  return {
    relay,
    nip29,
    relayPubkey: nip29.relayPubkey,
    adminPubkeys: nip29.adminPubkeys,
    eventStore,
    whitelistStore,
    nip11Handler,
    handleUpgrade: (req, socket, head) => relay.handleUpgrade(req, socket, head),
    attachToServer: (server) => relay.attachToServer(server),
    close: () => relay.close(),
  };
}
