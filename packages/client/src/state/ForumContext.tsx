import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
  type ForumSummaryResponse,
  type NostrEvent,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { fetchForumSummary } from '../lib/analytics-client';
import { profilePool } from '../lib/profile-pool';
import type { NostrSigner } from '../lib/signer';
import { useAuth } from './AuthContext';
import { useConfig } from './ConfigContext';
import { useRelay } from './RelayContext';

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
  /** All known whitelisted/participating forum member pubkeys (64-char lowercase hex). */
  memberPubkeys: readonly string[];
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

const SUMMARY_REFRESH_DEBOUNCE_MS = 400;

function isAnalyticsImpactKind(kind: number): boolean {
  return (
    kind === NOSTR_KINDS.FORUM_TOPIC ||
    kind === NOSTR_KINDS.FORUM_REPLY ||
    kind === NOSTR_KINDS.REACTION ||
    kind === NOSTR_KINDS.DELETION
  );
}

function collectSummaryPubkeys(summary: ForumSummaryResponse): string[] {
  const pubkeys = new Set<string>();
  for (const cat of summary.categories) {
    if (cat.latestAuthorPubkey) pubkeys.add(cat.latestAuthorPubkey);
  }
  for (const stat of Object.values(summary.topicStats)) {
    if (stat.lastAuthorPubkey) pubkeys.add(stat.lastAuthorPubkey);
  }
  if (Array.isArray(summary.memberPubkeys)) {
    for (const pk of summary.memberPubkeys) {
      if (pk) pubkeys.add(pk);
    }
  }
  return Array.from(pubkeys);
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
  const { signer, pubkey } = useAuth();
  const { isWhitelistedConnected, relayUrl, subscribe, publishEvent } = useRelay();

  const [topicsMap, setTopicsMap] = useState<Map<string, ParsedTopic>>(() => new Map());
  const [repliesMap, setRepliesMap] = useState<Map<string, ParsedReply>>(() => new Map());
  const [reactionsMap, setReactionsMap] = useState<Map<string, ParsedReaction>>(() => new Map());
  // Maps targetEventId -> Set<deleterPubkey> so third-party kind:5 can never hide another author's posts
  const [deletedByTarget, setDeletedByTarget] = useState<Map<string, Set<string>>>(() => new Map());
  const [indexLoading, setIndexLoading] = useState(false);
  const [forumSummary, setForumSummary] = useState<ForumSummaryResponse | null>(null);

  // Batch queue for ingestEvent: clones each Map at most once per animation frame (or 16ms fallback)
  const pendingEventsRef = useRef<NostrEvent[]>([]);
  const flushHandleRef = useRef<
    { type: 'raf'; id: number } | { type: 'timeout'; id: ReturnType<typeof setTimeout> } | null
  >(null);

  // Summary refresh coordination
  const indexEoseReachedRef = useRef(false);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const summaryRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const summaryAuthRef = useRef<{
    isWhitelistedConnected: boolean;
    pubkey: string | null;
    signer: NostrSigner | null;
  }>({ isWhitelistedConnected, pubkey, signer });
  summaryAuthRef.current = { isWhitelistedConnected, pubkey, signer };

  const cancelScheduledFlush = useCallback(() => {
    const handle = flushHandleRef.current;
    if (!handle) return;
    flushHandleRef.current = null;
    if (handle.type === 'raf' && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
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

    const deletions: Array<{ pubkey: string; targetIds: string[] }> = [];
    const batchDeletedByTarget = new Map<string, Set<string>>();
    const parsedTopics: ParsedTopic[] = [];
    const parsedReplies: ParsedReply[] = [];
    const parsedReactions: ParsedReaction[] = [];
    const pubkeysToHydrate = new Set<string>();

    for (const event of batch) {
      if (event.kind === NOSTR_KINDS.DELETION) {
        const targetIds = event.tags
          .filter((t) => t[0] === 'e' && typeof t[1] === 'string' && t[1].length > 0)
          .map((t) => t[1]);
        if (targetIds.length === 0) continue;

        deletions.push({ pubkey: event.pubkey, targetIds });
        for (const id of targetIds) {
          let set = batchDeletedByTarget.get(id);
          if (!set) {
            set = new Set<string>();
            batchDeletedByTarget.set(id, set);
          }
          set.add(event.pubkey);
        }
        continue;
      }

      pubkeysToHydrate.add(event.pubkey);

      if (event.kind === NOSTR_KINDS.FORUM_TOPIC) {
        const parsed = parseTopicEvent(event);
        if (parsed) parsedTopics.push(parsed);
      } else if (event.kind === NOSTR_KINDS.FORUM_REPLY) {
        const parsed = parseReplyEvent(event);
        if (parsed) parsedReplies.push(parsed);
      } else if (event.kind === NOSTR_KINDS.REACTION) {
        const parsed = parseReactionEvent(event);
        if (parsed) parsedReactions.push(parsed);
      }
    }

    if (pubkeysToHydrate.size > 0) {
      profilePool.request(Array.from(pubkeysToHydrate));
    }

    if (parsedTopics.length > 0 || deletions.length > 0) {
      setTopicsMap((prev) => {
        let next: Map<string, ParsedTopic> | null = null;
        for (const parsed of parsedTopics) {
          if (batchDeletedByTarget.get(parsed.id)?.has(parsed.pubkey)) continue;
          const current = next ?? prev;
          if (current.has(parsed.id)) continue;
          if (!next) next = new Map(prev);
          next.set(parsed.id, parsed);
        }
        for (const del of deletions) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const item = current.get(id);
            if (item && item.pubkey === del.pubkey) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        return next ?? prev;
      });
    }

    if (parsedReplies.length > 0 || deletions.length > 0) {
      setRepliesMap((prev) => {
        let next: Map<string, ParsedReply> | null = null;
        for (const parsed of parsedReplies) {
          if (batchDeletedByTarget.get(parsed.id)?.has(parsed.pubkey)) continue;
          const current = next ?? prev;
          if (current.has(parsed.id)) continue;
          if (!next) next = new Map(prev);
          next.set(parsed.id, parsed);
        }
        for (const del of deletions) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const item = current.get(id);
            if (item && item.pubkey === del.pubkey) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        return next ?? prev;
      });
    }

    if (parsedReactions.length > 0 || deletions.length > 0) {
      setReactionsMap((prev) => {
        let next: Map<string, ParsedReaction> | null = null;
        for (const parsed of parsedReactions) {
          if (batchDeletedByTarget.get(parsed.id)?.has(parsed.pubkey)) continue;
          const current = next ?? prev;
          if (current.has(parsed.id)) continue;
          if (!next) next = new Map(prev);
          next.set(parsed.id, parsed);
        }
        for (const del of deletions) {
          for (const id of del.targetIds) {
            const current = next ?? prev;
            const item = current.get(id);
            if (item && item.pubkey === del.pubkey) {
              if (!next) next = new Map(prev);
              next.delete(id);
            }
          }
        }
        return next ?? prev;
      });
    }

    if (deletions.length > 0) {
      setDeletedByTarget((prev) => {
        let next: Map<string, Set<string>> | null = null;
        for (const del of deletions) {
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

  useEffect(() => {
    return () => {
      cancelScheduledFlush();
    };
  }, [cancelScheduledFlush]);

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

  const scheduleSummaryRefresh = useCallback(() => {
    const auth = summaryAuthRef.current;
    if (!auth.isWhitelistedConnected || !auth.pubkey || !auth.signer) return;

    if (summaryRefreshTimerRef.current !== null) {
      clearTimeout(summaryRefreshTimerRef.current);
    }

    summaryRefreshTimerRef.current = setTimeout(() => {
      summaryRefreshTimerRef.current = null;
      const latest = summaryAuthRef.current;
      if (!latest.isWhitelistedConnected || !latest.pubkey || !latest.signer) return;

      summaryAbortRef.current?.abort();
      const controller = new AbortController();
      summaryAbortRef.current = controller;

      void fetchForumSummary(latest.signer, latest.pubkey, controller.signal)
        .then((summary) => {
          if (controller.signal.aborted) return;
          setForumSummary(summary);
          const pubkeys = collectSummaryPubkeys(summary);
          if (pubkeys.length > 0) {
            profilePool.request(pubkeys);
          }
        })
        .catch(() => {
          // Swallow errors gracefully so offline/unit-test environments fall back cleanly
        });
    }, SUMMARY_REFRESH_DEBOUNCE_MS);
  }, []);

  // Fetch server-computed forum summary when authenticated and whitelisted; reset on disconnect/account switch
  useEffect(() => {
    if (summaryRefreshTimerRef.current !== null) {
      clearTimeout(summaryRefreshTimerRef.current);
      summaryRefreshTimerRef.current = null;
    }
    summaryAbortRef.current?.abort();
    summaryAbortRef.current = null;

    if (!isWhitelistedConnected || !pubkey || !signer) {
      setForumSummary(null);
      return;
    }

    setForumSummary(null);

    const controller = new AbortController();
    summaryAbortRef.current = controller;

    void fetchForumSummary(signer, pubkey, controller.signal)
      .then((summary) => {
        if (controller.signal.aborted) return;
        setForumSummary(summary);
        const pubkeys = collectSummaryPubkeys(summary);
        if (pubkeys.length > 0) {
          profilePool.request(pubkeys);
        }
      })
      .catch(() => {
        // Swallow gracefully so offline/unit-test environments fall back cleanly to local maps
      });

    return () => {
      controller.abort();
      if (summaryAbortRef.current === controller) {
        summaryAbortRef.current = null;
      }
      if (summaryRefreshTimerRef.current !== null) {
        clearTimeout(summaryRefreshTimerRef.current);
        summaryRefreshTimerRef.current = null;
      }
    };
  }, [isWhitelistedConnected, pubkey, signer]);

  // Subscribe to forum-index whenever whitelisted & connected (diet: topics + deletions + live-only replies/reactions)
  useEffect(() => {
    indexEoseReachedRef.current = false;

    if (!isWhitelistedConnected) {
      setIndexLoading(false);
      return;
    }

    const connectTs = Math.floor(Date.now() / 1000);
    setIndexLoading(true);
    const unsub = subscribe(
      'forum-index',
      [
        { kinds: [NOSTR_KINDS.FORUM_TOPIC], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], limit: 200 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY, NOSTR_KINDS.REACTION], since: connectTs },
      ],
      {
        onEvent: (ev) => {
          ingestEvent(ev);
          if (indexEoseReachedRef.current && isAnalyticsImpactKind(ev.kind)) {
            scheduleSummaryRefresh();
          }
        },
        onEose: () => {
          indexEoseReachedRef.current = true;
          flushPendingEvents();
          setIndexLoading(false);
        },
        onClosed: () => {
          flushPendingEvents();
          setIndexLoading(false);
        },
      },
    );

    return () => {
      indexEoseReachedRef.current = false;
      unsub();
    };
  }, [isWhitelistedConnected, subscribe, ingestEvent, flushPendingEvents, scheduleSummaryRefresh]);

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

  const localPostCountByAuthor = useMemo(
    () => buildPostCountByAuthor(activeTopicsById.values(), activeRepliesById.values()),
    [activeTopicsById, activeRepliesById],
  );

  const postCountByAuthor = useMemo<ReadonlyMap<string, number>>(() => {
    if (!forumSummary) return localPostCountByAuthor;
    const map = new Map<string, number>();
    for (const [pk, count] of Object.entries(forumSummary.postCountByAuthor)) {
      if (typeof count === 'number' && count > 0) {
        map.set(pk, count);
      }
    }
    // Include brand-new local authors not yet reflected in the server summary snapshot
    for (const [pk, count] of localPostCountByAuthor.entries()) {
      if (!map.has(pk) && count > 0) {
        map.set(pk, count);
      }
    }
    return map;
  }, [forumSummary, localPostCountByAuthor]);

  const memberPubkeys = useMemo<readonly string[]>(() => {
    const set = new Set<string>();
    if (forumSummary?.memberPubkeys) {
      for (const pk of forumSummary.memberPubkeys) {
        if (pk) set.add(pk);
      }
    }
    for (const pk of postCountByAuthor.keys()) set.add(pk);
    for (const t of activeTopicsById.values()) set.add(t.pubkey);
    for (const r of activeRepliesById.values()) set.add(r.pubkey);
    for (const pk of reactionsByAuthorPubkey.keys()) set.add(pk);
    return Array.from(set);
  }, [
    forumSummary,
    postCountByAuthor,
    activeTopicsById,
    activeRepliesById,
    reactionsByAuthorPubkey,
  ]);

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
      const serverStat = forumSummary?.topicStats[topic.id];
      if (serverStat) {
        return {
          topic,
          replyCount: serverStat.replyCount,
          reactionCount: serverStat.reactionCount,
          lastActivityAt: serverStat.lastActivityAt,
          lastAuthorPubkey: serverStat.lastAuthorPubkey,
        };
      }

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
  }, [topics, forumSummary, repliesByTopicId, reactionsByTargetId]);

  const categorySummaries = useMemo<CategorySummary[]>(() => {
    const ordered = [...config.categories].sort((a, b) => a.order - b.order);

    if (forumSummary) {
      const serverBySlug = new Map(forumSummary.categories.map((c) => [c.slug, c]));
      return ordered.map((category) => {
        const serverCat = serverBySlug.get(category.slug);
        if (!serverCat) {
          return {
            category,
            topicCount: 0,
            replyCount: 0,
            latestTopic: null,
            latestAuthorPubkey: null,
            latestActivityAt: null,
          };
        }

        let latestTopic: ParsedTopic | null = null;
        if (serverCat.latestTopicId) {
          latestTopic = activeTopicsById.get(serverCat.latestTopicId) ?? {
            id: serverCat.latestTopicId,
            pubkey: serverCat.latestAuthorPubkey ?? '',
            createdAt: serverCat.lastActivityAt,
            title: serverCat.latestTopicTitle ?? 'Untitled Topic',
            categorySlug: category.slug,
            content: '',
            event: {
              id: serverCat.latestTopicId,
              pubkey: serverCat.latestAuthorPubkey ?? '',
              created_at: serverCat.lastActivityAt,
              kind: NOSTR_KINDS.FORUM_TOPIC,
              tags: [],
              content: '',
              sig: '',
            },
          };
        }

        return {
          category,
          topicCount: serverCat.topicCount,
          replyCount: serverCat.replyCount,
          latestTopic,
          latestAuthorPubkey: serverCat.latestAuthorPubkey,
          latestActivityAt: serverCat.latestTopicId ? serverCat.lastActivityAt : null,
        };
      });
    }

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
  }, [config.categories, forumSummary, activeTopicsById, allTopicsWithStats]);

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
      ingestEventImmediate(signed);
      scheduleSummaryRefresh();
      const parsed = parseTopicEvent(signed);
      if (!parsed) throw new Error('Published topic could not be parsed.');
      return parsed;
    },
    [publishEvent, ingestEventImmediate, scheduleSummaryRefresh],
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
      ingestEventImmediate(signed);
      scheduleSummaryRefresh();
      const parsed = parseReplyEvent(signed);
      if (!parsed) throw new Error('Published reply could not be parsed.');
      return parsed;
    },
    [publishEvent, relayUrl, ingestEventImmediate, scheduleSummaryRefresh],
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
        ingestEventImmediate(signedDel);
        scheduleSummaryRefresh();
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
      ingestEventImmediate(signed);
      scheduleSummaryRefresh();
    },
    [publishEvent, relayUrl, ingestEventImmediate, scheduleSummaryRefresh],
  );

  const deleteOwnEvent = useCallback(
    async (targetId: string, targetKind: number): Promise<void> => {
      const template = buildDeletionTemplate({
        targetIds: [targetId],
        targetKind,
      });
      const signed = await publishEvent(template);
      ingestEventImmediate(signed);
      scheduleSummaryRefresh();
    },
    [publishEvent, ingestEventImmediate, scheduleSummaryRefresh],
  );

  const totalTopics = useMemo(() => {
    if (forumSummary) {
      let sum = 0;
      for (const cat of categorySummaries) sum += cat.topicCount;
      return sum;
    }
    return topics.length;
  }, [forumSummary, categorySummaries, topics.length]);

  const totalReplies = useMemo(() => {
    if (forumSummary) {
      let sum = 0;
      for (const cat of categorySummaries) sum += cat.replyCount;
      return sum;
    }
    let sum = 0;
    for (const list of repliesByTopicId.values()) sum += list.length;
    return sum;
  }, [forumSummary, categorySummaries, repliesByTopicId]);

  const contextValue = useMemo<ForumContextValue>(
    () => ({
      topics,
      topicsById: activeTopicsById,
      repliesByTopicId,
      repliesById: activeRepliesById,
      reactionsByTargetId,
      reactionsByAuthorPubkey,
      postCountByAuthor,
      memberPubkeys,
      deletedEventIds,
      categorySummaries,
      indexLoading,
      totalTopics,
      totalReplies,
      getTopicsForCategory,
      getAllTopicsWithStats,
      createTopic,
      createReply,
      toggleReaction,
      deleteOwnEvent,
      ingestEvent,
    }),
    [
      topics,
      activeTopicsById,
      repliesByTopicId,
      activeRepliesById,
      reactionsByTargetId,
      reactionsByAuthorPubkey,
      postCountByAuthor,
      memberPubkeys,
      deletedEventIds,
      categorySummaries,
      indexLoading,
      totalTopics,
      totalReplies,
      getTopicsForCategory,
      getAllTopicsWithStats,
      createTopic,
      createReply,
      toggleReaction,
      deleteOwnEvent,
      ingestEvent,
    ],
  );

  return <ForumContext.Provider value={contextValue}>{children}</ForumContext.Provider>;
};

export function useForum(): ForumContextValue {
  const ctx = useContext(ForumContext);
  if (!ctx) throw new Error('useForum must be used inside ForumProvider');
  return ctx;
}

export function useOptionalForum(): ForumContextValue | null {
  return useContext(ForumContext);
}
