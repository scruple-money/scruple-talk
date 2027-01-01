import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { NOSTR_KINDS, type NostrEvent, type NostrFilter } from '@scruple-talk/shared';
import { compileFilterToSql } from './filters.js';
import { DEFAULT_RELAY_LIMITS } from './nip11.js';

const SINGLE_LETTER_RE = /^[a-zA-Z]$/;
const LOWER_HEX_64_RE = /^[0-9a-f]{64}$/;

export function isEphemeralKind(kind: number): boolean {
  return kind >= 20000 && kind < 30000;
}

export function isReplaceableKind(kind: number): boolean {
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000);
}

export function isAddressableKind(kind: number): boolean {
  return kind >= 30000 && kind < 40000;
}

export function extractDTag(event: Pick<NostrEvent, 'tags'>): string {
  const found = event.tags.find((t) => t.length >= 1 && t[0] === 'd');
  return found && typeof found[1] === 'string' ? found[1] : '';
}

export type StoreEventResult =
  | { status: 'stored'; event: NostrEvent; deletedIds: string[] }
  | { status: 'ephemeral'; event: NostrEvent }
  | { status: 'duplicate'; event: NostrEvent }
  | { status: 'deleted_tombstone'; reason: string }
  | { status: 'superseded'; reason: string };

interface EventIdCreatedRow {
  id: string;
  created_at: number;
}

interface TargetEventRow {
  id: string;
  pubkey: string;
  kind: number;
}

interface RawEventRow {
  id: string;
  kind: number;
  created_at: number;
  raw_json: string;
}

export interface RawStoredEvent {
  id: string;
  kind: number;
  created_at: number;
  raw_json: string;
}

export type EventMutationListener = (event: NostrEvent) => void;

export interface SQLiteEventStoreOptions {
  onEventMutated?: EventMutationListener;
}

const MUTATION_TRACKED_KINDS = new Set<number>([
  NOSTR_KINDS.FORUM_TOPIC,
  NOSTR_KINDS.FORUM_REPLY,
  NOSTR_KINDS.REACTION,
  NOSTR_KINDS.DELETION,
]);

/**
 * Determine if `incoming` strictly beats `existing` per NIP-01 replaceable rules:
 * higher `created_at` wins; on exact tie, lexicographically smaller `id` wins.
 */
function incomingWinsTieBreak(
  incoming: Pick<NostrEvent, 'id' | 'created_at'>,
  existing: { id: string; created_at: number },
): boolean {
  if (incoming.created_at > existing.created_at) return true;
  if (incoming.created_at < existing.created_at) return false;
  return incoming.id < existing.id;
}

/**
 * SQLite-backed Nostr event store (`node:sqlite` `DatabaseSync`) handling:
 * - Idempotent event inserts and single-letter `event_tags` indexing (`COLLATE BINARY`)
 * - Replaceable (`0`, `3`, `10000–19999`) & addressable (`30000–39999`) replacement
 * - Ephemeral (`20000–29999`) pass-through without persistence
 * - NIP-09 (`kind: 5`) deletion with author verification and tombstones in `deleted_events`
 * - Indexed NIP-01 filter queries
 */
export class SQLiteEventStore {
  readonly db: DatabaseSync;
  private readonly stmtHasEvent: StatementSync;
  private readonly stmtGetRawById: StatementSync;
  private readonly stmtGetTargetById: StatementSync;
  private readonly stmtIsDeletedForAuthor: StatementSync;
  private readonly stmtIsDeletedAny: StatementSync;
  private readonly stmtSelectReplaceable: StatementSync;
  private readonly stmtDeleteReplaceable: StatementSync;
  private readonly stmtSelectAddressable: StatementSync;
  private readonly stmtDeleteAddressable: StatementSync;
  private readonly stmtSelectAddressableBefore: StatementSync;
  private readonly stmtInsertEvent: StatementSync;
  private readonly stmtInsertTag: StatementSync;
  private readonly stmtDeleteEventById: StatementSync;
  private readonly stmtInsertTombstone: StatementSync;
  private readonly stmtCountEvents: StatementSync;
  private readonly mutationListeners = new Set<EventMutationListener>();

