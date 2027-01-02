import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  isNip29ChatroomEvent,
  isNip29MetadataKind,
  isNip29ModerationKind,
  isValidGroupId,
  NOSTR_KINDS,
  type NostrEvent,
  type NostrFilter,
  type WhitelistStore,
} from '@scruple-talk/shared';
import { matchesAnyFilter, validateFilter } from './filters.js';
import { DEFAULT_RELAY_LIMITS, type RelayLimits } from './nip11.js';
import { FORGED_GROUP_METADATA_MESSAGE, Nip29Manager } from './nip29.js';
import {
  DEFAULT_AUTH_WINDOW_SECONDS,
  generateAuthChallenge,
  isValidNostrEventShape,
  verifyAuthEvent,
  verifyEventSignature,
} from './nip42.js';
import { validateNip70Event } from './nip70.js';
import type { SQLiteEventStore } from './store.js';

export const MIN_EVENT_CREATED_AT = 1577836800; // 2020-01-01T00:00:00Z
export const MAX_FUTURE_DRIFT_SECONDS = 900; // 15 minutes

const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;
const CHATROOM_DELETABLE_K_VALUES = new Set<number>([
  NOSTR_KINDS.GROUP_CHAT_MESSAGE,
  NOSTR_KINDS.REACTION,
  NOSTR_KINDS.GROUP_JOIN_REQUEST,
  NOSTR_KINDS.GROUP_LEAVE_REQUEST,
]);

export const REQ_AUTH_REQUIRED_MESSAGE =
  'auth-required: authenticate via NIP-42 to read from this relay';
export const EVENT_AUTH_REQUIRED_MESSAGE =
  'auth-required: authenticate via NIP-42 to publish';
export const WHITELIST_REQUIRED_MESSAGE =
  'restricted: pay 5,000 grains of Scruple to join the whitelist';
export const FORGED_PRESENCE_EVENT_MESSAGE =
  'restricted: relay-managed presence events cannot be published by clients';

export interface RelayConnectionState {
  id: string;
  ws: WebSocket;
  challenge: string;
  authedPubkeys: Set<string>;
  subscriptions: Map<string, NostrFilter[]>;
  connectedAt: number;
  isAlive: boolean;
}

export interface NostrRelayOptions {
  relayPublicUrl: string;
  additionalAllowedRelayUrls?: readonly string[];
  eventStore: SQLiteEventStore;
  whitelistStore: WhitelistStore;
  nip29?: Nip29Manager;
  relaySecretKey?: Uint8Array | string;
  adminPubkeys?: readonly string[];
  wsPaths?: readonly string[];
  authWindowSeconds?: number;
  maxConnections?: number;
  pingIntervalMs?: number;
  limits?: Partial<RelayLimits>;
}

