import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildPublicNip10ReplyTemplate,
  buildPublicNip22CommentTemplate,
  buildPublicNoteTemplate,
  buildPublicReactionTemplate,
  computeScrupleTipContextHash,
  deriveContextNoteSecret,
  encodeP2pkLockDescriptor,
  encodeScashToken,
  NIP65_RELAY_LIST_KIND,
  SCRUPLE_TIP_CONFIG_KIND,
  SCRUPLE_TIP_KIND,
  type NostrDirectoryResponseDTO,
  type NostrEvent,
  type NostrFeedResponseDTO,
  type NostrFilter,
  type NostrOverviewDTO,
  type NostrRelaysResponseDTO,
  type NostrThreadResponseDTO,
  type NostrTipLedgerResponseDTO,
  type NostrTipStatsDTO,
} from '@scruple-talk/shared';
import {
  createScrupleTalkServer,
  NostrIndexer,
  NostrStore,
  openNostrDatabase,
  type ScrupleTalkServerInstance,
} from '../src/index.js';

const FED_ID = '927995125a1100a2e1ee6d56927995125a1100a2e1ee6d56927995125a1100a2';
const MINT_URL = 'https://scruple.satoshirouter.com';
const ALICE_SQISIGN_PK = 'a'.repeat(166);
const BOB_SQISIGN_PK = 'b'.repeat(166);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function makeVerifiedTipEvent(params: {
  senderSk: Uint8Array;
  recipientPubkey: string;
  recipientSqisignPk: string;
  amountGrains: bigint;
  createdAt: number;
  leafIndex: number;
  saltHex?: string;
  targetEventId?: string;
  message?: string;
}): NostrEvent {
  const senderPk = getPublicKey(params.senderSk);
  const lockDesc = encodeP2pkLockDescriptor({
    receiverPkHex: params.recipientSqisignPk,
    locktime: 0n,
  });

  let secret: Uint8Array;
  if (params.saltHex) {
    const ctxHash = computeScrupleTipContextHash({
      senderPubkey: senderPk,
      recipientPubkey: params.recipientPubkey,
      targetEventId: params.targetEventId,
    });
    secret = deriveContextNoteSecret(ctxHash, 0, hexToBytes(params.saltHex));
  } else {
    secret = new Uint8Array(32).fill((params.leafIndex % 250) + 1);
  }

  const token = encodeScashToken({
    fedId: FED_ID,
    gatewayUrl: MINT_URL,
    notes: [
      {
        treeId: 0,
        leafIndex: params.leafIndex,
        amount: params.amountGrains,
        secret,
        lockDesc,
      },
    ],
  });

  const tags: string[][] = [
    ['scash', token],
    ['p', params.recipientPubkey],
    ['u', FED_ID, MINT_URL],
    ['amount', String(params.amountGrains)],
  ];
  if (params.saltHex) tags.push(['salt', params.saltHex]);
  if (params.targetEventId) tags.push(['e', params.targetEventId, 'wss://relay.primal.net']);

  return finalizeEvent(
    {
      kind: SCRUPLE_TIP_KIND,
      created_at: params.createdAt,
      tags,
      content: params.message ?? '',
    },
    params.senderSk,
  );
}

