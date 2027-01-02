// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectMessage } from '../src/lib/nip17';

const SELF_PUBKEY = 'a'.repeat(64);
const PEER_PUBKEY = 'b'.repeat(64);

function makeMessages(count: number): DirectMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `msg-${idx + 1}`,
    wrapId: `wrap-${idx + 1}`,
    senderPubkey: idx % 2 === 0 ? SELF_PUBKEY : PEER_PUBKEY,
    recipientPubkey: idx % 2 === 0 ? PEER_PUBKEY : SELF_PUBKEY,
    peerPubkey: PEER_PUBKEY,
    content: `Dummy message turn #${idx + 1}`,
    createdAt: 1_700_000_000 + idx * 60,
    outgoing: idx % 2 === 0,
  }));
}

const messagesState = {
  conversations: [] as Array<{
    peerPubkey: string;
    lastMessage: DirectMessage;
    messageCount: number;
    unreadCount: number;
  }>,
  messagesByPeer: new Map<string, DirectMessage[]>(),
  loading: false,
  decrypting: false,
  nip44Supported: true,
  decryptError: null as string | null,
  unreadDmCountByPeer: new Map<string, number>(),
  unreadDmIds: new Set<string>(),
  totalUnreadDms: 0,
  sendDirectMessage: vi.fn(),
  markConversationRead: vi.fn(),
  setActivePeerPubkey: vi.fn(),
  retryDecrypt: vi.fn(),
};

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => ({
    signer: null,
    mode: 'nip46',
    pubkey: SELF_PUBKEY,
    npub: null,
    connecting: false,
    restoring: false,
    statusMessage: null,
    bunkerAuthUrl: null,
    error: null,
    nip07Detected: false,
    connectNip07: vi.fn(),
    connectBunker: vi.fn(),
    disconnect: vi.fn(),
    clearError: vi.fn(),
  }),
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => ({
    connectionState: 'connected',
    relayUrl: 'ws://localhost:3001',
    restrictedReason: null,
    lastError: null,
    lastNotice: null,
    isWhitelistedConnected: true,
    isRestricted: false,
    retryAccess: vi.fn(),
    reconnect: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    publishEvent: vi.fn(),
    publishSignedEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => ({
    postCountByAuthor: new Map<string, number>(),
  }),
}));

vi.mock('../src/state/MessagesContext', () => ({
  useMessages: () => messagesState,
}));

vi.mock('../src/state/useProfile', () => ({
  useProfile: () => null,
  useHydrateProfiles: () => {},
}));

import { MessagesPage } from '../src/pages/MessagesPage';

