import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  NOSTR_KINDS,
  extractGroupIdTag,
  isNip29MetadataKind,
  isNip29ModerationKind,
  isNip29UserActionKind,
  isValidGroupId,
  normalizePubkey,
  parseGroupAdminsEvent,
  parseGroupJoinRequestEvent,
  parseGroupModerationEvent,
  type NostrEvent,
} from '@scruple-talk/shared';
import type { SQLiteEventStore } from './store.js';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

export const RELAY_NIP29_SECRET_KEY_KV_KEY = 'relay_nip29_secret_key';

export const FORGED_GROUP_METADATA_MESSAGE =
  'restricted: relay-managed group metadata events cannot be published by clients';

export const ADMIN_ONLY_MODERATION_MESSAGE =
  'restricted: only relay admins can create or moderate groups';

export const GROUP_ALREADY_EXISTS_MESSAGE = 'duplicate: group already exists';

export const GROUP_NOT_FOUND_MESSAGE = 'invalid: group does not exist';

export const GROUP_ID_INVALID_MESSAGE = 'invalid: missing or invalid group id (h tag)';

export const MULTIPLE_H_TAGS_MESSAGE = 'invalid: event must have at most one h tag';

export const CANNOT_REMOVE_ADMIN_MESSAGE = 'restricted: cannot remove relay admin';

export const CANNOT_DELETE_MODERATION_EVENT_MESSAGE =
  'restricted: moderation and group metadata events cannot be deleted with kind 9005';

export const BANNED_FROM_GROUP_MESSAGE = 'restricted: you are banned from this group';

export const MEMBERSHIP_REQUIRED_MESSAGE =
  'restricted: you must be a member to post in this group';

export interface Nip29GroupRecord {
  groupId: string;
  name: string;
  about: string;
  picture: string;
  isPrivate: boolean;
  isClosed: boolean;
  isRestricted: boolean;
  isHidden: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

interface RawGroupRow {
  group_id: string;
  name: string;
  about: string;
  picture: string;
  is_private: number;
  is_closed: number;
  is_restricted: number;
  is_hidden: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface RawInviteRow {
  group_id: string;
  code: string;
  created_by: string;
  created_at: number;
  max_uses: number | null;
  uses: number;
  revoked: number;
}

export interface Nip29BroadcastItem {
  event: NostrEvent;
  /**
   * Optional additional pubkeys permitted to receive this specific live broadcast
   * (e.g. members of a just-deleted private/hidden group receiving `9008`).
   */
  extraAllowedPubkeys?: ReadonlySet<string>;
  /**
   * Optional allowlist restricting live delivery of this broadcast item to
   * connections authenticated as one of these pubkeys (e.g. delivering existing
   * `39000`/`39001`/`39003` metadata to a newly admitted member of a `hidden` group).
   */
  onlyPubkeys?: ReadonlySet<string>;
}

export type Nip29EventResult =
  | { handled: false }
  | { handled: true; ok: false; message: string }
  | { handled: true; ok: true; message: string; broadcasts: Nip29BroadcastItem[] };

export interface Nip29ManagerOptions {
  db: DatabaseSync;
  eventStore: SQLiteEventStore;
  /** Optional relay signing secret key (32-byte Uint8Array, 64-char hex, or nsec1...). */
  relaySecretKey?: Uint8Array | string;
  /** Relay admin pubkeys (npub1..., nprofile1..., or 64-char hex). */
  adminPubkeys?: readonly string[];
}

function parseRelaySecretKey(input: Uint8Array | string): Uint8Array {
  if (input instanceof Uint8Array) {
    if (input.byteLength !== 32) {
      throw new Error('Invalid relaySecretKey: Uint8Array must be exactly 32 bytes');
    }
    return new Uint8Array(input);
  }
  const trimmed = input.trim();
  if (HEX_64_RE.test(trimmed)) {
    return Uint8Array.from(Buffer.from(trimmed, 'hex'));
  }
  if (trimmed.toLowerCase().startsWith('nsec1')) {
    try {
      const decoded = nip19.decode(trimmed);
      if (
        decoded.type === 'nsec' &&
        decoded.data instanceof Uint8Array &&
        decoded.data.byteLength === 32
      ) {
        return new Uint8Array(decoded.data);
      }
    } catch {
      // fall through to throw
    }
  }
  throw new Error(
    'Invalid relaySecretKey: expected 32-byte Uint8Array, 64-char hex string, or nsec1...',
  );
}

function mapGroupRow(row: RawGroupRow): Nip29GroupRecord {
  return {
    groupId: row.group_id,
    name: row.name,
    about: row.about,
    picture: row.picture,
    isPrivate: Number(row.is_private) !== 0,
    isClosed: Number(row.is_closed) !== 0,
    isRestricted: Number(row.is_restricted) !== 0,
    isHidden: Number(row.is_hidden) !== 0,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function extractAllTagValues(event: Pick<NostrEvent, 'tags'>, tagName: string): string[] {
  if (!Array.isArray(event.tags)) return [];
  const out: string[] = [];
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === tagName && typeof tag[1] === 'string' && tag[1].length > 0) {
      out.push(tag[1]);
    }
  }
  return out;
}

function countTagsByName(event: Pick<NostrEvent, 'tags'>, tagName: string): number {
  if (!Array.isArray(event.tags)) return 0;
  let count = 0;
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === tagName) {
      count += 1;
    }
  }
  return count;
}

function extractSingleValidGroupH(
  event: Pick<NostrEvent, 'tags'>,
): { ok: true; groupId: string } | { ok: false; message: string } {
  const hCount = countTagsByName(event, 'h');
  if (hCount === 0) {
    return { ok: false, message: GROUP_ID_INVALID_MESSAGE };
  }
  if (hCount > 1) {
    return { ok: false, message: MULTIPLE_H_TAGS_MESSAGE };
  }
  const groupId = extractGroupIdTag({ kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE, tags: event.tags });
  if (!isValidGroupId(groupId)) {
    return { ok: false, message: GROUP_ID_INVALID_MESSAGE };
  }
  return { ok: true, groupId };
}

