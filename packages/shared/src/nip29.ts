import {
  NOSTR_KINDS,
  extractMentionedPubkeys,
  getPTagPubkeys,
  normalizePubkey,
  normalizeRelayUrl,
  type NostrEvent,
  type UnsignedEventTemplate,
} from './nostr.js';

// ---------------------------------------------------------------------------
// Constants & Kind Classification
// ---------------------------------------------------------------------------

export const NIP29_GROUP_ID_RE = /^[a-z0-9_-]{1,64}$/;

export const NIP29_MODERATION_KINDS = [
  NOSTR_KINDS.GROUP_PUT_USER,
  NOSTR_KINDS.GROUP_REMOVE_USER,
  NOSTR_KINDS.GROUP_EDIT_METADATA,
  NOSTR_KINDS.GROUP_DELETE_EVENT,
  NOSTR_KINDS.GROUP_CREATE,
  NOSTR_KINDS.GROUP_DELETE,
  NOSTR_KINDS.GROUP_CREATE_INVITE,
] as const;

export type Nip29ModerationKind = (typeof NIP29_MODERATION_KINDS)[number];

export const NIP29_USER_ACTION_KINDS = [
  NOSTR_KINDS.GROUP_JOIN_REQUEST,
  NOSTR_KINDS.GROUP_LEAVE_REQUEST,
] as const;

export type Nip29UserActionKind = (typeof NIP29_USER_ACTION_KINDS)[number];

export const NIP29_METADATA_KINDS = [
  NOSTR_KINDS.GROUP_METADATA,
  NOSTR_KINDS.GROUP_ADMINS,
  NOSTR_KINDS.GROUP_MEMBERS,
  NOSTR_KINDS.GROUP_ROLES,
] as const;

export type Nip29MetadataKind = (typeof NIP29_METADATA_KINDS)[number];

const MODERATION_KIND_SET: ReadonlySet<number> = new Set(NIP29_MODERATION_KINDS);
const USER_ACTION_KIND_SET: ReadonlySet<number> = new Set(NIP29_USER_ACTION_KINDS);
const METADATA_KIND_SET: ReadonlySet<number> = new Set(NIP29_METADATA_KINDS);

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_8_TO_64_RE = /^[0-9a-fA-F]{8,64}$/;
const HEX_8_LOWER_RE = /^[0-9a-f]{8}$/;

// ---------------------------------------------------------------------------
// Group ID & Kind Helpers
// ---------------------------------------------------------------------------

/** Validate a NIP-29 group identifier (`^[a-z0-9_-]{1,64}$`). */
export function isValidGroupId(groupId: unknown): groupId is string {
  return typeof groupId === 'string' && NIP29_GROUP_ID_RE.test(groupId);
}

/**
 * Convert an arbitrary human-readable group name into a NIP-29 group ID slug
 * matching `NIP29_GROUP_ID_RE` (or empty string if no valid characters remain).
 */
