import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import WebSocket from 'ws';
import {
  buildAuthTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  NOSTR_KINDS,
  pubkeyToNpub,
  type AppConfigResponse,
  type InvoiceStatusResponse,
  type NostrEvent,
} from '@scruple-talk/shared';
import { createScrupleTalkServer, type ScrupleTalkServerInstance } from '../src/index.js';

class TestWsClient {
  private readonly queue: unknown[][] = [];
  private readonly waiters: Array<(msg: unknown[]) => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as unknown[];
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.queue.push(parsed);
      }
    });
  }

  static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    const client = new TestWsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return client;
  }

  send(msg: unknown[]): void {
    this.ws.send(JSON.stringify(msg));
  }

  async nextMessage(timeoutMs = 3000): Promise<unknown[]> {
    const queued = this.queue.shift();
    if (queued) return queued;
    return await new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: unknown[]) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async nextMatching(
    predicate: (msg: unknown[]) => boolean,
    timeoutMs = 3000,
  ): Promise<unknown[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await this.nextMessage(Math.max(100, deadline - Date.now()));
      if (predicate(msg)) return msg;
    }
    throw new Error('Timed out waiting for matching WS message');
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

describe('Scruple Talk Unified Server End-to-End', () => {
  let server: ScrupleTalkServerInstance | null = null;
  const openClients: TestWsClient[] = [];

  afterEach(async () => {
    for (const c of openClients.splice(0)) {
      await c.close();
    }
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('enforces NIP-42 -> 5,000-grain mempool payment -> NIP-70 forum publishing -> REQ readback -> NIP-11', async () => {
    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        SCRUPLE_NETWORK: 'devnet',
        SCRUPLE_MIN_PAYMENT_GRAINS: '5000',
        ENABLE_DEV_PAYMENT_SIMULATOR: 'true',
      },
    });

    // 1. Verify NIP-11 JSON document on GET / with Accept: application/nostr+json
    const nip11Res = await fetch(`${server.httpUrl}/`, {
      headers: { Accept: 'application/nostr+json' },
    });
    expect(nip11Res.status).toBe(200);
    expect(nip11Res.headers.get('content-type')).toContain('application/nostr+json');
    const nip11 = (await nip11Res.json()) as {
      name: string;
      supported_nips: number[];
      limitation: { auth_required: boolean; payment_required: boolean };
      fees: { admission: Array<{ amount: number; unit: string }> };
    };
    expect(nip11.name).toBe('Scruple Talk');
    expect(nip11.supported_nips).toEqual(expect.arrayContaining([1, 9, 11, 22, 25, 42, 70]));
    expect(nip11.limitation.auth_required).toBe(true);
    expect(nip11.limitation.payment_required).toBe(true);
    expect(nip11.fees.admission[0]).toEqual({ amount: 5000, unit: 'grains' });

    // 2. Verify GET /api/config returns live relay URL & dev simulator flag
    const cfgRes = await fetch(`${server.httpUrl}/api/config`);
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as AppConfigResponse;
    expect(cfg.relayUrl).toBe(server.relayUrl);
    expect(cfg.requiredGrains).toBe(5000);
    expect(cfg.devSimulateEnabled).toBe(true);
    expect(cfg.categories.length).toBeGreaterThanOrEqual(6);

    // 3. Connect WS client and receive immediate NIP-42 AUTH challenge
    const client = await TestWsClient.connect(`${server.relayUrl}/ws`);
    openClients.push(client);
    const authChallengeMsg = await client.nextMessage();
    expect(authChallengeMsg[0]).toBe('AUTH');
    const challenge = authChallengeMsg[1] as string;
    expect(challenge).toHaveLength(64);

    // 4. Unauthenticated REQ and EVENT are rejected with auth-required:
    client.send(['REQ', 'unauthed-sub', { kinds: [11] }]);
    const unauthedClosed = await client.nextMatching((m) => m[0] === 'CLOSED');
    expect(unauthedClosed[1]).toBe('unauthed-sub');
    expect(String(unauthedClosed[2])).toMatch(/^auth-required:/);

    const userSk = generateSecretKey();
    const userPk = getPublicKey(userSk);
    const userNpub = pubkeyToNpub(userPk);

    const unprotectedTopic = finalizeEvent(
      {
        kind: NOSTR_KINDS.FORUM_TOPIC,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['title', 'No protection tag'],
          ['t', 'general-discussion'],
        ],
        content: 'Should be blocked',
      },
      userSk,
    );
    client.send(['EVENT', unprotectedTopic]);
    const unauthedEventOk = await client.nextMatching(
      (m) => m[0] === 'OK' && m[1] === unprotectedTopic.id,
    );
    expect(unauthedEventOk[2]).toBe(false);
    expect(String(unauthedEventOk[3])).toMatch(/^auth-required:/);

    // 5. Authenticate via NIP-42 (kind 22242) with non-whitelisted key -> AUTH succeeds, REQ/EVENT restricted:
    const authEvent = finalizeEvent(
      buildAuthTemplate(`${server.relayUrl}/ws`, challenge),
      userSk,
    );
    client.send(['AUTH', authEvent]);
    const authOk = await client.nextMatching((m) => m[0] === 'OK' && m[1] === authEvent.id);
    expect(authOk[2]).toBe(true);

    client.send(['REQ', 'prepay-sub', { kinds: [11] }]);
    const restrictedClosed = await client.nextMatching((m) => m[0] === 'CLOSED');
    expect(restrictedClosed[1]).toBe('prepay-sub');
    expect(String(restrictedClosed[2])).toMatch(/^restricted:/);

    client.send(['EVENT', unprotectedTopic]);
    const restrictedEventOk = await client.nextMatching(
      (m) => m[0] === 'OK' && m[1] === unprotectedTopic.id,
    );
    expect(restrictedEventOk[2]).toBe(false);
    expect(String(restrictedEventOk[3])).toMatch(/^restricted:/);

    // 6. Generate invoice via POST /api/invoice using npub
    const invRes = await fetch(`${server.httpUrl}/api/invoice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: userNpub }),
    });
    expect(invRes.status).toBe(201);
    const invBody = (await invRes.json()) as InvoiceStatusResponse;
    expect(invBody.pubkey).toBe(userPk);
    expect(invBody.whitelisted).toBe(false);
    expect(invBody.invoice).not.toBeNull();
    expect(invBody.invoice!.depositAddress.startsWith('dxsl1p')).toBe(true);
    expect(invBody.invoice!.requiredGrains).toBe(5000);

    // 7. Simulate 5,000-grain 0-conf mempool deposit via POST /api/dev/simulate-payment
    const simRes = await fetch(`${server.httpUrl}/api/dev/simulate-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        address: invBody.invoice!.depositAddress,
        grains: 5000,
        confirmations: 0,
      }),
    });
    expect(simRes.status).toBe(200);
    const simBody = (await simRes.json()) as InvoiceStatusResponse;
    expect(simBody.whitelisted).toBe(true);
    expect(simBody.invoice?.status).toBe('mempool');
    expect(simBody.invoice?.receivedGrains).toBe(5000);

    // Confirm via GET /api/status/:pubkey
    const statusRes = await fetch(`${server.httpUrl}/api/status/${userNpub}`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as InvoiceStatusResponse;
    expect(statusBody.whitelisted).toBe(true);
    expect(statusBody.grantReason).toBe('payment');

    // 8. Immediately on the SAME authenticated WS connection:
    //    (a) Unprotected event (no ["-"] tag) is rejected with blocked:
    client.send(['EVENT', unprotectedTopic]);
    const nip70Reject = await client.nextMatching(
      (m) => m[0] === 'OK' && m[1] === unprotectedTopic.id,
    );
    expect(nip70Reject[2]).toBe(false);
    expect(String(nip70Reject[3])).toBe(
      'blocked: only protected events ("-" tag) are accepted',
    );

    //    (b) Protected kind: 11 topic succeeds!
    const protectedTopic = finalizeEvent(
      buildTopicTemplate({
        title: 'First Scruple Talk Thread',
        categorySlug: 'general-discussion',
        content: 'Welcome to the exclusive Scruple forum!',
      }),
      userSk,
    );
    client.send(['EVENT', protectedTopic]);
    const topicOk = await client.nextMatching(
      (m) => m[0] === 'OK' && m[1] === protectedTopic.id,
    );
    expect(topicOk[2]).toBe(true);

    //    (c) Protected NIP-22 kind: 1111 reply succeeds!
    const protectedReply = finalizeEvent(
      buildReplyTemplate({
        topicId: protectedTopic.id,
        topicAuthorPubkey: userPk,
        parentId: protectedTopic.id,
        parentAuthorPubkey: userPk,
        parentKind: 11,
        categorySlug: 'general-discussion',
        relayUrl: server.relayUrl,
        content: 'First reply with 0-conf Scruple admission!',
      }),
      userSk,
    );
    client.send(['EVENT', protectedReply]);
    const replyOk = await client.nextMatching(
      (m) => m[0] === 'OK' && m[1] === protectedReply.id,
    );
    expect(replyOk[2]).toBe(true);

    // 9. Read back topic & reply via REQ using case-sensitive #E filter
    client.send([
      'REQ',
      'thread-readback',
      { ids: [protectedTopic.id], kinds: [11] },
      { kinds: [1111], '#E': [protectedTopic.id] },
    ]);

    const received: NostrEvent[] = [];
    while (true) {
      const msg = await client.nextMessage();
      if (msg[0] === 'EVENT' && msg[1] === 'thread-readback') {
        received.push(msg[2] as NostrEvent);
      } else if (msg[0] === 'EOSE' && msg[1] === 'thread-readback') {
        break;
      }
    }

    const receivedIds = received.map((e) => e.id);
    expect(receivedIds).toContain(protectedTopic.id);
    expect(receivedIds).toContain(protectedReply.id);
  });

  it('seeds ADMIN_NPUBS / WHITELIST_SEED_NPUBS at boot', async () => {
    const adminSk = generateSecretKey();
    const adminPk = getPublicKey(adminSk);
    const adminNpub = pubkeyToNpub(adminPk);

    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        ADMIN_NPUBS: adminNpub,
      },
    });

    const statusRes = await fetch(`${server.httpUrl}/api/status/${adminPk}`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as InvoiceStatusResponse;
    expect(status.whitelisted).toBe(true);
    expect(status.grantReason).toBe('seed');
  });

  it('serves SEO, Open Graph, and Twitter Card meta tags with absolute URLs and serves og-image.png', async () => {
    // 1. Auto-derived origin from Host + X-Forwarded-Proto when PUBLIC_URL is unset
    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
      },
    });

    const defaultRes = await fetch(`${server.httpUrl}/`);
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.headers.get('content-type')).toContain('text/html');
    const defaultHtml = await defaultRes.text();
    expect(defaultHtml).toContain('property="og:title"');
    expect(defaultHtml).toContain('property="og:description"');
    expect(defaultHtml).toContain('property="og:type" content="website"');
    expect(defaultHtml).toContain('property="og:site_name" content="Scruple Talk"');
    expect(defaultHtml).toContain('property="og:image:width" content="1200"');
    expect(defaultHtml).toContain('property="og:image:height" content="630"');
    expect(defaultHtml).toContain('name="twitter:card" content="summary_large_image"');
    expect(defaultHtml).toContain(`property="og:url" content="${server.httpUrl}/"`);
    expect(defaultHtml).toContain(`property="og:image" content="${server.httpUrl}/og-image.png"`);
    expect(defaultHtml).toContain(`name="twitter:image" content="${server.httpUrl}/og-image.png"`);
    expect(defaultHtml).toContain(`rel="canonical" href="${server.httpUrl}/"`);

    // Behind reverse proxy headers (X-Forwarded-Proto + X-Forwarded-Host)
    const proxiedRes = await fetch(`${server.httpUrl}/`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'forum.scruple.example',
      },
    });
    expect(proxiedRes.status).toBe(200);
    const proxiedHtml = await proxiedRes.text();
    expect(proxiedHtml).toContain(
      'property="og:image" content="https://forum.scruple.example/og-image.png"',
    );
    expect(proxiedHtml).toContain(
      'name="twitter:image" content="https://forum.scruple.example/og-image.png"',
    );
    expect(proxiedHtml).toContain('rel="canonical" href="https://forum.scruple.example/"');

    // Verify /og-image.png and /apple-touch-icon.png return 200 image/png with valid PNG signature
    const ogImgRes = await fetch(`${server.httpUrl}/og-image.png`);
    expect(ogImgRes.status).toBe(200);
    expect(ogImgRes.headers.get('content-type')).toBe('image/png');
    const ogBytes = new Uint8Array(await ogImgRes.arrayBuffer());
    expect(ogBytes.byteLength).toBeGreaterThan(1000);
    expect(Array.from(ogBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const appleIconRes = await fetch(`${server.httpUrl}/apple-touch-icon.png`);
    expect(appleIconRes.status).toBe(200);
    expect(appleIconRes.headers.get('content-type')).toBe('image/png');

    await server.close();
    server = null;

    // 2. Explicit PUBLIC_URL env var takes precedence and strips trailing slash
    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        PUBLIC_URL: 'https://talk.scruple.money/',
      },
    });

    const configuredRes = await fetch(`${server.httpUrl}/`, {
      headers: {
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'ignored.internal',
      },
    });
    expect(configuredRes.status).toBe(200);
    const configuredHtml = await configuredRes.text();
    expect(configuredHtml).toContain(
      'property="og:image" content="https://talk.scruple.money/og-image.png"',
    );
    expect(configuredHtml).toContain(
      'name="twitter:image" content="https://talk.scruple.money/og-image.png"',
    );
    expect(configuredHtml).toContain('property="og:url" content="https://talk.scruple.money/"');
    expect(configuredHtml).toContain('rel="canonical" href="https://talk.scruple.money/"');
    // Publisher URL to flagship scruple.money remains intact
    expect(configuredHtml).toContain('"url": "https://scruple.money/"');
  });
});