/**
 * NIP-29 Relay-Managed Groups engine for Scruple Talk.
 *
 * - Owns the relay's permanent secp256k1 signing identity (from explicit config or
 *   persisted in SQLite `server_kv` under `'relay_nip29_secret_key'`).
 * - Enforces strict relay-admin-only group creation & moderation (`9000`–`9009`),
 *   blocks client-forged metadata (`39000`–`39003`), manages membership/bans/invites,
 *   and emits monotonically timestamped relay-signed `39000`–`39003` state events.
 * - Enforces read & live-fanout visibility isolation for `private`, `hidden`,
 *   `9009` invite, and `9021` join-request events.
 */
export class Nip29Manager {
  private readonly db: DatabaseSync;
  private readonly eventStore: SQLiteEventStore;
  private readonly secretKey: Uint8Array;
  readonly relayPubkey: string;
  readonly adminPubkeys: readonly string[];
  private readonly adminPubkeySet: ReadonlySet<string>;
  private readonly lastEmittedTimestamp = new Map<string, number>();

  private readonly stmtGetGroup: StatementSync;
  private readonly stmtListActiveGroupIds: StatementSync;
  private readonly stmtInsertGroup: StatementSync;
  private readonly stmtRecreateGroup: StatementSync;
  private readonly stmtUpdateGroupMetadata: StatementSync;
  private readonly stmtMarkGroupDeleted: StatementSync;
  private readonly stmtIsMember: StatementSync;
  private readonly stmtListMembers: StatementSync;
  private readonly stmtUpsertMember: StatementSync;
  private readonly stmtInsertMemberIgnore: StatementSync;
  private readonly stmtDeleteMember: StatementSync;
  private readonly stmtClearMembers: StatementSync;
  private readonly stmtIsBanned: StatementSync;
  private readonly stmtUpsertBan: StatementSync;
  private readonly stmtDeleteBan: StatementSync;
  private readonly stmtClearBans: StatementSync;
  private readonly stmtGetInvite: StatementSync;
  private readonly stmtUpsertInvite: StatementSync;
  private readonly stmtIncrementInviteUses: StatementSync;
  private readonly stmtClearInvites: StatementSync;
  private readonly stmtMaxAddressableTsAnyPubkey: StatementSync;
  private readonly stmtMaxDeleteGroupTs: StatementSync;
  private readonly stmtGetLatestAddressableRaw: StatementSync;
  private readonly stmtDeleteStaleSignerMetadata: StatementSync;
  private readonly stmtDeleteEventById: StatementSync;
  private readonly stmtInsertTombstone: StatementSync;
  private readonly stmtDeleteGroupMetadataEvents: StatementSync;
  private readonly stmtDeleteGroupScopedEvents: StatementSync;