export function slugifyGroupId(input: string): string {
  if (typeof input !== 'string') return '';
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

/** Check whether `kind` is a NIP-29 moderation event kind (9000, 9001, 9002, 9005, 9007, 9008, 9009). */
export function isNip29ModerationKind(kind: number): kind is Nip29ModerationKind {
  return MODERATION_KIND_SET.has(kind);
}

/** Check whether `kind` is a NIP-29 user membership action kind (9021, 9022). */
export function isNip29UserActionKind(kind: number): kind is Nip29UserActionKind {
  return USER_ACTION_KIND_SET.has(kind);
}

/** Check whether `kind` is a NIP-29 relay-generated group metadata kind (39000–39003). */
export function isNip29MetadataKind(kind: number): kind is Nip29MetadataKind {
  return METADATA_KIND_SET.has(kind);
}

/**
 * Check whether `kind` is inherently scoped to a NIP-29 group:
 * `9`, `9000`–`9009`, `9021`, `9022`, and `39000`–`39003`.
 */
export function isNip29GroupScopedKind(kind: number): boolean {
  if (!Number.isInteger(kind)) return false;
  return (
    kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE ||
    (kind >= 9000 && kind <= 9009) ||
    kind === NOSTR_KINDS.GROUP_JOIN_REQUEST ||
    kind === NOSTR_KINDS.GROUP_LEAVE_REQUEST ||
    (kind >= NOSTR_KINDS.GROUP_METADATA && kind <= NOSTR_KINDS.GROUP_ROLES)
  );
}

/**
 * Check whether an event (or unsigned template) is a NIP-29 chatroom event
 * whose single-relay confinement is already implied by the NIP-29 spec:
 * - `kind: 9` (`GROUP_CHAT_MESSAGE`)
 * - `kind: 9000`–`9009` (group moderation)
 * - `kind: 9021` / `9022` (group join / leave requests)
 * - `kind: 39000`–`39003` (relay-managed group metadata)
 * - `kind: 7` (`REACTION`) carrying an `h` tag
 */
export function isNip29ChatroomEvent(event: Pick<NostrEvent, 'kind' | 'tags'>): boolean {
  if (isNip29GroupScopedKind(event.kind)) return true;
  if (event.kind === NOSTR_KINDS.REACTION) {
    return Array.isArray(event.tags) && event.tags.some((t) => Array.isArray(t) && t[0] === 'h');
  }
  return false;
}

/**
 * Extract the NIP-29 group ID tag value from an event:
 * - uses the `d` tag for relay metadata kinds (`39000`–`39003`)
 * - uses the `h` tag for all other kinds
 */
export function extractGroupIdTag(event: Pick<NostrEvent, 'kind' | 'tags'>): string | null {
  if (!Array.isArray(event.tags)) return null;
  const tagName = isNip29MetadataKind(event.kind) ? 'd' : 'h';
  const found = event.tags.find(
    (t) => Array.isArray(t) && t[0] === tagName && typeof t[1] === 'string' && t[1].length > 0,
  );
  return found ? found[1] : null;
}

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface GroupMetadataInput {
  name?: string;
  about?: string;
  picture?: string;
  /** `true` emits `["private"]`, `false` emits `["public"]`. */
  isPrivate?: boolean;
  /** `true` emits `["closed"]`, `false` emits `["open"]`. */
  isClosed?: boolean;
  /** `true` emits `["restricted"]`, `false` emits `["unrestricted"]`. */
  isRestricted?: boolean;
  /** `true` emits `["hidden"]`, `false` emits `["visible"]`. */
  isHidden?: boolean;
}

export interface ParsedGroupMetadata {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  name: string;
  about: string;
  picture: string;
  isPrivate: boolean;
  isClosed: boolean;
  isRestricted: boolean;
  isHidden: boolean;
  event: NostrEvent;
}

export interface ParsedGroupAdmin {
  pubkey: string;
  roles: string[];
}

export interface ParsedGroupAdmins {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  admins: ParsedGroupAdmin[];
  event: NostrEvent;
}

export interface ParsedGroupMembers {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  members: string[];
  event: NostrEvent;
}

export interface ParsedGroupRole {
  name: string;
  description: string;
}

export interface ParsedGroupRoles {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  roles: ParsedGroupRole[];
  event: NostrEvent;
}

export interface ParsedChatMessage {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  content: string;
  replyToId: string | null;
  replyToPubkey: string | null;
  replyToRelayUrl: string | null;
  previousEventIds: string[];
  mentionedPubkeys: string[];
  event: NostrEvent;
}

export interface ParsedGroupReaction {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  targetId: string;
  targetAuthorPubkey: string | null;
  targetKind: number | null;
  emoji: string;
  event: NostrEvent;
}

export type GroupModerationAction =
  | 'put_user'
  | 'remove_user'
  | 'edit_metadata'
  | 'delete_event'
  | 'create_group'
  | 'delete_group'
  | 'create_invite';

export interface ParsedGroupModerationEvent {
  id: string;
  groupId: string;
  pubkey: string;
  kind: Nip29ModerationKind;
  action: GroupModerationAction;
  createdAt: number;
  reason: string;
  /** Target user pubkey for `9000` (`put-user`) and `9001` (`remove-user`). */
  targetPubkey: string | null;
  /** Roles assigned by `9000` (`put-user`). */
  roles: string[];
  /** Whether `9001` (`remove-user`) carries a `["ban"]` tag. */
  ban: boolean;
  /** Primary target event ID for `9005` (`delete-event`). */
  targetEventId: string | null;
  /** All `e` tag target event IDs for `9005` (`delete-event`). */
  targetEventIds: string[];
  /** Metadata fields present on `9002` (`edit-metadata`) or `9007` (`create-group`). */
  metadata: GroupMetadataInput | null;
  /** Invite code present on `9009` (`create-invite`). */
  code: string | null;
  event: NostrEvent;
}

export interface ParsedGroupJoinRequest {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  code: string | null;
  reason: string;
  event: NostrEvent;
}

export interface ParsedGroupLeaveRequest {
  id: string;
  groupId: string;
  pubkey: string;
  createdAt: number;
  reason: string;
  event: NostrEvent;
}

// ---------------------------------------------------------------------------
// Builder Input Types
// ---------------------------------------------------------------------------

export interface GroupChatMessageInput {
  groupId: string;
  content: string;
  replyToId?: string;
  replyToPubkey?: string;
  relayUrl?: string;
  previousEventIds?: readonly string[];
  mentionedPubkeys?: readonly string[];
  extraTags?: string[][];
  createdAt?: number;
}

export interface GroupReactionInput {
  groupId: string;
  targetId: string;
  targetAuthorPubkey: string;
  emoji: string;
  relayUrl?: string;
  createdAt?: number;
}

export interface GroupCreateInput extends GroupMetadataInput {
  groupId: string;
  createdAt?: number;
}

export interface GroupEditMetadataInput extends GroupMetadataInput {
  groupId: string;
  createdAt?: number;
}

export interface GroupPutUserInput {
  groupId: string;
  targetPubkey: string;
  roles?: readonly string[];
  reason?: string;
  createdAt?: number;
}

export interface GroupRemoveUserInput {
  groupId: string;
  targetPubkey: string;
  ban?: boolean;
  reason?: string;
  createdAt?: number;
}

export interface GroupDeleteEventInput {
  groupId: string;
  targetEventId: string;
  reason?: string;
  createdAt?: number;
}

export interface GroupDeleteInput {
  groupId: string;
  reason?: string;
  createdAt?: number;
}

export interface GroupCreateInviteInput {
  groupId: string;
  code: string;
  createdAt?: number;
}

export interface GroupJoinRequestInput {
  groupId: string;
  code?: string;
  reason?: string;
  createdAt?: number;
}

export interface GroupLeaveRequestInput {
  groupId: string;
  reason?: string;
  createdAt?: number;
}

// ---------------------------------------------------------------------------
// Internal Validation & Tag Helpers
// ---------------------------------------------------------------------------

function assertValidGroupId(groupId: string): string {
  if (!isValidGroupId(groupId)) {
    throw new Error(
      `Invalid NIP-29 groupId "${String(groupId)}": must match ${NIP29_GROUP_ID_RE.source}`,
    );
  }
  return groupId;
}

function assertNormalizedPubkey(input: string, fieldName: string): string {
  const normalized = normalizePubkey(input);
  if (!normalized) {
    throw new Error(`Invalid ${fieldName}: expected 64-char hex, npub, or nprofile`);
  }
  return normalized;
}

function normalizeEventId(raw: string): string {
  const trimmed = raw.trim();
  return HEX_64_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function appendGroupMetadataTags(tags: string[][], meta: GroupMetadataInput): void {
  if (meta.name !== undefined) {
    tags.push(['name', meta.name.trim()]);
  }
  if (meta.about !== undefined) {
    tags.push(['about', meta.about.trim()]);
  }
  if (meta.picture !== undefined) {
    tags.push(['picture', meta.picture.trim()]);
  }
  if (meta.isPrivate !== undefined) {
    tags.push([meta.isPrivate ? 'private' : 'public']);
  }
  if (meta.isClosed !== undefined) {
    tags.push([meta.isClosed ? 'closed' : 'open']);
  }
  if (meta.isRestricted !== undefined) {
    tags.push([meta.isRestricted ? 'restricted' : 'unrestricted']);
  }
  if (meta.isHidden !== undefined) {
    tags.push([meta.isHidden ? 'hidden' : 'visible']);
  }
}

function parseMetadataTags(tags: readonly string[][]): GroupMetadataInput {
  const meta: GroupMetadataInput = {};
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length === 0) continue;
    switch (tag[0]) {
      case 'name':
        if (typeof tag[1] === 'string') meta.name = tag[1].trim();
        break;
      case 'about':
        if (typeof tag[1] === 'string') meta.about = tag[1].trim();
        break;
      case 'picture':
        if (typeof tag[1] === 'string') meta.picture = tag[1].trim();
        break;
      case 'private':
        meta.isPrivate = true;
        break;
      case 'public':
        meta.isPrivate = false;
        break;
      case 'closed':
        meta.isClosed = true;
        break;
      case 'open':
        meta.isClosed = false;
        break;
      case 'restricted':
        meta.isRestricted = true;
        break;
      case 'unrestricted':
        meta.isRestricted = false;
        break;
      case 'hidden':
        meta.isHidden = true;
        break;
      case 'visible':
        meta.isHidden = false;
        break;
    }
  }
  return meta;
}

