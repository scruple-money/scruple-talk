// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  pubkeyToNpub,
  type NostrEvent,
  type NostrFilter,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RELAY_PK = '99'.repeat(32);
const ADMIN_PK = 'aa'.repeat(32);
const ALICE_PK = 'bb'.repeat(32);
const BOB_PK = 'cc'.repeat(32);
const FORGER_PK = 'dd'.repeat(32);
const NOW_SEC = Math.floor(Date.now() / 1000);

type SubRecord = {
  subId: string;
  filters: NostrFilter[];
  handlers: {
    onEvent?: (ev: NostrEvent) => void;
    onEose?: () => void;
    onClosed?: (reason: string) => void;
  };
};

let activeSubs: SubRecord[] = [];
let publishedTemplates: UnsignedEventTemplate[] = [];
let publishSeq = 0;

const authState = {
  signer: { supportsNip44: true } as unknown,
  mode: 'nip07' as 'nip07' | 'nip46' | null,
  pubkey: ADMIN_PK as string | null,
  npub: pubkeyToNpub(ADMIN_PK) as string | null,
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

const configState = {
  config: {
    relayUrl: 'ws://localhost:3001',
    requiredGrains: 5000,
    grainsPerXsl: 100_000_000,
    currencyName: 'Scruple',
    ticker: 'XSL',
    symbol: '℈',
    unitName: 'grains',
    network: 'devnet' as const,
    paymentBackend: 'mock' as const,
    devSimulateEnabled: false,
    categories: [...DEFAULT_FORUM_CATEGORIES],
    profileRelays: [],
    blossomUrl: '',
    blossomUploadMaxBytes: 0,
    adminPubkeys: [ADMIN_PK] as string[],
    relayPubkey: RELAY_PK,
  },
  loading: false,
  error: null as string | null,
  refreshConfig: vi.fn(),
};

const relayState = {
  connectionState: 'authenticated' as 'authenticated' | 'disconnected' | 'restricted' | 'connecting' | 'authenticating' | 'error',
  relayUrl: 'ws://localhost:3001',
  restrictedReason: null as string | null,
  lastError: null as string | null,
  lastNotice: null as string | null,
  isWhitelistedConnected: true,
  isRestricted: false,
  retryAccess: vi.fn(),
  reconnect: vi.fn(),
  subscribe: vi.fn((subId: string, filters: NostrFilter[], handlers: SubRecord['handlers']) => {
    const rec: SubRecord = { subId, filters, handlers };
    activeSubs.push(rec);
    return () => {
      activeSubs = activeSubs.filter((s) => s !== rec);
    };
  }),
  publishEvent: vi.fn(async (template: UnsignedEventTemplate): Promise<NostrEvent> => {
    publishedTemplates.push(template);
    const id = `ev${String(++publishSeq).padStart(62, '0')}`;
    return {
      id,
      pubkey: authState.pubkey ?? ADMIN_PK,
      created_at: template.created_at,
      kind: template.kind,
      tags: template.tags,
      content: template.content,
      sig: '00'.repeat(64),
    };
  }),
  publishSignedEvent: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => authState,
}));

