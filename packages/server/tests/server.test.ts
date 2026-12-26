import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import WebSocket from 'ws';
import {
  buildAuthTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  encodeScashToken,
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

  it('serves a whitelisted Blossom media server and advertises it in config/NIP-11', async () => {
    const adminSk = generateSecretKey();
    const adminPk = getPublicKey(adminSk);
    const adminNpub = pubkeyToNpub(adminPk);
    const storageDir = mkdtempSync(join(tmpdir(), 'scruple-server-blossom-'));

    try {
      server = await createScrupleTalkServer({
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        startPoller: false,
        env: {
          NODE_ENV: 'test',
          SCRUPLE_PAYMENT_BACKEND: 'mock',
          ADMIN_NPUBS: adminNpub,
          BLOSSOM_STORAGE_DIR: storageDir,
        },
      });

      const cfgRes = await fetch(`${server.httpUrl}/api/config`);
      const cfg = (await cfgRes.json()) as AppConfigResponse;
      expect(cfg.blossomUrl).toBe('/media');
      expect(cfg.blossomUploadMaxBytes).toBe(100 * 1024 * 1024);

      const nip11Res = await fetch(`${server.httpUrl}/`, {
        headers: { Accept: 'application/nostr+json' },
      });
      const nip11 = (await nip11Res.json()) as { blossom_url?: string };
      expect(nip11.blossom_url).toBe(`${server.httpUrl}/media`);

      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sha = createHash('sha256').update(bytes).digest('hex');
      const auth = finalizeEvent(
        {
          kind: 24242,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['t', 'upload'],
            ['x', sha],
            ['expiration', String(Math.floor(Date.now() / 1000) + 3600)],
            ['server', '127.0.0.1'],
          ],
          content: 'Upload Blob',
        },
        adminSk,
      );

      const uploadRes = await fetch(`${server.httpUrl}/media/upload`, {
        method: 'PUT',
        headers: {
          Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64url')}`,
          'Content-Type': 'image/png',
          'Content-Length': String(bytes.length),
          'X-SHA-256': sha,
        },
        body: bytes,
      });
      expect(uploadRes.status).toBe(201);
      const descriptor = (await uploadRes.json()) as { url: string; sha256: string };
      expect(descriptor.sha256).toBe(sha);
      expect(descriptor.url).toBe(`${server.httpUrl}/media/${sha}.png`);

      const mediaRes = await fetch(descriptor.url);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(bytes);

      const unauthRes = await fetch(`${server.httpUrl}/media/upload`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(bytes.length),
          'X-SHA-256': sha,
        },
        body: bytes,
      });
      expect(unauthRes.status).toBe(401);
    } finally {
      if (server) {
        await server.close();
        server = null;
      }
      rmSync(storageDir, { recursive: true, force: true });
    }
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

  it('unlocks NIP-42 relay access immediately upon mainnet eCash payment via POST /api/pay/ecash and rejects testnet eCash', async () => {
    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        SCRUPLE_NETWORK: 'mainnet',
        ECASH_ENABLED: 'true',
        ECASH_ACCEPTED_NETWORKS: 'mainnet,testnet',
        ECASH_MODE: 'mock',
      },
    });

    const cfgRes = await fetch(`${server.httpUrl}/api/config`);
    const cfg = (await cfgRes.json()) as AppConfigResponse;
    expect(cfg.ecash?.enabled).toBe(true);
    expect(cfg.ecash?.acceptedNetworks).toEqual(['mainnet']);

    const userSk = generateSecretKey();
    const userPk = getPublicKey(userSk);
    const userNpub = pubkeyToNpub(userPk);

    // Connect and authenticate via NIP-42 before paying
    const client = await TestWsClient.connect(`${server.relayUrl}/ws`);
    openClients.push(client);
    const authChallengeMsg = await client.nextMessage();
    const challenge = authChallengeMsg[1] as string;

    const authEvent = finalizeEvent(buildAuthTemplate(`${server.relayUrl}/ws`, challenge), userSk);
    client.send(['AUTH', authEvent]);
    const authOk = await client.nextMatching((m) => m[0] === 'OK' && m[1] === authEvent.id);
    expect(authOk[2]).toBe(true);

    // Pre-payment REQ is rejected with restricted:
    client.send(['REQ', 'pre-ecash', { kinds: [11] }]);
    const restricted = await client.nextMatching((m) => m[0] === 'CLOSED' && m[1] === 'pre-ecash');
    expect(String(restricted[2])).toMatch(/^restricted:/);

    // Testnet eCash is rejected
    const testnetFed = 'b5786e95336b32259468f7fd2ccf0dfed3619d51896bffcddd17a5f4f0028d5f';
    const testnetToken = encodeScashToken({
      fedId: testnetFed,
      gatewayUrl: 'https://testmint.scruple.money',
      memo: 'Scruple Talk admission',
      notes: [{ treeId: 0, leafIndex: 4, amount: 5_000, secret: new Uint8Array(32).fill(0x41) }],
    });
    const testnetRes = await fetch(`${server.httpUrl}/api/pay/ecash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: userNpub, token: testnetToken }),
    });
    expect(testnetRes.status).toBe(400);

    // Pay with mainnet eCash (5,000 grains)
    const mainnetFed = '1'.repeat(64);
    const token = encodeScashToken({
      fedId: mainnetFed,
      gatewayUrl: 'https://scruple.grownostr.org',
      memo: 'Scruple Talk admission',
      notes: [{ treeId: 0, leafIndex: 5, amount: 5_000, secret: new Uint8Array(32).fill(0x42) }],
    });

    const payRes = await fetch(`${server.httpUrl}/api/pay/ecash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: userNpub, token }),
    });
    expect(payRes.status).toBe(200);
    const payBody = (await payRes.json()) as InvoiceStatusResponse;
    expect(payBody.whitelisted).toBe(true);
    expect(payBody.ecashPayment?.network).toBe('mainnet');

    // Same WebSocket connection can now immediately publish and read NIP-70 topics!
    const topic = finalizeEvent(
      buildTopicTemplate({
        title: 'Admitted via Scruple eCash',
        categorySlug: 'general-discussion',
        content: 'Instant admission using mainnet eCash.',
      }),
      userSk,
    );
    client.send(['EVENT', topic]);
    const topicOk = await client.nextMatching((m) => m[0] === 'OK' && m[1] === topic.id);
    expect(topicOk[2]).toBe(true);

    client.send(['REQ', 'post-ecash', { ids: [topic.id] }]);
    const evFrame = await client.nextMatching((m) => m[0] === 'EVENT' && m[1] === 'post-ecash');
    expect((evFrame[2] as NostrEvent).id).toBe(topic.id);
  });

  it('delivers NIP-17 kind 1059 gift wraps only to intended whitelisted recipients on the single relay', async () => {
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const carolSk = generateSecretKey();
    const carolPk = getPublicKey(carolSk);

    server = await createScrupleTalkServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      startPoller: false,
      env: {
        NODE_ENV: 'test',
        SCRUPLE_PAYMENT_BACKEND: 'mock',
        WHITELIST_SEED_PUBKEYS: `${alicePk},${bobPk},${carolPk}`,
      },
    });

    // Verify NIP-11 advertises NIP-17 and NIP-59
    const nip11Res = await fetch(`${server.httpUrl}/`, {
      headers: { Accept: 'application/nostr+json' },
    });
    const nip11 = (await nip11Res.json()) as { supported_nips: number[] };
    expect(nip11.supported_nips).toEqual(expect.arrayContaining([17, 59, 70]));

    const authClient = async (sk: Uint8Array): Promise<TestWsClient> => {
      const ws = await TestWsClient.connect(`${server!.relayUrl}/ws`);
      openClients.push(ws);
      const authChallenge = await ws.nextMessage();
      const challenge = authChallenge[1] as string;
      const authEv = finalizeEvent(buildAuthTemplate(`${server!.relayUrl}/ws`, challenge), sk);
      ws.send(['AUTH', authEv]);
      const ok = await ws.nextMatching((m) => m[0] === 'OK' && m[1] === authEv.id);
      expect(ok[2]).toBe(true);
      return ws;
    };

    const aliceWs = await authClient(aliceSk);
    const bobWs = await authClient(bobSk);
    const carolWs = await authClient(carolSk);

    // Bob subscribes for his gift wraps
    bobWs.send(['REQ', 'bob-inbox', { kinds: [NOSTR_KINDS.GIFT_WRAP], '#p': [bobPk] }]);
    await bobWs.nextMatching((m) => m[0] === 'EOSE' && m[1] === 'bob-inbox');

    // Alice publishes a NIP-70 protected kind:1059 gift wrap signed by an ephemeral key for Bob
    const ephemeralSk = generateSecretKey();
    const giftWrap = finalizeEvent(
      {
        kind: NOSTR_KINDS.GIFT_WRAP,
        created_at: Math.floor(Date.now() / 1000) - 1200,
        tags: [
          ['-'],
          ['p', bobPk],
        ],
        content: 'nip44-encrypted-seal-for-bob',
      },
      ephemeralSk,
    ) as unknown as NostrEvent;

    aliceWs.send(['EVENT', giftWrap]);
    const pubOk = await aliceWs.nextMatching((m) => m[0] === 'OK' && m[1] === giftWrap.id);
    expect(pubOk[2]).toBe(true);

    // Bob receives live gift wrap
    const bobLive = await bobWs.nextMatching(
      (m) => m[0] === 'EVENT' && m[1] === 'bob-inbox',
    );
    expect((bobLive[2] as NostrEvent).id).toBe(giftWrap.id);

    // Carol cannot read Bob's gift wrap via REQ
    carolWs.send(['REQ', 'carol-snoop', { kinds: [NOSTR_KINDS.GIFT_WRAP] }]);
    const carolMsg = await carolWs.nextMatching(
      (m) => (m[0] === 'EVENT' || m[0] === 'EOSE') && m[1] === 'carol-snoop',
    );
    expect(carolMsg[0]).toBe('EOSE');
  });
});
