import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  buildDeletionTemplate,
  buildReactionTemplate,
  buildReplyTemplate,
  buildTopicTemplate,
  NOSTR_KINDS,
  parseReactionEvent,
  parseReplyEvent,
  parseTopicEvent,
  type ForumCategory,
  type NostrEvent,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { useConfig } from './ConfigContext';
import { useRelay } from './RelayContext';
import { profilePool } from '../lib/profile-pool';

export interface CategorySummary {
  category: ForumCategory;
  topicCount: number;
  replyCount: number;
  latestTopic: ParsedTopic | null;
  latestAuthorPubkey: string | null;
  latestActivityAt: number | null;
}

export interface TopicWithStats {
  topic: ParsedTopic;
  replyCount: number;
  reactionCount: number;
  lastActivityAt: number;
  lastAuthorPubkey: string;
}

interface ForumContextValue {
  topics: ParsedTopic[];
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesByTopicId: ReadonlyMap<string, ParsedReply[]>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  reactionsByTargetId: ReadonlyMap<string, ParsedReaction[]>;
  reactionsByAuthorPubkey: ReadonlyMap<string, ParsedReaction[]>;
  postCountByAuthor: ReadonlyMap<string, number>;
  deletedEventIds: ReadonlySet<string>;
  categorySummaries: CategorySummary[];
  indexLoading: boolean;
  totalTopics: number;
  totalReplies: number;
  getTopicsForCategory: (slug: string) => TopicWithStats[];
  getAllTopicsWithStats: () => TopicWithStats[];
  createTopic: (input: { title: string; categorySlug: string; content: string }) => Promise<ParsedTopic>;
  createReply: (input: {
    topic: ParsedTopic;
    parentId: string;
    parentAuthorPubkey: string;
    parentKind: 11 | 1111;
    content: string;
  }) => Promise<ParsedReply>;
  toggleReaction: (input: {
    targetId: string;
    targetAuthorPubkey: string;
    targetKind: 11 | 1111;
    topicId: string;
    emoji: string;
    existingReactionEventId?: string | null;
  }) => Promise<void>;
  deleteOwnEvent: (targetId: string, targetKind: number) => Promise<void>;
  ingestEvent: (event: NostrEvent) => void;
}

/**
 * Pure NIP-09 check: an event is deleted ONLY if a `kind: 5` deletion
 * targeting `eventId` was authored by the same `authorPubkey`.
 */
export function isEventDeletedByAuthor(
  deletedByTarget: ReadonlyMap<string, ReadonlySet<string>>,
  eventId: string,
  authorPubkey: string,
): boolean {
  return deletedByTarget.get(eventId)?.has(authorPubkey) === true;
}

/**
 * Counts forum posts (topics + replies) authored by each pubkey.
 * Both inputs must already exclude NIP-09 deleted events.
 */
export function buildPostCountByAuthor(
  topics: Iterable<ParsedTopic>,
  replies: Iterable<ParsedReply>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of topics) map.set(t.pubkey, (map.get(t.pubkey) ?? 0) + 1);
  for (const r of replies) map.set(r.pubkey, (map.get(r.pubkey) ?? 0) + 1);
  return map;
}

const ForumContext = createContext<ForumContextValue | null>(null);

