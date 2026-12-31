import { EventEmitter } from 'node:events';
import {
  DEFAULT_PUBLIC_INDEXER_RELAYS,
  DEFAULT_PUBLIC_SEARCH_RELAYS,
  DEFAULT_PUBLIC_SEED_RELAYS,
  matchScrupleDiscourse,
  normalizePubkey,
  PUBLIC_NOSTR_KINDS,
  SCRUPLE_DISCOURSE_HASHTAGS,
  SCRUPLE_TIP_CONFIG_KIND,
  SCRUPLE_TIP_KIND,
  type NostrEvent,
  type NostrFilter,
  type NostrIndexerHealthDTO,
  type NostrRelaysResponseDTO,
} from '@scruple-talk/shared';
import { isSafePublicRelayUrl, type NostrStore } from './nostr-db.js';

export interface NostrIndexerOptions {
  /** Interval between incremental inbox/seed sweeps in seconds (default 120s). */
  sweepIntervalSec?: number;
  /** Interval between NIP-50 search discovery sweeps in seconds (default 600s). */
  searchIntervalSec?: number;
  /** Max concurrent short-lived sweep WebSocket connections (default 6). */
  maxSweepConcurrency?: number;
  /** Max persistent live WebSocket relays (default 8). */
  maxLiveRelays?: number;
  /** Connect / EOSE timeout for one-shot queries in ms (default 7000ms). */
  queryTimeoutMs?: number;
  /** Max backfill pages per relay on initial discovery (default 4). */
  maxBackfillPages?: number;
  /** Allow loopback ws:// relays (for integration tests with local mock relays). */
  allowLoopbackRelays?: boolean;
  /** Override seed/indexer/search relays (useful for tests). */
  seedRelays?: readonly string[];
  indexerRelays?: readonly string[];
  searchRelays?: readonly string[];
  /** Custom query function for unit tests without real network sockets. */
  customFetchRelay?: (
    url: string,
    filters: readonly NostrFilter[],
    timeoutMs: number,
  ) => Promise<NostrEvent[]>;
  /** Disable persistent live WebSockets (e.g. in tests). */
  enableLiveSockets?: boolean;
}

