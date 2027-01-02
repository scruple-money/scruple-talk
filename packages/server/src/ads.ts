import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  COMMUNITY_AD_LIMITS,
  computeAdStatus,
  DEFAULT_COMMUNITY_AD_SETTINGS,
  isSafeAdImageUrl,
  isSafeAdTargetUrl,
  normalizePubkey,
  type AdminAdsResponse,
  type AdminAdsSummaryDTO,
  type AdminCommunityAdDTO,
  type ApiError,
  type CommunityAdLayout,
  type CommunityAdRotationMode,
  type CommunityAdSettingsDTO,
  type CreateCommunityAdRequest,
  type HttpHandler,
  type PublicAdsResponse,
  type PublicCommunityAdDTO,
  type UpdateCommunityAdRequest,
  type UpdateCommunityAdSettingsRequest,
} from '@scruple-talk/shared';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AuthSessionService } from './auth-session.js';

export const COMMUNITY_ADS_SETTINGS_KV_KEY = 'community_ads_settings';
const MAX_ADMIN_BODY_BYTES = 32_768;
const MAX_TRACKER_BUCKETS = 4096;

interface RawAdRow {
  id: string;
  title: string;
  tagline: string;
  badge: string;
  target_url: string;
  image_url: string;
  layout: string;
  active: number;
  weight: number;
  sort_order: number;
  starts_at: number | null;
  ends_at: number | null;
  impressions: number;
  clicks: number;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export class CommunityAdValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_ad') {
    super(message);
    this.name = 'CommunityAdValidationError';
    this.code = code;
  }
}

function isValidLayout(raw: unknown): raw is CommunityAdLayout {
  return raw === 'card' || raw === 'banner';
}

function isValidRotationMode(raw: unknown): raw is CommunityAdRotationMode {
  return raw === 'weighted' || raw === 'sequential' || raw === 'random';
}

function parseOptionalEpochSeconds(raw: unknown, fieldName: string): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new CommunityAdValidationError(`${fieldName} must be a non-negative Unix timestamp in seconds or null.`);
  }
  return raw;
}

function mapRowToAdminDto(row: RawAdRow, nowSec: number): AdminCommunityAdDTO {
  const active = Number(row.active) !== 0;
  const startsAt =
    row.starts_at === null || row.starts_at === undefined ? null : Number(row.starts_at);
  const endsAt =
    row.ends_at === null || row.ends_at === undefined ? null : Number(row.ends_at);
  const layout: CommunityAdLayout = row.layout === 'banner' ? 'banner' : 'card';

  return {
    id: row.id,
    title: row.title,
    tagline: row.tagline,
    badge: row.badge,
    targetUrl: row.target_url,
    imageUrl: row.image_url,
    layout,
    weight: Number(row.weight),
    sortOrder: Number(row.sort_order),
    active,
    startsAt,
    endsAt,
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    status: computeAdStatus({ active, startsAt, endsAt }, nowSec),
  };
}

function toPublicDto(ad: AdminCommunityAdDTO): PublicCommunityAdDTO {
  return {
    id: ad.id,
    title: ad.title,
    tagline: ad.tagline,
    badge: ad.badge,
    targetUrl: ad.targetUrl,
    imageUrl: ad.imageUrl,
    layout: ad.layout,
    weight: ad.weight,
    sortOrder: ad.sortOrder,
  };
}

function sanitizeSettings(raw: unknown): CommunityAdSettingsDTO {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_COMMUNITY_AD_SETTINGS };
  }
  const obj = raw as Partial<CommunityAdSettingsDTO>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_COMMUNITY_AD_SETTINGS.enabled;
  const rotationIntervalSeconds =
    typeof obj.rotationIntervalSeconds === 'number' &&
    Number.isSafeInteger(obj.rotationIntervalSeconds) &&
    obj.rotationIntervalSeconds >= COMMUNITY_AD_LIMITS.minRotationSeconds &&
    obj.rotationIntervalSeconds <= COMMUNITY_AD_LIMITS.maxRotationSeconds
      ? obj.rotationIntervalSeconds
      : DEFAULT_COMMUNITY_AD_SETTINGS.rotationIntervalSeconds;
  const rotationMode = isValidRotationMode(obj.rotationMode)
    ? obj.rotationMode
    : DEFAULT_COMMUNITY_AD_SETTINGS.rotationMode;

  return { enabled, rotationIntervalSeconds, rotationMode };
}