export const ForumProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { config } = useConfig();
  const { isWhitelistedConnected, relayUrl, subscribe, publishEvent } = useRelay();

  const [topicsMap, setTopicsMap] = useState<Map<string, ParsedTopic>>(() => new Map());
  const [repliesMap, setRepliesMap] = useState<Map<string, ParsedReply>>(() => new Map());
  const [reactionsMap, setReactionsMap] = useState<Map<string, ParsedReaction>>(() => new Map());
  // Maps targetEventId -> Set<deleterPubkey> so third-party kind:5 can never hide another author's posts
  const [deletedByTarget, setDeletedByTarget] = useState<Map<string, Set<string>>>(() => new Map());
  const [indexLoading, setIndexLoading] = useState(false);

  const ingestEvent = useCallback((event: NostrEvent) => {
    if (event.kind === NOSTR_KINDS.DELETION) {
      const targetIds = event.tags
        .filter((t) => t[0] === 'e' && typeof t[1] === 'string' && t[1].length > 0)
        .map((t) => t[1]);
      if (targetIds.length === 0) return;

      // Only honor deletions from the original author (matching relay NIP-09 rules)
      setTopicsMap((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of targetIds) {
          const item = next.get(id);
          if (item && item.pubkey === event.pubkey) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setRepliesMap((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of targetIds) {
          const item = next.get(id);
          if (item && item.pubkey === event.pubkey) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setReactionsMap((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of targetIds) {
          const item = next.get(id);
          if (item && item.pubkey === event.pubkey) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setDeletedByTarget((prev) => {
        const next = new Map(prev);
        for (const id of targetIds) {
          const existing = next.get(id);
          if (existing?.has(event.pubkey)) continue;
          const updated = new Set(existing ?? []);
          updated.add(event.pubkey);
          next.set(id, updated);
        }
        return next;
      });
      return;
    }

    profilePool.request([event.pubkey]);

    if (event.kind === NOSTR_KINDS.FORUM_TOPIC) {
      const parsed = parseTopicEvent(event);
      if (!parsed) return;
      setTopicsMap((prev) => {
        if (prev.has(parsed.id)) return prev;
        const next = new Map(prev);
        next.set(parsed.id, parsed);
        return next;
      });
      return;
    }

    if (event.kind === NOSTR_KINDS.FORUM_REPLY) {
      const parsed = parseReplyEvent(event);
      if (!parsed) return;
      setRepliesMap((prev) => {
        if (prev.has(parsed.id)) return prev;
        const next = new Map(prev);
        next.set(parsed.id, parsed);
        return next;
      });
      return;
    }

    if (event.kind === NOSTR_KINDS.REACTION) {
      const parsed = parseReactionEvent(event);
      if (!parsed) return;
      setReactionsMap((prev) => {
        if (prev.has(parsed.id)) return prev;
        const next = new Map(prev);
        next.set(parsed.id, parsed);
        return next;
      });
    }
  }, []);

  // Subscribe to forum-index whenever whitelisted & connected
  useEffect(() => {
    if (!isWhitelistedConnected) {
      setIndexLoading(false);
      return;
    }

    setIndexLoading(true);
    const unsub = subscribe(
      'forum-index',
      [
        { kinds: [NOSTR_KINDS.FORUM_TOPIC], limit: 500 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], limit: 500 },
        { kinds: [NOSTR_KINDS.REACTION], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], limit: 200 },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => setIndexLoading(false),
        onClosed: () => setIndexLoading(false),
      },
    );

    return () => {
      unsub();
    };
  }, [isWhitelistedConnected, subscribe, ingestEvent]);

  const repliesByTopicId = useMemo(() => {
    const map = new Map<string, ParsedReply[]>();
    for (const reply of repliesMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, reply.id, reply.pubkey)) continue;
      const list = map.get(reply.topicId) ?? [];
      list.push(reply);
      map.set(reply.topicId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
    return map;
  }, [repliesMap, deletedByTarget]);

  const reactionsByTargetId = useMemo(() => {
    const map = new Map<string, ParsedReaction[]>();
    for (const r of reactionsMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, r.id, r.pubkey)) continue;
      const list = map.get(r.targetId) ?? [];
      list.push(r);
      map.set(r.targetId, list);
    }
    return map;
  }, [reactionsMap, deletedByTarget]);

  const activeRepliesById = useMemo(() => {
    const map = new Map<string, ParsedReply>();
    for (const reply of repliesMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, reply.id, reply.pubkey)) continue;
      map.set(reply.id, reply);
    }
    return map;
  }, [repliesMap, deletedByTarget]);

  const reactionsByAuthorPubkey = useMemo(() => {
    const map = new Map<string, ParsedReaction[]>();
    for (const r of reactionsMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, r.id, r.pubkey)) continue;
      const list = map.get(r.pubkey) ?? [];
      list.push(r);
      map.set(r.pubkey, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    }
    return map;
  }, [reactionsMap, deletedByTarget]);

  const activeTopicsById = useMemo(() => {
    const map = new Map<string, ParsedTopic>();
    for (const t of topicsMap.values()) {
      if (!isEventDeletedByAuthor(deletedByTarget, t.id, t.pubkey)) {
        map.set(t.id, t);
      }
    }
    return map;
  }, [topicsMap, deletedByTarget]);

  const topics = useMemo(() => {
    const list = Array.from(activeTopicsById.values());
    list.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return list;
  }, [activeTopicsById]);

  const postCountByAuthor = useMemo(
    () => buildPostCountByAuthor(activeTopicsById.values(), activeRepliesById.values()),
    [activeTopicsById, activeRepliesById],
  );

  const deletedEventIds = useMemo(() => {
    const set = new Set<string>();
    for (const t of topicsMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, t.id, t.pubkey)) set.add(t.id);
    }
    for (const r of repliesMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, r.id, r.pubkey)) set.add(r.id);
    }
    for (const rx of reactionsMap.values()) {
      if (isEventDeletedByAuthor(deletedByTarget, rx.id, rx.pubkey)) set.add(rx.id);
    }
    return set;
  }, [topicsMap, repliesMap, reactionsMap, deletedByTarget]);

  const allTopicsWithStats = useMemo<TopicWithStats[]>(() => {
    return topics.map((topic) => {
      const replies = repliesByTopicId.get(topic.id) ?? [];
      const lastReply = replies.length > 0 ? replies[replies.length - 1] : null;
      const lastActivityAt = lastReply
        ? Math.max(topic.createdAt, lastReply.createdAt)
        : topic.createdAt;
      const lastAuthorPubkey = lastReply ? lastReply.pubkey : topic.pubkey;
      const opReactions = reactionsByTargetId.get(topic.id)?.length ?? 0;
      return {
        topic,
        replyCount: replies.length,
        reactionCount: opReactions,
        lastActivityAt,
        lastAuthorPubkey,
      };
    });
  }, [topics, repliesByTopicId, reactionsByTargetId]);

  const categorySummaries = useMemo<CategorySummary[]>(() => {
    const ordered = [...config.categories].sort((a, b) => a.order - b.order);
    return ordered.map((category) => {
      const catTopics = allTopicsWithStats.filter((item) => item.topic.categorySlug === category.slug);
      let replyCount = 0;
      let latestItem: TopicWithStats | null = null;
      for (const item of catTopics) {
        replyCount += item.replyCount;
        if (!latestItem || item.lastActivityAt > latestItem.lastActivityAt) {
          latestItem = item;
        }
      }
      return {
        category,
        topicCount: catTopics.length,
        replyCount,
        latestTopic: latestItem?.topic ?? null,
        latestAuthorPubkey: latestItem?.lastAuthorPubkey ?? null,
        latestActivityAt: latestItem?.lastActivityAt ?? null,
      };
    });
  }, [config.categories, allTopicsWithStats]);

  const getTopicsForCategory = useCallback(
    (slug: string) => allTopicsWithStats.filter((item) => item.topic.categorySlug === slug),
    [allTopicsWithStats],
  );

  const getAllTopicsWithStats = useCallback(() => allTopicsWithStats, [allTopicsWithStats]);

  const createTopic = useCallback(
    async (input: { title: string; categorySlug: string; content: string }): Promise<ParsedTopic> => {
      const template = buildTopicTemplate({
        title: input.title,
        categorySlug: input.categorySlug,
        content: input.content,
      });
      const signed = await publishEvent(template);
      ingestEvent(signed);
      const parsed = parseTopicEvent(signed);
      if (!parsed) throw new Error('Published topic could not be parsed.');
      return parsed;
    },
    [publishEvent, ingestEvent],
  );

  const createReply = useCallback(
    async (input: {
      topic: ParsedTopic;
      parentId: string;
      parentAuthorPubkey: string;
      parentKind: 11 | 1111;
      content: string;
    }): Promise<ParsedReply> => {
      const template = buildReplyTemplate({
        topicId: input.topic.id,
        topicAuthorPubkey: input.topic.pubkey,
        parentId: input.parentId,
        parentAuthorPubkey: input.parentAuthorPubkey,
        parentKind: input.parentKind,
        categorySlug: input.topic.categorySlug,
        relayUrl,
        content: input.content,
      });
      const signed = await publishEvent(template);
      ingestEvent(signed);
      const parsed = parseReplyEvent(signed);
      if (!parsed) throw new Error('Published reply could not be parsed.');
      return parsed;
    },
    [publishEvent, relayUrl, ingestEvent],
  );

  const toggleReaction = useCallback(
    async (input: {
      targetId: string;
      targetAuthorPubkey: string;
      targetKind: 11 | 1111;
      topicId: string;
      emoji: string;
      existingReactionEventId?: string | null;
    }): Promise<void> => {
      if (input.existingReactionEventId) {
        const delTemplate = buildDeletionTemplate({
          targetIds: [input.existingReactionEventId],
          targetKind: NOSTR_KINDS.REACTION,
        });
        const signedDel = await publishEvent(delTemplate);
        ingestEvent(signedDel);
        return;
      }

      const template = buildReactionTemplate({
        targetId: input.targetId,
        targetAuthorPubkey: input.targetAuthorPubkey,
        targetKind: input.targetKind,
        topicId: input.topicId,
        relayUrl,
        emoji: input.emoji,
      });
      const signed = await publishEvent(template);
      ingestEvent(signed);
    },
    [publishEvent, relayUrl, ingestEvent],
  );

  const deleteOwnEvent = useCallback(
    async (targetId: string, targetKind: number): Promise<void> => {
      const template = buildDeletionTemplate({
        targetIds: [targetId],
        targetKind,
      });
      const signed = await publishEvent(template);
      ingestEvent(signed);
    },
    [publishEvent, ingestEvent],
  );

  const totalReplies = useMemo(() => {
    let sum = 0;
    for (const list of repliesByTopicId.values()) sum += list.length;
    return sum;
  }, [repliesByTopicId]);

  return (
    <ForumContext.Provider
      value={{
        topics,
        topicsById: activeTopicsById,
        repliesByTopicId,
        repliesById: activeRepliesById,
        reactionsByTargetId,
        reactionsByAuthorPubkey,
        postCountByAuthor,
        deletedEventIds,
        categorySummaries,
        indexLoading,
        totalTopics: topics.length,
        totalReplies,
        getTopicsForCategory,
        getAllTopicsWithStats,
        createTopic,
        createReply,
        toggleReaction,
        deleteOwnEvent,
        ingestEvent,
      }}
    >
      {children}
    </ForumContext.Provider>
  );
};

export function useForum(): ForumContextValue {
  const ctx = useContext(ForumContext);
  if (!ctx) throw new Error('useForum must be used inside ForumProvider');
  return ctx;
}
