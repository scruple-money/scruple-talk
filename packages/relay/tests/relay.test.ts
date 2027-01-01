import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildAuthTemplate,
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  encodeScashToken,
  NOSTR_KINDS,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  compileFilterToSql,
  PROTECTED_AUTHOR_MISMATCH_MESSAGE,
  PROTECTED_TAG_REQUIRED_MESSAGE,
  SQLiteEventStore,
  SQLiteWhitelistStore,
  startStandaloneRelay,
  type StandaloneRelayInstance,
} from '../src/index.js';

interface TestUser {
  sk: Uint8Array;
  pk: string;
  sign(template: UnsignedEventTemplate): NostrEvent;
}

function createTestUser(): TestUser {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return {
    sk,
    pk,
    sign(template: UnsignedEventTemplate): NostrEvent {
      return finalizeEvent(template, sk) as unknown as NostrEvent;
    },
  };
}

class WsTestClient {
  readonly ws: WebSocket;
  private readonly queue: unknown[][] = [];
  private readonly waiters: Array<{
    predicate: (msg: unknown[]) => boolean;
    resolve: (msg: unknown[]) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as unknown[];
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i];
        if (waiter.predicate(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
  }

  static async connect(url: string): Promise<{ client: WsTestClient; challenge: string }> {
    const ws = new WebSocket(url);
    const client = new WsTestClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const authFrame = await client.nextMessage((m) => m[0] === 'AUTH');
    const challenge = authFrame[1] as string;
    return { client, challenge };
  }

  send(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  sendRaw(raw: string): void {
    this.ws.send(raw);
  }

  nextMessage(
    predicate: (msg: unknown[]) => boolean = () => true,
    timeoutMs = 2500,
  ): Promise<unknown[]> {
    for (let i = 0; i < this.queue.length; i += 1) {
      if (predicate(this.queue[i])) {
        return Promise.resolve(this.queue.splice(i, 1)[0]);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async expectNoMessage(
    predicate: (msg: unknown[]) => boolean,
    waitMs = 150,
  ): Promise<void> {
    for (const msg of this.queue) {
      if (predicate(msg)) {
        throw new Error(`Unexpected queued message: ${JSON.stringify(msg)}`);
      }
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        resolve();
      }, waitMs);
      this.waiters.push({
        predicate,
        resolve: (msg) => {
          reject(new Error(`Unexpected message received: ${JSON.stringify(msg)}`));
        },
        reject,
        timer,
      });
    });
  }

  async authenticate(
    user: TestUser,
    relayUrl: string,
    challenge: string,
    createdAt?: number,
  ): Promise<[string, string, boolean, string]> {
    const authEvent = user.sign(buildAuthTemplate(relayUrl, challenge, createdAt));
    this.send(['AUTH', authEvent]);
    const ok = await this.nextMessage((m) => m[0] === 'OK' && m[1] === authEvent.id);
    return ok as [string, string, boolean, string];
  }

  async publish(event: NostrEvent): Promise<[string, string, boolean, string]> {
    this.send(['EVENT', event]);
    const ok = await this.nextMessage((m) => m[0] === 'OK' && m[1] === event.id);
    return ok as [string, string, boolean, string];
  }

  async query(subId: string, ...filters: Record<string, unknown>[]): Promise<NostrEvent[]> {
    this.send(['REQ', subId, ...filters]);
    const events: NostrEvent[] = [];
    while (true) {
      const msg = await this.nextMessage(
        (m) => (m[0] === 'EVENT' || m[0] === 'EOSE' || m[0] === 'CLOSED') && m[1] === subId,
      );
      if (msg[0] === 'CLOSED') {
        throw new Error(`Subscription closed: ${String(msg[2])}`);
      }
      if (msg[0] === 'EOSE') {
        return events;
      }
      events.push(msg[2] as NostrEvent);
    }
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('@scruple-talk/relay — Exclusive Paid Nostr Relay', () => {
  let instance: StandaloneRelayInstance;
  let whitelistStore: SQLiteWhitelistStore;
  const openClients: WsTestClient[] = [];

  async function connectClient(path = ''): Promise<{ client: WsTestClient; challenge: string }> {
    const res = await WsTestClient.connect(`${instance.url}${path}`);
    openClients.push(res.client);
    return res;
  }

  beforeEach(async () => {
    instance = await startStandaloneRelay({
      host: '127.0.0.1',
      port: 0,
      databasePath: ':memory:',
      relayConfig: {
        pingIntervalMs: 0,
        nip11: {
          name: 'Scruple Talk',
          paymentsUrl: 'https://talk.scruple.money/#pay',
        },
      },
    });
    whitelistStore = instance.relayModule.whitelistStore as SQLiteWhitelistStore;
  });

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      if (c) await c.close();
    }
    await instance.close();
  });

  it('issues immediate 64-hex AUTH challenge and rejects unauthenticated REQ and EVENT with auth-required:', async () => {
    const user = createTestUser();
    const { client, challenge } = await connectClient();

    expect(challenge).toMatch(/^[0-9a-f]{64}$/);

    // Unauthenticated REQ -> CLOSED auth-required:
    client.send(['REQ', 'unauth-sub', { kinds: [11] }]);
    const closed = await client.nextMessage((m) => m[0] === 'CLOSED' && m[1] === 'unauth-sub');
    expect(String(closed[2])).toMatch(/^auth-required:/);

    // Unauthenticated EVENT -> OK false auth-required:
    const topic = user.sign(
      buildTopicTemplate({
        title: 'Unauthenticated topic',
        categorySlug: 'general-discussion',
        content: 'Should not be accepted before NIP-42 AUTH',
      }),
    );
    const ok = await client.publish(topic);
    expect(ok[2]).toBe(false);
    expect(ok[3]).toMatch(/^auth-required:/);
  });

  it('rejects invalid NIP-42 AUTH events (bad sig, wrong challenge, wrong relay URL, expired timestamp, wrong kind)', async () => {
    const user = createTestUser();
    const { client, challenge } = await connectClient();

    // 1. Bad signature
    const badSig = user.sign(buildAuthTemplate(instance.url, challenge));
    badSig.sig = '0'.repeat(128);
    client.send(['AUTH', badSig]);
    const badSigOk = await client.nextMessage((m) => m[0] === 'OK' && m[1] === badSig.id);
    expect(badSigOk[2]).toBe(false);
    expect(String(badSigOk[3])).toMatch(/^invalid:/);

    // 2. Wrong challenge
    const wrongChallengeOk = await client.authenticate(user, instance.url, 'a'.repeat(64));
    expect(wrongChallengeOk[2]).toBe(false);
    expect(wrongChallengeOk[3]).toMatch(/^invalid:/);

    // 3. Wrong relay URL
    const wrongUrlOk = await client.authenticate(user, 'ws://wrong-relay.example:3001', challenge);
    expect(wrongUrlOk[2]).toBe(false);
    expect(wrongUrlOk[3]).toMatch(/^invalid:/);

    // 4. Expired timestamp (> 600s old)
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredOk = await client.authenticate(user, instance.url, challenge, nowSec - 601);
    expect(expiredOk[2]).toBe(false);
    expect(expiredOk[3]).toMatch(/^invalid:/);

    // 5. Future timestamp (> 600s ahead)
    const futureOk = await client.authenticate(user, instance.url, challenge, nowSec + 601);
    expect(futureOk[2]).toBe(false);
    expect(futureOk[3]).toMatch(/^invalid:/);

    // 6. Wrong kind sent to AUTH
    const wrongKind = user.sign({
      kind: 1,
      created_at: nowSec,
      tags: [
        ['relay', instance.url],
        ['challenge', challenge],
      ],
      content: '',
    });
    client.send(['AUTH', wrongKind]);
    const wrongKindOk = await client.nextMessage((m) => m[0] === 'OK' && m[1] === wrongKind.id);
    expect(wrongKindOk[2]).toBe(false);
    expect(String(wrongKindOk[3])).toMatch(/^invalid:/);

    // 7. Normalized relay URL variant (uppercase scheme + trailing slash) SUCCEEDS
    const normalizedVariant = `${instance.url.replace('ws://', 'WS://')}/`;
    const validOk = await client.authenticate(user, normalizedVariant, challenge);
    expect(validOk[2]).toBe(true);
    expect(validOk[3]).toBe('');
  });

  it('rejects authenticated non-whitelisted REQ & EVENT with restricted:, then unlocks immediately upon live SQLite whitelist insert', async () => {
    const user = createTestUser();
    const { client, challenge } = await connectClient('/ws');

    // Auth succeeds even before whitelisting
    const authOk = await client.authenticate(user, instance.url, challenge);
    expect(authOk[2]).toBe(true);

    // Non-whitelisted REQ -> CLOSED restricted:
    client.send(['REQ', 'sub-unpaid', { kinds: [11] }]);
    const closed = await client.nextMessage((m) => m[0] === 'CLOSED' && m[1] === 'sub-unpaid');
    expect(String(closed[2])).toMatch(/^restricted:/);

    // Non-whitelisted EVENT -> OK false restricted:
    const topic = user.sign(
      buildTopicTemplate({
        title: 'Before payment',
        categorySlug: 'general-discussion',
        content: 'Blocked until 5,000 grains received.',
      }),
    );
    const blockedOk = await client.publish(topic);
    expect(blockedOk[2]).toBe(false);
    expect(blockedOk[3]).toMatch(/^restricted:/);

    // Live SQLite insert (simulating PaymentPoller 0-conf mempool admission) WITHOUT restarting relay or re-authing WS
    instance.db
      .prepare(
        `INSERT INTO whitelist (pubkey, granted_at, grant_reason, invoice_id, paid_grains, txid)
         VALUES (?, ?, 'payment', NULL, 5000, 'tx-mempool-001')`,
      )
      .run(user.pk, Math.floor(Date.now() / 1000));

    // Same existing WebSocket connection immediately gains EVENT & REQ access
    const allowedOk = await client.publish(topic);
    expect(allowedOk[2]).toBe(true);
    expect(allowedOk[3]).toBe('');

    const queried = await client.query('sub-paid', { kinds: [11] });
    expect(queried).toHaveLength(1);
    expect(queried[0].id).toBe(topic.id);
  });

  it('enforces NIP-70: rejects unprotected events and events authored by a different pubkey', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    whitelistStore.seedPubkeys([alice.pk, bob.pk]);

    const { client: aliceClient, challenge } = await connectClient();
    const authOk = await aliceClient.authenticate(alice, instance.url, challenge);
    expect(authOk[2]).toBe(true);

    // 1. Missing ["-"] tag -> exact NIP-70 blocked message
    const unprotected = alice.sign({
      kind: NOSTR_KINDS.FORUM_TOPIC,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['title', 'Unprotected'],
        ['t', 'general-discussion'],
      ],
      content: 'Missing dash tag',
    });
    const unprotectedOk = await aliceClient.publish(unprotected);
    expect(unprotectedOk[2]).toBe(false);
    expect(unprotectedOk[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    // 2. Tag ["-", "extra"] is NOT a valid NIP-70 single-element ["-"] tag
    const malformedDash = alice.sign({
      kind: NOSTR_KINDS.FORUM_TOPIC,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['-', 'extra'],
        ['title', 'Malformed dash tag'],
        ['t', 'general-discussion'],
      ],
      content: 'Invalid dash tag',
    });
    const malformedDashOk = await aliceClient.publish(malformedDash);
    expect(malformedDashOk[2]).toBe(false);
    expect(malformedDashOk[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    // 3. Protected event signed by Bob published over Alice's connection -> rejected
    const bobsProtectedEvent = bob.sign(
      buildTopicTemplate({
        title: 'Bob authored this',
        categorySlug: 'general-discussion',
        content: 'Alice must not be allowed to publish Bob protected events',
      }),
    );
    const impersonationOk = await aliceClient.publish(bobsProtectedEvent);
    expect(impersonationOk[2]).toBe(false);
    expect(impersonationOk[3]).toBe(PROTECTED_AUTHOR_MISMATCH_MESSAGE);

    // 4. Sending kind 22242 via EVENT is rejected
    const authAsEvent = alice.sign(buildAuthTemplate(instance.url, challenge));
    const authEventOk = await aliceClient.publish(authAsEvent);
    expect(authEventOk[2]).toBe(false);
    expect(authEventOk[3]).toMatch(/^invalid:/);
  });

  it('stores & queries kind 11/1111/7 with case-sensitive #E vs #e filters and fans out ONLY to whitelisted subscribers', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const eve = createTestUser(); // authenticated but NOT whitelisted
    whitelistStore.seedPubkeys([alice.pk, bob.pk]);

    const { client: aliceWs, challenge: cA } = await connectClient();
    const { client: bobWs, challenge: cB } = await connectClient();
    const { client: eveWs, challenge: cE } = await connectClient();

    expect((await aliceWs.authenticate(alice, instance.url, cA))[2]).toBe(true);
    expect((await bobWs.authenticate(bob, instance.url, cB))[2]).toBe(true);
    expect((await eveWs.authenticate(eve, instance.url, cE))[2]).toBe(true);

    // Eve cannot subscribe
    eveWs.send(['REQ', 'eve-sub', { kinds: [11, 1111, 7] }]);
    const eveClosed = await eveWs.nextMessage((m) => m[0] === 'CLOSED' && m[1] === 'eve-sub');
    expect(String(eveClosed[2])).toMatch(/^restricted:/);

    // Bob subscribes live to forum topics and replies
    const initial = await bobWs.query('bob-live', { kinds: [11, 1111, 7] });
    expect(initial).toHaveLength(0);

    // Alice publishes a protected kind: 11 topic
    const now = Math.floor(Date.now() / 1000);
    const topic = alice.sign(
      buildTopicTemplate({
        title: 'RandomX & SQIsign benchmarks',
        categorySlug: 'mining',
        content: 'Let us compare verification latency.',
        createdAt: now - 30,
      }),
    );
    expect((await aliceWs.publish(topic))[2]).toBe(true);

    // Bob receives live fanout; Eve receives nothing
    const liveTopic = await bobWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'bob-live');
    expect((liveTopic[2] as NostrEvent).id).toBe(topic.id);
    await eveWs.expectNoMessage((m) => m[0] === 'EVENT');

    // Bob posts a direct reply (kind: 1111, E = topic.id, e = topic.id)
    const reply1 = bob.sign(
      buildReplyTemplate({
        topicId: topic.id,
        topicAuthorPubkey: alice.pk,
        parentId: topic.id,
        parentAuthorPubkey: alice.pk,
        parentKind: 11,
        categorySlug: 'mining',
        relayUrl: instance.url,
        content: 'Direct reply to topic OP.',
        createdAt: now - 20,
      }),
    );
    expect((await bobWs.publish(reply1))[2]).toBe(true);

    // Alice posts a nested reply to reply1 (E = topic.id, e = reply1.id)
    const reply2 = alice.sign(
      buildReplyTemplate({
        topicId: topic.id,
        topicAuthorPubkey: alice.pk,
        parentId: reply1.id,
        parentAuthorPubkey: bob.pk,
        parentKind: 1111,
        categorySlug: 'mining',
        relayUrl: instance.url,
        content: 'Nested reply referencing reply1 specifically.',
        createdAt: now - 10,
      }),
    );
    expect((await aliceWs.publish(reply2))[2]).toBe(true);

    // Bob reacts with 🔥 to reply2 (e = reply2.id, E = topic.id)
    const reaction = bob.sign(
      buildReactionTemplate({
        targetId: reply2.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 1111,
        topicId: topic.id,
        relayUrl: instance.url,
        emoji: '🔥',
        createdAt: now - 5,
      }),
    );
    expect((await bobWs.publish(reaction))[2]).toBe(true);

    // Case-sensitive SQL filter checks:
    // 1. `#E: [topic.id]` with `kinds: [1111]` returns BOTH reply1 and reply2
    const allReplies = await aliceWs.query('q-root-replies', {
      kinds: [1111],
      '#E': [topic.id],
    });
    expect(allReplies.map((e) => e.id)).toEqual([reply2.id, reply1.id]);

    // 2. `#e: [topic.id]` with `kinds: [1111]` returns ONLY reply1 (direct reply to topic)
    const directReplies = await aliceWs.query('q-direct-replies', {
      kinds: [1111],
      '#e': [topic.id],
    });
    expect(directReplies.map((e) => e.id)).toEqual([reply1.id]);

    // 3. `#e: [reply1.id]` with `kinds: [1111]` returns ONLY reply2
    const nestedReplies = await aliceWs.query('q-nested-replies', {
      kinds: [1111],
      '#e': [reply1.id],
    });
    expect(nestedReplies.map((e) => e.id)).toEqual([reply2.id]);

    // 4. `#E: [reply1.id]` returns NOTHING (since reply1 is not an uppercase E root)
    const wrongCaseRoot = await aliceWs.query('q-wrong-case', {
      kinds: [1111],
      '#E': [reply1.id],
    });
    expect(wrongCaseRoot).toHaveLength(0);

    // 5. `#E: [topic.id]` with `kinds: [7]` fetches the reaction on reply2
    const topicReactions = await aliceWs.query('q-reactions', {
      kinds: [7],
      '#E': [topic.id],
    });
    expect(topicReactions.map((e) => e.id)).toEqual([reaction.id]);

    // 6. Revoking Bob's whitelist stops live fanout immediately on his existing open subscription
    whitelistStore.removePubkey(bob.pk);
    // Drain any queued messages from earlier publishes on bob-live first
    await bobWs.nextMessage((m) => m[0] === 'EVENT' && (m[2] as NostrEvent).id === reply1.id);
    await bobWs.nextMessage((m) => m[0] === 'EVENT' && (m[2] as NostrEvent).id === reply2.id);
    await bobWs.nextMessage((m) => m[0] === 'EVENT' && (m[2] as NostrEvent).id === reaction.id);

    const afterRevokeTopic = alice.sign(
      buildTopicTemplate({
        title: 'Post-revocation message',
        categorySlug: 'general-discussion',
        content: 'Revoked subscriber must not receive this',
        createdAt: now,
      }),
    );
    expect((await aliceWs.publish(afterRevokeTopic))[2]).toBe(true);
    await bobWs.expectNoMessage(
      (m) => m[0] === 'EVENT' && (m[2] as NostrEvent).id === afterRevokeTopic.id,
    );
  });

  it('handles NIP-09 kind: 5 deletions (author-only + tombstone preventing re-insertion)', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    whitelistStore.seedPubkeys([alice.pk, bob.pk]);

    const { client: aliceWs, challenge: cA } = await connectClient();
    const { client: bobWs, challenge: cB } = await connectClient();
    expect((await aliceWs.authenticate(alice, instance.url, cA))[2]).toBe(true);
    expect((await bobWs.authenticate(bob, instance.url, cB))[2]).toBe(true);

    const aliceTopic = alice.sign(
      buildTopicTemplate({
        title: 'Temporary topic',
        categorySlug: 'general-discussion',
        content: 'Will be deleted by Alice',
      }),
    );
    expect((await aliceWs.publish(aliceTopic))[2]).toBe(true);

    // Bob attempts to delete Alice's event -> Alice's event MUST remain intact
    const bobDeleteAttempt = bob.sign(
      buildDeletionTemplate({
        targetIds: [aliceTopic.id],
        targetKind: 11,
        reason: 'unauthorized attempt',
      }),
    );
    expect((await bobWs.publish(bobDeleteAttempt))[2]).toBe(true);
    const stillThere = await aliceWs.query('check-still-there', { ids: [aliceTopic.id] });
    expect(stillThere).toHaveLength(1);
    expect(stillThere[0].id).toBe(aliceTopic.id);

    // Alice deletes her own event -> removed from events table
    const aliceDelete = alice.sign(
      buildDeletionTemplate({
        targetIds: [aliceTopic.id],
        targetKind: 11,
        reason: 'author retracted',
      }),
    );
    expect((await aliceWs.publish(aliceDelete))[2]).toBe(true);

    const afterDelete = await aliceWs.query('check-deleted', { ids: [aliceTopic.id] });
    expect(afterDelete).toHaveLength(0);

    // Re-inserting the deleted event is blocked by tombstone
    const reinsertOk = await aliceWs.publish(aliceTopic);
    expect(reinsertOk[2]).toBe(false);
    expect(reinsertOk[3]).toMatch(/^blocked:/);
  });

