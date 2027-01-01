import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import WebSocket from 'ws';
import {
  NOSTR_KINDS,
  buildAuthTemplate,
  buildGroupChatMessageTemplate,
  buildGroupCreateInviteTemplate,
  buildGroupCreateTemplate,
  buildGroupDeleteEventTemplate,
  buildGroupDeleteTemplate,
  buildGroupJoinRequestTemplate,
  buildGroupPutUserTemplate,
  buildGroupRemoveUserTemplate,
  parseGroupAdminsEvent,
  parseGroupMembersEvent,
  parseGroupMetadataEvent,
  pubkeyToNpub,
  type AppConfigResponse,
  type InvoiceStatusResponse,
  type NostrEvent,
  type UnsignedEventTemplate,
} from '@scruple-talk/shared';
import { createScrupleTalkServer, type ScrupleTalkServerInstance } from '../src/index.js';

interface TestUser {
  sk: Uint8Array;
  pk: string;
  npub: string;
  sign(template: UnsignedEventTemplate): NostrEvent;
}

function createUser(): TestUser {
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

class WsClient {
  private readonly queue: unknown[][] = [];
  private readonly waiters: Array<{
    predicate: (msg: unknown[]) => boolean;
    resolve: (msg: unknown[]) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as unknown[];
      for (let i = 0; i < this.waiters.length; i += 1) {
        if (this.waiters[i].predicate(msg)) {
          const waiter = this.waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
  }

  static async connectAndAuth(relayUrl: string, user: TestUser): Promise<WsClient> {
    const ws = new WebSocket(`${relayUrl}/ws`);
    const client = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const authChallenge = await client.nextMatching((m) => m[0] === 'AUTH');
    const authEvent = user.sign(buildAuthTemplate(`${relayUrl}/ws`, authChallenge[1] as string));
    client.send(['AUTH', authEvent]);
    const ok = await client.nextMatching((m) => m[0] === 'OK' && m[1] === authEvent.id);
    expect(ok[2]).toBe(true);
    return client;
  }

  send(msg: unknown[]): void {
    this.ws.send(JSON.stringify(msg));
  }

  nextMatching(predicate: (msg: unknown[]) => boolean, timeoutMs = 3000): Promise<unknown[]> {
    for (let i = 0; i < this.queue.length; i += 1) {
      if (predicate(this.queue[i])) {
        return Promise.resolve(this.queue.splice(i, 1)[0]);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async publish(ev: NostrEvent): Promise<[string, string, boolean, string]> {
    this.send(['EVENT', ev]);
    const ok = await this.nextMatching((m) => m[0] === 'OK' && m[1] === ev.id);
    return ok as [string, string, boolean, string];
  }

  async query(subId: string, ...filters: Record<string, unknown>[]): Promise<NostrEvent[]> {
    this.send(['REQ', subId, ...filters]);
    const events: NostrEvent[] = [];
    while (true) {
      const msg = await this.nextMatching(
        (m) => (m[0] === 'EVENT' || m[0] === 'EOSE' || m[0] === 'CLOSED') && m[1] === subId,
      );
      if (msg[0] === 'CLOSED') throw new Error(`CLOSED: ${String(msg[2])}`);
      if (msg[0] === 'EOSE') return events;
      events.push(msg[2] as NostrEvent);
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('Scruple Talk Server — NIP-29 Config Wiring & End-to-End Chatrooms', () => {
  let server: ScrupleTalkServerInstance | null = null;
  const clients: WsClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      await c.close();
    }
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('wires ADMIN_NPUBS, ADMIN_PUBKEYS, and RELAY_SECRET_KEY into /api/config, NIP-11, whitelist, and live WebSocket NIP-29 flows', async () => {
    const admin1 = createUser();
    const admin2 = createUser();
    const member = createUser();
    const relaySk = generateSecretKey();
    const expectedRelayPk = getPublicKey(relaySk);
    const relayNsec = nip19.nsecEncode(relaySk);

    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        ADMIN_NPUBS: admin1.npub,
        ADMIN_PUBKEYS: admin2.pk.toUpperCase(),
        WHITELIST_SEED_PUBKEYS: member.pk,
        RELAY_SECRET_KEY: relayNsec,
      },
    });

    // 1. /api/config returns normalized adminPubkeys and relayPubkey
    const cfgRes = await fetch(`${server.httpUrl}/api/config`);
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as AppConfigResponse;
    expect(cfg.relayPubkey).toBe(expectedRelayPk);
    expect(cfg.adminPubkeys).toEqual([admin1.pk, admin2.pk]);
    expect(server.relay.relayPubkey).toBe(expectedRelayPk);

    // 2. NIP-11 advertises NIP-29 and defaults pubkey to relayPubkey
    const nip11Res = await fetch(`${server.httpUrl}/`, {
      headers: { Accept: 'application/nostr+json' },
    });
    expect(nip11Res.status).toBe(200);
    const nip11 = (await nip11Res.json()) as { supported_nips: number[]; pubkey?: string };
    expect(nip11.supported_nips).toContain(29);
    expect(nip11.pubkey).toBe(expectedRelayPk);

    // 3. Admins are automatically whitelisted
    for (const adminPk of [admin1.pk, admin2.pk]) {
      const statusRes = await fetch(`${server.httpUrl}/api/status/${adminPk}`);
      const status = (await statusRes.json()) as InvoiceStatusResponse;
      expect(status.whitelisted).toBe(true);
    }

    // 4. Live WebSocket NIP-29 admin & non-admin flows
    const admin1Ws = await WsClient.connectAndAuth(server.relayUrl, admin1);
    const memberWs = await WsClient.connectAndAuth(server.relayUrl, member);
    clients.push(admin1Ws, memberWs);

    // Non-admin cannot create a room
    const nonAdminCreate = await memberWs.publish(
      member.sign(buildGroupCreateTemplate({ groupId: 'member-room', name: 'Not Allowed' })),
    );
    expect(nonAdminCreate[2]).toBe(false);
    expect(nonAdminCreate[3]).toBe('restricted: only relay admins can create or moderate groups');

    // Non-admin cannot forge 39000 metadata
    const forgedMeta = await memberWs.publish(
      member.sign({
        kind: NOSTR_KINDS.GROUP_METADATA,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['-'], ['d', 'forged'], ['name', 'Forged']],
        content: '',
      }),
    );
    expect(forgedMeta[2]).toBe(false);
    expect(forgedMeta[3]).toBe(
      'restricted: relay-managed group metadata events cannot be published by clients',
    );

    // Admin creates a private + closed room
    const createOk = await admin1Ws.publish(
      admin1.sign(
        buildGroupCreateTemplate({
          groupId: 'core-devs',
          name: 'Core Devs',
          about: 'Protocol engineering',
          isPrivate: true,
          isClosed: true,
        }),
      ),
    );
    expect(createOk[2]).toBe(true);

    // Verify relay-signed 39000 and 39001 match cfg.relayPubkey and cfg.adminPubkeys
    const dirEvents = await memberWs.query('dir', {
      kinds: [NOSTR_KINDS.GROUP_METADATA, NOSTR_KINDS.GROUP_ADMINS],
      '#d': ['core-devs'],
    });
    expect(dirEvents).toHaveLength(2);
    for (const ev of dirEvents) {
      expect(ev.pubkey).toBe(cfg.relayPubkey);
    }
    expect(parseGroupMetadataEvent(dirEvents.find((e) => e.kind === 39000)!)?.name).toBe('Core Devs');
    expect(
      parseGroupAdminsEvent(dirEvents.find((e) => e.kind === 39001)!)?.admins.map((a) => a.pubkey),
    ).toEqual([admin1.pk, admin2.pk]);

    // Member cannot read or post before joining
    expect(await memberWs.query('pre-join-msgs', { kinds: [9], '#h': ['core-devs'] })).toEqual([]);
    const preJoinPost = await memberWs.publish(
      member.sign(buildGroupChatMessageTemplate({ groupId: 'core-devs', content: 'Knock knock' })),
    );
    expect(preJoinPost[2]).toBe(false);
    expect(preJoinPost[3]).toBe('restricted: you must be a member to post in this group');

    // Admin creates an invite (invisible to member), member redeems it via 9021
    const inviteEv = admin1.sign(
      buildGroupCreateInviteTemplate({ groupId: 'core-devs', code: 'DEV-INVITE-1' }),
    );
    expect((await admin1Ws.publish(inviteEv))[2]).toBe(true);
    expect(await memberWs.query('snoop-inv', { kinds: [NOSTR_KINDS.GROUP_CREATE_INVITE] })).toEqual([]);

    expect(
      (
        await memberWs.publish(
          member.sign(buildGroupJoinRequestTemplate({ groupId: 'core-devs', code: 'DEV-INVITE-1' })),
        )
      )[2],
    ).toBe(true);

    const membersEvs = await memberWs.query('members', {
      kinds: [NOSTR_KINDS.GROUP_MEMBERS],
      '#d': ['core-devs'],
    });
    expect(parseGroupMembersEvent(membersEvs[0])?.members).toContain(member.pk);

    // Member posts, admin mod-deletes message, bans & unbans member, then deletes room
    const msg = member.sign(
      buildGroupChatMessageTemplate({ groupId: 'core-devs', content: 'Hello from member!' }),
    );
    expect((await memberWs.publish(msg))[2]).toBe(true);

    expect(
      (
        await admin1Ws.publish(
          admin1.sign(buildGroupDeleteEventTemplate({ groupId: 'core-devs', targetEventId: msg.id })),
        )
      )[2],
    ).toBe(true);
    expect(await admin1Ws.query('after-mod-del', { ids: [msg.id] })).toEqual([]);

    // Ban & unban cycle
    expect(
      (
        await admin1Ws.publish(
          admin1.sign(
            buildGroupRemoveUserTemplate({ groupId: 'core-devs', targetPubkey: member.pk, ban: true }),
          ),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await memberWs.publish(
          member.sign(buildGroupChatMessageTemplate({ groupId: 'core-devs', content: 'Banned' })),
        )
      )[2],
    ).toBe(false);

    expect(
      (
        await admin1Ws.publish(
          admin1.sign(buildGroupPutUserTemplate({ groupId: 'core-devs', targetPubkey: member.pk })),
        )
      )[2],
    ).toBe(true);
    expect(
      (
        await memberWs.publish(
          member.sign(buildGroupChatMessageTemplate({ groupId: 'core-devs', content: 'Unbanned!' })),
        )
      )[2],
    ).toBe(true);

    // Delete room cleanly
    expect(
      (await admin1Ws.publish(admin1.sign(buildGroupDeleteTemplate({ groupId: 'core-devs' }))))[2],
    ).toBe(true);
    expect(
      await admin1Ws.query('after-delete', {
        kinds: [NOSTR_KINDS.GROUP_METADATA],
        '#d': ['core-devs'],
      }),
    ).toEqual([]);
  });
});