  constructor(options: Nip29ManagerOptions) {
    this.db = options.db;
    this.eventStore = options.eventStore;
    this.secretKey = this.loadOrGenerateSecretKey(options.relaySecretKey);
    this.relayPubkey = getPublicKey(this.secretKey);

    const normalizedAdmins: string[] = [];
    const adminSet = new Set<string>();
    for (const raw of options.adminPubkeys ?? []) {
      const pk = normalizePubkey(raw);
      if (pk && !adminSet.has(pk)) {
        adminSet.add(pk);
        normalizedAdmins.push(pk);
      }
    }
    this.adminPubkeys = normalizedAdmins;
    this.adminPubkeySet = adminSet;

    this.stmtGetGroup = this.db.prepare(
      `SELECT group_id, name, about, picture, is_private, is_closed, is_restricted, is_hidden,
              created_by, created_at, updated_at, deleted_at
       FROM nip29_groups
       WHERE group_id = ?
       LIMIT 1`,
    );
    this.stmtListActiveGroupIds = this.db.prepare(
      'SELECT group_id FROM nip29_groups WHERE deleted_at IS NULL ORDER BY group_id ASC',
    );
    this.stmtInsertGroup = this.db.prepare(
      `INSERT INTO nip29_groups
         (group_id, name, about, picture, is_private, is_closed, is_restricted, is_hidden,
          created_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    this.stmtRecreateGroup = this.db.prepare(
      `UPDATE nip29_groups
       SET name = ?, about = ?, picture = ?, is_private = ?, is_closed = ?,
           is_restricted = ?, is_hidden = ?, created_by = ?, created_at = ?,
           updated_at = ?, deleted_at = NULL
       WHERE group_id = ?`,
    );
    this.stmtUpdateGroupMetadata = this.db.prepare(
      `UPDATE nip29_groups
       SET name = ?, about = ?, picture = ?, is_private = ?, is_closed = ?,
           is_restricted = ?, is_hidden = ?, updated_at = ?
       WHERE group_id = ?`,
    );
    this.stmtMarkGroupDeleted = this.db.prepare(
      'UPDATE nip29_groups SET deleted_at = ?, updated_at = ? WHERE group_id = ?',
    );
    this.stmtIsMember = this.db.prepare(
      'SELECT 1 AS found FROM nip29_group_members WHERE group_id = ? AND pubkey = ? LIMIT 1',
    );
    this.stmtListMembers = this.db.prepare(
      'SELECT pubkey FROM nip29_group_members WHERE group_id = ? ORDER BY added_at ASC, pubkey ASC',
    );
    this.stmtUpsertMember = this.db.prepare(
      `INSERT INTO nip29_group_members (group_id, pubkey, roles_json, added_by, added_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_id, pubkey) DO UPDATE SET
         roles_json = excluded.roles_json,
         added_by = excluded.added_by,
         added_at = excluded.added_at`,
    );
    this.stmtInsertMemberIgnore = this.db.prepare(
      `INSERT OR IGNORE INTO nip29_group_members (group_id, pubkey, roles_json, added_by, added_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.stmtDeleteMember = this.db.prepare(
      'DELETE FROM nip29_group_members WHERE group_id = ? AND pubkey = ?',
    );
    this.stmtClearMembers = this.db.prepare(
      'DELETE FROM nip29_group_members WHERE group_id = ?',
    );
    this.stmtIsBanned = this.db.prepare(
      'SELECT 1 AS found FROM nip29_group_bans WHERE group_id = ? AND pubkey = ? LIMIT 1',
    );
    this.stmtUpsertBan = this.db.prepare(
      `INSERT INTO nip29_group_bans (group_id, pubkey, reason, banned_by, banned_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_id, pubkey) DO UPDATE SET
         reason = excluded.reason,
         banned_by = excluded.banned_by,
         banned_at = excluded.banned_at`,
    );
    this.stmtDeleteBan = this.db.prepare(
      'DELETE FROM nip29_group_bans WHERE group_id = ? AND pubkey = ?',
    );
    this.stmtClearBans = this.db.prepare('DELETE FROM nip29_group_bans WHERE group_id = ?');
    this.stmtGetInvite = this.db.prepare(
      `SELECT group_id, code, created_by, created_at, max_uses, uses, revoked
       FROM nip29_group_invites
       WHERE group_id = ? AND code = ? AND revoked = 0
       LIMIT 1`,
    );
    this.stmtUpsertInvite = this.db.prepare(
      `INSERT INTO nip29_group_invites (group_id, code, created_by, created_at, max_uses, uses, revoked)
       VALUES (?, ?, ?, ?, ?, 0, 0)
       ON CONFLICT(group_id, code) DO UPDATE SET
         created_by = excluded.created_by,
         created_at = excluded.created_at,
         max_uses = excluded.max_uses,
         uses = 0,
         revoked = 0`,
    );
    this.stmtIncrementInviteUses = this.db.prepare(
      'UPDATE nip29_group_invites SET uses = uses + 1 WHERE group_id = ? AND code = ?',
    );
    this.stmtClearInvites = this.db.prepare(
      'DELETE FROM nip29_group_invites WHERE group_id = ?',
    );
    this.stmtMaxAddressableTsAnyPubkey = this.db.prepare(
      'SELECT MAX(created_at) AS max_ts FROM events WHERE kind = ? AND d_tag = ?',
    );
    this.stmtMaxDeleteGroupTs = this.db.prepare(
      `SELECT MAX(e.created_at) AS max_ts
       FROM event_tags et
       INNER JOIN events e ON e.id = et.event_id
       WHERE et.tag_name COLLATE BINARY = 'h'
         AND et.tag_value COLLATE BINARY = ?
         AND e.kind = ?`,
    );
    this.stmtGetLatestAddressableRaw = this.db.prepare(
      `SELECT raw_json FROM events
       WHERE pubkey = ? AND kind = ? AND d_tag = ?
       ORDER BY created_at DESC, id ASC
       LIMIT 1`,
    );
    this.stmtDeleteStaleSignerMetadata = this.db.prepare(
      `DELETE FROM events
       WHERE kind IN (39000, 39001, 39002, 39003) AND d_tag = ? AND pubkey != ?`,
    );
    this.stmtDeleteEventById = this.db.prepare('DELETE FROM events WHERE id = ?');
    this.stmtInsertTombstone = this.db.prepare(
      `INSERT OR IGNORE INTO deleted_events (target_id, author_pubkey, deletion_id, deleted_at)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtDeleteGroupMetadataEvents = this.db.prepare(
      `DELETE FROM events
       WHERE kind IN (39000, 39001, 39002, 39003) AND d_tag = ?`,
    );
    this.stmtDeleteGroupScopedEvents = this.db.prepare(
      `DELETE FROM events
       WHERE kind IN (9, 7, 9000, 9001, 9002, 9005, 9007, 9009, 9021, 9022)
         AND id IN (
           SELECT event_id FROM event_tags
           WHERE tag_name COLLATE BINARY = 'h' AND tag_value COLLATE BINARY = ?
         )`,
    );

    this.syncGroupMetadataOnStartup();
  }

  private loadOrGenerateSecretKey(explicit?: Uint8Array | string): Uint8Array {
    if (explicit !== undefined) {
      if (typeof explicit !== 'string' || explicit.trim().length > 0) {
        return parseRelaySecretKey(explicit);
      }
    }

    const selectStmt = this.db.prepare('SELECT value FROM server_kv WHERE key = ? LIMIT 1');
    const existing = selectStmt.get(RELAY_NIP29_SECRET_KEY_KV_KEY) as
      | { value: string }
      | undefined;
    if (existing && HEX_64_RE.test(existing.value.trim())) {
      return parseRelaySecretKey(existing.value);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = selectStmt.get(RELAY_NIP29_SECRET_KEY_KV_KEY) as
        | { value: string }
        | undefined;
      if (recheck && HEX_64_RE.test(recheck.value.trim())) {
        this.db.exec('COMMIT');
        return parseRelaySecretKey(recheck.value);
      }

      const generated = generateSecretKey();
      const hex = Buffer.from(generated).toString('hex');
      this.db
        .prepare(
          `INSERT INTO server_kv (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(RELAY_NIP29_SECRET_KEY_KV_KEY, hex);
      this.db.exec('COMMIT');
      return generated;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  isAdmin(pubkey: string): boolean {
    return this.adminPubkeySet.has(pubkey);
  }

  hasAnyAdmin(pubkeys: Iterable<string>): boolean {
    for (const pk of pubkeys) {
      if (this.adminPubkeySet.has(pk)) return true;
    }
    return false;
  }

  getGroup(groupId: string): Nip29GroupRecord | null {
    const row = this.stmtGetGroup.get(groupId) as RawGroupRow | undefined;
    if (!row || row.deleted_at !== null) return null;
    return mapGroupRow(row);
  }

  getGroupIncludingDeleted(groupId: string): Nip29GroupRecord | null {
    const row = this.stmtGetGroup.get(groupId) as RawGroupRow | undefined;
    return row ? mapGroupRow(row) : null;
  }

  isMember(groupId: string, pubkey: string): boolean {
    return this.stmtIsMember.get(groupId, pubkey) !== undefined;
  }

  hasAnyMember(groupId: string, pubkeys: Iterable<string>): boolean {
    for (const pk of pubkeys) {
      if (this.stmtIsMember.get(groupId, pk) !== undefined) {
        return true;
      }
    }
    return false;
  }

  isBanned(groupId: string, pubkey: string): boolean {
    return this.stmtIsBanned.get(groupId, pubkey) !== undefined;
  }

  listMemberPubkeys(groupId: string): string[] {
    const rows = this.stmtListMembers.all(groupId) as unknown as Array<{ pubkey: string }>;
    return rows.map((r) => r.pubkey);
  }

  /**
   * On startup, ensure every active group has fresh `39000`–`39003` addressable
   * metadata events signed by the current `relayPubkey` (purging any stale events
   * signed by a rotated `RELAY_SECRET_KEY`) and that `39001` (`Group Admins`)
   * matches the currently configured `adminPubkeys`.
   */
  private syncGroupMetadataOnStartup(): void {
    const activeRows = this.stmtListActiveGroupIds.all() as unknown as Array<{
      group_id: string;
    }>;
    const metadataKinds = [
      NOSTR_KINDS.GROUP_METADATA,
      NOSTR_KINDS.GROUP_ADMINS,
      NOSTR_KINDS.GROUP_MEMBERS,
      NOSTR_KINDS.GROUP_ROLES,
    ] as const;

    for (const { group_id: groupId } of activeRows) {
      const group = this.getGroup(groupId);
      if (!group) continue;

      // Capture max prior timestamps across all signers before purging rotated-key
      // rows so newly signed metadata events strictly advance `created_at`.
      for (const kind of metadataKinds) {
        const maxRow = this.stmtMaxAddressableTsAnyPubkey.get(kind, groupId) as
          | { max_ts: number | null }
          | undefined;
        if (maxRow && maxRow.max_ts !== null && maxRow.max_ts !== undefined) {
          const ts = Number(maxRow.max_ts);
          const cacheKey = `${kind}:${groupId}`;
          const prev = this.lastEmittedTimestamp.get(cacheKey);
          this.lastEmittedTimestamp.set(cacheKey, prev === undefined ? ts : Math.max(prev, ts));
        }
      }

      this.stmtDeleteStaleSignerMetadata.run(groupId, this.relayPubkey);

      if (!this.stmtGetLatestAddressableRaw.get(this.relayPubkey, NOSTR_KINDS.GROUP_METADATA, groupId)) {
        this.emitAndStoreGroupMetadata(group);
      }

      const existingAdminsRaw = this.stmtGetLatestAddressableRaw.get(
        this.relayPubkey,
        NOSTR_KINDS.GROUP_ADMINS,
        groupId,
      ) as { raw_json: string } | undefined;

      let needsAdminsSync = true;
      if (existingAdminsRaw) {
        try {
          const parsed = parseGroupAdminsEvent(
            JSON.parse(existingAdminsRaw.raw_json) as NostrEvent,
          );
          if (parsed) {
            const storedAdmins = new Set(parsed.admins.map((a) => a.pubkey));
            if (setsEqual(storedAdmins, this.adminPubkeySet)) {
              needsAdminsSync = false;
            }
          }
        } catch {
          needsAdminsSync = true;
        }
      }

      if (needsAdminsSync) {
        this.emitAndStoreGroupAdmins(groupId);
      }

      if (!this.stmtGetLatestAddressableRaw.get(this.relayPubkey, NOSTR_KINDS.GROUP_MEMBERS, groupId)) {
        this.emitAndStoreGroupMembers(groupId);
      }

      if (!this.stmtGetLatestAddressableRaw.get(this.relayPubkey, NOSTR_KINDS.GROUP_ROLES, groupId)) {
        this.emitAndStoreGroupRoles(groupId);
      }
    }
  }

  private nextMonotonicTimestamp(kind: number, groupId: string): number {
    const nowSec = Math.floor(Date.now() / 1000);
    const cacheKey = `${kind}:${groupId}`;
    let prevMax = this.lastEmittedTimestamp.get(cacheKey);

    const dbRow = this.stmtMaxAddressableTsAnyPubkey.get(kind, groupId) as
      | { max_ts: number | null }
      | undefined;
    if (dbRow && dbRow.max_ts !== null && dbRow.max_ts !== undefined) {
      const ts = Number(dbRow.max_ts);
      prevMax = prevMax === undefined ? ts : Math.max(prevMax, ts);
    }

    const delRow = this.stmtMaxDeleteGroupTs.get(groupId, NOSTR_KINDS.GROUP_DELETE) as
      | { max_ts: number | null }
      | undefined;
    if (delRow && delRow.max_ts !== null && delRow.max_ts !== undefined) {
      const ts = Number(delRow.max_ts);
      prevMax = prevMax === undefined ? ts : Math.max(prevMax, ts);
    }

    const nextTs = prevMax === undefined ? nowSec : Math.max(nowSec, prevMax + 1);
    this.lastEmittedTimestamp.set(cacheKey, nextTs);
    return nextTs;
  }

  private signRelayEvent(kind: number, groupId: string, tags: string[][], content = ''): NostrEvent {
    const createdAt = this.nextMonotonicTimestamp(kind, groupId);
    return finalizeEvent(
      {
        kind,
        created_at: createdAt,
        tags: [['-'], ['d', groupId], ...tags],
        content,
      },
      this.secretKey,
    ) as unknown as NostrEvent;
  }

  /**
   * Sign a live ephemeral relay presence snapshot (`kind: 29029`) listing
   * currently connected, NIP-42 authenticated, whitelisted member pubkeys.
   */
  signPresenceEvent(onlinePubkeys: readonly string[]): NostrEvent {
    return finalizeEvent(
      {
        kind: NOSTR_KINDS.RELAY_PRESENCE,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['-'],
          ...onlinePubkeys.map((pk) => ['p', pk]),
        ],
        content: '',
      },
      this.secretKey,
    ) as unknown as NostrEvent;
  }

  private emitAndStoreGroupMetadata(group: Nip29GroupRecord): NostrEvent {
    const tags: string[][] = [['name', group.name]];
    if (group.about.length > 0) {
      tags.push(['about', group.about]);
    }
    if (group.picture.length > 0) {
      tags.push(['picture', group.picture]);
    }
    tags.push([group.isPrivate ? 'private' : 'public']);
    tags.push([group.isClosed ? 'closed' : 'open']);
    tags.push([group.isRestricted ? 'restricted' : 'unrestricted']);
    tags.push([group.isHidden ? 'hidden' : 'visible']);

    const ev = this.signRelayEvent(NOSTR_KINDS.GROUP_METADATA, group.groupId, tags);
    this.eventStore.saveEvent(ev);
    return ev;
  }

  private emitAndStoreGroupAdmins(groupId: string): NostrEvent {
    const tags: string[][] = this.adminPubkeys.map((pk) => ['p', pk, 'admin']);
    const ev = this.signRelayEvent(NOSTR_KINDS.GROUP_ADMINS, groupId, tags);
    this.eventStore.saveEvent(ev);
    return ev;
  }

  private emitAndStoreGroupMembers(groupId: string): NostrEvent {
    const members = this.listMemberPubkeys(groupId);
    const tags: string[][] = members.map((pk) => ['p', pk]);
    const ev = this.signRelayEvent(NOSTR_KINDS.GROUP_MEMBERS, groupId, tags);
    this.eventStore.saveEvent(ev);
    return ev;
  }

  private emitAndStoreGroupRoles(groupId: string): NostrEvent {
    const tags: string[][] = [
      ['role', 'admin', 'Relay administrator with full group moderation permissions'],
      ['role', 'member', 'Approved group member'],
    ];
    const ev = this.signRelayEvent(NOSTR_KINDS.GROUP_ROLES, groupId, tags);
    this.eventStore.saveEvent(ev);
    return ev;
  }

  private getLatestRelayMetadataEvent(kind: number, groupId: string): NostrEvent | null {
    const row = this.stmtGetLatestAddressableRaw.get(this.relayPubkey, kind, groupId) as
      | { raw_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.raw_json) as NostrEvent;
    } catch {
      return null;
    }
  }

  /**
   * Build targeted live broadcast items delivering a hidden group's existing
   * `39000` / `39001` / `39003` metadata events to a newly admitted member so
   * their client immediately discovers and enters the room without a reload.
   */
  private buildHiddenGroupOnboardingBroadcasts(
    group: Nip29GroupRecord,
    memberPubkey: string,
  ): Nip29BroadcastItem[] {
    if (!group.isHidden) return [];
    const onlyPubkeys = new Set<string>([memberPubkey]);
    const items: Nip29BroadcastItem[] = [];

    const evMeta =
      this.getLatestRelayMetadataEvent(NOSTR_KINDS.GROUP_METADATA, group.groupId) ??
      this.emitAndStoreGroupMetadata(group);
    const evAdmins =
      this.getLatestRelayMetadataEvent(NOSTR_KINDS.GROUP_ADMINS, group.groupId) ??
      this.emitAndStoreGroupAdmins(group.groupId);
    const evRoles =
      this.getLatestRelayMetadataEvent(NOSTR_KINDS.GROUP_ROLES, group.groupId) ??
      this.emitAndStoreGroupRoles(group.groupId);

    items.push({ event: evMeta, onlyPubkeys });
    items.push({ event: evAdmins, onlyPubkeys });
    items.push({ event: evRoles, onlyPubkeys });
    return items;
  }

  /**
   * Returns `true` if the given event kind may require NIP-29 visibility filtering
   * during `REQ` or live broadcast.
   */
  needsVisibilityCheck(kind: number): boolean {
    return (
      kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE ||
      kind === NOSTR_KINDS.REACTION ||
      kind === NOSTR_KINDS.GROUP_JOIN_REQUEST ||
      kind === NOSTR_KINDS.GROUP_LEAVE_REQUEST ||
      (kind >= 9000 && kind <= 9009) ||
      isNip29MetadataKind(kind)
    );
  }

  /**
   * Strict read & live-fanout visibility predicate for NIP-29 events.
   *
   * - `39000`–`39003` for `hidden` groups: ONLY relay admins or group members.
   * - `kind: 9`, group-scoped `kind: 7`, `9000`–`9008`, `9022` for `private` or `hidden`
   *   groups: ONLY relay admins or group members (plus optional `extraAllowedPubkeys`
   *   on live `9008` delete broadcasts).
   * - `9009` (`create-invite`): ONLY relay admins.
   * - `9021` (`join-request`): ONLY relay admins and `event.pubkey` (the requester).
   */
  canReceiveEvent(
    event: Pick<NostrEvent, 'kind' | 'pubkey' | 'tags'>,
    authedPubkeys: ReadonlySet<string>,
    extraAllowedPubkeys?: ReadonlySet<string>,
  ): boolean {
    if (event.kind === NOSTR_KINDS.GROUP_CREATE_INVITE) {
      return this.hasAnyAdmin(authedPubkeys);
    }

    if (event.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST) {
      return this.hasAnyAdmin(authedPubkeys) || authedPubkeys.has(event.pubkey);
    }

    if (isNip29MetadataKind(event.kind)) {
      const groupIds = extractAllTagValues(event, 'd');
      if (groupIds.length === 0) return true;
      for (const groupId of groupIds) {
        const group = this.getGroupIncludingDeleted(groupId);
        if (group && group.isHidden) {
          let extraAllowed = false;
          if (extraAllowedPubkeys) {
            for (const pk of authedPubkeys) {
              if (extraAllowedPubkeys.has(pk)) {
                extraAllowed = true;
                break;
              }
            }
          }
          const allowed =
            this.hasAnyAdmin(authedPubkeys) ||
            this.hasAnyMember(groupId, authedPubkeys) ||
            extraAllowed;
          if (!allowed) return false;
        }
      }
      return true;
    }

    const isGroupActivityKind =
      event.kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE ||
      event.kind === NOSTR_KINDS.REACTION ||
      event.kind === NOSTR_KINDS.GROUP_LEAVE_REQUEST ||
      (event.kind >= 9000 && event.kind <= 9008);

    if (!isGroupActivityKind) {
      return true;
    }

    const groupIds = extractAllTagValues(event, 'h');
    if (groupIds.length === 0) {
      // Non-group kind: 7 forum reactions (no `h` tag) are unaffected
      return true;
    }

    for (const groupId of groupIds) {
      const group = this.getGroupIncludingDeleted(groupId);
      if (!group || (!group.isPrivate && !group.isHidden)) {
        continue;
      }

      if (this.hasAnyAdmin(authedPubkeys)) continue;
      if (this.hasAnyMember(groupId, authedPubkeys)) continue;
      let extraAllowed = false;
      if (extraAllowedPubkeys) {
        for (const pk of authedPubkeys) {
          if (extraAllowedPubkeys.has(pk)) {
            extraAllowed = true;
            break;
          }
        }
      }
      if (!extraAllowed) return false;
    }

    return true;
  }

  /**
   * Process an authenticated, whitelisted, signature-verified client event for
   * NIP-29 semantics.
   *
   * Returns `{ handled: false }` if the event is not NIP-29-controlled (or is an
   * authorized `kind: 9` / group-scoped `kind: 7` that should flow through standard
   * `SQLiteEventStore.saveEvent` + broadcast).
   */
  processEvent(event: NostrEvent): Nip29EventResult {
    // 1. Block client-forged relay-managed metadata (39000–39003)
    if (isNip29MetadataKind(event.kind)) {
      return {
        handled: true,
        ok: false,
        message: FORGED_GROUP_METADATA_MESSAGE,
      };
    }

    // 1b. Block multi-`h`-tag bypasses on ANY client-published event
    if (countTagsByName(event, 'h') > 1) {
      return {
        handled: true,
        ok: false,
        message: MULTIPLE_H_TAGS_MESSAGE,
      };
    }

    // 2. Admin-only moderation events (9000–9009)
    if (isNip29ModerationKind(event.kind) || (event.kind >= 9000 && event.kind <= 9009)) {
      return this.handleModerationEvent(event);
    }

    // 3. User membership actions (9021 join-request, 9022 leave-request)
    if (isNip29UserActionKind(event.kind)) {
      return this.handleUserActionEvent(event);
    }

    // 4. Group chat messages (kind: 9)
    if (event.kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE) {
      return this.validateGroupPostPermission(event);
    }

    // 5. Group-scoped reactions (kind: 7 with `h` tag)
    if (event.kind === NOSTR_KINDS.REACTION) {
      const hasHTag = event.tags.some((t) => Array.isArray(t) && t[0] === 'h');
      if (!hasHTag) {
        return { handled: false };
      }
      return this.validateGroupPostPermission(event);
    }

    return { handled: false };
  }

  private validateGroupPostPermission(event: NostrEvent): Nip29EventResult {
    const extracted = extractSingleValidGroupH(event);
    if (!extracted.ok) {
      return { handled: true, ok: false, message: extracted.message };
    }
    const { groupId } = extracted;

    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    if (!this.isAdmin(event.pubkey) && this.isBanned(groupId, event.pubkey)) {
      return { handled: true, ok: false, message: BANNED_FROM_GROUP_MESSAGE };
    }

    if (!this.isAdmin(event.pubkey) && !this.isMember(groupId, event.pubkey)) {
      return { handled: true, ok: false, message: MEMBERSHIP_REQUIRED_MESSAGE };
    }

    return { handled: false };
  }

  private handleModerationEvent(event: NostrEvent): Nip29EventResult {
    if (!this.isAdmin(event.pubkey)) {
      return {
        handled: true,
        ok: false,
        message: ADMIN_ONLY_MODERATION_MESSAGE,
      };
    }

    const extracted = extractSingleValidGroupH(event);
    if (!extracted.ok) {
      return { handled: true, ok: false, message: extracted.message };
    }
    const { groupId } = extracted;

    if (this.eventStore.isDeleted(event.id, event.pubkey)) {
      return {
        handled: true,
        ok: false,
        message: 'blocked: event was previously deleted by author',
      };
    }

    if (this.eventStore.getEventById(event.id) !== null) {
      return {
        handled: true,
        ok: true,
        message: 'duplicate: already have this event',
        broadcasts: [],
      };
    }

    switch (event.kind) {
      case NOSTR_KINDS.GROUP_CREATE:
        return this.handleCreateGroup(event, groupId);
      case NOSTR_KINDS.GROUP_EDIT_METADATA:
        return this.handleEditMetadata(event, groupId);
      case NOSTR_KINDS.GROUP_PUT_USER:
        return this.handlePutUser(event, groupId);
      case NOSTR_KINDS.GROUP_REMOVE_USER:
        return this.handleRemoveUser(event, groupId);
      case NOSTR_KINDS.GROUP_DELETE_EVENT:
        return this.handleDeleteEvent(event, groupId);
      case NOSTR_KINDS.GROUP_DELETE:
        return this.handleDeleteGroup(event, groupId);
      case NOSTR_KINDS.GROUP_CREATE_INVITE:
        return this.handleCreateInvite(event, groupId);
      default:
        return { handled: true, ok: false, message: 'invalid: unsupported moderation kind' };
    }
  }

  private handleCreateGroup(event: NostrEvent, groupId: string): Nip29EventResult {
    const existing = this.getGroupIncludingDeleted(groupId);
    if (existing && existing.deletedAt === null) {
      return { handled: true, ok: false, message: GROUP_ALREADY_EXISTS_MESSAGE };
    }

    const parsed = parseGroupModerationEvent(event);
    const meta = parsed?.metadata ?? {};
    const nowSec = Math.floor(Date.now() / 1000);
    const name = meta.name && meta.name.length > 0 ? meta.name : groupId;
    const about = meta.about ?? '';
    const picture = meta.picture ?? '';
    const isPrivate = meta.isPrivate ? 1 : 0;
    const isClosed = meta.isClosed ? 1 : 0;
    const isRestricted = meta.isRestricted ? 1 : 0;
    const isHidden = meta.isHidden ? 1 : 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (existing) {
        this.stmtClearMembers.run(groupId);
        this.stmtClearBans.run(groupId);
        this.stmtClearInvites.run(groupId);
        this.stmtRecreateGroup.run(
          name,
          about,
          picture,
          isPrivate,
          isClosed,
          isRestricted,
          isHidden,
          event.pubkey,
          nowSec,
          nowSec,
          groupId,
        );
      } else {
        this.stmtInsertGroup.run(
          groupId,
          name,
          about,
          picture,
          isPrivate,
          isClosed,
          isRestricted,
          isHidden,
          event.pubkey,
          nowSec,
          nowSec,
        );
      }

      const adminRolesJson = JSON.stringify(['admin']);
      for (const adminPk of this.adminPubkeys) {
        this.stmtUpsertMember.run(groupId, adminPk, adminRolesJson, event.pubkey, nowSec);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const group = this.getGroup(groupId)!;
    this.eventStore.saveEvent(event);
    const evMeta = this.emitAndStoreGroupMetadata(group);
    const evAdmins = this.emitAndStoreGroupAdmins(groupId);
    const evMembers = this.emitAndStoreGroupMembers(groupId);
    const evRoles = this.emitAndStoreGroupRoles(groupId);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [
        { event },
        { event: evMeta },
        { event: evAdmins },
        { event: evMembers },
        { event: evRoles },
      ],
    };
  }

  private handleEditMetadata(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    const parsed = parseGroupModerationEvent(event);
    const meta = parsed?.metadata ?? {};
    const nowSec = Math.floor(Date.now() / 1000);

    const nextName =
      meta.name !== undefined ? (meta.name.length > 0 ? meta.name : groupId) : group.name;
    const nextAbout = meta.about !== undefined ? meta.about : group.about;
    const nextPicture = meta.picture !== undefined ? meta.picture : group.picture;
    const nextIsPrivate = meta.isPrivate !== undefined ? meta.isPrivate : group.isPrivate;
    const nextIsClosed = meta.isClosed !== undefined ? meta.isClosed : group.isClosed;
    const nextIsRestricted =
      meta.isRestricted !== undefined ? meta.isRestricted : group.isRestricted;
    const nextIsHidden = meta.isHidden !== undefined ? meta.isHidden : group.isHidden;

    this.stmtUpdateGroupMetadata.run(
      nextName,
      nextAbout,
      nextPicture,
      nextIsPrivate ? 1 : 0,
      nextIsClosed ? 1 : 0,
      nextIsRestricted ? 1 : 0,
      nextIsHidden ? 1 : 0,
      nowSec,
      groupId,
    );

    const updatedGroup = this.getGroup(groupId)!;
    this.eventStore.saveEvent(event);
    const evMeta = this.emitAndStoreGroupMetadata(updatedGroup);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [{ event }, { event: evMeta }],
    };
  }

  private handlePutUser(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    const parsed = parseGroupModerationEvent(event);
    if (!parsed || !parsed.targetPubkey) {
      return {
        handled: true,
        ok: false,
        message: 'invalid: put-user requires a valid target pubkey (p tag)',
      };
    }

    const targetPk = parsed.targetPubkey;
    const isTargetRelayAdmin = this.isAdmin(targetPk);
    const sanitizedRoles = isTargetRelayAdmin
      ? parsed.roles.length > 0
        ? parsed.roles
        : ['admin']
      : parsed.roles.filter((r) => r.toLowerCase() !== 'admin');

    const nowSec = Math.floor(Date.now() / 1000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtDeleteBan.run(groupId, targetPk);
      this.stmtUpsertMember.run(
        groupId,
        targetPk,
        JSON.stringify(sanitizedRoles),
        event.pubkey,
        nowSec,
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.eventStore.saveEvent(event);
    const evMembers = this.emitAndStoreGroupMembers(groupId);
    const onboarding = this.buildHiddenGroupOnboardingBroadcasts(group, targetPk);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [...onboarding, { event }, { event: evMembers }],
    };
  }

  private handleRemoveUser(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    const parsed = parseGroupModerationEvent(event);
    if (!parsed || !parsed.targetPubkey) {
      return {
        handled: true,
        ok: false,
        message: 'invalid: remove-user requires a valid target pubkey (p tag)',
      };
    }

    const targetPk = parsed.targetPubkey;
    if (this.isAdmin(targetPk)) {
      return { handled: true, ok: false, message: CANNOT_REMOVE_ADMIN_MESSAGE };
    }

    const shouldBan = parsed.ban || (!group.isRestricted && !group.isPrivate);
    const nowSec = Math.floor(Date.now() / 1000);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtDeleteMember.run(groupId, targetPk);
      if (shouldBan) {
        this.stmtUpsertBan.run(groupId, targetPk, parsed.reason, event.pubkey, nowSec);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.eventStore.saveEvent(event);
    const evMembers = this.emitAndStoreGroupMembers(groupId);
    const removedRecipient = new Set<string>([targetPk]);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [
        { event, extraAllowedPubkeys: removedRecipient },
        { event: evMembers, extraAllowedPubkeys: removedRecipient },
      ],
    };
  }

  private handleDeleteEvent(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    const targetIds: string[] = [];
    const seen = new Set<string>();
    for (const tag of event.tags) {
      if (Array.isArray(tag) && tag[0] === 'e' && typeof tag[1] === 'string') {
        const trimmed = tag[1].trim();
        if (HEX_64_RE.test(trimmed)) {
          const lower = trimmed.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            targetIds.push(lower);
          }
        }
      }
    }

    if (targetIds.length === 0) {
      return {
        handled: true,
        ok: false,
        message: 'invalid: delete-event requires at least one valid 64-hex e tag',
      };
    }

    const deletableTargets: NostrEvent[] = [];
    for (const targetId of targetIds) {
      const target = this.eventStore.getEventById(targetId);
      if (!target) continue;
      if (isNip29MetadataKind(target.kind) || isNip29ModerationKind(target.kind)) {
        return {
          handled: true,
          ok: false,
          message: CANNOT_DELETE_MODERATION_EVENT_MESSAGE,
        };
      }
      const targetHTags = extractAllTagValues(target, 'h');
      const belongsToGroup = targetHTags.length === 1 && targetHTags[0] === groupId;
      if (!belongsToGroup) continue;
      deletableTargets.push(target);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const target of deletableTargets) {
        this.stmtDeleteEventById.run(target.id);
        this.stmtInsertTombstone.run(target.id, target.pubkey, event.id, event.created_at);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.eventStore.saveEvent(event);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [{ event }],
    };
  }

  private handleDeleteGroup(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    // Snapshot current members before clearing them so existing members of a
    // private/hidden group still receive the live `9008` delete notification.
    const priorMembers = new Set<string>(this.listMemberPubkeys(groupId));
    const nowSec = Math.floor(Date.now() / 1000);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtMarkGroupDeleted.run(nowSec, nowSec, groupId);
      this.stmtClearMembers.run(groupId);
      this.stmtClearBans.run(groupId);
      this.stmtClearInvites.run(groupId);
      this.stmtDeleteGroupMetadataEvents.run(groupId);
      this.stmtDeleteGroupScopedEvents.run(groupId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.eventStore.saveEvent(event);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [{ event, extraAllowedPubkeys: priorMembers }],
    };
  }

  private handleCreateInvite(event: NostrEvent, groupId: string): Nip29EventResult {
    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    const parsed = parseGroupModerationEvent(event);
    if (!parsed || !parsed.code) {
      return {
        handled: true,
        ok: false,
        message: 'invalid: create-invite requires a non-empty code tag',
      };
    }

    let maxUses: number | null = null;
    const maxUsesTag = event.tags.find(
      (t) => Array.isArray(t) && t[0] === 'max_uses' && typeof t[1] === 'string',
    );
    if (maxUsesTag) {
      const n = Number.parseInt(maxUsesTag[1].trim(), 10);
      if (Number.isSafeInteger(n) && n > 0) {
        maxUses = n;
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    this.stmtUpsertInvite.run(groupId, parsed.code, event.pubkey, nowSec, maxUses);
    this.eventStore.saveEvent(event);

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts: [{ event }],
    };
  }

  private handleUserActionEvent(event: NostrEvent): Nip29EventResult {
    const extracted = extractSingleValidGroupH(event);
    if (!extracted.ok) {
      return { handled: true, ok: false, message: extracted.message };
    }
    const { groupId } = extracted;

    const group = this.getGroup(groupId);
    if (!group) {
      return { handled: true, ok: false, message: GROUP_NOT_FOUND_MESSAGE };
    }

    if (
      event.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST &&
      !this.isAdmin(event.pubkey) &&
      this.isBanned(group.groupId, event.pubkey)
    ) {
      return { handled: true, ok: false, message: BANNED_FROM_GROUP_MESSAGE };
    }

    if (this.eventStore.isDeleted(event.id, event.pubkey)) {
      return {
        handled: true,
        ok: false,
        message: 'blocked: event was previously deleted by author',
      };
    }

    if (this.eventStore.getEventById(event.id) !== null) {
      return {
        handled: true,
        ok: true,
        message: 'duplicate: already have this event',
        broadcasts: [],
      };
    }

    if (event.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST) {
      return this.handleJoinRequest(event, group);
    }

    if (event.kind === NOSTR_KINDS.GROUP_LEAVE_REQUEST) {
      return this.handleLeaveRequest(event, group);
    }

    return { handled: false };
  }

  private handleJoinRequest(event: NostrEvent, group: Nip29GroupRecord): Nip29EventResult {
    if (!this.isAdmin(event.pubkey) && this.isBanned(group.groupId, event.pubkey)) {
      return { handled: true, ok: false, message: BANNED_FROM_GROUP_MESSAGE };
    }

    const parsed = parseGroupJoinRequestEvent(event);
    const code = parsed?.code ?? null;
    const nowSec = Math.floor(Date.now() / 1000);
    let addedMember = false;

    if (!group.isClosed) {
      const result = this.stmtInsertMemberIgnore.run(
        group.groupId,
        event.pubkey,
        '[]',
        event.pubkey,
        nowSec,
      );
      addedMember = Number(result.changes) > 0;
    } else if (code !== null) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (!this.isMember(group.groupId, event.pubkey) && !this.isAdmin(event.pubkey)) {
          const invite = this.stmtGetInvite.get(group.groupId, code) as RawInviteRow | undefined;
          const inviteValid =
            invite !== undefined &&
            Number(invite.revoked) === 0 &&
            (invite.max_uses === null ||
              invite.max_uses === undefined ||
              Number(invite.uses) < Number(invite.max_uses));
          if (inviteValid) {
            this.stmtIncrementInviteUses.run(group.groupId, code);
            this.stmtInsertMemberIgnore.run(
              group.groupId,
              event.pubkey,
              '[]',
              event.pubkey,
              nowSec,
            );
            addedMember = true;
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    this.eventStore.saveEvent(event);
    const broadcasts: Nip29BroadcastItem[] = [{ event }];
    if (addedMember) {
      broadcasts.push(...this.buildHiddenGroupOnboardingBroadcasts(group, event.pubkey));
      const evMembers = this.emitAndStoreGroupMembers(group.groupId);
      broadcasts.push({ event: evMembers });
    }

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts,
    };
  }

  private handleLeaveRequest(event: NostrEvent, group: Nip29GroupRecord): Nip29EventResult {
    let removedMember = false;
    if (!this.isAdmin(event.pubkey)) {
      const result = this.stmtDeleteMember.run(group.groupId, event.pubkey);
      removedMember = Number(result.changes) > 0;
    }

    this.eventStore.saveEvent(event);
    const leavingRecipient = new Set<string>([event.pubkey]);
    const broadcasts: Nip29BroadcastItem[] = [
      { event, extraAllowedPubkeys: leavingRecipient },
    ];
    if (removedMember) {
      const evMembers = this.emitAndStoreGroupMembers(group.groupId);
      broadcasts.push({ event: evMembers, extraAllowedPubkeys: leavingRecipient });
    }

    return {
      handled: true,
      ok: true,
      message: '',
      broadcasts,
    };
  }
}