  it('handles replaceable, addressable, duplicate, ephemeral events, CLOSE, and malformed frames', async () => {
    const alice = createTestUser();
    whitelistStore.seedPubkeys([alice.pk]);

    const { client: aliceWs, challenge } = await connectClient();
    expect((await aliceWs.authenticate(alice, instance.url, challenge))[2]).toBe(true);

    const now = Math.floor(Date.now() / 1000);

    // Replaceable kind: 10002 (relay list)
    const oldRep = alice.sign({
      kind: 10002,
      created_at: now - 100,
      tags: [['-'], ['r', instance.url]],
      content: 'v1',
    });
    const newRep = alice.sign({
      kind: 10002,
      created_at: now - 50,
      tags: [['-'], ['r', instance.url]],
      content: 'v2',
    });
    expect((await aliceWs.publish(oldRep))[2]).toBe(true);
    expect((await aliceWs.publish(newRep))[2]).toBe(true);

    // Older replaceable is rejected as superseded
    const olderStill = alice.sign({
      kind: 10002,
      created_at: now - 200,
      tags: [['-'], ['r', instance.url]],
      content: 'v0',
    });
    const olderOk = await aliceWs.publish(olderStill);
    expect(olderOk[2]).toBe(false);
    expect(olderOk[3]).toMatch(/^invalid: superseded/);

    const storedReps = await aliceWs.query('rep-check', { kinds: [10002], authors: [alice.pk] });
    expect(storedReps).toHaveLength(1);
    expect(storedReps[0].id).toBe(newRep.id);

    // Duplicate event returns OK true with duplicate:
    const dupOk = await aliceWs.publish(newRep);
    expect(dupOk[2]).toBe(true);
    expect(dupOk[3]).toMatch(/^duplicate:/);

    // Addressable kind: 30023 with distinct `d` tags coexist; same `d` replaces
    const addrA1 = alice.sign({
      kind: 30023,
      created_at: now - 40,
      tags: [['-'], ['d', 'doc-a']],
      content: 'a1',
    });
    const addrA2 = alice.sign({
      kind: 30023,
      created_at: now - 20,
      tags: [['-'], ['d', 'doc-a']],
      content: 'a2',
    });
    const addrB = alice.sign({
      kind: 30023,
      created_at: now - 30,
      tags: [['-'], ['d', 'doc-b']],
      content: 'b1',
    });
    expect((await aliceWs.publish(addrA1))[2]).toBe(true);
    expect((await aliceWs.publish(addrB))[2]).toBe(true);
    expect((await aliceWs.publish(addrA2))[2]).toBe(true);
    const storedAddr = await aliceWs.query('addr-check', { kinds: [30023], authors: [alice.pk] });
    expect(storedAddr.map((e) => e.id)).toEqual([addrA2.id, addrB.id]);

    // Ephemeral kind: 20001 is fanned out live but NOT stored
    await aliceWs.query('eph-sub', { kinds: [20001] });
    const eph = alice.sign({
      kind: 20001,
      created_at: now,
      tags: [['-']],
      content: 'ping',
    });
    expect((await aliceWs.publish(eph))[2]).toBe(true);
    const liveEph = await aliceWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'eph-sub');
    expect((liveEph[2] as NostrEvent).id).toBe(eph.id);
    const queriedEph = await aliceWs.query('eph-stored-check', { kinds: [20001] });
    expect(queriedEph).toHaveLength(0);

    // CLOSE stops delivery
    aliceWs.send(['CLOSE', 'eph-sub']);
    const eph2 = alice.sign({
      kind: 20001,
      created_at: now + 1,
      tags: [['-']],
      content: 'ping-2',
    });
    expect((await aliceWs.publish(eph2))[2]).toBe(true);
    await aliceWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'eph-sub');

