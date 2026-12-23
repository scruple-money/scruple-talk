import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { nip19 } from 'nostr-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FORUM_CATEGORIES, pubkeyToNpub, type UserProfile } from '@scruple-talk/shared';
import {
  extractProfileAboutPubkeys,
  parseProfileAbout,
  truncateProfileAboutTokens,
} from '../src/lib/profile-about';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALICE_PK = '11'.repeat(32);
const BOB_PK = '22'.repeat(32);
const CLARA_PK = '33'.repeat(32);
const ALICE_NPUB = nip19.npubEncode(ALICE_PK);
const BOB_NPUB = nip19.npubEncode(BOB_PK);
const CLARA_NPROFILE = nip19.nprofileEncode({
  pubkey: CLARA_PK,
  relays: ['wss://relay.damus.io', 'wss://nos.lol'],
});

const hydratedPubkeyCalls: string[][] = [];
const mockProfiles = new Map<string, UserProfile>();

vi.mock('../src/state/useProfile', () => ({
  useProfile: (pubkey: string | null | undefined) => (pubkey ? (mockProfiles.get(pubkey) ?? null) : null),
  useHydrateProfiles: (pubkeys: readonly string[]) => {
    if (pubkeys.length > 0) {
      hydratedPubkeyCalls.push([...pubkeys]);
    }
  },
}));

vi.mock('../src/state/AuthContext', () => ({
  useAuth: () => ({
    pubkey: BOB_PK,
    npub: BOB_NPUB,
  }),
}));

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
    },
    loading: false,
    error: null,
    refreshConfig: vi.fn(),
  }),
}));

vi.mock('../src/state/RelayContext', () => ({
  useRelay: () => ({
    connectionState: 'connected',
    relayUrl: 'ws://localhost:3001',
    isWhitelistedConnected: true,
    isRestricted: false,
    subscribe: vi.fn((_id: string, _filters: unknown, handlers?: { onEose?: () => void }) => {
      handlers?.onEose?.();
      return () => {};
    }),
  }),
}));

vi.mock('../src/state/ForumContext', () => ({
  useForum: () => ({
    topics: [],
    topicsById: new Map(),
    repliesById: new Map(),
    reactionsByAuthorPubkey: new Map(),
    postCountByAuthor: new Map(),
    ingestEvent: vi.fn(),
  }),
}));

vi.mock('../src/state/TradeContext', () => ({
  useOptionalTrade: () => null,
}));

import { ProfileAbout } from '../src/components/ProfileAbout';
import { ProfilePage } from '../src/pages/ProfilePage';

