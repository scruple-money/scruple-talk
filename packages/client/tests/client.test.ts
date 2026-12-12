import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import {
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  hasProtectedTag,
  NOSTR_KINDS,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';

import {
  extractReferencedPubkeys,
  isImageUrl,
  isSafeHttpLink,
  parseContent,
} from '../src/lib/content';
import { ContentRenderer } from '../src/components/ContentRenderer';
import {
  generateAvatarModel,
  getDisplayName,
  parseKind0Profile,
  ProfilePool,
  profilePool,
} from '../src/lib/profile-pool';
import {
  Nip07Signer,
  signProtectedEvent,
  validateBunkerUriFormat,
  type NostrSigner,
} from '../src/lib/signer';
import { isEventDeletedByAuthor, buildPostCountByAuthor } from '../src/state/ForumContext';
import { ReactionBar } from '../src/components/ReactionBar';
import { profilePath } from '../src/components/AuthorName';
import type { ParsedReaction, ParsedReply, ParsedTopic } from '@scruple-talk/shared';

function createLocalTestSigner(): { signer: NostrSigner; pubkey: string; npub: string } {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const npub = nip19.npubEncode(pubkey);

  const signer: NostrSigner = {
    mode: 'nip07',
    async getPublicKey() {
      return pubkey;
    },
    async signEvent(template: UnsignedEventTemplate) {
      return finalizeEvent(template, sk) as NostrEvent;
    },
    async disconnect() {},
  };

  return { signer, pubkey, npub };
}

describe('Safe content parser & React renderer (zero dangerouslySetInnerHTML)', () => {
  beforeEach(() => {
    profilePool.clearCache();
  });

  it('parses markdown headings, bold, italic, inline code, blockquotes, lists, and fenced code blocks', () => {
    const md = [
      '# Scruple Specs',
      '',
      'Use **5,000 grains** (*dust floor*) and `scruple wallet new` command.',
      '',
      '> One scruple equals twenty grains in apothecary weight.',
      '',
      '- RandomX PoW',
      '- SQIsign L1',
      '',
      '```rust',
      'const DUST_FLOOR: u64 = 5_000;',
      '```',
    ].join('\n');

    const blocks = parseContent(md);
    expect(blocks.map((b) => b.type)).toEqual([
      'heading',
      'paragraph',
      'blockquote',
      'list',
      'codeblock',
    ]);

    const html = renderToStaticMarkup(React.createElement(ContentRenderer, { content: md }));
    expect(html).toContain('<h3>Scruple Specs</h3>');
    expect(html).toContain('<strong>5,000 grains</strong>');
    expect(html).toContain('<em>dust floor</em>');
    expect(html).toContain('<code class="inline-code">scruple wallet new</code>');
    expect(html).toContain('<blockquote class="content-quote">');
    expect(html).toContain('<li>RandomX PoW</li>');
    expect(html).toContain('const DUST_FLOOR: u64 = 5_000;');
  });

  it('auto-links HTTP(S) URLs safely and detects inline images including query parameters', () => {
    expect(isSafeHttpLink('https://scruple.money/spec')).toBe(true);
    expect(isSafeHttpLink('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpLink('data:text/html,<script>alert(1)</script>')).toBe(false);

    expect(isImageUrl('https://cdn.example.com/chart.png?width=800')).toBe(true);
    expect(isImageUrl('https://cdn.example.com/photo.WEBP')).toBe(true);
    expect(isImageUrl('https://cdn.example.com/photo.avif#top')).toBe(true);
    expect(isImageUrl('https://scruple.money/whitepaper')).toBe(false);

    const content = [
      'Read the spec at https://scruple.money/spec.',
      '',
      'https://example.org/diagram.png?v=2',
    ].join('\n');

    const html = renderToStaticMarkup(React.createElement(ContentRenderer, { content }));
    expect(html).toContain('href="https://scruple.money/spec"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('<img src="https://example.org/diagram.png?v=2"');
  });

  it('strictly escapes raw HTML/XSS payloads and neutralizes javascript:/data: links', () => {
    const xssPayload = [
      '<script>alert("xss")</script>',
      '<img src=x onerror=alert(1)>',
      '[click me](javascript:alert(1))',
      '![bad](data:image/svg+xml,<svg onload=alert(1)>)',
    ].join('\n\n');

    const html = renderToStaticMarkup(
      React.createElement(ContentRenderer, { content: xssPayload }),
    );

    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:image/svg+xml');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('click me');
    expect(html).toContain('bad');
  });

  it('parses nostr:npub1, nostr:nprofile1, and nostr:nevent1 mentions and hydrates profile names', () => {
    const { pubkey, npub } = createLocalTestSigner();
    const nprofile = nip19.nprofileEncode({ pubkey, relays: ['wss://purplepag.es'] });
    const fakeEventId = 'a'.repeat(64);
    const nevent = nip19.neventEncode({ id: fakeEventId });

    profilePool.setProfile({
      pubkey,
      npub,
      displayName: 'Alice Apothecary',
      name: 'alice',
      updatedAt: 1_750_000_000,
    });

    const content = `Thanks nostr:${npub} and nostr:${nprofile} — see nostr:${nevent}`;
    const referenced = extractReferencedPubkeys(content);
    expect(referenced).toEqual([pubkey]);

    const html = renderToStaticMarkup(React.createElement(ContentRenderer, { content }));
    expect(html).toContain('@Alice Apothecary');
    expect(html).toContain('nostr-chip');
  });
});

describe('External profile hydrator, two-tier cache & deterministic archival avatar fallback', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('hydrates newest kind:0 profile from batched external fetcher, caches in memory & localStorage, and rejects unsafe picture URLs', async () => {
    const { pubkey } = createLocalTestSigner();
    const olderEvent: NostrEvent = {
      id: '1'.repeat(64),
      pubkey,
      created_at: 1000,
      kind: NOSTR_KINDS.METADATA,
      tags: [],
      content: JSON.stringify({ name: 'old-name', picture: 'javascript:alert(1)' }),
      sig: '2'.repeat(128),
    };
    const newerEvent: NostrEvent = {
      id: '3'.repeat(64),
      pubkey,
      created_at: 2000,
      kind: NOSTR_KINDS.METADATA,
      tags: [],
      content: JSON.stringify({
        name: 'satoshi_xsl',
        display_name: 'Satoshi Scruple',
        nip05: 'satoshi@scruple.money',
        picture: 'https://scruple.money/avatar.png',
      }),
      sig: '4'.repeat(128),
    };

    const parsedUnsafe = parseKind0Profile(olderEvent);
    expect(parsedUnsafe?.picture).toBeUndefined();

    const fetcher = vi.fn(async () => [olderEvent, newerEvent]);
    const storageKey = 'test-profiles-cache-1';
    const pool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher,
      storageKey,
    });

    pool.request([pubkey]);
    await pool.flushBatch();

    expect(fetcher).toHaveBeenCalledTimes(1);
    const cached = pool.getCached(pubkey);
    expect(cached?.displayName).toBe('Satoshi Scruple');
    expect(cached?.nip05).toBe('satoshi@scruple.money');
    expect(cached?.picture).toBe('https://scruple.money/avatar.png');

    // Second instance restores from localStorage without re-fetching
    const fetcher2 = vi.fn(async () => []);
    const restoredPool = new ProfilePool({
      relays: ['wss://purplepag.es'],
      fetcher: fetcher2,
      storageKey,
    });
    expect(restoredPool.getCached(pubkey)?.displayName).toBe('Satoshi Scruple');
    expect(restoredPool.isFresh(pubkey)).toBe(true);
  });

  it('gracefully falls back to truncated npub and deterministic archival monogram avatar when uncached or offline', async () => {
    const { pubkey } = createLocalTestSigner();
    const failingPool = new ProfilePool({
      relays: ['wss://offline.example'],
      fetcher: async () => {
        throw new Error('relay unreachable');
      },
      storageKey: 'test-profiles-offline',
    });

    failingPool.request([pubkey]);
    await failingPool.flushBatch();

    expect(failingPool.getCached(pubkey)).toBeNull();
    const fallbackName = getDisplayName(pubkey, null);
    expect(fallbackName.startsWith('npub1')).toBe(true);
    expect(fallbackName).toContain('…');

    const avatarA = generateAvatarModel(pubkey);
    const avatarB = generateAvatarModel(pubkey);
    expect(avatarA).toEqual(avatarB);
    expect(avatarA.initials).toHaveLength(2);

    const namedAvatar = generateAvatarModel(pubkey, 'Ada Lovelace');
    expect(namedAvatar.initials).toBe('AL');
  });
});

describe('NIP-07 & NIP-46 signer wrappers and mandatory NIP-70 protected event creation', () => {
  it('validates NIP-07 window.nostr availability, pubkey normalization, and signing', async () => {
    expect(() => new Nip07Signer(undefined)).toThrow(/NIP-07/i);

    const sk = generateSecretKey();
    const pk = getPublicKey(sk);

    const mockExtension = {
      async getPublicKey() {
        return pk.toUpperCase();
      },
      async signEvent(template: UnsignedEventTemplate) {
        return finalizeEvent(template, sk) as NostrEvent;
      },
    };

    const signer = new Nip07Signer(mockExtension);
    const resolvedPk = await signer.getPublicKey();
    expect(resolvedPk).toBe(pk);

    const signed = await signProtectedEvent(signer, {
      kind: 11,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['title', 'Unprotected draft'], ['t', 'general-discussion']],
      content: 'Testing auto NIP-70 tag',
    });

    expect(hasProtectedTag(signed)).toBe(true);
    expect(verifyEvent(signed)).toBe(true);
  });

  it('validates NIP-46 bunker:// URIs and NIP-05 bunker addresses', () => {
    const validPubkey = 'a'.repeat(64);
    expect(
      validateBunkerUriFormat(`bunker://${validPubkey}?relay=wss://relay.nsec.app&secret=xyz`).ok,
    ).toBe(true);
    expect(validateBunkerUriFormat('alice@nsec.app').ok).toBe(true);

    expect(validateBunkerUriFormat('').ok).toBe(false);
    expect(validateBunkerUriFormat('bunker://short?relay=wss://relay.nsec.app').ok).toBe(false);
    expect(validateBunkerUriFormat(`bunker://${validPubkey}`).ok).toBe(false);
    expect(validateBunkerUriFormat('https://example.com').ok).toBe(false);
  });

  it('rejects any signer that strips the mandatory NIP-70 ["-"] tag', async () => {
    const strippingSigner: NostrSigner = {
      mode: 'nip07',
      async getPublicKey() {
        return 'b'.repeat(64);
      },
      async signEvent(template) {
        return {
          id: 'c'.repeat(64),
          pubkey: 'b'.repeat(64),
          created_at: template.created_at,
          kind: template.kind,
          tags: template.tags.filter((t) => !(t.length === 1 && t[0] === '-')),
          content: template.content,
          sig: 'd'.repeat(128),
        };
      },
      async disconnect() {},
    };

    await expect(
      signProtectedEvent(strippingSigner, {
        kind: 11,
        created_at: 1_750_000_000,
        tags: [['title', 'Hello']],
        content: 'Body',
      }),
    ).rejects.toThrow(/NIP-70/i);
  });

  it('builds and signs valid NIP-70 protected topic, reply, reaction, and deletion events', async () => {
    const { signer, pubkey } = createLocalTestSigner();
    const relayUrl = 'ws://localhost:3001';

    const topicEvent = await signProtectedEvent(
      signer,
      buildTopicTemplate({
        title: 'RandomX benchmark on Ryzen 9',
        categorySlug: 'mining',
        content: 'Seeing 14.2 kH/s at 65W.',
      }),
    );
    expect(topicEvent.kind).toBe(NOSTR_KINDS.FORUM_TOPIC);
    expect(hasProtectedTag(topicEvent)).toBe(true);
    expect(verifyEvent(topicEvent)).toBe(true);

    const replyEvent = await signProtectedEvent(
      signer,
      buildReplyTemplate({
        topicId: topicEvent.id,
        topicAuthorPubkey: pubkey,
        parentId: topicEvent.id,
        parentAuthorPubkey: pubkey,
        parentKind: 11,
        categorySlug: 'mining',
        relayUrl,
        content: 'Great efficiency!',
      }),
    );
    expect(replyEvent.kind).toBe(NOSTR_KINDS.FORUM_REPLY);
    expect(hasProtectedTag(replyEvent)).toBe(true);
    expect(verifyEvent(replyEvent)).toBe(true);

    const reactionEvent = await signProtectedEvent(
      signer,
      buildReactionTemplate({
        targetId: replyEvent.id,
        targetAuthorPubkey: pubkey,
        targetKind: 1111,
        topicId: topicEvent.id,
        relayUrl,
        emoji: '℈',
      }),
    );
    expect(reactionEvent.kind).toBe(NOSTR_KINDS.REACTION);
    expect(hasProtectedTag(reactionEvent)).toBe(true);
    expect(verifyEvent(reactionEvent)).toBe(true);

    const deletionEvent = await signProtectedEvent(
      signer,
      buildDeletionTemplate({
        targetIds: [reactionEvent.id],
        targetKind: NOSTR_KINDS.REACTION,
      }),
    );
    expect(deletionEvent.kind).toBe(NOSTR_KINDS.DELETION);
    expect(hasProtectedTag(deletionEvent)).toBe(true);
    expect(verifyEvent(deletionEvent)).toBe(true);
  });

  it('NIP-09 client guard only suppresses events deleted by their original author (ignores third-party kind:5)', () => {
    const alice = 'a'.repeat(64);
    const mallory = 'b'.repeat(64);
    const aliceTopicId = '1'.repeat(64);
    const aliceReplyId = '2'.repeat(64);

    const deletedByTarget = new Map<string, Set<string>>([
      [aliceTopicId, new Set([mallory])], // Mallory attempts to delete Alice's topic
      [aliceReplyId, new Set([mallory, alice])], // Alice legitimately deletes her own reply
    ]);

    expect(isEventDeletedByAuthor(deletedByTarget, aliceTopicId, alice)).toBe(false);
    expect(isEventDeletedByAuthor(deletedByTarget, aliceReplyId, alice)).toBe(true);
    expect(isEventDeletedByAuthor(deletedByTarget, '3'.repeat(64), alice)).toBe(false);
  });
});

