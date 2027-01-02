import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  NOSTR_KINDS,
  buildAuthTemplate,
  buildGroupChatMessageTemplate,
  buildGroupCreateInviteTemplate,
  buildGroupCreateTemplate,
  buildGroupDeleteEventTemplate,
  buildGroupDeleteTemplate,
  buildGroupEditMetadataTemplate,
  buildGroupJoinRequestTemplate,
  buildGroupLeaveRequestTemplate,
  buildGroupPutUserTemplate,
  buildGroupReactionTemplate,
  buildGroupRemoveUserTemplate,
  buildReactionTemplate,
  buildTopicTemplate,
  hasProtectedTag,
  parseGroupAdminsEvent,
  parseGroupMembersEvent,
  parseGroupMetadataEvent,
  parseGroupRolesEvent,
  pubkeyToNpub,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import {
  ADMIN_ONLY_MODERATION_MESSAGE,
  BANNED_FROM_GROUP_MESSAGE,
  CANNOT_DELETE_MODERATION_EVENT_MESSAGE,
  CANNOT_REMOVE_ADMIN_MESSAGE,
  EVENT_AUTH_REQUIRED_MESSAGE,
  FORGED_GROUP_METADATA_MESSAGE,
  FORGED_PRESENCE_EVENT_MESSAGE,
  GROUP_ALREADY_EXISTS_MESSAGE,
  GROUP_ID_INVALID_MESSAGE,
  GROUP_NOT_FOUND_MESSAGE,
  MEMBERSHIP_REQUIRED_MESSAGE,
  MULTIPLE_H_TAGS_MESSAGE,
  PROTECTED_AUTHOR_MISMATCH_MESSAGE,
  PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE,
  PROTECTED_TAG_REQUIRED_MESSAGE,
  RELAY_NIP29_SECRET_KEY_KV_KEY,
  SQLiteWhitelistStore,
  WHITELIST_REQUIRED_MESSAGE,
  startStandaloneRelay,
  verifyEventSignature,
  type StandaloneRelayInstance,
} from '../src/index.js';

interface TestUser {
  sk: Uint8Array;
  pk: string;
  npub: string;
  sign(template: UnsignedEventTemplate): NostrEvent;
}

