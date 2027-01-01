import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_MIN_PAYMENT_GRAINS_NUMBER,
  formatXslFromGrains,
  type HttpHandler,
} from '@scruple-talk/shared';

export interface RelayLimits {
  max_message_length: number;
  max_subscriptions: number;
  max_filters: number;
  max_limit: number;
  max_subid_length: number;
  max_event_tags: number;
  max_content_length: number;
}

export const DEFAULT_RELAY_LIMITS: Readonly<RelayLimits> = {
  max_message_length: 65536,
  max_subscriptions: 20,
  max_filters: 10,
  max_limit: 500,
  max_subid_length: 64,
  max_event_tags: 250,
  max_content_length: 32768,
};

export const SUPPORTED_NIPS: readonly number[] = [1, 9, 11, 17, 22, 25, 29, 42, 59, 70];

export interface Nip11FeeEntry {
  amount: number;
  unit: string;
}

export interface Nip11Document {
  name: string;
  description: string;
  pubkey?: string;
  contact?: string;
  supported_nips: number[];
  software: string;
  version: string;
  limitation: RelayLimits & {
    auth_required: true;
    payment_required: true;
    restricted_writes: true;
  };
  payments_url?: string;
  /** Non-standard extension: base URL of the companion Blossom media server. */
  blossom_url?: string;
  fees: {
    admission: Nip11FeeEntry[];
  };
}

export interface Nip11Options {
  name?: string;
  description?: string;
  pubkey?: string;
  contact?: string;
  software?: string;
  version?: string;
  paymentsUrl?: string;
  /** Base URL of the companion Blossom media server, advertised as `blossom_url`. */
  blossomUrl?: string;
  admissionFeeGrains?: number;
  limits?: Partial<RelayLimits>;
  paths?: readonly string[];
}

export function buildNip11Document(options: Nip11Options = {}): Nip11Document {
  const limits: RelayLimits = {
    ...DEFAULT_RELAY_LIMITS,
    ...options.limits,
  };
  const admissionGrains = options.admissionFeeGrains ?? DEFAULT_MIN_PAYMENT_GRAINS_NUMBER;
  const xslEquivalent = formatXslFromGrains(admissionGrains);

  const doc: Nip11Document = {
    name: options.name?.trim() || 'Scruple Talk',
    description:
      options.description?.trim() ||
      `Exclusive NIP-42 + NIP-70 Nostr relay for Scruple community discussions. Requires >= ${admissionGrains.toLocaleString('en-US')} grains (${xslEquivalent} XSL) of Scruple for whitelist admission.`,
    supported_nips: [...SUPPORTED_NIPS],
    software: options.software?.trim() || 'scruple-talk-relay',
    version: options.version?.trim() || '0.1.0',
    limitation: {
      ...limits,
      auth_required: true,
      payment_required: true,
      restricted_writes: true,
    },
    fees: {
      admission: [
        {
          amount: admissionGrains,
          unit: 'grains',
        },
      ],
    },
  };

  if (options.pubkey && options.pubkey.trim().length > 0) {
    doc.pubkey = options.pubkey.trim();
  }
  if (options.contact && options.contact.trim().length > 0) {
    doc.contact = options.contact.trim();
  }
  if (options.paymentsUrl && options.paymentsUrl.trim().length > 0) {
    doc.payments_url = options.paymentsUrl.trim();
  }
  if (options.blossomUrl && options.blossomUrl.trim().length > 0) {
    doc.blossom_url = options.blossomUrl.trim();
  }

  return doc;
}

function acceptsNostrJson(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  if (!accept) return false;
  if (Array.isArray(accept)) {
    return accept.some((h) => h.toLowerCase().includes('application/nostr+json'));
  }
  return accept.toLowerCase().includes('application/nostr+json');
}

function normalizePathname(rawUrl: string | undefined): string {
  try {
    const parsed = new URL(rawUrl ?? '/', 'http://localhost');
    const trimmed = parsed.pathname.replace(/\/+$/, '');
    return trimmed === '' ? '/' : trimmed;
  } catch {
    return '/';
  }
}

/**
 * Create an HTTP handler implementing NIP-11 Relay Information Document.
 * Responds on `GET`/`HEAD` requests to `/` or `/ws` (configurable via `paths`)
 * when `Accept` includes `application/nostr+json`.
 */
export function createNip11Handler(options: Nip11Options = {}): HttpHandler {
  const doc = buildNip11Document(options);
  const body = JSON.stringify(doc);
  const allowedPaths = new Set(
    (options.paths ?? ['/', '/ws']).map((p) => {
      const trimmed = p.replace(/\/+$/, '');
      return trimmed === '' ? '/' : trimmed;
    }),
  );

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return false;
    }

    const pathname = normalizePathname(req.url);
    if (!allowedPaths.has(pathname)) {
      return false;
    }

    if (!acceptsNostrJson(req)) {
      return false;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/nostr+json');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');

    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
    return true;
  };
}
