import type {
  ApiError,
  NostrDirectoryResponseDTO,
  NostrEvent,
  NostrFeedResponseDTO,
  NostrOverviewDTO,
  NostrProfileDetailDTO,
  NostrRelaysResponseDTO,
  NostrThreadResponseDTO,
  NostrTipLedgerResponseDTO,
  NostrTipPeriod,
  NostrTipStatsDTO,
} from '@scruple-talk/shared';

async function fetchNostrJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const err = (await res.json()) as Partial<ApiError>;
      if (err?.message) message = err.message;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export function fetchNostrOverview(
  period: NostrTipPeriod,
  viewerPubkey?: string | null,
  fedId?: string | null,
): Promise<NostrOverviewDTO> {
  const params = new URLSearchParams({ period });
  if (viewerPubkey) params.set('viewer', viewerPubkey);
  if (fedId) params.set('fedId', fedId);
  return fetchNostrJson<NostrOverviewDTO>(`/api/nostr/overview?${params.toString()}`);
}

export function fetchNostrStats(
  period: NostrTipPeriod,
  fedId?: string | null,
): Promise<NostrTipStatsDTO> {
  const params = new URLSearchParams({ period });
  if (fedId) params.set('fedId', fedId);
  return fetchNostrJson<NostrTipStatsDTO>(`/api/nostr/stats?${params.toString()}`);
}

export function fetchNostrFeed(params: {
  filter?: string;
  sort?: string;
  q?: string;
  limit?: number;
  offset?: number;
  viewerPubkey?: string | null;
}): Promise<NostrFeedResponseDTO> {
  const sp = new URLSearchParams();
  if (params.filter) sp.set('filter', params.filter);
  if (params.sort) sp.set('sort', params.sort);
  if (params.q) sp.set('q', params.q);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.offset !== undefined) sp.set('offset', String(params.offset));
  if (params.viewerPubkey) sp.set('viewer', params.viewerPubkey);
  return fetchNostrJson<NostrFeedResponseDTO>(`/api/nostr/feed?${sp.toString()}`);
}

export function fetchNostrThread(
  eventId: string,
  options?: { refresh?: boolean; viewerPubkey?: string | null },
): Promise<NostrThreadResponseDTO> {
  const sp = new URLSearchParams();
  if (options?.refresh) sp.set('refresh', '1');
  if (options?.viewerPubkey) sp.set('viewer', options.viewerPubkey);
  const qs = sp.toString();
  return fetchNostrJson<NostrThreadResponseDTO>(
    `/api/nostr/thread/${encodeURIComponent(eventId)}${qs ? `?${qs}` : ''}`,
  );
}

export function fetchNostrDirectory(params: {
  q?: string;
  source?: string;
  fedId?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}): Promise<NostrDirectoryResponseDTO> {
  const sp = new URLSearchParams();
  if (params.q) sp.set('q', params.q);
  if (params.source) sp.set('source', params.source);
  if (params.fedId) sp.set('fedId', params.fedId);
  if (params.sort) sp.set('sort', params.sort);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.offset !== undefined) sp.set('offset', String(params.offset));
  return fetchNostrJson<NostrDirectoryResponseDTO>(`/api/nostr/directory?${sp.toString()}`);
}

export function lookupNostrPubkey(
  input: string,
  viewerPubkey?: string | null,
): Promise<{ ok: boolean; pubkey: string; refreshed: boolean; profile: NostrProfileDetailDTO | null }> {
  const sp = viewerPubkey ? `?viewer=${encodeURIComponent(viewerPubkey)}` : '';
  return fetchNostrJson(`/api/nostr/directory/lookup${sp}`, {
    method: 'POST',
    body: JSON.stringify({ input }),
  });
}

export function fetchNostrTipsLedger(params: {
  period?: NostrTipPeriod;
  status?: string;
  fedId?: string;
  pubkey?: string;
  limit?: number;
  offset?: number;
}): Promise<NostrTipLedgerResponseDTO> {
  const sp = new URLSearchParams();
  if (params.period) sp.set('period', params.period);
  if (params.status) sp.set('status', params.status);
  if (params.fedId) sp.set('fedId', params.fedId);
  if (params.pubkey) sp.set('pubkey', params.pubkey);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.offset !== undefined) sp.set('offset', String(params.offset));
  return fetchNostrJson<NostrTipLedgerResponseDTO>(`/api/nostr/tips?${sp.toString()}`);
}

export function fetchNostrProfileDetail(
  pubkey: string,
  options?: { refresh?: boolean; viewerPubkey?: string | null },
): Promise<NostrProfileDetailDTO | null> {
  const sp = new URLSearchParams();
  if (options?.refresh) sp.set('refresh', '1');
  if (options?.viewerPubkey) sp.set('viewer', options.viewerPubkey);
  const qs = sp.toString();
  return fetchNostrJson<NostrProfileDetailDTO | null>(
    `/api/nostr/profile/${encodeURIComponent(pubkey)}${qs ? `?${qs}` : ''}`,
  );
}

export function fetchNostrRelays(): Promise<NostrRelaysResponseDTO> {
  return fetchNostrJson<NostrRelaysResponseDTO>('/api/nostr/relays');
}

export function addNostrCustomRelay(url: string): Promise<{ ok: boolean; url: string }> {
  return fetchNostrJson('/api/nostr/relays', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function triggerNostrSync(): Promise<{ started: boolean; reason?: string }> {
  return fetchNostrJson('/api/nostr/sync', { method: 'POST' });
}

export function ingestPublicNostrEvent(
  event: NostrEvent,
  forceFeed = false,
): Promise<{ ok: boolean; duplicate: boolean; eventId: string }> {
  return fetchNostrJson('/api/nostr/events/ingest', {
    method: 'POST',
    body: JSON.stringify({ event, forceFeed }),
  });
}

export interface NostrStreamPulse {
  type: 'hello' | 'tip' | 'feed' | 'config' | 'sync';
  eventId?: string;
  pubkey?: string;
  verifiedGrains?: number;
  timestamp?: number;
}

/** Subscribe to live SSE pulses from the Scruple Nostr indexer. */
export function subscribeNostrStream(onPulse: (pulse: NostrStreamPulse) => void): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }
  const source = new EventSource('/api/nostr/stream');
  source.onmessage = (ev) => {
    try {
      const parsed = JSON.parse(ev.data) as NostrStreamPulse;
      if (parsed && typeof parsed.type === 'string') {
        onPulse(parsed);
      }
    } catch {
      // ignore malformed SSE frame
    }
  };
  return () => {
    source.close();
  };
}