function normalizeUpgradePath(rawUrl: string | undefined): string {
  try {
    const parsed = new URL(rawUrl ?? '/', 'http://localhost');
    const trimmed = parsed.pathname.replace(/\/+$/, '');
    return trimmed === '' ? '/' : trimmed;
  } catch {
    return '/';
  }
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function rawDataByteLength(data: RawData): number {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
  return data.byteLength;
}

/**
 * NIP-59 / NIP-17 recipient privacy isolation:
 * `kind: 1059` gift wraps may ONLY be delivered to connections authenticated
 * as a pubkey listed in the event's `["p", <pubkey>]` tags.
 */
export function canConnectionReceiveEvent(
  event: Pick<NostrEvent, 'kind' | 'tags'>,
  authedPubkeys: ReadonlySet<string>,
): boolean {
  if (event.kind !== NOSTR_KINDS.GIFT_WRAP) {
    return true;
  }
  return event.tags.some(
    (tag) => tag.length >= 2 && tag[0] === 'p' && authedPubkeys.has(tag[1]),
  );
}

/**
 * When a REQ filter queries strictly `kind: 1059` gift wraps, constrain `#p` to
 * the connection's authenticated pubkeys before SQLite `LIMIT` executes so other
 * users' gift wraps never consume result slots or leak existence.
 */
function scopeGiftWrapFiltersForConnection(
  filters: readonly NostrFilter[],
  authedPubkeys: ReadonlySet<string>,
): NostrFilter[] {
  return filters.map((filter) => {
    if (
      filter.kinds &&
      filter.kinds.length === 1 &&
      filter.kinds[0] === NOSTR_KINDS.GIFT_WRAP
    ) {
      const requestedP = filter['#p'];
      const allowedP =
        requestedP === undefined
          ? Array.from(authedPubkeys)
          : requestedP.filter((pk) => authedPubkeys.has(pk));
      return {
        ...filter,
        '#p': allowedP,
      };
    }
    return filter;
  });
}

/**
 * Exclusive Paid Nostr Relay (`NIP-42` + `NIP-70` + `NIP-09` + `NIP-01`).
 *
 * - Attaches to an existing `node:http` server via `noServer: true` upgrade on `/` and `/ws`.
 * - Sends `["AUTH", challenge]` immediately on WebSocket connect.
 * - Strictly gates both `REQ` and `EVENT` behind NIP-42 authentication AND live SQLite whitelist checks.
 * - Enforces mandatory NIP-70 `["-"]` protected tag and `event.pubkey === authedPubkey` on every published event.
 * - Fans out live events ONLY to currently-authenticated AND currently-whitelisted subscribers.
 */
export class NostrRelay {
  private readonly relayPublicUrl: string;
  private readonly additionalAllowedRelayUrls: readonly string[];
  private readonly eventStore: SQLiteEventStore;
  private readonly whitelistStore: WhitelistStore;
  private readonly nip29: Nip29Manager;
  private readonly wsPaths: Set<string>;
  private readonly authWindowSeconds: number;
  private readonly maxConnections: number;
  private readonly limits: RelayLimits;
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<string, RelayConnectionState>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private lastBroadcastOnlineKey = '';

  constructor(options: NostrRelayOptions) {
    this.relayPublicUrl = options.relayPublicUrl;
    this.additionalAllowedRelayUrls = options.additionalAllowedRelayUrls ?? [];
    this.eventStore = options.eventStore;
    this.whitelistStore = options.whitelistStore;
    this.nip29 =
      options.nip29 ??
      new Nip29Manager({
        db: options.eventStore.db,
        eventStore: options.eventStore,
        relaySecretKey: options.relaySecretKey,
        adminPubkeys: options.adminPubkeys,
      });
    this.wsPaths = new Set(
      (options.wsPaths ?? ['/', '/ws']).map((p) => {
        const trimmed = p.replace(/\/+$/, '');
        return trimmed === '' ? '/' : trimmed;
      }),
    );
    this.authWindowSeconds = options.authWindowSeconds ?? DEFAULT_AUTH_WINDOW_SECONDS;
    this.maxConnections = options.maxConnections ?? 1000;
    this.limits = {
      ...DEFAULT_RELAY_LIMITS,
      ...options.limits,
    };

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.limits.max_message_length,
    });

    const pingIntervalMs = options.pingIntervalMs ?? 30_000;
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        this.runKeepalivePing();
      }, pingIntervalMs);
      this.pingTimer.unref();
    }
  }

  get relayPubkey(): string {
    return this.nip29.relayPubkey;
  }

  get adminPubkeys(): readonly string[] {
    return this.nip29.adminPubkeys;
  }

  get nip29Manager(): Nip29Manager {
    return this.nip29;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Return deduplicated 64-hex pubkeys of all currently connected, NIP-42
   * authenticated, and whitelisted members (sorted deterministically).
   */
  getOnlinePubkeys(): string[] {
    const online = new Set<string>();
    for (const conn of this.connections.values()) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      for (const pk of conn.authedPubkeys) {
        if (this.whitelistStore.isWhitelisted(pk)) {
          online.add(pk);
        }
      }
    }
    return Array.from(online).sort();
  }

  private buildPresenceEvent(onlinePubkeys = this.getOnlinePubkeys()): NostrEvent {
    return this.nip29.signPresenceEvent(onlinePubkeys);
  }

  private maybeBroadcastPresence(): void {
    if (this.closed) return;
    const onlinePubkeys = this.getOnlinePubkeys();
    const key = onlinePubkeys.join(',');
    if (key === this.lastBroadcastOnlineKey) return;
    this.lastBroadcastOnlineKey = key;
    const presenceEvent = this.buildPresenceEvent(onlinePubkeys);
    this.broadcastEvent(presenceEvent);
  }

  /**
   * Handle an HTTP `upgrade` event. Returns `true` if the path matched this relay
   * (either upgraded or rejected with 503), or `false` if the upgrade path is unrelated.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const pathname = normalizeUpgradePath(req.url);
    if (!this.wsPaths.has(pathname)) {
      return false;
    }

    if (this.closed || this.connections.size >= this.maxConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onConnection(ws);
    });
    return true;
  }

  /**
   * Convenience helper to attach this relay's `upgrade` handler to an `http.Server`.
   */
  attachToServer(server: HttpServer): void {
    server.on('upgrade', (req, socket, head) => {
      const handled = this.handleUpgrade(req, socket, head);
      if (!handled) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });
  }

  private onConnection(ws: WebSocket): void {
    const conn: RelayConnectionState = {
      id: randomUUID(),
      ws,
      challenge: generateAuthChallenge(),
      authedPubkeys: new Set<string>(),
      subscriptions: new Map<string, NostrFilter[]>(),
      connectedAt: Date.now(),
      isAlive: true,
    };

    this.connections.set(conn.id, conn);

    ws.on('pong', () => {
      conn.isAlive = true;
    });

    ws.on('message', (data: RawData) => {
      conn.isAlive = true;
      this.onMessage(conn, data);
    });

    ws.on('close', () => {
      conn.subscriptions.clear();
      this.connections.delete(conn.id);
      this.maybeBroadcastPresence();
    });

    ws.on('error', () => {
      conn.subscriptions.clear();
      this.connections.delete(conn.id);
      this.maybeBroadcastPresence();
    });

    // Immediately issue NIP-42 challenge upon WebSocket connection
    this.sendJson(conn, ['AUTH', conn.challenge]);
  }

  private onMessage(conn: RelayConnectionState, data: RawData): void {
    if (rawDataByteLength(data) > this.limits.max_message_length) {
      this.sendJson(conn, ['NOTICE', 'error: message exceeds maximum length']);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToUtf8(data));
    } catch {
      this.sendJson(conn, ['NOTICE', 'error: invalid message format']);
      return;
    }

    if (!Array.isArray(parsed) || parsed.length < 2 || typeof parsed[0] !== 'string') {
      this.sendJson(conn, ['NOTICE', 'error: invalid message format']);
      return;
    }

    const verb = parsed[0];
    switch (verb) {
      case 'AUTH':
        this.handleAuth(conn, parsed[1]);
        break;
      case 'REQ':
        this.handleReq(conn, parsed.slice(1));
        break;
      case 'CLOSE':
        this.handleClose(conn, parsed[1]);
        break;
      case 'EVENT':
        this.handleEvent(conn, parsed[1]);
        break;
      default:
        this.sendJson(conn, ['NOTICE', 'error: invalid message format']);
        break;
    }
  }

  private handleAuth(conn: RelayConnectionState, rawEvent: unknown): void {
    const result = verifyAuthEvent(rawEvent, {
      expectedChallenge: conn.challenge,
      expectedRelayUrl: this.relayPublicUrl,
      additionalAllowedRelayUrls: this.additionalAllowedRelayUrls,
      authWindowSeconds: this.authWindowSeconds,
    });

    if (!result.ok) {
      this.sendJson(conn, ['OK', result.eventId, false, result.reason]);
      return;
    }

    conn.authedPubkeys.add(result.pubkey);
    // Auth succeeds even if pubkey is not yet whitelisted so the client can
    // distinguish unauthenticated vs authenticated-not-whitelisted and gain
    // immediate access once payment lands in mempool without re-authenticating.
    this.sendJson(conn, ['OK', result.eventId, true, '']);
    this.maybeBroadcastPresence();
  }

  private handleReq(conn: RelayConnectionState, args: unknown[]): void {
    const subId = args[0];
    if (
      typeof subId !== 'string' ||
      subId.length === 0 ||
      subId.length > this.limits.max_subid_length
    ) {
      this.sendJson(conn, ['NOTICE', 'error: invalid subscription id']);
      return;
    }

    const rawFilters = args.slice(1);
    if (rawFilters.length === 0 || rawFilters.length > this.limits.max_filters) {
      this.sendJson(conn, [
        'CLOSED',
        subId,
        `invalid: REQ must include between 1 and ${this.limits.max_filters} filters`,
      ]);
      return;
    }

    // 1. Forced NIP-42 authentication gate
    if (conn.authedPubkeys.size === 0) {
      this.sendJson(conn, ['AUTH', conn.challenge]);
      this.sendJson(conn, ['CLOSED', subId, REQ_AUTH_REQUIRED_MESSAGE]);
      return;
    }

    // 2. Live SQLite whitelist gate
    if (!this.whitelistStore.hasAnyWhitelisted(conn.authedPubkeys)) {
      this.sendJson(conn, ['CLOSED', subId, WHITELIST_REQUIRED_MESSAGE]);
      return;
    }

    // 3. Per-connection subscription limit (replacing existing subId is allowed)
    if (
      !conn.subscriptions.has(subId) &&
      conn.subscriptions.size >= this.limits.max_subscriptions
    ) {
      this.sendJson(conn, [
        'CLOSED',
        subId,
        `restricted: maximum ${this.limits.max_subscriptions} concurrent subscriptions reached`,
      ]);
      return;
    }

    // 4. Validate all filters
    const validatedFilters: NostrFilter[] = [];
    for (const rawFilter of rawFilters) {
      const check = validateFilter(rawFilter, this.limits.max_limit);
      if (!check.ok) {
        this.sendJson(conn, ['CLOSED', subId, `invalid: ${check.error}`]);
        return;
      }
      validatedFilters.push(check.filter);
    }

    // Broadcast updated presence if this connection just became whitelisted post-auth
    this.maybeBroadcastPresence();

    // 5. Query stored events (enforcing gift-wrap & NIP-29 visibility isolation BEFORE limit), stream EVENT frames, then EOSE
    const scopedFilters = scopeGiftWrapFiltersForConnection(validatedFilters, conn.authedPubkeys);
    const storedRows = this.eventStore.queryRawEventsFiltered(
      scopedFilters,
      (row) => {
        if (row.kind === NOSTR_KINDS.GIFT_WRAP) {
          const ev = JSON.parse(row.raw_json) as NostrEvent;
          return canConnectionReceiveEvent(ev, conn.authedPubkeys);
        }
        if (this.nip29.needsVisibilityCheck(row.kind)) {
          if (row.kind === NOSTR_KINDS.GROUP_CREATE_INVITE) {
            return this.nip29.hasAnyAdmin(conn.authedPubkeys);
          }
          const ev = JSON.parse(row.raw_json) as NostrEvent;
          return this.nip29.canReceiveEvent(ev, conn.authedPubkeys);
        }
        return true;
      },
      this.limits.max_limit,
    );
    const encodedSubId = JSON.stringify(subId);
    for (const row of storedRows) {
      this.sendRaw(conn, `["EVENT",${encodedSubId},${row.raw_json}]`);
    }

    // Synthesize live ephemeral presence snapshot ONLY when explicitly requested by kind
    if (validatedFilters.some((f) => f.kinds?.includes(NOSTR_KINDS.RELAY_PRESENCE))) {
      const presenceEv = this.buildPresenceEvent();
      if (matchesAnyFilter(presenceEv, validatedFilters)) {
        this.sendJson(conn, ['EVENT', subId, presenceEv]);
      }
    }

    this.sendJson(conn, ['EOSE', subId]);

    // 6. Register active subscription for live fanout
    conn.subscriptions.set(subId, validatedFilters);
  }

  private handleClose(conn: RelayConnectionState, subId: unknown): void {
    if (typeof subId !== 'string' || subId.length === 0) {
      this.sendJson(conn, ['NOTICE', 'error: invalid subscription id']);
      return;
    }
    conn.subscriptions.delete(subId);
  }

  /**
   * Returns `true` when a NIP-09 `kind: 5` deletion targets ONLY NIP-29 chatroom
   * events (e.g. a user deleting their own `kind: 9` message or group `kind: 7`
   * reaction from an external NIP-29 client that omits NIP-70 `["-"]`).
   * Rejects exemption if any target in the store is a non-chatroom forum/trade
   * event or if an `a` tag / non-chatroom `k` tag is present.
   */
  private isNip29ChatroomDeletion(event: NostrEvent): boolean {
    if (event.kind !== NOSTR_KINDS.DELETION) return false;

    const hasATag = event.tags.some((t) => Array.isArray(t) && t[0] === 'a');
    if (hasATag) return false;

    const kValues = event.tags
      .filter((t) => Array.isArray(t) && t[0] === 'k' && typeof t[1] === 'string')
      .map((t) => Number.parseInt(t[1].trim(), 10));
    if (kValues.some((k) => !Number.isInteger(k) || !CHATROOM_DELETABLE_K_VALUES.has(k))) {
      return false;
    }

    const targetIds: string[] = [];
    for (const tag of event.tags) {
      if (
        Array.isArray(tag) &&
        tag[0] === 'e' &&
        typeof tag[1] === 'string' &&
        LOWER_HEX_64_RE.test(tag[1])
      ) {
        targetIds.push(tag[1]);
      }
    }

    let foundTargetCount = 0;
    for (const targetId of targetIds) {
      const target = this.eventStore.getEventById(targetId);
      if (!target) continue;
      foundTargetCount += 1;
      const isUserChatroomTarget =
        isNip29ChatroomEvent(target) &&
        !isNip29ModerationKind(target.kind) &&
        !isNip29MetadataKind(target.kind);
      if (!isUserChatroomTarget) {
        return false;
      }
    }

    if (foundTargetCount > 0) {
      return true;
    }

    const hasValidHTag = event.tags.some(
      (t) => Array.isArray(t) && t[0] === 'h' && isValidGroupId(t[1]),
    );
    const hasGroupChatKTag = kValues.includes(NOSTR_KINDS.GROUP_CHAT_MESSAGE);
    return targetIds.length > 0 && (hasValidHTag || hasGroupChatKTag);
  }

  private handleEvent(conn: RelayConnectionState, rawEvent: unknown): void {
    const candidateId =
      rawEvent &&
      typeof rawEvent === 'object' &&
      typeof (rawEvent as { id?: unknown }).id === 'string'
        ? (rawEvent as { id: string }).id
        : '';

    // 1. Structural & payload limits check
    if (!isValidNostrEventShape(rawEvent)) {
      this.sendJson(conn, ['OK', candidateId, false, 'invalid: malformed event']);
      return;
    }

    if (rawEvent.kind === NOSTR_KINDS.AUTH) {
      this.sendJson(conn, [
        'OK',
        rawEvent.id,
        false,
        'invalid: kind 22242 must be sent via AUTH',
      ]);
      return;
    }

    if (rawEvent.tags.length > this.limits.max_event_tags) {
      this.sendJson(conn, [
        'OK',
        rawEvent.id,
        false,
        `invalid: event exceeds maximum ${this.limits.max_event_tags} tags`,
      ]);
      return;
    }

    if (Buffer.byteLength(rawEvent.content, 'utf8') > this.limits.max_content_length) {
      this.sendJson(conn, [
        'OK',
        rawEvent.id,
        false,
        `invalid: event content exceeds maximum ${this.limits.max_content_length} bytes`,
      ]);
      return;
    }

    // 2. Forced NIP-42 authentication gate
    if (conn.authedPubkeys.size === 0) {
      this.sendJson(conn, ['AUTH', conn.challenge]);
      this.sendJson(conn, ['OK', rawEvent.id, false, EVENT_AUTH_REQUIRED_MESSAGE]);
      return;
    }

    // 3. Live SQLite whitelist gate
    if (!this.whitelistStore.hasAnyWhitelisted(conn.authedPubkeys)) {
      this.sendJson(conn, ['OK', rawEvent.id, false, WHITELIST_REQUIRED_MESSAGE]);
      return;
    }

    // 3b. Block client-forged NIP-29 relay-managed metadata (39000–39003) and presence (29029)
    if (isNip29MetadataKind(rawEvent.kind)) {
      this.sendJson(conn, ['OK', rawEvent.id, false, FORGED_GROUP_METADATA_MESSAGE]);
      return;
    }
    if (rawEvent.kind === NOSTR_KINDS.RELAY_PRESENCE) {
      this.sendJson(conn, ['OK', rawEvent.id, false, FORGED_PRESENCE_EVENT_MESSAGE]);
      return;
    }

    // 4 & 5. Mandatory NIP-70 protected tag (optional for NIP-29 chatroom events) + author-only publishing gate
    const nip70 = validateNip70Event(
      rawEvent,
      conn.authedPubkeys,
      (pk) => this.whitelistStore.isWhitelisted(pk),
      { allowUnprotected: this.isNip29ChatroomDeletion(rawEvent) },
    );
    if (!nip70.ok) {
      this.sendJson(conn, ['OK', rawEvent.id, false, nip70.message]);
      return;
    }

    // 6. Cryptographic ID & Schnorr signature verification + timestamp sanity
    if (!verifyEventSignature(rawEvent)) {
      this.sendJson(conn, ['OK', rawEvent.id, false, 'invalid: bad event id or signature']);
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      rawEvent.created_at > nowSec + MAX_FUTURE_DRIFT_SECONDS ||
      rawEvent.created_at < MIN_EVENT_CREATED_AT
    ) {
      this.sendJson(conn, ['OK', rawEvent.id, false, 'invalid: created_at out of allowed range']);
      return;
    }

    // 6b. NIP-29 relay-managed groups validation & moderation engine
    const nip29Result = this.nip29.processEvent(rawEvent);
    if (nip29Result.handled) {
      this.sendJson(conn, ['OK', rawEvent.id, nip29Result.ok, nip29Result.message]);
      if (nip29Result.ok) {
        for (const item of nip29Result.broadcasts) {
          this.broadcastEvent(item.event, {
            extraAllowedPubkeys: item.extraAllowedPubkeys,
            onlyPubkeys: item.onlyPubkeys,
          });
        }
      }
      return;
    }

    // 7. Persist (or handle ephemeral / duplicate / replaceable / addressable / NIP-09 deletion)
    const storeResult = this.eventStore.saveEvent(rawEvent);
    switch (storeResult.status) {
      case 'deleted_tombstone':
        this.sendJson(conn, ['OK', rawEvent.id, false, storeResult.reason]);
        return;
      case 'superseded':
        this.sendJson(conn, ['OK', rawEvent.id, false, storeResult.reason]);
        return;
      case 'duplicate':
        this.sendJson(conn, ['OK', rawEvent.id, true, 'duplicate: already have this event']);
        return;
      case 'ephemeral':
        this.sendJson(conn, ['OK', rawEvent.id, true, '']);
        this.broadcastEvent(rawEvent);
        return;
      case 'stored':
        this.sendJson(conn, ['OK', rawEvent.id, true, '']);
        this.broadcastEvent(rawEvent);
        return;
    }
  }

  /**
   * Fan out an accepted event ONLY to currently-authenticated AND currently-whitelisted
   * subscribers whose active subscription filters match the event and pass visibility checks.
   */
  private broadcastEvent(
    event: NostrEvent,
    options?: {
      extraAllowedPubkeys?: ReadonlySet<string>;
      onlyPubkeys?: ReadonlySet<string>;
    },
  ): void {
    for (const conn of this.connections.values()) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      if (conn.authedPubkeys.size === 0 || conn.subscriptions.size === 0) continue;
      if (!this.whitelistStore.hasAnyWhitelisted(conn.authedPubkeys)) continue;
      if (options?.onlyPubkeys) {
        let allowedRecipient = false;
        for (const pk of conn.authedPubkeys) {
          if (options.onlyPubkeys.has(pk)) {
            allowedRecipient = true;
            break;
          }
        }
        if (!allowedRecipient) continue;
      }
      if (!canConnectionReceiveEvent(event, conn.authedPubkeys)) continue;
      if (!this.nip29.canReceiveEvent(event, conn.authedPubkeys, options?.extraAllowedPubkeys)) {
        continue;
      }

      for (const [subId, filters] of conn.subscriptions.entries()) {
        if (
          event.kind === NOSTR_KINDS.RELAY_PRESENCE &&
          !filters.some((f) => f.kinds?.includes(NOSTR_KINDS.RELAY_PRESENCE))
        ) {
          continue;
        }
        if (matchesAnyFilter(event, filters)) {
          this.sendJson(conn, ['EVENT', subId, event]);
        }
      }
    }
  }

  private runKeepalivePing(): void {
    let pruned = false;
    for (const conn of this.connections.values()) {
      if (conn.ws.readyState !== WebSocket.OPEN) {
        conn.subscriptions.clear();
        this.connections.delete(conn.id);
        pruned = true;
        continue;
      }
      if (!conn.isAlive) {
        conn.subscriptions.clear();
        this.connections.delete(conn.id);
        conn.ws.terminate();
        pruned = true;
        continue;
      }
      conn.isAlive = false;
      try {
        conn.ws.ping();
      } catch {
        conn.subscriptions.clear();
        this.connections.delete(conn.id);
        conn.ws.terminate();
        pruned = true;
      }
    }
    if (pruned) {
      this.maybeBroadcastPresence();
    }
  }

  private sendRaw(conn: RelayConnectionState, payload: string): void {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(payload);
    }
  }

  private sendJson(conn: RelayConnectionState, payload: unknown): void {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify(payload));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    for (const conn of this.connections.values()) {
      conn.subscriptions.clear();
      if (
        conn.ws.readyState === WebSocket.OPEN ||
        conn.ws.readyState === WebSocket.CONNECTING
      ) {
        conn.ws.close(1001, 'Relay shutting down');
      }
    }
    this.connections.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