  constructor(db: DatabaseSync, options?: SQLiteEventStoreOptions) {
    this.db = db;
    if (options?.onEventMutated) {
      this.mutationListeners.add(options.onEventMutated);
    }
    this.stmtHasEvent = db.prepare('SELECT 1 AS found FROM events WHERE id = ? LIMIT 1');
    this.stmtGetRawById = db.prepare('SELECT raw_json FROM events WHERE id = ? LIMIT 1');
    this.stmtGetTargetById = db.prepare(
      'SELECT id, pubkey, kind FROM events WHERE id = ? LIMIT 1',
    );
    this.stmtIsDeletedForAuthor = db.prepare(
      'SELECT 1 AS found FROM deleted_events WHERE target_id = ? AND author_pubkey = ? LIMIT 1',
    );
    this.stmtIsDeletedAny = db.prepare(
      'SELECT 1 AS found FROM deleted_events WHERE target_id = ? LIMIT 1',
    );
    this.stmtSelectReplaceable = db.prepare(
      'SELECT id, created_at FROM events WHERE pubkey = ? AND kind = ?',
    );
    this.stmtDeleteReplaceable = db.prepare(
      'DELETE FROM events WHERE pubkey = ? AND kind = ?',
    );
    this.stmtSelectAddressable = db.prepare(
      'SELECT id, created_at FROM events WHERE pubkey = ? AND kind = ? AND d_tag = ?',
    );
    this.stmtDeleteAddressable = db.prepare(
      'DELETE FROM events WHERE pubkey = ? AND kind = ? AND d_tag = ?',
    );
    this.stmtSelectAddressableBefore = db.prepare(
      'SELECT id FROM events WHERE pubkey = ? AND kind = ? AND d_tag = ? AND created_at <= ?',
    );
    this.stmtInsertEvent = db.prepare(
      `INSERT INTO events (id, pubkey, created_at, kind, d_tag, tags_json, content, sig, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsertTag = db.prepare(
      'INSERT INTO event_tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)',
    );
    this.stmtDeleteEventById = db.prepare('DELETE FROM events WHERE id = ?');
    this.stmtInsertTombstone = db.prepare(
      `INSERT OR IGNORE INTO deleted_events (target_id, author_pubkey, deletion_id, deleted_at)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtCountEvents = db.prepare('SELECT COUNT(*) AS cnt FROM events');
  }

  /**
   * Register a callback invoked after `saveEvent()` commits a new forum/analytics-affecting
   * event (`kind: 11 | 1111 | 7 | 5`). Returns an unsubscribe function.
   */
  addMutationListener(listener: EventMutationListener): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }

  private notifyMutationListeners(event: NostrEvent): void {
    if (this.mutationListeners.size === 0 || !MUTATION_TRACKED_KINDS.has(event.kind)) {
      return;
    }
    for (const listener of this.mutationListeners) {
      try {
        listener(event);
      } catch {
        // Keep relay storage isolated from downstream listener failures
      }
    }
  }

