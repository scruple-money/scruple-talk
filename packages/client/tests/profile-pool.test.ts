// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_RELAYS,
  NOSTR_KINDS,
  pubkeyToNpub,
  type NostrEvent,
} from '@scruple-talk/shared';
import { ProfilePool, type ProfileSubscribePool } from '../src/lib/profile-pool';

const ALICE = '1'.repeat(64);
const BOB = '2'.repeat(64);
const CAROL = '3'.repeat(64);

function makeKind0(pubkey: string, content: Record<string, unknown>, createdAt = 1_750_000_100): NostrEvent {
  return {
    id: `${pubkey.slice(0, 62)}01`,
    pubkey,
    created_at: createdAt,
    kind: NOSTR_KINDS.METADATA,
    tags: [],
    content: JSON.stringify(content),
    sig: 'f'.repeat(128),
  };
}

describe('ProfilePool resilience & username retention', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses healthy default profile relays without hanging dead relays', () => {
    expect(DEFAULT_PROFILE_RELAYS).toContain('wss://purplepag.es');
    expect(DEFAULT_PROFILE_RELAYS).toContain('wss://relay.primal.net');
    expect(DEFAULT_PROFILE_RELAYS).not.toContain('wss://relay.nostr.band');
    expect(DEFAULT_PROFILE_RELAYS).not.toContain('wss://nos.lol');
  });

  it('streams profiles incrementally and preserves received events even when slow relays time out', async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn();
    let capturedOnevent: ((ev: NostrEvent) => void) | undefined;

    const hangingPool: ProfileSubscribePool = {
      subscribe: (_relays, _filter, params) => {
        capturedOnevent = params.onevent;
        // Fast relay delivers Alice in 150ms, but slow/dead relay never fires oneose/onclose!
        setTimeout(() => {
          params.onevent?.(makeKind0(ALICE, { display_name: 'Alice Fast', name: 'alice' }));
        }, 150);
        return { close: closeSpy };
      },
    };

    const pool = new ProfilePool({
      relays: ['wss://purplepag.es', 'wss://dead.example'],
      pool: hangingPool,
      useServerFallback: false,
      queryTimeoutMs: 1000,
      storageKey: 'test-stream-timeout',
    });

    const aliceListener = vi.fn();
    pool.subscribePubkey(ALICE, aliceListener);
    pool.request([ALICE, BOB]);

    const flushPromise = pool.flushBatch();
    expect(capturedOnevent).toBeDefined();

    // After 150ms (well before 1000ms timeout), Alice is already cached and notified!
    await vi.advanceTimersByTimeAsync(150);
    expect(pool.getCached(ALICE)?.displayName).toBe('Alice Fast');
    expect(aliceListener).toHaveBeenCalledTimes(1);

    // Timeout fires at 1000ms, closes the stalled sub, and keeps Alice intact
    await vi.advanceTimersByTimeAsync(900);
    await flushPromise;

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(pool.getCached(ALICE)?.displayName).toBe('Alice Fast');
    expect(pool.getCached(BOB)).toBeNull();
  });

  it('never persists null misses to localStorage and retains known profiles across >1h reloads', async () => {
    const storageKey = 'test-no-null-persist';
    const pool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher: async () => [makeKind0(ALICE, { display_name: 'Alice Persistent' })],
      storageKey,
    });

    pool.request([ALICE, BOB]);
    await pool.flushBatch();
    pool.flushPersist();

    const storedRaw = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}') as Record<
      string,
      { profile: unknown; fetchedAt: number }
    >;
    expect(storedRaw[ALICE]?.profile).toBeTruthy();
    expect(storedRaw[BOB]).toBeUndefined();

    // Simulate a legacy storage snapshot containing a 2-hour-old known profile and a null miss
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        [ALICE]: {
          profile: {
            pubkey: ALICE,
            npub: pubkeyToNpub(ALICE),
            displayName: 'Alice Persistent',
            updatedAt: 1_750_000_100,
          },
          fetchedAt: twoHoursAgo,
        },
        [BOB]: {
          profile: null,
          fetchedAt: Date.now() - 5000,
        },
      }),
    );

    const restored = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher: async () => [],
      storageKey,
    });

    // Known profile survives reload (stale-while-revalidate), while legacy null miss is ignored
    expect(restored.getCached(ALICE)?.displayName).toBe('Alice Persistent');
    expect(restored.isFresh(ALICE)).toBe(false);
    expect(restored.getCached(BOB)).toBeNull();
    expect(restored.isFresh(BOB)).toBe(false);
  });

  it('chunks large author batches into groups of at most 50 pubkeys', async () => {
    const batchSizes: number[] = [];
    const pool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher: async (_relays, pubkeys) => {
        batchSizes.push(pubkeys.length);
        return [];
      },
      storageKey: 'test-chunking',
    });

    const pubkeys = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, 'a'));
    pool.request(pubkeys);
    await pool.flushBatch();

    expect(batchSizes).toEqual([50, 50, 20]);
  });

  it('clears cached misses and re-requests active subscribers when setRelays updates relays', async () => {
    let callCount = 0;
    const pool = new ProfilePool({
      relays: ['wss://initial.example'],
      fetcher: async (relays, pubkeys) => {
        callCount += 1;
        if (relays.includes('wss://better.example') && pubkeys.includes(BOB)) {
          return [makeKind0(BOB, { name: 'bob_recovered' })];
        }
        return [];
      },
      storageKey: 'test-set-relays-retry',
    });

    const bobListener = vi.fn();
    const unsub = pool.subscribePubkey(BOB, bobListener);

    pool.request([BOB]);
    await pool.flushBatch();
    expect(pool.getCached(BOB)).toBeNull();
    expect(callCount).toBe(1);

    // Updating relays clears Bob's miss entry and queues a retry for active subscribers
    pool.setRelays(['wss://better.example']);
    await pool.flushBatch();

    expect(pool.getCached(BOB)?.name).toBe('bob_recovered');
    expect(bobListener).toHaveBeenCalledTimes(1);
    expect(callCount).toBe(2);
    unsub();
  });

  it('hydrates profiles from /api/nostr/profiles server cache fallback when external relays miss', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          profiles: {
            [CAROL]: {
              pubkey: CAROL,
              npub: pubkeyToNpub(CAROL),
              displayName: 'Carol From Server',
              name: 'carol',
              updatedAt: 1_750_000_500,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const emptyPool: ProfileSubscribePool = {
      subscribe: (_relays, _filter, params) => {
        queueMicrotask(() => params.oneose?.());
        return { close: () => {} };
      },
    };

    const pool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      pool: emptyPool,
      useServerFallback: true,
      storageKey: 'test-server-fallback',
    });

    pool.request([CAROL]);
    await pool.flushBatch();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(`/api/nostr/profiles?pubkeys=${CAROL}`);
    expect(pool.getCached(CAROL)?.displayName).toBe('Carol From Server');
  });

  it('does not overwrite an existing populated profile with an empty kind:0 event', async () => {
    const pool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher: async () => [makeKind0(ALICE, {}, 1_750_000_999)],
      storageKey: 'test-empty-kind0-guard',
    });

    pool.setProfile(
      {
        pubkey: ALICE,
        npub: pubkeyToNpub(ALICE),
        displayName: 'Alice Original',
        updatedAt: 1_750_000_100,
      },
      Date.now() - 60 * 60 * 1000, // stale so request() triggers refresh
    );

    pool.request([ALICE]);
    await pool.flushBatch();

    expect(pool.getCached(ALICE)?.displayName).toBe('Alice Original');
  });
});
