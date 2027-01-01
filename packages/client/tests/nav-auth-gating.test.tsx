import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FORUM_CATEGORIES, NOSTR_KINDS, pubkeyToNpub, type NostrEvent } from '@scruple-talk/shared';

const authState = {
  signer: null as unknown,
  mode: null as 'nip07' | 'nip46' | null,
  pubkey: null as string | null,
  npub: null as string | null,
  connecting: false,
  restoring: false,
  statusMessage: null as string | null,
  bunkerAuthUrl: null as string | null,
  error: null as string | null,
  nip07Detected: false,
  connectNip07: vi.fn(async () => false),
  connectBunker: vi.fn(async () => false),
  disconnect: vi.fn(async () => {}),
  clearError: vi.fn(),
};

const relayState = {
  connectionState: 'disconnected' as const,
  relayUrl: 'ws://localhost:3001',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: false,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  publishEvent: vi.fn(),
  publishSignedEvent: vi.fn(),
};

const messagesState = {
  conversations: [],
  messagesByPeer: new Map(),
  loading: false,
  decrypting: false,
  nip44Supported: true,
  decryptError: null as string | null,
  unreadDmCountByPeer: new Map<string, number>(),
  totalUnreadDms: 0,
  sendDirectMessage: vi.fn(),
  markConversationRead: vi.fn(),
  setActivePeerPubkey: vi.fn(),
  retryDecrypt: vi.fn(),
};

const notificationsState = {
  notifications: [] as Array<{
    id: string;
    kind: 'reply' | 'dm';
    actorPubkey: string;
    createdAt: number;
    read: boolean;
    title: string;
    preview: string;
    href: string;
    topicId?: string;
    replyId?: string;
    peerPubkey?: string;
  }>,
  unreadCount: 0,
  hasUnread: false,
  markRead: vi.fn(),
  markAllRead: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => relayState,
}));

