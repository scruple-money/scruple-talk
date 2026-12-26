import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeScashToken,
  formatAddressBech32m,
  formatAddressLegacy,
  parseScrupleAddress,
  pubkeyToNpub,
  type AppConfigResponse,
  type HealthResponse,
  type InvoiceStatusResponse,
} from '@scruple-talk/shared';
import { openDatabase, type DatabaseSync } from '@scruple-talk/shared/db';
import {
  AddressPoolExhaustedError,
  CliEcashRedeemer,
  CliWalletAddressAllocator,
  MockAddressAllocator,
  MockEcashRedeemer,
  MockPaymentBackend,
  PaymentPoller,
  PaymentService,
  PaymentStore,
  PoolAddressAllocator,
  ScrupleExplorerPaymentBackend,
  ScrupleRpcPaymentBackend,
  createAddressAllocator,
  createPaymentModule,
  isAllowedMintUrl,
  resolveDevSimulateEnabled,
} from '../src/index.js';

const PK_ALICE = 'a'.repeat(64);
const PK_BOB = 'b'.repeat(64);
const PK_CAROL = 'c'.repeat(64);
const NPUB_ALICE = pubkeyToNpub(PK_ALICE);
const NPUB_BOB = pubkeyToNpub(PK_BOB);

const TXID_1 = '1'.repeat(64);
const TXID_2 = '2'.repeat(64);
const TXID_DS = 'd'.repeat(64);

