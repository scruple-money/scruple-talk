import { createServer, type Server as HttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '@scruple-talk/shared/db';
import { DEFAULT_MIN_PAYMENT_GRAINS_NUMBER, normalizePubkey } from '@scruple-talk/shared';
import { createRelayModule, type RelayModule, type RelayModuleConfig } from './index.js';

export interface StandaloneRelayOptions {
  host?: string;
  port?: number;
  databasePath?: string;
  relayPublicUrl?: string;
  seedPubkeys?: string[];
  relayConfig?: Omit<RelayModuleConfig, 'db' | 'relayPublicUrl'>;
}

export interface StandaloneRelayInstance {
  server: HttpServer;
  relayModule: RelayModule;
  db: DatabaseSync;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

/**
 * Boot a self-contained HTTP + WebSocket exclusive Nostr relay (with NIP-11 + SQLite)
 * for standalone operation or isolated integration testing.
 */
export async function startStandaloneRelay(
  options: StandaloneRelayOptions = {},
): Promise<StandaloneRelayInstance> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const db = openDatabase(options.databasePath ?? ':memory:');

  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const publicUrl = options.relayPublicUrl ?? `ws://${host}:${actualPort}`;

  const relayModule = createRelayModule({
    ...options.relayConfig,
    db,
    relayPublicUrl: publicUrl,
  });

  if (options.seedPubkeys && options.seedPubkeys.length > 0) {
    relayModule.whitelistStore.seedPubkeys(options.seedPubkeys);
  }

  server.on('request', async (req, res) => {
    try {
      const handled = await relayModule.nip11Handler(req, res);
      if (handled) return;

      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          error: 'not_found',
          message: 'Connect via WebSocket or request with Accept: application/nostr+json',
        }),
      );
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('Internal Server Error');
      }
    }
  });

  relayModule.attachToServer(server);

  const close = async (): Promise<void> => {
    await relayModule.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    db.close();
  };

  return {
    server,
    relayModule,
    db,
    host,
    port: actualPort,
    url: publicUrl,
    close,
  };
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectExecution()) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number.parseInt(process.env.PORT ?? '3001', 10);
  const databasePath = process.env.DATABASE_PATH ?? './data/scruple-talk.sqlite';
  const relayPublicUrl = process.env.RELAY_PUBLIC_URL ?? `ws://localhost:${port}`;
  const parseList = (raw?: string): string[] =>
    (raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const adminPubkeys = Array.from(
    new Set(
      [...parseList(process.env.ADMIN_NPUBS), ...parseList(process.env.ADMIN_PUBKEYS)]
        .map((pk) => normalizePubkey(pk))
        .filter((pk): pk is string => Boolean(pk)),
    ),
  );
  const seedPubkeys = Array.from(
    new Set([
      ...parseList(process.env.WHITELIST_SEED_PUBKEYS),
      ...parseList(process.env.WHITELIST_SEED_NPUBS),
      ...adminPubkeys,
    ]),
  );
  const relaySecretKey = process.env.RELAY_SECRET_KEY?.trim() || undefined;
  const authWindowSeconds = Number.parseInt(process.env.AUTH_WINDOW_SECONDS ?? '600', 10);
  const admissionFeeGrains = Number.parseInt(
    process.env.SCRUPLE_MIN_PAYMENT_GRAINS ?? String(DEFAULT_MIN_PAYMENT_GRAINS_NUMBER),
    10,
  );

  startStandaloneRelay({
    host,
    port,
    databasePath,
    relayPublicUrl,
    seedPubkeys,
    relayConfig: {
      authWindowSeconds: Number.isFinite(authWindowSeconds) ? authWindowSeconds : 600,
      adminPubkeys,
      relaySecretKey,
      nip11: {
        name: process.env.RELAY_NAME,
        description: process.env.RELAY_DESCRIPTION,
        pubkey: process.env.RELAY_PUBKEY,
        contact: process.env.RELAY_CONTACT,
        admissionFeeGrains: Number.isFinite(admissionFeeGrains)
          ? admissionFeeGrains
          : DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
      },
    },
  })
    .then((instance) => {
      console.log(
        `[scruple-talk-relay] listening on ws://${instance.host}:${instance.port} (public URL: ${instance.url})`,
      );
      const shutdown = () => {
        void instance.close().then(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[scruple-talk-relay] failed to start:', err);
      process.exit(1);
    });
}