    // Malformed JSON returns NOTICE without crashing
    aliceWs.sendRaw('{not valid json');
    const notice = await aliceWs.nextMessage((m) => m[0] === 'NOTICE');
    expect(String(notice[1])).toContain('invalid message format');
  });

  it('serves NIP-11 Relay Information Document on / and /ws when Accept: application/nostr+json', async () => {
    const httpBase = `http://${instance.host}:${instance.port}`;

    for (const path of ['/', '/ws']) {
      const res = await fetch(`${httpBase}${path}`, {
        headers: { Accept: 'application/nostr+json' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/nostr+json');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');

      const doc = (await res.json()) as {
        name: string;
        description: string;
        supported_nips: number[];
        limitation: {
          auth_required: boolean;
          payment_required: boolean;
          restricted_writes: boolean;
        };
        fees: {
          admission: Array<{ amount: number; unit: string }>;
        };
        payments_url: string;
      };

      expect(doc.name).toBe('Scruple Talk');
      expect(doc.supported_nips).toEqual([1, 9, 11, 17, 22, 25, 29, 42, 59, 70]);
      expect(doc.limitation.auth_required).toBe(true);
      expect(doc.limitation.payment_required).toBe(true);
      expect(doc.limitation.restricted_writes).toBe(true);
      expect(doc.fees.admission).toEqual([{ amount: 5000, unit: 'grains' }]);
      expect(doc.payments_url).toBe('https://talk.scruple.money/#pay');
    }

    // Request without Accept: application/nostr+json falls through (not intercepted by NIP-11)
    const normalRes = await fetch(`${httpBase}/`, {
      headers: { Accept: 'text/html' },
    });
    expect(normalRes.status).toBe(404);
  });

  it('supports since/until/limit, multi-filter OR deduplication, arbitrary case-sensitive tags, and rejects tampered events', async () => {
    const alice = createTestUser();
    whitelistStore.seedPubkeys([alice.pk]);

    const { client: aliceWs, challenge } = await connectClient();
    expect((await aliceWs.authenticate(alice, instance.url, challenge))[2]).toBe(true);

    const now = Math.floor(Date.now() / 1000);
    const e1 = alice.sign(
      buildTopicTemplate({
        title: 'Topic 1',
        categorySlug: 'general-discussion',
        content: 'First',
        extraTags: [['x', 'lower'], ['X', 'upper']],
        createdAt: now - 300,
      }),
    );
    const e2 = alice.sign(
      buildTopicTemplate({
        title: 'Topic 2',
        categorySlug: 'technical-talk',
        content: 'Second',
        extraTags: [['x', 'lower']],
        createdAt: now - 200,
      }),
    );
    const e3 = alice.sign(
      buildTopicTemplate({
        title: 'Topic 3',
        categorySlug: 'general-discussion',
        content: 'Third',
        extraTags: [['X', 'upper']],
        createdAt: now - 100,
      }),
    );

    expect((await aliceWs.publish(e1))[2]).toBe(true);
    expect((await aliceWs.publish(e2))[2]).toBe(true);
    expect((await aliceWs.publish(e3))[2]).toBe(true);

    // since + until + limit
    const windowed = await aliceWs.query('q-window', {
      kinds: [11],
      since: now - 250,
      until: now - 150,
    });
    expect(windowed.map((e) => e.id)).toEqual([e2.id]);

    const limited = await aliceWs.query('q-limit', {
      kinds: [11],
      limit: 2,
    });
    expect(limited.map((e) => e.id)).toEqual([e3.id, e2.id]);

    // Case-sensitive arbitrary single-letter tags (#x vs #X)
    const lowerX = await aliceWs.query('q-lower-x', { '#x': ['lower'] });
    expect(lowerX.map((e) => e.id)).toEqual([e2.id, e1.id]);

    const upperX = await aliceWs.query('q-upper-x', { '#X': ['upper'] });
    expect(upperX.map((e) => e.id)).toEqual([e3.id, e1.id]);

    // Multi-filter OR with deduplication (e1 matches both filters, returned once)
    const multi = await aliceWs.query(
      'q-multi',
      { '#x': ['lower'] },
      { '#X': ['upper'] },
    );
    expect(multi.map((e) => e.id)).toEqual([e3.id, e2.id, e1.id]);

    // Empty filter array matches nothing
    const emptyRes = await aliceWs.query('q-empty', { ids: [] });
    expect(emptyRes).toHaveLength(0);

    // limit: 0 returns no stored events but still streams live events
    const zeroStored = await aliceWs.query('q-live-only', { kinds: [11], limit: 0 });
    expect(zeroStored).toHaveLength(0);
    const e4 = alice.sign(
      buildTopicTemplate({
        title: 'Live after limit 0',
        categorySlug: 'general-discussion',
        content: 'Live',
        createdAt: now,
      }),
    );
    expect((await aliceWs.publish(e4))[2]).toBe(true);
    const liveE4 = await aliceWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'q-live-only');
    expect((liveE4[2] as NostrEvent).id).toBe(e4.id);

    // Tampered content (id mismatch) rejected
    const tampered = { ...e4, content: 'mutated' };
    const tamperedOk = await aliceWs.publish(tampered);
    expect(tamperedOk[2]).toBe(false);
    expect(tamperedOk[3]).toMatch(/^invalid: bad event id or signature/);

    // Future created_at (> +900s) rejected
    const futureEvent = alice.sign(
      buildTopicTemplate({
        title: 'From the future',
        categorySlug: 'general-discussion',
        content: 'Too far ahead',
        createdAt: now + 3600,
      }),
    );
    const futureOk = await aliceWs.publish(futureEvent);
    expect(futureOk[2]).toBe(false);
    expect(futureOk[3]).toMatch(/^invalid: created_at out of allowed range/);
  });

  it('supports NIP-17/NIP-59 kind 1059 gift wraps with ephemeral pubkeys, NIP-70 ["-"] enforcement, and strict recipient privacy isolation', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const eve = createTestUser();
    const unpaid = createTestUser();
    whitelistStore.seedPubkeys([alice.pk, bob.pk, eve.pk]);

    const makeGiftWrap = (opts: {
      tags: string[][];
      content?: string;
      createdAt?: number;
    }): NostrEvent => {
      const ephemeralSk = generateSecretKey();
      return finalizeEvent(
        {
          kind: NOSTR_KINDS.GIFT_WRAP,
          created_at: opts.createdAt ?? Math.floor(Date.now() / 1000) - 3600,
          tags: opts.tags,
          content: opts.content ?? 'nip44-encrypted-seal-payload',
        },
        ephemeralSk,
      ) as unknown as NostrEvent;
    };

    const { client: aliceWs, challenge: cAlice } = await connectClient();
    const { client: bobWs, challenge: cBob } = await connectClient();
    const { client: eveWs, challenge: cEve } = await connectClient();
    const { client: unauthWs } = await connectClient();
    const { client: unpaidWs, challenge: cUnpaid } = await connectClient();

    expect((await aliceWs.authenticate(alice, instance.url, cAlice))[2]).toBe(true);
    expect((await bobWs.authenticate(bob, instance.url, cBob))[2]).toBe(true);
    expect((await eveWs.authenticate(eve, instance.url, cEve))[2]).toBe(true);
    expect((await unpaidWs.authenticate(unpaid, instance.url, cUnpaid))[2]).toBe(true);

    // 1. Unauthenticated connection cannot publish kind 1059
    const unauthWrap = makeGiftWrap({ tags: [['-'], ['p', bob.pk]] });
    const unauthOk = await unauthWs.publish(unauthWrap);
    expect(unauthOk[2]).toBe(false);
    expect(unauthOk[3]).toMatch(/^auth-required:/);

    // 2. Authenticated but non-whitelisted connection cannot publish kind 1059
    const unpaidWrap = makeGiftWrap({ tags: [['-'], ['p', bob.pk]] });
    const unpaidOk = await unpaidWs.publish(unpaidWrap);
    expect(unpaidOk[2]).toBe(false);
    expect(unpaidOk[3]).toMatch(/^restricted:/);

    // 3. Gift wrap missing NIP-70 ["-"] protected tag is rejected
    const noMinusWrap = makeGiftWrap({ tags: [['p', bob.pk]] });
    const noMinusOk = await aliceWs.publish(noMinusWrap);
    expect(noMinusOk[2]).toBe(false);
    expect(noMinusOk[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    // 4. Gift wrap missing valid 64-hex recipient `p` tag is rejected
    const noPTagWrap = makeGiftWrap({ tags: [['-']] });
    const noPOk = await aliceWs.publish(noPTagWrap);
    expect(noPOk[2]).toBe(false);
    expect(noPOk[3]).toMatch(/^invalid: gift wrap must specify a valid recipient p tag/);

    const badPTagWrap = makeGiftWrap({ tags: [['-'], ['p', 'not-a-hex-pubkey']] });
    const badPOk = await aliceWs.publish(badPTagWrap);
    expect(badPOk[2]).toBe(false);
    expect(badPOk[3]).toMatch(/^invalid: gift wrap must specify a valid recipient p tag/);

    // 5. Subscribe Bob and Eve live BEFORE Alice publishes gift wraps to Bob & self-copy to Alice
    expect(await bobWs.query('bob-dm', { kinds: [NOSTR_KINDS.GIFT_WRAP], '#p': [bob.pk] })).toEqual([]);
    // Eve attempts both a wildcard 1059 sub and a targeted sub for Bob's pubkey
    expect(await eveWs.query('eve-all-dm', { kinds: [NOSTR_KINDS.GIFT_WRAP] })).toEqual([]);
    expect(await eveWs.query('eve-snoop-bob', { kinds: [NOSTR_KINDS.GIFT_WRAP], '#p': [bob.pk] })).toEqual([]);

    const wrapForBob = makeGiftWrap({
      tags: [['-'], ['p', bob.pk]],
      content: 'encrypted-seal-for-bob',
    });
    const wrapForAliceSelf = makeGiftWrap({
      tags: [['-'], ['p', alice.pk]],
      content: 'encrypted-seal-for-alice-self',
    });

    // Ephemeral pubkeys differ from Alice's authenticated pubkey, yet both are accepted!
    expect(wrapForBob.pubkey).not.toBe(alice.pk);
    expect((await aliceWs.publish(wrapForBob))[2]).toBe(true);
    expect((await aliceWs.publish(wrapForAliceSelf))[2]).toBe(true);

    // 6. Live broadcast: Bob receives wrapForBob immediately
    const bobLive = await bobWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'bob-dm');
    expect((bobLive[2] as NostrEvent).id).toBe(wrapForBob.id);

    // Eve MUST NOT receive Bob's or Alice's gift wraps on any live subscription
    await eveWs.expectNoMessage((m) => m[0] === 'EVENT');

    // 7. Historical REQ isolation:
    // Bob gets ONLY wrapForBob (even if he omits #p or requests Alice's #p)
    const bobStored = await bobWs.query('bob-hist', { kinds: [NOSTR_KINDS.GIFT_WRAP] });
    expect(bobStored.map((e) => e.id)).toEqual([wrapForBob.id]);

    const bobSnoopAlice = await bobWs.query('bob-snoop-alice', {
      kinds: [NOSTR_KINDS.GIFT_WRAP],
      '#p': [alice.pk],
    });
    expect(bobSnoopAlice).toEqual([]);

    // Alice gets ONLY wrapForAliceSelf
    const aliceStored = await aliceWs.query('alice-hist', {
      kinds: [NOSTR_KINDS.GIFT_WRAP],
      '#p': [alice.pk],
    });
    expect(aliceStored.map((e) => e.id)).toEqual([wrapForAliceSelf.id]);

    // Eve gets NOTHING via kind filter, id lookup, or catch-all empty filter
    expect(await eveWs.query('eve-hist-kind', { kinds: [NOSTR_KINDS.GIFT_WRAP] })).toEqual([]);
    expect(await eveWs.query('eve-hist-id', { ids: [wrapForBob.id, wrapForAliceSelf.id] })).toEqual([]);
    expect(await eveWs.query('eve-hist-all', {})).toEqual([]);

    // 8. Limit scoping: even with other users' gift wraps stored, limit: 1 for Eve returns Eve's own wrap
    const wrapForEve = makeGiftWrap({
      tags: [['-'], ['p', eve.pk]],
      content: 'encrypted-seal-for-eve',
      createdAt: Math.floor(Date.now() / 1000) - 7200, // older than Bob/Alice wraps
    });
    expect((await aliceWs.publish(wrapForEve))[2]).toBe(true);

    const eveLimited = await eveWs.query('eve-limit-1', {
      kinds: [NOSTR_KINDS.GIFT_WRAP],
      limit: 1,
    });
    expect(eveLimited.map((e) => e.id)).toEqual([wrapForEve.id]);
  });

  it('uses idx_event_tags_lookup for tag filters, avoids temp B-tree sort on kind-only queries, preserves multi-tag AND & dedup, and fires mutation listeners', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const carol = createTestUser();
    whitelistStore.seedPubkeys([alice.pk, bob.pk, carol.pk]);

    // 1. EXPLAIN QUERY PLAN proof for single-tag, multi-tag, and kind-only queries
    const singleTagCompiled = compileFilterToSql({
      kinds: [NOSTR_KINDS.FORUM_REPLY],
      '#E': ['a'.repeat(64)],
      limit: 100,
    });
    expect(singleTagCompiled).not.toBeNull();
    const singleTagPlan = instance.db
      .prepare(`EXPLAIN QUERY PLAN ${singleTagCompiled!.sql}`)
      .all(...singleTagCompiled!.params) as Array<{ detail: string }>;
    const singleTagDetails = singleTagPlan.map((r) => r.detail);
    expect(singleTagDetails[0]).toContain('idx_event_tags_lookup');
    expect(singleTagDetails.some((d) => d.includes('idx_events_kind_created'))).toBe(false);

    const multiTagCompiled = compileFilterToSql({
      kinds: [NOSTR_KINDS.FORUM_REPLY],
      '#E': ['a'.repeat(64)],
      '#p': [alice.pk, bob.pk],
      limit: 100,
    });
    expect(multiTagCompiled).not.toBeNull();
    const multiTagPlan = instance.db
      .prepare(`EXPLAIN QUERY PLAN ${multiTagCompiled!.sql}`)
      .all(...multiTagCompiled!.params) as Array<{ detail: string }>;
    const multiTagDetails = multiTagPlan.map((r) => r.detail);
    expect(multiTagDetails.filter((d) => d.includes('idx_event_tags_lookup')).length).toBe(2);

    const kindOnlyCompiled = compileFilterToSql({
      kinds: [NOSTR_KINDS.FORUM_TOPIC],
      limit: 50,
    });
    expect(kindOnlyCompiled).not.toBeNull();
    const kindOnlyPlan = instance.db
      .prepare(`EXPLAIN QUERY PLAN ${kindOnlyCompiled!.sql}`)
      .all(...kindOnlyCompiled!.params) as Array<{ detail: string }>;
    const kindOnlyDetails = kindOnlyPlan.map((r) => r.detail);
    expect(kindOnlyDetails.some((d) => d.includes('idx_events_kind_created_id'))).toBe(true);
    expect(kindOnlyDetails.some((d) => d.includes('TEMP B-TREE FOR ORDER BY'))).toBe(false);

    // 2. Mutation listener fires ONLY after committed kind 11 | 1111 | 7 | 5 events
    const mutatedIds: string[] = [];
    const unsubscribe = instance.relayModule.eventStore.addMutationListener((ev) => {
      mutatedIds.push(ev.id);
    });

    const { client: aliceWs, challenge: cA } = await connectClient();
    expect((await aliceWs.authenticate(alice, instance.url, cA))[2]).toBe(true);

    const now = Math.floor(Date.now() / 1000);
    // kind 0 metadata should NOT trigger forum analytics mutation listener
    const meta = alice.sign({
      kind: NOSTR_KINDS.METADATA,
      created_at: now - 50,
      tags: [['-']],
      content: JSON.stringify({ name: 'Alice' }),
    });
    expect((await aliceWs.publish(meta))[2]).toBe(true);
    expect(mutatedIds).toEqual([]);

    const topic = alice.sign(
      buildTopicTemplate({
        title: 'Multi-tag query test',
        categorySlug: 'technical-talk',
        content: 'Testing multi-tag joins and dedup.',
        createdAt: now - 40,
      }),
    );
    expect((await aliceWs.publish(topic))[2]).toBe(true);
    expect(mutatedIds).toEqual([topic.id]);

    // Duplicate topic should NOT fire mutation listener again
    expect((await aliceWs.publish(topic))[2]).toBe(true);
    expect(mutatedIds).toEqual([topic.id]);

    // Reply mentioning BOTH bob and carol in `p` tags (tests DISTINCT dedup with multi-value #p + limit)
    const replyBoth = alice.sign(
      buildReplyTemplate({
        topicId: topic.id,
        topicAuthorPubkey: alice.pk,
        parentId: topic.id,
        parentAuthorPubkey: bob.pk,
        parentKind: 11,
        categorySlug: 'technical-talk',
        relayUrl: instance.url,
        content: 'Ping bob and carol',
        extraTags: [['p', carol.pk]],
        createdAt: now - 30,
      }),
    );
    const replyCarolOnly = alice.sign(
      buildReplyTemplate({
        topicId: topic.id,
        topicAuthorPubkey: alice.pk,
        parentId: topic.id,
        parentAuthorPubkey: carol.pk,
        parentKind: 11,
        categorySlug: 'technical-talk',
        relayUrl: instance.url,
        content: 'Ping carol only',
        createdAt: now - 20,
      }),
    );
    expect((await aliceWs.publish(replyBoth))[2]).toBe(true);
    expect((await aliceWs.publish(replyCarolOnly))[2]).toBe(true);
    expect(mutatedIds).toEqual([topic.id, replyBoth.id, replyCarolOnly.id]);

    // Query with multi-tag AND (#E AND #p) + multiple #p values + limit: 2 -> returns both distinct replies once each
    const matched = await aliceWs.query('q-multitag-dedup', {
      kinds: [NOSTR_KINDS.FORUM_REPLY],
      '#E': [topic.id],
      '#p': [bob.pk, carol.pk],
      limit: 2,
    });
    expect(matched.map((e) => e.id)).toEqual([replyCarolOnly.id, replyBoth.id]);

    // Multi-tag AND where #E matches but #p only matches bob -> returns only replyBoth
    const matchedBobOnly = await aliceWs.query('q-multitag-and', {
      kinds: [NOSTR_KINDS.FORUM_REPLY],
      '#E': [topic.id],
      '#p': [bob.pk],
    });
    expect(matchedBobOnly.map((e) => e.id)).toEqual([replyBoth.id]);

    // Direct store constructor option onEventMutated also works
    const directNotified: string[] = [];
    const altStore = new SQLiteEventStore(instance.db, {
      onEventMutated: (ev) => directNotified.push(ev.id),
    });
    const delEvent = alice.sign(
      buildDeletionTemplate({
        targetIds: [replyCarolOnly.id],
        targetKind: NOSTR_KINDS.FORUM_REPLY,
        createdAt: now - 10,
      }),
    );
    const res = altStore.saveEvent(delEvent);
    expect(res.status).toBe('stored');
    expect(directNotified).toEqual([delEvent.id]);

    unsubscribe();
  });

  it('accepts NIP-70 protected kind 9322 Scruple tips (both authored and anonymous ephemeral), rejects invalid/spoofed tips, and indexes by #E and #e', async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const outsider = createTestUser();
    const ephemeral = createTestUser();
    whitelistStore.seedPubkeys([alice.pk, bob.pk]);

    const { client: aliceWs, challenge } = await connectClient();
    expect((await aliceWs.authenticate(alice, instance.url, challenge))[2]).toBe(true);
    const now = Math.floor(Date.now() / 1000);

    const topic = alice.sign(
      buildTopicTemplate({
        title: 'Tip target topic',
        categorySlug: 'general-discussion',
        content: 'Great post worth tipping.',
        createdAt: now - 30,
      }),
    );
    expect((await aliceWs.publish(topic))[2]).toBe(true);

    const makeValidTipToken = (seedByte: number, amount: number) =>
      encodeScashToken({
        fedId: '1'.repeat(64),
        gatewayUrl: 'https://scruple.grownostr.org',
        memo: 'tip',
        notes: [
          {
            treeId: 0,
            leafIndex: seedByte,
            amount,
            secret: new Uint8Array(32).fill(seedByte),
            lockDesc: new Uint8Array(40).fill(seedByte),
          },
        ],
      });

    // Signed by authenticated user
    const authoredTip = alice.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 20,
      tags: [
        ['-'],
        ['scash', makeValidTipToken(1, 5000)],
        ['p', bob.pk],
        ['u', '1'.repeat(64), 'https://scruple.grownostr.org'],
        ['amount', '5000'],
        ['e', topic.id, instance.url],
        ['E', topic.id, instance.url],
        ['k', '11'],
      ],
      content: 'Nice post!',
    });
    expect((await aliceWs.publish(authoredTip))[2]).toBe(true);

    // Anonymous ephemeral tip (non-whitelisted ephemeral key) from a whitelisted connection
    const anonTip = ephemeral.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 10,
      tags: [
        ['-'],
        ['scash', makeValidTipToken(2, 10000)],
        ['p', bob.pk],
        ['u', '1'.repeat(64), 'https://scruple.grownostr.org'],
        ['amount', '10000'],
        ['e', topic.id, instance.url],
        ['E', topic.id, instance.url],
        ['k', '11'],
      ],
      content: '',
    });
    expect((await aliceWs.publish(anonTip))[2]).toBe(true);

    // Negative 1: Missing scash tag is rejected
    const missingScash = ephemeral.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 8,
      tags: [['-'], ['p', bob.pk], ['e', topic.id]],
      content: 'fake',
    });
    expect((await aliceWs.publish(missingScash))[2]).toBe(false);

    // Negative 2: Malformed scashA strings are rejected by strict parseScashToken check
    for (const badToken of ['scashA', 'scashAnotavalidtoken1234567890']) {
      const malformedScash = alice.sign({
        kind: NOSTR_KINDS.SCRUPLE_TIP,
        created_at: now - 7,
        tags: [['-'], ['scash', badToken], ['p', bob.pk], ['e', topic.id]],
        content: 'bad token',
      });
      expect((await aliceWs.publish(malformedScash))[2]).toBe(false);
    }

    // Negative 3: Missing recipient p tag is rejected
    const missingRecipient = alice.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 6,
      tags: [['-'], ['scash', makeValidTipToken(3, 5000)], ['e', topic.id]],
      content: 'no recipient',
    });
    expect((await aliceWs.publish(missingRecipient))[2]).toBe(false);

    // Negative 4: Whitelisted Alice cannot republish another whitelisted member's (Bob's) signed tip
    const bobsTip = bob.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 5,
      tags: [
        ['-'],
        ['scash', makeValidTipToken(4, 5000)],
        ['p', alice.pk],
        ['e', topic.id, instance.url],
        ['E', topic.id, instance.url],
      ],
      content: 'from bob',
    });
    const impersonatedRes = await aliceWs.publish(bobsTip);
    expect(impersonatedRes[2]).toBe(false);
    expect(impersonatedRes[3]).toBe(PROTECTED_AUTHOR_MISMATCH_MESSAGE);

    // Negative 5: Non-whitelisted authenticated publisher cannot publish tips
    const { client: outsiderWs, challenge: outsiderChallenge } = await connectClient();
    expect((await outsiderWs.authenticate(outsider, instance.url, outsiderChallenge))[2]).toBe(true);
    const outsiderTip = outsider.sign({
      kind: NOSTR_KINDS.SCRUPLE_TIP,
      created_at: now - 4,
      tags: [['-'], ['scash', makeValidTipToken(5, 5000)], ['p', bob.pk], ['e', topic.id]],
      content: 'unwhitelisted',
    });
    expect((await outsiderWs.publish(outsiderTip))[2]).toBe(false);

    const fetchedByBigE = await aliceWs.query('q-tips-big-e', {
      kinds: [NOSTR_KINDS.SCRUPLE_TIP],
      '#E': [topic.id],
    });
    expect(fetchedByBigE.map((e) => e.id).sort()).toEqual([authoredTip.id, anonTip.id].sort());

    const fetchedBySmallE = await aliceWs.query('q-tips-small-e', {
      kinds: [NOSTR_KINDS.SCRUPLE_TIP],
      '#e': [topic.id],
    });
    expect(fetchedBySmallE.map((e) => e.id).sort()).toEqual([authoredTip.id, anonTip.id].sort());
  });
});