function getTagValue(tags: readonly string[][], name: string): string | null {
  const found = tags.find(
    (t) => Array.isArray(t) && t[0] === name && typeof t[1] === 'string' && t[1].length > 0,
  );
  return found ? found[1] : null;
}

function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unsigned Event Template Builders (all include ["h", groupId]; NIP-70 ["-"]
// is omitted because single-relay scope is implied by the NIP-29 spec)
// ---------------------------------------------------------------------------

/** Build a NIP-29 `kind: 9` group chat message template. */
export function buildGroupChatMessageTemplate(
  input: GroupChatMessageInput,
): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const tags: string[][] = [['h', groupId]];
  const seenPTags = new Set<string>();

  const normalizedRelay = input.relayUrl
    ? (normalizeRelayUrl(input.relayUrl) ?? input.relayUrl.trim())
    : '';

  const replyToIdRaw = input.replyToId?.trim() ?? '';
  let normalizedReplyPubkey: string | null = null;
  if (input.replyToPubkey !== undefined && input.replyToPubkey.trim().length > 0) {
    normalizedReplyPubkey = assertNormalizedPubkey(input.replyToPubkey, 'replyToPubkey');
  }

  if (replyToIdRaw.length > 0) {
    const replyId = normalizeEventId(replyToIdRaw);
    if (normalizedReplyPubkey) {
      tags.push(['q', replyId, normalizedRelay, normalizedReplyPubkey]);
    } else if (normalizedRelay) {
      tags.push(['q', replyId, normalizedRelay]);
    } else {
      tags.push(['q', replyId]);
    }
  }

  if (input.previousEventIds && input.previousEventIds.length > 0) {
    const prefixes: string[] = [];
    const seenPrefixes = new Set<string>();
    for (const rawId of input.previousEventIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!HEX_8_TO_64_RE.test(trimmed)) continue;
      const prefix = trimmed.slice(0, 8).toLowerCase();
      if (!seenPrefixes.has(prefix)) {
        seenPrefixes.add(prefix);
        prefixes.push(prefix);
      }
    }
    if (prefixes.length > 0) {
      tags.push(['previous', ...prefixes]);
    }
  }

  if (input.extraTags) {
    for (const tag of input.extraTags) {
      if (!Array.isArray(tag) || tag.length === 0) continue;
      if (tag.length === 1 && tag[0] === '-') continue;
      if (tag[0] === 'h') continue;
      if (tag[0] === 'p' && typeof tag[1] === 'string') {
        const pk = normalizePubkey(tag[1]);
        if (pk) {
          if (seenPTags.has(pk)) continue;
          seenPTags.add(pk);
          tags.push(['p', pk, ...tag.slice(2)]);
          continue;
        }
      }
      tags.push([...tag]);
    }
  }

  const candidatePubkeys: string[] = [
    ...(normalizedReplyPubkey ? [normalizedReplyPubkey] : []),
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ];
  for (const rawPk of candidatePubkeys) {
    const pk = normalizePubkey(rawPk);
    if (pk && !seenPTags.has(pk)) {
      seenPTags.add(pk);
      tags.push(['p', pk]);
    }
  }

  tags.push(['client', 'scruple-talk']);

  return {
    kind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.content,
  };
}