const RELAY_PK = '9'.repeat(64);

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      relayUrl: 'ws://localhost:3001',
      requiredGrains: 5000,
      symbol: '℈',
      categories: DEFAULT_FORUM_CATEGORIES,
      devSimulateEnabled: false,
      profileRelays: [],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
      adminPubkeys: [ALICE_PK],
      relayPubkey: RELAY_PK,
    },
    loading: false,
    error: null,
    refreshConfig: vi.fn(),
  }),
  useOptionalConfig: () => ({
    config: {
      relayUrl: 'ws://localhost:3001',
      requiredGrains: 5000,
      symbol: '℈',
      categories: DEFAULT_FORUM_CATEGORIES,
      devSimulateEnabled: false,
      profileRelays: [],
      blossomUrl: '',
      blossomUploadMaxBytes: 0,
      adminPubkeys: [ALICE_PK],
      relayPubkey: RELAY_PK,
    },
    loading: false,
    error: null,
    refreshConfig: vi.fn(),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => ({
    topics: [],
    topicsById: new Map(),
    repliesByTopicId: new Map(),
    repliesById: new Map(),
    reactionsByTargetId: new Map(),
    reactionsByAuthorPubkey: new Map(),
    postCountByAuthor: new Map(),
    deletedEventIds: new Set(),
    categorySummaries: [],
    indexLoading: false,
    totalTopics: 0,
    totalReplies: 0,
    getTopicsForCategory: () => [],
    getAllTopicsWithStats: () => [],
    createTopic: vi.fn(),
    createReply: vi.fn(),
    toggleReaction: vi.fn(),
    deleteOwnEvent: vi.fn(),
    ingestEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => messagesState,
}));

vi.mock('../src/state/NotificationsContext', () => ({
  useNotifications: () => notificationsState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => null,
  useHydrateProfiles: () => {},
}));

import { Header } from '../src/components/Header';
import { NotificationsMenu } from '../src/components/NotificationsMenu';
import { ProfilePage } from '../src/pages/ProfilePage';

const ALICE_PK = 'a'.repeat(64);
const BOB_PK = 'b'.repeat(64);

function resetStates(): void {
  authState.pubkey = null;
  authState.npub = null;
  authState.mode = null;
  relayState.isWhitelistedConnected = false;
  relayState.isRestricted = false;
  messagesState.totalUnreadDms = 0;
  notificationsState.notifications = [];
  notificationsState.unreadCount = 0;
  notificationsState.hasUnread = false;
  notificationsState.markRead.mockReset();
  notificationsState.markAllRead.mockReset();
}

describe('Logged-in-only navigation, notifications indicator, and profile DM button', () => {
  beforeEach(() => {
    resetStates();
  });

  it('hides MESSAGES link, notifications bell, and unread dot in Header when logged out', () => {
    const html = renderToStaticMarkup(
      React.createElement(Header, {
        currentPath: '/',
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="nav-messages-link"');
    expect(html).not.toContain('href="/messages"');
    expect(html).not.toContain('data-testid="notifications-bell"');
    expect(html).not.toContain('data-testid="online-users-btn"');
    expect(html).not.toContain('data-testid="notif-unread-dot"');
    expect(html).toContain('SIGN IN');
  });

  it('omits scruple.money and explorer links from Header (desktop & mobile) and includes LEADERBOARDS', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    // Logged out SSR check
    const loggedOutHtml = renderToStaticMarkup(
      React.createElement(Header, {
        currentPath: '/leaderboards',
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );
    expect(loggedOutHtml).not.toContain('https://scruple.money');
    expect(loggedOutHtml).not.toContain('https://explorer.scruple.money');
    expect(loggedOutHtml).not.toContain('EXPLORER');
    expect(loggedOutHtml).toContain('data-testid="nav-leaderboards-link"');
    expect(loggedOutHtml).toContain('href="/leaderboards"');
    expect(loggedOutHtml).toContain('aria-label="Leaderboards"');
    expect(loggedOutHtml).toContain('data-testid="nav-nostr-link"');
    expect(loggedOutHtml).toContain('aria-label="Nostr"');
    expect(loggedOutHtml).toContain('data-testid="nav-admission-link"');
    expect(loggedOutHtml).toContain('nav-link nav-icon-link active');

    // Logged in interactive desktop + mobile drawer check
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    authState.mode = 'nip07';
    relayState.isWhitelistedConnected = true;

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          React.createElement(Header, {
            currentPath: '/leaderboard',
            onNavigate,
            onOpenAuth: () => {},
          }),
        );
      });

      const desktopLb = container.querySelector(
        '[data-testid="nav-leaderboards-link"]',
      ) as HTMLAnchorElement;
      expect(desktopLb).not.toBeNull();
      expect(desktopLb.className).toContain('active');
      expect(container.innerHTML).not.toContain('https://scruple.money');
      expect(container.innerHTML).not.toContain('https://explorer.scruple.money');

      // Open mobile drawer and verify mobile links
      const menuBtn = container.querySelector('.menu-toggle') as HTMLButtonElement;
      act(() => {
        menuBtn.click();
      });

      const mobileLb = container.querySelector(
        '[data-testid="mobile-nav-leaderboards-link"]',
      ) as HTMLAnchorElement;
      expect(mobileLb).not.toBeNull();
      expect(mobileLb.getAttribute('href')).toBe('/leaderboards');
      expect(container.innerHTML).not.toContain('https://scruple.money');
      expect(container.innerHTML).not.toContain('https://explorer.scruple.money');

      act(() => {
        mobileLb.click();
      });
      expect(onNavigate).toHaveBeenCalledWith('/leaderboards');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('shows MESSAGES link and notifications bell WITHOUT unread dot when logged in and all read', () => {
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    authState.mode = 'nip07';
    relayState.isWhitelistedConnected = true;
    notificationsState.hasUnread = false;
    notificationsState.unreadCount = 0;

    const html = renderToStaticMarkup(
      React.createElement(Header, {
        currentPath: '/',
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('data-testid="nav-messages-link"');
    expect(html).toContain('href="/messages"');
    expect(html).toContain('aria-label="Messages"');
    expect(html).toContain('data-testid="notifications-bell"');
    expect(html).not.toContain('data-testid="notif-unread-dot"');
    expect(html).not.toContain('data-testid="nav-messages-unread-bubble"');
    // Logged in and admitted -> ADMISSION link is hidden from top bar
    expect(html).not.toContain('data-testid="nav-admission-link"');
  });

  it('keeps ADMISSION link visible when logged in but not yet admitted (unpaid/restricted)', () => {
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    authState.mode = 'nip07';
    relayState.isWhitelistedConnected = false;
    relayState.isRestricted = true;

    const html = renderToStaticMarkup(
      React.createElement(Header, {
        currentPath: '/',
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('data-testid="nav-admission-link"');
    expect(html).toContain('ADMISSION');
  });

  it('shows unread dot on notifications bell and unread bubble with count on Messages envelope icon', () => {
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    authState.mode = 'nip07';
    relayState.isWhitelistedConnected = true;
    messagesState.totalUnreadDms = 3;
    notificationsState.hasUnread = true;
    notificationsState.unreadCount = 2;

    const html = renderToStaticMarkup(
      React.createElement(Header, {
        currentPath: '/messages',
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('data-testid="nav-messages-link"');
    expect(html).toContain('data-testid="nav-messages-unread-bubble"');
    expect(html).toContain('>3<');
    expect(html).toContain('data-testid="notifications-bell"');
    expect(html).toContain('data-testid="notif-unread-dot"');
    expect(html).toContain('nav-unread-count');
  });

  it('hides profile DM button when logged out', () => {
    const htmlDeclined = renderToStaticMarkup(
      React.createElement(ProfilePage, {
        pubkeyParam: BOB_PK,
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );
    expect(htmlDeclined).not.toContain('data-testid="profile-dm-button"');
    expect(htmlDeclined).not.toContain(`/messages/${BOB_PK}`);

    // Even if relay connected state were true without viewerPubkey, DM button remains hidden
    relayState.isWhitelistedConnected = true;
    const htmlNoViewer = renderToStaticMarkup(
      React.createElement(ProfilePage, {
        pubkeyParam: BOB_PK,
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );
    expect(htmlNoViewer).not.toContain('data-testid="profile-dm-button"');
    expect(htmlNoViewer).not.toContain(`/messages/${BOB_PK}`);
  });

  it('hides profile DM button when a logged-in user views their own profile', () => {
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    relayState.isWhitelistedConnected = true;

    const html = renderToStaticMarkup(
      React.createElement(ProfilePage, {
        pubkeyParam: ALICE_PK,
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="profile-dm-button"');
    expect(html).not.toContain(`/messages/${ALICE_PK}`);
  });

  it('renders profile DM button linking to /messages/<pubkey> when logged in and viewing another user', () => {
    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    relayState.isWhitelistedConnected = true;

    const html = renderToStaticMarkup(
      React.createElement(ProfilePage, {
        pubkeyParam: BOB_PK,
        onNavigate: () => {},
        onOpenAuth: () => {},
      }),
    );

    expect(html).toContain('data-testid="profile-dm-button"');
    expect(html).toContain(`href="/messages/${BOB_PK}"`);
    expect(html).toContain('SEND PRIVATE MESSAGE');
  });

  it('opens notifications dropdown, lists reply and DM items, marks read and navigates on click', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    notificationsState.hasUnread = true;
    notificationsState.unreadCount = 2;
    notificationsState.notifications = [
      {
        id: 'dm:msg-1',
        kind: 'dm',
        actorPubkey: BOB_PK,
        createdAt: Math.floor(Date.now() / 1000) - 60,
        read: false,
        title: 'Private message',
        preview: 'Hey, got a minute?',
        href: `/messages/${BOB_PK}`,
        peerPubkey: BOB_PK,
      },
      {
        id: 'reply:rep-1',
        kind: 'reply',
        actorPubkey: BOB_PK,
        createdAt: Math.floor(Date.now() / 1000) - 120,
        read: false,
        title: 'Replied to your thread: RandomX benchmarks',
        preview: 'Great numbers!',
        href: '/t/topic123',
        topicId: 'topic123',
        replyId: 'rep-1',
      },
    ];

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(React.createElement(NotificationsMenu, { onNavigate }));
      });

      const bell = container.querySelector('[data-testid="notifications-bell"]') as HTMLButtonElement;
      expect(bell).not.toBeNull();
      expect(container.querySelector('[data-testid="notif-unread-dot"]')).not.toBeNull();

      // Open dropdown
      act(() => {
        bell.click();
      });

      const items = container.querySelectorAll('.notif-item');
      expect(items.length).toBe(2);
      expect(container.textContent).toContain('DM');
      expect(container.textContent).toContain('REPLY');
      expect(container.textContent).toContain('Hey, got a minute?');
      expect(container.textContent).toContain('MARK ALL READ');

      // Click Mark All Read
      const markAllBtn = container.querySelector('.notif-mark-all-btn') as HTMLButtonElement;
      act(() => {
        markAllBtn.click();
      });
      expect(notificationsState.markAllRead).toHaveBeenCalledTimes(1);

      // Click first notification item -> marks read, navigates, closes dropdown
      act(() => {
        (items[0] as HTMLButtonElement).click();
      });
      expect(notificationsState.markRead).toHaveBeenCalledWith('dm:msg-1');
      expect(onNavigate).toHaveBeenCalledWith(`/messages/${BOB_PK}`);
      expect(container.querySelector('.notif-dropdown')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('shows green online count indicator in Header, updates from relay-signed presence, ignores forged presence, and opens avatar dropdown', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    authState.pubkey = ALICE_PK;
    authState.npub = pubkeyToNpub(ALICE_PK);
    authState.mode = 'nip07';
    relayState.isWhitelistedConnected = true;

    let presenceHandler: ((ev: NostrEvent) => void) | null = null;
    relayState.subscribe.mockImplementation(
      (subId: string, _filters: unknown, handlers: { onEvent?: (ev: NostrEvent) => void }) => {
        if (subId === 'relay-online-presence' && handlers?.onEvent) {
          presenceHandler = handlers.onEvent;
        }
        return () => {};
      },
    );

    const onNavigate = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          React.createElement(Header, {
            currentPath: '/',
            onNavigate,
            onOpenAuth: () => {},
          }),
        );
      });

      const onlineBtn = container.querySelector(
        '[data-testid="online-users-btn"]',
      ) as HTMLButtonElement;
      expect(onlineBtn).not.toBeNull();
      expect(container.querySelector('[data-testid="online-users-count"]')?.textContent).toBe('1');

      // Forged presence event signed by wrong pubkey MUST be ignored
      act(() => {
        presenceHandler?.({
          id: '1'.repeat(64),
          pubkey: BOB_PK,
          created_at: Math.floor(Date.now() / 1000),
          kind: NOSTR_KINDS.RELAY_PRESENCE,
          tags: [['p', ALICE_PK], ['p', BOB_PK], ['p', 'c'.repeat(64)]],
          content: '',
          sig: '0'.repeat(128),
        });
      });
      expect(container.querySelector('[data-testid="online-users-count"]')?.textContent).toBe('1');

      // Authentic relay-signed presence event updates count to 2
      act(() => {
        presenceHandler?.({
          id: '2'.repeat(64),
          pubkey: RELAY_PK,
          created_at: Math.floor(Date.now() / 1000),
          kind: NOSTR_KINDS.RELAY_PRESENCE,
          tags: [['-'], ['p', ALICE_PK], ['p', BOB_PK]],
          content: '',
          sig: '0'.repeat(128),
        });
      });
      expect(container.querySelector('[data-testid="online-users-count"]')?.textContent).toBe('2');

      // Click indicator -> dropdown opens listing both online members with avatars
      act(() => {
        onlineBtn.click();
      });
      const dropdown = container.querySelector('[data-testid="online-users-dropdown"]')!;
      expect(dropdown).not.toBeNull();
      expect(dropdown.querySelector(`[data-testid="online-user-${ALICE_PK}"]`)).not.toBeNull();
      const bobRow = dropdown.querySelector(
        `[data-testid="online-user-${BOB_PK}"]`,
      ) as HTMLButtonElement;
      expect(bobRow).not.toBeNull();

      // Clicking Bob navigates to his profile and closes dropdown
      act(() => {
        bobRow.click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${pubkeyToNpub(BOB_PK)}`);
      expect(container.querySelector('[data-testid="online-users-dropdown"]')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
      relayState.subscribe.mockReset();
      relayState.subscribe.mockImplementation(() => () => {});
    }
  });
});
