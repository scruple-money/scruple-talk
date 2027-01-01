import type { SQLInputValue } from 'node:sqlite';
import type { NostrEvent, NostrFilter } from '@scruple-talk/shared';
import { DEFAULT_RELAY_LIMITS } from './nip11.js';

const SINGLE_LETTER_TAG_FILTER_RE = /^#[a-zA-Z]$/;

export type FilterValidationResult =
  | { ok: true; filter: NostrFilter }
  | { ok: false; error: string };

export interface CompiledSqlQuery {
  sql: string;
  params: SQLInputValue[];
}

/**
 * Validate and normalize a raw NIP-01 filter object, clamping `limit` to `maxLimit`.
 * Preserves exact case sensitivity of single-letter tag filters (`#E` vs `#e`, `#P` vs `#p`, etc.).
 */
export function validateFilter(
  raw: unknown,
  maxLimit = DEFAULT_RELAY_LIMITS.max_limit,
): FilterValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'filter must be a JSON object' };
  }

  const input = raw as Record<string, unknown>;
  const out: NostrFilter = {};

  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids) || !input.ids.every((v) => typeof v === 'string')) {
      return { ok: false, error: 'filter.ids must be an array of strings' };
    }
    out.ids = input.ids.map((s) => s.toLowerCase());
  }

  if (input.authors !== undefined) {
    if (!Array.isArray(input.authors) || !input.authors.every((v) => typeof v === 'string')) {
      return { ok: false, error: 'filter.authors must be an array of strings' };
    }
    out.authors = input.authors.map((s) => s.toLowerCase());
  }

  if (input.kinds !== undefined) {
    if (
      !Array.isArray(input.kinds) ||
      !input.kinds.every((k) => typeof k === 'number' && Number.isSafeInteger(k) && k >= 0)
    ) {
      return { ok: false, error: 'filter.kinds must be an array of non-negative integers' };
    }
    out.kinds = [...input.kinds];
  }

  if (input.since !== undefined) {
    if (typeof input.since !== 'number' || !Number.isSafeInteger(input.since)) {
      return { ok: false, error: 'filter.since must be an integer' };
    }
    out.since = input.since;
  }

  if (input.until !== undefined) {
    if (typeof input.until !== 'number' || !Number.isSafeInteger(input.until)) {
      return { ok: false, error: 'filter.until must be an integer' };
    }
    out.until = input.until;
  }

  if (input.limit !== undefined) {
    if (
      typeof input.limit !== 'number' ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 0
    ) {
      return { ok: false, error: 'filter.limit must be a non-negative integer' };
    }
    out.limit = Math.min(input.limit, maxLimit);
  }

  for (const [key, value] of Object.entries(input)) {
    if (
      key === 'ids' ||
      key === 'authors' ||
      key === 'kinds' ||
      key === 'since' ||
      key === 'until' ||
      key === 'limit'
    ) {
      continue;
    }
    if (SINGLE_LETTER_TAG_FILTER_RE.test(key)) {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        return { ok: false, error: `filter.${key} must be an array of strings` };
      }
      out[key as `#${string}`] = [...value];
    }
  }

  return { ok: true, filter: out };
}

/**
 * In-memory NIP-01 filter match for live WebSocket subscription fanout.
 * All conditions within a filter are logically ANDed; values inside each array are ORed.
 * Single-letter tag names (`#E` vs `#e`, `#P` vs `#p`, `#K` vs `#k`, etc.) are matched
 * with exact case sensitivity.
 */
export function matchesFilter(event: NostrEvent, filter: NostrFilter): boolean {
  if (filter.ids !== undefined) {
    if (!filter.ids.includes(event.id)) {
      return false;
    }
  }

  if (filter.authors !== undefined) {
    if (!filter.authors.includes(event.pubkey)) {
      return false;
    }
  }

  if (filter.kinds !== undefined) {
    if (!filter.kinds.includes(event.kind)) {
      return false;
    }
  }

  if (filter.since !== undefined && event.created_at < filter.since) {
    return false;
  }

  if (filter.until !== undefined && event.created_at > filter.until) {
    return false;
  }

  for (const [key, wantedValues] of Object.entries(filter)) {
    if (!SINGLE_LETTER_TAG_FILTER_RE.test(key) || wantedValues === undefined) {
      continue;
    }
    if (!Array.isArray(wantedValues) || wantedValues.length === 0) {
      return false;
    }
    const tagName = key.slice(1);
    const hasTagMatch = event.tags.some(
      (tag) => tag.length >= 2 && tag[0] === tagName && wantedValues.includes(tag[1]),
    );
    if (!hasTagMatch) {
      return false;
    }
  }

  return true;
}