/** Build a NIP-25 `kind: 7` reaction scoped to a NIP-29 group message. */
export function buildGroupReactionTemplate(input: GroupReactionInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const targetId = normalizeEventId(input.targetId);
  if (!targetId) {
    throw new Error('targetId is required for group reaction');
  }
  const targetAuthor = assertNormalizedPubkey(input.targetAuthorPubkey, 'targetAuthorPubkey');
  const normalizedRelay = input.relayUrl
    ? (normalizeRelayUrl(input.relayUrl) ?? input.relayUrl.trim())
    : '';
  const eTag = normalizedRelay ? ['e', targetId, normalizedRelay] : ['e', targetId, ''];

  return {
    kind: NOSTR_KINDS.REACTION,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['h', groupId],
      eTag,
      ['p', targetAuthor],
      ['k', String(NOSTR_KINDS.GROUP_CHAT_MESSAGE)],
    ],
    content: input.emoji,
  };
}

/** Build a NIP-29 `kind: 9007` create-group moderation event template. */
export function buildGroupCreateTemplate(input: GroupCreateInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const tags: string[][] = [['h', groupId]];
  appendGroupMetadataTags(tags, input);
  return {
    kind: NOSTR_KINDS.GROUP_CREATE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: '',
  };
}

/** Build a NIP-29 `kind: 9002` edit-metadata moderation event template. */
export function buildGroupEditMetadataTemplate(
  input: GroupEditMetadataInput,
): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const tags: string[][] = [['h', groupId]];
  appendGroupMetadataTags(tags, input);
  return {
    kind: NOSTR_KINDS.GROUP_EDIT_METADATA,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: '',
  };
}