describe('profile-about parser & truncator', () => {
  it('parses http(s) URLs, bare www. domains, and strips trailing punctuation safely', () => {
    const bio =
      'Docs at (https://scruple.money/docs), wiki https://en.wikipedia.org/wiki/Scruple_(unit). Also www.example.org/info! Ignore test@www.example.com and javascript:alert(1).';
    const tokens = parseProfileAbout(bio);
    const urls = tokens.filter((t) => t.type === 'url');

    expect(urls).toEqual([
      {
        type: 'url',
        raw: 'https://scruple.money/docs',
        href: 'https://scruple.money/docs',
        label: 'https://scruple.money/docs',
      },
      {
        type: 'url',
        raw: 'https://en.wikipedia.org/wiki/Scruple_(unit)',
        href: 'https://en.wikipedia.org/wiki/Scruple_(unit)',
        label: 'https://en.wikipedia.org/wiki/Scruple_(unit)',
      },
      {
        type: 'url',
        raw: 'www.example.org/info',
        href: 'https://www.example.org/info',
        label: 'www.example.org/info',
      },
    ]);

    const combinedText = tokens
      .filter((t) => t.type === 'text')
      .map((t) => t.text)
      .join('');
    expect(combinedText).toContain('test@www.example.com');
    expect(combinedText).toContain('javascript:alert(1)');
  });

  it('parses nostr:npub1 and nostr:nprofile1 references and falls back on invalid bech32', () => {
    const bio = `Working with nostr:${BOB_NPUB}, NOSTR:${CLARA_NPROFILE.toUpperCase()}, and nostr:npub1invalidnotvalid.`;
    const tokens = parseProfileAbout(bio);
    const mentions = tokens.filter((t) => t.type === 'nostr_profile');

    expect(mentions).toHaveLength(2);
    expect(mentions[0]).toMatchObject({ type: 'nostr_profile', pubkey: BOB_PK });
    expect(mentions[1]).toMatchObject({ type: 'nostr_profile', pubkey: CLARA_PK });
    expect(extractProfileAboutPubkeys(tokens)).toEqual([BOB_PK, CLARA_PK]);

    const textJoined = tokens
      .filter((t) => t.type === 'text')
      .map((t) => t.text)
      .join('');
    expect(textJoined).toContain('nostr:npub1invalidnotvalid.');
  });

  it('does not truncate short bios or bios whose raw length is inflated by nostr:nprofile1 URIs', () => {
    const bio = `Co-maintaining Scruple with nostr:${BOB_NPUB} and nostr:${CLARA_NPROFILE} and nostr:${ALICE_NPUB} at https://scruple.money`;
    expect(bio.length).toBeGreaterThan(280);

    const tokens = parseProfileAbout(bio);
    const result = truncateProfileAboutTokens(tokens);
    expect(result.truncated).toBe(false);
    expect(result.tokens).toEqual(tokens);
  });

  it('truncates long character bios cleanly at word boundaries without splitting tokens', () => {
    const prefix = 'Scruple contributor building archival tools. '.repeat(6); // 270 chars
    const bio = `${prefix}Follow nostr:${BOB_NPUB} and visit https://scruple.money/long-guide for details.`;
    const tokens = parseProfileAbout(bio);
    const result = truncateProfileAboutTokens(tokens, { maxChars: 280, maxLines: 4 });

    expect(result.truncated).toBe(true);
    // Should stop before the nostr mention / URL rather than corrupting either token
    expect(result.tokens.some((t) => t.type === 'url')).toBe(false);
    const last = result.tokens[result.tokens.length - 1];
    expect(last?.type).toBe('text');
    if (last?.type === 'text') {
      expect(last.text.endsWith(' ')).toBe(false);
    }
  });

  it('truncates multi-line bios after maxLines and trims trailing blank lines', () => {
    const bio = 'Line 1\n\nLine 2\n\nLine 3';
    const tokens = parseProfileAbout(bio);
    const result = truncateProfileAboutTokens(tokens, { maxChars: 280, maxLines: 4 });

    expect(result.truncated).toBe(true);
    expect(result.tokens).toEqual([{ type: 'text', text: 'Line 1\n\nLine 2' }]);
  });

  it('keeps href intact when a single leading URL exceeds maxChars', () => {
    const longUrl = `https://example.com/${'a'.repeat(320)}`;
    const tokens = parseProfileAbout(longUrl);
    const result = truncateProfileAboutTokens(tokens, { maxChars: 80 });

    expect(result.truncated).toBe(true);
    expect(result.tokens).toHaveLength(1);
    expect(result.tokens[0]).toEqual({
      type: 'url',
      raw: longUrl,
      href: longUrl,
      label: longUrl.slice(0, 80),
    });
  });
});

