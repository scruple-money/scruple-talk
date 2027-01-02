import type {
  AdminAdsResponse,
  AdminCommunityAdDTO,
  ApiError,
  CommunityAdSettingsDTO,
  CreateCommunityAdRequest,
  PublicAdsResponse,
  UpdateCommunityAdRequest,
  UpdateCommunityAdSettingsRequest,
} from '@scruple-talk/shared';
import { ensureAnalyticsSession } from './analytics-client';
import type { NostrSigner } from './signer';

export class AdminAdsApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdminAdsApiError';
    this.status = status;
    this.code = code;
  }
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractApiError(
  status: number,
  data: unknown,
  fallback?: string,
): { code: string; message: string } {
  const apiErr =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Partial<ApiError>)
      : null;
  return {
    code: typeof apiErr?.error === 'string' && apiErr.error ? apiErr.error : `http_${status}`,
    message:
      typeof apiErr?.message === 'string' && apiErr.message
        ? apiErr.message
        : (fallback ?? `Request failed (${status})`),
  };
}

export async function fetchPublicAds(signal?: AbortSignal): Promise<PublicAdsResponse> {
  const res = await fetch('/api/spotlights', {
    method: 'GET',
    signal,
    headers: { Accept: 'application/json' },
  });
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const { code, message } = extractApiError(res.status, data, 'Failed to load community spotlights.');
    throw new AdminAdsApiError(res.status, code, message);
  }
  return data as PublicAdsResponse;
}

export function recordAdImpression(adId: string): void {
  if (!adId || typeof fetch !== 'function') return;
  const url = `/api/spotlights/${encodeURIComponent(adId)}/view`;
  try {
    void fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
  } catch {
    // Best-effort aggregate metric
  }
}

export function recordAdClick(adId: string): void {
  if (!adId) return;
  const url = `/api/spotlights/${encodeURIComponent(adId)}/visit`;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      if (navigator.sendBeacon(url)) return;
    }
    if (typeof fetch === 'function') {
      void fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
    }
  } catch {
    // Best-effort aggregate metric
  }
}

async function adminRequestJson<T>(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
    signer: NostrSigner | null;
    pubkey: string;
    signal?: AbortSignal;
  },
): Promise<T> {
  const normalizedPubkey = options.pubkey.trim().toLowerCase();
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;

  const doRequest = () =>
    fetch(url, {
      method: options.method,
      credentials: 'same-origin',
      signal: options.signal,
      headers: {
        Accept: 'application/json',
        'X-Scruple-Pubkey': normalizedPubkey,
        ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { body: payload } : {}),
    });

  // Fast path: reuse existing HttpOnly scruple_session cookie without re-prompting signer
  const initialRes = await doRequest();
  const initialData = await parseJsonSafe(initialRes);

  if (initialRes.ok) {
    return initialData as T;
  }

  if (initialRes.status === 403) {
    const { code, message } = extractApiError(
      403,
      initialData,
      'Relay admin privileges are required.',
    );
    throw new AdminAdsApiError(403, code, message);
  }

  if (initialRes.status !== 401) {
    const { code, message } = extractApiError(initialRes.status, initialData);
    throw new AdminAdsApiError(initialRes.status, code, message);
  }

  if (!options.signer) {
    const { code, message } = extractApiError(401, initialData, 'Authentication required.');
    throw new AdminAdsApiError(401, code, message);
  }

  await ensureAnalyticsSession(options.signer, normalizedPubkey);

  const retryRes = await doRequest();
  const retryData = await parseJsonSafe(retryRes);
  if (retryRes.ok) {
    return retryData as T;
  }

  const { code, message } = extractApiError(retryRes.status, retryData);
  throw new AdminAdsApiError(retryRes.status, code, message);
}

export function fetchAdminAds(
  signer: NostrSigner | null,
  pubkey: string,
  signal?: AbortSignal,
): Promise<AdminAdsResponse> {
  return adminRequestJson<AdminAdsResponse>('/api/admin/spotlights', {
    method: 'GET',
    signer,
    pubkey,
    signal,
  });
}

export async function createAdminAd(
  signer: NostrSigner | null,
  pubkey: string,
  input: CreateCommunityAdRequest,
): Promise<AdminCommunityAdDTO> {
  const res = await adminRequestJson<{ ad: AdminCommunityAdDTO }>('/api/admin/spotlights', {
    method: 'POST',
    body: input,
    signer,
    pubkey,
  });
  return res.ad;
}

export async function updateAdminAd(
  signer: NostrSigner | null,
  pubkey: string,
  id: string,
  patch: UpdateCommunityAdRequest,
): Promise<AdminCommunityAdDTO> {
  const res = await adminRequestJson<{ ad: AdminCommunityAdDTO }>(
    `/api/admin/spotlights/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: patch,
      signer,
      pubkey,
    },
  );
  return res.ad;
}

export async function deleteAdminAd(
  signer: NostrSigner | null,
  pubkey: string,
  id: string,
): Promise<void> {
  await adminRequestJson<{ ok: boolean; id: string }>(
    `/api/admin/spotlights/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      signer,
      pubkey,
    },
  );
}

export async function updateAdminAdSettings(
  signer: NostrSigner | null,
  pubkey: string,
  patch: UpdateCommunityAdSettingsRequest,
): Promise<CommunityAdSettingsDTO> {
  const res = await adminRequestJson<{ settings: CommunityAdSettingsDTO }>(
    '/api/admin/spotlights/settings',
    {
      method: 'PUT',
      body: patch,
      signer,
      pubkey,
    },
  );
  return res.settings;
}

export async function reorderAdminAds(
  signer: NostrSigner | null,
  pubkey: string,
  orderedIds: string[],
): Promise<AdminCommunityAdDTO[]> {
  const res = await adminRequestJson<{ ads: AdminCommunityAdDTO[] }>(
    '/api/admin/spotlights/reorder',
    {
      method: 'POST',
      body: { orderedIds },
      signer,
      pubkey,
    },
  );
  return res.ads;
}
