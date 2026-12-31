// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeScashToken,
  encodeStegoPeanut,
  pubkeyToNpub,
  type NostrOverviewDTO,
  type NostrThreadResponseDTO,
} from '@scruple-talk/shared';
import { matchRoute } from '../src/lib/routes';

const ALICE_PK = 'a'.repeat(64);
const BOB_PK = 'b'.repeat(64);
const ROOT_ID = '1'.repeat(64);
const K1_REPLY_ID = '2'.repeat(64);
const K1111_REPLY_ID = '3'.repeat(64);

const authMock = {
  signer: {
    mode: 'nip07' as const,
    supportsNip44: true,
    getPublicKey: vi.fn(async () => ALICE_PK),
    signEvent: vi.fn(),
    nip44Encrypt: vi.fn(),
    nip44Decrypt: vi.fn(),
    disconnect: vi.fn(),
  },
  mode: 'nip07' as const,
  pubkey: ALICE_PK as string | null,
  npub: pubkeyToNpub(ALICE_PK) as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null,
  bunkerAuthUrl: null,
  error: null,
  nip07Detected: true,
  refreshNip07Detection: vi.fn(() => true),
  connectNip07: vi.fn(async () => true),
  connectBunker: vi.fn(async () => true),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authMock,
}));

vi.mock('../src/lib/nostr-api', () => ({
  fetchNostrOverview: vi.fn(async (): Promise<NostrOverviewDTO> => ({
    stats: {
      period: '30d',
      periodStartTs: 1796000000,
      generatedAt: 1798670000,
      bucketSize: 'day',
      totals: {
        verifiedGrains: 150_000,
        verifiedTipCount: 3,
        verifiedNoteCount: 3,
        saltAttributedGrains: 150_000,
        saltAttributedTipCount: 3,
        uniqueTippers: 2,
        uniqueRecipients: 1,
        averageTipGrains: 50_000,
        largestTipGrains: 100_000,
        pendingConfigCount: 0,
        mismatchCount: 0,
        refundableOnlyCount: 0,
        invalidTokenCount: 0,
      },
      previousPeriod: {
        verifiedGrains: 75_000,
        verifiedTipCount: 1,
        grainsChangePct: 100,
      },
      buckets: [
        { bucketTs: 1798500000, verifiedGrains: 50_000, tipCount: 1, noteCount: 1, saltAttributedGrains: 50_000 },
        { bucketTs: 1798586400, verifiedGrains: 100_000, tipCount: 2, noteCount: 2, saltAttributedGrains: 100_000 },
      ],
      mints: [
        {
          fedId: '9'.repeat(64),
          url: 'https://scruple.satoshirouter.com',
          verifiedGrains: 150_000,
          tipCount: 3,
          noteCount: 3,
          enabledUserCount: 12,
        },
      ],
      topRecipients: [
        { pubkey: ALICE_PK, verifiedGrains: 150_000, tipCount: 3, noteCount: 3, lastTipAt: 1798669000 },
      ],
      topTippers: [
        { pubkey: BOB_PK, verifiedGrains: 150_000, tipCount: 3, noteCount: 3, lastTipAt: 1798669000 },
      ],
      largestTips: [],
      profiles: {
        [ALICE_PK]: {
          pubkey: ALICE_PK,
          npub: pubkeyToNpub(ALICE_PK),
          name: 'alice',
          displayName: 'Alice Scruple',
          about: null,
          picture: null,
          banner: null,
          nip05: 'alice@scruple.money',
          lud16: null,
          tipsEnabled: true,
          tipConfigSource: 'kind10022',
          sqisignPk: 'a'.repeat(166),
          mints: [],
          updatedAt: 1798660000,
        },
        [BOB_PK]: {
          pubkey: BOB_PK,
          npub: pubkeyToNpub(BOB_PK),
          name: 'bob',
          displayName: 'Bob Miner',
          about: null,
          picture: null,
          banner: null,
          nip05: null,
          lud16: null,
          tipsEnabled: true,
          tipConfigSource: 'kind0',
          sqisignPk: 'b'.repeat(166),
          mints: [],
          updatedAt: 1798660000,
        },
      },
    },
    indexer: {
      running: true,
      sweepInProgress: false,
      lastSweepAt: 1798669900,
      lastSearchSweepAt: 1798669900,
      liveRelayCount: 6,
      monitoredRelayCount: 24,
      inboxRelayCount: 18,
      tipEnabledCount: 12,
      totalEventsStored: 420,
      totalFeedNotes: 65,
    },
    recentFeed: [
      {
        eventId: ROOT_ID,
        pubkey: ALICE_PK,
        kind: 1,
        createdAt: 1798669500,
        content: 'Mining #scruple on RandomX!',
        rootId: null,
        parentId: null,
        isReply: false,
        matchReason: 'hashtag',
        replyCount: 2,
        kind1ReplyCount: 1,
        kind1111ReplyCount: 1,
        reactionCount: 1,
        tipCount: 1,
        tipGrainsTotal: 50_000,
        lastActivityAt: 1798669600,
        tags: [['t', 'scruple']],
        relayHint: 'wss://relay.primal.net',
        reactions: [{ emoji: '🔥', count: 1, pubkeys: [BOB_PK], myEventId: null }],
        recentTips: [],
      },
    ],
    recentTips: [],
    recentlyEnabled: [],
    profiles: {
      [ALICE_PK]: {
        pubkey: ALICE_PK,
        npub: pubkeyToNpub(ALICE_PK),
        name: 'alice',
        displayName: 'Alice Scruple',
        about: null,
        picture: null,
        banner: null,
        nip05: 'alice@scruple.money',
        lud16: null,
        tipsEnabled: true,
        tipConfigSource: 'kind10022',
        sqisignPk: 'a'.repeat(166),
        mints: [],
        updatedAt: 1798660000,
      },
    },
  })),
  fetchNostrThread: vi.fn(async (): Promise<NostrThreadResponseDTO> => ({
    root: {
      eventId: ROOT_ID,
      pubkey: ALICE_PK,
      kind: 1,
      createdAt: 1798669000,
      content: 'Root Scruple note for mixed replies!',
      rootId: null,
      parentId: null,
      isReply: false,
      matchReason: 'hashtag',
      replyCount: 2,
      kind1ReplyCount: 1,
      kind1111ReplyCount: 1,
      reactionCount: 0,
      tipCount: 0,
      tipGrainsTotal: 0,
      lastActivityAt: 1798669500,
      tags: [['t', 'scruple']],
      relayHint: 'wss://relay.primal.net',
      reactions: [],
      recentTips: [],
    },
    focusEventId: ROOT_ID,
    replies: [
      {
        eventId: K1_REPLY_ID,
        kind: 1,
        pubkey: BOB_PK,
        createdAt: 1798669100,
        rootEventId: ROOT_ID,
        rootKind: 1,
        rootPubkey: ALICE_PK,
        parentEventId: ROOT_ID,
        parentKind: 1,
        parentPubkey: ALICE_PK,
        content: 'Standard NIP-10 kind 1 reply',
        relayHint: null,
        tags: [],
        reactions: [],
        tipCount: 0,
        tipGrainsTotal: 0,
        tips: [],
      },
      {
        eventId: K1111_REPLY_ID,
        kind: 1111,
        pubkey: ALICE_PK,
        createdAt: 1798669200,
        rootEventId: ROOT_ID,
        rootKind: 1,
        rootPubkey: ALICE_PK,
        parentEventId: K1_REPLY_ID,
        parentKind: 1,
        parentPubkey: BOB_PK,
        content: 'Scoped NIP-22 kind 1111 comment',
        relayHint: null,
        tags: [],
        reactions: [],
        tipCount: 0,
        tipGrainsTotal: 0,
        tips: [],
      },
    ],
    profiles: {
      [ALICE_PK]: {
        pubkey: ALICE_PK,
        npub: pubkeyToNpub(ALICE_PK),
        name: 'alice',
        displayName: 'Alice Scruple',
        about: null,
        picture: null,
        banner: null,
        nip05: null,
        lud16: null,
        tipsEnabled: true,
        tipConfigSource: 'kind10022',
        sqisignPk: 'a'.repeat(166),
        mints: [],
        updatedAt: 1798660000,
      },
      [BOB_PK]: {
        pubkey: BOB_PK,
        npub: pubkeyToNpub(BOB_PK),
        name: 'bob',
        displayName: 'Bob Miner',
        about: null,
        picture: null,
        banner: null,
        nip05: null,
        lud16: null,
        tipsEnabled: false,
        tipConfigSource: null,
        sqisignPk: null,
        mints: [],
        updatedAt: 1798660000,
      },
    },
    targetRelays: ['wss://relay.primal.net'],
    hydratedFromRelays: false,
  })),
  fetchNostrStats: vi.fn(),
  fetchNostrFeed: vi.fn(),
  fetchNostrDirectory: vi.fn(),
  fetchNostrTipsLedger: vi.fn(),
  fetchNostrRelays: vi.fn(),
  fetchNostrProfileDetail: vi.fn(),
  lookupNostrPubkey: vi.fn(),
  addNostrCustomRelay: vi.fn(),
  triggerNostrSync: vi.fn(),
  ingestPublicNostrEvent: vi.fn(),
  subscribeNostrStream: vi.fn(() => () => {}),
}));

