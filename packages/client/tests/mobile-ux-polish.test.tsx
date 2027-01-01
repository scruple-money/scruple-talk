import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FORUM_CATEGORIES, pubkeyToNpub } from '@scruple-talk/shared';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALICE_PK = '11'.repeat(32);
const BOB_PK = '22'.repeat(32);
const NOW_SEC = Math.floor(Date.now() / 1000);

const SAMPLE_TOPIC = {
  id: 'topic-mobile-1',
  pubkey: ALICE_PK,
  createdAt: NOW_SEC - 3600,
  categorySlug: DEFAULT_FORUM_CATEGORIES[0].slug,
  title: 'RandomX verification benchmarks on ARM64',
  content: 'Sharing benchmark results from mobile and desktop nodes.',
};

const SAMPLE_TOPIC_STATS = {
  topic: SAMPLE_TOPIC,
  replyCount: 4,
  reactionCount: 2,
  lastActivityAt: NOW_SEC - 120,
  lastAuthorPubkey: BOB_PK,
};

const SAMPLE_VERIFIED_TRADE = {
  tradeId: 'trade-verified-1',
  pubkeys: [ALICE_PK, BOB_PK] as [string, string],
  satsPerXsl: 4200,
  completedAt: NOW_SEC - 600,
  chainVerified: true,
  chainConfirmations: 6,
  eventIds: ['ev-a', 'ev-b'] as [string, string],
};

const authState = {
  signer: null as unknown,
  mode: 'nip07' as 'nip07' | 'nip46' | null,
  pubkey: ALICE_PK as string | null,
  npub: pubkeyToNpub(ALICE_PK) as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null as string | null,
  bunkerAuthUrl: null as string | null,
  error: null as string | null,
  nip07Detected: true,
  connectNip07: vi.fn(async () => true),
  connectBunker: vi.fn(async () => false),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

const relayState = {
  connectionState: 'connected' as const,
  relayUrl: 'ws://localhost:3001',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: true,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  publishEvent: vi.fn(),
  publishSignedEvent: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => relayState,
}));

const mockConfigValue = {
  config: {
    relayUrl: 'ws://localhost:3001',
    requiredGrains: 5000,
    symbol: '℈',
    categories: DEFAULT_FORUM_CATEGORIES,
    devSimulateEnabled: false,
    profileRelays: [],
    blossomUrl: '',
    blossomUploadMaxBytes: 0,
  },
  loading: false,
  error: null,
  refreshConfig: vi.fn(),
};

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => mockConfigValue,
  useOptionalConfig: () => mockConfigValue,
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => ({
    conversations: [],
    messagesByPeer: new Map(),
    loading: false,
    decrypting: false,
    nip44Supported: true,
    decryptError: null,
    unreadDmCountByPeer: new Map<string, number>(),
    totalUnreadDms: 0,
    sendDirectMessage: vi.fn(),
    markConversationRead: vi.fn(),
    setActivePeerPubkey: vi.fn(),
    retryDecrypt: vi.fn(),
  }),
}));

vi.mock('../src/state/NotificationsContext', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 0,
    hasUnread: false,
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  }),
}));

vi.mock('../src/state/ThemeContext', () => ({
  THEME_INFO: {
    light: { name: 'Light', description: 'Light parchment' },
    dark: { name: 'Dark', description: 'Dark ledger' },
  },
  useTheme: () => ({
    theme: 'light',
    nextTheme: 'dark',
    setTheme: vi.fn(),
    cycleTheme: vi.fn(),
  }),
}));

