import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_FORUM_CATEGORIES,
  DEFAULT_PROFILE_RELAYS,
  GRAINS_PER_XSL_NUMBER,
  SCRUPLE_SYMBOL,
  SCRUPLE_TICKER,
  type ApiError,
  type AppConfigResponse,
  type ForumCategory,
  type HttpHandler,
  type SimulatePaymentRequest,
  type SimulateTradeTxRequest,
  type TradeAttestRequest,
} from '@scruple-talk/shared';
import { PaymentError, type PaymentService } from './service.js';

export interface PaymentRouterOptions {
  service: PaymentService;
  relayUrl: string;
  devSimulateEnabled: boolean;
  corsOrigin?: string;
  categories?: readonly ForumCategory[];
  profileRelays?: readonly string[];
  /** Base URL (absolute or relative) of the Blossom media server, if enabled. */
  blossomUrl?: string;
  /** Maximum accepted Blossom upload size in bytes. */
  blossomUploadMaxBytes?: number;
  /** Normalized 64-char lowercase hex pubkeys of relay admins. */
  adminPubkeys?: readonly string[];
  /** Relay's 64-char lowercase hex signing pubkey for NIP-29 39000–39003 events. */
  relayPubkey?: string;
  invoiceRateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 16_384;
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

class IpRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  allow(ip: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const timestamps = this.buckets.get(ip) ?? [];
    const recent = timestamps.filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      this.buckets.set(ip, recent);
      return false;
    }
    recent.push(nowMs);
    this.buckets.set(ip, recent);
    return true;
  }
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function setCorsHeaders(res: ServerResponse, corsOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  corsOrigin: string,
): void {
  const payload = JSON.stringify(body);
  setCorsHeaders(res, corsOrigin);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  error: string,
  message: string,
  corsOrigin: string,
): void {
  const dto: ApiError = { error, message };
  sendJson(res, statusCode, dto, corsOrigin);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(
          new PaymentError(
            'payload_too_large',
            `Request body exceeds maximum size of ${maxBytes} bytes.`,
            413,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new PaymentError('invalid_json', 'Request body must be valid JSON.', 400));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createPaymentRouter(options: PaymentRouterOptions): HttpHandler {
  const { service, relayUrl } = options;
  const corsOrigin = options.corsOrigin ?? '*';
  const categories = [...(options.categories ?? DEFAULT_FORUM_CATEGORIES)];
  const profileRelays = [...(options.profileRelays ?? DEFAULT_PROFILE_RELAYS)];
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const rateLimiter = new IpRateLimiter(
    options.invoiceRateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX,
    options.invoiceRateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
  );
  const tradeAttestRateLimiter = new IpRateLimiter(60, 60_000);

  // Strictly require mock backend capability in addition to flag
  const devSimulateEnabled =
    Boolean(options.devSimulateEnabled) &&
    service.backend.mode === 'mock' &&
    typeof service.backend.simulateDeposit === 'function';

  const configPayload: AppConfigResponse = {
    relayUrl,
    requiredGrains: service.requiredGrains,
    grainsPerXsl: GRAINS_PER_XSL_NUMBER,
    currencyName: 'Scruple',
    ticker: SCRUPLE_TICKER,
    symbol: SCRUPLE_SYMBOL,
    unitName: 'grains',
    network: service.backend.network,
    paymentBackend: service.backend.mode,
    devSimulateEnabled,
    categories,
    profileRelays,
    blossomUrl: options.blossomUrl ?? '',
    blossomUploadMaxBytes: options.blossomUploadMaxBytes ?? 0,
    ecash: service.getEcashConfig(),
    adminPubkeys: options.adminPubkeys ? [...options.adminPubkeys] : [],
    relayPubkey: options.relayPubkey ?? '',
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const rawUrl = req.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }
    const pathname = parsedUrl.pathname;

    if (!pathname.startsWith('/api/')) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      setCorsHeaders(res, corsOrigin);
      res.statusCode = 204;
      res.end();
      return true;
    }

    try {
      // GET /api/config
      if (pathname === '/api/config') {
        if (method !== 'GET') {
          sendError(res, 405, 'method_not_allowed', 'Expected GET /api/config.', corsOrigin);
          return true;
        }
        sendJson(res, 200, configPayload, corsOrigin);
        return true;
      }

      // GET /api/health
      if (pathname === '/api/health') {
        if (method !== 'GET') {
          sendError(res, 405, 'method_not_allowed', 'Expected GET /api/health.', corsOrigin);
          return true;
        }
        const health = await service.getHealth();
        sendJson(res, 200, health, corsOrigin);
        return true;
      }

      // POST /api/invoice
      if (pathname === '/api/invoice') {
        if (method !== 'POST') {
          sendError(res, 405, 'method_not_allowed', 'Expected POST /api/invoice.', corsOrigin);
          return true;
        }
        const ip = getClientIp(req);
        if (!rateLimiter.allow(ip)) {
          sendError(
            res,
            429,
            'rate_limited',
            'Too many invoice requests. Please wait a minute and try again.',
            corsOrigin,
          );
          return true;
        }

        const body = await readJsonBody(req, maxBodyBytes);
        const pubkey =
          body && typeof body === 'object' && 'pubkey' in body
            ? (body as { pubkey?: unknown }).pubkey
            : undefined;

        if (typeof pubkey !== 'string') {
          sendError(
            res,
            400,
            'invalid_pubkey',
            'Request body must contain a "pubkey" string (npub1... or 64-char hex).',
            corsOrigin,
          );
          return true;
        }

        const { created, status } = await service.createOrGetInvoice(pubkey);
        sendJson(res, created ? 201 : 200, status, corsOrigin);
        return true;
      }

      // GET /api/status/:pubkey
      if (pathname.startsWith('/api/status/')) {
        const segment = pathname.slice('/api/status/'.length);
        if (!segment || segment.includes('/')) {
          sendError(res, 404, 'not_found', 'API route not found.', corsOrigin);
          return true;
        }
        if (method !== 'GET') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected GET /api/status/:pubkey.',
            corsOrigin,
          );
          return true;
        }

        let decodedPubkey: string;
        try {
          decodedPubkey = decodeURIComponent(segment);
        } catch {
          sendError(res, 400, 'invalid_pubkey', 'Malformed pubkey path parameter.', corsOrigin);
          return true;
        }

        const status = await service.getStatus(decodedPubkey);
        sendJson(res, 200, status, corsOrigin);
        return true;
      }

      // POST /api/pay/ecash
      if (pathname === '/api/pay/ecash') {
        if (method !== 'POST') {
          sendError(res, 405, 'method_not_allowed', 'Expected POST /api/pay/ecash.', corsOrigin);
          return true;
        }
        const ip = getClientIp(req);
        if (!rateLimiter.allow(ip)) {
          sendError(
            res,
            429,
            'rate_limited',
            'Too many payment requests. Please wait a minute and try again.',
            corsOrigin,
          );
          return true;
        }

        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object') {
          sendError(res, 400, 'invalid_input', 'Request body must be a JSON object.', corsOrigin);
          return true;
        }
        const payload = body as { pubkey?: unknown; token?: unknown };
        if (typeof payload.pubkey !== 'string') {
          sendError(
            res,
            400,
            'invalid_pubkey',
            'Request body must contain a "pubkey" string (npub1... or 64-char hex).',
            corsOrigin,
          );
          return true;
        }
        if (typeof payload.token !== 'string') {
          sendError(
            res,
            400,
            'invalid_ecash_token',
            'Request body must contain a "token" string (scashA...).',
            corsOrigin,
          );
          return true;
        }

        const status = await service.payWithEcash({
          pubkey: payload.pubkey,
          token: payload.token,
        });
        sendJson(res, 200, status, corsOrigin);
        return true;
      }

      // GET /api/trade/verify-tx/:txid
      if (pathname.startsWith('/api/trade/verify-tx/')) {
        const segment = pathname.slice('/api/trade/verify-tx/'.length);
        if (!segment || segment.includes('/')) {
          sendError(res, 404, 'not_found', 'API route not found.', corsOrigin);
          return true;
        }
        if (method !== 'GET') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected GET /api/trade/verify-tx/:txid.',
            corsOrigin,
          );
          return true;
        }

        let decodedTxid: string;
        try {
          decodedTxid = decodeURIComponent(segment);
        } catch {
          sendError(res, 400, 'invalid_txid', 'Malformed txid path parameter.', corsOrigin);
          return true;
        }

        const addressParam = parsedUrl.searchParams.get('address') ?? undefined;
        const minGrainsParam = parsedUrl.searchParams.get('minGrains');
        let minGrains: number | undefined;
        if (minGrainsParam !== null && minGrainsParam.trim() !== '') {
          if (!/^\d+$/.test(minGrainsParam.trim())) {
            sendError(
              res,
              400,
              'invalid_input',
              'minGrains query parameter must be a positive integer.',
              corsOrigin,
            );
            return true;
          }
          minGrains = Number(minGrainsParam.trim());
        }

        const result = await service.verifyTradeTx({
          txid: decodedTxid,
          address: addressParam,
          minGrains,
        });
        sendJson(res, 200, result, corsOrigin);
        return true;
      }

      // POST /api/trade/attest-tx
      if (pathname === '/api/trade/attest-tx') {
        if (method !== 'POST') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected POST /api/trade/attest-tx.',
            corsOrigin,
          );
          return true;
        }
        const ip = getClientIp(req);
        if (!tradeAttestRateLimiter.allow(ip)) {
          sendError(
            res,
            429,
            'rate_limited',
            'Too many trade attestation requests. Please wait a minute and try again.',
            corsOrigin,
          );
          return true;
        }

        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object') {
          sendError(res, 400, 'invalid_input', 'Request body must be a JSON object.', corsOrigin);
          return true;
        }
        const payload = body as Partial<TradeAttestRequest>;
        const result = await service.attestTradeTx({
          tradeId: payload.tradeId as string,
          txid: payload.txid as string,
          recipientAddress: payload.recipientAddress,
          minGrains: payload.minGrains,
        });
        sendJson(res, 200, result, corsOrigin);
        return true;
      }

      // GET /api/trade/attestations?tradeIds=id1,id2,...
      if (pathname === '/api/trade/attestations') {
        if (method !== 'GET') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected GET /api/trade/attestations.',
            corsOrigin,
          );
          return true;
        }
        const rawIds = parsedUrl.searchParams.get('tradeIds') ?? '';
        const tradeIds = rawIds
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        const result = service.getTradeAttestations(tradeIds);
        sendJson(res, 200, result, corsOrigin);
        return true;
      }

      // POST /api/dev/simulate-trade-tx
      if (pathname === '/api/dev/simulate-trade-tx') {
        if (method !== 'POST') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected POST /api/dev/simulate-trade-tx.',
            corsOrigin,
          );
          return true;
        }

        if (!devSimulateEnabled) {
          sendError(
            res,
            403,
            'forbidden',
            'Dev trade transaction simulator is disabled outside mock development mode.',
            corsOrigin,
          );
          return true;
        }

        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object') {
          sendError(res, 400, 'invalid_input', 'Request body must be a JSON object.', corsOrigin);
          return true;
        }

        const payload = body as Partial<SimulateTradeTxRequest>;
        const result = await service.simulateTradeTx({
          address: payload.address as string,
          grains: payload.grains as number,
          confirmations: payload.confirmations,
          txid: payload.txid,
          doubleSpendDetected: payload.doubleSpendDetected,
        });
        sendJson(res, 200, result, corsOrigin);
        return true;
      }

      // POST /api/dev/simulate-payment
      if (pathname === '/api/dev/simulate-payment') {
        if (method !== 'POST') {
          sendError(
            res,
            405,
            'method_not_allowed',
            'Expected POST /api/dev/simulate-payment.',
            corsOrigin,
          );
          return true;
        }

        if (!devSimulateEnabled) {
          sendError(
            res,
            403,
            'forbidden',
            'Dev payment simulator is disabled outside mock development mode.',
            corsOrigin,
          );
          return true;
        }

        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object') {
          sendError(res, 400, 'invalid_input', 'Request body must be a JSON object.', corsOrigin);
          return true;
        }

        const payload = body as Partial<SimulatePaymentRequest>;
        const status = await service.simulatePayment({
          address: payload.address as string,
          grains: payload.grains as number,
          confirmations: payload.confirmations,
          txid: payload.txid,
          doubleSpendDetected: payload.doubleSpendDetected,
        });
        sendJson(res, 200, status, corsOrigin);
        return true;
      }

      sendError(res, 404, 'not_found', `Unknown API endpoint: ${pathname}`, corsOrigin);
      return true;
    } catch (err) {
      if (err instanceof PaymentError) {
        sendError(res, err.statusCode, err.code, err.message, corsOrigin);
        return true;
      }
      sendError(
        res,
        500,
        'internal_error',
        err instanceof Error ? err.message : 'Unexpected payment service error.',
        corsOrigin,
      );
      return true;
    }
  };
}