describe('MessagesPage layout & internal scroll', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const msgs = makeMessages(10);
    messagesState.messagesByPeer = new Map([[PEER_PUBKEY, msgs]]);
    messagesState.conversations = [
      {
        peerPubkey: PEER_PUBKEY,
        lastMessage: msgs[msgs.length - 1],
        messageCount: msgs.length,
        unreadCount: 0,
      },
    ];
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('scrolls only the .dm-messages container without invoking scrollIntoView', () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const list = container.querySelector('.dm-messages') as HTMLDivElement | null;
    const composer = container.querySelector('.dm-composer') as HTMLFormElement | null;
    expect(list).not.toBeNull();
    expect(composer).not.toBeNull();

    // Simulate an overflowing message log and append a new turn
    Object.defineProperty(list!, 'scrollHeight', { value: 920, configurable: true });
    list!.scrollTop = 0;

    const updatedMsgs = makeMessages(11);
    messagesState.messagesByPeer = new Map([[PEER_PUBKEY, updatedMsgs]]);
    messagesState.conversations = [
      {
        peerPubkey: PEER_PUBKEY,
        lastMessage: updatedMsgs[updatedMsgs.length - 1],
        messageCount: updatedMsgs.length,
        unreadCount: 0,
      },
    ];

    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    expect(list!.scrollTop).toBe(920);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it('constrains .dm-shell grid row height so .dm-messages scrolls and .dm-composer stays visible', () => {
    const cssPath = path.resolve(__dirname, '../src/styles/messages.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const shellBlock = css.match(/\.dm-shell\s*\{[^}]*\}/)?.[0] ?? '';
    expect(shellBlock).toContain('grid-template-rows: minmax(0, 1fr)');
    expect(shellBlock).toContain('height: 74vh');
    expect(shellBlock).toContain('overflow: hidden');

    const threadBlock = css.match(/\.dm-thread\s*\{[^}]*\}/)?.[0] ?? '';
    expect(threadBlock).toContain('min-height: 0');
    expect(threadBlock).toContain('overflow: hidden');
  });

  it('opens the full EmojiPicker from the DM reply composer and inserts emojis at cursor position', () => {
    messagesState.nip44Supported = true;
    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const textarea = container.querySelector('#dm-composer-input') as HTMLTextAreaElement;
    const toggleBtn = container.querySelector('[data-testid="dm-emoji-toggle"]') as HTMLButtonElement;
    expect(textarea).not.toBeNull();
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.disabled).toBe(false);
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();

    // Type initial draft and position cursor between "Hello " and "friend"
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(textarea, 'Hello friend');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      textarea.setSelectionRange(6, 6);
      textarea.dispatchEvent(new Event('select', { bubbles: true }));
    });

    // Open DM emoji picker
    act(() => {
      toggleBtn.click();
    });

    const picker = container.querySelector('[data-testid="emoji-picker"]') as HTMLElement;
    expect(picker).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    // Toggle the + button to browse the full Unicode catalog and pick Italy flag
    const catalogBtn = container.querySelector(
      '[data-testid="emoji-catalog-toggle"]',
    ) as HTMLButtonElement;
    expect(catalogBtn).not.toBeNull();
    act(() => {
      catalogBtn.click();
    });
    expect(picker.dataset.catalogMode).toBe('full');

    const flagsTab = container.querySelector(
      '[data-testid="emoji-unicode-tab-8"]',
    ) as HTMLButtonElement;
    act(() => {
      flagsTab.click();
    });

    const italyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.emoji-cell')).find(
      (btn) => btn.textContent === '🇮🇹',
    );
    expect(italyBtn).toBeDefined();

    act(() => {
      italyBtn!.click();
    });

    expect(textarea.value).toBe('Hello 🇮🇹friend');
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();

    // Reopen and verify clicking outside dismisses the picker
    act(() => {
      toggleBtn.click();
    });
    expect(container.querySelector('[data-testid="emoji-picker"]')).not.toBeNull();

    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="emoji-picker"]')).toBeNull();
  });

  it('disables the DM emoji picker toggle when NIP-44 encryption is unavailable', () => {
    messagesState.nip44Supported = false;
    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const toggleBtn = container.querySelector('[data-testid="dm-emoji-toggle"]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.disabled).toBe(true);
    messagesState.nip44Supported = true;
  });

  it('splits .dm-thread-head into a top utility bar and full-width peer identity row on mobile', () => {
    act(() => {
      root.render(<MessagesPage peerPubkeyParam={PEER_PUBKEY} />);
    });

    const head = container.querySelector('.dm-thread-head');
    const bar = head?.querySelector('.dm-thread-head-bar');
    const peer = head?.querySelector('.dm-thread-peer');

    expect(head).not.toBeNull();
    expect(bar).not.toBeNull();
    expect(peer).not.toBeNull();
    expect(bar?.querySelector('.dm-mobile-back')).not.toBeNull();
    expect(bar?.querySelector('.dm-thread-head-actions')).not.toBeNull();
    // Back button is no longer squeezed beside the avatar and username
    expect(peer?.querySelector('.dm-mobile-back')).toBeNull();

    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/messages.css'),
      'utf8',
    );
    expect(css).toContain('.dm-thread-head {\n    flex-direction: column;');
    expect(css).toContain('.dm-thread-peer {\n    order: 2;\n    width: 100%;');
    expect(css).toContain('.dm-thread-head .dm-relay-badge {\n    display: none;');
  });

  it('uses container queries and anti-squash flex rules so split-screen/narrow containers never crush DMs into a 1-char column', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/messages.css'),
      'utf8',
    );

    // Container query on .dm-page scoped above 640px so mobile fixed emoji popover stays viewport-relative
    expect(css).toContain('container-type: inline-size;');
    expect(css).toContain('container-name: dm-page;');
    expect(css).toContain('@container dm-page (max-width: 780px)');
    expect(css).toContain('@container dm-page (max-width: 520px)');

    // Peer identity truncates cleanly with ellipsis instead of wrapping letter-by-letter vertically
    const peerNameBlock = css.match(/\.dm-thread-peer-name\s*\{[^}]*\}/)?.[0] ?? '';
    expect(peerNameBlock).toContain('text-overflow: ellipsis');
    expect(peerNameBlock).toContain('white-space: nowrap');
    expect(peerNameBlock).not.toContain('overflow-wrap: anywhere');

    const peerHandleBlock = css.match(/\.dm-thread-peer-handle\s*\{[^}]*\}/)?.[0] ?? '';
    expect(peerHandleBlock).toContain('text-overflow: ellipsis');
    expect(peerHandleBlock).toContain('white-space: nowrap');

    // Composer footer wraps cleanly so keyboard hints cannot collide with the relay encryption status
    const hintBlock = css.match(/\.dm-composer-hint\s*\{[^}]*\}/)?.[0] ?? '';
    expect(hintBlock).toContain('flex-wrap: wrap');
  });
});