import { NostrNoteCard } from '../src/components/NostrNoteCard';
import { NostrReplyComposer } from '../src/components/NostrReplyComposer';
import { NostrDashboardPage } from '../src/pages/NostrDashboardPage';
import { NostrThreadPage } from '../src/pages/NostrThreadPage';

describe('Scruple Nostr Dashboard routes, dual-kind composer, overview & thread view', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it('matches all /nostr routes cleanly', () => {
    expect(matchRoute('/nostr')).toEqual({ view: 'nostr', tab: 'overview' });
    expect(matchRoute('/nostr/feed')).toEqual({ view: 'nostr', tab: 'feed' });
    expect(matchRoute('/nostr/directory')).toEqual({ view: 'nostr', tab: 'directory' });
    expect(matchRoute('/nostr/tips')).toEqual({ view: 'nostr', tab: 'tips' });
    expect(matchRoute('/nostr/relays')).toEqual({ view: 'nostr', tab: 'relays' });
    expect(matchRoute(`/nostr/thread/${ROOT_ID}`)).toEqual({
      view: 'nostr-thread',
      eventId: ROOT_ID,
    });
    expect(matchRoute(`/nostr/u/${ALICE_PK}`)).toEqual({
      view: 'nostr-profile',
      pubkeyParam: ALICE_PK,
    });
  });

  it('allows kind:1 & kind:1111 toggle on kind:1 parent, and locks kind:1111 when replying to kind:1111', () => {
    act(() => {
      root.render(
        React.createElement(NostrReplyComposer, {
          replyTo: {
            rootId: ROOT_ID,
            rootKind: 1,
            rootPubkey: ALICE_PK,
            parentId: ROOT_ID,
            parentKind: 1,
            parentPubkey: ALICE_PK,
          },
          onOpenAuth: () => {},
        }),
      );
    });

    const k1Btn = container.querySelector('[data-testid="reply-kind-1-btn"]') as HTMLButtonElement;
    const k1111Btn = container.querySelector('[data-testid="reply-kind-1111-btn"]') as HTMLButtonElement;
    expect(k1Btn.disabled).toBe(false);
    expect(k1Btn.className).toContain('active');
    act(() => {
      k1111Btn.click();
    });
    expect(k1111Btn.className).toContain('active');

    // Now render replying to a kind:1111 comment -> kind:1 button must be disabled!
    act(() => {
      root.render(
        React.createElement(NostrReplyComposer, {
          replyTo: {
            rootId: ROOT_ID,
            rootKind: 1,
            rootPubkey: ALICE_PK,
            parentId: K1111_REPLY_ID,
            parentKind: 1111,
            parentPubkey: ALICE_PK,
          },
          onOpenAuth: () => {},
        }),
      );
    });
    const k1BtnLocked = container.querySelector('[data-testid="reply-kind-1-btn"]') as HTMLButtonElement;
    const k1111BtnLocked = container.querySelector('[data-testid="reply-kind-1111-btn"]') as HTMLButtonElement;
    expect(k1BtnLocked.disabled).toBe(true);
    expect(k1111BtnLocked.className).toContain('active');
  });

  it('renders NostrDashboardPage overview with KPIs, chart, and feed note card', async () => {
    await act(async () => {
      root.render(
        React.createElement(NostrDashboardPage, {
          initialTab: 'overview',
          onNavigate: () => {},
          onOpenAuth: () => {},
        }),
      );
    });

    expect(container.querySelector('[data-testid="nostr-dashboard-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nostr-kpi-grid"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nostr-tip-chart"]')).not.toBeNull();
    expect(container.textContent).toContain('Alice Scruple');
    expect(container.textContent).toContain('Mining #scruple on RandomX!');
    expect(container.textContent).toContain('scruple.satoshirouter.com');
    expect(container.textContent).toContain('150,000 grains');
    expect(container.textContent).not.toContain('0.0015');
  });

  it('renders NostrThreadPage with both kind:1 (NIP-10) and kind:1111 (NIP-22) replies', async () => {
    await act(async () => {
      root.render(
        React.createElement(NostrThreadPage, {
          eventId: ROOT_ID,
          onNavigate: () => {},
          onOpenAuth: () => {},
        }),
      );
    });

    const replies = container.querySelectorAll('[data-testid="nostr-thread-reply"]');
    expect(replies.length).toBe(2);
    expect(replies[0].getAttribute('data-reply-kind')).toBe('1');
    expect(replies[1].getAttribute('data-reply-kind')).toBe('1111');
    expect(container.textContent).toContain('Standard NIP-10 kind 1 reply');
    expect(container.textContent).toContain('Scoped NIP-22 kind 1111 comment');
  });

  it('decodes and displays embedded steganographic Scruple peanut tokens cleanly on NostrNoteCard', () => {
    const token = encodeScashToken({
      fedId: '9'.repeat(64),
      gatewayUrl: 'https://scruple.satoshirouter.com',
      memo: 'Life changing grains!',
      notes: [{ treeId: 0, leafIndex: 2, amount: 20_000n, secret: new Uint8Array(32).fill(4), lockDesc: null }],
    });
    const content = `Life-changjng grains! ${encodeStegoPeanut('🌾', token)}\n\n#scruple`;

    act(() => {
      root.render(
        React.createElement(NostrNoteCard, {
          item: {
            eventId: ROOT_ID,
            pubkey: ALICE_PK,
            kind: 1,
            createdAt: 1798682534,
            content,
            rootId: null,
            parentId: null,
            isReply: false,
            matchReason: 'hashtag',
            replyCount: 0,
            kind1ReplyCount: 0,
            kind1111ReplyCount: 0,
            reactionCount: 0,
            tipCount: 1,
            tipGrainsTotal: 10_000_000,
            lastActivityAt: 1798682573,
            tags: [['t', 'scruple']],
            relayHint: 'wss://relay.snort.social',
            reactions: [],
            recentTips: [],
          },
          profiles: {
            [ALICE_PK]: {
              pubkey: ALICE_PK,
              npub: pubkeyToNpub(ALICE_PK),
              name: 'daniel',
              displayName: 'Dr. The Daniel',
              about: null,
              picture: null,
              banner: null,
              nip05: null,
              lud16: null,
              tipsEnabled: true,
              tipConfigSource: 'kind10022',
              sqisignPk: 'a'.repeat(166),
              mints: [],
              updatedAt: 1798680000,
            },
          },
          onNavigate: () => {},
          onOpenAuth: () => {},
        }),
      );
    });

    expect(container.querySelector('[data-testid="nostr-peanut-badge"]')).not.toBeNull();
    expect(container.textContent).toContain('EMBEDDED ECASH PEANUT');
    expect(container.textContent).toContain('20,000 grains');
    expect(container.textContent).toContain('Life-changjng grains!');
  });
});
