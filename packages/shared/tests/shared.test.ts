import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  DEFAULT_FORUM_CATEGORIES,
  DEFAULT_MIN_PAYMENT_GRAINS,
  DEFAULT_PROFILE_RELAYS,
  GRAINS_PER_XSL,
  NOSTR_KINDS,
  buildAuthTemplate,
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  ensureProtectedTag,
  formatAddressBech32m,
  formatAddressLegacy,
  formatGrains,
  formatGrainsWithXsl,
  formatXslFromGrains,
  hasProtectedTag,
  isValidScrupleAddress,
  normalizePubkey,
  normalizeRelayUrl,
  normalizeScrupleAddress,
  parseReactionEvent,
  parseReplyEvent,
  parseScrupleAddress,
  parseTopicEvent,
  pubkeyToNpub,
  truncateNpub,
} from '../src/index.js';
import { openDatabase, runMigrations } from '../src/db.js';

describe('Scruple BIP-350 Bech32m & Legacy Address Codec', () => {
  const sampleHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const liveMainnetAddr = 'xsl1pyx7mql8nw5ahq597v8qd2mglpuej6flkh36arulcfdtpa7ras9qqtyw5hs';

  it('round-trips mainnet, testnet, and devnet v1 and v2 addresses', () => {
    for (const [network, prefix1, prefix2] of [
      ['mainnet', 'xsl1p', 'xsl1z'],
      ['testnet', 'txsl1p', 'txsl1z'],
      ['devnet', 'dxsl1p', 'dxsl1z'],
    ] as const) {
      const v1 = formatAddressBech32m(network, 1, sampleHash);
      expect(v1).not.toBeNull();
      expect(v1!.startsWith(prefix1)).toBe(true);

      const parsed1 = parseScrupleAddress(v1!);
      expect(parsed1.ok).toBe(true);
      if (parsed1.ok) {
        expect(parsed1.format).toBe('bech32m');
        expect(parsed1.network).toBe(network);
        expect(parsed1.version).toBe(1);
        expect(parsed1.addrHash).toBe(sampleHash);
        expect(parsed1.legacy).toBe(`xsl1:${sampleHash}`);
      }

      const v2 = formatAddressBech32m(network, 2, sampleHash);
      expect(v2).not.toBeNull();
      expect(v2!.startsWith(prefix2)).toBe(true);

      const parsed2 = parseScrupleAddress(v2!);
      expect(parsed2.ok).toBe(true);
      if (parsed2.ok) {
        expect(parsed2.version).toBe(2);
        expect(parsed2.addrHash).toBe(sampleHash);
        expect(parsed2.legacy).toBe(`xsl2:${sampleHash}`);
      }
    }
  });

  it('validates a real Scruple mainnet Bech32m address and rejects typos / mixed case', () => {
    const parsed = parseScrupleAddress(liveMainnetAddr);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.network).toBe('mainnet');
      expect(parsed.version).toBe(1);
      expect(parsed.addrHash).toHaveLength(64);
      // Re-encoding yields the exact same address
      expect(formatAddressBech32m('mainnet', parsed.version, parsed.addrHash)).toBe(
        liveMainnetAddr,
      );
    }

    // All-uppercase Bech32m is valid per BIP-350 and normalizes to lowercase
    const upper = parseScrupleAddress(liveMainnetAddr.toUpperCase());
    expect(upper.ok).toBe(true);

    // Mixed case must be rejected
    const mixed = liveMainnetAddr.slice(0, 10).toUpperCase() + liveMainnetAddr.slice(10);
    expect(parseScrupleAddress(mixed).ok).toBe(false);

    // Corrupted checksum character must be rejected
    const tampered = liveMainnetAddr.slice(0, -1) + (liveMainnetAddr.endsWith('s') ? 'q' : 's');
    const tamperedParsed = parseScrupleAddress(tampered);
    expect(tamperedParsed.ok).toBe(false);
    expect(isValidScrupleAddress(tampered)).toBe(false);
  });

  it('parses legacy xsl1: / xsl2: and normalizes to canonical Bech32m', () => {
    const legacy = formatAddressLegacy(1, sampleHash.toUpperCase());
    expect(legacy).toBe(`xsl1:${sampleHash}`);

    const parsed = parseScrupleAddress(legacy!);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.format).toBe('legacy');
      expect(parsed.network).toBeNull();
      expect(parsed.addrHash).toBe(sampleHash);
    }

    const normalized = normalizeScrupleAddress(legacy!, 'testnet');
    expect(normalized).not.toBeNull();
    expect(normalized!.address.startsWith('txsl1p')).toBe(true);
    expect(normalized!.addrHash).toBe(sampleHash);

    // Network mismatch rejected
    expect(normalizeScrupleAddress(liveMainnetAddr, 'devnet')).toBeNull();
    expect(isValidScrupleAddress(liveMainnetAddr, 'mainnet')).toBe(true);
    expect(isValidScrupleAddress(liveMainnetAddr, 'testnet')).toBe(false);
  });
});