describe('ProfileAbout & ProfilePage integration', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    hydratedPubkeyCalls.length = 0;
    mockProfiles.clear();
    mockProfiles.set(BOB_PK, {
      pubkey: BOB_PK,
      npub: BOB_NPUB,
      displayName: 'Bob Ledger',
      updatedAt: 1,
    });
    mockProfiles.set(CLARA_PK, {
      pubkey: CLARA_PK,
      npub: pubkeyToNpub(CLARA_PK),
      name: 'clara_vault',
      updatedAt: 1,
    });
  });

  afterEach(() => {
    container.remove();
  });

  it('linkifies URLs and nostr:npub/nprofile references without a toggle on short bios', () => {
    const onNavigate = vi.fn();
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ProfileAbout
            about={`Building on https://scruple.money with nostr:${BOB_NPUB} & nostr:${CLARA_NPROFILE}.`}
            resetKey={ALICE_PK}
            onNavigate={onNavigate}
          />,
        );
      });

      expect(container.querySelector('[data-testid="profile-about-toggle"]')).toBeNull();
      expect(hydratedPubkeyCalls.some((list) => list.includes(BOB_PK) && list.includes(CLARA_PK))).toBe(
        true,
      );

      const urlLink = container.querySelector('a.profile-about-link') as HTMLAnchorElement;
      expect(urlLink).not.toBeNull();
      expect(urlLink.getAttribute('href')).toBe('https://scruple.money');
      expect(urlLink.getAttribute('target')).toBe('_blank');
      expect(urlLink.getAttribute('rel')).toContain('noopener');

      const nostrLinks = Array.from(
        container.querySelectorAll('a.profile-about-nostr-link'),
      ) as HTMLAnchorElement[];
      expect(nostrLinks).toHaveLength(2);
      expect(nostrLinks[0].textContent).toBe('@Bob Ledger');
      expect(nostrLinks[0].getAttribute('href')).toBe(`/u/${BOB_PK}`);
      expect(nostrLinks[1].textContent).toBe('@clara_vault');
      expect(nostrLinks[1].getAttribute('href')).toBe(`/u/${CLARA_PK}`);

      act(() => {
        nostrLinks[1].click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${CLARA_PK}`);
    } finally {
      act(() => root.unmount());
    }
  });

  it('caps long bios with a Show more / Show less toggle and resets when resetKey changes', () => {
    const onNavigate = vi.fn();
    const longBio = [
      'Scruple protocol researcher and long-form archival ledger maintainer.',
      'Working on P2P orderbooks, NIP-44 workbenches, and zero-DM atomic settlement.',
      'Running nodes across multiple regions and publishing weekly engineering notes.',
      'Also maintaining tools, documentation, and verification scripts for the community.',
      `More at https://scruple.money/roadmap and nostr:${BOB_NPUB}.`,
    ].join('\n');

    const root = createRoot(container);
    try {
      act(() => {
        root.render(<ProfileAbout about={longBio} resetKey={ALICE_PK} onNavigate={onNavigate} />);
      });

      const toggle = container.querySelector(
        '[data-testid="profile-about-toggle"]',
      ) as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      expect(toggle.textContent).toBe('Show more');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.profile-about-ellipsis')).not.toBeNull();
      expect(container.querySelector('a.profile-about-link')).toBeNull();

      // Expand
      act(() => {
        toggle.click();
      });
      expect(toggle.textContent).toBe('Show less');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.profile-about-ellipsis')).toBeNull();
      expect(container.querySelector('a.profile-about-link')?.getAttribute('href')).toBe(
        'https://scruple.money/roadmap',
      );
      expect(container.querySelector('a.profile-about-nostr-link')?.textContent).toBe('@Bob Ledger');

      // Navigating to another profile resets expanded -> false
      act(() => {
        root.render(<ProfileAbout about={longBio} resetKey={CLARA_PK} onNavigate={onNavigate} />);
      });
      const resetToggle = container.querySelector(
        '[data-testid="profile-about-toggle"]',
      ) as HTMLButtonElement;
      expect(resetToggle.textContent).toBe('Show more');
      expect(resetToggle.getAttribute('aria-expanded')).toBe('false');

      // Toggle expand then collapse
      act(() => {
        resetToggle.click();
      });
      expect(resetToggle.textContent).toBe('Show less');
      act(() => {
        resetToggle.click();
      });
      expect(resetToggle.textContent).toBe('Show more');
    } finally {
      act(() => root.unmount());
    }
  });

  it('renders capped linkified bio inside ProfilePage', () => {
    const onNavigate = vi.fn();
    mockProfiles.set(ALICE_PK, {
      pubkey: ALICE_PK,
      npub: ALICE_NPUB,
      displayName: 'Alice Mint',
      about: `Line 1: https://scruple.money\nLine 2: nostr:${BOB_NPUB}\nLine 3: market maker\nLine 4: zero-conf checks\nLine 5: hidden until expanded nostr:${CLARA_NPROFILE}`,
      updatedAt: 1,
    });

    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ProfilePage pubkeyParam={ALICE_PK} onNavigate={onNavigate} onOpenAuth={vi.fn()} />,
        );
      });

      const aboutEl = container.querySelector('[data-testid="profile-about"]');
      expect(aboutEl).not.toBeNull();
      expect(aboutEl?.textContent).toContain('@Bob Ledger');
      expect(aboutEl?.textContent).not.toContain('hidden until expanded');

      const toggle = container.querySelector(
        '[data-testid="profile-about-toggle"]',
      ) as HTMLButtonElement;
      expect(toggle).not.toBeNull();

      act(() => {
        toggle.click();
      });
      expect(aboutEl?.textContent).toContain('hidden until expanded');
      expect(aboutEl?.textContent).toContain('@clara_vault');

      const claraLink = Array.from(
        container.querySelectorAll('a.profile-about-nostr-link'),
      ).find((el) => el.textContent === '@clara_vault') as HTMLAnchorElement;
      expect(claraLink).not.toBeUndefined();
      act(() => {
        claraLink.click();
      });
      expect(onNavigate).toHaveBeenCalledWith(`/u/${CLARA_PK}`);
    } finally {
      act(() => root.unmount());
    }
  });
});