/** Build a NIP-29 `kind: 9000` put-user moderation event template. */
export function buildGroupPutUserTemplate(input: GroupPutUserInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const targetPubkey = assertNormalizedPubkey(input.targetPubkey, 'targetPubkey');
  const roles = dedupeStrings(input.roles ?? []);
  return {
    kind: NOSTR_KINDS.GROUP_PUT_USER,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['h', groupId], ['p', targetPubkey, ...roles]],
    content: (input.reason ?? '').trim(),
  };
}

/** Build a NIP-29 `kind: 9001` remove-user moderation event template. */
export function buildGroupRemoveUserTemplate(input: GroupRemoveUserInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const targetPubkey = assertNormalizedPubkey(input.targetPubkey, 'targetPubkey');
  const tags: string[][] = [['h', groupId], ['p', targetPubkey]];
  if (input.ban === true) {
    tags.push(['ban']);
  }
  return {
    kind: NOSTR_KINDS.GROUP_REMOVE_USER,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: (input.reason ?? '').trim(),
  };
}

/** Build a NIP-29 `kind: 9005` delete-event moderation event template. */
export function buildGroupDeleteEventTemplate(input: GroupDeleteEventInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const targetEventId = normalizeEventId(input.targetEventId);
  if (!targetEventId) {
    throw new Error('targetEventId is required for group delete-event');
  }
  return {
    kind: NOSTR_KINDS.GROUP_DELETE_EVENT,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['h', groupId], ['e', targetEventId]],
    content: (input.reason ?? '').trim(),
  };
}