/**
 * NIP-01 multi-filter match (logical OR across filters in a `REQ`).
 */
export function matchesAnyFilter(event: NostrEvent, filters: readonly NostrFilter[]): boolean {
  for (const filter of filters) {
    if (matchesFilter(event, filter)) {
      return true;
    }
  }
  return false;
}

export interface CompileFilterOptions {
  /** Omit the SQL `LIMIT ?` clause so callers can stream rows and enforce `limit` after visibility filtering. */
  omitLimit?: boolean;
}

/**
 * Compile a validated NIP-01 filter into a safe parameterized SQL query against
 * `events` and `event_tags` using `COLLATE BINARY` for strict case-sensitive
 * single-letter tag lookups (`#E` vs `#e`, `#P` vs `#p`, `#K` vs `#k`, etc.).
 *
 * Returns `null` when the filter is unsatisfiable (e.g., empty array condition,
 * `since > until`, or `limit === 0`).
 */
export function compileFilterToSql(
  filter: NostrFilter,
  maxLimit = DEFAULT_RELAY_LIMITS.max_limit,
  options: CompileFilterOptions = {},
): CompiledSqlQuery | null {
  const effectiveLimit =
    filter.limit !== undefined ? Math.min(filter.limit, maxLimit) : maxLimit;
  if (effectiveLimit <= 0) {
    return null;
  }

  if (
    filter.since !== undefined &&
    filter.until !== undefined &&
    filter.since > filter.until
  ) {
    return null;
  }

  const conditions: string[] = [];
  const params: SQLInputValue[] = [];

  if (filter.ids !== undefined) {
    if (filter.ids.length === 0) return null;
    const placeholders = filter.ids.map(() => '?').join(', ');
    conditions.push(`e.id IN (${placeholders})`);
    params.push(...filter.ids);
  }

  if (filter.authors !== undefined) {
    if (filter.authors.length === 0) return null;
    const placeholders = filter.authors.map(() => '?').join(', ');
    conditions.push(`e.pubkey IN (${placeholders})`);
    params.push(...filter.authors);
  }

  if (filter.kinds !== undefined) {
    if (filter.kinds.length === 0) return null;
    const placeholders = filter.kinds.map(() => '?').join(', ');
    conditions.push(`e.kind IN (${placeholders})`);
    params.push(...filter.kinds);
  }

  if (filter.since !== undefined) {
    conditions.push('e.created_at >= ?');
    params.push(filter.since);
  }

  if (filter.until !== undefined) {
    conditions.push('e.created_at <= ?');
    params.push(filter.until);
  }

  const tagFilters: Array<{ tagName: string; values: string[] }> = [];
  for (const [key, wantedValues] of Object.entries(filter)) {
    if (!SINGLE_LETTER_TAG_FILTER_RE.test(key) || wantedValues === undefined) {
      continue;
    }
    if (!Array.isArray(wantedValues) || wantedValues.length === 0) {
      return null;
    }
    tagFilters.push({ tagName: key.slice(1), values: wantedValues });
  }

  const limitClause = options.omitLimit ? '' : ' LIMIT ?';

  if (tagFilters.length === 0) {
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT e.id, e.kind, e.created_at, e.raw_json FROM events e ${whereClause} ORDER BY e.created_at DESC, e.id ASC${limitClause}`;
    if (!options.omitLimit) {
      params.push(effectiveLimit);
    }
    return { sql, params };
  }

  const joins: string[] = [];
  const tagConditions: string[] = [];
  const tagParams: SQLInputValue[] = [];

  tagFilters.forEach((tf, idx) => {
    const alias = `et${idx}`;
    if (idx > 0) {
      joins.push(`INNER JOIN event_tags ${alias} ON ${alias}.event_id = e.id`);
    }
    const placeholders = tf.values.map(() => '?').join(', ');
    tagConditions.push(
      `${alias}.tag_name COLLATE BINARY = ? AND ${alias}.tag_value COLLATE BINARY IN (${placeholders})`,
    );
    tagParams.push(tf.tagName, ...tf.values);
  });

  const allConditions = [...tagConditions, ...conditions];
  const allParams: SQLInputValue[] = options.omitLimit
    ? [...tagParams, ...params]
    : [...tagParams, ...params, effectiveLimit];
  const joinSql = joins.length > 0 ? ` ${joins.join(' ')}` : '';
  const sql = `SELECT DISTINCT e.id, e.kind, e.created_at, e.raw_json FROM event_tags et0 INNER JOIN events e ON e.id = et0.event_id${joinSql} WHERE ${allConditions.join(' AND ')} ORDER BY e.created_at DESC, e.id ASC${limitClause}`;

  return { sql, params: allParams };
}
