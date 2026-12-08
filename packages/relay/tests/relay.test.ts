import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildAuthTemplate,
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  NOSTR_KINDS,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  PROTECTED_AUTHOR_MISMATCH_MESSAGE,
  PROTECTED_TAG_REQUIRED_MESSAGE,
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
      expect(doc.supported_nips).toEqual([1, 9, 11, 22, 25, 42, 70]);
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
});