describe('Grain & XSL Formatting', () => {
  it('formats grains and exact XSL decimals without floating-point drift', () => {
    expect(GRAINS_PER_XSL).toBe(100_000_000n);
    expect(DEFAULT_MIN_PAYMENT_GRAINS).toBe(5_000n);
    expect(formatGrains(1)).toBe('1 grain');
    expect(formatGrains(5_000)).toBe('5,000 grains');
    expect(formatXslFromGrains(5_000n)).toBe('0.00005');
    expect(formatXslFromGrains(1n)).toBe('0.00000001');
    expect(formatXslFromGrains(100_000_000n)).toBe('1');
    expect(formatXslFromGrains(150_250_000n)).toBe('1.5025');
    expect(formatXslFromGrains(123_456_789_012_345_678n)).toBe('1234567890.12345678');
    expect(formatGrainsWithXsl(5_000)).toBe('5,000 grains (0.00005 ℈)');
    expect(formatGrainsWithXsl(5_000, true)).toBe('5,000 grains (0.00005 XSL)');
  });
});

describe('Nostr Helpers & Forum Event Builders', () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const npub = nip19.npubEncode(pk);
  const nprofile = nip19.nprofileEncode({ pubkey: pk, relays: ['wss://relay.damus.io'] });

  it('normalizes hex, npub, nostr:npub, and nprofile pubkeys', () => {
    expect(normalizePubkey(pk)).toBe(pk);
    expect(normalizePubkey(pk.toUpperCase())).toBe(pk);
    expect(normalizePubkey(npub)).toBe(pk);
    expect(normalizePubkey(`nostr:${npub}`)).toBe(pk);
    expect(normalizePubkey(nprofile)).toBe(pk);
    expect(normalizePubkey('not-a-pubkey')).toBeNull();
    expect(normalizePubkey('')).toBeNull();
    expect(pubkeyToNpub(pk)).toBe(npub);
    expect(truncateNpub(pk)).toContain('npub1');
    expect(truncateNpub(pk)).toContain('…');
  });

  it('normalizes NIP-42 relay URLs strictly', () => {
    expect(normalizeRelayUrl('ws://localhost:3001/')).toBe('ws://localhost:3001');
    expect(normalizeRelayUrl('WSS://Talk.Scruple.Money:443/')).toBe('wss://talk.scruple.money');
    expect(normalizeRelayUrl('ws://Example.COM:80/relay///')).toBe('ws://example.com/relay');
    expect(normalizeRelayUrl('https://talk.scruple.money')).toBeNull();
    expect(normalizeRelayUrl('not-a-url')).toBeNull();
  });

  it('enforces NIP-70 protected tags and builds NIP-42/7D/22/25/09 templates', () => {
    expect(DEFAULT_FORUM_CATEGORIES).toHaveLength(7);
    expect(DEFAULT_FORUM_CATEGORIES.map((c) => c.slug)).toEqual([
      'general-discussion',
      'technical-talk',
      'mining',
      'mining-pools',
      'p2p-trading',
      'project-showcase',
      'off-topic',
    ]);
    expect(DEFAULT_FORUM_CATEGORIES.map((c) => c.name)).toEqual([
      'General Discussion',
      'Technical Talk',
      'Mining',
      'Mining Pools',
      'P2P Trading',
      'Project Showcase',
      'Off Topic',
    ]);
    expect(DEFAULT_PROFILE_RELAYS).toContain('wss://purplepag.es');

    expect(hasProtectedTag({ tags: [['t', 'general-discussion']] })).toBe(false);
    expect(hasProtectedTag({ tags: [['-'], ['t', 'general-discussion']] })).toBe(true);
    expect(hasProtectedTag({ tags: [['-', 'extra']] })).toBe(false);

    const ensured = ensureProtectedTag([['t', 'general-discussion']]);
    expect(ensured[0]).toEqual(['-']);
    expect(ensureProtectedTag(ensured)).toHaveLength(2);

    const auth = buildAuthTemplate('wss://talk.scruple.money:443/', 'abc123', 1700000000);
    expect(auth.kind).toBe(NOSTR_KINDS.AUTH);
    expect(auth.tags).toEqual([
      ['relay', 'wss://talk.scruple.money'],
      ['challenge', 'abc123'],
    ]);

    const topic = buildTopicTemplate({
      title: '  RandomX epoch notes  ',
      categorySlug: 'Mining',
      content: 'Details here',
      createdAt: 1700000100,
    });
    expect(topic.kind).toBe(NOSTR_KINDS.FORUM_TOPIC);
    expect(hasProtectedTag(topic)).toBe(true);
    const parsedTopic = parseTopicEvent({ ...topic, id: 'a'.repeat(64), pubkey: pk, sig: 'b'.repeat(128) });
    expect(parsedTopic?.title).toBe('RandomX epoch notes');
    expect(parsedTopic?.categorySlug).toBe('mining');

    const reply = buildReplyTemplate({
      topicId: 'a'.repeat(64),
      topicAuthorPubkey: pk,
      parentId: 'c'.repeat(64),
      parentAuthorPubkey: 'd'.repeat(64),
      parentKind: 1111,
      categorySlug: 'mining',
      relayUrl: 'ws://localhost:3001/',
      content: 'Nested reply',
      createdAt: 1700000200,
    });
    expect(reply.kind).toBe(NOSTR_KINDS.FORUM_REPLY);
    expect(hasProtectedTag(reply)).toBe(true);
    expect(reply.tags).toContainEqual(['E', 'a'.repeat(64), 'ws://localhost:3001', pk]);
    expect(reply.tags).toContainEqual(['e', 'c'.repeat(64), 'ws://localhost:3001', 'd'.repeat(64)]);
    const parsedReply = parseReplyEvent({ ...reply, id: 'e'.repeat(64), pubkey: pk, sig: 'f'.repeat(128) });
    expect(parsedReply?.topicId).toBe('a'.repeat(64));
    expect(parsedReply?.parentId).toBe('c'.repeat(64));
    expect(parsedReply?.parentKind).toBe(1111);

    const reaction = buildReactionTemplate({
      targetId: 'c'.repeat(64),
      targetAuthorPubkey: 'd'.repeat(64),
      targetKind: 1111,
      topicId: 'a'.repeat(64),
      relayUrl: 'ws://localhost:3001/',
      emoji: '🔥',
    });
    expect(reaction.kind).toBe(NOSTR_KINDS.REACTION);
    expect(hasProtectedTag(reaction)).toBe(true);
    const parsedReaction = parseReactionEvent({
      ...reaction,
      id: '1'.repeat(64),
      pubkey: pk,
      sig: '2'.repeat(128),
    });
    expect(parsedReaction?.emoji).toBe('🔥');
    expect(parsedReaction?.topicId).toBe('a'.repeat(64));

    const del = buildDeletionTemplate({ targetIds: ['c'.repeat(64)], targetKind: 1111 });
    expect(del.kind).toBe(NOSTR_KINDS.DELETION);
    expect(hasProtectedTag(del)).toBe(true);
    expect(del.tags).toContainEqual(['e', 'c'.repeat(64)]);
    expect(del.tags).toContainEqual(['k', '1111']);
  });
});

