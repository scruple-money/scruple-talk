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
  extractMentionedPubkeys,
  getPTagPubkeys,
  NOSTR_KINDS,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import type { DirectMessage } from '../lib/nip17';
import { buildTopicPostPath } from '../lib/routes';
import type { ActiveTrade } from '../lib/trade-crypto';
import { useAuth } from './AuthContext';
import { useForum } from './ForumContext';
import { useMessages } from './MessagesContext';
import { useRelay } from './RelayContext';
import { useOptionalTrade } from './TradeContext';

export type NotificationKind = 'reply' | 'mention' | 'dm' | 'trade';

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  actorPubkey: string;
  createdAt: number;
  read: boolean;
  title: string;
  preview: string;
  href: string;
  topicId?: string;
  replyId?: string;
  peerPubkey?: string;
  tradeId?: string;
}

export interface NotificationsContextValue {
  notifications: NotificationItem[];
  unreadCount: number;
  hasUnread: boolean;
  markRead: (id: string) => void;
  markAllRead: () => void;
}

export interface NotificationReadState {
  readIds: string[];
  clearedBefore?: number;
}

const NOTIF_READ_STORAGE_PREFIX = 'scruple-talk:notif-read:v1:';
const MAX_PERSISTED_READ_IDS = 500;
const MAX_MISSING_TOPICS_PER_REQ = 200;
const NOTIF_TOPICS_DEBOUNCE_MS = 80;

export function notifReadStorageKey(pubkey: string): string {
  return `${NOTIF_READ_STORAGE_PREFIX}${pubkey}`;
}