function createTestUser(): TestUser {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return {
    sk,
    pk,
    npub: pubkeyToNpub(pk),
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
    return { client, challenge: authFrame[1] as string };
  }

  send(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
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
  ): Promise<[string, string, boolean, string]> {
    const authEvent = user.sign(buildAuthTemplate(relayUrl, challenge));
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

describe('@scruple-talk/relay — NIP-29 Relay-Managed Chatrooms Engine', () => {
  const instances: StandaloneRelayInstance[] = [];
  const openClients: WsTestClient[] = [];
  const tempDirs: string[] = [];

  async function connectAndAuth(
    inst: StandaloneRelayInstance,
    user: TestUser,
  ): Promise<WsTestClient> {
    const { client, challenge } = await WsTestClient.connect(inst.url);
    openClients.push(client);
    const ok = await client.authenticate(user, inst.url, challenge);
    expect(ok[2]).toBe(true);
    return client;
  }

  async function bootRelay(opts: {
    databasePath?: string;
    adminPubkeys?: string[];
    seedPubkeys?: string[];
    relaySecretKey?: Uint8Array | string;
    nip11Pubkey?: string;
  } = {}): Promise<StandaloneRelayInstance> {
    const inst = await startStandaloneRelay({
      host: '127.0.0.1',
      port: 0,
      databasePath: opts.databasePath ?? ':memory:',
      seedPubkeys: opts.seedPubkeys,
      relayConfig: {
        pingIntervalMs: 0,
        adminPubkeys: opts.adminPubkeys,
        relaySecretKey: opts.relaySecretKey,
        nip11: {
          name: 'Scruple Talk',
          pubkey: opts.nip11Pubkey,
        },
      },
    });
    instances.push(inst);
    return inst;
  }

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      if (c) await c.close();
    }
    while (instances.length > 0) {
      const inst = instances.pop();
      if (inst) await inst.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists generated relay signing key in server_kv across restarts, supports explicit key formats, sets NIP-11 defaults, and syncs 39001 on startup', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'scruple-nip29-key-'));
    tempDirs.push(tmpDir);
    const dbPath = join(tmpDir, 'relay.sqlite');

    const admin1 = createTestUser();
    const admin2 = createTestUser();

    // 1. First boot generates and persists relay_nip29_secret_key in server_kv
    const inst1 = await bootRelay({
      databasePath: dbPath,
      adminPubkeys: [admin1.npub],
      seedPubkeys: [admin1.pk, admin2.pk],
    });
    const pubkey1 = inst1.relayModule.relayPubkey;
    expect(pubkey1).toMatch(/^[0-9a-f]{64}$/);
    expect(inst1.relayModule.relay.relayPubkey).toBe(pubkey1);
    expect(inst1.relayModule.nip29.relayPubkey).toBe(pubkey1);

    const kvRow = inst1.db
      .prepare('SELECT value FROM server_kv WHERE key = ?')
      .get(RELAY_NIP29_SECRET_KEY_KV_KEY) as { value: string } | undefined;
    expect(kvRow?.value).toMatch(/^[0-9a-f]{64}$/);

    // Verify NIP-11 includes 29 and defaults pubkey to relayPubkey
    const nip11Res = await fetch(`http://${inst1.host}:${inst1.port}/`, {
      headers: { Accept: 'application/nostr+json' },
    });
    const nip11Doc = (await nip11Res.json()) as { supported_nips: number[]; pubkey?: string };
    expect(nip11Doc.supported_nips).toContain(29);
    expect(nip11Doc.pubkey).toBe(pubkey1);

    // Create a group so we can verify startup 39001 sync after admin list changes
    const admin1Ws = await connectAndAuth(inst1, admin1);
    const createEv = admin1.sign(
      buildGroupCreateTemplate({ groupId: 'lobby', name: 'Lobby', about: 'Main room' }),
    );
    expect((await admin1Ws.publish(createEv))[2]).toBe(true);
    await admin1Ws.close();
    await inst1.close();
    instances.pop();

    // 2. Restart on same SQLite DB with an updated adminPubkeys list -> same relayPubkey, updated 39001!
    const inst2 = await bootRelay({
      databasePath: dbPath,
      adminPubkeys: [admin1.pk, admin2.npub],
      seedPubkeys: [admin1.pk, admin2.pk],
    });
    expect(inst2.relayModule.relayPubkey).toBe(pubkey1);

    const admin2Ws = await connectAndAuth(inst2, admin2);
    const adminEvents = await admin2Ws.query('check-39001', {
      kinds: [NOSTR_KINDS.GROUP_ADMINS],
      '#d': ['lobby'],
    });
    expect(adminEvents).toHaveLength(1);
    expect(adminEvents[0].pubkey).toBe(pubkey1);
    expect(verifyEventSignature(adminEvents[0])).toBe(true);
    const parsedAdmins = parseGroupAdminsEvent(adminEvents[0]);
    expect(parsedAdmins?.admins.map((a) => a.pubkey).sort()).toEqual([admin1.pk, admin2.pk].sort());

    // 3. Explicit relaySecretKey via Uint8Array, hex, and nsec1..., plus explicit NIP-11 pubkey override
    const fixedSk = generateSecretKey();
    const fixedPk = getPublicKey(fixedSk);
    const fixedHex = Buffer.from(fixedSk).toString('hex');
    const fixedNsec = nip19.nsecEncode(fixedSk);

    const instBytes = await bootRelay({ relaySecretKey: fixedSk });
    expect(instBytes.relayModule.relayPubkey).toBe(fixedPk);

    const instHex = await bootRelay({ relaySecretKey: fixedHex });
    expect(instHex.relayModule.relayPubkey).toBe(fixedPk);

    const customNip11Pk = 'f'.repeat(64);
    const instNsec = await bootRelay({ relaySecretKey: fixedNsec, nip11Pubkey: customNip11Pk });
    expect(instNsec.relayModule.relayPubkey).toBe(fixedPk);
    const overrideRes = await fetch(`http://${instNsec.host}:${instNsec.port}/`, {
      headers: { Accept: 'application/nostr+json' },
    });
    const overrideDoc = (await overrideRes.json()) as { pubkey?: string };
    expect(overrideDoc.pubkey).toBe(customNip11Pk);
  });

  it('strictly blocks client-forged 39000–39003 metadata and non-admin moderation (9000–9009)', async () => {
    const admin = createTestUser();
    const member = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, member.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const memberWs = await connectAndAuth(inst, member);
    const now = Math.floor(Date.now() / 1000);

    // 1. Client-forged 39000–39003 rejected for BOTH member and admin (with or without ["-"] tag)
    for (const kind of [39000, 39001, 39002, 39003]) {
      const forgedByMember = member.sign({
        kind,
        created_at: now,
        tags: [['-'], ['d', 'forged-room'], ['name', 'Fake']],
        content: '',
      });
      const resMember = await memberWs.publish(forgedByMember);
      expect(resMember[2]).toBe(false);
      expect(resMember[3]).toBe(FORGED_GROUP_METADATA_MESSAGE);

      const forgedByAdminNoDash = admin.sign({
        kind,
        created_at: now,
        tags: [['d', 'forged-room'], ['name', 'Fake']],
        content: '',
      });
      const resAdmin = await adminWs.publish(forgedByAdminNoDash);
      expect(resAdmin[2]).toBe(false);
      expect(resAdmin[3]).toBe(FORGED_GROUP_METADATA_MESSAGE);
    }

    // Admin creates a real group first so non-admin moderation hits the admin check on an existing group too
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupCreateTemplate({ groupId: 'general', name: 'General' })),
        )
      )[2],
    ).toBe(true);

    // 2. Non-admin rejected on ALL 7 moderation kinds with exact admin-only error
    const nonAdminAttempts: NostrEvent[] = [
      member.sign(buildGroupCreateTemplate({ groupId: 'unauthorized-room', name: 'Nope' })),
      member.sign(buildGroupEditMetadataTemplate({ groupId: 'general', name: 'Hijacked' })),
      member.sign(buildGroupPutUserTemplate({ groupId: 'general', targetPubkey: member.pk })),
      member.sign(buildGroupRemoveUserTemplate({ groupId: 'general', targetPubkey: admin.pk })),
      member.sign(buildGroupDeleteEventTemplate({ groupId: 'general', targetEventId: 'a'.repeat(64) })),
      member.sign(buildGroupDeleteTemplate({ groupId: 'general' })),
      member.sign(buildGroupCreateInviteTemplate({ groupId: 'general', code: 'STEAL' })),
    ];

    for (const attempt of nonAdminAttempts) {
      const ok = await memberWs.publish(attempt);
      expect(ok[2]).toBe(false);
      expect(ok[3]).toBe(ADMIN_ONLY_MODERATION_MESSAGE);
    }

    // 3. Duplicate active group creation by admin rejected with duplicate: group already exists
    const dupCreate = admin.sign(
      buildGroupCreateTemplate({ groupId: 'general', name: 'Duplicate General' }),
    );
    const dupCreateOk = await adminWs.publish(dupCreate);
    expect(dupCreateOk[2]).toBe(false);
    expect(dupCreateOk[3]).toBe(GROUP_ALREADY_EXISTS_MESSAGE);

    // 4. Invalid group id rejected for admin
    const badGroupId = admin.sign({
      kind: NOSTR_KINDS.GROUP_CREATE,
      created_at: now,
      tags: [['-'], ['h', 'INVALID ROOM!']],
      content: '',
    });
    const badGroupOk = await adminWs.publish(badGroupId);
    expect(badGroupOk[2]).toBe(false);
    expect(badGroupOk[3]).toMatch(/^invalid:/);
  });

  it('supports chat messages (kind 9), group reactions (kind 7), mod delete (9005) + tombstone, and rapid sequential 9002 edits', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const bob = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, bob.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const bobWs = await connectAndAuth(inst, bob);

    // Posting to a non-existent group is rejected
    const orphanMsg = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'missing-room', content: 'Hello?' }),
    );
    const orphanOk = await aliceWs.publish(orphanMsg);
    expect(orphanOk[2]).toBe(false);
    expect(orphanOk[3]).toBe(GROUP_NOT_FOUND_MESSAGE);

    // Subscribe Alice live to group directory + room events
    await aliceWs.query('dir', { kinds: [39000, 39001, 39002, 39003] });

    // Admin creates open room -> 39000..39003 all signed by relayPubkey and broadcast live
    const createEv = admin.sign(
      buildGroupCreateTemplate({
        groupId: 'town-square',
        name: 'Town Square',
        about: 'Open Scruple discussion',
      }),
    );
    expect((await adminWs.publish(createEv))[2]).toBe(true);

    const liveDirEvents: NostrEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      const frame = await aliceWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'dir');
      liveDirEvents.push(frame[2] as NostrEvent);
    }
    const kindsReceived = liveDirEvents.map((e) => e.kind).sort((a, b) => a - b);
    expect(kindsReceived).toEqual([39000, 39001, 39002, 39003]);
    for (const ev of liveDirEvents) {
      expect(ev.pubkey).toBe(inst.relayModule.relayPubkey);
      expect(verifyEventSignature(ev)).toBe(true);
    }

    const meta0 = parseGroupMetadataEvent(liveDirEvents.find((e) => e.kind === 39000)!);
    expect(meta0?.name).toBe('Town Square');
    expect(meta0?.about).toBe('Open Scruple discussion');
    expect(meta0?.isPrivate).toBe(false);
    expect(meta0?.isClosed).toBe(false);
    expect(meta0?.isRestricted).toBe(false);
    expect(meta0?.isHidden).toBe(false);

    const roles0 = parseGroupRolesEvent(liveDirEvents.find((e) => e.kind === 39003)!);
    expect(roles0?.roles.map((r) => r.name)).toContain('admin');

    const members0 = parseGroupMembersEvent(liveDirEvents.find((e) => e.kind === 39002)!);
    expect(members0?.members).toEqual([admin.pk]);

    // Subscribe Bob live to town-square messages, reactions, and mod deletes
    await bobWs.query('room-live', {
      kinds: [NOSTR_KINDS.GROUP_CHAT_MESSAGE, NOSTR_KINDS.REACTION, NOSTR_KINDS.GROUP_DELETE_EVENT],
      '#h': ['town-square'],
    });

    // Non-members MUST join before posting or reacting, even in open public rooms
    const preJoinMsg = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'town-square', content: 'Unjoined message' }),
    );
    const preJoinRes = await aliceWs.publish(preJoinMsg);
    expect(preJoinRes[2]).toBe(false);
    expect(preJoinRes[3]).toBe(MEMBERSHIP_REQUIRED_MESSAGE);

    // Alice and Bob join open town-square via 9021 (auto-approved)
    expect(
      (await aliceWs.publish(alice.sign(buildGroupJoinRequestTemplate({ groupId: 'town-square' }))))[2],
    ).toBe(true);
    expect(
      (await bobWs.publish(bob.sign(buildGroupJoinRequestTemplate({ groupId: 'town-square' }))))[2],
    ).toBe(true);

    // Alice sends kind: 9 chat message and Bob reacts with kind: 7 (with h tag)
    const msg1 = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'town-square', content: 'Hello Town Square!' }),
    );
    expect((await aliceWs.publish(msg1))[2]).toBe(true);
    const bobGotMsg = await bobWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'room-live' && (m[2] as NostrEvent).id === msg1.id,
    );
    expect((bobGotMsg[2] as NostrEvent).content).toBe('Hello Town Square!');

    const rxn1 = bob.sign(
      buildGroupReactionTemplate({
        groupId: 'town-square',
        targetId: msg1.id,
        targetAuthorPubkey: alice.pk,
        emoji: '🔥',
      }),
    );
    expect((await bobWs.publish(rxn1))[2]).toBe(true);

    // Forum reaction (kind: 7 WITHOUT h tag) still works normally!
    const forumTopic = alice.sign(
      buildTopicTemplate({ title: 'Forum Post', categorySlug: 'general-discussion', content: 'Hi' }),
    );
    expect((await aliceWs.publish(forumTopic))[2]).toBe(true);
    const forumRxn = bob.sign(
      buildReactionTemplate({
        targetId: forumTopic.id,
        targetAuthorPubkey: alice.pk,
        targetKind: 11,
        topicId: forumTopic.id,
        relayUrl: inst.url,
        emoji: '👍',
      }),
    );
    expect((await bobWs.publish(forumRxn))[2]).toBe(true);

    // Create a second group to verify 9005 cross-group isolation
    expect(
      (await adminWs.publish(admin.sign(buildGroupCreateTemplate({ groupId: 'other-room', name: 'Other' }))))[2],
    ).toBe(true);
    expect(
      (await aliceWs.publish(alice.sign(buildGroupJoinRequestTemplate({ groupId: 'other-room' }))))[2],
    ).toBe(true);
    const otherMsg = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'other-room', content: 'Stay untouched!' }),
    );
    expect((await aliceWs.publish(otherMsg))[2]).toBe(true);

    // Admin mod-deletes msg1 via 9005 (also attempting to include otherMsg & forumTopic in e tags -> must NOT delete those!)
    const modDel = admin.sign({
      kind: NOSTR_KINDS.GROUP_DELETE_EVENT,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['-'], ['h', 'town-square'], ['e', msg1.id], ['e', otherMsg.id], ['e', forumTopic.id]],
      content: 'off-topic spam',
    });
    expect((await adminWs.publish(modDel))[2]).toBe(true);

    // Connected Bob receives 9005 live
    const bobGotDel = await bobWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'room-live' && (m[2] as NostrEvent).id === modDel.id,
    );
    expect((bobGotDel[2] as NostrEvent).kind).toBe(NOSTR_KINDS.GROUP_DELETE_EVENT);

    // msg1 is gone from SQLite; otherMsg and forumTopic are intact!
    expect(await bobWs.query('check-msg1', { ids: [msg1.id] })).toEqual([]);
    expect(await bobWs.query('check-other', { ids: [otherMsg.id] })).toHaveLength(1);
    expect(await bobWs.query('check-forum', { ids: [forumTopic.id] })).toHaveLength(1);

    // Original author Alice CANNOT re-publish the tombstoned msg1!
    const republishOk = await aliceWs.publish(msg1);
    expect(republishOk[2]).toBe(false);
    expect(republishOk[3]).toMatch(/^blocked:/);

    // 9005 with invalid e tag is rejected
    const badDel = admin.sign({
      kind: NOSTR_KINDS.GROUP_DELETE_EVENT,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['-'], ['h', 'town-square'], ['e', 'not-64-hex']],
      content: '',
    });
    expect((await adminWs.publish(badDel))[2]).toBe(false);

    // Rapid sequential 9002 edits within the same second ALWAYS supersede prior 39000 via monotonic timestamps
    const timestamps: number[] = [meta0!.createdAt];
    for (let i = 1; i <= 5; i += 1) {
      const editEv = admin.sign(
        buildGroupEditMetadataTemplate({
          groupId: 'town-square',
          name: `Town Square v${i}`,
          about: `Revision ${i}`,
          picture: `https://example.com/pic-${i}.png`,
        }),
      );
      expect((await adminWs.publish(editEv))[2]).toBe(true);
      const updatedFrame = await aliceWs.nextMessage(
        (m) =>
          m[0] === 'EVENT' &&
          m[1] === 'dir' &&
          (m[2] as NostrEvent).kind === 39000 &&
          parseGroupMetadataEvent(m[2] as NostrEvent)?.groupId === 'town-square',
      );
      const updatedEv = updatedFrame[2] as NostrEvent;
      expect(updatedEv.created_at).toBeGreaterThan(timestamps[timestamps.length - 1]);
      timestamps.push(updatedEv.created_at);
    }

    const storedMetas = await bobWs.query('final-meta', {
      kinds: [NOSTR_KINDS.GROUP_METADATA],
      '#d': ['town-square'],
    });
    expect(storedMetas).toHaveLength(1);
    const finalParsed = parseGroupMetadataEvent(storedMetas[0]);
    expect(finalParsed?.name).toBe('Town Square v5');
    expect(finalParsed?.about).toBe('Revision 5');
    expect(finalParsed?.picture).toBe('https://example.com/pic-5.png');
  });

  it('handles 9001 remove/ban in open & restricted rooms, protects relay admins, and restores via 9000 (stripping admin role from non-admins)', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);

    // Create an open/unrestricted room
    expect(
      (await adminWs.publish(admin.sign(buildGroupCreateTemplate({ groupId: 'open-chat', name: 'Open Chat' }))))[2],
    ).toBe(true);

    // Admin cannot remove/ban a relay admin
    const removeSelfOk = await adminWs.publish(
      admin.sign(buildGroupRemoveUserTemplate({ groupId: 'open-chat', targetPubkey: admin.pk, ban: true })),
    );
    expect(removeSelfOk[2]).toBe(false);
    expect(removeSelfOk[3]).toBe(CANNOT_REMOVE_ADMIN_MESSAGE);

    // Alice joins open room via 9021 and can then post
    expect(
      (await aliceWs.publish(alice.sign(buildGroupJoinRequestTemplate({ groupId: 'open-chat' }))))[2],
    ).toBe(true);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'open-chat', content: 'Hi all' })),
        )
      )[2],
    ).toBe(true);

    // Admin removes Alice WITHOUT explicit ['ban'] tag in an open room -> auto-bans Alice!
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupRemoveUserTemplate({
              groupId: 'open-chat',
              targetPubkey: alice.pk,
              ban: false,
              reason: 'spamming',
            }),
          ),
        )
      )[2],
    ).toBe(true);

    // Alice is now banned from posting, reacting, and joining!
    const bannedPost = await aliceWs.publish(
      alice.sign(buildGroupChatMessageTemplate({ groupId: 'open-chat', content: 'Still here!' })),
    );
    expect(bannedPost[2]).toBe(false);
    expect(bannedPost[3]).toBe(BANNED_FROM_GROUP_MESSAGE);

    const bannedJoin = await aliceWs.publish(
      alice.sign(buildGroupJoinRequestTemplate({ groupId: 'open-chat' })),
    );
    expect(bannedJoin[2]).toBe(false);
    expect(bannedJoin[3]).toBe(BANNED_FROM_GROUP_MESSAGE);

    // Admin restores Alice via 9000 (even if admin passes ['admin', 'vip'] roles, 'admin' MUST be stripped!)
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupPutUserTemplate({
              groupId: 'open-chat',
              targetPubkey: alice.pk,
              roles: ['admin', 'Admin', 'vip'],
            }),
          ),
        )
      )[2],
    ).toBe(true);

    // Verify stored roles_json stripped 'admin'
    const memberRow = inst.db
      .prepare('SELECT roles_json FROM nip29_group_members WHERE group_id = ? AND pubkey = ?')
      .get('open-chat', alice.pk) as { roles_json: string } | undefined;
    expect(JSON.parse(memberRow!.roles_json)).toEqual(['vip']);

    // Alice STILL cannot moderate!
    const stillNoMod = await aliceWs.publish(
      alice.sign(buildGroupEditMetadataTemplate({ groupId: 'open-chat', name: 'Owned' })),
    );
    expect(stillNoMod[2]).toBe(false);
    expect(stillNoMod[3]).toBe(ADMIN_ONLY_MODERATION_MESSAGE);

    // Alice IS unbanned and listed in 39002, and can post again!
    const membersEvs = await aliceWs.query('members-open', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['open-chat'],
    });
    expect(parseGroupMembersEvent(membersEvs[0])?.members).toContain(alice.pk);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'open-chat', content: 'Back again!' })),
        )
      )[2],
    ).toBe(true);

    // Now test restricted room: 9001 without ban removes membership without banning; 9001 with ban also bans
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'restricted-chat',
              name: 'Restricted Chat',
              isRestricted: true,
              isClosed: false,
            }),
          ),
        )
      )[2],
    ).toBe(true);

    // Non-member Alice cannot post
    const nonMemberPost = await aliceWs.publish(
      alice.sign(buildGroupChatMessageTemplate({ groupId: 'restricted-chat', content: 'Sneak in' })),
    );
    expect(nonMemberPost[2]).toBe(false);
    expect(nonMemberPost[3]).toBe(MEMBERSHIP_REQUIRED_MESSAGE);

    // Since !isClosed, Alice auto-joins via 9021 -> 39002 updated -> can post
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupJoinRequestTemplate({ groupId: 'restricted-chat', reason: 'first join' })),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'restricted-chat', content: 'Joined!' })),
        )
      )[2],
    ).toBe(true);

    // Remove without ban -> loses membership, cannot post, CAN rejoin via 9021
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupRemoveUserTemplate({ groupId: 'restricted-chat', targetPubkey: alice.pk, ban: false }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'restricted-chat', content: 'Removed' })),
        )
      )[2],
    ).toBe(false);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupJoinRequestTemplate({ groupId: 'restricted-chat', reason: 'rejoin' })),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'restricted-chat', content: 'Rejoined!' })),
        )
      )[2],
    ).toBe(true);

    // Remove WITH ban -> cannot rejoin via 9021 (neither fresh nor replayed!)
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupRemoveUserTemplate({ groupId: 'restricted-chat', targetPubkey: alice.pk, ban: true }),
          ),
        )
      )[2],
    ).toBe(true);
    const rejoinBanned = await aliceWs.publish(
      alice.sign(buildGroupJoinRequestTemplate({ groupId: 'restricted-chat', reason: 'after ban' })),
    );
    expect(rejoinBanned[2]).toBe(false);
    expect(rejoinBanned[3]).toBe(BANNED_FROM_GROUP_MESSAGE);
  });

  it('enforces strict read & live isolation for private, hidden, invites (9009), join requests (9021), leave (9022), and preserves REQ limits', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const bob = createTestUser();
    const carol = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, bob.pk, carol.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const bobWs = await connectAndAuth(inst, bob);
    const carolWs = await connectAndAuth(inst, carol);

    const now = Math.floor(Date.now() / 1000);

    // Carol subscribes to EVERYTHING live (catch-all snoop)
    await carolWs.query('carol-snoop', {
      kinds: [9, 7, 9000, 9001, 9002, 9005, 9007, 9008, 9009, 9021, 9022, 39000, 39001, 39002, 39003],
    });

    // 1. Public room with 2 older messages (Alice joins via 9021 first)
    expect(
      (await adminWs.publish(admin.sign(buildGroupCreateTemplate({ groupId: 'public-room', name: 'Public' }))))[2],
    ).toBe(true);
    expect(
      (await aliceWs.publish(alice.sign(buildGroupJoinRequestTemplate({ groupId: 'public-room' }))))[2],
    ).toBe(true);
    const pubMsg1 = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'public-room', content: 'pub 1', createdAt: now - 30 }),
    );
    const pubMsg2 = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'public-room', content: 'pub 2', createdAt: now - 20 }),
    );
    expect((await aliceWs.publish(pubMsg1))[2]).toBe(true);
    expect((await aliceWs.publish(pubMsg2))[2]).toBe(true);

    // 2. Private (non-hidden) + closed room
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'private-vault',
              name: 'Private Vault',
              isPrivate: true,
              isClosed: true,
              isHidden: false,
            }),
          ),
        )
      )[2],
    ).toBe(true);

    // 3. Hidden + private + closed room
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'stealth-ops',
              name: 'Stealth Ops',
              isPrivate: true,
              isClosed: true,
              isHidden: true,
            }),
          ),
        )
      )[2],
    ).toBe(true);

    // Carol sees 39000 for public-room and private-vault, NEVER stealth-ops!
    const carolDirs = await carolWs.query('carol-dir', { kinds: [NOSTR_KINDS.GROUP_METADATA] });
    const carolDirIds = carolDirs.map((e) => parseGroupMetadataEvent(e)!.groupId).sort();
    expect(carolDirIds).toEqual(['private-vault', 'public-room']);

    // Limit check on 39000: stealth-ops is newest, yet Carol querying limit: 1 gets private-vault!
    const carolDirLimit1 = await carolWs.query('carol-dir-l1', {
      kinds: [NOSTR_KINDS.GROUP_METADATA],
      limit: 1,
    });
    expect(carolDirLimit1).toHaveLength(1);
    expect(parseGroupMetadataEvent(carolDirLimit1[0])?.groupId).not.toBe('stealth-ops');

    // Admin sees ALL 3 groups in 39000
    const adminDirs = await adminWs.query('admin-dir', { kinds: [NOSTR_KINDS.GROUP_METADATA] });
    expect(adminDirs.map((e) => parseGroupMetadataEvent(e)!.groupId).sort()).toEqual([
      'private-vault',
      'public-room',
      'stealth-ops',
    ]);

    // Admin posts 3 NEWER messages in private-vault & stealth-ops
    const privMsg1 = admin.sign(
      buildGroupChatMessageTemplate({ groupId: 'private-vault', content: 'secret 1', createdAt: now - 5 }),
    );
    const privMsg2 = admin.sign(
      buildGroupChatMessageTemplate({ groupId: 'private-vault', content: 'secret 2', createdAt: now - 4 }),
    );
    const stealthMsg = admin.sign(
      buildGroupChatMessageTemplate({ groupId: 'stealth-ops', content: 'stealth 1', createdAt: now - 3 }),
    );
    expect((await adminWs.publish(privMsg1))[2]).toBe(true);
    expect((await adminWs.publish(privMsg2))[2]).toBe(true);
    expect((await adminWs.publish(stealthMsg))[2]).toBe(true);

    // Carol NEVER received private/stealth messages live
    await carolWs.expectNoMessage(
      (m) =>
        m[0] === 'EVENT' &&
        [privMsg1.id, privMsg2.id, stealthMsg.id].includes((m[2] as NostrEvent).id),
    );

    // Carol querying { kinds: [9], limit: 2 } MUST get [pubMsg2, pubMsg1] (private messages MUST NOT eat limit slots!)
    const carolChatLimit2 = await carolWs.query('carol-chat-l2', {
      kinds: [NOSTR_KINDS.GROUP_CHAT_MESSAGE],
      limit: 2,
    });
    expect(carolChatLimit2.map((e) => e.id)).toEqual([pubMsg2.id, pubMsg1.id]);

    // Carol directly querying private-vault or stealth-ops by #h or by event id gets []
    expect(
      await carolWs.query('carol-priv-h', { kinds: [9], '#h': ['private-vault'] }),
    ).toEqual([]);
    expect(
      await carolWs.query('carol-priv-id', { ids: [privMsg1.id, stealthMsg.id] }),
    ).toEqual([]);

    // 4. Invite privacy (9009) & redemption via 9021
    await adminWs.query('admin-invites-live', { kinds: [NOSTR_KINDS.GROUP_CREATE_INVITE] });
    const inviteEv = admin.sign(
      buildGroupCreateInviteTemplate({ groupId: 'private-vault', code: 'SCRUPLE-VIP' }),
    );
    expect((await adminWs.publish(inviteEv))[2]).toBe(true);

    // Admin receives live 9009 and can query it
    const adminLiveInv = await adminWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'admin-invites-live' && (m[2] as NostrEvent).id === inviteEv.id,
    );
    expect((adminLiveInv[2] as NostrEvent).id).toBe(inviteEv.id);
    expect(
      (await adminWs.query('admin-inv-q', { kinds: [NOSTR_KINDS.GROUP_CREATE_INVITE] })).map((e) => e.id),
    ).toEqual([inviteEv.id]);

    // Non-admins (Carol & Alice) NEVER see 9009 via live broadcast OR REQ (by kind or id!)
    await carolWs.expectNoMessage(
      (m) => m[0] === 'EVENT' && (m[2] as NostrEvent).kind === NOSTR_KINDS.GROUP_CREATE_INVITE,
    );
    expect(await carolWs.query('carol-inv-q', { kinds: [NOSTR_KINDS.GROUP_CREATE_INVITE] })).toEqual([]);
    expect(await carolWs.query('carol-inv-id', { ids: [inviteEv.id] })).toEqual([]);

    // 5. Bob submits pending 9021 join request (without code) to closed private-vault
    const bobPendingJoin = bob.sign(
      buildGroupJoinRequestTemplate({ groupId: 'private-vault', reason: 'Please let me in' }),
    );
    expect((await bobWs.publish(bobPendingJoin))[2]).toBe(true);

    // Bob is NOT yet a member (cannot post or read private-vault)
    expect(
      (
        await bobWs.publish(
          bob.sign(buildGroupChatMessageTemplate({ groupId: 'private-vault', content: 'Too early' })),
        )
      )[2],
    ).toBe(false);
    expect(await bobWs.query('bob-priv-before', { kinds: [9], '#h': ['private-vault'] })).toEqual([]);

    // 9021 visibility: visible ONLY to Admin and Bob (requester), NOT Carol or Alice!
    expect(
      (
        await adminWs.query('admin-joins', {
          kinds: [NOSTR_KINDS.GROUP_JOIN_REQUEST],
          '#h': ['private-vault'],
        })
      ).map((e) => e.id),
    ).toEqual([bobPendingJoin.id]);
    expect(
      (
        await bobWs.query('bob-joins', {
          kinds: [NOSTR_KINDS.GROUP_JOIN_REQUEST],
          '#h': ['private-vault'],
        })
      ).map((e) => e.id),
    ).toEqual([bobPendingJoin.id]);
    expect(
      await carolWs.query('carol-joins', {
        kinds: [NOSTR_KINDS.GROUP_JOIN_REQUEST],
        '#h': ['private-vault'],
      }),
    ).toEqual([]);
    expect(
      await aliceWs.query('alice-joins', {
        kinds: [NOSTR_KINDS.GROUP_JOIN_REQUEST],
        '#h': ['private-vault'],
      }),
    ).toEqual([]);
    await carolWs.expectNoMessage(
      (m) => m[0] === 'EVENT' && (m[2] as NostrEvent).id === bobPendingJoin.id,
    );

    // 6. Alice redeems invite code 'SCRUPLE-VIP' via 9021 -> auto-added to members + invite uses incremented!
    const aliceJoinWithCode = alice.sign(
      buildGroupJoinRequestTemplate({ groupId: 'private-vault', code: 'SCRUPLE-VIP' }),
    );
    expect((await aliceWs.publish(aliceJoinWithCode))[2]).toBe(true);

    const inviteRow = inst.db
      .prepare('SELECT uses FROM nip29_group_invites WHERE group_id = ? AND code = ?')
      .get('private-vault', 'SCRUPLE-VIP') as { uses: number } | undefined;
    expect(Number(inviteRow?.uses)).toBe(1);

    // Alice is now in 39002, can read private-vault messages, AND can post & react!
    const vaultMembers = await aliceWs.query('vault-members', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['private-vault'],
    });
    expect(parseGroupMembersEvent(vaultMembers[0])?.members).toContain(alice.pk);
    const aliceReadVault = await aliceWs.query('alice-vault-msgs', {
      kinds: [9],
      '#h': ['private-vault'],
    });
    expect(aliceReadVault.map((e) => e.id)).toEqual([privMsg2.id, privMsg1.id]);
    const aliceVaultMsg = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'private-vault', content: 'Made it in!' }),
    );
    expect((await aliceWs.publish(aliceVaultMsg))[2]).toBe(true);

    // 7. Alice leaves via 9022 -> removed from 39002, loses read & write access to private-vault
    const aliceLeave = alice.sign(
      buildGroupLeaveRequestTemplate({ groupId: 'private-vault', reason: 'bye' }),
    );
    expect((await aliceWs.publish(aliceLeave))[2]).toBe(true);

    const vaultMembersAfter = await adminWs.query('vault-members-after', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['private-vault'],
    });
    expect(parseGroupMembersEvent(vaultMembersAfter[0])?.members).not.toContain(alice.pk);
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupChatMessageTemplate({ groupId: 'private-vault', content: 'After leaving' })),
        )
      )[2],
    ).toBe(false);
    expect(await aliceWs.query('alice-vault-after', { kinds: [9], '#h': ['private-vault'] })).toEqual([]);

    // Admin sending 9022 stays a member
    expect(
      (await adminWs.publish(admin.sign(buildGroupLeaveRequestTemplate({ groupId: 'private-vault' }))))[2],
    ).toBe(true);
    const vaultMembersAdminStay = await adminWs.query('vault-members-admin', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['private-vault'],
    });
    expect(parseGroupMembersEvent(vaultMembersAdminStay[0])?.members).toContain(admin.pk);
  });

  it('deletes groups cleanly with 9008 (notifying prior private members only) and cleanly re-creates via 9007', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const carol = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, carol.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const carolWs = await connectAndAuth(inst, carol);

    // Create private + hidden room and add Alice
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'ephemeral-room',
              name: 'Ephemeral Room',
              isPrivate: true,
              isHidden: true,
            }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupPutUserTemplate({ groupId: 'ephemeral-room', targetPubkey: alice.pk })),
        )
      )[2],
    ).toBe(true);

    const msg = alice.sign(
      buildGroupChatMessageTemplate({ groupId: 'ephemeral-room', content: 'Temporary secret' }),
    );
    expect((await aliceWs.publish(msg))[2]).toBe(true);

    // Both Alice (member) and Carol (non-member) subscribe to 9008
    await aliceWs.query('alice-del-sub', { kinds: [NOSTR_KINDS.GROUP_DELETE] });
    await carolWs.query('carol-del-sub', { kinds: [NOSTR_KINDS.GROUP_DELETE] });

    // Admin deletes the group via 9008
    const delGroupEv = admin.sign(
      buildGroupDeleteTemplate({ groupId: 'ephemeral-room', reason: 'archived' }),
    );
    expect((await adminWs.publish(delGroupEv))[2]).toBe(true);

    // Alice (prior member) receives live 9008; Carol (non-member) does NOT!
    const aliceDelFrame = await aliceWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'alice-del-sub',
    );
    expect((aliceDelFrame[2] as NostrEvent).id).toBe(delGroupEv.id);
    await carolWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'carol-del-sub');

    // 39000–39003 and messages are removed from events; child tables cleared
    expect(
      await adminWs.query('check-meta-gone', {
        kinds: [39000, 39001, 39002, 39003],
        '#d': ['ephemeral-room'],
      }),
    ).toEqual([]);
    expect(
      await adminWs.query('check-msgs-gone', { kinds: [9], '#h': ['ephemeral-room'] }),
    ).toEqual([]);
    expect(
      (
        inst.db
          .prepare('SELECT COUNT(*) AS c FROM nip29_group_members WHERE group_id = ?')
          .get('ephemeral-room') as { c: number }
      ).c,
    ).toBe(0);

    // Posting to deleted group is rejected
    const postDeletedOk = await aliceWs.publish(
      alice.sign(buildGroupChatMessageTemplate({ groupId: 'ephemeral-room', content: 'Too late' })),
    );
    expect(postDeletedOk[2]).toBe(false);
    expect(postDeletedOk[3]).toBe(GROUP_NOT_FOUND_MESSAGE);

    // Re-creating the deleted group succeeds cleanly with deleted_at = NULL and fresh 39000 created_at > delGroupEv.created_at
    const recreateEv = admin.sign(
      buildGroupCreateTemplate({
        groupId: 'ephemeral-room',
        name: 'Reborn Room',
        isPrivate: false,
        isHidden: false,
      }),
    );
    expect((await adminWs.publish(recreateEv))[2]).toBe(true);

    const rebornMetas = await carolWs.query('reborn-meta', {
      kinds: [NOSTR_KINDS.GROUP_METADATA],
      '#d': ['ephemeral-room'],
    });
    expect(rebornMetas).toHaveLength(1);
    const parsedReborn = parseGroupMetadataEvent(rebornMetas[0]);
    expect(parsedReborn?.name).toBe('Reborn Room');
    expect(parsedReborn?.isPrivate).toBe(false);
    expect(parsedReborn?.isHidden).toBe(false);
    expect(rebornMetas[0].created_at).toBeGreaterThan(delGroupEv.created_at);

    // Stale member Alice was NOT carried over — only admin is seeded on recreation
    const rebornMembers = await carolWs.query('reborn-members', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['ephemeral-room'],
    });
    expect(parseGroupMembersEvent(rebornMembers[0])?.members).toEqual([admin.pk]);
  });

  it('respects SQLiteWhitelistStore live checks on NIP-29 events too', async () => {
    const admin = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [],
    });
    const whitelist = inst.relayModule.whitelistStore as SQLiteWhitelistStore;
    const adminWs = await connectAndAuth(inst, admin);

    const createEv = admin.sign(buildGroupCreateTemplate({ groupId: 'gated', name: 'Gated' }));
    const blocked = await adminWs.publish(createEv);
    expect(blocked[2]).toBe(false);
    expect(blocked[3]).toMatch(/^restricted:/);

    whitelist.addPubkey(admin.pk);
    const allowed = await adminWs.publish(createEv);
    expect(allowed[2]).toBe(true);
  });

  it('rejects multi-h-tag bypasses on kind 9, kind 7, moderation (9000–9009), and 9021/9022 events and validates all h tags on read', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const now = Math.floor(Date.now() / 1000);

    // Create an open room ('random'), a room Alice is banned from ('general'), and a private room ('secret')
    expect((await adminWs.publish(admin.sign(buildGroupCreateTemplate({ groupId: 'random', name: 'Random' }))))[2]).toBe(true);
    expect((await adminWs.publish(admin.sign(buildGroupCreateTemplate({ groupId: 'general', name: 'General' }))))[2]).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({ groupId: 'secret', name: 'Secret', isPrivate: true, isClosed: true }),
          ),
        )
      )[2],
    ).toBe(true);

    // Ban Alice from 'general'
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupRemoveUserTemplate({ groupId: 'general', targetPubkey: alice.pk, ban: true })),
        )
      )[2],
    ).toBe(true);

    const adminGeneralMsg = admin.sign(
      buildGroupChatMessageTemplate({ groupId: 'general', content: 'Welcome' }),
    );
    expect((await adminWs.publish(adminGeneralMsg))[2]).toBe(true);

    // 1. Multi-h kind: 7 reaction attempting to bypass ban on 'general' using ['h', 'random'], ['h', 'general']
    const multiHReaction = alice.sign({
      kind: NOSTR_KINDS.REACTION,
      created_at: now,
      tags: [
        ['-'],
        ['h', 'random'],
        ['h', 'general'],
        ['e', adminGeneralMsg.id, ''],
        ['p', admin.pk],
        ['k', '9'],
      ],
      content: '💀',
    });
    const rxnRes = await aliceWs.publish(multiHReaction);
    expect(rxnRes[2]).toBe(false);
    expect(rxnRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    // 2. Multi-h kind: 9 message attempting to bypass private room isolation
    const multiHMessage = alice.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'secret']],
      content: 'Sneaking into secret room',
    });
    const msgRes = await aliceWs.publish(multiHMessage);
    expect(msgRes[2]).toBe(false);
    expect(msgRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    // 3. Multi-h 9021 / 9022 user actions rejected
    const multiHJoin = alice.sign({
      kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'secret']],
      content: '',
    });
    const joinRes = await aliceWs.publish(multiHJoin);
    expect(joinRes[2]).toBe(false);
    expect(joinRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    const multiHLeave = alice.sign({
      kind: NOSTR_KINDS.GROUP_LEAVE_REQUEST,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'secret']],
      content: '',
    });
    const leaveRes = await aliceWs.publish(multiHLeave);
    expect(leaveRes[2]).toBe(false);
    expect(leaveRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    // 4. Multi-h moderation event by admin rejected too
    const multiHMod = admin.sign({
      kind: NOSTR_KINDS.GROUP_EDIT_METADATA,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'general'], ['name', 'Ambiguous']],
      content: '',
    });
    const modRes = await adminWs.publish(multiHMod);
    expect(modRes[2]).toBe(false);
    expect(modRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    // 4b. Multi-h on ANY other client-published kind (e.g., kind 1 text note) rejected too
    const multiHText = alice.sign({
      kind: NOSTR_KINDS.TEXT_NOTE,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'general']],
      content: 'multi-h note',
    });
    const textRes = await aliceWs.publish(multiHText);
    expect(textRes[2]).toBe(false);
    expect(textRes[3]).toBe(MULTIPLE_H_TAGS_MESSAGE);

    // 5. Defense-in-depth: canReceiveEvent checks ALL h tags even if a multi-h event existed in storage
    const syntheticMultiH = admin.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['-'], ['h', 'random'], ['h', 'secret']],
      content: 'legacy multi-h',
    });
    expect(inst.relayModule.nip29.canReceiveEvent(syntheticMultiH, new Set([alice.pk]))).toBe(false);
    expect(inst.relayModule.nip29.canReceiveEvent(syntheticMultiH, new Set([admin.pk]))).toBe(true);
  });

  it('delivers hidden group 39000/39001/39002/39003 live to newly admitted members via 9021 invite redemption or 9000 put-user without leaking to non-members', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const bob = createTestUser();
    const carol = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, bob.pk, carol.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const bobWs = await connectAndAuth(inst, bob);
    const carolWs = await connectAndAuth(inst, carol);

    // Create a hidden + private + closed group + invite code
    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'secret-vault',
              name: 'Secret Vault',
              about: 'Hidden invite-only room',
              isPrivate: true,
              isClosed: true,
              isHidden: true,
            }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupCreateInviteTemplate({ groupId: 'secret-vault', code: 'VAULT-2027' })),
        )
      )[2],
    ).toBe(true);

    // Alice, Bob, and Carol all subscribe to directory metadata (39000–39003) -> none see secret-vault initially
    expect(await aliceWs.query('alice-dir', { kinds: [39000, 39001, 39002, 39003] })).toEqual([]);
    expect(await bobWs.query('bob-dir', { kinds: [39000, 39001, 39002, 39003] })).toEqual([]);
    expect(await carolWs.query('carol-dir', { kinds: [39000, 39001, 39002, 39003] })).toEqual([]);

    // 1. Alice redeems invite code via 9021 -> immediately receives 39000, 39001, 39002, 39003 live!
    expect(
      (
        await aliceWs.publish(
          alice.sign(buildGroupJoinRequestTemplate({ groupId: 'secret-vault', code: 'VAULT-2027' })),
        )
      )[2],
    ).toBe(true);

    const aliceReceived: NostrEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      const frame = await aliceWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'alice-dir');
      aliceReceived.push(frame[2] as NostrEvent);
    }
    expect(aliceReceived.map((e) => e.kind).sort((a, b) => a - b)).toEqual([39000, 39001, 39002, 39003]);
    expect(parseGroupMetadataEvent(aliceReceived.find((e) => e.kind === 39000)!)?.name).toBe('Secret Vault');
    expect(parseGroupMembersEvent(aliceReceived.find((e) => e.kind === 39002)!)?.members).toContain(alice.pk);

    // Carol (still non-member) received NOTHING
    await carolWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'carol-dir');

    // 2. Admin adds Bob via 9000 put-user -> Bob immediately receives 39000, 39001, 39002, 39003 live!
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupPutUserTemplate({ groupId: 'secret-vault', targetPubkey: bob.pk })),
        )
      )[2],
    ).toBe(true);

    const bobReceived: NostrEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      const frame = await bobWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'bob-dir');
      bobReceived.push(frame[2] as NostrEvent);
    }
    expect(bobReceived.map((e) => e.kind).sort((a, b) => a - b)).toEqual([39000, 39001, 39002, 39003]);
    expect(parseGroupMetadataEvent(bobReceived.find((e) => e.kind === 39000)!)?.name).toBe('Secret Vault');
    expect(parseGroupMembersEvent(bobReceived.find((e) => e.kind === 39002)!)?.members).toContain(bob.pk);

    // Carol STILL received NOTHING
    await carolWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'carol-dir');
  });

  it('delivers live 9001/9022 and updated 39002 (without onboarding) to removed or leaving members of private/hidden rooms while blocking non-members', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const bob = createTestUser();
    const carol = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, bob.pk, carol.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const bobWs = await connectAndAuth(inst, bob);
    const carolWs = await connectAndAuth(inst, carol);

    expect(
      (
        await adminWs.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'inner-circle',
              name: 'Inner Circle',
              isPrivate: true,
              isClosed: true,
              isHidden: true,
            }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupPutUserTemplate({ groupId: 'inner-circle', targetPubkey: alice.pk })),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupPutUserTemplate({ groupId: 'inner-circle', targetPubkey: bob.pk })),
        )
      )[2],
    ).toBe(true);

    const watchFilter = { kinds: [39000, 39001, 39002, 39003, 9001, 9022] };
    await aliceWs.query('alice-watch', watchFilter);
    await bobWs.query('bob-watch', watchFilter);
    await carolWs.query('carol-watch', watchFilter);

    // 1. Admin removes/bans Alice via 9001 -> Alice receives live 9001 + updated 39002 (NO 39000/39001/39003 onboarding!)
    const removeAliceEv = admin.sign(
      buildGroupRemoveUserTemplate({
        groupId: 'inner-circle',
        targetPubkey: alice.pk,
        ban: true,
        reason: 'revoked',
      }),
    );
    expect((await adminWs.publish(removeAliceEv))[2]).toBe(true);

    const aliceLive: NostrEvent[] = [];
    for (let i = 0; i < 2; i += 1) {
      const frame = await aliceWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'alice-watch');
      aliceLive.push(frame[2] as NostrEvent);
    }
    expect(aliceLive.map((e) => e.kind).sort((a, b) => a - b)).toEqual([9001, 39002]);
    expect(parseGroupMembersEvent(aliceLive.find((e) => e.kind === 39002)!)?.members).not.toContain(
      alice.pk,
    );
    // Ensure NO stray 39000/39001/39003 onboarding events were sent to removed Alice
    await aliceWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'alice-watch');
    // Non-member Carol received nothing
    await carolWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'carol-watch');
    // Subsequent REQ by removed Alice returns empty
    expect(
      await aliceWs.query('alice-after-remove', {
        kinds: [39000, 39002, 9001],
        '#d': ['inner-circle'],
      }),
    ).toEqual([]);

    // Drain Bob's live notifications from Alice's removal before testing Bob's leave
    for (let i = 0; i < 2; i += 1) {
      await bobWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'bob-watch');
    }

    // 2. Bob leaves hidden/private room via 9022 -> Bob receives live 9022 + updated 39002
    const bobLeaveEv = bob.sign(
      buildGroupLeaveRequestTemplate({ groupId: 'inner-circle', reason: 'stepping out' }),
    );
    expect((await bobWs.publish(bobLeaveEv))[2]).toBe(true);

    const bobLive: NostrEvent[] = [];
    for (let i = 0; i < 2; i += 1) {
      const frame = await bobWs.nextMessage((m) => m[0] === 'EVENT' && m[1] === 'bob-watch');
      bobLive.push(frame[2] as NostrEvent);
    }
    expect(bobLive.map((e) => e.kind).sort((a, b) => a - b)).toEqual([9022, 39002]);
    expect(parseGroupMembersEvent(bobLive.find((e) => e.kind === 39002)!)?.members).not.toContain(
      bob.pk,
    );
    await carolWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'carol-watch');

    // 3. Non-member Carol sending fake 9022 does NOT receive 39002 member roster of hidden room
    const carolFakeLeave = carol.sign(buildGroupLeaveRequestTemplate({ groupId: 'inner-circle' }));
    expect((await carolWs.publish(carolFakeLeave))[2]).toBe(true);
    const carolOwnLeave = await carolWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'carol-watch',
    );
    expect((carolOwnLeave[2] as NostrEvent).id).toBe(carolFakeLeave.id);
    await carolWs.expectNoMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'carol-watch' && (m[2] as NostrEvent).kind === 39002,
    );
  });

  it('re-signs 39000/39001/39002/39003 and purges stale old-signer metadata when RELAY_SECRET_KEY rotates', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'scruple-nip29-rotate-'));
    tempDirs.push(tmpDir);
    const dbPath = join(tmpDir, 'relay.sqlite');

    const admin = createTestUser();
    const alice = createTestUser();
    const sk1 = generateSecretKey();
    const pk1 = getPublicKey(sk1);
    const sk2 = generateSecretKey();
    const pk2 = getPublicKey(sk2);

    // Boot #1 with sk1: create room and add Alice
    const inst1 = await bootRelay({
      databasePath: dbPath,
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
      relaySecretKey: sk1,
    });
    const adminWs1 = await connectAndAuth(inst1, admin);
    expect(
      (
        await adminWs1.publish(
          admin.sign(
            buildGroupCreateTemplate({
              groupId: 'rotated-room',
              name: 'Rotated Room',
              about: 'Survives key rotation',
            }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs1.publish(
          admin.sign(buildGroupPutUserTemplate({ groupId: 'rotated-room', targetPubkey: alice.pk })),
        )
      )[2],
    ).toBe(true);

    const beforeMeta = await adminWs1.query('before-rotate', {
      kinds: [39000, 39001, 39002, 39003],
      '#d': ['rotated-room'],
    });
    expect(beforeMeta).toHaveLength(4);
    expect(beforeMeta.every((e) => e.pubkey === pk1)).toBe(true);
    const prevTsByKind = new Map(beforeMeta.map((e) => [e.kind, e.created_at]));

    await adminWs1.close();
    await inst1.close();
    const idx1 = instances.indexOf(inst1);
    if (idx1 >= 0) instances.splice(idx1, 1);

    // Boot #2 with rotated sk2 against the SAME SQLite DB
    const inst2 = await bootRelay({
      databasePath: dbPath,
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
      relaySecretKey: sk2,
    });
    const adminWs2 = await connectAndAuth(inst2, admin);

    const afterMeta = await adminWs2.query('after-rotate', {
      kinds: [39000, 39001, 39002, 39003],
      '#d': ['rotated-room'],
    });
    // Exactly 4 events, all signed by new relay key pk2, zero stale pk1 events!
    expect(afterMeta).toHaveLength(4);
    expect(afterMeta.map((e) => e.kind).sort((a, b) => a - b)).toEqual([39000, 39001, 39002, 39003]);
    for (const ev of afterMeta) {
      expect(ev.pubkey).toBe(pk2);
      expect(verifyEventSignature(ev)).toBe(true);
      expect(ev.created_at).toBeGreaterThanOrEqual((prevTsByKind.get(ev.kind) ?? 0) + 1);
    }
    expect(parseGroupMetadataEvent(afterMeta.find((e) => e.kind === 39000)!)?.name).toBe(
      'Rotated Room',
    );
    expect(parseGroupAdminsEvent(afterMeta.find((e) => e.kind === 39001)!)?.admins.map((a) => a.pubkey)).toEqual([
      admin.pk,
    ]);
    expect(parseGroupMembersEvent(afterMeta.find((e) => e.kind === 39002)!)?.members).toEqual(
      expect.arrayContaining([admin.pk, alice.pk]),
    );
    expect(parseGroupRolesEvent(afterMeta.find((e) => e.kind === 39003)!)?.roles.length).toBeGreaterThan(0);
  });

  it('rejects kind 9005 delete-event targeting NIP-29 moderation (9000–9009) or metadata (39000–39003) events', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupCreateTemplate({ groupId: 'audit-room', name: 'Audit Room' })),
        )
      )[2],
    ).toBe(true);

    const banEv = admin.sign(
      buildGroupRemoveUserTemplate({ groupId: 'audit-room', targetPubkey: alice.pk, ban: true }),
    );
    expect((await adminWs.publish(banEv))[2]).toBe(true);

    const inviteEv = admin.sign(
      buildGroupCreateInviteTemplate({ groupId: 'audit-room', code: 'KEEP-ME' }),
    );
    expect((await adminWs.publish(inviteEv))[2]).toBe(true);

    const metaEvs = await adminWs.query('audit-meta', {
      kinds: [NOSTR_KINDS.GROUP_METADATA],
      '#d': ['audit-room'],
    });
    expect(metaEvs).toHaveLength(1);

    // Attempting 9005 on 9001 (ban), 9009 (invite), or 39000 (metadata) MUST be rejected
    for (const protectedTargetId of [banEv.id, inviteEv.id, metaEvs[0].id]) {
      const delRes = await adminWs.publish(
        admin.sign(
          buildGroupDeleteEventTemplate({
            groupId: 'audit-room',
            targetEventId: protectedTargetId,
          }),
        ),
      );
      expect(delRes[2]).toBe(false);
      expect(delRes[3]).toBe(CANNOT_DELETE_MODERATION_EVENT_MESSAGE);
    }

    // All three events remain intact in the relay store
    expect(
      (await adminWs.query('verify-intact', { ids: [banEv.id, inviteEv.id, metaEvs[0].id] })).map(
        (e) => e.id,
      ),
    ).toEqual(expect.arrayContaining([banEv.id, inviteEv.id, metaEvs[0].id]));
  });

  it('does not re-emit 39002 on duplicate 9021 join requests in an open group', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);

    expect(
      (
        await adminWs.publish(
          admin.sign(buildGroupCreateTemplate({ groupId: 'open-lobby', name: 'Open Lobby' })),
        )
      )[2],
    ).toBe(true);

    await adminWs.query('watch-members', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['open-lobby'],
    });

    // First join emits updated 39002
    const join1 = alice.sign(
      buildGroupJoinRequestTemplate({ groupId: 'open-lobby', reason: 'first join' }),
    );
    expect((await aliceWs.publish(join1))[2]).toBe(true);
    const firstMembersFrame = await adminWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'watch-members',
    );
    expect(parseGroupMembersEvent(firstMembersFrame[2] as NostrEvent)?.members).toContain(alice.pk);

    // Second distinct 9021 join from already-member Alice succeeds without re-emitting 39002
    const join2 = alice.sign(
      buildGroupJoinRequestTemplate({ groupId: 'open-lobby', reason: 'duplicate join' }),
    );
    expect((await aliceWs.publish(join2))[2]).toBe(true);
    await adminWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'watch-members');
  });

  it('tracks live online authenticated whitelisted members via relay-signed kind 29029 presence and blocks client forgery', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const unpaid = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);

    // 1. Initial REQ for kind 29029 returns relay-signed snapshot containing [admin.pk]
    const initialPresence = await adminWs.query('presence-sub', {
      kinds: [NOSTR_KINDS.RELAY_PRESENCE],
    });
    expect(initialPresence).toHaveLength(1);
    expect(initialPresence[0].pubkey).toBe(inst.relayModule.relayPubkey);
    expect(verifyEventSignature(initialPresence[0])).toBe(true);
    expect(
      initialPresence[0].tags.filter((t) => t[0] === 'p').map((t) => t[1]),
    ).toEqual([admin.pk]);

    // 2. Unpaid (non-whitelisted) user authenticating does NOT appear in online list
    const unpaidWs = await connectAndAuth(inst, unpaid);
    await adminWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'presence-sub');

    // 3. Whitelisted Alice connects & authenticates -> live presence broadcasts [admin.pk, alice.pk]
    const aliceWs = await connectAndAuth(inst, alice);
    const joinFrame = await adminWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'presence-sub',
    );
    const joinEv = joinFrame[2] as NostrEvent;
    expect(joinEv.pubkey).toBe(inst.relayModule.relayPubkey);
    expect(joinEv.tags.filter((t) => t[0] === 'p').map((t) => t[1]).sort()).toEqual(
      [admin.pk, alice.pk].sort(),
    );

    // 4. Opening a second tab for Alice deduplicates -> NO redundant presence broadcast
    const aliceTab2 = await connectAndAuth(inst, alice);
    await adminWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'presence-sub');

    // Closing 1 of Alice's 2 tabs keeps Alice online -> NO presence broadcast
    await aliceTab2.close();
    await adminWs.expectNoMessage((m) => m[0] === 'EVENT' && m[1] === 'presence-sub');

    // Closing Alice's last tab removes Alice -> live presence broadcasts [admin.pk]
    await aliceWs.close();
    const leaveFrame = await adminWs.nextMessage(
      (m) => m[0] === 'EVENT' && m[1] === 'presence-sub',
    );
    expect(
      (leaveFrame[2] as NostrEvent).tags.filter((t) => t[0] === 'p').map((t) => t[1]),
    ).toEqual([admin.pk]);

    // 5. Client attempting to publish/forge kind 29029 is strictly rejected
    const forgedPresence = admin.sign({
      kind: NOSTR_KINDS.RELAY_PRESENCE,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['-'], ['p', admin.pk]],
      content: '',
    });
    const forgedRes = await adminWs.publish(forgedPresence);
    expect(forgedRes[2]).toBe(false);
    expect(forgedRes[3]).toBe(FORGED_PRESENCE_EVENT_MESSAGE);

    await unpaidWs.close();
  });

  it('skips NIP-70 ["-"] requirement for NIP-29 chatroom events while still enforcing NIP-42 auth, 5,000-grain whitelist, and forum NIP-70', async () => {
    const admin = createTestUser();
    const alice = createTestUser();
    const bob = createTestUser();
    const unpaid = createTestUser();
    const inst = await bootRelay({
      adminPubkeys: [admin.pk],
      seedPubkeys: [admin.pk, alice.pk, bob.pk],
    });

    const adminWs = await connectAndAuth(inst, admin);
    const aliceWs = await connectAndAuth(inst, alice);
    const unpaidWs = await connectAndAuth(inst, unpaid);
    const { client: unauthedWs } = await WsTestClient.connect(inst.url);
    openClients.push(unauthedWs);

    const now = Math.floor(Date.now() / 1000);

    // 1. Admin creates, edits, invites, manages users, deletes message, and deletes room WITHOUT ["-"]
    const createNoDash = admin.sign({
      kind: NOSTR_KINDS.GROUP_CREATE,
      created_at: now,
      tags: [['h', 'spec-room'], ['name', 'Spec Room']],
      content: '',
    });
    expect(hasProtectedTag(createNoDash)).toBe(false);
    expect((await adminWs.publish(createNoDash))[2]).toBe(true);

    // Relay-signed 39000–39003 also omit ["-"]
    const relayMeta = await adminWs.query('check-meta-no-dash', {
      kinds: [39000, 39001, 39002, 39003],
      '#d': ['spec-room'],
    });
    expect(relayMeta).toHaveLength(4);
    for (const ev of relayMeta) {
      expect(hasProtectedTag(ev)).toBe(false);
    }

    const editNoDash = admin.sign({
      kind: NOSTR_KINDS.GROUP_EDIT_METADATA,
      created_at: now,
      tags: [['h', 'spec-room'], ['about', 'Pure NIP-29']],
      content: '',
    });
    expect((await adminWs.publish(editNoDash))[2]).toBe(true);

    const inviteNoDash = admin.sign({
      kind: NOSTR_KINDS.GROUP_CREATE_INVITE,
      created_at: now,
      tags: [['h', 'spec-room'], ['code', 'OPEN-SPEC']],
      content: '',
    });
    expect((await adminWs.publish(inviteNoDash))[2]).toBe(true);

    // 2. Unauthenticated connection CANNOT publish unprotected NIP-29 events
    const unauthedJoin = alice.sign({
      kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
      created_at: now,
      tags: [['h', 'spec-room']],
      content: '',
    });
    const unauthedRes = await unauthedWs.publish(unauthedJoin);
    expect(unauthedRes[2]).toBe(false);
    expect(unauthedRes[3]).toBe(EVENT_AUTH_REQUIRED_MESSAGE);

    // 3. Authenticated but unpaid (non-whitelisted) user CANNOT publish unprotected NIP-29 events
    for (const unpaidEvent of [
      unpaid.sign({
        kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
        created_at: now,
        tags: [['h', 'spec-room']],
        content: '',
      }),
      unpaid.sign({
        kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
        created_at: now,
        tags: [['h', 'spec-room']],
        content: 'Unpaid chat message',
      }),
      unpaid.sign({
        kind: NOSTR_KINDS.REACTION,
        created_at: now,
        tags: [['h', 'spec-room'], ['e', createNoDash.id]],
        content: '🔥',
      }),
      unpaid.sign({
        kind: NOSTR_KINDS.GROUP_CREATE,
        created_at: now,
        tags: [['h', 'unpaid-room']],
        content: '',
      }),
    ]) {
      const unpaidRes = await unpaidWs.publish(unpaidEvent);
      expect(unpaidRes[2]).toBe(false);
      expect(unpaidRes[3]).toBe(WHITELIST_REQUIRED_MESSAGE);
    }

    // 4. Paid + authed Alice joins, sends kind:9 (without AND with ["-"]), reacts (kind:7 with h), and deletes own kind:9 & kind:7 via kind:5 without ["-"]
    const aliceJoin = alice.sign({
      kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
      created_at: now,
      tags: [['h', 'spec-room']],
      content: '',
    });
    expect((await aliceWs.publish(aliceJoin))[2]).toBe(true);

    const aliceMsgNoDash = alice.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['h', 'spec-room']],
      content: 'Hello from standard NIP-29 client!',
    });
    expect(hasProtectedTag(aliceMsgNoDash)).toBe(false);
    expect((await aliceWs.publish(aliceMsgNoDash))[2]).toBe(true);

    // Backward compatibility: NIP-29 event WITH ["-"] is also still accepted
    const aliceMsgWithDash = alice.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['-'], ['h', 'spec-room']],
      content: 'Hello with legacy dash tag!',
    });
    expect((await aliceWs.publish(aliceMsgWithDash))[2]).toBe(true);

    const aliceReactNoDash = alice.sign({
      kind: NOSTR_KINDS.REACTION,
      created_at: now,
      tags: [['h', 'spec-room'], ['e', aliceMsgNoDash.id], ['p', alice.pk], ['k', '9']],
      content: '⚡',
    });
    expect((await aliceWs.publish(aliceReactNoDash))[2]).toBe(true);

    // Alice deletes her own group reaction and chat message via NIP-09 kind:5 WITHOUT ["-"]
    const delReactNoDash = alice.sign({
      kind: NOSTR_KINDS.DELETION,
      created_at: now,
      tags: [['e', aliceReactNoDash.id], ['k', '7']],
      content: '',
    });
    expect((await aliceWs.publish(delReactNoDash))[2]).toBe(true);

    const delMsgNoDash = alice.sign({
      kind: NOSTR_KINDS.DELETION,
      created_at: now,
      tags: [['e', aliceMsgNoDash.id]],
      content: '',
    });
    expect((await aliceWs.publish(delMsgNoDash))[2]).toBe(true);

    expect(
      await aliceWs.query('verify-deleted', { ids: [aliceMsgNoDash.id, aliceReactNoDash.id] }),
    ).toEqual([]);

    // 5. Author impersonation & multi-auth unpaid author STILL rejected on unprotected NIP-29 events
    const bobMsgNoDash = bob.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['h', 'spec-room']],
      content: 'Bob authored this',
    });
    const impersonationRes = await aliceWs.publish(bobMsgNoDash);
    expect(impersonationRes[2]).toBe(false);
    expect(impersonationRes[3]).toBe(PROTECTED_AUTHOR_MISMATCH_MESSAGE);

    // Multi-auth edge case: Alice's connection also authenticates unpaid user, then tries publishing unpaid's kind:9
    const { client: dualWs, challenge: dualChallenge } = await WsTestClient.connect(inst.url);
    openClients.push(dualWs);
    expect((await dualWs.authenticate(alice, inst.url, dualChallenge))[2]).toBe(true);
    expect((await dualWs.authenticate(unpaid, inst.url, dualChallenge))[2]).toBe(true);
    const unpaidOnDual = unpaid.sign({
      kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      created_at: now,
      tags: [['h', 'spec-room']],
      content: 'Sneaking unpaid author on dual-authed socket',
    });
    const dualRes = await dualWs.publish(unpaidOnDual);
    expect(dualRes[2]).toBe(false);
    expect(dualRes[3]).toBe(PROTECTED_AUTHOR_NOT_WHITELISTED_MESSAGE);

    // Non-admin Alice still blocked on unprotected moderation
    const nonAdminModNoDash = alice.sign({
      kind: NOSTR_KINDS.GROUP_CREATE,
      created_at: now,
      tags: [['h', 'rogue-room']],
      content: '',
    });
    const nonAdminRes = await aliceWs.publish(nonAdminModNoDash);
    expect(nonAdminRes[2]).toBe(false);
    expect(nonAdminRes[3]).toBe(ADMIN_ONLY_MODERATION_MESSAGE);

    // 6. Non-chatroom forum events STILL strictly require NIP-70 ["-"]
    const forumTopicNoDash = alice.sign({
      kind: NOSTR_KINDS.FORUM_TOPIC,
      created_at: now,
      tags: [['title', 'Unprotected topic'], ['t', 'general-discussion']],
      content: 'Must fail without dash',
    });
    const forumTopicRes = await aliceWs.publish(forumTopicNoDash);
    expect(forumTopicRes[2]).toBe(false);
    expect(forumTopicRes[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    const forumReplyNoDash = alice.sign({
      kind: NOSTR_KINDS.FORUM_REPLY,
      created_at: now,
      tags: [['h', 'spec-room']], // even attaching an h tag cannot bypass NIP-70 for kind 1111
      content: 'Must fail without dash',
    });
    const forumReplyRes = await aliceWs.publish(forumReplyNoDash);
    expect(forumReplyRes[2]).toBe(false);
    expect(forumReplyRes[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    const forumReactionNoDash = alice.sign({
      kind: NOSTR_KINDS.REACTION,
      created_at: now,
      tags: [['e', 'a'.repeat(64)], ['k', '11']],
      content: '👍',
    });
    const forumReactRes = await aliceWs.publish(forumReactionNoDash);
    expect(forumReactRes[2]).toBe(false);
    expect(forumReactRes[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    // Bogus h tag on kind:7 without ["-"] cannot sneak into relay (rejected by NIP-29)
    const bogusHReact = alice.sign({
      kind: NOSTR_KINDS.REACTION,
      created_at: now,
      tags: [['h', ''], ['e', 'a'.repeat(64)]],
      content: '👍',
    });
    const bogusHRes = await aliceWs.publish(bogusHReact);
    expect(bogusHRes[2]).toBe(false);
    expect(bogusHRes[3]).toBe(GROUP_ID_INVALID_MESSAGE);

    // Unprotected kind:5 targeting a real forum topic (even with spoofed ["h", "spec-room"] and bundled chat msg) is rejected
    const realForumTopic = alice.sign(
      buildTopicTemplate({
        title: 'Protected forum post',
        categorySlug: 'general-discussion',
        content: 'Protected body',
      }),
    );
    expect((await aliceWs.publish(realForumTopic))[2]).toBe(true);

    const spoofedForumDel = alice.sign({
      kind: NOSTR_KINDS.DELETION,
      created_at: now,
      tags: [['h', 'spec-room'], ['e', aliceMsgWithDash.id], ['e', realForumTopic.id]],
      content: '',
    });
    const spoofedDelRes = await aliceWs.publish(spoofedForumDel);
    expect(spoofedDelRes[2]).toBe(false);
    expect(spoofedDelRes[3]).toBe(PROTECTED_TAG_REQUIRED_MESSAGE);

    // 7. Remaining unprotected NIP-29 admin & member lifecycle kinds (9000, 9005, 9001, 9022, 9008) succeed
    expect(
      (
        await adminWs.publish(
          admin.sign({
            kind: NOSTR_KINDS.GROUP_PUT_USER,
            created_at: now,
            tags: [['h', 'spec-room'], ['p', bob.pk]],
            content: '',
          }),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign({
            kind: NOSTR_KINDS.GROUP_DELETE_EVENT,
            created_at: now,
            tags: [['h', 'spec-room'], ['e', aliceMsgWithDash.id]],
            content: '',
          }),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign({
            kind: NOSTR_KINDS.GROUP_REMOVE_USER,
            created_at: now,
            tags: [['h', 'spec-room'], ['p', bob.pk]],
            content: '',
          }),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await aliceWs.publish(
          alice.sign({
            kind: NOSTR_KINDS.GROUP_LEAVE_REQUEST,
            created_at: now,
            tags: [['h', 'spec-room']],
            content: '',
          }),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await adminWs.publish(
          admin.sign({
            kind: NOSTR_KINDS.GROUP_DELETE,
            created_at: now,
            tags: [['h', 'spec-room']],
            content: '',
          }),
        )
      )[2],
    ).toBe(true);
  });
});
