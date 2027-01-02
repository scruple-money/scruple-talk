export type CommunityAdLayout = 'card' | 'banner';

export type CommunityAdRotationMode = 'weighted' | 'sequential' | 'random';

export type CommunityAdStatus = 'live' | 'paused' | 'scheduled' | 'expired';

export const COMMUNITY_AD_LIMITS = {
  maxTitleLength: 80,
  maxTaglineLength: 140,
  maxBadgeLength: 24,
  maxUrlLength: 2048,
  minWeight: 1,
  maxWeight: 10,
  minRotationSeconds: 5,
  maxRotationSeconds: 300,
  defaultRotationSeconds: 12,
  defaultBadge: 'COMMUNITY',
} as const;

export const COMMUNITY_AD_BADGE_PRESETS = [
  'COMMUNITY',
  'WALLET',
  'MINING',
  'EXPLORER',
  'NOSTR',
  'TOOL',
  'MERCHANT',
  'OPEN SOURCE',
] as const;

export interface CommunityAdSettingsDTO {
  enabled: boolean;
  rotationIntervalSeconds: number;
  rotationMode: CommunityAdRotationMode;
}

export interface PublicCommunityAdDTO {
  id: string;
  title: string;
  tagline: string;
  badge: string;
  targetUrl: string;
  imageUrl: string;
  layout: CommunityAdLayout;
  weight: number;
  sortOrder: number;
}

export interface AdminCommunityAdDTO extends PublicCommunityAdDTO {
  active: boolean;
  startsAt: number | null;
  endsAt: number | null;
  impressions: number;
  clicks: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  status: CommunityAdStatus;
}

export interface PublicAdsResponse {
  enabled: boolean;
  settings: CommunityAdSettingsDTO;
  ads: PublicCommunityAdDTO[];
}

export interface AdminAdsSummaryDTO {
  totalAds: number;
  liveAds: number;
  pausedAds: number;
  scheduledAds: number;
  expiredAds: number;
  totalImpressions: number;
  totalClicks: number;
}

export interface AdminAdsResponse {
  settings: CommunityAdSettingsDTO;
  ads: AdminCommunityAdDTO[];
  summary: AdminAdsSummaryDTO;
}

export interface CreateCommunityAdRequest {
  title: string;
  tagline?: string;
  badge?: string;
  targetUrl: string;
  imageUrl?: string;
  layout?: CommunityAdLayout;
  active?: boolean;
  weight?: number;
  sortOrder?: number;
  startsAt?: number | null;
  endsAt?: number | null;
}

export interface UpdateCommunityAdRequest {
  title?: string;
  tagline?: string;
  badge?: string;
  targetUrl?: string;
  imageUrl?: string;
  layout?: CommunityAdLayout;
  active?: boolean;
  weight?: number;
  sortOrder?: number;
  startsAt?: number | null;
  endsAt?: number | null;
  resetStats?: boolean;
}

export interface UpdateCommunityAdSettingsRequest {
  enabled?: boolean;
  rotationIntervalSeconds?: number;
  rotationMode?: CommunityAdRotationMode;
}

export interface ReorderCommunityAdsRequest {
  orderedIds: string[];
}

export const DEFAULT_COMMUNITY_AD_SETTINGS: CommunityAdSettingsDTO = {
  enabled: true,
  rotationIntervalSeconds: COMMUNITY_AD_LIMITS.defaultRotationSeconds,
  rotationMode: 'weighted',
};

/**
 * Validate an ad destination URL. Allows `https://`, `http://`, or a safe
 * in-app relative path starting with `/` (never `//`, `javascript:`, `data:`, etc.).
 */
export function isSafeAdTargetUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > COMMUNITY_AD_LIMITS.maxUrlLength) {
    return false;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return false;
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Validate an optional ad image URL. Empty string is allowed (for text-only
 * cards); non-empty values must be `https://`, `http://`, or a safe relative
 * path starting with `/` (such as `/media/<sha256>.png` on Blossom).
 */
export function isSafeAdImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  return isSafeAdTargetUrl(trimmed);
}

/**
 * Compute an ad's effective runtime status given `active` and optional
 * schedule bounds (`startsAt`, `endsAt` in Unix epoch seconds).
 */
export function computeAdStatus(
  ad: { active: boolean; startsAt: number | null; endsAt: number | null },
  nowSec: number = Math.floor(Date.now() / 1000),
): CommunityAdStatus {
  if (!ad.active) return 'paused';
  if (ad.startsAt !== null && nowSec < ad.startsAt) return 'scheduled';
  if (ad.endsAt !== null && nowSec > ad.endsAt) return 'expired';
  return 'live';
}

/**
 * Select the initial or next ad index according to `rotationMode` and weights.
 * When `ads.length > 1` and `currentIndex >= 0`, avoids immediately repeating
 * the currently shown ad.
 */
export function pickNextAdIndex(
  ads: readonly Pick<PublicCommunityAdDTO, 'weight'>[],
  currentIndex: number,
  mode: CommunityAdRotationMode,
  randomFn: () => number = Math.random,
): number {
  const count = ads.length;
  if (count === 0) return -1;
  if (count === 1) return 0;

  if (mode === 'sequential') {
    if (currentIndex < 0 || currentIndex >= count) return 0;
    return (currentIndex + 1) % count;
  }

  const candidates: Array<{ index: number; weight: number }> = [];
  for (let i = 0; i < count; i += 1) {
    if (i === currentIndex) continue;
    const rawWeight = mode === 'weighted' ? ads[i].weight : 1;
    const weight =
      Number.isFinite(rawWeight) && rawWeight > 0
        ? Math.min(COMMUNITY_AD_LIMITS.maxWeight, Math.max(COMMUNITY_AD_LIMITS.minWeight, rawWeight))
        : 1;
    candidates.push({ index: i, weight });
  }

  if (candidates.length === 0) return 0;

  const totalWeight = candidates.reduce((sum, c) => sum + c.weight, 0);
  const r = Math.min(0.999999999, Math.max(0, randomFn())) * totalWeight;
  let acc = 0;
  for (const candidate of candidates) {
    acc += candidate.weight;
    if (r < acc) return candidate.index;
  }
  return candidates[candidates.length - 1].index;
}
