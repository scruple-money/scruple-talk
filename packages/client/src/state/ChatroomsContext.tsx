import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  NOSTR_KINDS,
  buildDeletionTemplate,
  buildGroupChatMessageTemplate,
  buildGroupCreateInviteTemplate,
  buildGroupCreateTemplate,
  buildGroupDeleteEventTemplate,
  buildGroupDeleteTemplate,
  buildGroupEditMetadataTemplate,
  buildGroupJoinRequestTemplate,
  buildGroupLeaveRequestTemplate,
  buildGroupPutUserTemplate,
  buildGroupReactionTemplate,
  buildGroupRemoveUserTemplate,
  isValidGroupId,
  normalizePubkey,
  parseChatMessageEvent,
  parseGroupAdminsEvent,
  parseGroupJoinRequestEvent,
  parseGroupLeaveRequestEvent,
  parseGroupMembersEvent,
  parseGroupMetadataEvent,
  parseGroupModerationEvent,
  parseGroupReactionEvent,
  parseGroupRolesEvent,
  type GroupCreateInput,
  type GroupEditMetadataInput,
  type NostrEvent,
  type ParsedChatMessage,
  type ParsedGroupAdmin,
  type ParsedGroupJoinRequest,
  type ParsedGroupLeaveRequest,
  type ParsedGroupMetadata,
  type ParsedGroupModerationEvent,
  type ParsedGroupReaction,
  type ParsedGroupRole,
} from '@scruple-talk/shared';
import { profilePool } from '../lib/profile-pool';
import { useAuth } from './AuthContext';
import { useConfig } from './ConfigContext';
import { useRelay } from './RelayContext';

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'scruple-talk:chatrooms-sidebar-collapsed';
export const SIDEBAR_ROOM_STORAGE_KEY = 'scruple-talk:chatrooms-sidebar-room';
export const SIDEBAR_SPLIT_STORAGE_KEY = 'scruple-talk:chatrooms-sidebar-split';
const CHATROOMS_READ_STORAGE_PREFIX = 'scruple-talk:chatrooms-read:v1:';

export type SidebarSplitMode = 'split' | 'compact';

export interface ChatroomSummary {
  groupId: string;
  name: string;
  about: string;
  picture: string;
  isPrivate: boolean;
  isClosed: boolean;
  isRestricted: boolean;
  isHidden: boolean;
  createdAt: number;
  memberCount: number;
  adminCount: number;
  lastMessageAt: number | null;
  lastMessagePreview: string | null;
  lastMessageAuthor: string | null;
  unreadCount: number;
  metadata: ParsedGroupMetadata;
}

export interface ChatroomInvite {
  id: string;
  groupId: string;
  code: string;
  createdBy: string;
  createdAt: number;
}

export interface ChatroomBan {
  pubkey: string;
  bannedBy: string;
  bannedAt: number;
  reason: string;
}

export interface SendChatMessageInput {
  groupId: string;
  content: string;
  replyToId?: string;
  replyToPubkey?: string;
  mentionedPubkeys?: readonly string[];
  extraTags?: string[][];
}

export interface ToggleChatReactionInput {
  groupId: string;
  targetId: string;
  targetAuthorPubkey: string;
  emoji: string;
  existingReactionEventId?: string | null;
}

export interface ChatroomsContextValue {
  /** Whether the currently authenticated user is a configured relay admin. */
  isAdmin: boolean;
  /** Normalized 64-char hex pubkeys of all configured relay admins. */
  adminPubkeySet: ReadonlySet<string>;
  /** All active chatrooms sorted deterministically. */
  rooms: ChatroomSummary[];
  /** Lookup map of active chatrooms by `groupId`. */
  roomsById: ReadonlyMap<string, ChatroomSummary>;
  /** Active messages per group (excluding author `kind: 5` and admin `kind: 9005` deletions), sorted chronologically. */
  messagesByGroup: ReadonlyMap<string, ParsedChatMessage[]>;
  /** Active group reactions keyed by target message event ID. */
  reactionsByMessageId: ReadonlyMap<string, ParsedGroupReaction[]>;
  /** Member pubkeys per group from relay `39002` events. */
  membersByGroup: ReadonlyMap<string, string[]>;
  /** Admin entries per group from relay `39001` events. */
  adminsByGroup: ReadonlyMap<string, ParsedGroupAdmin[]>;
  /** Role definitions per group from relay `39003` events. */
  rolesByGroup: ReadonlyMap<string, ParsedGroupRole[]>;
  /** Currently banned pubkeys per group (chronologically derived from `9001` vs `9000`). */
  bannedPubkeysByGroup: ReadonlyMap<string, ReadonlySet<string>>;
  /** Detailed ban records per group (sorted newest first). */
  bansByGroup: ReadonlyMap<string, ChatroomBan[]>;
  /** Pending `9021` join requests per group whose requester is not yet a member and not rejected/removed. */
  pendingJoinRequestsByGroup: ReadonlyMap<string, ParsedGroupJoinRequest[]>;
  /** Invite codes per group from `9009` events (relay restricts delivery to admins). */
  invitesByGroup: ReadonlyMap<string, ChatroomInvite[]>;
  /** Moderation event log (`9000`–`9009`) per group sorted newest first. */
  modLogByGroup: ReadonlyMap<string, ParsedGroupModerationEvent[]>;
  /** Unread message count per active group. */
  unreadCountByGroup: ReadonlyMap<string, number>;
  /** Sum of unread messages across all active chatrooms. */
  totalUnreadChatrooms: number;
  /** Currently focused chatroom ID (used to subscribe and auto-mark read). */
  activeGroupId: string | null;
  setActiveGroupId: (groupId: string | null) => void;
  /** Group ID currently open in the admin moderation modal (ensures mod/invite/join history is subscribed). */
  moderatingGroupId: string | null;
  setModeratingGroupId: (groupId: string | null) => void;
  markGroupRead: (groupId: string) => void;
  directoryLoading: boolean;
  roomLoading: boolean;
  /** Persisted desktop sidebar collapsed state (`false` = expanded by default). */
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  /** Selected room displayed inside the embedded desktop chatrooms sidebar. */
  sidebarGroupId: string | null;
  setSidebarGroupId: (groupId: string | null) => void;
  /** Desktop sidebar width mode: `'split'` (~50/50 split) or `'compact'` (380px docked). */
  sidebarSplitMode: SidebarSplitMode;
  setSidebarSplitMode: (mode: SidebarSplitMode) => void;
  toggleSidebarSplitMode: () => void;
  /** Direct ingestion hook (also handy for optimistic updates and testing). */
  ingestEvent: (event: NostrEvent) => void;
  // Actions
  createChatroom: (input: GroupCreateInput) => Promise<NostrEvent>;
  editChatroomMetadata: (input: GroupEditMetadataInput) => Promise<NostrEvent>;
  deleteChatroom: (groupId: string, reason?: string) => Promise<NostrEvent>;
  sendMessage: (input: SendChatMessageInput) => Promise<ParsedChatMessage>;
  toggleReaction: (input: ToggleChatReactionInput) => Promise<void>;
  deleteOwnMessage: (targetId: string) => Promise<void>;
  modDeleteMessage: (groupId: string, targetEventId: string, reason?: string) => Promise<NostrEvent>;
  putUser: (
    groupId: string,
    targetPubkey: string,
    options?: { roles?: readonly string[]; reason?: string },
  ) => Promise<NostrEvent>;
  removeUser: (
    groupId: string,
    targetPubkey: string,
    options?: { ban?: boolean; reason?: string },
  ) => Promise<NostrEvent>;
  createInvite: (groupId: string, code: string) => Promise<NostrEvent>;
  joinChatroom: (
    groupId: string,
    options?: { code?: string; reason?: string },
  ) => Promise<NostrEvent>;
  leaveChatroom: (groupId: string, reason?: string) => Promise<NostrEvent>;
}

