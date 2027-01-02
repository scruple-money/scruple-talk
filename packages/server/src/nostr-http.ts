import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  hasProtectedTag,
  normalizePubkey,
  PUBLIC_NOSTR_KINDS,
  SCRUPLE_TIP_CONFIG_KIND,
  SCRUPLE_TIP_KIND,
  verifyPublicNostrEvent,
  type ApiError,
  type HttpHandler,
  type NostrEvent,
  type NostrOverviewDTO,
  type NostrThreadResponseDTO,
} from '@scruple-talk/shared';
import { normalizeTipPeriod, type NostrStore } from './nostr-db.js';
import type { NostrIndexer, NostrIndexerStreamEvent } from './nostr-indexer.js';

export interface NostrHttpHandlerOptions {
  store: NostrStore;
  indexer: NostrIndexer;
}

const MAX_JSON_BODY_BYTES = 256 * 1024;
const ALLOWED_INGEST_KINDS = new Set<number>([
  PUBLIC_NOSTR_KINDS.METADATA,
  PUBLIC_NOSTR_KINDS.TEXT_NOTE,
  PUBLIC_NOSTR_KINDS.DELETION,
  PUBLIC_NOSTR_KINDS.REACTION,
  PUBLIC_NOSTR_KINDS.COMMENT,
  SCRUPLE_TIP_KIND,
  PUBLIC_NOSTR_KINDS.RELAY_LIST,
  SCRUPLE_TIP_CONFIG_KIND,
]);

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  cacheControl = 'no-store',
  headOnly = false,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.setHeader('Cache-Control', cacheControl);
  if (headOnly) {
    res.end();
  } else {
    res.end(payload);
  }
}

function sendError(res: ServerResponse, statusCode: number, error: string, message: string): void {
  const dto: ApiError = { error, message };
  sendJson(res, statusCode, dto, 'no-store');
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Malformed JSON request body.'));
      }
    });
    req.on('error', reject);
  });
}

function parseIntParam(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : fallback;
}

/**
 * Public HTTP REST + SSE handler for `/api/nostr/*` (Scruple Nostr Dashboard & Mini-Client).
 * All reads hit the local SQLite database (`scruple-nostr.sqlite`) directly — never hammering relays on page visits.
 */
