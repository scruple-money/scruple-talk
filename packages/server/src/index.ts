import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createPaymentModule,
  type CreatePaymentModuleOptions,
  type PaymentModule,
} from '@scruple-talk/payment';
import {
  createRelayModule,
  type RelayModule,
  type RelayModuleConfig,
} from '@scruple-talk/relay';
import {
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  normalizeRelayUrl,
  type HttpHandler,
} from '@scruple-talk/shared';
import { openDatabase, type DatabaseSync } from '@scruple-talk/shared/db';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function parseCommaList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseIntOrDefault(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function defaultClientDistDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../client/dist');
}

function buildAllowedRelayUrls(params: {
  relayPublicUrl: string;
  port: number;
  nodeEnv: string;
  extraUrls: readonly string[];
}): string[] {
  const set = new Set<string>();
  const add = (raw: string): void => {
    const normalized = normalizeRelayUrl(raw);
    if (normalized) set.add(normalized);
  };

  add(params.relayPublicUrl);
  const normPublic = normalizeRelayUrl(params.relayPublicUrl);
  if (normPublic) {
    if (normPublic.endsWith('/ws')) {
      add(normPublic.slice(0, -3));
    } else {
      add(`${normPublic}/ws`);
    }
  }

  add(`ws://localhost:${params.port}`);
  add(`ws://localhost:${params.port}/ws`);
  add(`ws://127.0.0.1:${params.port}`);
  add(`ws://127.0.0.1:${params.port}/ws`);

  if (params.nodeEnv !== 'production') {
    add('ws://localhost:5173');
    add('ws://localhost:5173/ws');
    add('ws://127.0.0.1:5173');
    add('ws://127.0.0.1:5173/ws');
  }

  for (const u of params.extraUrls) {
    add(u);
  }

  return [...set];
}

const DEFAULT_PUBLIC_ORIGIN = 'https://talk.scruple.money';

function normalizePublicOrigin(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${path}`;
  } catch {
    return null;
  }
}

function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return '';
  return raw.split(',')[0]?.trim() ?? '';
}

function resolveRequestPublicOrigin(
  req: IncomingMessage,
  configuredPublicUrl: string | null,
  fallbackOrigin: string,
): string {
  if (configuredPublicUrl) {
    return configuredPublicUrl;
  }

  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase();
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : 'http';

  const rawHost =
    firstHeaderValue(req.headers['x-forwarded-host']) || firstHeaderValue(req.headers.host);
  if (rawHost && /^[a-zA-Z0-9.\-:\[\]]+$/.test(rawHost)) {
    const candidate = normalizePublicOrigin(`${proto}://${rawHost}`);
    if (candidate) {
      return candidate;
    }
  }

  return fallbackOrigin;
}

function injectPublicOriginIntoHtml(html: string, publicOrigin: string): string {
  return html
    .replaceAll('__PUBLIC_URL__', publicOrigin)
    .replaceAll(DEFAULT_PUBLIC_ORIGIN, publicOrigin)
    .replaceAll('content="/og-image.png"', `content="${publicOrigin}/og-image.png"`);
}