function makeHash(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port.');
  }

  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('@scruple-talk/payment', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function openMemDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    cleanups.push(() => db.close());
    return db;
  }

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'scruple-payment-test-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  // ---------------------------------------------------------------------------
  // 1. Allocators & Bech32m Validation
  // ---------------------------------------------------------------------------

  describe('Address allocators & Bech32m validation', () => {
    it('MockAddressAllocator generates deterministic, valid BIP-350 Bech32m addresses per network', async () => {
      for (const [network, prefix] of [
        ['mainnet', 'xsl1p'],
        ['testnet', 'txsl1p'],
        ['devnet', 'dxsl1p'],
      ] as const) {
        const alloc = new MockAddressAllocator({ network });
        const a1 = await alloc.allocateAddress(PK_ALICE);
        const a2 = await alloc.allocateAddress(PK_ALICE.toUpperCase());
        const b1 = await alloc.allocateAddress(PK_BOB);

        expect(a1.address.startsWith(prefix)).toBe(true);
        expect(a1.address).toBe(a2.address);
        expect(a1.addrHash).toBe(a2.addrHash);
        expect(a1.address).not.toBe(b1.address);
        expect(a1.legacyAddress).toBe(`xsl1:${a1.addrHash}`);

        const parsed = parseScrupleAddress(a1.address);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(parsed.format).toBe('bech32m');
          expect(parsed.network).toBe(network);
          expect(parsed.addrHash).toBe(a1.addrHash);
        }
      }
    });

    it('PoolAddressAllocator imports valid Bech32m & legacy addresses, rejects invalid ones, allocates atomically, and signals exhaustion', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const dir = makeTempDir();

      const h1 = makeHash('pool-1');
      const h2 = makeHash('pool-2');
      const hOtherNet = makeHash('pool-testnet');

      const addr1 = formatAddressBech32m('mainnet', 1, h1)!;
      const legacy2 = formatAddressLegacy(1, h2)!;
      const testnetAddr = formatAddressBech32m('testnet', 1, hOtherNet)!;
      const badChecksum = `${addr1.slice(0, -1)}${addr1.endsWith('q') ? 'p' : 'q'}`;

      const poolFile = join(dir, 'pool.txt');
      writeFileSync(
        poolFile,
        [
          '# Pre-derived watch-only mainnet pool',
          addr1,
          `[2] ${legacy2} # comment`,
          testnetAddr, // wrong network -> rejected
          badChecksum, // corrupted checksum -> rejected
          'not-an-address',
          addr1, // duplicate -> skipped
        ].join('\n'),
        'utf8',
      );

      const pool = new PoolAddressAllocator({ store, network: 'mainnet' });
      const importRes = pool.loadFromFile(poolFile);
      expect(importRes.inserted).toBe(2);
      expect(importRes.skipped).toBe(1);
      expect(importRes.rejected).toHaveLength(3);
      expect(store.getPoolStats('mainnet')).toEqual({ total: 2, available: 2, claimed: 0 });

      const first = await pool.allocateAddress(PK_ALICE);
      expect(first.address).toBe(addr1);
      expect(first.addrHash).toBe(h1);

      // Re-allocating for same pubkey returns same claimed address
      const firstAgain = await pool.allocateAddress(PK_ALICE);
      expect(firstAgain.address).toBe(addr1);

      const second = await pool.allocateAddress(PK_BOB);
      expect(second.addrHash).toBe(h2);
      expect(second.address).toBe(formatAddressBech32m('mainnet', 1, h2));
      expect(store.getPoolStats('mainnet')).toEqual({ total: 2, available: 0, claimed: 2 });

      await expect(pool.allocateAddress(PK_CAROL)).rejects.toBeInstanceOf(
        AddressPoolExhaustedError,
      );
    });

    it('CliWalletAddressAllocator serializes concurrent invocations with mutex and passes passphrase via env', async () => {
      const h0 = makeHash('cli-0');
      const h2 = makeHash('cli-2');
      let concurrent = 0;
      let maxConcurrent = 0;
      let callCount = 0;
      const seenEnvPassphrases: Array<string | undefined> = [];
      const seenArgs: string[][] = [];

      const allocator = new CliWalletAddressAllocator({
        walletPath: '/tmp/test-wallet.json',
        network: 'testnet',
        passphrase: 'secret-wallet-passphrase',
        execFn: async (_file, args, opts) => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          seenArgs.push(args);
          seenEnvPassphrases.push(opts.env.SCRUPLE_PASSPHRASE);
          const idx = callCount;
          callCount += 1;
          await new Promise((r) => setTimeout(r, 25));
          concurrent -= 1;

          const hash = idx === 0 ? h0 : h2;
          return {
            stdout: `Derived new SQIsign Level 1 address in /tmp/test-wallet.json:\n  [${idx * 2}] xsl1:${hash}\n`,
            stderr: '',
          };
        },
      });

      const [r1, r2] = await Promise.all([
        allocator.allocateAddress(PK_ALICE),
        allocator.allocateAddress(PK_BOB),
      ]);

      expect(maxConcurrent).toBe(1);
      expect(r1.hdIndex).toBe(0);
      expect(r1.address).toBe(formatAddressBech32m('testnet', 1, h0));
      expect(r2.hdIndex).toBe(2);
      expect(r2.address).toBe(formatAddressBech32m('testnet', 1, h2));
      expect(seenEnvPassphrases).toEqual(['secret-wallet-passphrase', 'secret-wallet-passphrase']);
      // Passphrase must never be passed on CLI argv
      for (const args of seenArgs) {
        expect(args.join(' ')).not.toContain('secret-wallet-passphrase');
      }
    });

    it('createAddressAllocator selects pool > cli-wallet > mock from env', () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const dir = makeTempDir();
      const poolFile = join(dir, 'pool.txt');
      writeFileSync(poolFile, `${formatAddressBech32m('devnet', 1, makeHash('f1'))}\n`);

      const aPool = createAddressAllocator({
        store,
        network: 'devnet',
        env: {
          SCRUPLE_ADDRESS_POOL_FILE: poolFile,
          SCRUPLE_WALLET_PATH: '/tmp/wallet.json',
        },
      });
      expect(aPool.mode).toBe('pool');

      const aCli = createAddressAllocator({
        store,
        network: 'devnet',
        env: { SCRUPLE_WALLET_PATH: '/tmp/wallet.json' },
      });
      expect(aCli.mode).toBe('cli-wallet');

      const aMock = createAddressAllocator({
        store,
        network: 'devnet',
        env: {},
      });
      expect(aMock.mode).toBe('mock');

      const aOverride = createAddressAllocator({
        store,
        network: 'devnet',
        env: { SCRUPLE_ALLOCATOR: 'mock', SCRUPLE_ADDRESS_POOL_FILE: poolFile },
      });
      expect(aOverride.mode).toBe('mock');
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Service & Store: Idempotency, 0-Conf Whitelist, Underpayment, DSProof
  // ---------------------------------------------------------------------------

  describe('PaymentService & atomic SQLite whitelisting', () => {
    it('creates idempotent invoices for npub and hex and avoids allocating new addresses', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const backend = new MockPaymentBackend({ network: 'devnet' });
      const service = new PaymentService({ store, backend });

      const first = await service.createOrGetInvoice(NPUB_ALICE);
      expect(first.created).toBe(true);
      expect(first.status.pubkey).toBe(PK_ALICE);
      expect(first.status.npub).toBe(NPUB_ALICE);
      expect(first.status.whitelisted).toBe(false);
      expect(first.status.invoice?.status).toBe('pending');
      expect(first.status.invoice?.requiredGrains).toBe(5000);
      expect(first.status.invoice?.remainingGrains).toBe(5000);
      expect(first.status.invoice?.depositAddress.startsWith('dxsl1p')).toBe(true);

      // Repeat with uppercase hex -> identical invoice
      const second = await service.createOrGetInvoice(PK_ALICE.toUpperCase());
      expect(second.created).toBe(false);
      expect(second.status.invoice?.id).toBe(first.status.invoice?.id);
      expect(second.status.invoice?.depositAddress).toBe(first.status.invoice?.depositAddress);
    });

    it('keeps underpayments (< 5,000 grains) pending and whitelists atomically once total >= 5,000 grains in mempool (0-conf)', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const backend = new MockPaymentBackend({ network: 'devnet' });
      const whitelistedEvents: Array<{ pubkey: string; status: string }> = [];
      const service = new PaymentService({
        store,
        backend,
        statusCheckDebounceMs: 0,
        onWhitelist: (ev) => whitelistedEvents.push({ pubkey: ev.pubkey, status: ev.status }),
      });

      const { status: created } = await service.createOrGetInvoice(PK_ALICE);
      const addr = created.invoice!.depositAddress;

      // Partial 2,500 grains (0-conf) -> remains pending
      await backend.simulateDeposit({
        addressOrHash: addr,
        amountGrains: 2500n,
        confirmations: 0,
        txid: TXID_1,
      });

      const partialStatus = await service.getStatus(NPUB_ALICE);
      expect(partialStatus.whitelisted).toBe(false);
      expect(partialStatus.invoice?.status).toBe('pending');
      expect(partialStatus.invoice?.receivedGrains).toBe(2500);
      expect(partialStatus.invoice?.remainingGrains).toBe(2500);
      expect(store.isWhitelisted(PK_ALICE)).toBe(false);

      // Top-up another 2,500 grains (0-conf) -> total 5,000 grains -> atomic mempool whitelist!
      await backend.simulateDeposit({
        addressOrHash: addr,
        amountGrains: 2500n,
        confirmations: 0,
        txid: TXID_2,
      });

      const paidStatus = await service.getStatus(PK_ALICE);
      expect(paidStatus.whitelisted).toBe(true);
      expect(paidStatus.grantReason).toBe('payment');
      expect(paidStatus.whitelistedAt).not.toBeNull();
      expect(paidStatus.invoice?.status).toBe('mempool');
      expect(paidStatus.invoice?.receivedGrains).toBe(5000);
      expect(paidStatus.invoice?.remainingGrains).toBe(0);
      expect(paidStatus.invoice?.paidAt).not.toBeNull();
      expect(paidStatus.invoice?.confirmedAt).toBeNull();
      expect(store.isWhitelisted(PK_ALICE)).toBe(true);
      expect(whitelistedEvents).toEqual([{ pubkey: PK_ALICE, status: 'mempool' }]);

      // Confirm transactions on-chain -> transitions mempool -> confirmed via poller
      backend.confirmTransaction(TXID_1, 1);
      backend.confirmTransaction(TXID_2, 1);

      const poller = new PaymentPoller({ store, service });
      const pollRes = await poller.pollOnce();
      expect(pollRes.checked).toBe(1);
      expect(pollRes.whitelisted).toEqual([]); // already whitelisted

      const confirmedStatus = await service.getStatus(PK_ALICE, { skipLiveCheck: true });
      expect(confirmedStatus.whitelisted).toBe(true);
      expect(confirmedStatus.invoice?.status).toBe('confirmed');
      expect(confirmedStatus.invoice?.confirmedGrains).toBe(5000);
      expect(confirmedStatus.invoice?.confirmedAt).not.toBeNull();
    });

    it('refuses 0-conf whitelisting when doubleSpendDetected is true, then admits once confirmed', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const backend = new MockPaymentBackend({ network: 'devnet' });
      const service = new PaymentService({ store, backend, statusCheckDebounceMs: 0 });

      const { status: created } = await service.createOrGetInvoice(PK_BOB);
      const addr = created.invoice!.depositAddress;

      await backend.simulateDeposit({
        addressOrHash: addr,
        amountGrains: 10_000n,
        confirmations: 0,
        txid: TXID_DS,
        doubleSpendDetected: true,
      });

      const flagged = await service.getStatus(NPUB_BOB);
      expect(flagged.whitelisted).toBe(false);
      expect(flagged.invoice?.status).toBe('pending');
      expect(flagged.invoice?.doubleSpendDetected).toBe(true);
      expect(flagged.invoice?.receivedGrains).toBe(0);
      expect(store.isWhitelisted(PK_BOB)).toBe(false);

      // Once confirmed in a block, double-spend risk is resolved and user is whitelisted
      backend.confirmTransaction(TXID_DS, 1);
      const confirmed = await service.getStatus(NPUB_BOB);
      expect(confirmed.whitelisted).toBe(true);
      expect(confirmed.invoice?.status).toBe('confirmed');
      expect(confirmed.invoice?.confirmedGrains).toBe(10_000);
      expect(store.isWhitelisted(PK_BOB)).toBe(true);
    });

    it('debounces live checks on getStatus unless interval elapsed', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const backend = new MockPaymentBackend({ network: 'devnet' });
      const spy = vi.spyOn(backend, 'checkDeposits');
      let fakeNow = 10_000;

      const service = new PaymentService({
        store,
        backend,
        statusCheckDebounceMs: 2_000,
        nowMsFn: () => fakeNow,
      });

      await service.createOrGetInvoice(PK_ALICE);

      await service.getStatus(PK_ALICE);
      expect(spy).toHaveBeenCalledTimes(1);

      fakeNow += 500;
      await service.getStatus(PK_ALICE);
      expect(spy).toHaveBeenCalledTimes(1); // debounced

      fakeNow += 2_000;
      await service.getStatus(PK_ALICE);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Scruple Node RPC Backend (mock HTTP server)
  // ---------------------------------------------------------------------------

  describe('ScrupleRpcPaymentBackend', () => {
    it('uses custom JSON-RPC with Content-Length, dynamic .cookie rotation, O(1) seen_addresses pre-filter, and dsproof refusal', async () => {
      const dir = makeTempDir();
      const cookieFile = join(dir, '.cookie');
      let currentCookie = 'oldcookie'.padEnd(64, '0');
      writeFileSync(cookieFile, `${currentCookie}\n`, 'utf8');

      const allocator = new MockAddressAllocator({ network: 'mainnet' });
      const addrClean = await allocator.allocateAddress(PK_ALICE);
      const addrDoubleSpent = await allocator.allocateAddress(PK_BOB);
      const addrUnseen = await allocator.allocateAddress(PK_CAROL);

      const seenRpcMethods: string[] = [];
      let rotateOnFirstCall = true;
      let dsproofsActive = true;

      const mockRpc = await startTestServer(async (req, res) => {
        expect(req.method).toBe('POST');
        expect(req.headers['content-length']).toBeTruthy();

        // Simulate cookie rotation before first call completes
        if (rotateOnFirstCall) {
          rotateOnFirstCall = false;
          currentCookie = 'newcookie'.padEnd(64, '1');
          writeFileSync(cookieFile, `${currentCookie}\n`, 'utf8');
          res.statusCode = 401;
          res.end('unauthorized');
          return;
        }

        if (req.headers['x-scruple-cookie'] !== currentCookie) {
          res.statusCode = 401;
          res.end('bad cookie');
          return;
        }

        const raw = await readBodyText(req);
        const body = JSON.parse(raw) as { method: string; params: Record<string, unknown> };
        // Must NOT be JSON-RPC 2.0 envelope
        expect('jsonrpc' in body).toBe(false);
        seenRpcMethods.push(body.method);

        res.setHeader('Content-Type', 'application/json');
        if (body.method === 'info') {
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                network: 'mainnet',
                height: 1234,
                mempool_len: 2,
                dust_floor: 5000,
              },
            }),
          );
          return;
        }

        if (body.method === 'seen_addresses') {
          const requested = body.params.addr_hashes as string[];
          const matched = requested.filter(
            (h) => h === addrClean.addrHash || h === addrDoubleSpent.addrHash,
          );
          res.end(JSON.stringify({ ok: true, result: matched }));
          return;
        }

        if (body.method === 'address_history') {
          expect(body.params.include_mempool).toBe(true);
          res.end(
            JSON.stringify({
              ok: true,
              result: [
                {
                  txid: TXID_1,
                  direction: 'received',
                  amount: 5000,
                  confirmations: 0,
                  block_height: null,
                  wallet_outputs: [
                    { out_index: 0, addr_hash: addrClean.addrHash, amount: 5000 },
                  ],
                },
                {
                  txid: TXID_DS,
                  direction: 'received',
                  amount: 7500,
                  confirmations: 0,
                  block_height: null,
                  wallet_outputs: [
                    { out_index: 0, addr_hash: addrDoubleSpent.addrHash, amount: 7500 },
                  ],
                },
              ],
            }),
          );
          return;
        }

        if (body.method === 'dsproofs') {
          res.end(
            JSON.stringify({
              ok: true,
              result: dsproofsActive
                ? [
                    {
                      outpoint: { height: 100, tx_index: 1, out_index: 0 },
                      original_txid: TXID_DS,
                      conflicting_txid: 'f'.repeat(64),
                    },
                  ]
                : [],
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'unknown method' }));
      });
      cleanups.push(mockRpc.close);

      const rpcBackend = new ScrupleRpcPaymentBackend({
        rpcUrl: mockRpc.url,
        network: 'mainnet',
        allocator,
        cookieFile,
      });

      // Health check transparently retries after .cookie rotation on 401
      const health = await rpcBackend.getHealth();
      expect(health).toEqual({
        mode: 'rpc',
        network: 'mainnet',
        reachable: true,
        height: 1234,
        mempoolLen: 2,
        dustFloorGrains: 5000,
      });

      // Unseen-only batch skips address_history & dsproofs completely!
      seenRpcMethods.length = 0;
      const unseenOnly = await rpcBackend.checkDeposits([
        { addrHash: addrUnseen.addrHash, address: addrUnseen.address },
      ]);
      expect(seenRpcMethods).toEqual(['seen_addresses']);
      expect(unseenOnly.get(addrUnseen.addrHash)?.totalReceivedGrains).toBe(0n);

      // Mixed batch: clean 0-conf accepted, dsproof 0-conf refused
      seenRpcMethods.length = 0;
      const mixed = await rpcBackend.checkDeposits([
        { addrHash: addrClean.addrHash, address: addrClean.address },
        { addrHash: addrDoubleSpent.addrHash, address: addrDoubleSpent.address },
        { addrHash: addrUnseen.addrHash, address: addrUnseen.address },
      ]);

      expect(seenRpcMethods).toContain('seen_addresses');
      expect(seenRpcMethods).toContain('address_history');
      expect(seenRpcMethods).toContain('dsproofs');

      const cleanRes = mixed.get(addrClean.addrHash)!;
      expect(cleanRes.totalReceivedGrains).toBe(5000n);
      expect(cleanRes.mempoolGrains).toBe(5000n);
      expect(cleanRes.doubleSpendDetected).toBe(false);
      expect(cleanRes.txid).toBe(TXID_1);

      const dsRes = mixed.get(addrDoubleSpent.addrHash)!;
      expect(dsRes.totalReceivedGrains).toBe(0n);
      expect(dsRes.mempoolGrains).toBe(0n);
      expect(dsRes.doubleSpendDetected).toBe(true);

      // Also verify end-to-end PaymentService refuses dsproof 0-conf via RPC
      const db = openMemDb();
      const store = new PaymentStore(db);
      const service = new PaymentService({ store, backend: rpcBackend, statusCheckDebounceMs: 0 });
      await service.createOrGetInvoice(PK_ALICE);
      await service.createOrGetInvoice(PK_BOB);

      const aliceStatus = await service.getStatus(PK_ALICE);
      expect(aliceStatus.whitelisted).toBe(true);
      expect(aliceStatus.invoice?.status).toBe('mempool');

      const bobStatus = await service.getStatus(PK_BOB);
      expect(bobStatus.whitelisted).toBe(false);
      expect(bobStatus.invoice?.status).toBe('pending');
      expect(bobStatus.invoice?.doubleSpendDetected).toBe(true);

      dsproofsActive = false;
      expect(dsproofsActive).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Scruple Explorer REST Backend (mock HTTP server, mainnet + /testnet)
  // ---------------------------------------------------------------------------

  describe('ScrupleExplorerPaymentBackend', () => {
    it('checks /testnet/api/address and /testnet/api/tx for 0-conf double-spend detection and confirmed deposits', async () => {
      const allocator = new MockAddressAllocator({ network: 'testnet' });
      const addrClean = await allocator.allocateAddress(PK_ALICE);
      const addrDs = await allocator.allocateAddress(PK_BOB);
      const addrConfirmed = await allocator.allocateAddress(PK_CAROL);

      const txEndpointsHit: string[] = [];

      const mockExplorer = await startTestServer((req, res) => {
        const url = req.url ?? '/';
        res.setHeader('Content-Type', 'application/json');

        if (url === '/testnet/api/info') {
          res.end(
            JSON.stringify({
              network: 'testnet',
              height: 88,
              mempool_len: 2,
              dust_floor: 5000,
            }),
          );
          return;
        }

        if (url === `/testnet/api/address/${encodeURIComponent(addrClean.address)}`) {
          res.end(
            JSON.stringify({
              bech32m: addrClean.address,
              hash: addrClean.addrHash,
              network: 'testnet',
              received: '6000',
              history: [
                {
                  txid: TXID_1,
                  direction: 'received',
                  amount: 6000,
                  confirmations: 0,
                  block_height: null,
                  wallet_outputs: [
                    { addr_hash: addrClean.addrHash, amount: 6000, out_index: 0 },
                  ],
                },
              ],
            }),
          );
          return;
        }

        if (url === `/testnet/api/address/${encodeURIComponent(addrDs.address)}`) {
          res.end(
            JSON.stringify({
              bech32m: addrDs.address,
              hash: addrDs.addrHash,
              network: 'testnet',
              received: '5000',
              history: [
                {
                  txid: TXID_DS,
                  direction: 'received',
                  amount: 5000,
                  confirmations: 0,
                  block_height: null,
                  wallet_outputs: [{ addr_hash: addrDs.addrHash, amount: 5000, out_index: 0 }],
                },
              ],
            }),
          );
          return;
        }

        if (url === `/testnet/api/address/${encodeURIComponent(addrConfirmed.address)}`) {
          res.end(
            JSON.stringify({
              bech32m: addrConfirmed.address,
              hash: addrConfirmed.addrHash,
              network: 'testnet',
              received: '5000',
              history: [
                {
                  txid: TXID_2,
                  direction: 'received',
                  amount: 5000,
                  confirmations: 3,
                  block_height: 86,
                  wallet_outputs: [
                    { addr_hash: addrConfirmed.addrHash, amount: 5000, out_index: 1 },
                  ],
                },
              ],
            }),
          );
          return;
        }

        if (url === `/testnet/api/tx/${TXID_1}`) {
          txEndpointsHit.push(TXID_1);
          res.end(JSON.stringify({ txid: TXID_1, confirmations: 0, double_spend_detected: false }));
          return;
        }

        if (url === `/testnet/api/tx/${TXID_DS}`) {
          txEndpointsHit.push(TXID_DS);
          res.end(JSON.stringify({ txid: TXID_DS, confirmations: 0, double_spend_detected: true }));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
      });
      cleanups.push(mockExplorer.close);

      const explorerBackend = new ScrupleExplorerPaymentBackend({
        explorerUrl: `${mockExplorer.url}/testnet`,
        network: 'testnet',
        allocator,
      });

      const health = await explorerBackend.getHealth();
      expect(health).toEqual({
        mode: 'explorer',
        network: 'testnet',
        reachable: true,
        height: 88,
        mempoolLen: 2,
        dustFloorGrains: 5000,
      });

      const results = await explorerBackend.checkDeposits([
        { addrHash: addrClean.addrHash, address: addrClean.address },
        { addrHash: addrDs.addrHash, address: addrDs.address },
        { addrHash: addrConfirmed.addrHash, address: addrConfirmed.address },
      ]);

      // Only 0-conf txids needed `/api/tx/<txid>` double-spend verification
      expect(txEndpointsHit.sort()).toEqual([TXID_1, TXID_DS].sort());

      const clean = results.get(addrClean.addrHash)!;
      expect(clean.totalReceivedGrains).toBe(6000n);
      expect(clean.mempoolGrains).toBe(6000n);
      expect(clean.doubleSpendDetected).toBe(false);

      const ds = results.get(addrDs.addrHash)!;
      expect(ds.totalReceivedGrains).toBe(0n);
      expect(ds.doubleSpendDetected).toBe(true);

      const conf = results.get(addrConfirmed.addrHash)!;
      expect(conf.confirmedGrains).toBe(5000n);
      expect(conf.confirmations).toBe(3);
      expect(conf.doubleSpendDetected).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Background Poller
  // ---------------------------------------------------------------------------

  describe('PaymentPoller', () => {
    it('whitelists pending invoices automatically on background poll interval', async () => {
      const db = openMemDb();
      const mod = createPaymentModule({
        db,
        pollIntervalMs: 100,
        env: { NODE_ENV: 'test', SCRUPLE_PAYMENT_BACKEND: 'mock' },
      });
      cleanups.push(() => mod.stop());

      const { status } = await mod.service.createOrGetInvoice(PK_ALICE);
      await mod.backend.simulateDeposit!({
        addressOrHash: status.invoice!.depositAddress,
        amountGrains: 5000n,
        confirmations: 0,
      });

      expect(mod.store.isWhitelisted(PK_ALICE)).toBe(false);

      mod.start();
      expect(mod.poller.isRunning()).toBe(true);

      // Wait up to 1s for the background poller tick
      const deadline = Date.now() + 1000;
      while (!mod.store.isWhitelisted(PK_ALICE) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      mod.stop();
      expect(mod.poller.isRunning()).toBe(false);
      expect(mod.store.isWhitelisted(PK_ALICE)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // 6. HTTP Router (/api/*) & Dev Simulator Gating
  // ---------------------------------------------------------------------------

  describe('HTTP Router (/api/*)', () => {
    it('serves /api/config, /api/invoice, /api/status/:pubkey, /api/health, and /api/dev/simulate-payment', async () => {
      const db = openMemDb();
      const mod = createPaymentModule({
        db,
        relayUrl: 'ws://localhost:3001',
        corsOrigin: 'http://localhost:5173',
        seedPubkeys: [PK_CAROL],
        invoiceRateLimit: { maxRequests: 5, windowMs: 60_000 },
        env: {
          NODE_ENV: 'development',
          SCRUPLE_PAYMENT_BACKEND: 'mock',
          ENABLE_DEV_PAYMENT_SIMULATOR: 'true',
        },
      });

      const srv = await startTestServer(async (req, res) => {
        const handled = await mod.router(req, res);
        if (!handled) {
          res.statusCode = 404;
          res.end('fallthrough');
        }
      });
      cleanups.push(srv.close);

      // Non-/api route falls through cleanly
      const fallthrough = await fetch(`${srv.url}/other`);
      expect(fallthrough.status).toBe(404);
      expect(await fallthrough.text()).toBe('fallthrough');

      // CORS preflight
      const preflight = await fetch(`${srv.url}/api/invoice`, { method: 'OPTIONS' });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

      // GET /api/config
      const cfgRes = await fetch(`${srv.url}/api/config`);
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as AppConfigResponse;
      expect(cfg.relayUrl).toBe('ws://localhost:3001');
      expect(cfg.requiredGrains).toBe(5000);
      expect(cfg.grainsPerXsl).toBe(100_000_000);
      expect(cfg.symbol).toBe('℈');
      expect(cfg.ticker).toBe('XSL');
      expect(cfg.network).toBe('devnet');
      expect(cfg.paymentBackend).toBe('mock');
      expect(cfg.devSimulateEnabled).toBe(true);
      expect(cfg.categories.length).toBeGreaterThanOrEqual(6);
      expect(cfg.profileRelays.length).toBeGreaterThan(0);

      // POST /api/invoice invalid pubkey -> 400
      const badInv = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: 'not-a-pubkey' }),
      });
      expect(badInv.status).toBe(400);
      expect((await badInv.json()).error).toBe('invalid_pubkey');

      // POST /api/invoice with npub -> 201
      const inv1Res = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: NPUB_ALICE }),
      });
      expect(inv1Res.status).toBe(201);
      const inv1 = (await inv1Res.json()) as InvoiceStatusResponse;
      expect(inv1.pubkey).toBe(PK_ALICE);
      expect(inv1.whitelisted).toBe(false);
      expect(inv1.invoice?.depositAddress.startsWith('dxsl1p')).toBe(true);

      // Repeat POST /api/invoice with hex -> 200 idempotent
      const inv2Res = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_ALICE }),
      });
      expect(inv2Res.status).toBe(200);
      const inv2 = (await inv2Res.json()) as InvoiceStatusResponse;
      expect(inv2.invoice?.id).toBe(inv1.invoice?.id);

      // GET /api/status/:pubkey for seeded pubkey -> whitelisted: true, grantReason: 'seed'
      const carolStatusRes = await fetch(`${srv.url}/api/status/${PK_CAROL}`);
      expect(carolStatusRes.status).toBe(200);
      const carolStatus = (await carolStatusRes.json()) as InvoiceStatusResponse;
      expect(carolStatus.whitelisted).toBe(true);
      expect(carolStatus.grantReason).toBe('seed');

      // GET /api/status/:pubkey invalid -> 400
      const badStatusRes = await fetch(`${srv.url}/api/status/invalid123`);
      expect(badStatusRes.status).toBe(400);

      // POST /api/dev/simulate-payment unknown address -> 404
      const unknownSimRes = await fetch(`${srv.url}/api/dev/simulate-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: formatAddressBech32m('devnet', 1, makeHash('nobody'))!,
          grains: 5000,
        }),
      });
      expect(unknownSimRes.status).toBe(404);

      // POST /api/dev/simulate-payment valid 5,000 grains (0-conf) -> 200 + whitelisted!
      const simRes = await fetch(`${srv.url}/api/dev/simulate-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: inv1.invoice!.depositAddress,
          grains: 5000,
          confirmations: 0,
        }),
      });
      expect(simRes.status).toBe(200);
      const simData = (await simRes.json()) as InvoiceStatusResponse;
      expect(simData.whitelisted).toBe(true);
      expect(simData.invoice?.status).toBe('mempool');
      expect(simData.invoice?.receivedGrains).toBe(5000);

      // GET /api/status/:npub reflects whitelisted status
      const aliceAfter = (await (
        await fetch(`${srv.url}/api/status/${NPUB_ALICE}`)
      ).json()) as InvoiceStatusResponse;
      expect(aliceAfter.whitelisted).toBe(true);

      // GET /api/health
      const healthRes = await fetch(`${srv.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as HealthResponse;
      expect(health.ok).toBe(true);
      expect(health.chain.reachable).toBe(true);
      expect(health.whitelistedCount).toBe(2); // PK_CAROL (seed) + PK_ALICE (payment)
      expect(health.pendingInvoices).toBe(0);

      // Rate limit kicks in after maxRequests (we already made 3 POST /api/invoice calls)
      await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_BOB }),
      });
      await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_BOB }),
      });
      const rateLimited = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_BOB }),
      });
      expect(rateLimited.status).toBe(429);
      expect((await rateLimited.json()).error).toBe('rate_limited');
    });

    it('strictly disables /api/dev/simulate-payment outside mock dev mode (returns 403)', async () => {
      const db = openMemDb();

      // Case 1: NODE_ENV=production even with mock backend
      const prodMod = createPaymentModule({
        db,
        env: {
          NODE_ENV: 'production',
          SCRUPLE_PAYMENT_BACKEND: 'mock',
          ENABLE_DEV_PAYMENT_SIMULATOR: 'true',
          ENABLE_DEV_SIMULATE: 'true',
        },
      });
      expect(prodMod.devSimulateEnabled).toBe(false);

      // Case 2: Explorer backend even in development with ENABLE_DEV_SIMULATE=true
      const explorerBackend = new ScrupleExplorerPaymentBackend({
        network: 'mainnet',
        allocator: new MockAddressAllocator({ network: 'mainnet' }),
      });
      expect(
        resolveDevSimulateEnabled(explorerBackend, true, {
          NODE_ENV: 'development',
          ENABLE_DEV_SIMULATE: 'true',
        }),
      ).toBe(false);

      // Case 3: HTTP 403 when disabled
      const srv = await startTestServer(async (req, res) => {
        await prodMod.router(req, res);
      });
      cleanups.push(srv.close);

      const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as AppConfigResponse;
      expect(cfg.devSimulateEnabled).toBe(false);

      const res = await fetch(`${srv.url}/api/dev/simulate-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: 'dxsl1p...', grains: 5000 }),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('forbidden');
    });

    it('returns 503 pool_exhausted when watch-only address pool runs out', async () => {
      const db = openMemDb();
      const store = new PaymentStore(db);
      const pool = new PoolAddressAllocator({
        store,
        network: 'devnet',
        addresses: [formatAddressBech32m('devnet', 1, makeHash('only-one'))!],
      });
      const backend = new MockPaymentBackend({ network: 'devnet', allocator: pool });
      const mod = createPaymentModule({
        db,
        backend,
        env: { NODE_ENV: 'test' },
      });

      const srv = await startTestServer(async (req, res) => {
        await mod.router(req, res);
      });
      cleanups.push(srv.close);

      const r1 = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_ALICE }),
      });
      expect(r1.status).toBe(201);

      const r2 = await fetch(`${srv.url}/api/invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_BOB }),
      });
      expect(r2.status).toBe(503);
      expect((await r2.json()).error).toBe('pool_exhausted');
    });
  });

  // ---------------------------------------------------------------------------
  // 7. SIP-0002 Scruple eCash Admission (Mainnet-only)
  // ---------------------------------------------------------------------------

  describe('SIP-0002 Scruple eCash Admission (Mainnet-only)', () => {
    const MAINNET_FED = '1'.repeat(64);
    const TESTNET_FED = 'fb6ad303'.padEnd(64, 'a');
    const EVIL_FED = 'f'.repeat(64);

    function makeToken(fedId: string, gatewayUrl: string, amount: number, seedByte: number): string {
      return encodeScashToken({
        fedId,
        gatewayUrl,
        memo: 'admission',
        notes: [
          {
            treeId: 0,
            leafIndex: seedByte,
            amount,
            secret: new Uint8Array(32).fill(seedByte),
          },
        ],
      });
    }

    it('accepts mainnet eCash tokens via POST /api/pay/ecash and rejects testnet, replays, underpayments, untrusted mints, and already-whitelisted keys', async () => {
      const db = openMemDb();
      const ecashRedeemer = new MockEcashRedeemer({
        acceptedNetworks: ['mainnet', 'testnet'],
        mints: [
          { network: 'mainnet', url: 'https://scruple.grownostr.org', federationId: MAINNET_FED },
          { network: 'testnet', url: 'https://testmint.scruple.money', federationId: TESTNET_FED },
        ],
      });
      const mod = createPaymentModule({
        db,
        ecashRedeemer,
        env: { NODE_ENV: 'test', SCRUPLE_PAYMENT_BACKEND: 'mock' },
      });

      const srv = await startTestServer(async (req, res) => {
        await mod.router(req, res);
      });
      cleanups.push(srv.close);

      // 1. /api/config advertises mainnet-only eCash (testnet stripped)
      const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as AppConfigResponse;
      expect(cfg.ecash?.enabled).toBe(true);
      expect(cfg.ecash?.acceptedNetworks).toEqual(['mainnet']);
      expect(cfg.ecash?.mints).toHaveLength(1);
      expect(cfg.ecash?.mints[0].network).toBe('mainnet');

      // 2. Testnet eCash is strictly rejected by federation trust (not URL substring heuristics)
      const testnetTok = makeToken(TESTNET_FED, 'https://testmint.scruple.money', 5_000, 1);
      const rTestnet = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: NPUB_ALICE, token: testnetTok }),
      });
      expect(rTestnet.status).toBe(400);
      expect((await rTestnet.json()).error).toBe('untrusted_federation');
      expect(mod.store.isWhitelisted(PK_ALICE)).toBe(false);

      // 2b. Testnet federation spoofing a neutral/mainnet gateway URL is also rejected
      const spoofedUrlTestnetTok = makeToken(TESTNET_FED, 'https://scruple.grownostr.org', 5_000, 99);
      const rSpoofed = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: NPUB_ALICE, token: spoofedUrlTestnetTok }),
      });
      expect(rSpoofed.status).toBe(400);
      expect((await rSpoofed.json()).error).toBe('untrusted_federation');

      // 2c. MockEcashRedeemer reports enabled: false when all supplied mints are testnet-only
      const testnetOnlyMock = new MockEcashRedeemer({
        acceptedNetworks: ['testnet'],
        mints: [{ network: 'testnet', url: 'https://testmint.scruple.money', federationId: TESTNET_FED }],
      });
      expect(testnetOnlyMock.getConfigDTO().enabled).toBe(false);
      expect(testnetOnlyMock.getConfigDTO().mints).toHaveLength(0);

      // 3. Alice pays with MAINNET eCash -> admitted immediately
      const mainnetTok = makeToken(MAINNET_FED, 'https://scruple.grownostr.org', 5_000, 2);
      const rAlice = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: NPUB_ALICE, token: mainnetTok }),
      });
      expect(rAlice.status).toBe(200);
      const aliceBody = (await rAlice.json()) as InvoiceStatusResponse;
      expect(aliceBody.whitelisted).toBe(true);
      expect(aliceBody.pubkey).toBe(PK_ALICE);
      expect(aliceBody.ecashPayment?.network).toBe('mainnet');
      expect(aliceBody.ecashPayment?.federationId).toBe(MAINNET_FED);
      expect(aliceBody.ecashPayment?.grossGrains).toBe(5_000);
      expect(aliceBody.ecashPayment?.netGrains).toBe(4_999);
      expect(mod.store.isWhitelisted(PK_ALICE)).toBe(true);

      // 4. Replaying the same mainnet token for Bob is rejected (409 ecash_token_spent)
      const rReplay = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_BOB, token: mainnetTok }),
      });
      expect(rReplay.status).toBe(409);
      expect((await rReplay.json()).error).toBe('ecash_token_spent');
      expect(mod.store.isWhitelisted(PK_BOB)).toBe(false);

      // 5. Already-whitelisted Alice submitting another token gets 409 and does NOT burn the token
      const spareTok = makeToken(MAINNET_FED, 'https://scruple.grownostr.org', 5_000, 3);
      const rAlready = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_ALICE, token: spareTok }),
      });
      expect(rAlready.status).toBe(409);
      expect((await rAlready.json()).error).toBe('already_whitelisted');

      // 6. Untrusted federation is rejected (400 untrusted_federation)
      const evilTok = makeToken(EVIL_FED, 'https://evil.example', 5_000, 4);
      const rEvil = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_CAROL, token: evilTok }),
      });
      expect(rEvil.status).toBe(400);
      expect((await rEvil.json()).error).toBe('untrusted_federation');

      // 7. Underpaid token (< 5,000 grains) is rejected (400 insufficient_ecash_amount)
      const smallTok = makeToken(MAINNET_FED, 'https://scruple.grownostr.org', 4_999, 5);
      const rSmall = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_CAROL, token: smallTok }),
      });
      expect(rSmall.status).toBe(400);
      expect((await rSmall.json()).error).toBe('insufficient_ecash_amount');

      // 8. Carol can still redeem spareTok (proving step 5 did not burn it!)
      const rCarol = await fetch(`${srv.url}/api/pay/ecash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: PK_CAROL, token: spareTok }),
      });
      expect(rCarol.status).toBe(200);
      expect(mod.store.isWhitelisted(PK_CAROL)).toBe(true);
    });

    it('CliEcashRedeemer discovers federation_id from trusted mainnet mint /v1/info, rejects testnet, and enforces SSRF policy', async () => {
      expect(isAllowedMintUrl('https://scruple.grownostr.org/', false)).toBe(
        'https://scruple.grownostr.org',
      );
      expect(isAllowedMintUrl('http://127.0.0.1:3338', false)).toBeNull();
      expect(isAllowedMintUrl('http://127.0.0.1:3338', true)).toBe('http://127.0.0.1:3338');
      expect(isAllowedMintUrl('https://169.254.169.254/latest', true)).toBeNull();
      expect(isAllowedMintUrl('https://metadata.google.internal', true)).toBeNull();

      const dir = makeTempDir();
      const cliCalls: Array<{ file: string; args: string[] }> = [];

      const redeemer = new CliEcashRedeemer({
        acceptedNetworks: ['mainnet', 'testnet'],
        mints: [
          { network: 'mainnet', url: 'https://scruple.grownostr.org', federationId: null },
          { network: 'testnet', url: 'https://testmint.scruple.money', federationId: null },
        ],
        walletDirs: {
          mainnet: join(dir, 'mainnet-wallet'),
        },
        fetchFn: async (url) => {
          if (url === 'https://scruple.grownostr.org/v1/info') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                federation_id: MAINNET_FED,
                network: 'mainnet',
                fees: { swap_fee_grains: 1 },
              }),
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        },
        execFn: async (file, args) => {
          cliCalls.push({ file, args });
          if (args.includes('init')) {
            return { stdout: '{"network":"mainnet"}', stderr: '' };
          }
          return {
            stdout: JSON.stringify({
              received_note_id: '9'.repeat(64),
              amount_grains: 4999,
              tree_id: 0,
              leaf_index: 7,
            }),
            stderr: '',
          };
        },
      });

      expect(redeemer.getConfigDTO().acceptedNetworks).toEqual(['mainnet']);
      expect(redeemer.getConfigDTO().mints).toHaveLength(1);

      const testnetTok = makeToken(TESTNET_FED, 'https://scruple.grownostr.org', 5_000, 10);
      await expect(redeemer.redeemToken(testnetTok, 5_000)).rejects.toThrow(
        /not on this relay's trusted mainnet mint list/,
      );

      // Trusted mainnet federation succeeds even if token's untrusted gatewayUrl string contains "testnet"
      const mainnetTok = makeToken(MAINNET_FED, 'https://testnet-named.example', 5_000, 11);
      const mRes = await redeemer.redeemToken(mainnetTok, 5_000);
      expect(mRes.network).toBe('mainnet');
      expect(mRes.federationId).toBe(MAINNET_FED);
      expect(mRes.gatewayUrl).toBe('https://scruple.grownostr.org');
      expect(mRes.netGrains).toBe(4999);
      expect(mRes.feeGrains).toBe(1);

      const receiveCalls = cliCalls.filter((c) => c.args.includes('receive'));
      expect(receiveCalls).toHaveLength(1);
      expect(receiveCalls[0].args).toContain('mainnet');
      expect(receiveCalls[0].args).toContain(join(dir, 'mainnet-wallet'));
    });
  });
});
