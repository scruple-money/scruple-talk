import { SimplePool } from 'nostr-tools';
import {
  DEFAULT_PROFILE_RELAYS,
  NOSTR_KINDS,
  normalizePubkey,
  pubkeyToNpub,
  truncateNpub,
  type NostrEvent,
  type UserProfile,
} from '@scruple-talk/shared';

const CACHE_STORAGE_KEY = 'scruple-talk:profiles:v1';
const HIT_TTL_MS = 30 * 60 * 1000; // 30 minutes before background refresh
const STALE_STORAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days stale-while-revalidate for known profiles
const MISS_TTL_MS = 45 * 1000; // 45 seconds before retrying a missing pubkey
const EMPTY_BATCH_MISS_TTL_MS = 15 * 1000; // 15 seconds when an entire batch returned 0 events / errored
const BATCH_DEBOUNCE_MS = 100;
const QUERY_TIMEOUT_MS = 4000;
const SERVER_FALLBACK_TIMEOUT_MS = 2000;
const MAX_AUTHORS_PER_QUERY = 50;
const STORAGE_PERSIST_DEBOUNCE_MS = 500;
const MAX_PERSISTED_PROFILES = 400;

function profilesEqual(
  a: UserProfile | null | undefined,
  b: UserProfile | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pubkey === b.pubkey &&
    a.npub === b.npub &&
    a.name === b.name &&
    a.displayName === b.displayName &&
    a.picture === b.picture &&
    a.nip05 === b.nip05 &&
    a.about === b.about &&
    a.lud16 === b.lud16 &&
    a.updatedAt === b.updatedAt
  );
}

function hasAnyProfileMetadata(profile: UserProfile | null | undefined): boolean {
  if (!profile) return false;
  return Boolean(
    profile.displayName ||
      profile.name ||
      profile.picture ||
      profile.nip05 ||
      profile.about ||
      profile.lud16,
  );
}

function chunkPubkeys(pubkeys: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < pubkeys.length; i += size) {
    chunks.push(pubkeys.slice(i, i + size));
  }
  return chunks;
}

interface CachedProfileEntry {
  profile: UserProfile | null;
  fetchedAt: number;
  missTtlMs?: number;
}

interface ServerProfileRecord {
  pubkey?: string;
  npub?: string;
  name?: string | null;
  displayName?: string | null;
  picture?: string | null;
  nip05?: string | null;
  about?: string | null;
  lud16?: string | null;
  updatedAt?: number;
}

export interface AvatarMonogramModel {
  bg: string;
  ring: string;
  fg: string;
  initials: string;
  patternSeed: number;
}

const ARCHIVAL_PALETTE: ReadonlyArray<{ bg: string; ring: string; fg: string }> = [
  { bg: '#78a47b', ring: '#59613f', fg: '#faf7ef' }, // Sage
  { bg: '#a83a1e', ring: '#7d2a15', fg: '#faf7ef' }, // Rust
  { bg: '#59613f', ring: '#1e2a21', fg: '#faf7ef' }, // Olive
  { bg: '#a8863a', ring: '#6f6959', fg: '#faf7ef' }, // Gold
  { bg: '#1e2a21', ring: '#78a47b', fg: '#f3efe4' }, // Wordmark ink
  { bg: '#3d392c', ring: '#a8863a', fg: '#f3efe4' }, // Warm ink-2
];

export function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function generateAvatarModel(pubkey: string, displayName?: string): AvatarMonogramModel {
  const clean = normalizePubkey(pubkey) ?? pubkey;
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  const swatch = ARCHIVAL_PALETTE[hash % ARCHIVAL_PALETTE.length];

  let initials = '℈';
  if (displayName && displayName.trim().length > 0 && !displayName.startsWith('npub1')) {
    const words = displayName
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    if (words.length >= 2) {
      initials = `${words[0][0]}${words[1][0]}`.toUpperCase();
    } else if (words.length === 1) {
      initials = words[0].slice(0, 2).toUpperCase();
    }
  } else if (clean.length >= 2) {
    initials = clean.slice(0, 2).toUpperCase();
  }

  return {
    bg: swatch.bg,
    ring: swatch.ring,
    fg: swatch.fg,
    initials,
    patternSeed: hash,
  };
}

export function getDisplayName(pubkey: string, profile?: UserProfile | null): string {
  const dn = profile?.displayName?.trim();
  if (dn) return dn;
  const n = profile?.name?.trim();
  if (n) return n;
  return truncateNpub(pubkey, 10, 6);
}