vi.mock('../src/state/ConfigContext', () => ({
  useConfig: () => configState,
  useOptionalConfig: () => configState,
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => relayState,
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => ({
    topics: [],
    topicsById: new Map(),
    repliesByTopicId: new Map(),
    repliesById: new Map(),
    reactionsByTargetId: new Map(),
    reactionsByAuthorPubkey: new Map(),
    postCountByAuthor: new Map([
      [ADMIN_PK, 10],
      [ALICE_PK, 4],
      [BOB_PK, 2],
    ]),
    memberPubkeys: [ADMIN_PK, ALICE_PK, BOB_PK],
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
  useOptionalForum: () => ({
    topicsById: new Map(),
    repliesById: new Map(),
    postCountByAuthor: new Map([
      [ADMIN_PK, 10],
      [ALICE_PK, 4],
      [BOB_PK, 2],
    ]),
    memberPubkeys: [ADMIN_PK, ALICE_PK, BOB_PK],
    ingestEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => ({
    conversations: [],
    messagesByPeer: new Map(),
    loading: false,
    decrypting: false,
    nip44Supported: true,
    decryptError: null,
    unreadDmCountByPeer: new Map(),
    unreadDmIds: new Set(),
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

vi.mock('../src/state/useProfile', () => ({
  useProfile: (pk: string | null | undefined) => {
    if (pk === ADMIN_PK) return { name: 'admin', displayName: 'Relay Admin' };
    if (pk === ALICE_PK) return { name: 'alice', displayName: 'Alice Holder' };
    if (pk === BOB_PK) return { name: 'bob', displayName: 'Bob Miner' };
    return null;
  },
  useHydrateProfiles: () => {},
}));

import { matchRoute } from '../src/lib/routes';
import {
  ChatroomsProvider,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
} from '../src/state/ChatroomsContext';
import { ChatroomAdminModal } from '../src/components/ChatroomAdminModal';
import { ChatroomsSidebar } from '../src/components/ChatroomsSidebar';
import { CreateChatroomModal } from '../src/components/CreateChatroomModal';
import { Header } from '../src/components/Header';
import { ChatroomPage } from '../src/pages/ChatroomPage';

function makeEvent(
  overrides: Partial<NostrEvent> & Pick<NostrEvent, 'id' | 'kind' | 'pubkey'>,
): NostrEvent {
  return {
    created_at: NOW_SEC - 60,
    tags: [],
    content: '',
    sig: '11'.repeat(64),
    ...overrides,
  };
}

function emitToSub(subIdPrefix: string, events: NostrEvent[], sendEose = true): void {
  const targets = activeSubs.filter((s) => s.subId.startsWith(subIdPrefix));
  for (const sub of targets) {
    for (const ev of events) {
      sub.handlers.onEvent?.(ev);
    }
    if (sendEose) {
      sub.handlers.onEose?.();
    }
  }
}

function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setUser(role: 'admin' | 'member' | 'logged-out' | 'restricted'): void {
  if (role === 'logged-out') {
    authState.pubkey = null;
    authState.npub = null;
    authState.mode = null;
    relayState.connectionState = 'disconnected';
    relayState.isWhitelistedConnected = false;
    relayState.isRestricted = false;
    return;
  }
  const pk = role === 'admin' ? ADMIN_PK : ALICE_PK;
  authState.pubkey = pk;
  authState.npub = pubkeyToNpub(pk);
  authState.mode = 'nip07';
  if (role === 'restricted') {
    relayState.connectionState = 'restricted';
    relayState.isWhitelistedConnected = false;
    relayState.isRestricted = true;
  } else {
    relayState.connectionState = 'authenticated';
    relayState.isWhitelistedConnected = true;
    relayState.isRestricted = false;
  }
}

describe('NIP-29 Chatrooms routes, sidebar, admin-only gating, messaging & moderation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    activeSubs = [];
    publishedTemplates = [];
    publishSeq = 0;
    window.localStorage.clear();
    configState.config.adminPubkeys = [ADMIN_PK];
    configState.config.relayPubkey = RELAY_PK;
    setUser('admin');
    relayState.subscribe.mockClear();
    relayState.publishEvent.mockClear();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('parses /chat, /chatrooms, /chat/:groupId, /chatrooms/:groupId and ?invite= query params', () => {
    expect(matchRoute('/chat')).toEqual({ view: 'chat' });
    expect(matchRoute('/chatrooms')).toEqual({ view: 'chat' });
    expect(matchRoute('/chat/general')).toEqual({ view: 'chat', groupId: 'general' });
    expect(matchRoute('/chatrooms/mining_ops/')).toEqual({
      view: 'chat',
      groupId: 'mining_ops',
    });
    expect(matchRoute('/chat/vip-room?invite=xsl-secret42')).toEqual({
      view: 'chat',
      groupId: 'vip-room',
      inviteCode: 'xsl-secret42',
    });
    expect(matchRoute('/chatrooms/core-devs?foo=1&invite=code-99')).toEqual({
      view: 'chat',
      groupId: 'core-devs',
      inviteCode: 'code-99',
    });
  });

  it('expands and collapses ChatroomsSidebar with localStorage persistence and unread rail indicator', () => {
    const onNavigate = vi.fn();
    const onOpenCreateRoom = vi.fn();
    const onOpenModRoom = vi.fn();

    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/"
            onNavigate={onNavigate}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={onOpenCreateRoom}
            onOpenModRoom={onOpenModRoom}
          />
        </ChatroomsProvider>,
      );
    });

    // Inject two relay-signed rooms: #general opens live inside the embedded sidebar (auto-read),
    // while #mining has an unread message from Alice.
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-general',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 120,
          tags: [
            ['d', 'general'],
            ['name', 'General Lounge'],
            ['about', 'Open community chat'],
            ['public'],
          ],
        }),
        makeEvent({
          id: 'members-general',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 120,
          tags: [
            ['d', 'general'],
            ['p', ADMIN_PK],
            ['p', ALICE_PK],
          ],
        }),
        makeEvent({
          id: 'meta-mining',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 120,
          tags: [
            ['d', 'mining'],
            ['name', 'Mining'],
            ['about', 'RandomX & pools'],
            ['public'],
          ],
        }),
        makeEvent({
          id: 'msg-unread-mining',
          kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
          pubkey: ALICE_PK,
          created_at: NOW_SEC - 10,
          tags: [['-'], ['h', 'mining']],
          content: 'Hashrate looking great!',
        }),
      ]);
    });

    const sidebar = container.querySelector('[data-testid="chatrooms-sidebar"]')!;
    const toggleBtn = container.querySelector(
      '[data-testid="chatrooms-sidebar-toggle"]',
    ) as HTMLButtonElement;

    // Default expanded in embedded 50/50 split chat mode on forum routes
    expect(sidebar.className).toContain('is-expanded');
    expect(sidebar.className).toContain('is-embedded-chat');
    expect(sidebar.className).toContain('is-split-50');
    expect(container.querySelector('[data-testid="chatrooms-embedded-chat"]')).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn.getAttribute('aria-label')).toBe('Collapse chatrooms sidebar');
    expect(container.querySelector('[data-testid="sidebar-room-general"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-unread-mining"]')?.textContent).toBe(
      '1',
    );

    // Toggle 50/50 split -> compact docked width and back
    const splitBtn = container.querySelector(
      '[data-testid="chatrooms-sidebar-split-toggle"]',
    ) as HTMLButtonElement;
    act(() => {
      splitBtn.click();
    });
    expect(sidebar.className).toContain('is-compact-dock');
    act(() => {
      splitBtn.click();
    });
    expect(sidebar.className).toContain('is-split-50');

    // Click collapse -> switches to slim rail and persists to localStorage
    act(() => {
      toggleBtn.click();
    });

    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('true');
    expect(sidebar.className).toContain('is-collapsed');
    const expandBtn = container.querySelector(
      '[data-testid="chatrooms-sidebar-toggle"]',
    ) as HTMLButtonElement;
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    expect(expandBtn.getAttribute('aria-label')).toBe('Expand chatrooms sidebar');
    expect(container.querySelector('[data-testid="chatrooms-rail-unread-dot"]')).not.toBeNull();
    const railRoomBtn = container.querySelector(
      '[data-testid="sidebar-rail-room-general"]',
    ) as HTMLButtonElement;
    expect(railRoomBtn).not.toBeNull();
    expect(railRoomBtn.getAttribute('title')).toContain('General Lounge');

    // Unmount and re-mount -> remains collapsed from localStorage
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/"
            onNavigate={onNavigate}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={onOpenCreateRoom}
            onOpenModRoom={onOpenModRoom}
          />
        </ChatroomsProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="chatrooms-sidebar"]')?.className,
    ).toContain('is-collapsed');

    // Expand back -> persists 'false'
    act(() => {
      (
        container.querySelector('[data-testid="chatrooms-sidebar-toggle"]') as HTMLButtonElement
      ).click();
    });
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('false');
    expect(
      container.querySelector('[data-testid="chatrooms-sidebar"]')?.className,
    ).toContain('is-expanded');
  });

  it('rejects forged 39000 metadata not signed by relayPubkey and removes rooms deleted via 9008', () => {
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'forged-meta',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: FORGER_PK,
          created_at: NOW_SEC - 100,
          tags: [
            ['d', 'spoofed'],
            ['name', 'Spoofed Room'],
          ],
        }),
        makeEvent({
          id: 'real-meta',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [
            ['d', 'legit'],
            ['name', 'Legit Room'],
          ],
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="sidebar-room-spoofed"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-room-legit"]')).not.toBeNull();

    // Now broadcast kind: 9008 delete-group
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'del-legit',
          kind: NOSTR_KINDS.GROUP_DELETE,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 50,
          tags: [['-'], ['h', 'legit']],
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="sidebar-room-legit"]')).toBeNull();
  });

  it('strictly enforces admin-only UI gating across Header, Sidebar, ChatroomPage, and Admin Modals', () => {
    // 1. Render as ADMIN
    setUser('admin');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <Header
            currentPath="/chat/general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenPreferences={vi.fn()}
          />
          <ChatroomsSidebar
            currentPath="/chat/general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
          <ChatroomPage
            groupId="general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    const seedEvents: NostrEvent[] = [
      makeEvent({
        id: 'meta-general',
        kind: NOSTR_KINDS.GROUP_METADATA,
        pubkey: RELAY_PK,
        created_at: NOW_SEC - 200,
        tags: [
          ['d', 'general'],
          ['name', 'General'],
          ['about', 'Public square'],
          ['public'],
        ],
      }),
      makeEvent({
        id: 'members-general',
        kind: NOSTR_KINDS.GROUP_MEMBERS,
        pubkey: RELAY_PK,
        created_at: NOW_SEC - 200,
        tags: [
          ['d', 'general'],
          ['p', ADMIN_PK],
          ['p', ALICE_PK],
        ],
      }),
      makeEvent({
        id: 'msg-alice-1',
        kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
        pubkey: ALICE_PK,
        created_at: NOW_SEC - 50,
        tags: [['-'], ['h', 'general']],
        content: 'Hello from Alice',
      }),
      makeEvent({
        id: 'msg-admin-1',
        kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
        pubkey: ADMIN_PK,
        created_at: NOW_SEC - 40,
        tags: [['-'], ['h', 'general']],
        content: 'Welcome to the room',
      }),
    ];

    act(() => {
      emitToSub('chatrooms-directory', seedEvents);
      emitToSub('chatroom-room-general', seedEvents);
    });

    expect(container.querySelector('[data-testid="header-admin-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-admin-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-create-chatroom-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-mod-room-general"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chatroom-admin-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chatroom-moderate-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mod-delete-msg-msg-alice-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mod-ban-user-msg-alice-1"]')).not.toBeNull();
    // Admin message cannot be banned
    expect(container.querySelector('[data-testid="mod-ban-user-msg-admin-1"]')).toBeNull();

    // 2. Now switch to REGULAR NON-ADMIN USER (ALICE_PK)
    act(() => {
      root.unmount();
    });
    activeSubs = [];
    setUser('member');
    root = createRoot(container);

    act(() => {
      root.render(
        <ChatroomsProvider>
          <Header
            currentPath="/chat/general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenPreferences={vi.fn()}
          />
          <ChatroomsSidebar
            currentPath="/chat/general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
          <ChatroomPage
            groupId="general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
          {/* Even if forcibly passed open={true}, admin modals MUST NOT render for non-admins */}
          <CreateChatroomModal open onClose={vi.fn()} onCreated={vi.fn()} />
          <ChatroomAdminModal open groupId="general" onClose={vi.fn()} onDeleted={vi.fn()} />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', seedEvents);
      emitToSub('chatroom-room-general', seedEvents);
    });

    expect(container.querySelector('[data-testid="header-admin-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-admin-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-create-chatroom-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-mod-room-general"]')).toBeNull();
    expect(container.querySelector('[data-testid="chatroom-admin-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="chatroom-moderate-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="mod-delete-msg-msg-alice-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="mod-ban-user-msg-alice-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="create-chatroom-modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="chatroom-admin-modal"]')).toBeNull();

    // Non-admin still sees their own DELETE button on their own message and ADMIN badge on the admin's message
    expect(container.querySelector('[data-testid="delete-own-msg-msg-alice-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="delete-own-msg-msg-admin-1"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="chat-msg-msg-admin-1"]')
        ?.querySelector('[data-testid="msg-author-admin-badge"]'),
    ).not.toBeNull();
  });

  it('renders messages, quoted replies, handles real-time 9005 mod deletion, and sends replies with q & previous tags', async () => {
    setUser('admin');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="mining"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    const msg1Id = '11'.repeat(32);
    const msg2Id = '22'.repeat(32);

    const events: NostrEvent[] = [
      makeEvent({
        id: 'meta-mining',
        kind: NOSTR_KINDS.GROUP_METADATA,
        pubkey: RELAY_PK,
        created_at: NOW_SEC - 300,
        tags: [
          ['d', 'mining'],
          ['name', 'Mining Desk'],
          ['about', 'RandomX hashrate talk'],
          ['public'],
        ],
      }),
      makeEvent({
        id: msg1Id,
        kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
        pubkey: ALICE_PK,
        created_at: NOW_SEC - 100,
        tags: [['-'], ['h', 'mining']],
        content: 'Hitting 14 kH/s on Ryzen!',
      }),
      makeEvent({
        id: msg2Id,
        kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
        pubkey: BOB_PK,
        created_at: NOW_SEC - 80,
        tags: [
          ['-'],
          ['h', 'mining'],
          ['q', msg1Id, 'ws://localhost:3001', ALICE_PK],
          ['p', ALICE_PK],
        ],
        content: 'Nice numbers!',
      }),
    ];

    act(() => {
      emitToSub('chatrooms-directory', events);
      emitToSub('chatroom-room-mining', events);
    });

    expect(container.querySelector(`[data-testid="chat-msg-${msg1Id}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="chat-msg-${msg2Id}"]`)).not.toBeNull();
    const quotePreview = container.querySelector(`[data-testid="chat-quote-preview-${msg1Id}"]`);
    expect(quotePreview).not.toBeNull();
    expect(quotePreview?.textContent).toContain('Alice Holder');
    expect(quotePreview?.textContent).toContain('Hitting 14 kH/s on Ryzen!');

    // Click REPLY on msg2, type a message, and send -> emits kind: 9 with q + previous + h (no NIP-70 ["-"])
    act(() => {
      (
        container.querySelector(`[data-testid="reply-msg-${msg2Id}"]`) as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="chat-reply-banner"]')).not.toBeNull();

    const textarea = container.querySelector(
      '[data-testid="chatroom-composer-input"]',
    ) as HTMLTextAreaElement;
    act(() => {
      setReactInputValue(textarea, 'Solid tuning!');
    });

    const sendBtn = container.querySelector(
      '[data-testid="chatroom-send-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });

    const sentMsg = publishedTemplates.find((t) => t.kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE);
    expect(sentMsg).toBeDefined();
    expect(sentMsg?.content).toBe('Solid tuning!');
    expect(sentMsg?.tags).not.toContainEqual(['-']);
    expect(sentMsg?.tags).toContainEqual(['h', 'mining']);
    expect(sentMsg?.tags.some((t) => t[0] === 'q' && t[1] === msg2Id && t[3] === BOB_PK)).toBe(
      true,
    );
    expect(sentMsg?.tags.some((t) => t[0] === 'previous' && t.includes(msg1Id.slice(0, 8)))).toBe(
      true,
    );

    // Click MOD DELETE on msg2 -> publishes kind: 9005 and removes msg2 immediately
    await act(async () => {
      (
        container.querySelector(`[data-testid="mod-delete-msg-${msg2Id}"]`) as HTMLButtonElement
      ).click();
    });

    const delEv = publishedTemplates.find((t) => t.kind === NOSTR_KINDS.GROUP_DELETE_EVENT);
    expect(delEv).toBeDefined();
    expect(delEv?.tags).not.toContainEqual(['-']);
    expect(delEv?.tags).toContainEqual(['h', 'mining']);
    expect(delEv?.tags).toContainEqual(['e', msg2Id]);
    expect(container.querySelector(`[data-testid="chat-msg-${msg2Id}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="chat-msg-${msg1Id}"]`)).not.toBeNull();
  });

  it('pre-populates invite code from ?invite= on a closed/restricted room and publishes kind: 9021', async () => {
    setUser('member');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="vip"
            inviteCode="xsl-invite77"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-vip',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [
            ['d', 'vip'],
            ['name', 'VIP Vault'],
            ['restricted'],
            ['closed'],
          ],
        }),
        makeEvent({
          id: 'members-vip',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [
            ['d', 'vip'],
            ['p', ADMIN_PK],
          ],
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="chatroom-join-banner"]')).not.toBeNull();
    const inviteInput = container.querySelector(
      '[data-testid="chatroom-invite-input"]',
    ) as HTMLInputElement;
    expect(inviteInput).not.toBeNull();
    expect(inviteInput.value).toBe('xsl-invite77');

    await act(async () => {
      (
        container.querySelector('[data-testid="chatroom-join-submit-btn"]') as HTMLButtonElement
      ).click();
    });

    const joinEv = publishedTemplates.find((t) => t.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST);
    expect(joinEv).toBeDefined();
    expect(joinEv?.tags).not.toContainEqual(['-']);
    expect(joinEv?.tags).toContainEqual(['h', 'vip']);
    expect(joinEv?.tags).toContainEqual(['code', 'xsl-invite77']);
  });

  it('supports CreateChatroomModal and all ChatroomAdminModal moderation tabs for admins', async () => {
    setUser('admin');
    const onCreated = vi.fn();
    const onDeleted = vi.fn();

    // 1. Test CreateChatroomModal
    act(() => {
      root.render(
        <ChatroomsProvider>
          <CreateChatroomModal open onClose={vi.fn()} onCreated={onCreated} />
        </ChatroomsProvider>,
      );
    });

    const nameInput = container.querySelector(
      '[data-testid="create-room-name-input"]',
    ) as HTMLInputElement;
    const slugInput = container.querySelector(
      '[data-testid="create-room-slug-input"]',
    ) as HTMLInputElement;

    act(() => {
      setReactInputValue(nameInput, 'OTC Desk & Swaps');
    });
    expect(slugInput.value).toBe('otc-desk-swaps');

    act(() => {
      (
        container.querySelector('[data-testid="create-room-private-toggle"]') as HTMLInputElement
      ).click();
      (
        container.querySelector('[data-testid="create-room-closed-toggle"]') as HTMLInputElement
      ).click();
    });

    await act(async () => {
      (
        container.querySelector('[data-testid="create-room-submit-btn"]') as HTMLButtonElement
      ).click();
    });

    const createEv = publishedTemplates.find((t) => t.kind === NOSTR_KINDS.GROUP_CREATE);
    expect(createEv).toBeDefined();
    expect(createEv?.tags).toContainEqual(['h', 'otc-desk-swaps']);
    expect(createEv?.tags).toContainEqual(['name', 'OTC Desk & Swaps']);
    expect(createEv?.tags).toContainEqual(['private']);
    expect(createEv?.tags).toContainEqual(['closed']);
    expect(onCreated).toHaveBeenCalledWith('otc-desk-swaps');

    // 2. Test ChatroomAdminModal tabs: Settings, Members/Requests, Bans, Invites, Mod Log, Danger Zone
    act(() => {
      root.unmount();
    });
    activeSubs = [];
    publishedTemplates = [];
    root = createRoot(container);

    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomAdminModal open groupId="otc" onClose={vi.fn()} onDeleted={onDeleted} />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-otc',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [
            ['d', 'otc'],
            ['name', 'OTC Desk'],
            ['about', 'Peer trades'],
            ['restricted'],
            ['closed'],
          ],
        }),
        makeEvent({
          id: 'members-otc',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [
            ['d', 'otc'],
            ['p', ADMIN_PK],
          ],
        }),
        makeEvent({
          id: 'join-alice',
          kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
          pubkey: ALICE_PK,
          created_at: NOW_SEC - 60,
          tags: [['-'], ['h', 'otc']],
          content: 'Let me in please',
        }),
        makeEvent({
          id: 'ban-bob',
          kind: NOSTR_KINDS.GROUP_REMOVE_USER,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 50,
          tags: [['-'], ['h', 'otc'], ['p', BOB_PK], ['ban']],
          content: 'Spamming',
        }),
      ]);
    });

    // Settings tab -> edit name and publish 9002
    const editNameInput = container.querySelector(
      '[data-testid="edit-room-name-input"]',
    ) as HTMLInputElement;
    act(() => {
      setReactInputValue(editNameInput, 'OTC Desk Prime');
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="save-room-metadata-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(publishedTemplates.some((t) => t.kind === NOSTR_KINDS.GROUP_EDIT_METADATA)).toBe(true);

    // Members tab -> approve pending join request -> publishes 9000
    act(() => {
      (container.querySelector('[data-testid="mod-tab-members"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector(`[data-testid="pending-join-${ALICE_PK}"]`)).not.toBeNull();
    await act(async () => {
      (
        container.querySelector(`[data-testid="approve-join-${ALICE_PK}"]`) as HTMLButtonElement
      ).click();
    });
    expect(
      publishedTemplates.some(
        (t) =>
          t.kind === NOSTR_KINDS.GROUP_PUT_USER &&
          t.tags.some((tag) => tag[0] === 'p' && tag[1] === ALICE_PK),
      ),
    ).toBe(true);

    // Bans tab -> unban Bob -> publishes 9000 and clears ban row
    act(() => {
      (container.querySelector('[data-testid="mod-tab-bans"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector(`[data-testid="ban-row-${BOB_PK}"]`)).not.toBeNull();
    await act(async () => {
      (
        container.querySelector(`[data-testid="unban-user-${BOB_PK}"]`) as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector(`[data-testid="ban-row-${BOB_PK}"]`)).toBeNull();

    // Invites tab -> create invite code -> publishes 9009
    act(() => {
      (container.querySelector('[data-testid="mod-tab-invites"]') as HTMLButtonElement).click();
    });
    act(() => {
      setReactInputValue(
        container.querySelector('[data-testid="mod-invite-code-input"]') as HTMLInputElement,
        'xsl-otc-2027',
      );
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="mod-create-invite-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(
      publishedTemplates.some(
        (t) =>
          t.kind === NOSTR_KINDS.GROUP_CREATE_INVITE &&
          t.tags.some((tag) => tag[0] === 'code' && tag[1] === 'xsl-otc-2027'),
      ),
    ).toBe(true);
    expect(container.querySelector('[data-testid="invite-row-xsl-otc-2027"]')).not.toBeNull();

    // Mod Log tab -> shows recorded moderation history
    act(() => {
      (container.querySelector('[data-testid="mod-tab-modlog"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mod-panel-modlog"]')?.textContent).toContain(
      'xsl-otc-2027',
    );

    // Danger Zone tab -> requires exact typed groupId before deleting (9008)
    act(() => {
      (container.querySelector('[data-testid="mod-tab-danger"]') as HTMLButtonElement).click();
    });
    const deleteBtn = container.querySelector(
      '[data-testid="delete-room-submit-btn"]',
    ) as HTMLButtonElement;
    const confirmInput = container.querySelector(
      '[data-testid="delete-room-confirm-input"]',
    ) as HTMLInputElement;
    expect(deleteBtn.disabled).toBe(true);

    act(() => {
      setReactInputValue(confirmInput, 'wrong-id');
    });
    expect(deleteBtn.disabled).toBe(true);

    act(() => {
      setReactInputValue(confirmInput, 'otc');
    });
    expect(deleteBtn.disabled).toBe(false);

    await act(async () => {
      deleteBtn.click();
    });
    expect(publishedTemplates.some((t) => t.kind === NOSTR_KINDS.GROUP_DELETE)).toBe(true);
    expect(onDeleted).toHaveBeenCalledWith('otc');
  });

  it('subscribes to moderation/invite/join history when ChatroomAdminModal opens outside the target room', () => {
    setUser('admin');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomAdminModal open groupId="general" onClose={vi.fn()} onDeleted={vi.fn()} />
        </ChatroomsProvider>,
      );
    });

    // Directory delivers 39000 + 39002 (no active ChatroomPage mounted)
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-general',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [
            ['d', 'general'],
            ['name', 'General'],
            ['public'],
          ],
        }),
        makeEvent({
          id: 'members-general',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [
            ['d', 'general'],
            ['p', ADMIN_PK],
          ],
        }),
      ]);
    });

    // Dedicated chatroom-mod-general subscription must exist and populate Bans, Invites, Requests, Mod Log
    const modSub = activeSubs.find((s) => s.subId === 'chatroom-mod-general');
    expect(modSub).toBeDefined();

    act(() => {
      emitToSub('chatroom-mod-general', [
        makeEvent({
          id: 'ban-bob-ext',
          kind: NOSTR_KINDS.GROUP_REMOVE_USER,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 50,
          tags: [['-'], ['h', 'general'], ['p', BOB_PK], ['ban']],
          content: 'Spam',
        }),
        makeEvent({
          id: 'invite-ext',
          kind: NOSTR_KINDS.GROUP_CREATE_INVITE,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 40,
          tags: [['-'], ['h', 'general'], ['code', 'XSL-GEAR-1']],
        }),
        makeEvent({
          id: 'join-alice-ext',
          kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
          pubkey: ALICE_PK,
          created_at: NOW_SEC - 30,
          tags: [['-'], ['h', 'general']],
          content: 'Please approve',
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="mod-tab-bans"]')?.textContent).toContain(
      'BANS (1)',
    );
    expect(container.querySelector('[data-testid="mod-tab-invites"]')?.textContent).toContain(
      'INVITES (1)',
    );
    expect(container.querySelector('[data-testid="mod-tab-modlog"]')?.textContent).toContain(
      'MOD LOG (2)',
    );
    expect(container.querySelector('[data-testid="mod-tab-members"]')?.textContent).toContain(
      '1 REQ',
    );
  });

  it('transitions a hidden+private room live upon invite redemption and re-subscribes to fetch message history', async () => {
    setUser('member');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="secret-vault"
            inviteCode="VAULT-2027"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    // Directory EOSE finishes with no 39000 for secret-vault (because it is hidden)
    act(() => {
      emitToSub('chatrooms-directory', [], true);
      emitToSub('chatroom-room-secret-vault', [], true);
    });

    expect(container.querySelector('[data-testid="hidden-room-invite-form"]')).not.toBeNull();
    const initialRoomSub = activeSubs.find((s) => s.subId === 'chatroom-room-secret-vault');
    expect(initialRoomSub).toBeDefined();

    // Member clicks REDEEM INVITE & JOIN -> publishes 9021 and opens metadata sync sub
    await act(async () => {
      (
        container.querySelector('[data-testid="chatroom-join-submit-btn"]') as HTMLButtonElement
      ).click();
    });

    expect(
      publishedTemplates.some(
        (t) =>
          t.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST &&
          t.tags.some((tag) => tag[0] === 'h' && tag[1] === 'secret-vault') &&
          t.tags.some((tag) => tag[0] === 'code' && tag[1] === 'VAULT-2027'),
      ),
    ).toBe(true);

    const metaSyncSub = activeSubs.find((s) => s.subId.startsWith('chatroom-meta-sync-secret-vault-'));
    expect(metaSyncSub).toBeDefined();

    // Relay returns 39000 + 39002 granting membership to ALICE_PK
    act(() => {
      emitToSub('chatroom-meta-sync-secret-vault-', [
        makeEvent({
          id: 'meta-secret-vault',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [
            ['d', 'secret-vault'],
            ['name', 'Secret Vault'],
            ['private'],
            ['closed'],
            ['hidden'],
          ],
        }),
        makeEvent({
          id: 'members-secret-vault',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 5,
          tags: [
            ['d', 'secret-vault'],
            ['p', ADMIN_PK],
            ['p', ALICE_PK],
          ],
        }),
      ]);
    });

    // Room should immediately open without reload AND re-subscribe chatroom-room-secret-vault
    expect(container.querySelector('[data-testid="chatroom-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chatroom-title"]')?.textContent).toBe(
      'Secret Vault',
    );
    const refreshedRoomSub = activeSubs.find((s) => s.subId === 'chatroom-room-secret-vault');
    expect(refreshedRoomSub).toBeDefined();
    expect(refreshedRoomSub).not.toBe(initialRoomSub);

    // Relay sends historical message over the refreshed subscription -> renders live
    act(() => {
      emitToSub('chatroom-room-secret-vault', [
        makeEvent({
          id: 'hist-vault-msg-1',
          kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 90,
          tags: [['-'], ['h', 'secret-vault']],
          content: 'Welcome to the secret vault archive.',
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="chat-msg-hist-vault-msg-1"]')).not.toBeNull();
    expect(container.textContent).toContain('Welcome to the secret vault archive.');
  });

  it('rejects multi-h-tag and cross-group spoofed reactions defensively on the client', () => {
    setUser('admin');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="general"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    const targetMsgId = '33'.repeat(32);
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-general',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [
            ['d', 'general'],
            ['name', 'General'],
            ['public'],
          ],
        }),
      ]);
      emitToSub('chatroom-room-general', [
        makeEvent({
          id: targetMsgId,
          kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 60,
          tags: [['-'], ['h', 'general']],
          content: 'Admin announcement',
        }),
        // Multi-h-tag bypass attempt
        makeEvent({
          id: 'rx-multi-h',
          kind: NOSTR_KINDS.REACTION,
          pubkey: BOB_PK,
          created_at: NOW_SEC - 30,
          tags: [
            ['-'],
            ['h', 'random'],
            ['h', 'general'],
            ['e', targetMsgId, ''],
            ['p', ADMIN_PK],
            ['k', '9'],
          ],
          content: '💀',
        }),
        // Cross-group single-h reaction targeting a message in general
        makeEvent({
          id: 'rx-wrong-group',
          kind: NOSTR_KINDS.REACTION,
          pubkey: BOB_PK,
          created_at: NOW_SEC - 25,
          tags: [
            ['-'],
            ['h', 'other-room'],
            ['e', targetMsgId, ''],
            ['p', ADMIN_PK],
            ['k', '9'],
          ],
          content: '😈',
        }),
        // Legitimate reaction scoped to general
        makeEvent({
          id: 'rx-legit',
          kind: NOSTR_KINDS.REACTION,
          pubkey: ALICE_PK,
          created_at: NOW_SEC - 20,
          tags: [
            ['-'],
            ['h', 'general'],
            ['e', targetMsgId, ''],
            ['p', ADMIN_PK],
            ['k', '9'],
          ],
          content: '🔥',
        }),
      ]);
    });

    const msgEl = container.querySelector(`[data-testid="chat-msg-${targetMsgId}"]`)!;
    expect(msgEl.textContent).toContain('🔥');
    expect(msgEl.textContent).not.toContain('💀');
    expect(msgEl.textContent).not.toContain('😈');
  });

  it('renders private lock, restricted/closed key, and public # icons in the mobile rooms drawer', () => {
    setUser('member');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="open-room"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-open',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [['d', 'open-room'], ['name', 'Open Room'], ['public']],
        }),
        makeEvent({
          id: 'meta-priv',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [['d', 'priv-room'], ['name', 'Private Room'], ['private']],
        }),
        makeEvent({
          id: 'meta-closed',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 100,
          tags: [['d', 'closed-room'], ['name', 'Closed Room'], ['closed']],
        }),
      ]);
    });

    act(() => {
      (
        container.querySelector('[data-testid="mobile-rooms-drawer-toggle"]') as HTMLButtonElement
      ).click();
    });

    const drawer = container.querySelector('[data-testid="mobile-rooms-drawer"]')!;
    expect(drawer).not.toBeNull();
    // Private and closed rooms render SVG icons; open room renders '#'
    const roomIcons = drawer.querySelectorAll('.chatrooms-room-icon');
    expect(roomIcons.length).toBe(3);
    expect(drawer.querySelectorAll('.chatrooms-room-icon svg').length).toBe(2);
    expect(drawer.querySelectorAll('.chatrooms-room-icon .chatrooms-hash-glyph').length).toBe(1);
  });

  it('fails closed when config.relayPubkey is empty and subscribes once relayPubkey loads', () => {
    setUser('member');
    configState.config.relayPubkey = '';

    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    // Directory subscription is withheld until relayPubkey is known
    expect(activeSubs.find((s) => s.subId === 'chatrooms-directory')).toBeUndefined();

    // Once relayPubkey loads, directory subscription opens and verifies events
    configState.config.relayPubkey = RELAY_PK;
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    expect(activeSubs.find((s) => s.subId === 'chatrooms-directory')).toBeDefined();
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-valid-after-load',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 10,
          tags: [['d', 'general'], ['name', 'General'], ['public']],
        }),
      ]);
    });
    expect(container.textContent).toContain('General');
  });

  it('immediately revokes composer & hides private messages / hidden room when live 39002 removes current user', () => {
    setUser('member');

    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomsSidebar
            currentPath="/chat/secret-room"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
          <ChatroomPage
            groupId="secret-room"
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    // Member is initially admitted to a private room with a message
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-secret-1',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [['d', 'secret-room'], ['name', 'Secret Room'], ['private'], ['closed']],
        }),
        makeEvent({
          id: 'members-secret-1',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 190,
          tags: [['d', 'secret-room'], ['p', ADMIN_PK], ['p', ALICE_PK]],
        }),
        makeEvent({
          id: 'meta-hidden-1',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 200,
          tags: [['d', 'ghost-room'], ['name', 'Ghost Room'], ['private'], ['hidden']],
        }),
        makeEvent({
          id: 'members-hidden-1',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 190,
          tags: [['d', 'ghost-room'], ['p', ADMIN_PK], ['p', ALICE_PK]],
        }),
      ]);
      emitToSub('chatroom-room-secret-room', [
        makeEvent({
          id: 'msg-secret-1',
          kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
          pubkey: ADMIN_PK,
          created_at: NOW_SEC - 100,
          tags: [['-'], ['h', 'secret-room']],
          content: 'Members-only briefing',
        }),
      ]);
    });

    expect(container.textContent).toContain('Members-only briefing');
    expect(container.textContent).toContain('Ghost Room');
    expect(container.querySelector('[data-testid="chatroom-composer-input"]')).not.toBeNull();

    // Relay broadcasts updated 39002 removing Alice from both rooms
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'members-secret-2',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 10,
          tags: [['d', 'secret-room'], ['p', ADMIN_PK]],
        }),
        makeEvent({
          id: 'members-hidden-2',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 10,
          tags: [['d', 'ghost-room'], ['p', ADMIN_PK]],
        }),
      ]);
    });

    // Private room composer & messages immediately disappear; hidden room disappears from sidebar
    expect(container.querySelector('[data-testid="chatroom-composer-input"]')).toBeNull();
    expect(container.textContent).not.toContain('Members-only briefing');
    expect(container.textContent).not.toContain('Ghost Room');
  });

  it('requires non-members to join even open public rooms before showing the IRC composer', () => {
    setUser('member');
    act(() => {
      root.render(
        <ChatroomsProvider>
          <ChatroomPage
            groupId="open-lounge"
            embedded
            onNavigate={vi.fn()}
            onOpenAuth={vi.fn()}
            onOpenCreateRoom={vi.fn()}
            onOpenModRoom={vi.fn()}
          />
        </ChatroomsProvider>,
      );
    });

    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'meta-open-lounge',
          kind: NOSTR_KINDS.GROUP_METADATA,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 60,
          tags: [['d', 'open-lounge'], ['name', 'Open Lounge'], ['public'], ['open']],
        }),
        makeEvent({
          id: 'members-open-lounge-1',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 60,
          tags: [['d', 'open-lounge'], ['p', ADMIN_PK]],
        }),
      ]);
    });

    // Non-member sees compact join bar instead of composer
    expect(container.querySelector('[data-testid="chatroom-composer-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="chatroom-join-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chatroom-join-submit-btn"]')).not.toBeNull();

    // Once 39002 adds Alice as member, composer immediately appears
    act(() => {
      emitToSub('chatrooms-directory', [
        makeEvent({
          id: 'members-open-lounge-2',
          kind: NOSTR_KINDS.GROUP_MEMBERS,
          pubkey: RELAY_PK,
          created_at: NOW_SEC - 10,
          tags: [['d', 'open-lounge'], ['p', ADMIN_PK], ['p', ALICE_PK]],
        }),
      ]);
    });

    expect(container.querySelector('[data-testid="chatroom-composer-input"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chatroom-join-banner"]')).toBeNull();
  });

  it('defines responsive sidebar dimensions (264px / 48px), mobile hiding, reduced-motion, and iOS input sizing in chatrooms.css', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/chatrooms.css'),
      'utf8',
    );
    expect(css).toContain('width: 264px;');
    expect(css).toContain('width: 48px;');
    expect(css).toContain('@media (max-width: 1023px)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('font-size: 16px;');
  });
});
