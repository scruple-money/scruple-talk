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
const HIT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MISS_TTL_MS = 5 * 60 * 1000; // 5 minutes
const BATCH_DEBOUNCE_MS = 100;
const QUERY_TIMEOUT_MS = 4000;

interface CachedProfileEntry {
  profile: UserProfile | null;
  fetchedAt: number;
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

export class ProfilePool {
  private relays: string[];
  private readonly cache = new Map<string, CachedProfileEntry>();
  private readonly inflight = new Set<string>();
  private readonly pendingQueue = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private pool: SimplePool | null = null;
  private readonly customFetcher?: ProfileFetcher;
  private readonly storageKey: string;

  constructor(options?: {
    relays?: readonly string[];
    fetcher?: ProfileFetcher;
    storageKey?: string;
  }) {
    this.relays = [...(options?.relays ?? DEFAULT_PROFILE_RELAYS)];
    this.customFetcher = options?.fetcher;
    this.storageKey = options?.storageKey ?? CACHE_STORAGE_KEY;
    this.hydrateFromStorage();
  }

  setRelays(relays: readonly string[]): void {
    const valid = relays.filter((r) => typeof r === 'string' && /^wss?:\/\//i.test(r.trim()));
    if (valid.length > 0) {
      this.relays = valid;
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

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getCached(pubkeyInput: string, nowMs = Date.now()): UserProfile | null {
    const pubkey = normalizePubkey(pubkeyInput);
    if (!pubkey) return null;
    const entry = this.cache.get(pubkey);
    if (!entry) return null;
    const ttl = entry.profile ? HIT_TTL_MS : MISS_TTL_MS;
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
    const ttl = entry.profile ? HIT_TTL_MS : MISS_TTL_MS;
    return nowMs - entry.fetchedAt <= ttl;
  }

  /** Directly inject a parsed profile (useful for tests or relay-provided metadata). */
  setProfile(profile: UserProfile, nowMs = Date.now()): void {
    const existing = this.cache.get(profile.pubkey);
    if (existing?.profile && existing.profile.updatedAt > profile.updatedAt) {
      return;
    }
    this.cache.set(profile.pubkey, { profile, fetchedAt: nowMs });
    this.persistToStorage();
    this.notify();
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
      const events = await this.fetchKind0Events(batch);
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
      for (const pk of batch) {
        const ev = newestByPubkey.get(pk);
        const parsed = ev ? parseKind0Profile(ev) : null;
        const existing = this.cache.get(pk);
        if (parsed) {
          if (!existing?.profile || parsed.updatedAt >= existing.profile.updatedAt) {
            this.cache.set(pk, { profile: parsed, fetchedAt: now });
          } else {
            this.cache.set(pk, { profile: existing.profile, fetchedAt: now });
          }
        } else {
          this.cache.set(pk, { profile: existing?.profile ?? null, fetchedAt: now });
        }
      }

      this.persistToStorage();
      this.notify();
    } catch {
      // Never block UI on external relay failure; cache short miss TTL
      const now = Date.now();
      for (const pk of batch) {
        const existing = this.cache.get(pk);
        this.cache.set(pk, { profile: existing?.profile ?? null, fetchedAt: now });
      }
      this.notify();
    } finally {
      for (const pk of batch) {
        this.inflight.delete(pk);
      }
    }
  }

  private async fetchKind0Events(pubkeys: string[]): Promise<NostrEvent[]> {
    if (this.customFetcher) {
      return this.customFetcher(this.relays, pubkeys);
    }

    if (!this.pool) {
      this.pool = new SimplePool();
    }

    const timeoutPromise = new Promise<NostrEvent[]>((resolve) => {
      setTimeout(() => resolve([]), QUERY_TIMEOUT_MS + 500);
    });

    const queryPromise = this.pool
      .querySync(
        this.relays,
        { kinds: [NOSTR_KINDS.METADATA], authors: pubkeys },
        { maxWait: QUERY_TIMEOUT_MS },
      )
      .then((evs) => evs as NostrEvent[])
      .catch(() => [] as NostrEvent[]);

    return Promise.race([queryPromise, timeoutPromise]);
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
        const ttl = entry.profile ? HIT_TTL_MS : MISS_TTL_MS;
        if (now - entry.fetchedAt <= ttl * 2) {
          this.cache.set(pk, entry);
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }

  private persistToStorage(): void {
    if (typeof window === 'undefined') return;
    try {
      const obj: Record<string, CachedProfileEntry> = {};
      let count = 0;
      for (const [pk, entry] of this.cache.entries()) {
        if (count >= 400) break;
        obj[pk] = entry;
        count += 1;
      }
      window.localStorage.setItem(this.storageKey, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }

  clearCache(): void {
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