  saveEvent(event: NostrEvent): StoreEventResult {
    if (isEphemeralKind(event.kind)) {
      return { status: 'ephemeral', event };
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Block re-insertion of previously deleted events (NIP-09 tombstone)
      if (this.stmtIsDeletedForAuthor.get(event.id, event.pubkey) !== undefined) {
        this.db.exec('ROLLBACK');
        return {
          status: 'deleted_tombstone',
          reason: 'blocked: event was previously deleted by author',
        };
      }

      // 2. Idempotent duplicate check
      if (this.stmtHasEvent.get(event.id) !== undefined) {
        this.db.exec('ROLLBACK');
        return { status: 'duplicate', event };
      }

      // 3. Replaceable events (0, 3, 10000-19999)
      if (isReplaceableKind(event.kind)) {
        const existingRows = this.stmtSelectReplaceable.all(
          event.pubkey,
          event.kind,
        ) as unknown as EventIdCreatedRow[];
        for (const existing of existingRows) {
          if (!incomingWinsTieBreak(event, { id: existing.id, created_at: Number(existing.created_at) })) {
            this.db.exec('ROLLBACK');
            return {
              status: 'superseded',
              reason: 'invalid: superseded by newer replaceable event',
            };
          }
        }
        if (existingRows.length > 0) {
          this.stmtDeleteReplaceable.run(event.pubkey, event.kind);
        }
      }

      // 4. Addressable / Parameterized Replaceable events (30000-39999)
      let dTag: string | null = null;
      if (isAddressableKind(event.kind)) {
        dTag = extractDTag(event);
        const existingRows = this.stmtSelectAddressable.all(
          event.pubkey,
          event.kind,
          dTag,
        ) as unknown as EventIdCreatedRow[];
        for (const existing of existingRows) {
          if (!incomingWinsTieBreak(event, { id: existing.id, created_at: Number(existing.created_at) })) {
            this.db.exec('ROLLBACK');
            return {
              status: 'superseded',
              reason: 'invalid: superseded by newer addressable event',
            };
          }
        }
        if (existingRows.length > 0) {
          this.stmtDeleteAddressable.run(event.pubkey, event.kind, dTag);
        }
      }

      // 5. Persist event + single-letter tags
      const rawJson = JSON.stringify(event);
      const tagsJson = JSON.stringify(event.tags);
      this.stmtInsertEvent.run(
        event.id,
        event.pubkey,
        event.created_at,
        event.kind,
        dTag,
        tagsJson,
        event.content,
        event.sig,
        rawJson,
      );

      const seenTags = new Set<string>();
      for (const tag of event.tags) {
        if (tag.length >= 2 && SINGLE_LETTER_RE.test(tag[0]) && typeof tag[1] === 'string') {
          const dedupKey = `${tag[0]}\u0000${tag[1]}`;
          if (!seenTags.has(dedupKey)) {
            seenTags.add(dedupKey);
            this.stmtInsertTag.run(event.id, tag[0], tag[1]);
          }
        }
      }

      // 6. NIP-09 Deletion processing (kind: 5)
      const deletedIds: string[] = [];
      if (event.kind === NOSTR_KINDS.DELETION) {
        for (const tag of event.tags) {
          if (tag.length < 2) continue;

          if (tag[0] === 'e' && LOWER_HEX_64_RE.test(tag[1])) {
            const targetId = tag[1];
            const target = this.stmtGetTargetById.get(targetId) as TargetEventRow | undefined;
            if (
              target &&
              target.pubkey === event.pubkey &&
              Number(target.kind) !== NOSTR_KINDS.DELETION
            ) {
              this.stmtDeleteEventById.run(targetId);
              this.stmtInsertTombstone.run(targetId, event.pubkey, event.id, event.created_at);
              deletedIds.push(targetId);
            }
          } else if (tag[0] === 'a' && typeof tag[1] === 'string') {
            const parts = tag[1].split(':');
            if (parts.length >= 3) {
              const targetKind = Number.parseInt(parts[0], 10);
              const targetPubkey = parts[1];
              const targetD = parts.slice(2).join(':');
              if (
                Number.isSafeInteger(targetKind) &&
                targetKind !== NOSTR_KINDS.DELETION &&
                targetPubkey === event.pubkey
              ) {
                const matched = this.stmtSelectAddressableBefore.all(
                  targetPubkey,
                  targetKind,
                  targetD,
                  event.created_at,
                ) as unknown as Array<{ id: string }>;
                for (const row of matched) {
                  this.stmtDeleteEventById.run(row.id);
                  this.stmtInsertTombstone.run(row.id, event.pubkey, event.id, event.created_at);
                  deletedIds.push(row.id);
                }
              }
            }
          }
        }
      }

      this.db.exec('COMMIT');
      this.notifyMutationListeners(event);
      return { status: 'stored', event, deletedIds };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Execute NIP-01 filters (logical OR across filters), deduplicate by event `id`,
   * and return raw stored rows ordered by `created_at DESC, id ASC`.
   */
  queryRawEvents(
    filters: readonly NostrFilter[],
    maxLimit = DEFAULT_RELAY_LIMITS.max_limit,
  ): RawStoredEvent[] {
    const byId = new Map<string, RawStoredEvent>();

    for (const filter of filters) {
      const compiled = compileFilterToSql(filter, maxLimit);
      if (!compiled) continue;

      const stmt = this.db.prepare(compiled.sql);
      const rows = stmt.all(...compiled.params) as unknown as RawEventRow[];
      for (const row of rows) {
        if (!byId.has(row.id)) {
          byId.set(row.id, {
            id: row.id,
            kind: Number(row.kind),
            created_at: Number(row.created_at),
            raw_json: row.raw_json,
          });
        }
      }
    }

    const events = Array.from(byId.values());
    events.sort((a, b) => {
      if (b.created_at !== a.created_at) {
        return b.created_at - a.created_at;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return events;
  }

  /**
   * Execute NIP-01 filters (logical OR across filters), applying `predicate`
   * before enforcing each filter's `limit` so filtered-out private/hidden or
   * gift-wrap events never consume a subscriber's `limit` slots.
   */
  queryRawEventsFiltered(
    filters: readonly NostrFilter[],
    predicate: (row: RawStoredEvent) => boolean,
    maxLimit = DEFAULT_RELAY_LIMITS.max_limit,
  ): RawStoredEvent[] {
    const byId = new Map<string, RawStoredEvent>();

    for (const filter of filters) {
      const effectiveLimit =
        filter.limit !== undefined ? Math.min(filter.limit, maxLimit) : maxLimit;
      if (effectiveLimit <= 0) continue;

      const compiled = compileFilterToSql(filter, maxLimit, { omitLimit: true });
      if (!compiled) continue;

      const stmt = this.db.prepare(compiled.sql);
      let acceptedForFilter = 0;
      for (const rawRow of stmt.iterate(...compiled.params) as IterableIterator<RawEventRow>) {
        const row: RawStoredEvent = {
          id: rawRow.id,
          kind: Number(rawRow.kind),
          created_at: Number(rawRow.created_at),
          raw_json: rawRow.raw_json,
        };
        if (!predicate(row)) {
          continue;
        }
        if (!byId.has(row.id)) {
          byId.set(row.id, row);
        }
        acceptedForFilter += 1;
        if (acceptedForFilter >= effectiveLimit) {
          break;
        }
      }
    }

    const events = Array.from(byId.values());
    events.sort((a, b) => {
      if (b.created_at !== a.created_at) {
        return b.created_at - a.created_at;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return events;
  }

  /**
   * Execute NIP-01 filters (logical OR across filters), deduplicate by event `id`,
   * and return events ordered by `created_at DESC, id ASC`.
   */
  queryEvents(
    filters: readonly NostrFilter[],
    maxLimit = DEFAULT_RELAY_LIMITS.max_limit,
  ): NostrEvent[] {
    return this.queryRawEvents(filters, maxLimit).map(
      (row) => JSON.parse(row.raw_json) as NostrEvent,
    );
  }

  getEventById(id: string): NostrEvent | null {
    const row = this.stmtGetRawById.get(id) as { raw_json: string } | undefined;
    return row ? (JSON.parse(row.raw_json) as NostrEvent) : null;
  }

  isDeleted(targetId: string, authorPubkey?: string): boolean {
    if (authorPubkey) {
      return this.stmtIsDeletedForAuthor.get(targetId, authorPubkey) !== undefined;
    }
    return this.stmtIsDeletedAny.get(targetId) !== undefined;
  }

  countEvents(): number {
    const row = this.stmtCountEvents.get() as { cnt: number } | undefined;
    return row ? Number(row.cnt) : 0;
  }
}