export function parseKind0Profile(event: NostrEvent): UserProfile | null {
  if (event.kind !== NOSTR_KINDS.METADATA) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey) return null;

  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(event.content);
    if (!parsed || typeof parsed !== 'object') return null;
    meta = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const pickStr = (key: string): string | undefined => {
    const val = meta[key];
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
  };

  const pictureRaw = pickStr('picture');
  const picture = pictureRaw && isSafeHttpUrl(pictureRaw) ? pictureRaw : undefined;

  return {
    pubkey,
    npub: pubkeyToNpub(pubkey),
    name: pickStr('name'),
    displayName: pickStr('display_name') ?? pickStr('displayName'),
    picture,
    nip05: pickStr('nip05'),
    about: pickStr('about'),
    lud16: pickStr('lud16'),
    updatedAt: event.created_at,
  };
}

export type ProfileFetcher = (relays: string[], pubkeys: string[]) => Promise<NostrEvent[]>;

export interface ProfileSubscribePool {
  subscribe: (
    relays: string[],
    filter: { kinds: number[]; authors: string[] },
    params: {
      onevent?: (event: NostrEvent) => void;
      oneose?: () => void;
      onclose?: (reasons: unknown) => void;
      maxWait?: number;
    },
  ) => { close: (reason?: string) => void | Promise<void> };
}

export class ProfilePool {
  private relays: string[];
  private readonly cache = new Map<string, CachedProfileEntry>();
  private readonly inflight = new Set<string>();
  private readonly pendingQueue = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly pubkeyListeners = new Map<string, Set<() => void>>();
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPersistedAt = 0;
  private pagehideBound = false;
  private pool: ProfileSubscribePool | null = null;
  private readonly customFetcher?: ProfileFetcher;
  private readonly useServerFallback: boolean;
  private readonly queryTimeoutMs: number;
  private readonly storageKey: string;
  private readonly handlePageHide = (): void => {
    this.flushPersist();
  };

  constructor(options?: {
    relays?: readonly string[];
    fetcher?: ProfileFetcher;
    pool?: ProfileSubscribePool;
    useServerFallback?: boolean;
    queryTimeoutMs?: number;
    storageKey?: string;
  }) {
    this.relays = [...(options?.relays ?? DEFAULT_PROFILE_RELAYS)];
    this.customFetcher = options?.fetcher;
    this.pool = options?.pool ?? null;
    this.useServerFallback =
      options?.useServerFallback ?? (!options?.fetcher && !options?.pool);
    this.queryTimeoutMs = options?.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
    this.storageKey = options?.storageKey ?? CACHE_STORAGE_KEY;
    this.hydrateFromStorage();
  }

