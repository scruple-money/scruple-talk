import {
  buildAuthTemplate,
  isNip29ChatroomEvent,
  normalizeRelayUrl,
  type NostrEvent,
  type NostrFilter,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import { signProtectedEvent, type NostrSigner } from './signer';

export type RelayConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'authenticated'
  | 'restricted'
  | 'error';

export interface RelayStateSnapshot {
  state: RelayConnectionState;
  relayUrl: string;
  restrictedReason: string | null;
  lastError: string | null;
  lastNotice: string | null;
}

export interface SubscriptionHandlers {
  onEvent: (event: NostrEvent) => void;
  onEose?: () => void;
  onClosed?: (reason: string) => void;
}

interface ActiveSubscription {
  subId: string;
  filters: NostrFilter[];
  handlers: SubscriptionHandlers;
  sent: boolean;
}

interface PendingOk {
  resolve: (result: { ok: boolean; message: string }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RelayPublishError extends Error {
  readonly restricted: boolean;
  readonly authRequired: boolean;
  readonly rawMessage: string;

  constructor(message: string) {
    super(message);
    this.name = 'RelayPublishError';
    this.rawMessage = message;
    this.restricted = message.startsWith('restricted:');
    this.authRequired = message.startsWith('auth-required:');
  }
}

export function resolveSocketConnectUrl(configuredRelayUrl: string): string {
  const trimmed = configuredRelayUrl.trim();
  if (typeof window === 'undefined') {
    return trimmed || 'ws://localhost:3001';
  }
  const sameOriginWs = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`;
  if (!trimmed) {
    return sameOriginWs;
  }
  // If loaded over HTTPS and configured relay is plain ws:// on a non-localhost host, use same-origin wss://.../ws proxy
  try {
    const parsed = new URL(trimmed);
    const isLocal =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1';
    if (window.location.protocol === 'https:' && parsed.protocol === 'ws:' && !isLocal) {
      return sameOriginWs;
    }
    return trimmed;
  } catch {
    return sameOriginWs;
  }
}

export class ExclusiveRelayClient {
  private configuredRelayUrl: string;
  private socketUrl: string;
  private authRelayUrl: string;
  private signer: NostrSigner | null = null;
  private ws: WebSocket | null = null;
  private challenge: string | null = null;
  private authInFlight = false;
  private manuallyClosed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private state: RelayConnectionState = 'disconnected';
  private restrictedReason: string | null = null;
  private lastError: string | null = null;
  private lastNotice: string | null = null;

  private readonly stateListeners = new Set<(snapshot: RelayStateSnapshot) => void>();
  private readonly subscriptions = new Map<string, ActiveSubscription>();
  private readonly pendingOks = new Map<string, PendingOk>();

  constructor(relayUrl: string) {
    this.configuredRelayUrl = relayUrl;
    this.socketUrl = resolveSocketConnectUrl(relayUrl);
    this.authRelayUrl = normalizeRelayUrl(relayUrl) ?? relayUrl;
  }

  getSnapshot(): RelayStateSnapshot {
    return {
      state: this.state,
      relayUrl: this.authRelayUrl,
      restrictedReason: this.restrictedReason,
      lastError: this.lastError,
      lastNotice: this.lastNotice,
    };
  }

  onStateChange(listener: (snapshot: RelayStateSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const listener of this.stateListeners) {
      listener(snap);
    }
  }

  private setState(
    next: RelayConnectionState,
    extra?: { restrictedReason?: string | null; lastError?: string | null },
  ): void {
    this.state = next;
    if (extra && 'restrictedReason' in extra) {
      this.restrictedReason = extra.restrictedReason ?? null;
    } else if (next !== 'restricted') {
      this.restrictedReason = null;
    }
    if (extra && 'lastError' in extra) {
      this.lastError = extra.lastError ?? null;
    } else if (next === 'authenticated' || next === 'connecting' || next === 'authenticating') {
      this.lastError = null;
    }
    this.emitState();
  }

  setRelayUrl(relayUrl: string): void {
    const normalized = normalizeRelayUrl(relayUrl) ?? relayUrl;
    if (normalized === this.authRelayUrl && relayUrl === this.configuredRelayUrl) {
      return;
    }
    this.configuredRelayUrl = relayUrl;
    this.socketUrl = resolveSocketConnectUrl(relayUrl);
    this.authRelayUrl = normalized;
    if (this.signer) {
      this.disconnect(false);
      this.connect();
    } else {
      this.emitState();
    }
  }

  setSigner(signer: NostrSigner | null): void {
    if (this.signer === signer) return;
    this.signer = signer;
    this.challenge = null;
    this.authInFlight = false;

    if (!signer) {
      this.disconnect(true);
      return;
    }

    // Reconnect cleanly for new identity so NIP-42 challenge & authedPubkeys start fresh
    this.disconnect(false);
    this.connect();
  }

  connect(): void {
    if (!this.signer) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();
    this.setState('connecting');

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.socketUrl);
    } catch (err) {
      this.setState('error', {
        lastError: err instanceof Error ? err.message : 'Failed to open WebSocket connection.',
      });
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempts = 0;
      // Wait for immediate NIP-42 ["AUTH", challenge] from relay
      this.setState('authenticating');
    };

    socket.onmessage = (ev) => {
      if (this.ws !== socket) return;
      this.handleRawMessage(typeof ev.data === 'string' ? ev.data : '');
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      this.lastError = `Unable to connect to relay at ${this.socketUrl}`;
      this.emitState();
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.challenge = null;
      this.authInFlight = false;
      this.rejectAllPending('Relay WebSocket disconnected.');
      for (const sub of this.subscriptions.values()) {
        sub.sent = false;
      }

      if (this.manuallyClosed || !this.signer) {
        this.setState('disconnected');
        return;
      }

      this.setState('connecting', {
        lastError: this.lastError ?? 'Relay connection closed; reconnecting…',
      });
      this.scheduleReconnect();
    };
  }

  disconnect(manual = true): void {
    this.manuallyClosed = manual;
    this.clearReconnectTimer();
    this.challenge = null;
    this.authInFlight = false;
    this.rejectAllPending('Disconnected from relay.');

    for (const sub of this.subscriptions.values()) {
      sub.sent = false;
    }

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, 'client disconnect');
      } catch {
        // ignore
      }
    }

    if (manual) {
      this.setState('disconnected', { restrictedReason: null, lastError: null });
    }
  }

  /**
   * Re-sends all active subscriptions immediately (e.g. right after 5,000-grain payment
   * whitelists the pubkey without requiring reconnect or re-auth!).
   */
  retrySubscriptions(): void {
    if (!this.signer) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
      return;
    }
    if (this.state === 'restricted' || this.state === 'authenticated') {
      this.setState('authenticated');
      for (const sub of this.subscriptions.values()) {
        sub.sent = false;
        this.sendReq(sub);
      }
      // If there are no active subscriptions yet, send a quick probe subscription to verify whitelist
      if (this.subscriptions.size === 0) {
        this.probeWhitelist();
      }
    }
  }

  subscribe(subId: string, filters: NostrFilter[], handlers: SubscriptionHandlers): () => void {
    const existing = this.subscriptions.get(subId);
    if (existing && existing.sent) {
      this.sendClose(subId);
    }

    const sub: ActiveSubscription = {
      subId,
      filters,
      handlers,
      sent: false,
    };
    this.subscriptions.set(subId, sub);

    if (this.ws?.readyState === WebSocket.OPEN && this.state === 'authenticated') {
      this.sendReq(sub);
    }

    return () => {
      const current = this.subscriptions.get(subId);
      if (current === sub) {
        this.subscriptions.delete(subId);
        if (current.sent) {
          this.sendClose(subId);
        }
      }
    };
  }

  /**
   * Automatically attaches NIP-70 `["-"]` tag (except for NIP-29 chatroom events,
   * whose single-relay scope is implied by the protocol spec), signs via active signer,
   * sends `["EVENT", event]`, and waits for the relay `OK` response.
   */
  async publish(template: UnsignedEventTemplate, timeoutMs = 60_000): Promise<NostrEvent> {
    this.assertReadyToPublish();
    const signed = isNip29ChatroomEvent(template)
      ? await this.signer!.signEvent(template)
      : await signProtectedEvent(this.signer!, template);
    return this.publishSignedEvent(signed, timeoutMs);
  }

  /**
   * Publishes an already-signed Nostr event (e.g. a NIP-17/NIP-59 ephemeral-signed `kind: 1059`
   * gift wrap) ONLY to this single configured exclusive relay without re-signing with the user's signer.
   */
  async publishSignedEvent(signed: NostrEvent, timeoutMs = 60_000): Promise<NostrEvent> {
    this.assertReadyToPublish();

    const okPromise = this.waitForOk(signed.id, timeoutMs);
    this.sendFrame(['EVENT', signed]);

    const result = await okPromise;
    if (!result.ok) {
      if (result.message.startsWith('restricted:')) {
        this.setState('restricted', { restrictedReason: result.message });
      }
      throw new RelayPublishError(result.message || 'Relay rejected event.');
    }

    return signed;
  }

  private assertReadyToPublish(): void {
    if (!this.signer) {
      throw new RelayPublishError('auth-required: Sign in before publishing.');
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new RelayPublishError('Relay is not connected.');
    }
    if (this.state === 'restricted') {
      throw new RelayPublishError(
        this.restrictedReason ??
          'restricted: pubkey not whitelisted; send >= 5,000 grains of Scruple to gain access',
      );
    }
    if (this.state !== 'authenticated') {
      throw new RelayPublishError('auth-required: Waiting for NIP-42 authentication to complete.');
    }
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || parsed.length < 2 || typeof parsed[0] !== 'string') {
      return;
    }

    const [verb] = parsed;

    if (verb === 'AUTH' && typeof parsed[1] === 'string') {
      this.challenge = parsed[1];
      void this.performNip42Auth(parsed[1]);
      return;
    }

    if (verb === 'OK' && typeof parsed[1] === 'string' && typeof parsed[2] === 'boolean') {
      const eventId = parsed[1];
      const ok = parsed[2];
      const message = typeof parsed[3] === 'string' ? parsed[3] : '';
      const pending = this.pendingOks.get(eventId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOks.delete(eventId);
        pending.resolve({ ok, message });
      }
      return;
    }

    if (verb === 'EVENT' && typeof parsed[1] === 'string' && parsed[2] && typeof parsed[2] === 'object') {
      const subId = parsed[1];
      const event = parsed[2] as NostrEvent;
      const sub = this.subscriptions.get(subId);
      if (sub) {
        sub.handlers.onEvent(event);
      }
      return;
    }

    if (verb === 'EOSE' && typeof parsed[1] === 'string') {
      const subId = parsed[1];
      if (subId === '__probe__') {
        this.sendClose('__probe__');
        if (this.state !== 'authenticated') {
          this.setState('authenticated');
        }
        return;
      }
      const sub = this.subscriptions.get(subId);
      if (sub) {
        sub.handlers.onEose?.();
      }
      return;
    }

    if (verb === 'CLOSED' && typeof parsed[1] === 'string') {
      const subId = parsed[1];
      const reason = typeof parsed[2] === 'string' ? parsed[2] : '';

      if (reason.startsWith('restricted:')) {
        for (const s of this.subscriptions.values()) {
          s.sent = false;
        }
        this.setState('restricted', { restrictedReason: reason });
      } else if (reason.startsWith('auth-required:') && this.challenge && !this.authInFlight) {
        void this.performNip42Auth(this.challenge);
      }

      const sub = this.subscriptions.get(subId);
      if (sub) {
        sub.sent = false;
        sub.handlers.onClosed?.(reason);
      }
      return;
    }

    if (verb === 'NOTICE' && typeof parsed[1] === 'string') {
      this.lastNotice = parsed[1];
      this.emitState();
    }
  }

  private async performNip42Auth(challenge: string): Promise<void> {
    if (!this.signer || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.authInFlight) return;

    this.authInFlight = true;
    this.setState('authenticating');

    try {
      const template = buildAuthTemplate(this.authRelayUrl, challenge);
      const signed = await this.signer.signEvent(template);

      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }

      const okPromise = this.waitForOk(signed.id, 30_000);
      this.sendFrame(['AUTH', signed]);
      const result = await okPromise;

      if (!result.ok) {
        this.setState('error', {
          lastError: `NIP-42 authentication rejected: ${result.message || 'unknown error'}`,
        });
        return;
      }

      this.setState('authenticated');

      // Send all registered subscriptions (or probe whitelist if none yet)
      if (this.subscriptions.size > 0) {
        for (const sub of this.subscriptions.values()) {
          sub.sent = false;
          this.sendReq(sub);
        }
      } else {
        this.probeWhitelist();
      }
    } catch (err) {
      this.setState('error', {
        lastError:
          err instanceof Error
            ? `NIP-42 authentication failed: ${err.message}`
            : 'NIP-42 authentication failed.',
      });
    } finally {
      this.authInFlight = false;
    }
  }

  private probeWhitelist(): void {
    this.sendFrame(['REQ', '__probe__', { kinds: [11], limit: 1 }]);
  }

  private sendReq(sub: ActiveSubscription): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    sub.sent = true;
    this.sendFrame(['REQ', sub.subId, ...sub.filters]);
  }

  private sendClose(subId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.sendFrame(['CLOSE', subId]);
  }

  private sendFrame(frame: unknown[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(frame));
  }

  private waitForOk(
    eventId: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; message: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOks.delete(eventId);
        reject(new Error('Timed out waiting for relay OK response.'));
      }, timeoutMs);

      this.pendingOks.set(eventId, { resolve, reject, timer });
    });
  }

  private rejectAllPending(reason: string): void {
    for (const [id, pending] of this.pendingOks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingOks.delete(id);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    if (this.manuallyClosed || !this.signer) return;
    const delay = Math.min(15_000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