function createStaticSpaHandler(
  clientDistDir: string,
  options: { publicUrl: string | null; fallbackOrigin: string },
): HttpHandler {
  const distRoot = resolve(clientDistDir);
  const indexHtmlPath = resolve(distRoot, 'index.html');

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found', message: 'Route not found.' }));
      return true;
    }

    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'bad_request', message: 'Malformed request URL.' }));
      return true;
    }

    if (pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found', message: 'API route not found.' }));
      return true;
    }

    if (!existsSync(indexHtmlPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(
          JSON.stringify({
            error: 'client_not_built',
            message:
              'Scruple Talk web client is not built yet. Run `pnpm --filter @scruple-talk/client build` or start the Vite dev server.',
          }),
        );
      }
      return true;
    }

    const relative = pathname.replace(/^\/+/, '');
    let candidate = relative ? resolve(distRoot, relative) : indexHtmlPath;

    // Prevent path traversal outside distRoot
    if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${sep}`)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'forbidden', message: 'Forbidden path.' }));
      return true;
    }

    let fileToServe: string | null = null;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      fileToServe = candidate;
    } else if (!extname(pathname)) {
      // SPA history fallback for client-side routes (e.g. /c/general-discussion, /t/<id>, /pay)
      fileToServe = indexHtmlPath;
    }

    if (!fileToServe) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found', message: 'Static asset not found.' }));
      return true;
    }

    const ext = extname(fileToServe).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const isHashedAsset =
      fileToServe.startsWith(`${resolve(distRoot, 'assets')}${sep}`) && ext !== '.html';
    const cacheControl = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';

    let body: Buffer;
    if (fileToServe === indexHtmlPath) {
      const rawHtml = await readFile(fileToServe, 'utf8');
      const publicOrigin = resolveRequestPublicOrigin(
        req,
        options.publicUrl,
        options.fallbackOrigin,
      );
      body = Buffer.from(injectPublicOriginIntoHtml(rawHtml, publicOrigin), 'utf8');
    } else {
      body = await readFile(fileToServe);
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
      'Cache-Control': cacheControl,
    });
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
    return true;
  };
}

export interface ScrupleTalkServerOptions {
  env?: Record<string, string | undefined>;
  host?: string;
  port?: number;
  dbPath?: string;
  db?: DatabaseSync;
  publicUrl?: string;
  relayPublicUrl?: string;
  additionalAllowedRelayUrls?: readonly string[];
  clientDistDir?: string;
  startPoller?: boolean;
  seedPubkeys?: string[];
  paymentOptions?: Omit<CreatePaymentModuleOptions, 'db'>;
  relayOptions?: Partial<Omit<RelayModuleConfig, 'db' | 'relayPublicUrl'>>;
}

export interface ScrupleTalkServerInstance {
  httpServer: HttpServer;
  db: DatabaseSync;
  payment: PaymentModule;
  relay: RelayModule;
  host: string;
  port: number;
  httpUrl: string;
  relayUrl: string;
  allowedRelayUrls: string[];
  close: () => Promise<void>;
}

/**
 * Create and start the unified Scruple Talk server (Exclusive NIP-42/NIP-70 Nostr Relay,
 * NIP-11 metadata, Scruple Payment & Mempool Whitelist API, and optional built SPA client).
 */
export async function createScrupleTalkServer(
  options: ScrupleTalkServerOptions = {},
): Promise<ScrupleTalkServerInstance> {
  const env = options.env ?? process.env;
  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  const host = options.host ?? env.HOST?.trim() ?? '127.0.0.1';
  const requestedPort = options.port ?? parseIntOrDefault(env.PORT, 3001);
  const dbPath = options.dbPath ?? env.DATABASE_PATH?.trim() ?? './data/scruple-talk.sqlite';
  const clientDistDir =
    options.clientDistDir ?? env.CLIENT_DIST_DIR?.trim() ?? defaultClientDistDir();

  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(dbPath);

  let activeRequestHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void> = async (
    _req,
    res,
  ) => {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'starting', message: 'Server is starting.' }));
  };

  let activeUpgradeHandler: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean = () =>
    false;

  const httpServer = createServer((req, res) => {
    void activeRequestHandler(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: 'internal_error',
            message: err instanceof Error ? err.message : 'Internal server error',
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const handled = activeUpgradeHandler(req, socket, head);
    if (!handled) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  // Bind first so ephemeral port (port: 0) resolves before constructing relayPublicUrl
  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  const httpUrl = `http://${displayHost}:${boundPort}`;
  const configuredPublicUrl = normalizePublicOrigin(options.publicUrl ?? env.PUBLIC_URL);

  const envRelayPublicUrl = env.RELAY_PUBLIC_URL?.trim();
  const relayPublicUrl =
    options.relayPublicUrl ??
    (envRelayPublicUrl && envRelayPublicUrl.length > 0
      ? envRelayPublicUrl
      : `ws://localhost:${boundPort}`);

  const envAdditionalUrls = parseCommaList(env.RELAY_ADDITIONAL_URLS);
  const allowedRelayUrls = buildAllowedRelayUrls({
    relayPublicUrl,
    port: boundPort,
    nodeEnv,
    extraUrls: [...envAdditionalUrls, ...(options.additionalAllowedRelayUrls ?? [])],
  });

  const requiredGrains =
    options.paymentOptions?.requiredGrains !== undefined
      ? Number(options.paymentOptions.requiredGrains)
      : parseIntOrDefault(env.SCRUPLE_MIN_PAYMENT_GRAINS, DEFAULT_MIN_PAYMENT_GRAINS_NUMBER);

  const seedPubkeys = Array.from(
    new Set([
      ...(options.seedPubkeys ?? []),
      ...(options.paymentOptions?.seedPubkeys ?? []),
      ...parseCommaList(env.WHITELIST_SEED_PUBKEYS),
      ...parseCommaList(env.WHITELIST_SEED_NPUBS),
      ...parseCommaList(env.ADMIN_NPUBS),
    ]),
  );

  const payment = createPaymentModule({
    ...options.paymentOptions,
    db,
    env,
    relayUrl: options.paymentOptions?.relayUrl ?? relayPublicUrl,
    requiredGrains,
    seedPubkeys,
  });

  const authWindowSeconds =
    options.relayOptions?.authWindowSeconds ??
    parseIntOrDefault(env.AUTH_WINDOW_SECONDS, 600);

  const relay = createRelayModule({
    ...options.relayOptions,
    db,
    relayPublicUrl,
    additionalAllowedRelayUrls: allowedRelayUrls,
    wsPaths: options.relayOptions?.wsPaths ?? ['/', '/ws'],
    authWindowSeconds,
    whitelistStore: options.relayOptions?.whitelistStore ?? payment.store,
    nip11: {
      name: env.RELAY_NAME?.trim() || 'Scruple Talk',
      description: env.RELAY_DESCRIPTION?.trim() || undefined,
      pubkey: env.RELAY_PUBKEY?.trim() || undefined,
      contact: env.RELAY_CONTACT?.trim() || undefined,
      paymentsUrl: env.PAYMENTS_URL?.trim() || `${configuredPublicUrl ?? httpUrl}/#pay`,
      admissionFeeGrains: requiredGrains,
      ...options.relayOptions?.nip11,
    },
  });

  const staticHandler = createStaticSpaHandler(clientDistDir, {
    publicUrl: configuredPublicUrl,
    fallbackOrigin: httpUrl,
  });

  activeRequestHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // (a) NIP-11 relay information document (`Accept: application/nostr+json` on / and /ws)
    if (await relay.nip11Handler(req, res)) {
      return;
    }
    // (b) Payment & config REST API (`/api/*`)
    if (await payment.router(req, res)) {
      return;
    }
    // (c) Built SPA client static files + history fallback
    await staticHandler(req, res);
  };

  activeUpgradeHandler = (req, socket, head) => relay.handleUpgrade(req, socket, head);

  if (options.startPoller ?? true) {
    payment.start();
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    payment.stop();
    await relay.close();
    await new Promise<void>((resolveClose, rejectClose) => {
      httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
    if (ownsDb) {
      db.close();
    }
  };

  return {
    httpServer,
    db,
    payment,
    relay,
    host,
    port: boundPort,
    httpUrl,
    relayUrl: relayPublicUrl,
    allowedRelayUrls,
    close,
  };
}

function tryLoadDotEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env'),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      try {
        process.loadEnvFile?.(filePath);
        break;
      } catch {
        // Ignore malformed or unreadable optional .env
      }
    }
  }
}

export async function startServer(
  options: ScrupleTalkServerOptions = {},
): Promise<ScrupleTalkServerInstance> {
  tryLoadDotEnv();
  const instance = await createScrupleTalkServer(options);

  const shutdown = (signal: string): void => {
    console.log(`[scruple-talk] Received ${signal}, shutting down gracefully...`);
    void instance
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('[scruple-talk] Error during shutdown:', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  console.log(
    `[scruple-talk] Listening on ${instance.httpUrl} | Relay: ${instance.relayUrl} | Backend: ${instance.payment.backend.mode} (${instance.payment.backend.network}) | Whitelisted: ${instance.payment.store.count()}`,
  );

  return instance;
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  void startServer().catch((err) => {
    console.error('[scruple-talk] Failed to start server:', err);
    process.exit(1);
  });
}