  setRelays(relays: readonly string[]): void {
    const valid: string[] = [];
    const seen = new Set<string>();
    for (const raw of relays) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!/^wss?:\/\//i.test(trimmed)) continue;
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        valid.push(trimmed);
      }
    }
    if (valid.length === 0) return;

    const changed =
      valid.length !== this.relays.length ||
      valid.some((url, idx) => url !== this.relays[idx]);
    this.relays = valid;

    if (changed) {
      // Clear cached null misses so previously unresolved pubkeys can retry on the updated relay list
      const retryPubkeys: string[] = [];
      for (const [pk, entry] of Array.from(this.cache.entries())) {
        if (!entry.profile) {
          this.cache.delete(pk);
          if (this.pubkeyListeners.has(pk)) {
            retryPubkeys.push(pk);
          }
        }
      }
      if (retryPubkeys.length > 0) {
        this.request(retryPubkeys);
      }
    }
  }

  getRelays(): string[] {
    return [...this.relays];
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribePubkey(pubkeyInput: string, listener: () => void): () => void {
    const pubkey = normalizePubkey(pubkeyInput);
    if (!pubkey) return () => {};
    let set = this.pubkeyListeners.get(pubkey);
    if (!set) {
      set = new Set();
      this.pubkeyListeners.set(pubkey, set);
    }
    set.add(listener);
    return () => {
      const current = this.pubkeyListeners.get(pubkey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.pubkeyListeners.delete(pubkey);
      }
    };
  }

  private notify(changedPubkeys?: Iterable<string>): void {
    if (changedPubkeys) {
      const notified = new Set<() => void>();
      for (const pk of changedPubkeys) {
        const set = this.pubkeyListeners.get(pk);
        if (!set) continue;
        for (const listener of Array.from(set)) {
          if (!notified.has(listener)) {
            notified.add(listener);
            listener();
          }
        }
      }
    } else {
      for (const set of Array.from(this.pubkeyListeners.values())) {
        for (const listener of Array.from(set)) {
          listener();
        }
      }
    }

    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  getCached(pubkeyInput: string, nowMs = Date.now()): UserProfile | null {
    const pubkey = normalizePubkey(pubkeyInput);
    if (!pubkey) return null;
    const entry = this.cache.get(pubkey);
    if (!entry) return null;
    const ttl = entry.profile ? HIT_TTL_MS : (entry.missTtlMs ?? MISS_TTL_MS);
    if (nowMs - entry.fetchedAt > ttl) {
      return entry.profile; // Return stale profile while refresh runs
    }
    return entry.profile;
  }

  isFresh(pubkeyInput: string, nowMs = Date.now()): boolean {
    const pubkey = normalizePubkey(pubkeyInput);
    if (!pubkey) return false;
    const entry = this.cache.get(pubkey);
    if (!entry) return false;
    const ttl = entry.profile ? HIT_TTL_MS : (entry.missTtlMs ?? MISS_TTL_MS);
    return nowMs - entry.fetchedAt <= ttl;
  }

  /** Directly inject a parsed profile (useful for tests or relay-provided metadata). */
  setProfile(profile: UserProfile, nowMs = Date.now()): void {
    const pubkey = normalizePubkey(profile.pubkey) ?? profile.pubkey;
    const normalized = pubkey === profile.pubkey ? profile : { ...profile, pubkey };
    const existing = this.cache.get(pubkey);
    if (existing?.profile && existing.profile.updatedAt > normalized.updatedAt) {
      return;
    }
    if (existing?.profile && !hasAnyProfileMetadata(normalized) && hasAnyProfileMetadata(existing.profile)) {
      return;
    }
    const changed = !profilesEqual(existing?.profile ?? null, normalized);
    this.cache.set(pubkey, { profile: normalized, fetchedAt: nowMs });
    this.schedulePersist();
    if (changed) {
      this.notify([pubkey]);
    }
  }

  /** Queue one or more pubkeys for debounced external relay kind:0 hydration. */
  request(pubkeys: Iterable<string>): void {
    let added = false;
    const now = Date.now();
    for (const raw of pubkeys) {
      const pk = normalizePubkey(raw);
      if (!pk) continue;
      if (this.isFresh(pk, now) || this.inflight.has(pk) || this.pendingQueue.has(pk)) {
        continue;
      }
      this.pendingQueue.add(pk);
      added = true;
    }

    if (added && this.batchTimer === null) {
      this.batchTimer = setTimeout(() => {
        this.batchTimer = null;
        void this.flushBatch();
      }, BATCH_DEBOUNCE_MS);
    }
  }

  private applyIncomingEvent(ev: NostrEvent, now: number): boolean {
    if (ev.kind !== NOSTR_KINDS.METADATA) return false;
    const parsed = parseKind0Profile(ev);
    if (!parsed) return false;

    const existing = this.cache.get(parsed.pubkey);
    const prevProfile = existing?.profile ?? null;

    if (prevProfile && parsed.updatedAt < prevProfile.updatedAt) {
      return false;
    }
    if (prevProfile && !hasAnyProfileMetadata(parsed) && hasAnyProfileMetadata(prevProfile)) {
      return false;
    }

    this.cache.set(parsed.pubkey, { profile: parsed, fetchedAt: now });
    if (!profilesEqual(prevProfile, parsed)) {
      this.schedulePersist();
      this.notify([parsed.pubkey]);
      return true;
    }
    return false;
  }

  async flushBatch(): Promise<void> {
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.pendingQueue.size === 0 || this.relays.length === 0) return;

    const batch = Array.from(this.pendingQueue);
    this.pendingQueue.clear();
    for (const pk of batch) {
      this.inflight.add(pk);
    }

    try {
      const chunks = chunkPubkeys(batch, MAX_AUTHORS_PER_QUERY);
      await Promise.all(chunks.map((chunk) => this.flushChunk(chunk)));
    } finally {
      for (const pk of batch) {
        this.inflight.delete(pk);
      }
    }
  }

  private async flushChunk(chunk: string[]): Promise<void> {
    const chunkSet = new Set(chunk);
    const receivedPubkeys = new Set<string>();

    const serverPromise = this.useServerFallback
      ? this.fetchServerCachedProfiles(chunk).then((serverProfiles) => {
          const now = Date.now();
          for (const profile of serverProfiles) {
            if (!chunkSet.has(profile.pubkey)) continue;
            receivedPubkeys.add(profile.pubkey);
            this.setProfile(profile, now);
          }
          return serverProfiles.length;
        })
      : Promise.resolve(0);

    try {
      const events = await this.fetchKind0Events(chunk, (ev) => {
        if (ev.kind !== NOSTR_KINDS.METADATA) return;
        const pk = normalizePubkey(ev.pubkey);
        if (!pk || !chunkSet.has(pk)) return;
        receivedPubkeys.add(pk);
        this.applyIncomingEvent(ev, Date.now());
      });

      const serverHitCount = await serverPromise;

      const newestByPubkey = new Map<string, NostrEvent>();
      for (const ev of events) {
        if (ev.kind !== NOSTR_KINDS.METADATA) continue;
        const pk = normalizePubkey(ev.pubkey);
        if (!pk) continue;
        const prev = newestByPubkey.get(pk);
        if (!prev || ev.created_at > prev.created_at) {
          newestByPubkey.set(pk, ev);
        }
      }

      const now = Date.now();
      const changedPubkeys: string[] = [];
      const hadAnyResults = events.length > 0 || serverHitCount > 0 || receivedPubkeys.size > 0;
      const missTtlMs = hadAnyResults ? MISS_TTL_MS : EMPTY_BATCH_MISS_TTL_MS;

      for (const pk of chunk) {
        const ev = newestByPubkey.get(pk);
        const parsed = ev ? parseKind0Profile(ev) : null;
        const existing = this.cache.get(pk);
        const prevProfile = existing?.profile ?? null;
        let nextProfile: UserProfile | null;
        if (parsed) {
          if (
            (!prevProfile || parsed.updatedAt >= prevProfile.updatedAt) &&
            (hasAnyProfileMetadata(parsed) || !hasAnyProfileMetadata(prevProfile))
          ) {
            nextProfile = parsed;
          } else {
            nextProfile = prevProfile;
          }
        } else {
          nextProfile = prevProfile;
        }
        this.cache.set(pk, {
          profile: nextProfile,
          fetchedAt: now,
          ...(nextProfile ? {} : { missTtlMs }),
        });
        if (!profilesEqual(prevProfile, nextProfile)) {
          changedPubkeys.push(pk);
        }
      }

      if (hadAnyResults || changedPubkeys.length > 0) {
        this.schedulePersist();
      }
      if (changedPubkeys.length > 0) {
        this.notify(changedPubkeys);
      }
    } catch {
      await serverPromise.catch(() => 0);
      // Never block UI on external relay failure; cache short miss TTL
      const now = Date.now();
      for (const pk of chunk) {
        const existing = this.cache.get(pk);
        const profile = existing?.profile ?? null;
        this.cache.set(pk, {
          profile,
          fetchedAt: now,
          ...(profile ? {} : { missTtlMs: EMPTY_BATCH_MISS_TTL_MS }),
        });
      }
    }
  }

  private async fetchServerCachedProfiles(pubkeys: string[]): Promise<UserProfile[]> {
    if (typeof window === 'undefined' || typeof fetch !== 'function' || pubkeys.length === 0) {
      return [];
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), SERVER_FALLBACK_TIMEOUT_MS)
      : null;
    try {
      const qs = encodeURIComponent(pubkeys.join(','));
      const res = await fetch(`/api/nostr/profiles?pubkeys=${qs}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { profiles?: Record<string, ServerProfileRecord> };
      if (!data || !data.profiles || typeof data.profiles !== 'object') return [];

      const out: UserProfile[] = [];
      for (const raw of Object.values(data.profiles)) {
        if (!raw || typeof raw.pubkey !== 'string') continue;
        const pk = normalizePubkey(raw.pubkey);
        if (!pk) continue;
        const pictureRaw = typeof raw.picture === 'string' ? raw.picture.trim() : undefined;
        const picture = pictureRaw && isSafeHttpUrl(pictureRaw) ? pictureRaw : undefined;
        const profile: UserProfile = {
          pubkey: pk,
          npub: typeof raw.npub === 'string' && raw.npub ? raw.npub : pubkeyToNpub(pk),
          name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined,
          displayName:
            typeof raw.displayName === 'string' && raw.displayName.trim()
              ? raw.displayName.trim()
              : undefined,
          picture,
          nip05: typeof raw.nip05 === 'string' && raw.nip05.trim() ? raw.nip05.trim() : undefined,
          about: typeof raw.about === 'string' && raw.about.trim() ? raw.about.trim() : undefined,
          lud16: typeof raw.lud16 === 'string' && raw.lud16.trim() ? raw.lud16.trim() : undefined,
          updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
        };
        if (hasAnyProfileMetadata(profile)) {
          out.push(profile);
        }
      }
      return out;
    } catch {
      return [];
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async fetchKind0Events(
    pubkeys: string[],
    onEvent?: (event: NostrEvent) => void,
  ): Promise<NostrEvent[]> {
    if (this.customFetcher) {
      return this.customFetcher(this.relays, pubkeys);
    }

    if (!this.pool) {
      this.pool = new SimplePool() as unknown as ProfileSubscribePool;
    }

    // Stream kind:0 events directly via subscribe() so fast relays deliver profiles immediately
    // and slow/dead relays timing out NEVER discard events already collected.
    return await new Promise<NostrEvent[]>((resolve) => {
      const collected: NostrEvent[] = [];
      let settled = false;
      let subCloser: { close: (reason?: string) => void | Promise<void> } | null = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (subCloser) {
          try {
            void Promise.resolve(subCloser.close('profile-batch-done')).catch(() => {});
          } catch {
            // ignore close errors
          }
        }
        resolve(collected);
      };

      const deadlineTimer = setTimeout(finish, this.queryTimeoutMs);

      try {
        subCloser = this.pool!.subscribe(
          this.relays,
          { kinds: [NOSTR_KINDS.METADATA], authors: pubkeys },
          {
            maxWait: this.queryTimeoutMs,
            onevent: (ev) => {
              collected.push(ev);
              onEvent?.(ev);
            },
            oneose: () => {
              finish();
            },
            onclose: () => {
              finish();
            },
          },
        );
      } catch {
        finish();
      }
    });
  }

  private hydrateFromStorage(): void {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, CachedProfileEntry>;
      if (!parsed || typeof parsed !== 'object') return;
      const now = Date.now();
      for (const [pk, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry.fetchedAt !== 'number') continue;
        // Never restore cached null misses from storage; only keep known-good profiles
        if (!entry.profile) continue;
        if (now - entry.fetchedAt <= STALE_STORAGE_TTL_MS) {
          this.cache.set(pk, { profile: entry.profile, fetchedAt: entry.fetchedAt });
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }

  private bindPageHide(): void {
    if (this.pagehideBound) return;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', this.handlePageHide);
      this.pagehideBound = true;
    }
  }

  private unbindPageHide(): void {
    if (!this.pagehideBound) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.handlePageHide);
    }
    this.pagehideBound = false;
  }

  private schedulePersist(): void {
    if (typeof window === 'undefined') return;
    const now = Date.now();
    if (
      this.persistTimer === null &&
      (this.lastPersistedAt === 0 || now - this.lastPersistedAt >= STORAGE_PERSIST_DEBOUNCE_MS)
    ) {
      this.persistToStorage();
      return;
    }

    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
    }
    this.bindPageHide();
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.unbindPageHide();
      this.persistToStorage();
    }, STORAGE_PERSIST_DEBOUNCE_MS);
  }

  /** Immediately flush any pending debounced localStorage persistence. */
  flushPersist(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.unbindPageHide();
      this.persistToStorage();
    }
  }

  private persistToStorage(): void {
    if (typeof window === 'undefined') return;
    this.lastPersistedAt = Date.now();
    try {
      const populated: Array<[string, CachedProfileEntry]> = [];
      for (const [pk, entry] of this.cache.entries()) {
        if (!entry.profile) continue;
        populated.push([pk, { profile: entry.profile, fetchedAt: entry.fetchedAt }]);
      }
      populated.sort((a, b) => b[1].fetchedAt - a[1].fetchedAt);

      const obj: Record<string, CachedProfileEntry> = {};
      for (let i = 0; i < populated.length && i < MAX_PERSISTED_PROFILES; i += 1) {
        const [pk, entry] = populated[i];
        obj[pk] = entry;
      }
      window.localStorage.setItem(this.storageKey, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }

  clearCache(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.unbindPageHide();
    this.lastPersistedAt = 0;
    this.cache.clear();
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(this.storageKey);
      } catch {
        // ignore
      }
    }
    this.notify();
  }
}

export const profilePool = new ProfilePool();