describe('Scruple Nostr Dashboard Store, Inbox-Aware Indexer & HTTP API', () => {
  let server: ScrupleTalkServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('deduplicates tip commitments, upgrades salt attribution without double counting, and revalidates pending tips when kind:10022 arrives', () => {
    const db = openNostrDatabase(':memory:');
    const store = new NostrStore(db);

    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const now = Math.floor(Date.now() / 1000);
    const salt = '42'.repeat(32);

    // 1. Tip arrives BEFORE recipient's kind:10022 config is discovered
    const tipEvent = makeVerifiedTipEvent({
      senderSk: bobSk,
      recipientPubkey: alicePk,
      recipientSqisignPk: ALICE_SQISIGN_PK,
      amountGrains: 25_000n,
      createdAt: now - 300,
      leafIndex: 5,
      saltHex: salt,
      message: 'First tip!',
    });

    const r1 = store.ingestEvent(tipEvent, 'wss://relay.primal.net');
    expect(r1.accepted).toBe(true);
    expect(r1.tipVerifiedGrainsAdded).toBe(0); // pending_config!

    let stats = store.getTipStats('24h', now);
    expect(stats.totals.verifiedGrains).toBe(0);
    expect(stats.totals.pendingConfigCount).toBe(1);

    // 2. Alice's kind:10022 arrives -> pending tip automatically promotes to verified & updates rollups!
    const aliceCfg = finalizeEvent(
      {
        kind: SCRUPLE_TIP_CONFIG_KIND,
        created_at: now - 1000,
        tags: [
          ['pubkey', ALICE_SQISIGN_PK],
          ['mint', FED_ID, MINT_URL],
          ['relay', 'wss://alice-personal.example.com'],
        ],
        content: '',
      },
      aliceSk,
    );
    store.ingestEvent(aliceCfg, 'wss://relay.primal.net');

    stats = store.getTipStats('24h', now);
    expect(stats.totals.verifiedGrains).toBe(25_000);
    expect(stats.totals.verifiedTipCount).toBe(1);
    expect(stats.totals.saltAttributedGrains).toBe(25_000);
    expect(stats.totals.pendingConfigCount).toBe(0);
    expect(stats.buckets.reduce((s, b) => s + b.verifiedGrains, 0)).toBe(25_000);

    // 3. Re-ingesting same scash token in a SECOND different event MUST NOT double-count grains!
    const duplicateTokenEvent = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: now - 200,
        tags: tipEvent.tags.filter((t) => t[0] !== 'salt'), // replay without salt
        content: 'Replayed token',
      },
      bobSk,
    );
    const rDup = store.ingestEvent(duplicateTokenEvent, 'wss://nos.lol');
    expect(rDup.accepted).toBe(true);
    expect(rDup.tipVerifiedGrainsAdded).toBe(0);

    stats = store.getTipStats('24h', now);
    expect(stats.totals.verifiedGrains).toBe(25_000);
    expect(stats.totals.verifiedNoteCount).toBe(1);
    expect(stats.buckets.reduce((s, b) => s + b.verifiedGrains, 0)).toBe(25_000);

    db.close();
  });

  it('discovers personal inbox relays from kind:10022 + NIP-65 and sweeps tips that never hit mega seed relays', async () => {
    const db = openNostrDatabase(':memory:');
    const store = new NostrStore(db);

    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);

    const SEED_RELAY = 'wss://seed.example.org';
    const PERSONAL_INBOX = 'wss://inbox.alice-node.example.org';

    // Alice publishes her kind:10022 + NIP-65 on the seed relay pointing to her personal inbox
    const aliceCfg = finalizeEvent(
      {
        kind: SCRUPLE_TIP_CONFIG_KIND,
        created_at: now - 3600,
        tags: [
          ['pubkey', ALICE_SQISIGN_PK],
          ['mint', FED_ID, MINT_URL],
          ['relay', PERSONAL_INBOX],
        ],
        content: '',
      },
      aliceSk,
    );
    const aliceNip65 = finalizeEvent(
      {
        kind: NIP65_RELAY_LIST_KIND,
        created_at: now - 3500,
        tags: [['r', PERSONAL_INBOX, 'read']],
        content: '',
      },
      aliceSk,
    );

    // Bob's tip ONLY exists on Alice's personal inbox relay, NOT on the seed relay!
    const personalTip = makeVerifiedTipEvent({
      senderSk: bobSk,
      recipientPubkey: alicePk,
      recipientSqisignPk: ALICE_SQISIGN_PK,
      amountGrains: 77_777n,
      createdAt: now - 120,
      leafIndex: 99,
      saltHex: '99'.repeat(32),
      message: 'Delivered directly to your personal inbox!',
    });

    const queriesLog: Array<{ url: string; filters: readonly NostrFilter[] }> = [];

    const indexer = new NostrIndexer(store, {
      seedRelays: [SEED_RELAY],
      indexerRelays: [SEED_RELAY],
      searchRelays: [],
      enableLiveSockets: false,
      customFetchRelay: async (url, filters) => {
        queriesLog.push({ url, filters });
        if (url === SEED_RELAY) {
          return [aliceCfg, aliceNip65];
        }
        if (url === PERSONAL_INBOX) {
          const asksForAliceTips = filters.some(
            (f) => f.kinds?.includes(SCRUPLE_TIP_KIND) && f['#p']?.includes(alicePk),
          );
          return asksForAliceTips ? [personalTip] : [];
        }
        return [];
      },
    });

    await indexer.runSweep({ includeSearch: false });

    // Confirm personal inbox was dynamically queried with #p: [alicePk] and the 77,777-grain tip was verified!
    expect(queriesLog.some((q) => q.url === PERSONAL_INBOX)).toBe(true);
    const stats = store.getTipStats('24h', now);
    expect(stats.totals.verifiedGrains).toBe(77_777);
    expect(stats.totals.verifiedTipCount).toBe(1);

    // Second sweep uses persisted `since` cursor (does not re-crawl from epoch 0)
    const beforeCount = queriesLog.length;
    await indexer.runSweep({ includeSearch: false });
    const secondSweepInboxQueries = queriesLog
      .slice(beforeCount)
      .filter((q) => q.url === PERSONAL_INBOX);
    expect(secondSweepInboxQueries.length).toBeGreaterThan(0);
    expect(secondSweepInboxQueries[0].filters[0].since).toBeGreaterThan(0);

    db.close();
  });

  it('serves overview, stats, feed, mixed kind:1 + kind:1111 threads, directory, tips, relays, and verified client ingest over HTTP', async () => {
    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      startNostrIndexer: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        SCRUPLE_NETWORK: 'devnet',
      },
    });

    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const now = Math.floor(Date.now() / 1000);

    // Seed profiles & kind:10022 configs
    server.nostrStore.ingestEvent(
      finalizeEvent(
        {
          kind: 0,
          created_at: now - 500,
          tags: [],
          content: JSON.stringify({
            name: 'alice',
            display_name: 'Alice Scruple',
            nip05: 'alice@scruple.money',
          }),
        },
        aliceSk,
      ),
      'wss://relay.primal.net',
    );
    server.nostrStore.ingestEvent(
      finalizeEvent(
        {
          kind: SCRUPLE_TIP_CONFIG_KIND,
          created_at: now - 490,
          tags: [
            ['pubkey', ALICE_SQISIGN_PK],
            ['mint', FED_ID, MINT_URL],
            ['relay', 'wss://relay.alice-box.example.org'],
          ],
          content: '',
        },
        aliceSk,
      ),
      'wss://relay.primal.net',
    );
    // Legacy kind:0 tip-enabled user (Bob)
    server.nostrStore.ingestEvent(
      finalizeEvent(
        {
          kind: 0,
          created_at: now - 480,
          tags: [],
          content: JSON.stringify({
            name: 'bob',
            display_name: 'Bob Miner',
            scruple_pk: BOB_SQISIGN_PK,
            scruple_mints: [{ fed_id: FED_ID, url: MINT_URL }],
          }),
        },
        bobSk,
      ),
      'wss://nostr.wine',
    );

    // 1. Client posts a public kind:1 Scruple note via POST /api/nostr/events/ingest
    const rootNote = finalizeEvent(
      buildPublicNoteTemplate({
        content: 'Mining #scruple on my ThinkPad and sending post-quantum tips!',
        createdAt: now - 300,
      }),
      aliceSk,
    );
    const ingestRootRes = await fetch(`${server.httpUrl}/api/nostr/events/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: rootNote }),
    });
    expect(ingestRootRes.status).toBe(200);

    // Reject NIP-70 protected events on public ingest!
    const protectedEv = finalizeEvent(
      { kind: 1, created_at: now - 250, tags: [['-'], ['t', 'scruple']], content: 'Private!' },
      aliceSk,
    );
    const rejectProtected = await fetch(`${server.httpUrl}/api/nostr/events/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: protectedEv }),
    });
    expect(rejectProtected.status).toBe(400);

    // 2. Bob posts BOTH a kind:1 (NIP-10) reply AND a kind:1111 (NIP-22) comment + a reaction + a tip!
    const kind1Reply = finalizeEvent(
      buildPublicNip10ReplyTemplate({
        rootId: rootNote.id,
        rootPubkey: alicePk,
        parentId: rootNote.id,
        parentPubkey: alicePk,
        relayHint: 'wss://relay.primal.net',
        content: 'Awesome kind:1 reply!',
        createdAt: now - 200,
      }),
      bobSk,
    );
    const kind1111Comment = finalizeEvent(
      buildPublicNip22CommentTemplate({
        rootId: rootNote.id,
        rootKind: 1,
        rootPubkey: alicePk,
        parentId: rootNote.id,
        parentKind: 1,
        parentPubkey: alicePk,
        relayHint: 'wss://relay.ditto.pub',
        content: 'Awesome NIP-22 kind:1111 comment!',
        createdAt: now - 150,
      }),
      bobSk,
    );
    const reaction = finalizeEvent(
      buildPublicReactionTemplate({
        targetId: rootNote.id,
        targetPubkey: alicePk,
        targetKind: 1,
        emoji: '🔥',
        createdAt: now - 140,
      }),
      bobSk,
    );
    const tipOnNote = makeVerifiedTipEvent({
      senderSk: bobSk,
      recipientPubkey: alicePk,
      recipientSqisignPk: ALICE_SQISIGN_PK,
      amountGrains: 50_000n,
      createdAt: now - 100,
      leafIndex: 12,
      saltHex: 'ab'.repeat(32),
      targetEventId: rootNote.id,
      message: 'Tipped via Scruple!',
    });

    for (const ev of [kind1Reply, kind1111Comment, reaction, tipOnNote]) {
      const r = await fetch(`${server.httpUrl}/api/nostr/events/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev }),
      });
      expect(r.status).toBe(200);
    }

    // 3. Query all HTTP dashboard endpoints and assert accuracy
    const overviewRes = await fetch(`${server.httpUrl}/api/nostr/overview?period=7d`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as NostrOverviewDTO;
    expect(overview.stats.totals.verifiedGrains).toBe(50_000);
    expect(overview.indexer.tipEnabledCount).toBe(2);
    expect(overview.recentFeed.length).toBeGreaterThanOrEqual(1);

    const statsRes = await fetch(`${server.httpUrl}/api/nostr/stats?period=24h`);
    const stats = (await statsRes.json()) as NostrTipStatsDTO;
    expect(stats.totals.verifiedGrains).toBe(50_000);
    expect(stats.topRecipients[0].pubkey).toBe(alicePk);
    expect(stats.topTippers[0].pubkey).toBe(bobPk);

    const feedRes = await fetch(`${server.httpUrl}/api/nostr/feed?filter=all`);
    const feed = (await feedRes.json()) as NostrFeedResponseDTO;
    const item = feed.items.find((i) => i.eventId === rootNote.id);
    expect(item).toBeDefined();
    expect(item?.kind1ReplyCount).toBe(1);
    expect(item?.kind1111ReplyCount).toBe(1);
    expect(item?.replyCount).toBe(2);
    expect(item?.tipGrainsTotal).toBe(50_000);
    expect(item?.reactions[0]?.emoji).toBe('🔥');

    const threadRes = await fetch(`${server.httpUrl}/api/nostr/thread/${rootNote.id}`);
    const thread = (await threadRes.json()) as NostrThreadResponseDTO;
    expect(thread.root?.eventId).toBe(rootNote.id);
    expect(thread.replies).toHaveLength(2);
    expect(thread.replies.map((r) => r.kind).sort()).toEqual([1, 1111]);

    const dirRes = await fetch(`${server.httpUrl}/api/nostr/directory`);
    const dir = (await dirRes.json()) as NostrDirectoryResponseDTO;
    expect(dir.total).toBe(2);
    expect(dir.kind10022Count).toBe(1);
    expect(dir.legacyKind0Count).toBe(1);
    expect(dir.entries[0].pubkey).toBe(alicePk);
    expect(dir.entries[0].receivedGrains).toBe(50_000);

    const tipsRes = await fetch(`${server.httpUrl}/api/nostr/tips`);
    const tips = (await tipsRes.json()) as NostrTipLedgerResponseDTO;
    expect(tips.total).toBe(1);
    expect(tips.items[0].verifiedGrains).toBe(50_000);
    expect(tips.items[0].notes).toHaveLength(1);
    expect(tips.items[0].notes[0].countedInStats).toBe(true);

    const relaysRes = await fetch(`${server.httpUrl}/api/nostr/relays`);
    const relays = (await relaysRes.json()) as NostrRelaysResponseDTO;
    expect(relays.relays.some((r) => r.url === 'wss://relay.alice-box.example.org')).toBe(true);

    // Off-topic note that only received a tip must NOT pollute filter=all, but MUST show in filter=tipped
    const offTopicNote = finalizeEvent(
      { kind: 1, created_at: now - 90, tags: [], content: 'Just ate some great tacos for lunch!' },
      aliceSk,
    );
    const tipOnOffTopic = makeVerifiedTipEvent({
      senderSk: bobSk,
      recipientPubkey: alicePk,
      recipientSqisignPk: ALICE_SQISIGN_PK,
      amountGrains: 1_000n,
      createdAt: now - 85,
      leafIndex: 13,
      saltHex: 'cd'.repeat(32),
      targetEventId: offTopicNote.id,
    });
    server.nostrStore.ingestEvent(tipOnOffTopic, 'wss://relay.primal.net');
    server.nostrStore.ingestEvent(offTopicNote, 'wss://relay.primal.net', {
      forceFeedMatchReason: 'tipped',
    });

    const allTalkAfter = (await (
      await fetch(`${server.httpUrl}/api/nostr/feed?filter=all`)
    ).json()) as NostrFeedResponseDTO;
    expect(allTalkAfter.items.some((i) => i.eventId === offTopicNote.id)).toBe(false);
    const tippedTabAfter = (await (
      await fetch(`${server.httpUrl}/api/nostr/feed?filter=tipped`)
    ).json()) as NostrFeedResponseDTO;
    expect(tippedTabAfter.items.some((i) => i.eventId === offTopicNote.id)).toBe(true);

    // Batch profile cache lookup returns populated profiles and omits unknown/empty pubkeys
    const unknownPk = '9'.repeat(64);
    const batchProfilesRes = await fetch(
      `${server.httpUrl}/api/nostr/profiles?pubkeys=${alicePk},${unknownPk},not-a-pubkey`,
    );
    expect(batchProfilesRes.status).toBe(200);
    const batchProfilesJson = (await batchProfilesRes.json()) as {
      profiles: Record<string, { pubkey: string; displayName?: string | null; name?: string | null }>;
    };
    expect(batchProfilesJson.profiles[alicePk]).toBeDefined();
    expect(batchProfilesJson.profiles[alicePk].name || batchProfilesJson.profiles[alicePk].displayName).toBeTruthy();
    expect(batchProfilesJson.profiles[unknownPk]).toBeUndefined();

    // HEAD requests on read routes return 200 cleanly
    const headOverview = await fetch(`${server.httpUrl}/api/nostr/overview?period=24h`, {
      method: 'HEAD',
    });
    expect(headOverview.status).toBe(200);
  });

  it('verifies historical tips across legacy kind:0 -> kind:10022 key rotation, keeps live relay status intact, and indexes grains discourse', () => {
    const db = openNostrDatabase(':memory:');
    const store = new NostrStore(db);

    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const LEGACY_SQISIGN_PK = 'f'.repeat(166);

    // 1. Alice initially advertised LEGACY_SQISIGN_PK in kind:0
    store.ingestEvent(
      finalizeEvent(
        {
          kind: 0,
          created_at: now - 5000,
          tags: [],
          content: JSON.stringify({
            name: 'alice',
            scruple_pk: LEGACY_SQISIGN_PK,
            scruple_mints: [{ fed_id: FED_ID, url: MINT_URL }],
          }),
        },
        aliceSk,
      ),
      'wss://relay.primal.net',
    );

    // 2. Alice later migrated to kind:10022 with a brand-new key (ALICE_SQISIGN_PK) WITHOUT pubkey_prev
    store.ingestEvent(
      finalizeEvent(
        {
          kind: SCRUPLE_TIP_CONFIG_KIND,
          created_at: now - 1000,
          tags: [
            ['pubkey', ALICE_SQISIGN_PK],
            ['mint', FED_ID, MINT_URL],
          ],
          content: '',
        },
        aliceSk,
      ),
      'wss://relay.primal.net',
    );

    // 3. An older tip locked to Alice's LEGACY_SQISIGN_PK still verifies cleanly!
    const historicalTip = makeVerifiedTipEvent({
      senderSk: bobSk,
      recipientPubkey: alicePk,
      recipientSqisignPk: LEGACY_SQISIGN_PK,
      amountGrains: 10_000_000n,
      createdAt: now - 4000,
      leafIndex: 77,
      saltHex: '77'.repeat(32),
      message: 'Early tip before 10022 migration!',
    });
    const res = store.ingestEvent(historicalTip, 'wss://relay.primal.net');
    expect(res.accepted).toBe(true);
    expect(res.tipVerifiedGrainsAdded).toBe(10_000_000);

    // 4. Tip-enabled author posting untagged "grains" note appears in feed, while diet noise does not
    const grainsNote = finalizeEvent(
      { kind: 1, created_at: now - 50, tags: [], content: 'the grains must flow' },
      aliceSk,
    );
    const dietNote = finalizeEvent(
      { kind: 1, created_at: now - 40, tags: [], content: 'Avoid seed oils and whole grains on carnivore!' },
      aliceSk,
    );
    expect(store.ingestEvent(grainsNote, 'wss://relay.ditto.pub').feedItemAdded).toBe(true);
    expect(store.ingestEvent(dietNote, 'wss://relay.ditto.pub').feedItemAdded).toBe(false);

    // 5. recordRelaySuccess does not clobber 'connected' live socket status
    store.setRelayLiveStatus('wss://relay.primal.net', true);
    store.recordRelaySuccess('wss://relay.primal.net', 5, 42);
    const relayRow = db
      .prepare('SELECT status FROM nostr_relays WHERE url = ?')
      .get('wss://relay.primal.net') as { status: string };
    expect(relayRow.status).toBe('connected');

    // 6. Testnet and local devnet tips & mints are strictly rejected on ingest
    const TESTNET_FED = 'b5786e95336b32259468f7fd2ccf0dfed3619d51896bffcddd17a5f4f0028d5f';
    const lockDesc = encodeP2pkLockDescriptor({ receiverPkHex: ALICE_SQISIGN_PK, locktime: 0n });
    const testnetToken = encodeScashToken({
      fedId: TESTNET_FED,
      gatewayUrl: 'https://testmint.scruple.money',
      notes: [{ treeId: 0, leafIndex: 1, amount: 50_000_000n, secret: new Uint8Array(32).fill(8), lockDesc }],
    });
    const testnetTip = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: now - 30,
        tags: [
          ['scash', testnetToken],
          ['p', alicePk],
          ['u', TESTNET_FED, 'https://testmint.scruple.money'],
        ],
        content: 'Testnet tip should be dropped',
      },
      bobSk,
    );
    const testnetRes = store.ingestEvent(testnetTip, 'wss://relay.primal.net');
    expect(testnetRes.accepted).toBe(false);

    const localToken = encodeScashToken({
      fedId: '11'.repeat(32),
      gatewayUrl: 'http://127.0.0.1:39149',
      notes: [{ treeId: 0, leafIndex: 2, amount: 99_000n, secret: new Uint8Array(32).fill(9), lockDesc }],
    });
    const localTip = finalizeEvent(
      {
        kind: SCRUPLE_TIP_KIND,
        created_at: now - 25,
        tags: [
          ['scash', localToken],
          ['p', alicePk],
          ['u', '11'.repeat(32)], // no URL in tag — caught via decoded token gatewayUrl!
        ],
        content: '',
      },
      bobSk,
    );
    const localRes = store.ingestEvent(localTip, 'wss://relay.primal.net');
    expect(localRes.accepted).toBe(false);

    db.close();
  });
});