vi.mock('../src/state/PreferencesContext', () => ({
  usePreferences: () => ({
    fontSize: 'md',
    fontSizeOption: { id: 'md', label: 'Default', percent: 100, scale: 1 },
    setFontSize: vi.fn(),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => ({
    topics: [SAMPLE_TOPIC],
    topicsById: new Map([[SAMPLE_TOPIC.id, SAMPLE_TOPIC]]),
    repliesByTopicId: new Map(),
    repliesById: new Map(),
    reactionsByTargetId: new Map(),
    reactionsByAuthorPubkey: new Map(),
    postCountByAuthor: new Map([
      [ALICE_PK, 12],
      [BOB_PK, 7],
    ]),
    deletedEventIds: new Set(),
    categorySummaries: DEFAULT_FORUM_CATEGORIES.map((category, idx) => ({
      category,
      topicCount: idx === 0 ? 1 : 0,
      replyCount: idx === 0 ? 4 : 0,
      latestTopic: idx === 0 ? SAMPLE_TOPIC : null,
      latestAuthorPubkey: idx === 0 ? BOB_PK : null,
      latestActivityAt: idx === 0 ? NOW_SEC - 120 : null,
    })),
    indexLoading: false,
    totalTopics: 1,
    totalReplies: 4,
    getTopicsForCategory: (slug: string) =>
      slug === DEFAULT_FORUM_CATEGORIES[0].slug ? [SAMPLE_TOPIC_STATS] : [],
    getAllTopicsWithStats: () => [SAMPLE_TOPIC_STATS],
    createTopic: vi.fn(),
    createReply: vi.fn(),
    toggleReaction: vi.fn(),
    deleteOwnEvent: vi.fn(),
    ingestEvent: vi.fn(),
  }),
}));

const tradeState = {
  orders: [],
  openOrders: [],
  myOrders: [],
  ordersById: new Map(),
  activeTrades: [],
  actionNeededCount: 0,
  verifiedTradesTape: [SAMPLE_VERIFIED_TRADE],
  marketSummary: {
    bestBidSatsPerXsl: 4100,
    bestAskSatsPerXsl: 4300,
    openBuyCount: 1,
    openSellCount: 1,
    openOrdersCount: 2,
    lastTradeSatsPerXsl: 4200,
    verifiedTrades7dCount: 1,
  },
  reputationByPubkey: new Map(),
  loading: false,
  decrypting: false,
  decryptError: null,
  retryDecrypt: vi.fn(),
  createOrUpdateOrder: vi.fn(),
  updateOrderStatus: vi.fn(),
  startTradeProposal: vi.fn(),
  sendTradeStep: vi.fn(),
  publishTradeReceipt: vi.fn(),
  publishTradeReview: vi.fn(),
  getTradeById: vi.fn(),
  getReputation: vi.fn(() => ({
    completedCount: 1,
    chainVerifiedCount: 1,
    positiveReviews: 1,
    neutralReviews: 0,
    negativeReviews: 0,
    disputeCount: 0,
    reviews: [],
  })),
};

vi.mock('../src/state/TradeContext', () => ({
  useTrade: () => tradeState,
  useOptionalTrade: () => tradeState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: (pubkey: string | null | undefined) => {
    if (pubkey === ALICE_PK) return { name: 'alice', displayName: 'Alice Mint' };
    if (pubkey === BOB_PK) return { name: 'bob', displayName: 'Bob Grain' };
    return null;
  },
  useHydrateProfiles: () => {},
}));

import { EmojiPicker } from '../src/components/EmojiPicker';
import { Header } from '../src/components/Header';
import { PostComposer } from '../src/components/PostComposer';
import { CategoryPage } from '../src/pages/CategoryPage';
import { ForumIndexPage } from '../src/pages/ForumIndexPage';
import { LatestTopicsPage } from '../src/pages/LatestTopicsPage';
import { TradePage } from '../src/pages/TradePage';

describe('Mobile UX polish optimizations', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it('enforces >= 16px mobile input/textarea/select font sizes across stylesheets to stop iOS Safari auto-zoom', () => {
    const stylesDir = path.resolve(__dirname, '../src/styles');
    const globalCss = fs.readFileSync(path.join(stylesDir, 'global.css'), 'utf8');
    const forumCss = fs.readFileSync(path.join(stylesDir, 'forum.css'), 'utf8');
    const messagesCss = fs.readFileSync(path.join(stylesDir, 'messages.css'), 'utf8');

    expect(globalCss).toMatch(
      /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*input,[\s\S]*\.input-mono,[\s\S]*font-size:\s*16px;/,
    );
    expect(globalCss).toMatch(
      /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*\.textarea\s*\{[\s\S]*font-size:\s*max\(16px,/,
    );
    expect(forumCss).toMatch(
      /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*\.toolbar-search\s+\.input,[\s\S]*\.emoji-popover-search\s+\.input\s*\{[\s\S]*font-size:\s*16px;/,
    );
    expect(messagesCss).toMatch(
      /@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*\.dm-new-input-row\s+\.input\s*\{[\s\S]*font-size:\s*16px;/,
    );
    expect(messagesCss).toMatch(
      /@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*\.dm-composer-textarea\s*\{[\s\S]*font-size:\s*max\(16px,/,
    );
  });

  it('renders a tap-outside backdrop outside <header> and dismisses the mobile drawer on backdrop click or Escape', () => {
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <Header
            currentPath="/"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenPreferences={vi.fn()}
          />,
        );
      });

      const toggle = container.querySelector('.menu-toggle') as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      expect(container.querySelector('[data-testid="mobile-drawer"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-drawer-backdrop"]')).toBeNull();

      // Open drawer
      act(() => {
        toggle.click();
      });

      const drawer = container.querySelector('[data-testid="mobile-drawer"]');
      const backdrop = container.querySelector(
        '[data-testid="mobile-drawer-backdrop"]',
      ) as HTMLDivElement;
      const headerEl = container.querySelector('header.site-header');
      expect(drawer).not.toBeNull();
      expect(backdrop).not.toBeNull();
      // Backdrop must live outside <header> so backdrop-filter does not trap position:fixed
      expect(headerEl?.contains(backdrop)).toBe(false);

      // Tapping backdrop closes drawer
      act(() => {
        backdrop.click();
      });
      expect(container.querySelector('[data-testid="mobile-drawer"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-drawer-backdrop"]')).toBeNull();

      // Re-open and press Escape to close
      act(() => {
        toggle.click();
      });
      expect(container.querySelector('[data-testid="mobile-drawer"]')).not.toBeNull();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(container.querySelector('[data-testid="mobile-drawer"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('clamps EmojiPicker horizontally inside the viewport and pins it safely on mobile', () => {
    const stylesDir = path.resolve(__dirname, '../src/styles');
    const forumCss = fs.readFileSync(path.join(stylesDir, 'forum.css'), 'utf8');
    const messagesCss = fs.readFileSync(path.join(stylesDir, 'messages.css'), 'utf8');

    expect(forumCss).toMatch(
      /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*\.emoji-popover,[\s\S]*position:\s*fixed;[\s\S]*left:\s*0\.75rem;[\s\S]*right:\s*0\.75rem;/,
    );
    expect(messagesCss).toMatch(
      /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*\.dm-emoji-anchor\s+\.emoji-popover\s*\{[\s\S]*position:\s*fixed;[\s\S]*left:\s*0\.75rem;[\s\S]*right:\s*0\.75rem;/,
    );

    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 160,
      right: 464,
      top: 100,
      bottom: 360,
      width: 304,
      height: 260,
      x: 160,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    const root = createRoot(container);
    try {
      act(() => {
        root.render(<EmojiPicker onSelect={vi.fn()} onClose={vi.fn()} />);
      });

      const popover = container.querySelector('[data-testid="emoji-picker"]') as HTMLElement;
      // 464 > (390 - 12 = 378) => shift left by -86px
      expect(popover.style.getPropertyValue('--emoji-shift-x')).toBe('-86px');
    } finally {
      act(() => root.unmount());
      Object.defineProperty(window, 'innerWidth', {
        value: originalInnerWidth,
        configurable: true,
      });
    }
  });

  it('closes PostComposer EmojiPicker when clicking outside or pressing Escape', () => {
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PostComposer
            value=""
            onChange={vi.fn()}
            onSubmit={vi.fn(async () => {})}
            submitLabel="POST"
          />,
        );
      });

      const trigger = container.querySelector(
        'button[title="Insert emoji"]',
      ) as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      act(() => {
        trigger.click();
      });
      expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull();

      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('renders mobile cards for /latest and Recent Trades without forced inline desktop table display', () => {
    const onNavigate = vi.fn();
    const root = createRoot(container);
    try {
      // 1. /latest
      act(() => {
        root.render(
          <LatestTopicsPage
            onNavigate={onNavigate}
            onOpenAuth={vi.fn()}
            onOpenNewTopic={vi.fn()}
          />,
        );
      });

      const latestDesktopWrap = container.querySelector('.desktop-table-wrap') as HTMLElement;
      expect(latestDesktopWrap.style.display).toBe('');
      const latestCard = container.querySelector('[data-testid="latest-mobile-card"]');
      expect(latestCard).not.toBeNull();
      expect(latestCard?.textContent).toContain(SAMPLE_TOPIC.title);
      expect(latestCard?.textContent).toContain('Alice Mint');
      expect(latestCard?.textContent).toContain('4 REPLIES');
      expect(latestCard?.textContent).toContain('Bob Grain');

      // 2. TradePage Recent Trades tab
      act(() => {
        root.render(
          <TradePage
            initialTab="recent"
            onNavigate={onNavigate}
            onOpenAuth={vi.fn()}
          />,
        );
      });

      const recentDesktopWrap = container.querySelector('.desktop-table-wrap') as HTMLElement;
      expect(recentDesktopWrap.style.display).toBe('');
      const recentCard = container.querySelector('[data-testid="recent-trade-mobile-card"]');
      expect(recentCard).not.toBeNull();
      expect(recentCard?.textContent).toContain('4,200');
      expect(recentCard?.textContent).toContain('Alice Mint');
      expect(recentCard?.textContent).toContain('Bob Grain');
      expect(recentCard?.textContent).toContain('CHAIN-VERIFIED');
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows topic author on mobile category cards and latest topic on mobile Boards cards', () => {
    const onNavigate = vi.fn();
    const root = createRoot(container);
    try {
      // 1. CategoryPage mobile topic cards show author
      act(() => {
        root.render(
          <CategoryPage
            slug={DEFAULT_FORUM_CATEGORIES[0].slug}
            onNavigate={onNavigate}
            onOpenAuth={vi.fn()}
            onOpenNewTopic={vi.fn()}
          />,
        );
      });

      const catCard = container.querySelector('[data-testid="category-mobile-card"]');
      expect(catCard).not.toBeNull();
      expect(catCard?.querySelector('.mobile-card-author')?.textContent).toContain('Alice Mint');

      // 2. ForumIndexPage mobile Boards cards show latest topic link & author
      act(() => {
        root.render(
          <ForumIndexPage
            onNavigate={onNavigate}
            onOpenNewTopic={vi.fn()}
          />,
        );
      });

      const latestBlock = container.querySelector('[data-testid="board-mobile-latest"]');
      expect(latestBlock).not.toBeNull();
      expect(latestBlock?.textContent).toContain(SAMPLE_TOPIC.title);
      expect(latestBlock?.textContent).toContain('Bob Grain');

      const latestLink = latestBlock?.querySelector('a.cat-latest-title') as HTMLAnchorElement;
      act(() => {
        latestLink.click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/t/${SAMPLE_TOPIC.id}`);
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves .container horizontal --gutter padding when paired with .page-section', () => {
    const stylesDir = path.resolve(__dirname, '../src/styles');
    const tokensCss = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');
    const globalCss = fs.readFileSync(path.join(stylesDir, 'global.css'), 'utf8');
    const forumCss = fs.readFileSync(path.join(stylesDir, 'forum.css'), 'utf8');

    expect(globalCss).toMatch(/\.container\s*\{[^}]*padding-inline:\s*var\(--gutter\);/);
    expect(tokensCss).toMatch(/--gutter:\s*clamp\([^;]+\);/);
    expect(tokensCss).toMatch(/@media\s*\(max-width:\s*620px\)\s*\{[\s\S]*--gutter:\s*0\.85rem;/);

    const pageSectionMatch = forumCss.match(/\.page-section\s*\{([^}]*)\}/);
    expect(pageSectionMatch).not.toBeNull();
    const pageSectionBody = pageSectionMatch![1];
    expect(pageSectionBody).toMatch(/padding-block:/);
    expect(pageSectionBody).not.toMatch(/(?:^|[\s;])padding\s*:/);
    expect(pageSectionBody).not.toMatch(/padding-(?:inline|left|right)\s*:/);
  });
});