export function loadSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? 'true' : 'false');
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function loadSidebarGroupId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_ROOM_STORAGE_KEY);
    return raw && isValidGroupId(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function saveSidebarGroupId(groupId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (groupId && isValidGroupId(groupId)) {
      window.localStorage.setItem(SIDEBAR_ROOM_STORAGE_KEY, groupId);
    } else {
      window.localStorage.removeItem(SIDEBAR_ROOM_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function loadSidebarSplitMode(): SidebarSplitMode {
  if (typeof window === 'undefined') return 'split';
  try {
    const raw = window.localStorage.getItem(SIDEBAR_SPLIT_STORAGE_KEY);
    return raw === 'compact' ? 'compact' : 'split';
  } catch {
    return 'split';
  }
}

export function saveSidebarSplitMode(mode: SidebarSplitMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_SPLIT_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function chatroomsReadKey(pubkey: string | null): string {
  return `${CHATROOMS_READ_STORAGE_PREFIX}${pubkey || 'anon'}`;
}

function loadLastReadMap(pubkey: string | null): Record<string, number> {
  if (!pubkey || typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(chatroomsReadKey(pubkey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [gid, ts] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidGroupId(gid) && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        out[gid] = Math.floor(ts);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveLastReadMap(pubkey: string | null, map: Record<string, number>): void {
  if (!pubkey || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(chatroomsReadKey(pubkey), JSON.stringify(map));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function isNewerAddressable(
  incomingCreatedAt: number,
  incomingId: string,
  existing?: { createdAt: number; id: string },
): boolean {
  if (!existing) return true;
  if (incomingCreatedAt > existing.createdAt) return true;
  if (incomingCreatedAt === existing.createdAt && incomingId > existing.id) return true;
  return false;
}

function isDeletedByAuthor(
  authorDeletions: ReadonlyMap<string, ReadonlySet<string>>,
  eventId: string,
  authorPubkey: string,
): boolean {
  return authorDeletions.get(eventId)?.has(authorPubkey) === true;
}

function countHTags(tags: readonly string[][]): number {
  if (!Array.isArray(tags)) return 0;
  let count = 0;
  for (const tag of tags) {
    if (Array.isArray(tag) && tag[0] === 'h') count += 1;
  }
  return count;
}

const ChatroomsContext = createContext<ChatroomsContextValue | null>(null);

export function ChatroomsProvider({ children }: { children: ReactNode }): ReactElement {
  const { config } = useConfig();
  const { pubkey } = useAuth();
  const { isWhitelistedConnected, relayUrl, subscribe, publishEvent } = useRelay();

  const normalizedPubkey = useMemo(
    () => (pubkey ? (normalizePubkey(pubkey) ?? pubkey) : null),
    [pubkey],
  );

  const adminPubkeySet = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const raw of config.adminPubkeys ?? []) {
      const pk = normalizePubkey(raw);
      if (pk) set.add(pk);
    }
    return set;
  }, [config.adminPubkeys]);

  const isAdmin = Boolean(normalizedPubkey && adminPubkeySet.has(normalizedPubkey));

  const expectedRelayPubkey = useMemo(() => {
    const raw = config.relayPubkey?.trim() ?? '';
    if (!raw) return '';
    return normalizePubkey(raw) ?? raw.toLowerCase();
  }, [config.relayPubkey]);

  const expectedRelayPubkeyRef = useRef(expectedRelayPubkey);
  expectedRelayPubkeyRef.current = expectedRelayPubkey;

  const [metadataByGroup, setMetadataByGroup] = useState<Map<string, ParsedGroupMetadata>>(
    () => new Map(),
  );
  const [optimisticMetaByGroup, setOptimisticMetaByGroup] = useState<
    Map<string, ParsedGroupMetadata>
  >(() => new Map());
  const [adminsEventByGroup, setAdminsEventByGroup] = useState<
    Map<string, { id: string; createdAt: number; admins: ParsedGroupAdmin[] }>
  >(() => new Map());
  const [membersEventByGroup, setMembersEventByGroup] = useState<
    Map<string, { id: string; createdAt: number; members: string[] }>
  >(() => new Map());
  const [rolesEventByGroup, setRolesEventByGroup] = useState<
    Map<string, { id: string; createdAt: number; roles: ParsedGroupRole[] }>
  >(() => new Map());
  const [deletedGroupAt, setDeletedGroupAt] = useState<Map<string, number>>(() => new Map());

  const [messagesMap, setMessagesMap] = useState<Map<string, ParsedChatMessage>>(() => new Map());
  const [reactionsMap, setReactionsMap] = useState<Map<string, ParsedGroupReaction>>(
    () => new Map(),
  );
  const [modEventsMap, setModEventsMap] = useState<Map<string, ParsedGroupModerationEvent>>(
    () => new Map(),
  );
  const [joinRequestsMap, setJoinRequestsMap] = useState<Map<string, ParsedGroupJoinRequest>>(
    () => new Map(),
  );
  const [leaveRequestsMap, setLeaveRequestsMap] = useState<Map<string, ParsedGroupLeaveRequest>>(
    () => new Map(),
  );

  // targetEventId -> Set<authorPubkey> (NIP-09 kind:5 deletions)
  const [authorDeletions, setAuthorDeletions] = useState<Map<string, Set<string>>>(
    () => new Map(),
  );
  // groupId -> Set<targetEventId> (NIP-29 kind:9005 admin deletions)
  const [modDeletedByGroup, setModDeletedByGroup] = useState<Map<string, Set<string>>>(
    () => new Map(),
  );

  const [activeGroupId, setActiveGroupIdState] = useState<string | null>(null);
  const [moderatingGroupId, setModeratingGroupIdState] = useState<string | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [roomLoading, setRoomLoading] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(() =>
    loadSidebarCollapsed(),
  );
  const [sidebarGroupId, setSidebarGroupIdState] = useState<string | null>(() =>
    loadSidebarGroupId(),
  );
  const [sidebarSplitMode, setSidebarSplitModeState] = useState<SidebarSplitMode>(() =>
    loadSidebarSplitMode(),
  );
  const [lastReadByGroup, setLastReadByGroup] = useState<Record<string, number>>(() =>
    loadLastReadMap(normalizedPubkey),
  );

  // Reload per-user read watermarks when user changes
  useEffect(() => {
    setLastReadByGroup(loadLastReadMap(normalizedPubkey));
  }, [normalizedPubkey]);

  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarCollapsedState(collapsed);
    saveSidebarCollapsed(collapsed);
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsedState((prev) => {
      const next = !prev;
      saveSidebarCollapsed(next);
      return next;
    });
  }, []);

  const setSidebarGroupId = useCallback((groupId: string | null) => {
    const valid = groupId && isValidGroupId(groupId) ? groupId : null;
    setSidebarGroupIdState(valid);
    saveSidebarGroupId(valid);
  }, []);

  const setSidebarSplitMode = useCallback((mode: SidebarSplitMode) => {
    setSidebarSplitModeState(mode);
    saveSidebarSplitMode(mode);
  }, []);

  const toggleSidebarSplitMode = useCallback(() => {
    setSidebarSplitModeState((prev) => {
      const next: SidebarSplitMode = prev === 'split' ? 'compact' : 'split';
      saveSidebarSplitMode(next);
      return next;
    });
  }, []);

  const setActiveGroupId = useCallback((groupId: string | null) => {
    setActiveGroupIdState(groupId && isValidGroupId(groupId) ? groupId : null);
  }, []);

  const setModeratingGroupId = useCallback((groupId: string | null) => {
    setModeratingGroupIdState(groupId && isValidGroupId(groupId) ? groupId : null);
  }, []);

  const metaSyncSeqRef = useRef(0);
  const activeMetaSyncUnsubsRef = useRef<Set<() => void>>(new Set());
  const requestedMissingMetaRef = useRef<Set<string>>(new Set());

  // Batched ingestion queue (mirrors ForumContext)
  const pendingEventsRef = useRef<NostrEvent[]>([]);
  const flushHandleRef = useRef<
    { type: 'raf'; id: number } | { type: 'timeout'; id: ReturnType<typeof setTimeout> } | null
  >(null);

  const cancelScheduledFlush = useCallback(() => {
    const handle = flushHandleRef.current;
    if (!handle) return;
    flushHandleRef.current = null;
    if (
      handle.type === 'raf' &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(handle.id);
    } else if (handle.type === 'timeout') {
      clearTimeout(handle.id);
    }
  }, []);

  const flushPendingEvents = useCallback(() => {
    cancelScheduledFlush();
    const batch = pendingEventsRef.current;
    if (batch.length === 0) return;
    pendingEventsRef.current = [];

    const relayPk = expectedRelayPubkeyRef.current;
    const metaUpdates: ParsedGroupMetadata[] = [];
    const adminsUpdates: Array<{
      groupId: string;
      id: string;
      createdAt: number;
      admins: ParsedGroupAdmin[];
    }> = [];
    const membersUpdates: Array<{
      groupId: string;
      id: string;
      createdAt: number;
      members: string[];
    }> = [];
    const rolesUpdates: Array<{
      groupId: string;
      id: string;
      createdAt: number;
      roles: ParsedGroupRole[];
    }> = [];
    const groupDeletes: Array<{ groupId: string; createdAt: number }> = [];
    const parsedMessages: ParsedChatMessage[] = [];
    const parsedReactions: ParsedGroupReaction[] = [];
    const parsedMods: ParsedGroupModerationEvent[] = [];
    const parsedJoins: ParsedGroupJoinRequest[] = [];
    const parsedLeaves: ParsedGroupLeaveRequest[] = [];
    const kind5Deletes: Array<{ pubkey: string; targetIds: string[] }> = [];
    const kind9005Deletes: Array<{ groupId: string; targetIds: string[] }> = [];
    const pubkeysToHydrate = new Set<string>();

    for (const event of batch) {
      const evPubkey = normalizePubkey(event.pubkey) ?? event.pubkey;

      // Verify relay signing pubkey for 39000–39003 addressable metadata events (fail closed)
      if (
        event.kind === NOSTR_KINDS.GROUP_METADATA ||
        event.kind === NOSTR_KINDS.GROUP_ADMINS ||
        event.kind === NOSTR_KINDS.GROUP_MEMBERS ||
        event.kind === NOSTR_KINDS.GROUP_ROLES
      ) {
        if (!relayPk || evPubkey !== relayPk) {
          continue;
        }
        if (event.kind === NOSTR_KINDS.GROUP_METADATA) {
          const parsed = parseGroupMetadataEvent(event);
          if (parsed) metaUpdates.push(parsed);
        } else if (event.kind === NOSTR_KINDS.GROUP_ADMINS) {
          const parsed = parseGroupAdminsEvent(event);
          if (parsed) {
            adminsUpdates.push({
              groupId: parsed.groupId,
              id: parsed.id,
              createdAt: parsed.createdAt,
              admins: parsed.admins,
            });
            for (const a of parsed.admins) pubkeysToHydrate.add(a.pubkey);
          }
        } else if (event.kind === NOSTR_KINDS.GROUP_MEMBERS) {
          const parsed = parseGroupMembersEvent(event);
          if (parsed) {
            membersUpdates.push({
              groupId: parsed.groupId,
              id: parsed.id,
              createdAt: parsed.createdAt,
              members: parsed.members,
            });
            for (const m of parsed.members.slice(0, 60)) pubkeysToHydrate.add(m);
          }
        } else if (event.kind === NOSTR_KINDS.GROUP_ROLES) {
          const parsed = parseGroupRolesEvent(event);
          if (parsed) {
            rolesUpdates.push({
              groupId: parsed.groupId,
              id: parsed.id,
              createdAt: parsed.createdAt,
              roles: parsed.roles,
            });
          }
        }
        continue;
      }

      if (event.kind === NOSTR_KINDS.DELETION) {
        const targetIds = event.tags
          .filter((t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string' && t[1].length > 0)
          .map((t) => {
            const trimmed = t[1].trim();
            return /^[0-9a-fA-F]{64}$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
          });
        if (targetIds.length > 0) {
          kind5Deletes.push({ pubkey: evPubkey, targetIds });
        }
        continue;
      }

      if (event.kind === NOSTR_KINDS.GROUP_CHAT_MESSAGE) {
        if (countHTags(event.tags) !== 1) continue;
        const parsed = parseChatMessageEvent(event);
        if (parsed) {
          parsedMessages.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
        }
        continue;
      }

      if (event.kind === NOSTR_KINDS.REACTION) {
        if (countHTags(event.tags) !== 1) continue;
        const parsed = parseGroupReactionEvent(event);
        if (parsed) {
          parsedReactions.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
        }
        continue;
      }

      if (event.kind === NOSTR_KINDS.GROUP_JOIN_REQUEST) {
        if (countHTags(event.tags) !== 1) continue;
        const parsed = parseGroupJoinRequestEvent(event);
        if (parsed) {
          parsedJoins.push(parsed);
          pubkeysToHydrate.add(parsed.pubkey);
        }
        continue;
      }

      if (event.kind === NOSTR_KINDS.GROUP_LEAVE_REQUEST) {
        if (countHTags(event.tags) !== 1) continue;
        const parsed = parseGroupLeaveRequestEvent(event);
        if (parsed) {
          parsedLeaves.push(parsed);
        }
        continue;
      }

      if (countHTags(event.tags) === 1) {
        const mod = parseGroupModerationEvent(event);
        if (mod) {
          parsedMods.push(mod);
          pubkeysToHydrate.add(mod.pubkey);
          if (mod.targetPubkey) pubkeysToHydrate.add(mod.targetPubkey);
          if (mod.action === 'delete_group') {
            groupDeletes.push({ groupId: mod.groupId, createdAt: mod.createdAt });
          } else if (mod.action === 'delete_event' && mod.targetEventIds.length > 0) {
            kind9005Deletes.push({ groupId: mod.groupId, targetIds: mod.targetEventIds });
          }
        }
      }
    }

    if (pubkeysToHydrate.size > 0) {
      profilePool.request(Array.from(pubkeysToHydrate));
    }

    if (metaUpdates.length > 0) {
      setMetadataByGroup((prev) => {
        let next: Map<string, ParsedGroupMetadata> | null = null;
        for (const item of metaUpdates) {
          const current = next ?? prev;
          const existing = current.get(item.groupId);
          if (!isNewerAddressable(item.createdAt, item.id, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(item.groupId, item);
        }
        return next ?? prev;
      });
      // Clear superseded optimistic entries once authoritative 39000 arrives
      setOptimisticMetaByGroup((prev) => {
        if (prev.size === 0) return prev;
        let next: Map<string, ParsedGroupMetadata> | null = null;
        for (const item of metaUpdates) {
          const current = next ?? prev;
          const opt = current.get(item.groupId);
          if (opt && item.createdAt >= opt.createdAt) {
            if (!next) next = new Map(prev);
            next.delete(item.groupId);
          }
        }
        return next ?? prev;
      });
    }

    if (adminsUpdates.length > 0) {
      setAdminsEventByGroup((prev) => {
        let next: Map<string, { id: string; createdAt: number; admins: ParsedGroupAdmin[] }> | null =
          null;
        for (const item of adminsUpdates) {
          const current = next ?? prev;
          const existing = current.get(item.groupId);
          if (!isNewerAddressable(item.createdAt, item.id, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(item.groupId, {
            id: item.id,
            createdAt: item.createdAt,
            admins: item.admins,
          });
        }
        return next ?? prev;
      });
    }

    if (membersUpdates.length > 0) {
      setMembersEventByGroup((prev) => {
        let next: Map<string, { id: string; createdAt: number; members: string[] }> | null = null;
        for (const item of membersUpdates) {
          const current = next ?? prev;
          const existing = current.get(item.groupId);
          if (!isNewerAddressable(item.createdAt, item.id, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(item.groupId, {
            id: item.id,
            createdAt: item.createdAt,
            members: item.members,
          });
        }
        return next ?? prev;
      });
    }

    if (rolesUpdates.length > 0) {
      setRolesEventByGroup((prev) => {
        let next: Map<string, { id: string; createdAt: number; roles: ParsedGroupRole[] }> | null =
          null;
        for (const item of rolesUpdates) {
          const current = next ?? prev;
          const existing = current.get(item.groupId);
          if (!isNewerAddressable(item.createdAt, item.id, existing)) continue;
          if (!next) next = new Map(prev);
          next.set(item.groupId, {
            id: item.id,
            createdAt: item.createdAt,
            roles: item.roles,
          });
        }
        return next ?? prev;
      });
    }

    if (groupDeletes.length > 0) {
      setDeletedGroupAt((prev) => {
        let next: Map<string, number> | null = null;
        for (const del of groupDeletes) {
          const current = next ?? prev;
          const prevTs = current.get(del.groupId) ?? -1;
          if (del.createdAt >= prevTs) {
            if (!next) next = new Map(prev);
            next.set(del.groupId, del.createdAt);
          }
        }
        return next ?? prev;
      });
      setOptimisticMetaByGroup((prev) => {
        if (prev.size === 0) return prev;
        let next: Map<string, ParsedGroupMetadata> | null = null;
        for (const del of groupDeletes) {
          const current = next ?? prev;
          const opt = current.get(del.groupId);
          if (opt && del.createdAt >= opt.createdAt) {
            if (!next) next = new Map(prev);
            next.delete(del.groupId);
          }
        }
        return next ?? prev;
      });
    }

    if (kind5Deletes.length > 0) {
      setAuthorDeletions((prev) => {
        let next: Map<string, Set<string>> | null = null;
        for (const del of kind5Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const existing = current.get(id);
            if (existing?.has(del.pubkey)) continue;
            if (!next) next = new Map(prev);
            const updated = new Set(existing ?? []);
            updated.add(del.pubkey);
            next.set(id, updated);
          }
        }
        return next ?? prev;
      });
    }

    if (kind9005Deletes.length > 0) {
      setModDeletedByGroup((prev) => {
        let next: Map<string, Set<string>> | null = null;
        for (const del of kind9005Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const existing = current.get(del.groupId);
            if (existing?.has(id)) continue;
            if (!next) next = new Map(prev);
            const updated = new Set(existing ?? []);
            updated.add(id);
            next.set(del.groupId, updated);
          }
        }
        return next ?? prev;
      });
    }

    if (parsedMessages.length > 0 || kind5Deletes.length > 0 || kind9005Deletes.length > 0) {
      setMessagesMap((prev) => {
        let next: Map<string, ParsedChatMessage> | null = null;
        for (const msg of parsedMessages) {
          const current = next ?? prev;
          if (current.has(msg.id)) continue;
          if (!next) next = new Map(prev);
          next.set(msg.id, msg);
        }
        for (const del of kind5Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const found = current.get(id);
            if (found && found.pubkey === del.pubkey) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        for (const del of kind9005Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const found = current.get(id);
            if (found && found.groupId === del.groupId) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        return next ?? prev;
      });
    }

    if (parsedReactions.length > 0 || kind5Deletes.length > 0 || kind9005Deletes.length > 0) {
      setReactionsMap((prev) => {
        let next: Map<string, ParsedGroupReaction> | null = null;
        for (const r of parsedReactions) {
          const current = next ?? prev;
          if (current.has(r.id)) continue;
          if (!next) next = new Map(prev);
          next.set(r.id, r);
        }
        for (const del of kind5Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const found = current.get(id);
            if (found && found.pubkey === del.pubkey) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        for (const del of kind9005Deletes) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const found = current.get(id);
            if (found && found.groupId === del.groupId) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        return next ?? prev;
      });
    }

    if (parsedMods.length > 0) {
      setModEventsMap((prev) => {
        let next: Map<string, ParsedGroupModerationEvent> | null = null;
        for (const mod of parsedMods) {
          const current = next ?? prev;
          if (current.has(mod.id)) continue;
          if (!next) next = new Map(prev);
          next.set(mod.id, mod);
        }
        return next ?? prev;
      });
    }

    if (parsedJoins.length > 0) {
      setJoinRequestsMap((prev) => {
        let next: Map<string, ParsedGroupJoinRequest> | null = null;
        for (const req of parsedJoins) {
          const current = next ?? prev;
          if (current.has(req.id)) continue;
          if (!next) next = new Map(prev);
          next.set(req.id, req);
        }
        return next ?? prev;
      });
    }

    if (parsedLeaves.length > 0) {
      setLeaveRequestsMap((prev) => {
        let next: Map<string, ParsedGroupLeaveRequest> | null = null;
        for (const req of parsedLeaves) {
          const current = next ?? prev;
          if (current.has(req.id)) continue;
          if (!next) next = new Map(prev);
          next.set(req.id, req);
        }
        return next ?? prev;
      });
    }
  }, [cancelScheduledFlush]);

  const scheduleFlush = useCallback(() => {
    if (flushHandleRef.current !== null) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const id = window.requestAnimationFrame(() => {
        flushHandleRef.current = null;
        flushPendingEvents();
      });
      flushHandleRef.current = { type: 'raf', id };
    } else {
      const id = setTimeout(() => {
        flushHandleRef.current = null;
        flushPendingEvents();
      }, 16);
      flushHandleRef.current = { type: 'timeout', id };
    }
  }, [flushPendingEvents]);

  useEffect(() => () => cancelScheduledFlush(), [cancelScheduledFlush]);

  const ingestEvent = useCallback(
    (event: NostrEvent) => {
      pendingEventsRef.current.push(event);
      scheduleFlush();
    },
    [scheduleFlush],
  );

  const ingestEventImmediate = useCallback(
    (event: NostrEvent) => {
      pendingEventsRef.current.push(event);
      flushPendingEvents();
    },
    [flushPendingEvents],
  );

  // One-shot targeted metadata fetch for a specific group (e.g. immediately after joining a hidden room)
  const syncGroupMetadata = useCallback(
    (groupId: string) => {
      if (!isWhitelistedConnected || !isValidGroupId(groupId)) return;
      const subId = `chatroom-meta-sync-${groupId}-${++metaSyncSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        flushPendingEvents();
        if (unsub) {
          activeMetaSyncUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
      };

      unsub = subscribe(
        subId,
        [
          {
            kinds: [
              NOSTR_KINDS.GROUP_METADATA,
              NOSTR_KINDS.GROUP_ADMINS,
              NOSTR_KINDS.GROUP_MEMBERS,
              NOSTR_KINDS.GROUP_ROLES,
            ],
            '#d': [groupId],
            limit: 20,
          },
        ],
        {
          onEvent: (ev) => ingestEvent(ev),
          onEose: finish,
          onClosed: finish,
        },
      );

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activeMetaSyncUnsubsRef.current.add(unsub);
      }
    },
    [isWhitelistedConnected, subscribe, ingestEvent, flushPendingEvents],
  );

  useEffect(() => {
    return () => {
      for (const unsub of activeMetaSyncUnsubsRef.current) unsub();
      activeMetaSyncUnsubsRef.current.clear();
      requestedMissingMetaRef.current.clear();
    };
  }, []);

  // Reset per-session chatroom state when disconnected or switching user keys
  useEffect(() => {
    for (const unsub of activeMetaSyncUnsubsRef.current) unsub();
    activeMetaSyncUnsubsRef.current.clear();
    requestedMissingMetaRef.current.clear();

    if (!isWhitelistedConnected || !expectedRelayPubkey) {
      cancelScheduledFlush();
      pendingEventsRef.current = [];
      setMetadataByGroup(new Map());
      setOptimisticMetaByGroup(new Map());
      setAdminsEventByGroup(new Map());
      setMembersEventByGroup(new Map());
      setRolesEventByGroup(new Map());
      setDeletedGroupAt(new Map());
      setMessagesMap(new Map());
      setReactionsMap(new Map());
      setModEventsMap(new Map());
      setJoinRequestsMap(new Map());
      setLeaveRequestsMap(new Map());
      setAuthorDeletions(new Map());
      setModDeletedByGroup(new Map());
      setDirectoryLoading(false);
      setRoomLoading(false);
      return;
    }

    setDirectoryLoading(true);
    const unsub = subscribe(
      'chatrooms-directory',
      [
        {
          kinds: [
            NOSTR_KINDS.GROUP_METADATA,
            NOSTR_KINDS.GROUP_ADMINS,
            NOSTR_KINDS.GROUP_MEMBERS,
            NOSTR_KINDS.GROUP_ROLES,
          ],
          limit: 500,
        },
        { kinds: [NOSTR_KINDS.GROUP_DELETE], limit: 200 },
        { kinds: [NOSTR_KINDS.GROUP_CHAT_MESSAGE], limit: 250 },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => {
          flushPendingEvents();
          setDirectoryLoading(false);
        },
        onClosed: () => {
          flushPendingEvents();
          setDirectoryLoading(false);
        },
      },
    );

    return () => {
      unsub();
    };
  }, [
    isWhitelistedConnected,
    expectedRelayPubkey,
    normalizedPubkey,
    subscribe,
    ingestEvent,
    flushPendingEvents,
    cancelScheduledFlush,
  ]);

  // Whether current user is recognized as a member/admin of the active chatroom.
  // Used to immediately re-subscribe chatroom-room-<id> when membership flips false -> true
  // (e.g. joining a private or hidden room via invite code / admin approval) so historical messages load.
  const isActiveRoomMember = Boolean(
    activeGroupId &&
      normalizedPubkey &&
      (isAdmin ||
        (membersEventByGroup.get(activeGroupId)?.members.includes(normalizedPubkey) ?? false)),
  );

  // When 39002 arrives granting us membership in a hidden group whose 39000 metadata we don't have yet,
  // fetch 39000-39003 immediately so the room appears in the sidebar and opens without a reload.
  useEffect(() => {
    if (!isWhitelistedConnected || !normalizedPubkey) return;
    for (const gid of metadataByGroup.keys()) {
      requestedMissingMetaRef.current.delete(gid);
    }
    for (const [gid, entry] of membersEventByGroup.entries()) {
      if (
        entry.members.includes(normalizedPubkey) &&
        !metadataByGroup.has(gid) &&
        !requestedMissingMetaRef.current.has(gid)
      ) {
        requestedMissingMetaRef.current.add(gid);
        syncGroupMetadata(gid);
      }
    }
  }, [isWhitelistedConnected, normalizedPubkey, membersEventByGroup, metadataByGroup, syncGroupMetadata]);

  // Active chatroom subscription for messages, reactions, deletions, moderation & membership actions
  useEffect(() => {
    if (!isWhitelistedConnected || !activeGroupId) {
      setRoomLoading(false);
      return;
    }

    setRoomLoading(true);
    const unsub = subscribe(
      `chatroom-room-${activeGroupId}`,
      [
        { kinds: [NOSTR_KINDS.GROUP_CHAT_MESSAGE], '#h': [activeGroupId], limit: 500 },
        { kinds: [NOSTR_KINDS.REACTION], '#h': [activeGroupId], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], limit: 200 },
        {
          kinds: [
            NOSTR_KINDS.GROUP_PUT_USER,
            NOSTR_KINDS.GROUP_REMOVE_USER,
            NOSTR_KINDS.GROUP_EDIT_METADATA,
            NOSTR_KINDS.GROUP_DELETE_EVENT,
            NOSTR_KINDS.GROUP_CREATE,
            NOSTR_KINDS.GROUP_DELETE,
            NOSTR_KINDS.GROUP_CREATE_INVITE,
            NOSTR_KINDS.GROUP_JOIN_REQUEST,
            NOSTR_KINDS.GROUP_LEAVE_REQUEST,
          ],
          '#h': [activeGroupId],
          limit: 300,
        },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => {
          flushPendingEvents();
          setRoomLoading(false);
        },
        onClosed: () => {
          flushPendingEvents();
          setRoomLoading(false);
        },
      },
    );

    return () => {
      unsub();
    };
  }, [
    isWhitelistedConnected,
    activeGroupId,
    isActiveRoomMember,
    subscribe,
    ingestEvent,
    flushPendingEvents,
  ]);

  // Dedicated moderation subscription when ChatroomAdminModal is opened from outside the target room
  // (e.g. sidebar gear button on / or another room, or /chat lobby MODERATE button).
  useEffect(() => {
    if (!isWhitelistedConnected || !moderatingGroupId || moderatingGroupId === activeGroupId) {
      return;
    }

    const unsub = subscribe(
      `chatroom-mod-${moderatingGroupId}`,
      [
        {
          kinds: [
            NOSTR_KINDS.GROUP_METADATA,
            NOSTR_KINDS.GROUP_ADMINS,
            NOSTR_KINDS.GROUP_MEMBERS,
            NOSTR_KINDS.GROUP_ROLES,
          ],
          '#d': [moderatingGroupId],
          limit: 20,
        },
        {
          kinds: [
            NOSTR_KINDS.GROUP_PUT_USER,
            NOSTR_KINDS.GROUP_REMOVE_USER,
            NOSTR_KINDS.GROUP_EDIT_METADATA,
            NOSTR_KINDS.GROUP_DELETE_EVENT,
            NOSTR_KINDS.GROUP_CREATE,
            NOSTR_KINDS.GROUP_DELETE,
            NOSTR_KINDS.GROUP_CREATE_INVITE,
            NOSTR_KINDS.GROUP_JOIN_REQUEST,
            NOSTR_KINDS.GROUP_LEAVE_REQUEST,
          ],
          '#h': [moderatingGroupId],
          limit: 300,
        },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => flushPendingEvents(),
        onClosed: () => flushPendingEvents(),
      },
    );

    return () => {
      unsub();
    };
  }, [
    isWhitelistedConnected,
    moderatingGroupId,
    activeGroupId,
    subscribe,
    ingestEvent,
    flushPendingEvents,
  ]);

  // Merge relay-authoritative 39000 with optimistic local overlays, excluding 9008 deleted rooms
  // and hidden rooms from which the current non-admin user has been removed or has left.
  const activeMetadataByGroup = useMemo(() => {
    const merged = new Map<string, ParsedGroupMetadata>();
    for (const [gid, meta] of optimisticMetaByGroup.entries()) {
      const delTs = deletedGroupAt.get(gid);
      if (delTs !== undefined && delTs >= meta.createdAt) continue;
      merged.set(gid, meta);
    }
    for (const [gid, meta] of metadataByGroup.entries()) {
      const delTs = deletedGroupAt.get(gid);
      if (delTs !== undefined && delTs >= meta.createdAt) continue;
      const existing = merged.get(gid);
      if (!existing || meta.createdAt >= existing.createdAt) {
        merged.set(gid, meta);
      }
    }
    if (normalizedPubkey && !isAdmin) {
      for (const [gid, meta] of merged.entries()) {
        if (!meta.isHidden) continue;
        const memberEntry = membersEventByGroup.get(gid);
        if (memberEntry && !memberEntry.members.includes(normalizedPubkey)) {
          merged.delete(gid);
        }
      }
    }
    return merged;
  }, [
    metadataByGroup,
    optimisticMetaByGroup,
    deletedGroupAt,
    membersEventByGroup,
    normalizedPubkey,
    isAdmin,
  ]);

  const membersByGroup = useMemo<ReadonlyMap<string, string[]>>(() => {
    const map = new Map<string, string[]>();
    for (const [gid, entry] of membersEventByGroup.entries()) {
      map.set(gid, entry.members);
    }
    return map;
  }, [membersEventByGroup]);

  const adminsByGroup = useMemo<ReadonlyMap<string, ParsedGroupAdmin[]>>(() => {
    const map = new Map<string, ParsedGroupAdmin[]>();
    for (const [gid, entry] of adminsEventByGroup.entries()) {
      map.set(gid, entry.admins);
    }
    return map;
  }, [adminsEventByGroup]);

  const rolesByGroup = useMemo<ReadonlyMap<string, ParsedGroupRole[]>>(() => {
    const map = new Map<string, ParsedGroupRole[]>();
    for (const [gid, entry] of rolesEventByGroup.entries()) {
      map.set(gid, entry.roles);
    }
    return map;
  }, [rolesEventByGroup]);

  const messagesByGroup = useMemo<ReadonlyMap<string, ParsedChatMessage[]>>(() => {
    const map = new Map<string, ParsedChatMessage[]>();
    for (const msg of messagesMap.values()) {
      if (isDeletedByAuthor(authorDeletions, msg.id, msg.pubkey)) continue;
      if (modDeletedByGroup.get(msg.groupId)?.has(msg.id)) continue;
      const delTs = deletedGroupAt.get(msg.groupId);
      if (delTs !== undefined && msg.createdAt <= delTs) continue;
      if (normalizedPubkey && !isAdmin) {
        const meta = activeMetadataByGroup.get(msg.groupId);
        const memberEntry = membersEventByGroup.get(msg.groupId);
        if (
          (meta?.isPrivate || meta?.isHidden) &&
          memberEntry &&
          !memberEntry.members.includes(normalizedPubkey)
        ) {
          continue;
        }
      }

      const list = map.get(msg.groupId) ?? [];
      list.push(msg);
      map.set(msg.groupId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
    return map;
  }, [
    messagesMap,
    authorDeletions,
    modDeletedByGroup,
    deletedGroupAt,
    activeMetadataByGroup,
    membersEventByGroup,
    normalizedPubkey,
    isAdmin,
  ]);

  const reactionsByMessageId = useMemo<ReadonlyMap<string, ParsedGroupReaction[]>>(() => {
    const map = new Map<string, ParsedGroupReaction[]>();
    for (const r of reactionsMap.values()) {
      if (isDeletedByAuthor(authorDeletions, r.id, r.pubkey)) continue;
      if (modDeletedByGroup.get(r.groupId)?.has(r.id)) continue;
      const targetMsg = messagesMap.get(r.targetId);
      if (targetMsg && targetMsg.groupId !== r.groupId) continue;
      const list = map.get(r.targetId) ?? [];
      list.push(r);
      map.set(r.targetId, list);
    }
    return map;
  }, [reactionsMap, messagesMap, authorDeletions, modDeletedByGroup]);

  const modLogByGroup = useMemo<ReadonlyMap<string, ParsedGroupModerationEvent[]>>(() => {
    const map = new Map<string, ParsedGroupModerationEvent[]>();
    for (const ev of modEventsMap.values()) {
      const list = map.get(ev.groupId) ?? [];
      list.push(ev);
      map.set(ev.groupId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    }
    return map;
  }, [modEventsMap]);

  // Chronologically track 9001 vs 9000 per target pubkey to derive active bans
  const { bannedPubkeysByGroup, bansByGroup } = useMemo(() => {
    const pubkeysMap = new Map<string, ReadonlySet<string>>();
    const recordsMap = new Map<string, ChatroomBan[]>();

    for (const [gid, events] of modLogByGroup.entries()) {
      const meta = activeMetadataByGroup.get(gid);
      const isOpenRoom = meta ? !meta.isRestricted && !meta.isPrivate : false;
      const chronological = [...events].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
      const activeBans = new Map<string, ChatroomBan>();

      for (const ev of chronological) {
        if (!ev.targetPubkey) continue;
        if (ev.action === 'put_user') {
          activeBans.delete(ev.targetPubkey);
        } else if (ev.action === 'remove_user') {
          if (ev.ban || isOpenRoom) {
            activeBans.set(ev.targetPubkey, {
              pubkey: ev.targetPubkey,
              bannedBy: ev.pubkey,
              bannedAt: ev.createdAt,
              reason: ev.reason,
            });
          }
        }
      }

      if (activeBans.size > 0) {
        pubkeysMap.set(gid, new Set(activeBans.keys()));
        recordsMap.set(
          gid,
          Array.from(activeBans.values()).sort(
            (a, b) => b.bannedAt - a.bannedAt || a.pubkey.localeCompare(b.pubkey),
          ),
        );
      }
    }

    return { bannedPubkeysByGroup: pubkeysMap, bansByGroup: recordsMap };
  }, [modLogByGroup, activeMetadataByGroup]);

  // Pending 9021 join requests: requester not in members and not subsequently put/removed/left
  const pendingJoinRequestsByGroup = useMemo<ReadonlyMap<string, ParsedGroupJoinRequest[]>>(() => {
    // Latest join request per (groupId, pubkey)
    const latestJoinByGroup = new Map<string, Map<string, ParsedGroupJoinRequest>>();
    for (const req of joinRequestsMap.values()) {
      let byUser = latestJoinByGroup.get(req.groupId);
      if (!byUser) {
        byUser = new Map();
        latestJoinByGroup.set(req.groupId, byUser);
      }
      const existing = byUser.get(req.pubkey);
      if (!existing || isNewerAddressable(req.createdAt, req.id, existing)) {
        byUser.set(req.pubkey, req);
      }
    }

    // Latest leave request timestamp per (groupId, pubkey)
    const latestLeaveByGroup = new Map<string, Map<string, number>>();
    for (const req of leaveRequestsMap.values()) {
      let byUser = latestLeaveByGroup.get(req.groupId);
      if (!byUser) {
        byUser = new Map();
        latestLeaveByGroup.set(req.groupId, byUser);
      }
      const prevTs = byUser.get(req.pubkey) ?? -1;
      if (req.createdAt > prevTs) {
        byUser.set(req.pubkey, req.createdAt);
      }
    }

    const result = new Map<string, ParsedGroupJoinRequest[]>();
    for (const [gid, byUser] of latestJoinByGroup.entries()) {
      const memberSet = new Set(membersByGroup.get(gid) ?? []);
      const modEvents = modLogByGroup.get(gid) ?? [];
      const leaveMap = latestLeaveByGroup.get(gid);
      const pending: ParsedGroupJoinRequest[] = [];

      for (const req of byUser.values()) {
        if (memberSet.has(req.pubkey) || adminPubkeySet.has(req.pubkey)) continue;

        const leaveTs = leaveMap?.get(req.pubkey);
        if (leaveTs !== undefined && leaveTs >= req.createdAt) continue;

        const resolvedByMod = modEvents.some(
          (ev) =>
            (ev.action === 'put_user' || ev.action === 'remove_user') &&
            ev.targetPubkey === req.pubkey &&
            ev.createdAt >= req.createdAt,
        );
        if (resolvedByMod) continue;

        pending.push(req);
      }

      if (pending.length > 0) {
        pending.sort((a, b) => b.createdAt - a.createdAt || a.pubkey.localeCompare(b.pubkey));
        result.set(gid, pending);
      }
    }

    return result;
  }, [joinRequestsMap, leaveRequestsMap, membersByGroup, modLogByGroup, adminPubkeySet]);

  // Invites (9009) deduplicated by code per group
  const invitesByGroup = useMemo<ReadonlyMap<string, ChatroomInvite[]>>(() => {
    const map = new Map<string, ChatroomInvite[]>();
    for (const [gid, events] of modLogByGroup.entries()) {
      const byCode = new Map<string, ChatroomInvite>();
      for (const ev of events) {
        if (ev.action !== 'create_invite' || !ev.code) continue;
        if (!byCode.has(ev.code)) {
          byCode.set(ev.code, {
            id: ev.id,
            groupId: gid,
            code: ev.code,
            createdBy: ev.pubkey,
            createdAt: ev.createdAt,
          });
        }
      }
      if (byCode.size > 0) {
        const list = Array.from(byCode.values()).sort(
          (a, b) => b.createdAt - a.createdAt || a.code.localeCompare(b.code),
        );
        map.set(gid, list);
      }
    }
    return map;
  }, [modLogByGroup]);

  // Unread counts per active group
  const { unreadCountByGroup, totalUnreadChatrooms } = useMemo(() => {
    const counts = new Map<string, number>();
    let total = 0;

    for (const gid of activeMetadataByGroup.keys()) {
      if (activeGroupId && gid === activeGroupId) {
        counts.set(gid, 0);
        continue;
      }
      const msgs = messagesByGroup.get(gid) ?? [];
      const cutoff = lastReadByGroup[gid] ?? 0;
      let unread = 0;
      for (const msg of msgs) {
        if (normalizedPubkey && msg.pubkey === normalizedPubkey) continue;
        if (msg.createdAt > cutoff) {
          unread += 1;
        }
      }
      counts.set(gid, unread);
      total += unread;
    }

    return { unreadCountByGroup: counts, totalUnreadChatrooms: total };
  }, [activeMetadataByGroup, activeGroupId, messagesByGroup, lastReadByGroup, normalizedPubkey]);

  // Mark group read helper
  const messagesByGroupRef = useRef(messagesByGroup);
  messagesByGroupRef.current = messagesByGroup;

  const markGroupRead = useCallback(
    (groupId: string) => {
      if (!isValidGroupId(groupId)) return;
      const msgs = messagesByGroupRef.current.get(groupId) ?? [];
      const maxMsgTs = msgs.length > 0 ? msgs[msgs.length - 1].createdAt : 0;
      const nowSec = Math.floor(Date.now() / 1000);
      const targetTs = Math.max(maxMsgTs, nowSec);

      setLastReadByGroup((prev) => {
        const current = prev[groupId] ?? 0;
        if (current >= targetTs) return prev;
        const next = { ...prev, [groupId]: targetTs };
        saveLastReadMap(normalizedPubkey, next);
        return next;
      });
    },
    [normalizedPubkey],
  );

  // Auto-mark active chatroom read whenever new messages arrive in it
  const activeMsgCount = activeGroupId ? (messagesByGroup.get(activeGroupId)?.length ?? 0) : 0;
  useEffect(() => {
    if (!activeGroupId || !isWhitelistedConnected) return;
    markGroupRead(activeGroupId);
  }, [activeGroupId, activeMsgCount, isWhitelistedConnected, markGroupRead]);

  // Deterministic sorted room summaries
  const { rooms, roomsById } = useMemo(() => {
    const list: ChatroomSummary[] = [];
    for (const meta of activeMetadataByGroup.values()) {
      const msgs = messagesByGroup.get(meta.groupId) ?? [];
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      const members = membersByGroup.get(meta.groupId) ?? [];
      const admins = adminsByGroup.get(meta.groupId) ?? [];
      const unreadCount = unreadCountByGroup.get(meta.groupId) ?? 0;
      list.push({
        groupId: meta.groupId,
        name: meta.name,
        about: meta.about,
        picture: meta.picture,
        isPrivate: meta.isPrivate,
        isClosed: meta.isClosed,
        isRestricted: meta.isRestricted,
        isHidden: meta.isHidden,
        createdAt: meta.createdAt,
        memberCount: members.length,
        adminCount: admins.length,
        lastMessageAt: lastMsg ? lastMsg.createdAt : null,
        lastMessagePreview: lastMsg ? lastMsg.content.replace(/\s+/g, ' ').trim() : null,
        lastMessageAuthor: lastMsg ? lastMsg.pubkey : null,
        unreadCount,
        metadata: meta,
      });
    }
    list.sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
        a.groupId.localeCompare(b.groupId),
    );
    const byId = new Map<string, ChatroomSummary>();
    for (const r of list) byId.set(r.groupId, r);
    return { rooms: list, roomsById: byId };
  }, [activeMetadataByGroup, messagesByGroup, membersByGroup, adminsByGroup, unreadCountByGroup]);

  // Actions
  const createChatroom = useCallback(
    async (input: GroupCreateInput): Promise<NostrEvent> => {
      const template = buildGroupCreateTemplate(input);
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      // Optimistically populate room metadata until relay 39000 broadcast arrives
      const optimistic: ParsedGroupMetadata = {
        id: signed.id,
        groupId: input.groupId,
        pubkey: expectedRelayPubkeyRef.current || signed.pubkey,
        createdAt: signed.created_at,
        name: input.name?.trim() || input.groupId,
        about: input.about?.trim() ?? '',
        picture: input.picture?.trim() ?? '',
        isPrivate: input.isPrivate ?? false,
        isClosed: input.isClosed ?? false,
        isRestricted: input.isRestricted ?? false,
        isHidden: input.isHidden ?? false,
        event: signed,
      };
      setOptimisticMetaByGroup((prev) => {
        const next = new Map(prev);
        next.set(input.groupId, optimistic);
        return next;
      });
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const editChatroomMetadata = useCallback(
    async (input: GroupEditMetadataInput): Promise<NostrEvent> => {
      const template = buildGroupEditMetadataTemplate(input);
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      setOptimisticMetaByGroup((prev) => {
        const base = activeMetadataByGroup.get(input.groupId);
        const next = new Map(prev);
        next.set(input.groupId, {
          id: signed.id,
          groupId: input.groupId,
          pubkey: base?.pubkey ?? expectedRelayPubkeyRef.current ?? signed.pubkey,
          createdAt: Math.max(signed.created_at, (base?.createdAt ?? 0) + 1),
          name: input.name !== undefined ? input.name.trim() || input.groupId : (base?.name ?? input.groupId),
          about: input.about !== undefined ? input.about.trim() : (base?.about ?? ''),
          picture: input.picture !== undefined ? input.picture.trim() : (base?.picture ?? ''),
          isPrivate: input.isPrivate !== undefined ? input.isPrivate : (base?.isPrivate ?? false),
          isClosed: input.isClosed !== undefined ? input.isClosed : (base?.isClosed ?? false),
          isRestricted:
            input.isRestricted !== undefined ? input.isRestricted : (base?.isRestricted ?? false),
          isHidden: input.isHidden !== undefined ? input.isHidden : (base?.isHidden ?? false),
          event: signed,
        });
        return next;
      });
      return signed;
    },
    [publishEvent, ingestEventImmediate, activeMetadataByGroup],
  );

  const deleteChatroom = useCallback(
    async (groupId: string, reason?: string): Promise<NostrEvent> => {
      const template = buildGroupDeleteTemplate({ groupId, reason });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const sendMessage = useCallback(
    async (input: SendChatMessageInput): Promise<ParsedChatMessage> => {
      const recent = messagesByGroupRef.current.get(input.groupId) ?? [];
      const previousEventIds = recent.slice(-3).map((m) => m.id);
      const template = buildGroupChatMessageTemplate({
        groupId: input.groupId,
        content: input.content,
        replyToId: input.replyToId,
        replyToPubkey: input.replyToPubkey,
        relayUrl,
        previousEventIds,
        mentionedPubkeys: input.mentionedPubkeys,
        extraTags: input.extraTags,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      const parsed = parseChatMessageEvent(signed);
      if (!parsed) throw new Error('Published chatroom message could not be parsed.');
      return parsed;
    },
    [publishEvent, relayUrl, ingestEventImmediate],
  );

  const toggleReaction = useCallback(
    async (input: ToggleChatReactionInput): Promise<void> => {
      if (input.existingReactionEventId) {
        const delTemplate = buildDeletionTemplate({
          targetIds: [input.existingReactionEventId],
          targetKind: NOSTR_KINDS.REACTION,
        });
        const signedDel = await publishEvent(delTemplate);
        ingestEventImmediate(signedDel);
        return;
      }
      const template = buildGroupReactionTemplate({
        groupId: input.groupId,
        targetId: input.targetId,
        targetAuthorPubkey: input.targetAuthorPubkey,
        emoji: input.emoji,
        relayUrl,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
    },
    [publishEvent, relayUrl, ingestEventImmediate],
  );

  const deleteOwnMessage = useCallback(
    async (targetId: string): Promise<void> => {
      const template = buildDeletionTemplate({
        targetIds: [targetId],
        targetKind: NOSTR_KINDS.GROUP_CHAT_MESSAGE,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
    },
    [publishEvent, ingestEventImmediate],
  );

  const modDeleteMessage = useCallback(
    async (groupId: string, targetEventId: string, reason?: string): Promise<NostrEvent> => {
      const template = buildGroupDeleteEventTemplate({
        groupId,
        targetEventId,
        reason,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const putUser = useCallback(
    async (
      groupId: string,
      targetPubkey: string,
      options?: { roles?: readonly string[]; reason?: string },
    ): Promise<NostrEvent> => {
      const template = buildGroupPutUserTemplate({
        groupId,
        targetPubkey,
        roles: options?.roles,
        reason: options?.reason,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const removeUser = useCallback(
    async (
      groupId: string,
      targetPubkey: string,
      options?: { ban?: boolean; reason?: string },
    ): Promise<NostrEvent> => {
      const template = buildGroupRemoveUserTemplate({
        groupId,
        targetPubkey,
        ban: options?.ban,
        reason: options?.reason,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const createInvite = useCallback(
    async (groupId: string, code: string): Promise<NostrEvent> => {
      const template = buildGroupCreateInviteTemplate({ groupId, code });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const joinChatroom = useCallback(
    async (
      groupId: string,
      options?: { code?: string; reason?: string },
    ): Promise<NostrEvent> => {
      const template = buildGroupJoinRequestTemplate({
        groupId,
        code: options?.code,
        reason: options?.reason,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      // Immediately fetch 39000-39003 in case joining unlocked a hidden/private room
      syncGroupMetadata(groupId);
      return signed;
    },
    [publishEvent, ingestEventImmediate, syncGroupMetadata],
  );

  const leaveChatroom = useCallback(
    async (groupId: string, reason?: string): Promise<NostrEvent> => {
      const template = buildGroupLeaveRequestTemplate({
        groupId,
        reason,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      return signed;
    },
    [publishEvent, ingestEventImmediate],
  );

  const value = useMemo<ChatroomsContextValue>(
    () => ({
      isAdmin,
      adminPubkeySet,
      rooms,
      roomsById,
      messagesByGroup,
      reactionsByMessageId,
      membersByGroup,
      adminsByGroup,
      rolesByGroup,
      bannedPubkeysByGroup,
      bansByGroup,
      pendingJoinRequestsByGroup,
      invitesByGroup,
      modLogByGroup,
      unreadCountByGroup,
      totalUnreadChatrooms,
      activeGroupId,
      setActiveGroupId,
      moderatingGroupId,
      setModeratingGroupId,
      markGroupRead,
      directoryLoading,
      roomLoading,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarGroupId,
      setSidebarGroupId,
      sidebarSplitMode,
      setSidebarSplitMode,
      toggleSidebarSplitMode,
      ingestEvent,
      createChatroom,
      editChatroomMetadata,
      deleteChatroom,
      sendMessage,
      toggleReaction,
      deleteOwnMessage,
      modDeleteMessage,
      putUser,
      removeUser,
      createInvite,
      joinChatroom,
      leaveChatroom,
    }),
    [
      isAdmin,
      adminPubkeySet,
      rooms,
      roomsById,
      messagesByGroup,
      reactionsByMessageId,
      membersByGroup,
      adminsByGroup,
      rolesByGroup,
      bannedPubkeysByGroup,
      bansByGroup,
      pendingJoinRequestsByGroup,
      invitesByGroup,
      modLogByGroup,
      unreadCountByGroup,
      totalUnreadChatrooms,
      activeGroupId,
      setActiveGroupId,
      moderatingGroupId,
      setModeratingGroupId,
      markGroupRead,
      directoryLoading,
      roomLoading,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarGroupId,
      setSidebarGroupId,
      sidebarSplitMode,
      setSidebarSplitMode,
      toggleSidebarSplitMode,
      ingestEvent,
      createChatroom,
      editChatroomMetadata,
      deleteChatroom,
      sendMessage,
      toggleReaction,
      deleteOwnMessage,
      modDeleteMessage,
      putUser,
      removeUser,
      createInvite,
      joinChatroom,
      leaveChatroom,
    ],
  );

  return <ChatroomsContext.Provider value={value}>{children}</ChatroomsContext.Provider>;
}

export function useChatrooms(): ChatroomsContextValue {
  const ctx = useContext(ChatroomsContext);
  if (!ctx) throw new Error('useChatrooms must be used inside ChatroomsProvider');
  return ctx;
}

export function useOptionalChatrooms(): ChatroomsContextValue | null {
  return useContext(ChatroomsContext);
}