/** Build a NIP-29 `kind: 9008` delete-group moderation event template. */
export function buildGroupDeleteTemplate(input: GroupDeleteInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  return {
    kind: NOSTR_KINDS.GROUP_DELETE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['h', groupId]],
    content: (input.reason ?? '').trim(),
  };
}

/** Build a NIP-29 `kind: 9009` create-invite moderation event template. */
export function buildGroupCreateInviteTemplate(
  input: GroupCreateInviteInput,
): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const code = input.code.trim();
  if (!code) {
    throw new Error('code is required for group create-invite');
  }
  return {
    kind: NOSTR_KINDS.GROUP_CREATE_INVITE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['h', groupId], ['code', code]],
    content: '',
  };
}

/** Build a NIP-29 `kind: 9021` join-request event template. */
export function buildGroupJoinRequestTemplate(input: GroupJoinRequestInput): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  const tags: string[][] = [['h', groupId]];
  const code = input.code?.trim();
  if (code) {
    tags.push(['code', code]);
  }
  return {
    kind: NOSTR_KINDS.GROUP_JOIN_REQUEST,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: (input.reason ?? '').trim(),
  };
}

/** Build a NIP-29 `kind: 9022` leave-request event template. */
export function buildGroupLeaveRequestTemplate(
  input: GroupLeaveRequestInput,
): UnsignedEventTemplate {
  const groupId = assertValidGroupId(input.groupId);
  return {
    kind: NOSTR_KINDS.GROUP_LEAVE_REQUEST,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [['h', groupId]],
    content: (input.reason ?? '').trim(),
  };
}

// ---------------------------------------------------------------------------
// Event Parsers
// ---------------------------------------------------------------------------

/** Parse a relay-generated NIP-29 `kind: 39000` group metadata event. */
export function parseGroupMetadataEvent(event: NostrEvent): ParsedGroupMetadata | null {
  if (event.kind !== NOSTR_KINDS.GROUP_METADATA) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const meta = parseMetadataTags(event.tags);
  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    name: meta.name && meta.name.length > 0 ? meta.name : groupId,
    about: meta.about ?? '',
    picture: meta.picture ?? '',
    isPrivate: meta.isPrivate ?? false,
    isClosed: meta.isClosed ?? false,
    isRestricted: meta.isRestricted ?? false,
    isHidden: meta.isHidden ?? false,
    event,
  };
}

/** Parse a relay-generated NIP-29 `kind: 39001` group admins event. */
export function parseGroupAdminsEvent(event: NostrEvent): ParsedGroupAdmins | null {
  if (event.kind !== NOSTR_KINDS.GROUP_ADMINS) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const byPubkey = new Map<string, string[]>();
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'p' || typeof tag[1] !== 'string') continue;
    const pk = normalizePubkey(tag[1]);
    if (!pk) continue;
    const existing = byPubkey.get(pk) ?? [];
    const roleSet = new Set(existing);
    for (let i = 2; i < tag.length; i++) {
      const role = typeof tag[i] === 'string' ? tag[i].trim() : '';
      if (role && !roleSet.has(role)) {
        roleSet.add(role);
        existing.push(role);
      }
    }
    byPubkey.set(pk, existing);
  }

  const admins: ParsedGroupAdmin[] = Array.from(byPubkey.entries()).map(([pubkey, roles]) => ({
    pubkey,
    roles,
  }));

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    admins,
    event,
  };
}

/** Parse a relay-generated NIP-29 `kind: 39002` group members event. */
export function parseGroupMembersEvent(event: NostrEvent): ParsedGroupMembers | null {
  if (event.kind !== NOSTR_KINDS.GROUP_MEMBERS) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    members: getPTagPubkeys(event.tags),
    event,
  };
}