function makeParsedReaction(id: string, pubkey: string, emoji: string, targetId = 'f'.repeat(64)): ParsedReaction {
  return {
    id,
    pubkey,
    createdAt: 1_750_000_000,
    targetId,
    topicId: null,
    emoji,
    event: {
      id,
      pubkey,
      created_at: 1_750_000_000,
      kind: NOSTR_KINDS.REACTION,
      tags: [['e', targetId], ['k', '11']],
      content: emoji,
      sig: '0'.repeat(128),
    },
  };
}

describe('Reaction pills with reactor avatars & profile routes', () => {
  const noop = () => {};

  it('renders one overlapping avatar per unique reactor inside each emoji pill', () => {
    const alice = 'a'.repeat(64);
    const bob = 'b'.repeat(64);
    const carol = 'c'.repeat(64);
    const dave = 'd'.repeat(64);
    const erin = 'e'.repeat(64);

    const reactions = [
      makeParsedReaction('1'.repeat(64), alice, '🔥'),
      makeParsedReaction('2'.repeat(64), bob, '🔥'),
      makeParsedReaction('3'.repeat(64), carol, '🔥'),
      makeParsedReaction('4'.repeat(64), dave, '❤'),
      makeParsedReaction('5'.repeat(64), erin, '❤'),
    ];

    const html = renderToStaticMarkup(
      React.createElement(ReactionBar, {
        reactions,
        currentUserPubkey: null,
        onNavigate: noop,
        onToggleReaction: async () => {},
      }),
    );

    // 3 avatars in the fire pill + 2 in the heart pill
    expect((html.match(/reaction-avatar-link/g) ?? []).length).toBe(5);
    expect(html).toContain('>🔥</span><span>3</span>');
    expect(html).toContain('>❤</span><span>2</span>');
    // Every avatar links to that reactor's profile page
    expect((html.match(/href="\/u\/[0-9a-f]{64}"/g) ?? []).length).toBe(5);
  });

  it('collapses to +N when more than three users reacted with the same emoji and dedupes repeat reactors', () => {
    const pubkeys = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(64));
    const reactions = pubkeys.map((pk, i) =>
      makeParsedReaction(`${i + 1}`.padStart(64, '0'), pk, '👍'),
    );
    // Same user reacting twice with the same emoji must count once
    reactions.push(makeParsedReaction('f'.repeat(64), pubkeys[0], '👍'));

    const html = renderToStaticMarkup(
      React.createElement(ReactionBar, {
        reactions,
        currentUserPubkey: null,
        onNavigate: noop,
        onToggleReaction: async () => {},
      }),
    );

    expect((html.match(/reaction-avatar-link/g) ?? []).length).toBe(3);
    expect(html).toContain('+2');
    expect(html).toContain('>👍</span><span>5</span>');
  });

  it('exposes the /u/<pubkey> profile route path', () => {
    const pk = 'a'.repeat(64);
    expect(profilePath(pk)).toBe(`/u/${pk}`);
  });

  it('counts topics + replies per author for post-count badges', () => {
    const alice = 'a'.repeat(64);
    const bob = 'b'.repeat(64);
    const topic = (id: string, pubkey: string) =>
      ({ id, pubkey, createdAt: 1, title: 't', categorySlug: 'c', content: '', event: {} }) as unknown as ParsedTopic;
    const reply = (id: string, pubkey: string) =>
      ({ id, pubkey, createdAt: 1, topicId: 'x', content: '', event: {} }) as unknown as ParsedReply;

    const counts = buildPostCountByAuthor(
      [topic('1', alice), topic('2', alice), topic('3', bob)],
      [reply('4', alice), reply('5', bob), reply('6', bob)],
    );

    expect(counts.get(alice)).toBe(3); // 2 topics + 1 reply
    expect(counts.get(bob)).toBe(3); // 1 topic + 2 replies
    expect(counts.size).toBe(2);
  });
});