export function createNostrHttpHandler(options: NostrHttpHandlerOptions): HttpHandler {
  const { store, indexer } = options;

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    if (!pathname.startsWith('/api/nostr')) {
      return false;
    }

    const query = parsedUrl.searchParams;
    const viewerPubkey = normalizePubkey(query.get('viewer') ?? '');
    const isReadMethod = method === 'GET' || method === 'HEAD';
    const headOnly = method === 'HEAD';

    // GET /api/nostr/stream (Server-Sent Events for live tip & feed pulses)
    if (pathname === '/api/nostr/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`data: ${JSON.stringify({ type: 'hello', health: indexer.getHealth() })}\n\n`);

      const onUpdate = (payload: NostrIndexerStreamEvent) => {
        if (res.writableEnded) return;
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      indexer.events.on('update', onUpdate);

      const keepAlive = setInterval(() => {
        if (res.writableEnded) return;
        res.write(': keepalive\n\n');
      }, 25_000);

      const cleanup = () => {
        clearInterval(keepAlive);
        indexer.events.off('update', onUpdate);
      };
      req.on('close', cleanup);
      req.on('error', cleanup);
      return true;
    }

    // GET /api/nostr/overview?period=30d&fedId=...
    if (pathname === '/api/nostr/overview' && isReadMethod) {
      const period = normalizeTipPeriod(query.get('period'));
      const fedId = query.get('fedId');
      const stats = store.getTipStats(period, undefined, fedId);
      const feed = store.getFeed({
        filter: 'all',
        sort: 'recent',
        limit: 12,
        offset: 0,
        viewerPubkey,
      });
      const ledger = store.getTipLedger({
        period: 'all',
        status: 'verified',
        limit: 12,
        offset: 0,
      });
      const recentlyEnabled = store.getDirectory({
        sort: 'recent',
        limit: 8,
        offset: 0,
      });

      const mergedProfiles = {
        ...stats.profiles,
        ...feed.profiles,
        ...ledger.profiles,
      };
      for (const entry of recentlyEnabled.entries) {
        mergedProfiles[entry.pubkey] = entry.profile;
      }

      const dto: NostrOverviewDTO = {
        stats,
        indexer: indexer.getHealth(),
        recentFeed: feed.items,
        recentTips: ledger.items,
        recentlyEnabled: recentlyEnabled.entries,
        profiles: mergedProfiles,
      };
      sendJson(res, 200, dto, 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/stats?period=24h|7d|30d|90d|1y|all&fedId=...
    if (pathname === '/api/nostr/stats' && isReadMethod) {
      const period = normalizeTipPeriod(query.get('period'));
      const fedId = query.get('fedId');
      sendJson(res, 200, store.getTipStats(period, undefined, fedId), 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/feed
    if (pathname === '/api/nostr/feed' && isReadMethod) {
      const dto = store.getFeed({
        filter: query.get('filter') ?? 'all',
        sort: query.get('sort') ?? 'recent',
        search: query.get('q') ?? '',
        limit: parseIntParam(query.get('limit'), 30),
        offset: parseIntParam(query.get('offset'), 0),
        viewerPubkey,
      });
      sendJson(res, 200, dto, 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/thread/:id
    const threadMatch = pathname.match(/^\/api\/nostr\/thread\/([0-9a-fA-F]{64})$/);
    if (threadMatch && isReadMethod) {
      const eventId = threadMatch[1].toLowerCase();
      let hydratedFromRelays = false;
      if (!headOnly && query.get('refresh') === '1') {
        hydratedFromRelays = await indexer.hydrateThread(eventId);
      }
      const thread = store.getThread(eventId, viewerPubkey);
      // If root isn't in local DB yet, try a one-time rate-limited fetch automatically
      if (!headOnly && !thread.root && !hydratedFromRelays) {
        hydratedFromRelays = await indexer.hydrateThread(eventId);
        const refreshed = store.getThread(eventId, viewerPubkey);
        const dto: NostrThreadResponseDTO = { ...refreshed, hydratedFromRelays };
        sendJson(res, 200, dto, 'no-store', headOnly);
        return true;
      }
      const dto: NostrThreadResponseDTO = { ...thread, hydratedFromRelays };
      sendJson(res, 200, dto, 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/directory
    if (pathname === '/api/nostr/directory' && isReadMethod) {
      const dto = store.getDirectory({
        search: query.get('q') ?? '',
        source: query.get('source') ?? 'all',
        fedId: query.get('fedId') ?? '',
        sort: query.get('sort') ?? 'received',
        limit: parseIntParam(query.get('limit'), 60),
        offset: parseIntParam(query.get('offset'), 0),
      });
      sendJson(res, 200, dto, 'no-store', headOnly);
      return true;
    }

    // POST /api/nostr/directory/lookup
    if (pathname === '/api/nostr/directory/lookup' && method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await readJsonBody(req)) as Record<string, unknown>;
      } catch (err) {
        sendError(res, 400, 'bad_request', err instanceof Error ? err.message : 'Invalid JSON.');
        return true;
      }
      const input = typeof body.input === 'string' ? body.input : '';
      const result = await indexer.lookupAndIndexPubkey(input);
      if (!result.ok) {
        sendError(res, 400, 'invalid_pubkey', result.error);
        return true;
      }
      const profile = store.getProfileDetail(result.pubkey, viewerPubkey);
      sendJson(res, 200, {
        ok: true,
        pubkey: result.pubkey,
        refreshed: result.refreshed,
        profile,
      });
      return true;
    }

    // GET /api/nostr/tips
    if (pathname === '/api/nostr/tips' && isReadMethod) {
      const dto = store.getTipLedger({
        period: query.get('period') ?? 'all',
        status: query.get('status') ?? 'all',
        fedId: query.get('fedId') ?? '',
        pubkey: query.get('pubkey') ?? '',
        limit: parseIntParam(query.get('limit'), 40),
        offset: parseIntParam(query.get('offset'), 0),
      });
      sendJson(res, 200, dto, 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/profiles?pubkeys=pk1,pk2,... (fast SQLite-only batch lookup)
    if (pathname === '/api/nostr/profiles' && isReadMethod) {
      const rawParam = query.get('pubkeys') ?? '';
      const rawList = rawParam
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .slice(0, 100);
      const pubkeys: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawList) {
        const pk = normalizePubkey(raw);
        if (pk && !seen.has(pk)) {
          seen.add(pk);
          pubkeys.push(pk);
        }
      }
      const allProfiles = store.getProfilesMap(pubkeys);
      const populated: Record<string, (typeof allProfiles)[string]> = {};
      for (const [pk, profile] of Object.entries(allProfiles)) {
        if (
          profile.name ||
          profile.displayName ||
          profile.picture ||
          profile.nip05 ||
          profile.about ||
          profile.lud16
        ) {
          populated[pk] = profile;
        }
      }
      sendJson(res, 200, { profiles: populated }, 'public, max-age=30', headOnly);
      return true;
    }

    // GET /api/nostr/profile/:pubkey
    const profileMatch = pathname.match(/^\/api\/nostr\/profile\/([^/]+)$/);
    if (profileMatch && isReadMethod) {
      const rawParam = decodeURIComponent(profileMatch[1]);
      const pk = normalizePubkey(rawParam);
      if (!pk) {
        sendError(res, 400, 'invalid_pubkey', 'Invalid Nostr pubkey or npub.');
        return true;
      }
      if (!headOnly && query.get('refresh') === '1') {
        await indexer.lookupAndIndexPubkey(pk);
      }
      const detail = store.getProfileDetail(pk, viewerPubkey);
      sendJson(res, 200, detail, 'no-store', headOnly);
      return true;
    }

    // GET /api/nostr/relays
    if (pathname === '/api/nostr/relays' && isReadMethod) {
      sendJson(res, 200, indexer.getRelaysSnapshot(), 'no-store', headOnly);
      return true;
    }

    // POST /api/nostr/relays (add custom public wss:// relay)
    if (pathname === '/api/nostr/relays' && method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await readJsonBody(req)) as Record<string, unknown>;
      } catch (err) {
        sendError(res, 400, 'bad_request', err instanceof Error ? err.message : 'Invalid JSON.');
        return true;
      }
      const url = typeof body.url === 'string' ? body.url : '';
      const result = await indexer.addCustomRelay(url);
      if (!result.ok) {
        sendError(res, 400, 'invalid_relay', result.error);
        return true;
      }
      sendJson(res, 201, { ok: true, url: result.url });
      return true;
    }

    // POST /api/nostr/sync
    if (pathname === '/api/nostr/sync' && method === 'POST') {
      const result = await indexer.triggerManualSweep();
      sendJson(res, result.started ? 202 : 200, {
        ...result,
        health: indexer.getHealth(),
      });
      return true;
    }

    // POST /api/nostr/events/ingest — verify & immediately store a client-signed public Nostr event
    if (pathname === '/api/nostr/events/ingest' && method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await readJsonBody(req)) as Record<string, unknown>;
      } catch (err) {
        sendError(res, 400, 'bad_request', err instanceof Error ? err.message : 'Invalid JSON.');
        return true;
      }
      const candidate = (body.event ?? body) as NostrEvent;
      if (!verifyPublicNostrEvent(candidate)) {
        sendError(res, 400, 'invalid_event', 'Event failed canonical id or Schnorr signature verification.');
        return true;
      }
      if (hasProtectedTag(candidate)) {
        sendError(res, 400, 'protected_event', 'NIP-70 protected events cannot be ingested into the public Nostr index.');
        return true;
      }
      if (!ALLOWED_INGEST_KINDS.has(candidate.kind)) {
        sendError(res, 400, 'unsupported_kind', `Event kind ${candidate.kind} is not supported for public ingestion.`);
        return true;
      }

      const forceReason =
        typeof body.forceFeed === 'boolean' && body.forceFeed && (candidate.kind === 1 || candidate.kind === 1111)
          ? 'client'
          : undefined;

      const resIngest = store.ingestEvent(candidate, null, {
        alreadyVerified: true,
        forceFeedMatchReason: forceReason,
      });

      if (resIngest.accepted && !resIngest.duplicate) {
        indexer.emitStream({
          type: candidate.kind === SCRUPLE_TIP_KIND ? 'tip' : 'feed',
          eventId: candidate.id,
          pubkey: candidate.pubkey,
          verifiedGrains: resIngest.tipVerifiedGrainsAdded,
          timestamp: Math.floor(Date.now() / 1000),
        });
      }

      sendJson(res, 200, {
        ok: resIngest.accepted,
        duplicate: resIngest.duplicate,
        eventId: candidate.id,
      });
      return true;
    }

    sendError(res, 404, 'not_found', `Unknown Nostr API route: ${method} ${pathname}`);
    return true;
  };
}