/** Parse a relay-generated NIP-29 `kind: 39003` group roles event. */
export function parseGroupRolesEvent(event: NostrEvent): ParsedGroupRoles | null {
  if (event.kind !== NOSTR_KINDS.GROUP_ROLES) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const roles: ParsedGroupRole[] = [];
  const seen = new Set<string>();
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'role' || typeof tag[1] !== 'string') continue;
    const name = tag[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof tag[2] === 'string' ? tag[2].trim() : '';
    roles.push({ name, description });
  }

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    roles,
    event,
  };
}

/** Parse a NIP-29 `kind: 9` group chat message event. */
export function parseChatMessageEvent(event: NostrEvent): ParsedChatMessage | null {
  if (event.kind !== NOSTR_KINDS.GROUP_CHAT_MESSAGE) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  let replyToId: string | null = null;
  let replyToPubkey: string | null = null;
  let replyToRelayUrl: string | null = null;

  const qTag = event.tags.find(
    (t) => Array.isArray(t) && t[0] === 'q' && typeof t[1] === 'string' && t[1].trim().length > 0,
  );
  if (qTag) {
    replyToId = normalizeEventId(qTag[1]);
    replyToRelayUrl =
      typeof qTag[2] === 'string' && qTag[2].trim().length > 0 ? qTag[2].trim() : null;
    replyToPubkey = typeof qTag[3] === 'string' ? normalizePubkey(qTag[3]) : null;
  } else {
    const eTags = event.tags.filter(
      (t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string' && t[1].trim().length > 0,
    );
    const replyETag = eTags.find((t) => t[3] === 'reply') ?? eTags[0];
    if (replyETag) {
      replyToId = normalizeEventId(replyETag[1]);
      replyToRelayUrl =
        typeof replyETag[2] === 'string' && replyETag[2].trim().length > 0
          ? replyETag[2].trim()
          : null;
      replyToPubkey =
        (typeof replyETag[3] === 'string' ? normalizePubkey(replyETag[3]) : null) ??
        (typeof replyETag[4] === 'string' ? normalizePubkey(replyETag[4]) : null);
    }
  }

  const previousEventIds: string[] = [];
  const seenPrev = new Set<string>();
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'previous') continue;
    for (let i = 1; i < tag.length; i++) {
      if (typeof tag[i] !== 'string') continue;
      const val = tag[i].trim().toLowerCase();
      if (HEX_8_LOWER_RE.test(val) && !seenPrev.has(val)) {
        seenPrev.add(val);
        previousEventIds.push(val);
      }
    }
  }

  const mentionedPubkeys: string[] = [];
  const seenMentions = new Set<string>();
  for (const pk of [...getPTagPubkeys(event.tags), ...extractMentionedPubkeys(event.content)]) {
    if (!seenMentions.has(pk)) {
      seenMentions.add(pk);
      mentionedPubkeys.push(pk);
    }
  }

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    content: event.content,
    replyToId,
    replyToPubkey,
    replyToRelayUrl,
    previousEventIds,
    mentionedPubkeys,
    event,
  };
}

/** Parse a NIP-25 `kind: 7` reaction scoped to a NIP-29 group (requires valid `h` and `e` tags). */
export function parseGroupReactionEvent(event: NostrEvent): ParsedGroupReaction | null {
  if (event.kind !== NOSTR_KINDS.REACTION) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const targetIdRaw = getTagValue(event.tags, 'e');
  if (!targetIdRaw) return null;
  const targetId = normalizeEventId(targetIdRaw);

  const pTags = getPTagPubkeys(event.tags);
  const targetAuthorPubkey = pTags.length > 0 ? pTags[0] : null;

  const kRaw = getTagValue(event.tags, 'k');
  const parsedK = kRaw ? Number.parseInt(kRaw, 10) : Number.NaN;
  const targetKind = Number.isInteger(parsedK) ? parsedK : null;

  const rawEmoji = event.content.trim();
  const emoji = !rawEmoji || rawEmoji === '+' ? '👍' : rawEmoji;

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    targetId,
    targetAuthorPubkey,
    targetKind,
    emoji,
    event,
  };
}