export interface NostrIndexerStreamEvent {
  type: 'tip' | 'feed' | 'config' | 'sync';
  eventId?: string;
  pubkey?: string;
  verifiedGrains?: number;
  timestamp: number;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const max = Math.max(1, Math.min(limit, items.length || 1));
  let idx = 0;
  const runners = Array.from({ length: max }, async () => {
    while (idx < items.length) {
      const current = items[idx];
      idx += 1;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

/** Perform a single REQ -> EVENT* -> EOSE query against a Nostr relay using native Node WebSocket. */
async function fetchFromRelayOnce(
  url: string,
  filters: readonly NostrFilter[],
  timeoutMs: number,
): Promise<{ events: NostrEvent[]; latencyMs: number; error: string | null }> {
  const startedAt = Date.now();
  return await new Promise((resolve) => {
    const events: NostrEvent[] = [];
    const seenIds = new Set<string>();
    let settled = false;
    let ws: WebSocket | null = null;
    const subId = `sc_${Math.random().toString(36).slice(2, 10)}`;

    const finish = (error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(['CLOSE', subId]));
          }
          ws.close();
        } catch {
          // ignore close errors
        }
      }
      resolve({
        events,
        latencyMs: Math.max(1, Date.now() - startedAt),
        error,
      });
    };

    const timer = setTimeout(() => {
      // If we already gathered events before timeout, treat as partial success
      finish(events.length > 0 ? null : `Timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    try {
      ws = new WebSocket(url);
    } catch (err) {
      finish(err instanceof Error ? err.message : 'Failed to open WebSocket');
      return;
    }

    ws.addEventListener('open', () => {
      try {
        ws?.send(JSON.stringify(['REQ', subId, ...filters]));
      } catch (err) {
        finish(err instanceof Error ? err.message : 'Failed to send REQ');
      }
    });

    ws.addEventListener('message', (ev) => {
      try {
        const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
        const msg = JSON.parse(text) as unknown[];
        if (!Array.isArray(msg) || msg.length < 2) return;
        if (msg[0] === 'EVENT' && msg[1] === subId && msg[2] && typeof msg[2] === 'object') {
          const event = msg[2] as NostrEvent;
          if (typeof event.id === 'string' && !seenIds.has(event.id)) {
            seenIds.add(event.id);
            events.push(event);
          }
        } else if (msg[0] === 'EOSE' && msg[1] === subId) {
          finish(null);
        } else if (msg[0] === 'CLOSED' && msg[1] === subId) {
          const reason = typeof msg[2] === 'string' ? msg[2] : 'Subscription closed by relay';
          finish(events.length > 0 ? null : reason);
        }
      } catch {
        // Ignore malformed frames
      }
    });

    ws.addEventListener('error', () => {
      finish(events.length > 0 ? null : 'WebSocket error');
    });

    ws.addEventListener('close', () => {
      if (!settled) {
        finish(events.length > 0 ? null : 'WebSocket closed before EOSE');
      }
    });
  });
}

interface LiveSocketEntry {
  url: string;
  ws: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  connected: boolean;
  subId: string;
  backoffMs: number;
}

/**
 * Smart Inbox-Aware Nostr Relay Indexer for Scruple Talk:
 * - Persists per-relay cursors (`since` / `backfill_complete`) in SQLite so restarts never re-crawl from scratch.
 * - Discovers tip-enabled users via `kind:10022`, legacy `kind:0` (`scruple_pk`), and NIP-50 search.
 * - Fetches every tip-enabled user's NIP-65 (`kind:10002`) relay list + `kind:10022` preferred relays,
 *   then sweeps their personal/community inbox relays in batched `#p` subscriptions!
 * - Keeps a small live WebSocket pool for real-time updates + emits SSE events to connected browsers.
 */
export class NostrIndexer {
  readonly store: NostrStore;
  readonly events = new EventEmitter();

  private readonly sweepIntervalSec: number;
  private readonly searchIntervalSec: number;
  private readonly maxSweepConcurrency: number;
  private readonly maxLiveRelays: number;
  private readonly queryTimeoutMs: number;
  private readonly maxBackfillPages: number;
  private readonly allowLoopbackRelays: boolean;
  private readonly seedRelays: string[];
  private readonly indexerRelays: string[];
  private readonly searchRelays: string[];
  private readonly customFetchRelay?: NostrIndexerOptions['customFetchRelay'];
  private readonly enableLiveSockets: boolean;

  private running = false;
  private sweepInProgress = false;
  private lastSweepAt: number | null = null;
  private lastSearchSweepAt: number | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly liveSockets = new Map<string, LiveSocketEntry>();
  private readonly threadHydrateCooldown = new Map<string, number>();
  private readonly pubkeyLookupCooldown = new Map<string, number>();
  private lastManualSweepAt = 0;

  constructor(store: NostrStore, options: NostrIndexerOptions = {}) {
    this.store = store;
    this.events.setMaxListeners(100);
    this.sweepIntervalSec = Math.max(30, options.sweepIntervalSec ?? 120);
    this.searchIntervalSec = Math.max(120, options.searchIntervalSec ?? 600);
    this.maxSweepConcurrency = Math.max(1, options.maxSweepConcurrency ?? 6);
    this.maxLiveRelays = Math.max(0, options.maxLiveRelays ?? 8);
    this.queryTimeoutMs = Math.max(1500, options.queryTimeoutMs ?? 7000);
    this.maxBackfillPages = Math.max(1, options.maxBackfillPages ?? 4);
    this.allowLoopbackRelays = options.allowLoopbackRelays ?? false;
    this.customFetchRelay = options.customFetchRelay;
    this.enableLiveSockets = options.enableLiveSockets ?? true;

    this.seedRelays = [...(options.seedRelays ?? DEFAULT_PUBLIC_SEED_RELAYS)]
      .map((u) => isSafePublicRelayUrl(u, this.allowLoopbackRelays))
      .filter((u): u is string => Boolean(u));
    this.indexerRelays = [...(options.indexerRelays ?? DEFAULT_PUBLIC_INDEXER_RELAYS)]
      .map((u) => isSafePublicRelayUrl(u, this.allowLoopbackRelays))
      .filter((u): u is string => Boolean(u));
    this.searchRelays = [...(options.searchRelays ?? DEFAULT_PUBLIC_SEARCH_RELAYS)]
      .map((u) => isSafePublicRelayUrl(u, this.allowLoopbackRelays))
      .filter((u): u is string => Boolean(u));

    const savedSweep = this.store.getKv('last_sweep_at');
    if (savedSweep) {
      const parsed = Number.parseInt(savedSweep, 10);
      if (Number.isFinite(parsed)) this.lastSweepAt = parsed;
    }
    const savedSearch = this.store.getKv('last_search_sweep_at');
    if (savedSearch) {
      const parsed = Number.parseInt(savedSearch, 10);
      if (Number.isFinite(parsed)) this.lastSearchSweepAt = parsed;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    // Kick off non-blocking bootstrap sweep shortly after startup
    this.bootstrapTimer = setTimeout(() => {
      this.bootstrapTimer = null;
      if (!this.running) return;
      void this.runSweep({ includeSearch: true }).then(() => {
        if (this.running && this.enableLiveSockets) {
          this.reconcileLiveSockets();
        }
      });
    }, 800);

    this.sweepTimer = setInterval(() => {
      if (!this.running) return;
      const now = nowSec();
      const shouldSearch =
        this.lastSearchSweepAt === null || now - this.lastSearchSweepAt >= this.searchIntervalSec;
      void this.runSweep({ includeSearch: shouldSearch }).then(() => {
        if (this.running && this.enableLiveSockets) {
          this.reconcileLiveSockets();
        }
      });
    }, this.sweepIntervalSec * 1000);
  }

  stop(): void {
    this.running = false;
    if (this.bootstrapTimer) {
      clearTimeout(this.bootstrapTimer);
      this.bootstrapTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const entry of this.liveSockets.values()) {
      entry.closed = true;
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      if (entry.ws) {
        try {
          entry.ws.close();
        } catch {
          // ignore
        }
        entry.ws = null;
      }
      this.store.setRelayLiveStatus(entry.url, false);
    }
    this.liveSockets.clear();
  }

  getLiveConnectedRelayUrls(): Set<string> {
    const out = new Set<string>();
    for (const [url, entry] of this.liveSockets.entries()) {
      if (entry.connected) out.add(url);
    }
    return out;
  }

  getHealth(): NostrIndexerHealthDTO {
    const counts = this.store.getCountsSummary();
    return {
      running: this.running,
      sweepInProgress: this.sweepInProgress,
      lastSweepAt: this.lastSweepAt,
      lastSearchSweepAt: this.lastSearchSweepAt,
      liveRelayCount: this.getLiveConnectedRelayUrls().size,
      monitoredRelayCount: counts.monitoredRelayCount,
      inboxRelayCount: counts.inboxRelayCount,
      tipEnabledCount: counts.tipEnabledCount,
      totalEventsStored: counts.totalEvents,
      totalFeedNotes: counts.totalFeedNotes,
    };
  }

  getRelaysSnapshot(): NostrRelaysResponseDTO {
    const liveUrls = this.getLiveConnectedRelayUrls();
    const relays = this.store.getRelaysList(liveUrls);
    const counts = this.store.getCountsSummary();
    const ts = nowSec();

    return {
      relays,
      summary: {
        totalRelays: relays.length,
        liveConnectedRelays: liveUrls.size,
        inboxRelays: relays.filter((r) => r.inboxUserCount > 0 || r.roles.includes('inbox')).length,
        seedRelays: relays.filter((r) => r.roles.includes('seed')).length,
        searchRelays: relays.filter((r) => r.roles.includes('search') || r.supportsNip50).length,
        cooldownRelays: relays.filter((r) => r.cooldownUntil !== null && r.cooldownUntil > ts).length,
        totalEventsStored: counts.totalEvents,
        tipEnabledUsersCovered: counts.tipEnabledCount,
        lastSweepAt: this.lastSweepAt,
        sweepInProgress: this.sweepInProgress,
      },
    };
  }

  private async queryRelay(
    url: string,
    filters: readonly NostrFilter[],
  ): Promise<{ events: NostrEvent[]; error: string | null }> {
    if (this.customFetchRelay) {
      const t0 = Date.now();
      try {
        const events = await this.customFetchRelay(url, filters, this.queryTimeoutMs);
        this.store.recordRelaySuccess(url, events.length, Math.max(1, Date.now() - t0));
        return { events, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Custom relay fetch failed';
        this.store.recordRelayFailure(url, msg);
        return { events: [], error: msg };
      }
    }

    const res = await fetchFromRelayOnce(url, filters, this.queryTimeoutMs);
    if (res.error) {
      this.store.recordRelayFailure(url, res.error);
    } else {
      this.store.recordRelaySuccess(url, res.events.length, res.latencyMs);
    }
    return { events: res.events, error: res.error };
  }

  private ingestAndEmit(
    event: NostrEvent,
    sourceRelay: string | null,
    forceFeedMatchReason?: string,
  ): void {
    const res = this.store.ingestEvent(event, sourceRelay, {
      forceFeedMatchReason,
      allowLoopbackRelays: this.allowLoopbackRelays,
    });
    if (!res.accepted || res.duplicate) return;

    if (event.kind === SCRUPLE_TIP_KIND && (res.tipVerifiedGrainsAdded ?? 0) > 0) {
      this.emitStream({
        type: 'tip',
        eventId: event.id,
        pubkey: event.pubkey,
        verifiedGrains: res.tipVerifiedGrainsAdded,
        timestamp: nowSec(),
      });
    } else if (res.feedItemAdded) {
      this.emitStream({
        type: 'feed',
        eventId: event.id,
        pubkey: event.pubkey,
        timestamp: nowSec(),
      });
    } else if (event.kind === SCRUPLE_TIP_CONFIG_KIND) {
      this.emitStream({
        type: 'config',
        eventId: event.id,
        pubkey: event.pubkey,
        timestamp: nowSec(),
      });
    }
  }

  emitStream(payload: NostrIndexerStreamEvent): void {
    this.events.emit('update', payload);
  }

  /** Trigger a manual coalesced sync sweep (rate-limited to once every 30s). */
  async triggerManualSweep(): Promise<{ started: boolean; reason?: string }> {
    if (this.sweepInProgress) {
      return { started: false, reason: 'A relay sync sweep is already in progress.' };
    }
    const now = nowSec();
    if (now - this.lastManualSweepAt < 30) {
      return {
        started: false,
        reason: `Please wait ${30 - (now - this.lastManualSweepAt)}s before triggering another manual sweep.`,
      };
    }
    this.lastManualSweepAt = now;
    void this.runSweep({ includeSearch: true }).then(() => {
      if (this.running && this.enableLiveSockets) {
        this.reconcileLiveSockets();
      }
    });
    return { started: true };
  }

  /** Add a custom public wss:// relay to monitor and immediately sync its Scruple tip/config stream. */
  async addCustomRelay(rawUrl: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const safe = isSafePublicRelayUrl(rawUrl, this.allowLoopbackRelays);
    if (!safe) {
      return {
        ok: false,
        error: 'Relay URL must be a valid public wss:// hostname (private/local addresses are blocked).',
      };
    }
    this.store.registerRelay(safe, ['custom', 'inbox']);
    // Kick off non-blocking sync of this relay
    void this.syncSeedRelay(safe);
    return { ok: true, url: safe };
  }

  /**
   * Execute a full smart relay sweep:
   * 1. Discovery on seed/indexer relays (kind:10022, kind:9322, #scruple/#scroop notes) using persistent cursors.
   * 2. Optional NIP-50 search discovery (non-hashtagged "scruple" mentions + legacy kind:0 `scruple_pk`).
   * 3. Batched metadata & NIP-65 (`kind:0`, `kind:10022`, `kind:10002`) hydration for all known pubkeys.
   * 4. Inbox-aware tip sweep across personal/community inbox relays of all tip-enabled users!
   * 5. Missing tip target note hydration + active feed interactions (`kind:1`, `kind:1111`, `kind:7`, `kind:9322`).
   */
  async runSweep(options?: { includeSearch?: boolean }): Promise<void> {
    if (this.sweepInProgress) return;
    this.sweepInProgress = true;
    try {
      // Phase 1: Seed + custom relays global discovery (incremental via cursors, bounded backfill once)
      const seedPool = Array.from(new Set([...this.seedRelays, ...this.getCustomRelayUrls()]));
      await runWithConcurrency(seedPool, this.maxSweepConcurrency, async (relayUrl) => {
        await this.syncSeedRelay(relayUrl);
      });

      // Phase 2: NIP-50 search discovery (non-hashtagged mentions + legacy kind:0 scruple_pk)
      if (options?.includeSearch) {
        await runWithConcurrency(this.searchRelays, Math.min(4, this.maxSweepConcurrency), async (relayUrl) => {
          await this.syncSearchRelay(relayUrl);
        });
        this.lastSearchSweepAt = nowSec();
        this.store.setKv('last_search_sweep_at', String(this.lastSearchSweepAt));
      }

      // Phase 3: Hydrate missing/stale profiles, kind:10022 configs, and NIP-65 relay lists
      await this.hydrateMissingMetadataAndRelayLists();

      // Phase 4: Smart inbox-aware tip & config sweep across every tip-enabled user's inbox relays!
      const plan = this.store.computeRelayCoveragePlan();
      // Focus on non-seed personal/community inbox relays (seed relays were already swept globally,
      // though we still sweep seed relays for targeted #p if backfill wasn't run!)
      const targetedInboxes = plan.inboxTargets.filter((t) => !t.isSeed).slice(0, 40);
      await runWithConcurrency(targetedInboxes, this.maxSweepConcurrency, async (target) => {
        await this.syncUserInboxRelay(target.relayUrl, target.pubkeys);
      });

      // Also poll up to 15 community outbox relays for tip-enabled authors' #scruple posts
      const targetedOutboxes = plan.outboxTargets.slice(0, 15);
      await runWithConcurrency(targetedOutboxes, this.maxSweepConcurrency, async (target) => {
        await this.syncUserOutboxRelay(target.relayUrl, target.pubkeys);
      });

      // Re-hydrate metadata for any newly discovered tip senders/recipients from personal inbox relays
      await this.hydrateMissingMetadataAndRelayLists(100);

      // Phase 5: Hydrate missing target notes for tips + interactions for active feed notes
      await this.hydrateMissingTipTargets();
      await this.hydrateRecentFeedInteractions();

      this.lastSweepAt = nowSec();
      this.store.setKv('last_sweep_at', String(this.lastSweepAt));
      this.emitStream({ type: 'sync', timestamp: this.lastSweepAt });
    } catch {
      // Never crash background scheduler on transient network faults
    } finally {
      this.sweepInProgress = false;
    }
  }

  private getCustomRelayUrls(): string[] {
    const rows = this.store.db
      .prepare(`SELECT url, roles_json, cooldown_until FROM nostr_relays`)
      .all() as Array<{ url: string; roles_json: string; cooldown_until: number | null }>;
    const ts = nowSec();
    return rows
      .filter((r) => {
        if (r.cooldown_until && r.cooldown_until > ts) return false;
        return r.roles_json.includes('"custom"');
      })
      .map((r) => r.url);
  }

  private isRelayInCooldown(relayUrl: string): boolean {
    const row = this.store.db
      .prepare('SELECT cooldown_until FROM nostr_relays WHERE url = ?')
      .get(relayUrl) as { cooldown_until: number | null } | undefined;
    return Boolean(row?.cooldown_until && row.cooldown_until > nowSec());
  }

  private async syncSeedRelay(relayUrl: string): Promise<void> {
    if (this.isRelayInCooldown(relayUrl)) return;
    this.store.registerRelay(relayUrl, ['seed']);

    // 1. Scruple Tips (kind:9322) + Tip Configs (kind:10022)
    await this.syncStreamWithCursor(relayUrl, 'tips_and_configs', (since, until) => {
      const f1: NostrFilter = { kinds: [SCRUPLE_TIP_CONFIG_KIND], limit: 250 };
      const f2: NostrFilter = { kinds: [SCRUPLE_TIP_KIND], limit: 250 };
      if (since) {
        f1.since = since;
        f2.since = since;
      }
      if (until) {
        f1.until = until;
        f2.until = until;
      }
      return [f1, f2];
    });

    // 2. Scruple hashtag discourse (kind:1 and kind:1111)
    await this.syncStreamWithCursor(relayUrl, 'scruple_hashtags', (since, until) => {
      const f: NostrFilter = {
        kinds: [PUBLIC_NOSTR_KINDS.TEXT_NOTE, PUBLIC_NOSTR_KINDS.COMMENT],
        '#t': [...SCRUPLE_DISCOURSE_HASHTAGS],
        limit: 200,
      };
      if (since) f.since = since;
      if (until) f.until = until;
      return [f];
    });
  }

  private async syncSearchRelay(relayUrl: string): Promise<void> {
    if (this.isRelayInCooldown(relayUrl)) return;
    this.store.registerRelay(relayUrl, ['search'], true);

    const cursor = this.store.getRelayCursor(relayUrl, 'nip50_search');
    const since = cursor.newestEventAt > 0 ? Math.max(0, cursor.newestEventAt - 300) : undefined;

    const filters: NostrFilter[] = [
      { kinds: [1], search: 'scruple', limit: 80, ...(since ? { since } : {}) } as NostrFilter,
      { kinds: [1], search: 'scroop', limit: 60, ...(since ? { since } : {}) } as NostrFilter,
      { kinds: [0], search: 'scruple_pk', limit: 100 } as NostrFilter,
    ];

    const { events, error } = await this.queryRelay(relayUrl, filters);
    if (!error || events.length > 0) {
      let maxTs = cursor.newestEventAt;
      for (const ev of events) {
        if (ev.created_at > maxTs) maxTs = ev.created_at;
        if (ev.kind === 1 || ev.kind === 1111) {
          const isTipEnabled = this.store.isPubkeyTipEnabled(ev.pubkey);
          if (!matchScrupleDiscourse(ev, { authorIsTipEnabled: isTipEnabled })) continue;
        }
        this.ingestAndEmit(ev, relayUrl);
      }

      this.store.updateRelayCursor(relayUrl, 'nip50_search', {
        newestEventAt: maxTs || nowSec(),
        backfillComplete: true,
      });
    }

    // Separate cursor for "grains" NIP-50 discovery so existing deployments immediately backfill grains talk
    const grainsCursor = this.store.getRelayCursor(relayUrl, 'nip50_search_grains');
    const grainsSince =
      grainsCursor.newestEventAt > 0 ? Math.max(0, grainsCursor.newestEventAt - 300) : undefined;
    const grainsRes = await this.queryRelay(relayUrl, [
      { kinds: [1], search: 'grains', limit: 80, ...(grainsSince ? { since: grainsSince } : {}) } as NostrFilter,
    ]);
    if (!grainsRes.error || grainsRes.events.length > 0) {
      let maxGrainsTs = grainsCursor.newestEventAt;
      for (const ev of grainsRes.events) {
        if (ev.created_at > maxGrainsTs) maxGrainsTs = ev.created_at;
        if (ev.kind === 1 || ev.kind === 1111) {
          const isTipEnabled = this.store.isPubkeyTipEnabled(ev.pubkey);
          if (!matchScrupleDiscourse(ev, { authorIsTipEnabled: isTipEnabled })) continue;
        }
        this.ingestAndEmit(ev, relayUrl);
      }

      this.store.updateRelayCursor(relayUrl, 'nip50_search_grains', {
        newestEventAt: maxGrainsTs || nowSec(),
        backfillComplete: true,
      });
    }
  }

  private async syncUserInboxRelay(relayUrl: string, pubkeys: readonly string[]): Promise<void> {
    if (pubkeys.length === 0 || this.isRelayInCooldown(relayUrl)) return;
    this.store.registerRelay(relayUrl, ['inbox']);

    const cursor = this.store.getRelayCursor(relayUrl, 'inbox_tips');
    // If new users were added to this relay since last sync, we still do a clean backfill check
    const userCountKey = `inbox_cnt:${relayUrl}`;
    const prevUserCount = Number.parseInt(this.store.getKv(userCountKey) ?? '0', 10);
    const hasNewUsers = pubkeys.length > prevUserCount;
    const since =
      !hasNewUsers && cursor.backfillComplete && cursor.newestEventAt > 0
        ? Math.max(0, cursor.newestEventAt - 180)
        : undefined;

    let maxTs = cursor.newestEventAt;
    let minTs = cursor.oldestEventAt;

    for (const batch of chunkArray(pubkeys, 80)) {
      const filters: NostrFilter[] = [
        {
          kinds: [SCRUPLE_TIP_KIND],
          '#p': batch,
          limit: 200,
          ...(since ? { since } : {}),
        },
        {
          kinds: [SCRUPLE_TIP_CONFIG_KIND, PUBLIC_NOSTR_KINDS.METADATA, PUBLIC_NOSTR_KINDS.RELAY_LIST],
          authors: batch,
          limit: batch.length * 3,
          ...(since ? { since } : {}),
        },
      ];
      const { events, error } = await this.queryRelay(relayUrl, filters);
      if (error && events.length === 0) return;

      for (const ev of events) {
        if (ev.created_at > maxTs) maxTs = ev.created_at;
        if (ev.created_at > 0 && (minTs === 0 || ev.created_at < minTs)) minTs = ev.created_at;
        this.ingestAndEmit(ev, relayUrl);
      }
    }

    this.store.setKv(userCountKey, String(pubkeys.length));
    this.store.updateRelayCursor(relayUrl, 'inbox_tips', {
      newestEventAt: maxTs || nowSec(),
      oldestEventAt: minTs,
      backfillComplete: true,
    });
  }

  private async syncUserOutboxRelay(relayUrl: string, pubkeys: readonly string[]): Promise<void> {
    if (pubkeys.length === 0 || this.isRelayInCooldown(relayUrl)) return;
    this.store.registerRelay(relayUrl, ['outbox']);

    const cursor = this.store.getRelayCursor(relayUrl, 'outbox_scruple_v2');
    const since =
      cursor.backfillComplete && cursor.newestEventAt > 0
        ? Math.max(0, cursor.newestEventAt - 180)
        : nowSec() - 14 * 86400; // last 14 days of community outbox discourse on first sync

    let maxTs = cursor.newestEventAt;
    for (const batch of chunkArray(pubkeys, 60)) {
      const filters: NostrFilter[] = [
        {
          kinds: [PUBLIC_NOSTR_KINDS.TEXT_NOTE, PUBLIC_NOSTR_KINDS.COMMENT],
          authors: batch,
          '#t': [...SCRUPLE_DISCOURSE_HASHTAGS],
          limit: 120,
          since,
        },
        {
          // Also fetch recent untagged kind:1 posts from tip-enabled community members and filter locally
          // so posts like "the grains must flow" or stego peanuts without hashtags are caught cleanly!
          kinds: [PUBLIC_NOSTR_KINDS.TEXT_NOTE],
          authors: batch,
          limit: 100,
          since,
        },
        {
          kinds: [SCRUPLE_TIP_KIND],
          authors: batch,
          limit: 120,
          since,
        },
      ];
      const { events, error } = await this.queryRelay(relayUrl, filters);
      if (error && events.length === 0) return;
      for (const ev of events) {
        if (ev.created_at > maxTs) maxTs = ev.created_at;
        if (ev.kind === PUBLIC_NOSTR_KINDS.TEXT_NOTE || ev.kind === PUBLIC_NOSTR_KINDS.COMMENT) {
          if (!matchScrupleDiscourse(ev, { authorIsTipEnabled: true })) continue;
        }
        this.ingestAndEmit(ev, relayUrl);
      }
    }

    this.store.updateRelayCursor(relayUrl, 'outbox_scruple_v2', {
      newestEventAt: maxTs || nowSec(),
      backfillComplete: true,
    });
  }

  /**
   * Generic cursor-aware relay stream sync:
   * - If never backfilled: walks backwards with `until` up to `maxBackfillPages` pages.
   * - Otherwise: fetches only `since = newestEventAt - 120`.
   */
  private async syncStreamWithCursor(
    relayUrl: string,
    streamKey: string,
    buildFilters: (since?: number, until?: number) => NostrFilter[],
  ): Promise<void> {
    const cursor = this.store.getRelayCursor(relayUrl, streamKey);

    if (cursor.backfillComplete && cursor.newestEventAt > 0) {
      const since = Math.max(0, cursor.newestEventAt - 120);
      const { events, error } = await this.queryRelay(relayUrl, buildFilters(since, undefined));
      if (error && events.length === 0) return;
      let maxTs = cursor.newestEventAt;
      for (const ev of events) {
        if (ev.created_at > maxTs) maxTs = ev.created_at;
        this.ingestAndEmit(ev, relayUrl);
      }
      this.store.updateRelayCursor(relayUrl, streamKey, {
        newestEventAt: maxTs,
        backfillComplete: true,
      });
      return;
    }

    // Initial bounded backfill (paginate backwards by `until`)
    let until: number | undefined = cursor.oldestEventAt > 0 ? cursor.oldestEventAt - 1 : undefined;
    let maxTs = cursor.newestEventAt;
    let minTs = cursor.oldestEventAt;
    let reachedEnd = false;

    for (let page = 0; page < this.maxBackfillPages; page += 1) {
      const { events, error } = await this.queryRelay(relayUrl, buildFilters(undefined, until));
      if (error && events.length === 0) return;
      if (events.length === 0) {
        reachedEnd = true;
        break;
      }

      let pageOldest = Number.MAX_SAFE_INTEGER;
      for (const ev of events) {
        if (ev.created_at > maxTs) maxTs = ev.created_at;
        if (ev.created_at > 0 && ev.created_at < pageOldest) pageOldest = ev.created_at;
        this.ingestAndEmit(ev, relayUrl);
      }
      if (pageOldest < Number.MAX_SAFE_INTEGER) {
        minTs = minTs === 0 ? pageOldest : Math.min(minTs, pageOldest);
      }
      if (events.length < 180 || pageOldest >= (until ?? Number.MAX_SAFE_INTEGER)) {
        reachedEnd = true;
        break;
      }
      until = pageOldest - 1;
    }

    this.store.updateRelayCursor(relayUrl, streamKey, {
      newestEventAt: maxTs || nowSec(),
      oldestEventAt: minTs,
      backfillComplete: reachedEnd || maxTs > 0,
    });
  }

  private async hydrateMissingMetadataAndRelayLists(limit = 200): Promise<void> {
    const pubkeys = this.store.getPubkeysNeedingMetadata(limit);
    if (pubkeys.length === 0) return;

    const relays = this.indexerRelays.filter((u) => !this.isRelayInCooldown(u)).slice(0, 4);
    if (relays.length === 0) return;

    const batches = chunkArray(pubkeys, 80);
    await runWithConcurrency(relays, Math.min(4, this.maxSweepConcurrency), async (relayUrl) => {
      for (const batch of batches) {
        const filters: NostrFilter[] = [
          {
            kinds: [
              PUBLIC_NOSTR_KINDS.METADATA,
              SCRUPLE_TIP_CONFIG_KIND,
              PUBLIC_NOSTR_KINDS.RELAY_LIST,
            ],
            authors: batch,
            limit: batch.length * 3,
          },
        ];
        const { events } = await this.queryRelay(relayUrl, filters);
        for (const ev of events) {
          this.ingestAndEmit(ev, relayUrl);
        }
      }
    });
  }

  private async hydrateMissingTipTargets(): Promise<void> {
    const missing = this.store.getMissingTipTargetEventIds(80);
    if (missing.length === 0) return;

    // Group missing IDs by their hint relay + also check top 3 seed relays
    const byRelay = new Map<string, Set<string>>();
    const topSeeds = this.seedRelays.filter((u) => !this.isRelayInCooldown(u)).slice(0, 3);

    for (const item of missing) {
      const hintSafe = item.relayHint
        ? isSafePublicRelayUrl(item.relayHint, this.allowLoopbackRelays)
        : null;
      const targets = new Set<string>(topSeeds);
      if (hintSafe && !this.isRelayInCooldown(hintSafe)) targets.add(hintSafe);
      for (const u of targets) {
        let set = byRelay.get(u);
        if (!set) {
          set = new Set();
          byRelay.set(u, set);
        }
        set.add(item.eventId);
      }
    }

    await runWithConcurrency(
      Array.from(byRelay.entries()),
      Math.min(4, this.maxSweepConcurrency),
      async ([relayUrl, idSet]) => {
        for (const batch of chunkArray([...idSet], 60)) {
          const { events } = await this.queryRelay(relayUrl, [{ ids: batch, limit: batch.length }]);
          for (const ev of events) {
            this.ingestAndEmit(ev, relayUrl, 'tipped');
          }
        }
      },
    );
  }

  private async hydrateRecentFeedInteractions(): Promise<void> {
    const recentRows = this.store.db
      .prepare(
        `SELECT event_id FROM nostr_feed_items
         WHERE kind IN (1, 1111)
         ORDER BY last_activity_at DESC
         LIMIT 60`,
      )
      .all() as Array<{ event_id: string }>;
    if (recentRows.length === 0) return;

    const eventIds = recentRows.map((r) => r.event_id);
    const relays = this.seedRelays.filter((u) => !this.isRelayInCooldown(u)).slice(0, 3);

    await runWithConcurrency(relays, 3, async (relayUrl) => {
      const cursor = this.store.getRelayCursor(relayUrl, 'feed_interactions');
      const since = cursor.newestEventAt > 0 ? Math.max(0, cursor.newestEventAt - 300) : undefined;
      let maxTs = cursor.newestEventAt;

      for (const batch of chunkArray(eventIds, 40)) {
        const filters: NostrFilter[] = [
          {
            kinds: [
              PUBLIC_NOSTR_KINDS.TEXT_NOTE,
              PUBLIC_NOSTR_KINDS.COMMENT,
              PUBLIC_NOSTR_KINDS.REACTION,
              SCRUPLE_TIP_KIND,
            ],
            '#e': batch,
            limit: 250,
            ...(since ? { since } : {}),
          },
          {
            kinds: [PUBLIC_NOSTR_KINDS.COMMENT],
            '#E': batch,
            limit: 250,
            ...(since ? { since } : {}),
          },
        ];
        const { events } = await this.queryRelay(relayUrl, filters);
        for (const ev of events) {
          if (ev.created_at > maxTs) maxTs = ev.created_at;
          this.ingestAndEmit(ev, relayUrl);
        }
      }

      this.store.updateRelayCursor(relayUrl, 'feed_interactions', {
        newestEventAt: maxTs || nowSec(),
        backfillComplete: true,
      });
    });
  }

  /**
   * On-demand targeted thread hydration (rate-limited to once per 30s per eventId).
   * Queries both seed relays and the root author's inbox relays for BOTH `kind:1` and `kind:1111` replies,
   * reactions (`kind:7`), and Scruple tips (`kind:9322`).
   */
  async hydrateThread(eventIdInput: string): Promise<boolean> {
    const eventId = eventIdInput.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(eventId)) return false;

    const now = nowSec();
    const last = this.threadHydrateCooldown.get(eventId) ?? 0;
    if (now - last < 30) return false;
    this.threadHydrateCooldown.set(eventId, now);

    // Find known author/relay hints
    const evRow = this.store.db
      .prepare('SELECT pubkey, first_seen_relay FROM nostr_events WHERE id = ?')
      .get(eventId) as { pubkey: string; first_seen_relay: string | null } | undefined;

    const relays = this.store
      .getRecommendedRelaysForPubkeys(evRow ? [evRow.pubkey] : [], evRow?.first_seen_relay)
      .filter((u) => !this.isRelayInCooldown(u))
      .slice(0, 6);

    const newAuthorPubkeys = new Set<string>();
    await runWithConcurrency(relays, 4, async (relayUrl) => {
      const filters: NostrFilter[] = [
        ...(evRow ? [] : [{ ids: [eventId], limit: 1 }]),
        {
          kinds: [
            PUBLIC_NOSTR_KINDS.TEXT_NOTE,
            PUBLIC_NOSTR_KINDS.COMMENT,
            PUBLIC_NOSTR_KINDS.REACTION,
            SCRUPLE_TIP_KIND,
          ],
          '#e': [eventId],
          limit: 200,
        },
        {
          kinds: [PUBLIC_NOSTR_KINDS.COMMENT],
          '#E': [eventId],
          limit: 200,
        },
      ];
      const { events } = await this.queryRelay(relayUrl, filters);
      for (const ev of events) {
        this.ingestAndEmit(ev, relayUrl);
        newAuthorPubkeys.add(ev.pubkey.toLowerCase());
      }
    });

    // Hydrate any newly seen reply authors' profiles
    if (newAuthorPubkeys.size > 0) {
      await this.hydrateMissingMetadataAndRelayLists(40);
    }

    return true;
  }

  /**
   * On-demand discovery for any npub / hex pubkey:
   * 1. Fetches their `kind:0`, `kind:10022`, and `kind:10002` from indexers + seeds.
   * 2. Immediately sweeps their discovered inbox relays (`kind:10022` `relay` + NIP-65 `read`)
   *    for historical `kind:9322` Scruple Tips!
   */
  async lookupAndIndexPubkey(
    input: string,
  ): Promise<{ ok: true; pubkey: string; refreshed: boolean } | { ok: false; error: string }> {
    const pubkey = normalizePubkey(input);
    if (!pubkey) {
      return { ok: false, error: 'Enter a valid npub1..., nprofile1..., or 64-char hex pubkey.' };
    }

    const now = nowSec();
    const last = this.pubkeyLookupCooldown.get(pubkey) ?? 0;
    if (now - last < 20) {
      return { ok: true, pubkey, refreshed: false };
    }
    this.pubkeyLookupCooldown.set(pubkey, now);

    const discoveryRelays = Array.from(new Set([...this.indexerRelays, ...this.seedRelays]))
      .filter((u) => !this.isRelayInCooldown(u))
      .slice(0, 6);

    await runWithConcurrency(discoveryRelays, 4, async (relayUrl) => {
      const filters: NostrFilter[] = [
        {
          kinds: [
            PUBLIC_NOSTR_KINDS.METADATA,
            SCRUPLE_TIP_CONFIG_KIND,
            PUBLIC_NOSTR_KINDS.RELAY_LIST,
          ],
          authors: [pubkey],
          limit: 10,
        },
        { kinds: [SCRUPLE_TIP_KIND], '#p': [pubkey], limit: 150 },
        { kinds: [SCRUPLE_TIP_KIND], authors: [pubkey], limit: 150 },
      ];
      const { events } = await this.queryRelay(relayUrl, filters);
      for (const ev of events) {
        this.ingestAndEmit(ev, relayUrl);
      }
    });

    // Now sweep the user's newly discovered personal inbox relays for tips!
    const detail = this.store.getProfileDetail(pubkey);
    const inboxSet = new Set<string>();
    for (const u of [
      ...(detail?.tipConfig?.tipRelays ?? []),
      ...(detail?.nip65?.readRelays ?? []),
    ]) {
      const safe = isSafePublicRelayUrl(u, this.allowLoopbackRelays);
      if (safe && !discoveryRelays.includes(safe) && !this.isRelayInCooldown(safe)) {
        inboxSet.add(safe);
      }
    }

    const personalInboxes = [...inboxSet].slice(0, 6);
    await runWithConcurrency(personalInboxes, 4, async (relayUrl) => {
      const filters: NostrFilter[] = [
        { kinds: [SCRUPLE_TIP_KIND], '#p': [pubkey], limit: 150 },
        { kinds: [SCRUPLE_TIP_CONFIG_KIND], authors: [pubkey], limit: 5 },
      ];
      const { events } = await this.queryRelay(relayUrl, filters);
      for (const ev of events) {
        this.ingestAndEmit(ev, relayUrl);
      }
    });

    this.store.computeRelayCoveragePlan();
    return { ok: true, pubkey, refreshed: true };
  }

  /** Keep up to `maxLiveRelays` persistent live WebSocket subscriptions open on top seed + inbox relays. */
  private reconcileLiveSockets(): void {
    if (!this.running || !this.enableLiveSockets || this.maxLiveRelays <= 0) return;

    const plan = this.store.computeRelayCoveragePlan();
    const desired: string[] = [];
    const seen = new Set<string>();

    const add = (url: string) => {
      if (desired.length >= this.maxLiveRelays || seen.has(url) || this.isRelayInCooldown(url)) return;
      seen.add(url);
      desired.push(url);
    };

    // Half seed relays, half top non-seed community inbox relays!
    for (const u of this.seedRelays.slice(0, Math.ceil(this.maxLiveRelays / 2))) {
      add(u);
    }
    for (const target of plan.inboxTargets.filter((t) => !t.isSeed)) {
      add(target.relayUrl);
    }
    for (const u of this.seedRelays) {
      add(u);
    }

    const desiredSet = new Set(desired);
    for (const [url, entry] of this.liveSockets.entries()) {
      if (!desiredSet.has(url)) {
        entry.closed = true;
        if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
        try {
          entry.ws?.close();
        } catch {
          // ignore
        }
        this.store.setRelayLiveStatus(url, false);
        this.liveSockets.delete(url);
      }
    }

    for (const url of desired) {
      if (!this.liveSockets.has(url)) {
        this.openLiveSocket(url);
      }
    }
  }

  private openLiveSocket(url: string): void {
    const entry: LiveSocketEntry = {
      url,
      ws: null,
      reconnectTimer: null,
      closed: false,
      connected: false,
      subId: `live_${Math.random().toString(36).slice(2, 9)}`,
      backoffMs: 5000,
    };
    this.liveSockets.set(url, entry);

    const connect = () => {
      if (entry.closed || !this.running) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      entry.ws = ws;

      ws.addEventListener('open', () => {
        if (entry.closed) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        entry.connected = true;
        entry.backoffMs = 5000;
        this.store.setRelayLiveStatus(url, true);

        const since = nowSec() - 30;
        const tipAuthors = this.store.getAllTipEnabledPubkeys().slice(0, 80);
        const filters: NostrFilter[] = [
          { kinds: [SCRUPLE_TIP_KIND, SCRUPLE_TIP_CONFIG_KIND], since },
          {
            kinds: [PUBLIC_NOSTR_KINDS.TEXT_NOTE, PUBLIC_NOSTR_KINDS.COMMENT],
            '#t': [...SCRUPLE_DISCOURSE_HASHTAGS],
            since,
          },
          ...(tipAuthors.length > 0
            ? [{ kinds: [PUBLIC_NOSTR_KINDS.TEXT_NOTE], authors: tipAuthors, since }]
            : []),
        ];
        try {
          ws.send(JSON.stringify(['REQ', entry.subId, ...filters]));
        } catch {
          // ignore
        }
      });

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as unknown[];
          if (
            Array.isArray(msg) &&
            msg[0] === 'EVENT' &&
            msg[1] === entry.subId &&
            msg[2] &&
            typeof msg[2] === 'object'
          ) {
            const incoming = msg[2] as NostrEvent;
            if (
              incoming.kind === PUBLIC_NOSTR_KINDS.TEXT_NOTE ||
              incoming.kind === PUBLIC_NOSTR_KINDS.COMMENT
            ) {
              const isTipEnabled = this.store.isPubkeyTipEnabled(incoming.pubkey);
              if (!matchScrupleDiscourse(incoming, { authorIsTipEnabled: isTipEnabled })) {
                return;
              }
            }
            this.ingestAndEmit(incoming, url);
          } else if (Array.isArray(msg) && msg[0] === 'CLOSED' && msg[1] === entry.subId) {
            try {
              ws.close();
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('error', () => {
        // close event will follow
      });

      ws.addEventListener('close', () => {
        entry.connected = false;
        entry.ws = null;
        this.store.setRelayLiveStatus(url, false);
        if (!entry.closed && this.running) {
          scheduleReconnect();
        }
      });
    };

    const scheduleReconnect = () => {
      if (entry.closed || !this.running) return;
      const delay = entry.backoffMs;
      entry.backoffMs = Math.min(entry.backoffMs * 2, 120_000);
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = null;
        connect();
      }, delay);
    };

    connect();
  }
}