describe('SQLite Schema Migrations (node:sqlite)', () => {
  it('initializes all tables idempotently, preserves case-sensitive tags, and cascades deletes', () => {
    const db = openDatabase(':memory:');
    // Re-running migrations must be idempotent
    runMigrations(db);
    runMigrations(db);

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(tables).toEqual(
      expect.arrayContaining([
        'deleted_events',
        'deposit_address_pool',
        'event_tags',
        'events',
        'invoices',
        'whitelist',
      ]),
    );

    // Insert an event with both uppercase E and lowercase e tags and verify strict BINARY distinction
    db.prepare(
      `INSERT INTO events (id, pubkey, created_at, kind, d_tag, tags_json, content, sig, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('evt1', 'pk1', 1700000000, 1111, null, '[]', 'hello', 'sig1', '{}');

    db.prepare('INSERT INTO event_tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)').run(
      'evt1',
      'E',
      'root-topic',
    );
    db.prepare('INSERT INTO event_tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)').run(
      'evt1',
      'e',
      'parent-reply',
    );

    const upperRows = db
      .prepare("SELECT tag_value FROM event_tags WHERE tag_name = 'E'")
      .all() as Array<{ tag_value: string }>;
    const lowerRows = db
      .prepare("SELECT tag_value FROM event_tags WHERE tag_name = 'e'")
      .all() as Array<{ tag_value: string }>;
    expect(upperRows.map((r) => r.tag_value)).toEqual(['root-topic']);
    expect(lowerRows.map((r) => r.tag_value)).toEqual(['parent-reply']);

    // Foreign key ON DELETE CASCADE cleans up event_tags when event is deleted
    db.prepare('DELETE FROM events WHERE id = ?').run('evt1');
    const remainingTags = db.prepare('SELECT COUNT(*) as c FROM event_tags').get() as { c: number };
    expect(remainingTags.c).toBe(0);

    db.close();
  });
});