/** Parse any NIP-29 moderation event (`9000`, `9001`, `9002`, `9005`, `9007`, `9008`, `9009`). */
export function parseGroupModerationEvent(event: NostrEvent): ParsedGroupModerationEvent | null {
  if (!isNip29ModerationKind(event.kind)) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const base = {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    kind: event.kind,
    createdAt: event.created_at,
    reason: event.content.trim(),
    targetPubkey: null as string | null,
    roles: [] as string[],
    ban: false,
    targetEventId: null as string | null,
    targetEventIds: [] as string[],
    metadata: null as GroupMetadataInput | null,
    code: null as string | null,
    event,
  };

  switch (event.kind) {
    case NOSTR_KINDS.GROUP_PUT_USER: {
      const pTag = event.tags.find(
        (t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string',
      );
      const targetPubkey = pTag ? normalizePubkey(pTag[1]) : null;
      if (!targetPubkey) return null;
      const roles = dedupeStrings(
        pTag!.slice(2).filter((v): v is string => typeof v === 'string'),
      );
      return {
        ...base,
        action: 'put_user',
        targetPubkey,
        roles,
      };
    }

    case NOSTR_KINDS.GROUP_REMOVE_USER: {
      const pTag = event.tags.find(
        (t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string',
      );
      const targetPubkey = pTag ? normalizePubkey(pTag[1]) : null;
      if (!targetPubkey) return null;
      const ban = event.tags.some((t) => Array.isArray(t) && t[0] === 'ban');
      return {
        ...base,
        action: 'remove_user',
        targetPubkey,
        ban,
      };
    }

    case NOSTR_KINDS.GROUP_EDIT_METADATA:
      return {
        ...base,
        action: 'edit_metadata',
        metadata: parseMetadataTags(event.tags),
      };

    case NOSTR_KINDS.GROUP_DELETE_EVENT: {
      const targetEventIds: string[] = [];
      const seen = new Set<string>();
      for (const tag of event.tags) {
        if (!Array.isArray(tag) || tag[0] !== 'e' || typeof tag[1] !== 'string') continue;
        const id = normalizeEventId(tag[1]);
        if (id && !seen.has(id)) {
          seen.add(id);
          targetEventIds.push(id);
        }
      }
      if (targetEventIds.length === 0) return null;
      return {
        ...base,
        action: 'delete_event',
        targetEventId: targetEventIds[0],
        targetEventIds,
      };
    }

    case NOSTR_KINDS.GROUP_CREATE:
      return {
        ...base,
        action: 'create_group',
        metadata: parseMetadataTags(event.tags),
      };

    case NOSTR_KINDS.GROUP_DELETE:
      return {
        ...base,
        action: 'delete_group',
      };

    case NOSTR_KINDS.GROUP_CREATE_INVITE: {
      const rawCode = getTagValue(event.tags, 'code');
      const code = rawCode?.trim() ?? '';
      if (!code) return null;
      return {
        ...base,
        action: 'create_invite',
        code,
      };
    }
  }
}

/** Parse a NIP-29 `kind: 9021` join-request event. */
export function parseGroupJoinRequestEvent(event: NostrEvent): ParsedGroupJoinRequest | null {
  if (event.kind !== NOSTR_KINDS.GROUP_JOIN_REQUEST) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  const rawCode = getTagValue(event.tags, 'code');
  const code = rawCode && rawCode.trim().length > 0 ? rawCode.trim() : null;

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    code,
    reason: event.content.trim(),
    event,
  };
}

/** Parse a NIP-29 `kind: 9022` leave-request event. */
export function parseGroupLeaveRequestEvent(event: NostrEvent): ParsedGroupLeaveRequest | null {
  if (event.kind !== NOSTR_KINDS.GROUP_LEAVE_REQUEST) return null;
  const groupId = extractGroupIdTag(event);
  if (!isValidGroupId(groupId)) return null;

  return {
    id: event.id,
    groupId,
    pubkey: normalizePubkey(event.pubkey) ?? event.pubkey,
    createdAt: event.created_at,
    reason: event.content.trim(),
    event,
  };
}