export function loadNotificationReadState(pubkey: string | null): NotificationReadState {
  if (!pubkey || typeof window === 'undefined') {
    return { readIds: [] };
  }
  try {
    const raw = window.localStorage.getItem(notifReadStorageKey(pubkey));
    if (!raw) return { readIds: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { readIds: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const readIds = Array.isArray(obj.readIds)
      ? obj.readIds
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
          .slice(-MAX_PERSISTED_READ_IDS)
      : [];
    const clearedBefore =
      typeof obj.clearedBefore === 'number' &&
      Number.isFinite(obj.clearedBefore) &&
      obj.clearedBefore > 0
        ? Math.floor(obj.clearedBefore)
        : undefined;
    return clearedBefore !== undefined ? { readIds, clearedBefore } : { readIds };
  } catch {
    return { readIds: [] };
  }
}

export function saveNotificationReadState(
  pubkey: string,
  state: NotificationReadState,
): void {
  if (!pubkey || typeof window === 'undefined') return;
  try {
    const trimmed: NotificationReadState = {
      readIds: state.readIds.slice(-MAX_PERSISTED_READ_IDS),
      ...(state.clearedBefore !== undefined ? { clearedBefore: state.clearedBefore } : {}),
    };
    window.localStorage.setItem(notifReadStorageKey(pubkey), JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/**
 * Pure helper computing the updated `NotificationReadState` when clicking "Mark all read".
 * Adds all current notification IDs to `readIds` and advances `clearedBefore` ONLY to the
 * max timestamp of existing reply notifications (never `Date.now()`), paired with strict `<`
 * checks so a new reply arriving in the same Unix second stays unread.
 */
export function applyMarkAllNotificationsRead(
  prev: NotificationReadState,
  currentItems: readonly NotificationItem[],
): NotificationReadState {
  const mergedIds = new Set(prev.readIds);
  let maxReplyCreatedAt = 0;

  for (const item of currentItems) {
    mergedIds.add(item.id);
    if (
      (item.kind === 'reply' || item.kind === 'mention') &&
      item.createdAt > maxReplyCreatedAt
    ) {
      maxReplyCreatedAt = item.createdAt;
    }
  }

  const nextClearedBefore =
    maxReplyCreatedAt > 0
      ? Math.max(prev.clearedBefore ?? 0, maxReplyCreatedAt)
      : prev.clearedBefore;

  return {
    readIds: Array.from(mergedIds).slice(-MAX_PERSISTED_READ_IDS),
    ...(nextClearedBefore !== undefined ? { clearedBefore: nextClearedBefore } : {}),
  };
}

export interface ReplyNotificationCheckInput {
  reply: ParsedReply;
  myPubkey: string | null;
  topic?: ParsedTopic | null;
  parentReply?: ParsedReply | null;
  isDeleted?: boolean;
}

/**
 * Pure rule determining whether a forum reply (`kind: 1111`) should notify `myPubkey`.
 * Returns true iff:
 * - `myPubkey` is present (logged in)
 * - reply is not deleted
 * - reply is NOT authored by `myPubkey` (no self-notifications)
 * - reply targets a thread owned by `myPubkey` OR directly replies to a post by `myPubkey`.
 */
export function isReplyNotificationForUser({
  reply,
  myPubkey,
  topic,
  parentReply,
  isDeleted = false,
}: ReplyNotificationCheckInput): boolean {
  if (!myPubkey) return false;
  if (isDeleted) return false;
  if (reply.pubkey === myPubkey) return false;

  if (reply.topicAuthorPubkey === myPubkey) return true;
  if (topic && topic.pubkey === myPubkey) return true;
  if (reply.parentAuthorPubkey === myPubkey) return true;
  if (parentReply && parentReply.pubkey === myPubkey) return true;

  return false;
}

/**
 * Pure rule determining whether a forum topic (`kind: 11`) mentions `myPubkey`.
 */
export function isTopicMentionNotificationForUser({
  topic,
  myPubkey,
  isDeleted = false,
}: {
  topic: ParsedTopic;
  myPubkey: string | null;
  isDeleted?: boolean;
}): boolean {
  if (!myPubkey || isDeleted) return false;
  if (topic.pubkey === myPubkey) return false;
  if (getPTagPubkeys(topic.event.tags).includes(myPubkey)) return true;
  return extractMentionedPubkeys(topic.content).includes(myPubkey);
}

/**
 * Pure rule determining whether a forum reply (`kind: 1111`) mentions `myPubkey`.
 * Matches explicit inline NIP-27 mentions (`nostr:npub1...`/`nostr:nprofile1...`)
 * OR an additional `["p", myPubkey]` tag when `myPubkey` is neither the parent post
 * author nor the thread author.
 */
export function isReplyMentionNotificationForUser({
  reply,
  myPubkey,
  topic,
  parentReply,
  isDeleted = false,
}: ReplyNotificationCheckInput): boolean {
  if (!myPubkey || isDeleted) return false;
  if (reply.pubkey === myPubkey) return false;

  if (extractMentionedPubkeys(reply.content).includes(myPubkey)) return true;

  const isThreadOrParentAuthor =
    reply.topicAuthorPubkey === myPubkey ||
    topic?.pubkey === myPubkey ||
    reply.parentAuthorPubkey === myPubkey ||
    parentReply?.pubkey === myPubkey;

  if (!isThreadOrParentAuthor && getPTagPubkeys(reply.event.tags).includes(myPubkey)) {
    return true;
  }

  return false;
}

export interface CollectMissingNotificationTopicIdsInput {
  myPubkey: string | null;
  replies: Iterable<ParsedReply>;
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  deletedEventIds?: ReadonlySet<string>;
  alreadyRequestedIds?: ReadonlySet<string>;
  maxIds?: number;
}

/**
 * Pure helper selecting missing topic IDs needed to display titles for reply notifications
 * belonging to `myPubkey`, excluding already-loaded and already-requested topic IDs.
 */
export function collectMissingNotificationTopicIds({
  myPubkey,
  replies,
  topicsById,
  repliesById,
  deletedEventIds,
  alreadyRequestedIds,
  maxIds = MAX_MISSING_TOPICS_PER_REQ,
}: CollectMissingNotificationTopicIdsInput): string[] {
  if (!myPubkey) return [];
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const reply of replies) {
    if (topicsById.has(reply.topicId)) continue;
    if (seen.has(reply.topicId)) continue;
    if (alreadyRequestedIds?.has(reply.topicId)) continue;

    const isDeleted = deletedEventIds?.has(reply.id) ?? false;
    const parentReply =
      reply.parentId && reply.parentId !== reply.topicId
        ? (repliesById.get(reply.parentId) ?? null)
        : null;

    const isReplyNotif = isReplyNotificationForUser({
      reply,
      myPubkey,
      topic: null,
      parentReply,
      isDeleted,
    });
    const isMentionNotif = isReplyMentionNotificationForUser({
      reply,
      myPubkey,
      topic: null,
      parentReply,
      isDeleted,
    });

    if (!isReplyNotif && !isMentionNotif) {
      continue;
    }

    seen.add(reply.topicId);
    ids.push(reply.topicId);
    if (ids.length >= maxIds) break;
  }

  ids.sort();
  return ids;
}

function summarizePreview(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, 140);
}

export interface BuildNotificationsInput {
  myPubkey: string | null;
  replies: Iterable<ParsedReply>;
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  deletedEventIds?: ReadonlySet<string>;
  messagesByPeer: ReadonlyMap<string, readonly DirectMessage[]>;
  unreadDmIds: ReadonlySet<string>;
  actionNeededTrades?: readonly ActiveTrade[];
  readState: NotificationReadState;
}

/**
 * Pure builder combining thread-reply notifications, incoming NIP-17 DM notifications,
 * and pending P2P trade action notifications into a single newest-first `NotificationItem[]`
 * list with exact 1:1 DM unread parity.
 */
export function buildNotifications({
  myPubkey,
  replies,
  topicsById,
  repliesById,
  deletedEventIds,
  messagesByPeer,
  unreadDmIds,
  actionNeededTrades,
  readState,
}: BuildNotificationsInput): NotificationItem[] {
  if (!myPubkey) return [];

  const readIdSet = new Set(readState.readIds);
  const clearedBefore = readState.clearedBefore ?? 0;
  const items: NotificationItem[] = [];
  const seenIds = new Set<string>();

  // 1. Forum topic mentions (kind: 11)
  for (const topic of topicsById.values()) {
    const isDeleted = deletedEventIds?.has(topic.id) ?? false;
    if (
      !isTopicMentionNotificationForUser({
        topic,
        myPubkey,
        isDeleted,
      })
    ) {
      continue;
    }

    const id = `mention:${topic.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const read =
      readIdSet.has(id) || (clearedBefore > 0 && topic.createdAt < clearedBefore);

    items.push({
      id,
      kind: 'mention',
      actorPubkey: topic.pubkey,
      createdAt: topic.createdAt,
      read,
      title: `Mentioned you in "${topic.title}"`,
      preview: summarizePreview(topic.content),
      href: buildTopicPostPath(topic.id),
      topicId: topic.id,
    });
  }

  // 2. Forum thread / post replies & reply mentions (kind: 1111)
  for (const reply of replies) {
    const isDeleted = deletedEventIds?.has(reply.id) ?? false;
    const topic = topicsById.get(reply.topicId) ?? null;
    const parentReply =
      reply.parentId && reply.parentId !== reply.topicId
        ? (repliesById.get(reply.parentId) ?? null)
        : null;

    const isReply = isReplyNotificationForUser({
      reply,
      myPubkey,
      topic,
      parentReply,
      isDeleted,
    });
    const isMention = isReplyMentionNotificationForUser({
      reply,
      myPubkey,
      topic,
      parentReply,
      isDeleted,
    });

    if (!isReply && !isMention) {
      continue;
    }

    if (isMention) {
      const id = `mention:${reply.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const title = topic
        ? `Mentioned you in "${topic.title}"`
        : 'Mentioned you in a thread';

      const read =
        readIdSet.has(id) || (clearedBefore > 0 && reply.createdAt < clearedBefore);

      items.push({
        id,
        kind: 'mention',
        actorPubkey: reply.pubkey,
        createdAt: reply.createdAt,
        read,
        title,
        preview: summarizePreview(reply.content),
        href: buildTopicPostPath(reply.topicId, reply.id),
        topicId: reply.topicId,
        replyId: reply.id,
      });
      continue;
    }

    const id = `reply:${reply.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const isReplyToOwnThread =
      reply.topicAuthorPubkey === myPubkey || topic?.pubkey === myPubkey;
    const isDirectReplyToOwnPost =
      reply.parentId !== reply.topicId &&
      (reply.parentAuthorPubkey === myPubkey || parentReply?.pubkey === myPubkey);

    let title: string;
    if (topic) {
      title =
        isDirectReplyToOwnPost && !isReplyToOwnThread
          ? `Replied to your post in "${topic.title}"`
          : `Replied to "${topic.title}"`;
    } else {
      title =
        isDirectReplyToOwnPost && !isReplyToOwnThread
          ? 'Replied to your post'
          : 'Replied to your thread';
    }

    // Strict `<` against clearedBefore ensures a new reply arriving in the same Unix
    // second after `markAllRead()` is NOT swallowed.
    const read =
      readIdSet.has(id) || (clearedBefore > 0 && reply.createdAt < clearedBefore);

    items.push({
      id,
      kind: 'reply',
      actorPubkey: reply.pubkey,
      createdAt: reply.createdAt,
      read,
      title,
      preview: summarizePreview(reply.content),
      href: buildTopicPostPath(reply.topicId, reply.id),
      topicId: reply.topicId,
      replyId: reply.id,
    });
  }

  // 2. Incoming private messages (exact 1:1 parity with MessagesContext.unreadDmIds)
  for (const [peerPubkey, msgs] of messagesByPeer.entries()) {
    for (const msg of msgs) {
      if (msg.outgoing) continue;

      const id = `dm:${msg.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const read = !unreadDmIds.has(msg.id) || readIdSet.has(id);

      items.push({
        id,
        kind: 'dm',
        actorPubkey: msg.senderPubkey,
        createdAt: msg.createdAt,
        read,
        title: 'Private message',
        preview: summarizePreview(msg.content),
        href: `/messages/${peerPubkey}`,
        peerPubkey,
      });
    }
  }

  // 3. Pending P2P trade actions (privacy-safe: omits trade amounts)
  if (actionNeededTrades) {
    for (const trade of actionNeededTrades) {
      if (!trade.needsMyAction) continue;
      const id = `trade:${trade.tradeId}:${trade.status}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const read = readIdSet.has(id);
      items.push({
        id,
        kind: 'trade',
        actorPubkey: trade.counterpartyPubkey,
        createdAt: trade.updatedAt,
        read,
        title: trade.actionReason ? `Trade: ${trade.actionReason}` : 'Trade action required',
        preview: `${trade.role === 'maker' ? 'Maker' : 'Taker'} · ${trade.status.replace(/_/g, ' ')}`,
        href: `/trade?tab=my-trades&trade=${encodeURIComponent(trade.tradeId)}`,
        tradeId: trade.tradeId,
      });
    }
  }

  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return items;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

export function NotificationsProvider({ children }: { children: ReactNode }): ReactElement {
  const { pubkey } = useAuth();
  const { isWhitelistedConnected, subscribe } = useRelay();
  const { topicsById, repliesById, deletedEventIds, indexLoading, ingestEvent } = useForum();
  const { messagesByPeer, unreadDmIds, markConversationRead } = useMessages();
  const trade = useOptionalTrade();
  const actionNeededTrades = trade?.actionNeededTrades;

  const [readState, setReadState] = useState<NotificationReadState>(() =>
    loadNotificationReadState(pubkey),
  );
  const [notifRepliesReady, setNotifRepliesReady] = useState(false);

  const pubkeyRef = useRef(pubkey);
  pubkeyRef.current = pubkey;
  const topicsByIdRef = useRef(topicsById);
  topicsByIdRef.current = topicsById;

  const requestedTopicIdsRef = useRef<Set<string>>(new Set());
  const activeTopicUnsubsRef = useRef<Set<() => void>>(new Set());
  const topicReqSeqRef = useRef(0);

  // Reset immediately on sign-out or account switch
  useEffect(() => {
    setReadState(loadNotificationReadState(pubkey));
  }, [pubkey]);

  // Reset requested missing-topic tracking and close any in-flight one-shot topic
  // fetches on logout, account switch, disconnect, or unmount.
  useEffect(() => {
    requestedTopicIdsRef.current.clear();
    return () => {
      for (const unsub of activeTopicUnsubsRef.current) {
        unsub();
      }
      activeTopicUnsubsRef.current.clear();
      requestedTopicIdsRef.current.clear();
    };
  }, [pubkey, isWhitelistedConnected]);

  // Targeted subscription for replies referencing this user via NIP-22 #P or #p tags.
  // Feeds directly into ForumContext.ingestEvent so ForumContext's NIP-09 author-only
  // deletion tracking applies uniformly and live-deleted replies can never resurrect.
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setNotifRepliesReady(false);
      return;
    }

    setNotifRepliesReady(false);
    const unsub = subscribe(
      'notif-replies',
      [
        { kinds: [NOSTR_KINDS.FORUM_REPLY], '#P': [pubkey], limit: 200 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], '#p': [pubkey], limit: 200 },
        { kinds: [NOSTR_KINDS.FORUM_TOPIC], '#p': [pubkey], limit: 200 },
      ],
      {
        onEvent: (ev) => {
          ingestEvent(ev);
        },
        onEose: () => {
          setNotifRepliesReady(true);
        },
        onClosed: () => {
          setNotifRepliesReady(true);
        },
      },
    );

    return () => {
      unsub();
    };
  }, [pubkey, isWhitelistedConnected, subscribe, ingestEvent]);

  // One-shot fetch of missing topic titles ONLY for replies that notify the signed-in user,
  // waiting until forum-index and notif-replies have finished initial EOSE streaming and
  // requesting each missing topic ID at most once per session (so deleted topics never loop).
  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected || indexLoading || !notifRepliesReady) return;

    const toRequest = collectMissingNotificationTopicIds({
      myPubkey: pubkey,
      replies: repliesById.values(),
      topicsById,
      repliesById,
      deletedEventIds,
      alreadyRequestedIds: requestedTopicIdsRef.current,
      maxIds: MAX_MISSING_TOPICS_PER_REQ,
    });
    if (toRequest.length === 0) return;

    const timer = setTimeout(() => {
      const freshIds = toRequest.filter(
        (id) => !requestedTopicIdsRef.current.has(id) && !topicsByIdRef.current.has(id),
      );
      if (freshIds.length === 0) return;

      for (const id of freshIds) {
        requestedTopicIdsRef.current.add(id);
      }

      const subId = `notif-topics-${++topicReqSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const closeSub = () => {
        finished = true;
        if (unsub) {
          activeTopicUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
      };

      unsub = subscribe(
        subId,
        [{ ids: freshIds, kinds: [NOSTR_KINDS.FORUM_TOPIC] }],
        {
          onEvent: (ev) => ingestEvent(ev),
          onEose: closeSub,
          onClosed: closeSub,
        },
      );

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activeTopicUnsubsRef.current.add(unsub);
      }
    }, NOTIF_TOPICS_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [
    pubkey,
    isWhitelistedConnected,
    indexLoading,
    notifRepliesReady,
    repliesById,
    topicsById,
    deletedEventIds,
    subscribe,
    ingestEvent,
  ]);

  const notifications = useMemo(
    () =>
      buildNotifications({
        myPubkey: pubkey,
        replies: repliesById.values(),
        topicsById,
        repliesById,
        deletedEventIds,
        messagesByPeer,
        unreadDmIds,
        actionNeededTrades,
        readState,
      }),
    [
      pubkey,
      repliesById,
      topicsById,
      deletedEventIds,
      messagesByPeer,
      unreadDmIds,
      actionNeededTrades,
      readState,
    ],
  );

  const notificationsRef = useRef(notifications);
  notificationsRef.current = notifications;

  const unreadCount = useMemo(() => {
    let count = 0;
    for (const item of notifications) {
      if (!item.read) count += 1;
    }
    return count;
  }, [notifications]);

  const hasUnread = unreadCount > 0;

  const markRead = useCallback(
    (id: string) => {
      const currentPubkey = pubkeyRef.current;
      if (!currentPubkey || !id) return;

      const target = notificationsRef.current.find((n) => n.id === id);
      if (target?.kind === 'dm' && target.peerPubkey) {
        markConversationRead(target.peerPubkey);
      }

      setReadState((prev) => {
        if (prev.readIds.includes(id)) return prev;
        const next: NotificationReadState = {
          ...prev,
          readIds: [...prev.readIds, id].slice(-MAX_PERSISTED_READ_IDS),
        };
        saveNotificationReadState(currentPubkey, next);
        return next;
      });
    },
    [markConversationRead],
  );

  const markAllRead = useCallback(() => {
    const currentPubkey = pubkeyRef.current;
    if (!currentPubkey) return;

    const currentItems = notificationsRef.current;
    const dmPeers = new Set<string>();
    for (const item of currentItems) {
      if (item.kind === 'dm' && item.peerPubkey) {
        dmPeers.add(item.peerPubkey);
      }
    }

    for (const peer of dmPeers) {
      markConversationRead(peer);
    }

    setReadState((prev) => {
      const next = applyMarkAllNotificationsRead(prev, currentItems);
      saveNotificationReadState(currentPubkey, next);
      return next;
    });
  }, [markConversationRead]);

  const value = useMemo<NotificationsContextValue>(
    () => ({
      notifications,
      unreadCount,
      hasUnread,
      markRead,
      markAllRead,
    }),
    [notifications, unreadCount, hasUnread, markRead, markAllRead],
  );

  return (
    <NotificationsContext.Provider value={value}>
      {children}
    </NotificationsContext.Provider>
  );
}

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) throw new Error('useNotifications must be used inside NotificationsProvider');
  return ctx;
}