export class CommunityAdsStore {
  private readonly db: DatabaseSync;
  private readonly nowSeconds: () => number;

  private readonly stmtListAll: StatementSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtMaxSortOrder: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;
  private readonly stmtDelete: StatementSync;
  private readonly stmtUpdateOrder: StatementSync;
  private readonly stmtIncrementImpression: StatementSync;
  private readonly stmtIncrementClick: StatementSync;
  private readonly stmtGetKv: StatementSync;
  private readonly stmtUpsertKv: StatementSync;

  constructor(db: DatabaseSync, options?: { nowSeconds?: () => number }) {
    this.db = db;
    this.nowSeconds = options?.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

    this.stmtListAll = this.db.prepare(
      `SELECT id, title, tagline, badge, target_url, image_url, layout, active, weight,
              sort_order, starts_at, ends_at, impressions, clicks, created_by, created_at, updated_at
       FROM community_ads
       ORDER BY sort_order ASC, created_at DESC`,
    );
    this.stmtGetById = this.db.prepare(
      `SELECT id, title, tagline, badge, target_url, image_url, layout, active, weight,
              sort_order, starts_at, ends_at, impressions, clicks, created_by, created_at, updated_at
       FROM community_ads
       WHERE id = ?
       LIMIT 1`,
    );
    this.stmtMaxSortOrder = this.db.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM community_ads',
    );
    this.stmtInsert = this.db.prepare(
      `INSERT INTO community_ads
         (id, title, tagline, badge, target_url, image_url, layout, active, weight,
          sort_order, starts_at, ends_at, impressions, clicks, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );
    this.stmtUpdate = this.db.prepare(
      `UPDATE community_ads
       SET title = ?, tagline = ?, badge = ?, target_url = ?, image_url = ?, layout = ?,
           active = ?, weight = ?, sort_order = ?, starts_at = ?, ends_at = ?,
           impressions = ?, clicks = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDelete = this.db.prepare('DELETE FROM community_ads WHERE id = ?');
    this.stmtUpdateOrder = this.db.prepare(
      'UPDATE community_ads SET sort_order = ?, updated_at = ? WHERE id = ?',
    );
    this.stmtIncrementImpression = this.db.prepare(
      `UPDATE community_ads
       SET impressions = impressions + 1
       WHERE id = ?
         AND active = 1
         AND (starts_at IS NULL OR starts_at <= ?)
         AND (ends_at IS NULL OR ends_at >= ?)`,
    );
    this.stmtIncrementClick = this.db.prepare(
      `UPDATE community_ads
       SET clicks = clicks + 1
       WHERE id = ?
         AND active = 1
         AND (starts_at IS NULL OR starts_at <= ?)
         AND (ends_at IS NULL OR ends_at >= ?)`,
    );
    this.stmtGetKv = this.db.prepare('SELECT value FROM server_kv WHERE key = ? LIMIT 1');
    this.stmtUpsertKv = this.db.prepare(
      `INSERT INTO server_kv (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
  }

  getSettings(): CommunityAdSettingsDTO {
    const row = this.stmtGetKv.get(COMMUNITY_ADS_SETTINGS_KV_KEY) as { value: string } | undefined;
    if (!row) return { ...DEFAULT_COMMUNITY_AD_SETTINGS };
    try {
      return sanitizeSettings(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_COMMUNITY_AD_SETTINGS };
    }
  }

  updateSettings(patch: UpdateCommunityAdSettingsRequest): CommunityAdSettingsDTO {
    const current = this.getSettings();
    let nextEnabled = current.enabled;
    let nextInterval = current.rotationIntervalSeconds;
    let nextMode = current.rotationMode;

    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        throw new CommunityAdValidationError('enabled must be a boolean.');
      }
      nextEnabled = patch.enabled;
    }

    if (patch.rotationIntervalSeconds !== undefined) {
      if (
        typeof patch.rotationIntervalSeconds !== 'number' ||
        !Number.isSafeInteger(patch.rotationIntervalSeconds) ||
        patch.rotationIntervalSeconds < COMMUNITY_AD_LIMITS.minRotationSeconds ||
        patch.rotationIntervalSeconds > COMMUNITY_AD_LIMITS.maxRotationSeconds
      ) {
        throw new CommunityAdValidationError(
          `rotationIntervalSeconds must be an integer between ${COMMUNITY_AD_LIMITS.minRotationSeconds} and ${COMMUNITY_AD_LIMITS.maxRotationSeconds}.`,
        );
      }
      nextInterval = patch.rotationIntervalSeconds;
    }

    if (patch.rotationMode !== undefined) {
      if (!isValidRotationMode(patch.rotationMode)) {
        throw new CommunityAdValidationError(
          'rotationMode must be one of "weighted", "sequential", or "random".',
        );
      }
      nextMode = patch.rotationMode;
    }

    const updated: CommunityAdSettingsDTO = {
      enabled: nextEnabled,
      rotationIntervalSeconds: nextInterval,
      rotationMode: nextMode,
    };
    this.stmtUpsertKv.run(COMMUNITY_ADS_SETTINGS_KV_KEY, JSON.stringify(updated));
    return updated;
  }

  listAll(nowSec = this.nowSeconds()): AdminCommunityAdDTO[] {
    const rows = this.stmtListAll.all() as unknown as RawAdRow[];
    return rows.map((row) => mapRowToAdminDto(row, nowSec));
  }

  listLive(nowSec = this.nowSeconds()): PublicCommunityAdDTO[] {
    return this.listAll(nowSec)
      .filter((ad) => ad.status === 'live')
      .map(toPublicDto);
  }

  getById(id: string, nowSec = this.nowSeconds()): AdminCommunityAdDTO | null {
    const row = this.stmtGetById.get(id) as RawAdRow | undefined;
    return row ? mapRowToAdminDto(row, nowSec) : null;
  }

  getPublicResponse(nowSec = this.nowSeconds()): PublicAdsResponse {
    const settings = this.getSettings();
    const ads = settings.enabled ? this.listLive(nowSec) : [];
    return {
      enabled: settings.enabled,
      settings,
      ads,
    };
  }

  getAdminResponse(nowSec = this.nowSeconds()): AdminAdsResponse {
    const settings = this.getSettings();
    const ads = this.listAll(nowSec);
    const summary: AdminAdsSummaryDTO = {
      totalAds: ads.length,
      liveAds: 0,
      pausedAds: 0,
      scheduledAds: 0,
      expiredAds: 0,
      totalImpressions: 0,
      totalClicks: 0,
    };
    for (const ad of ads) {
      if (ad.status === 'live') summary.liveAds += 1;
      else if (ad.status === 'paused') summary.pausedAds += 1;
      else if (ad.status === 'scheduled') summary.scheduledAds += 1;
      else if (ad.status === 'expired') summary.expiredAds += 1;
      summary.totalImpressions += ad.impressions;
      summary.totalClicks += ad.clicks;
    }
    return { settings, ads, summary };
  }

  create(
    input: CreateCommunityAdRequest,
    createdBy: string,
    nowSec = this.nowSeconds(),
  ): AdminCommunityAdDTO {
    if (typeof input.title !== 'string') {
      throw new CommunityAdValidationError('Title is required.');
    }
    const title = input.title.trim();
    if (title.length === 0 || title.length > COMMUNITY_AD_LIMITS.maxTitleLength) {
      throw new CommunityAdValidationError(
        `Title must be between 1 and ${COMMUNITY_AD_LIMITS.maxTitleLength} characters.`,
      );
    }

    const tagline = typeof input.tagline === 'string' ? input.tagline.trim() : '';
    if (tagline.length > COMMUNITY_AD_LIMITS.maxTaglineLength) {
      throw new CommunityAdValidationError(
        `Tagline must be at most ${COMMUNITY_AD_LIMITS.maxTaglineLength} characters.`,
      );
    }

    const rawBadge =
      typeof input.badge === 'string' ? input.badge.trim() : COMMUNITY_AD_LIMITS.defaultBadge;
    const badge = rawBadge.length > 0 ? rawBadge : COMMUNITY_AD_LIMITS.defaultBadge;
    if (badge.length > COMMUNITY_AD_LIMITS.maxBadgeLength) {
      throw new CommunityAdValidationError(
        `Badge must be at most ${COMMUNITY_AD_LIMITS.maxBadgeLength} characters.`,
      );
    }

    if (!isSafeAdTargetUrl(input.targetUrl)) {
      throw new CommunityAdValidationError(
        'Destination URL must be a valid https://, http://, or relative / path.',
      );
    }
    const targetUrl = input.targetUrl.trim();

    const rawImageUrl = input.imageUrl ?? '';
    if (!isSafeAdImageUrl(rawImageUrl)) {
      throw new CommunityAdValidationError(
        'Image URL must be empty or a valid https://, http://, or /media/... path.',
      );
    }
    const imageUrl = rawImageUrl.trim();

    const layout: CommunityAdLayout = input.layout === undefined ? 'card' : input.layout;
    if (!isValidLayout(layout)) {
      throw new CommunityAdValidationError('Layout must be "card" or "banner".');
    }
    if (layout === 'banner' && imageUrl.length === 0) {
      throw new CommunityAdValidationError('Banner layout requires an image URL or uploaded banner image.');
    }

    const active = input.active === undefined ? true : input.active;
    if (typeof active !== 'boolean') {
      throw new CommunityAdValidationError('active must be a boolean.');
    }

    const weight = input.weight === undefined ? 1 : input.weight;
    if (
      typeof weight !== 'number' ||
      !Number.isSafeInteger(weight) ||
      weight < COMMUNITY_AD_LIMITS.minWeight ||
      weight > COMMUNITY_AD_LIMITS.maxWeight
    ) {
      throw new CommunityAdValidationError(
        `Weight must be an integer between ${COMMUNITY_AD_LIMITS.minWeight} and ${COMMUNITY_AD_LIMITS.maxWeight}.`,
      );
    }

    let sortOrder: number;
    if (input.sortOrder !== undefined) {
      if (typeof input.sortOrder !== 'number' || !Number.isSafeInteger(input.sortOrder)) {
        throw new CommunityAdValidationError('sortOrder must be an integer.');
      }
      sortOrder = input.sortOrder;
    } else {
      const row = this.stmtMaxSortOrder.get() as { max_order: number } | undefined;
      sortOrder = Number(row?.max_order ?? -1) + 1;
    }

    const startsAt = parseOptionalEpochSeconds(input.startsAt, 'startsAt');
    const endsAt = parseOptionalEpochSeconds(input.endsAt, 'endsAt');
    if (startsAt !== null && endsAt !== null && endsAt < startsAt) {
      throw new CommunityAdValidationError('Schedule end time must be on or after start time.');
    }

    const id = randomUUID();
    this.stmtInsert.run(
      id,
      title,
      tagline,
      badge,
      targetUrl,
      imageUrl,
      layout,
      active ? 1 : 0,
      weight,
      sortOrder,
      startsAt,
      endsAt,
      createdBy,
      nowSec,
      nowSec,
    );

    return this.getById(id, nowSec)!;
  }

  update(
    id: string,
    patch: UpdateCommunityAdRequest,
    nowSec = this.nowSeconds(),
  ): AdminCommunityAdDTO | null {
    const existing = this.getById(id, nowSec);
    if (!existing) return null;

    let title = existing.title;
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') {
        throw new CommunityAdValidationError('Title must be a string.');
      }
      title = patch.title.trim();
      if (title.length === 0 || title.length > COMMUNITY_AD_LIMITS.maxTitleLength) {
        throw new CommunityAdValidationError(
          `Title must be between 1 and ${COMMUNITY_AD_LIMITS.maxTitleLength} characters.`,
        );
      }
    }

    let tagline = existing.tagline;
    if (patch.tagline !== undefined) {
      if (typeof patch.tagline !== 'string') {
        throw new CommunityAdValidationError('Tagline must be a string.');
      }
      tagline = patch.tagline.trim();
      if (tagline.length > COMMUNITY_AD_LIMITS.maxTaglineLength) {
        throw new CommunityAdValidationError(
          `Tagline must be at most ${COMMUNITY_AD_LIMITS.maxTaglineLength} characters.`,
        );
      }
    }

    let badge = existing.badge;
    if (patch.badge !== undefined) {
      if (typeof patch.badge !== 'string') {
        throw new CommunityAdValidationError('Badge must be a string.');
      }
      const trimmed = patch.badge.trim();
      badge = trimmed.length > 0 ? trimmed : COMMUNITY_AD_LIMITS.defaultBadge;
      if (badge.length > COMMUNITY_AD_LIMITS.maxBadgeLength) {
        throw new CommunityAdValidationError(
          `Badge must be at most ${COMMUNITY_AD_LIMITS.maxBadgeLength} characters.`,
        );
      }
    }

    let targetUrl = existing.targetUrl;
    if (patch.targetUrl !== undefined) {
      if (!isSafeAdTargetUrl(patch.targetUrl)) {
        throw new CommunityAdValidationError(
          'Destination URL must be a valid https://, http://, or relative / path.',
        );
      }
      targetUrl = patch.targetUrl.trim();
    }

    let imageUrl = existing.imageUrl;
    if (patch.imageUrl !== undefined) {
      if (!isSafeAdImageUrl(patch.imageUrl)) {
        throw new CommunityAdValidationError(
          'Image URL must be empty or a valid https://, http://, or /media/... path.',
        );
      }
      imageUrl = patch.imageUrl.trim();
    }

    let layout = existing.layout;
    if (patch.layout !== undefined) {
      if (!isValidLayout(patch.layout)) {
        throw new CommunityAdValidationError('Layout must be "card" or "banner".');
      }
      layout = patch.layout;
    }

    if (layout === 'banner' && imageUrl.length === 0) {
      throw new CommunityAdValidationError('Banner layout requires an image URL or uploaded banner image.');
    }

    let active = existing.active;
    if (patch.active !== undefined) {
      if (typeof patch.active !== 'boolean') {
        throw new CommunityAdValidationError('active must be a boolean.');
      }
      active = patch.active;
    }

    let weight = existing.weight;
    if (patch.weight !== undefined) {
      if (
        typeof patch.weight !== 'number' ||
        !Number.isSafeInteger(patch.weight) ||
        patch.weight < COMMUNITY_AD_LIMITS.minWeight ||
        patch.weight > COMMUNITY_AD_LIMITS.maxWeight
      ) {
        throw new CommunityAdValidationError(
          `Weight must be an integer between ${COMMUNITY_AD_LIMITS.minWeight} and ${COMMUNITY_AD_LIMITS.maxWeight}.`,
        );
      }
      weight = patch.weight;
    }

    let sortOrder = existing.sortOrder;
    if (patch.sortOrder !== undefined) {
      if (typeof patch.sortOrder !== 'number' || !Number.isSafeInteger(patch.sortOrder)) {
        throw new CommunityAdValidationError('sortOrder must be an integer.');
      }
      sortOrder = patch.sortOrder;
    }

    const startsAt =
      patch.startsAt !== undefined
        ? parseOptionalEpochSeconds(patch.startsAt, 'startsAt')
        : existing.startsAt;
    const endsAt =
      patch.endsAt !== undefined
        ? parseOptionalEpochSeconds(patch.endsAt, 'endsAt')
        : existing.endsAt;

    if (startsAt !== null && endsAt !== null && endsAt < startsAt) {
      throw new CommunityAdValidationError('Schedule end time must be on or after start time.');
    }

    const resetStats = patch.resetStats === true;
    const impressions = resetStats ? 0 : existing.impressions;
    const clicks = resetStats ? 0 : existing.clicks;

    this.stmtUpdate.run(
      title,
      tagline,
      badge,
      targetUrl,
      imageUrl,
      layout,
      active ? 1 : 0,
      weight,
      sortOrder,
      startsAt,
      endsAt,
      impressions,
      clicks,
      nowSec,
      id,
    );

    return this.getById(id, nowSec);
  }

  delete(id: string): boolean {
    const res = this.stmtDelete.run(id);
    return Number(res.changes) > 0;
  }

  reorder(orderedIds: readonly string[], nowSec = this.nowSeconds()): AdminCommunityAdDTO[] {
    if (!Array.isArray(orderedIds)) {
      throw new CommunityAdValidationError('orderedIds must be an array of ad IDs.');
    }
    const existing = this.listAll(nowSec);
    const existingIds = new Set(existing.map((a) => a.id));
    const finalOrder: string[] = [];
    const seen = new Set<string>();

    for (const rawId of orderedIds) {
      if (typeof rawId !== 'string') continue;
      const id = rawId.trim();
      if (existingIds.has(id) && !seen.has(id)) {
        seen.add(id);
        finalOrder.push(id);
      }
    }
    for (const ad of existing) {
      if (!seen.has(ad.id)) {
        seen.add(ad.id);
        finalOrder.push(ad.id);
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < finalOrder.length; i += 1) {
        this.stmtUpdateOrder.run(i, nowSec, finalOrder[i]);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.listAll(nowSec);
  }

  recordImpression(id: string, nowSec = this.nowSeconds()): boolean {
    const res = this.stmtIncrementImpression.run(id, nowSec, nowSec);
    return Number(res.changes) > 0;
  }

  recordClick(id: string, nowSec = this.nowSeconds()): boolean {
    const res = this.stmtIncrementClick.run(id, nowSec, nowSec);
    return Number(res.changes) > 0;
  }
}

export interface CommunityAdsHttpHandlerOptions {
  store: CommunityAdsStore;
  authSession: AuthSessionService;
  adminPubkeys: readonly string[];
  nowSeconds?: () => number;
  nowMs?: () => number;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  cacheControl = 'private, no-store',
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.setHeader('Cache-Control', cacheControl);
  res.end(payload);
}

function sendApiError(res: ServerResponse, statusCode: number, error: string, message: string): void {
  const dto: ApiError = { error, message };
  sendJson(res, statusCode, dto);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        resolve({
          ok: false,
          status: 413,
          error: 'payload_too_large',
          message: `Request body exceeds maximum size of ${maxBytes} bytes.`,
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        resolve({ ok: true, body: JSON.parse(raw) });
      } catch {
        resolve({
          ok: false,
          status: 400,
          error: 'invalid_json',
          message: 'Request body must be valid JSON.',
        });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        error: 'body_read_error',
        message: 'Failed to read request body.',
      });
    });
  });
}

function clientIpKey(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (raw && raw.trim().length > 0) {
    return raw.split(',')[0].trim();
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

export function createCommunityAdsHttpHandler(
  options: CommunityAdsHttpHandlerOptions,
): HttpHandler {
  const { store, authSession } = options;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const nowMs = options.nowMs ?? (() => Date.now());
  const adminPubkeySet = new Set(
    options.adminPubkeys
      .map((pk) => normalizePubkey(pk))
      .filter((pk): pk is string => Boolean(pk)),
  );

  // Simple sliding-window rate limiter for public impression/click counters
  const trackerHits = new Map<string, number[]>();

  function allowTrackerHit(key: string, maxHits: number, windowMs: number): boolean {
    const now = nowMs();
    const cutoff = now - windowMs;
    const existing = trackerHits.get(key) ?? [];
    const recent = existing.filter((t) => t > cutoff);
    if (recent.length >= maxHits) {
      trackerHits.set(key, recent);
      return false;
    }
    recent.push(now);
    trackerHits.set(key, recent);
    if (trackerHits.size > MAX_TRACKER_BUCKETS) {
      const oldest = trackerHits.keys().next().value;
      if (oldest !== undefined) trackerHits.delete(oldest);
    }
    return true;
  }

  function requireAdmin(req: IncomingMessage, res: ServerResponse): string | null {
    const auth = authSession.authenticateWhitelistedRequest(req);
    if (!auth.ok) {
      sendApiError(res, auth.status, auth.error, auth.message);
      return null;
    }
    if (!adminPubkeySet.has(auth.pubkey)) {
      sendApiError(res, 403, 'admin_required', 'Relay admin privileges are required.');
      return null;
    }
    return auth.pubkey;
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return false;
    }

    const isPublicAdsRoute =
      pathname === '/api/ads' ||
      pathname.startsWith('/api/ads/') ||
      pathname === '/api/spotlights' ||
      pathname.startsWith('/api/spotlights/');
    const isAdminAdsRoute =
      pathname === '/api/admin/ads' ||
      pathname.startsWith('/api/admin/ads/') ||
      pathname === '/api/admin/spotlights' ||
      pathname.startsWith('/api/admin/spotlights/');

    if (!isPublicAdsRoute && !isAdminAdsRoute) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Scruple-Pubkey');
      res.end();
      return true;
    }

    // -----------------------------------------------------------------------
    // Public routes:
    //   GET  /api/spotlights           (alias: /api/ads)
    //   POST /api/spotlights/:id/view  (alias: /api/ads/:id/impression)
    //   POST /api/spotlights/:id/visit (alias: /api/ads/:id/click)
    // -----------------------------------------------------------------------
    if (pathname === '/api/ads' || pathname === '/api/spotlights') {
      if (method !== 'GET') {
        sendApiError(res, 405, 'method_not_allowed', 'Expected GET.');
        return true;
      }
      sendJson(res, 200, store.getPublicResponse(nowSeconds()), 'no-cache');
      return true;
    }

    const trackMatch =
      /^\/api\/(?:ads|spotlights)\/([^/]+)\/(impression|click|view|visit)$/.exec(pathname);
    if (trackMatch) {
      if (method !== 'POST') {
        sendApiError(res, 405, 'method_not_allowed', 'Expected POST.');
        return true;
      }
      const adId = decodeURIComponent(trackMatch[1]);
      const rawAction = trackMatch[2];
      const isClick = rawAction === 'click' || rawAction === 'visit';
      const action = isClick ? 'click' : 'impression';
      const ip = clientIpKey(req);
      const bucketKey = `${action}:${ip}:${adId}`;
      const allowed = isClick
        ? allowTrackerHit(bucketKey, 15, 60_000)
        : allowTrackerHit(bucketKey, 60, 60_000);

      if (allowed) {
        if (isClick) {
          store.recordClick(adId, nowSeconds());
        } else {
          store.recordImpression(adId, nowSeconds());
        }
      }

      res.statusCode = 204;
      res.setHeader('Cache-Control', 'no-store');
      res.end();
      return true;
    }

    // -----------------------------------------------------------------------
    // Admin-only routes: /api/admin/spotlights* (alias: /api/admin/ads*)
    // -----------------------------------------------------------------------
    if (!isAdminAdsRoute) {
      return false;
    }

    const adminPubkey = requireAdmin(req, res);
    if (!adminPubkey) {
      return true;
    }

    const normalizedAdminPath = pathname.startsWith('/api/admin/spotlights')
      ? `/api/admin/ads${pathname.slice('/api/admin/spotlights'.length)}`
      : pathname;

    try {
      if (normalizedAdminPath === '/api/admin/ads') {
        if (method === 'GET') {
          sendJson(res, 200, store.getAdminResponse(nowSeconds()));
          return true;
        }
        if (method === 'POST') {
          const parsed = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
          if (!parsed.ok) {
            sendApiError(res, parsed.status, parsed.error, parsed.message);
            return true;
          }
          if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
            sendApiError(res, 400, 'invalid_ad', 'Request body must be a JSON object.');
            return true;
          }
          const created = store.create(
            parsed.body as CreateCommunityAdRequest,
            adminPubkey,
            nowSeconds(),
          );
          sendJson(res, 201, { ad: created });
          return true;
        }
        sendApiError(res, 405, 'method_not_allowed', 'Expected GET or POST.');
        return true;
      }

      if (normalizedAdminPath === '/api/admin/ads/settings') {
        if (method !== 'PUT' && method !== 'PATCH') {
          sendApiError(res, 405, 'method_not_allowed', 'Expected PUT.');
          return true;
        }
        const parsed = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        if (!parsed.ok) {
          sendApiError(res, parsed.status, parsed.error, parsed.message);
          return true;
        }
        if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
          sendApiError(res, 400, 'invalid_settings', 'Request body must be a JSON object.');
          return true;
        }
        const settings = store.updateSettings(parsed.body as UpdateCommunityAdSettingsRequest);
        sendJson(res, 200, { settings });
        return true;
      }

      if (normalizedAdminPath === '/api/admin/ads/reorder') {
        if (method !== 'POST' && method !== 'PUT') {
          sendApiError(res, 405, 'method_not_allowed', 'Expected POST.');
          return true;
        }
        const parsed = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        if (!parsed.ok) {
          sendApiError(res, parsed.status, parsed.error, parsed.message);
          return true;
        }
        const orderedIds =
          parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body)
            ? (parsed.body as { orderedIds?: unknown }).orderedIds
            : undefined;
        if (!Array.isArray(orderedIds)) {
          sendApiError(res, 400, 'invalid_reorder', 'orderedIds must be an array of ad IDs.');
          return true;
        }
        const ads = store.reorder(orderedIds as string[], nowSeconds());
        sendJson(res, 200, { ads });
        return true;
      }

      const itemMatch = /^\/api\/admin\/ads\/([^/]+)$/.exec(normalizedAdminPath);
      if (itemMatch) {
        const adId = decodeURIComponent(itemMatch[1]);
        if (method === 'PATCH' || method === 'PUT') {
          const parsed = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
          if (!parsed.ok) {
            sendApiError(res, parsed.status, parsed.error, parsed.message);
            return true;
          }
          if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
            sendApiError(res, 400, 'invalid_ad', 'Request body must be a JSON object.');
            return true;
          }
          const updated = store.update(
            adId,
            parsed.body as UpdateCommunityAdRequest,
            nowSeconds(),
          );
          if (!updated) {
            sendApiError(res, 404, 'not_found', 'Community ad not found.');
            return true;
          }
          sendJson(res, 200, { ad: updated });
          return true;
        }

        if (method === 'DELETE') {
          const deleted = store.delete(adId);
          if (!deleted) {
            sendApiError(res, 404, 'not_found', 'Community ad not found.');
            return true;
          }
          sendJson(res, 200, { ok: true, id: adId });
          return true;
        }

        sendApiError(res, 405, 'method_not_allowed', 'Expected PATCH or DELETE.');
        return true;
      }

      sendApiError(res, 404, 'not_found', 'Admin ads route not found.');
      return true;
    } catch (err) {
      if (err instanceof CommunityAdValidationError) {
        sendApiError(res, 400, err.code, err.message);
        return true;
      }
      throw err;
    }
  };
}
