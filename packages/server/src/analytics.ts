import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StatementSync } from 'node:sqlite';
import {
  DEFAULT_FORUM_CATEGORIES,
  NOSTR_KINDS,
  type ApiError,
  type CategoryAnalyticsSummary,
  type ForumCategory,
  type ForumSummaryResponse,
  type HttpHandler,
  type LeaderboardEntry,
  type LeaderboardResponse,
  type TopicAnalyticsStat,
} from '@scruple-talk/shared';
import type { DatabaseSync } from '@scruple-talk/shared/db';
import type { AuthSessionService } from './auth-session.js';

interface TopicEventRow {
  id: string;
  pubkey: string;
  created_at: number;
  tags_json: string;
}

interface ReplyEventRow {
  id: string;
  pubkey: string;
  created_at: number;
  tags_json: string;
}

interface ReactionEventRow {
  id: string;
  pubkey: string;
  tags_json: string;
  content: string;
}

interface AnalyticsSnapshot {
  leaderboard: LeaderboardResponse;
  forumSummary: ForumSummaryResponse;
}

function parseTagsJson(tagsJson: string): string[][] {
  try {
    const parsed: unknown = JSON.parse(tagsJson);
    return Array.isArray(parsed) ? (parsed as string[][]) : [];
  } catch {
    return [];
  }
}

function getFirstTagValue(tags: string[][], name: string): string | null {
  for (const tag of tags) {
    if (
      Array.isArray(tag) &&
      tag[0] === name &&
      typeof tag[1] === 'string' &&
      tag[1].length > 0
    ) {
      return tag[1];
    }
  }
  return null;
}

function normalizeReactionEmoji(content: string): string {
  const raw = content.trim();
  return !raw || raw === '+' ? '👍' : raw;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(payload);
}

function sendError(res: ServerResponse, statusCode: number, error: string, message: string): void {
  const dto: ApiError = { error, message };
  sendJson(res, statusCode, dto);
}

/**
 * Server-side SQLite analytics projection with write-invalidated in-memory caching.
 * Computes exact leaderboard entries and forum summary statistics matching client-side
 * parsing, category resolution, NIP-09 deletion semantics, and reaction deduplication.
 */
export class AnalyticsService {
  private readonly db: DatabaseSync;
  private readonly orderedCategories: ForumCategory[];
  private readonly fallbackCategorySlug: string;
  private readonly stmtTopics: StatementSync;
  private readonly stmtReplies: StatementSync;
  private readonly stmtReactions: StatementSync;
  private readonly stmtWhitelistMembers: StatementSync;
  private cachedSnapshot: AnalyticsSnapshot | null = null;
  private computeCount = 0;

  constructor(
    db: DatabaseSync,
    categories: readonly ForumCategory[] = DEFAULT_FORUM_CATEGORIES,
  ) {
    this.db = db;
    this.orderedCategories = [...categories].sort((a, b) => a.order - b.order);

    const knownSlugs = new Set(this.orderedCategories.map((c) => c.slug));
    this.fallbackCategorySlug = knownSlugs.has('general-discussion')
      ? 'general-discussion'
      : knownSlugs.has('general')
        ? 'general'
        : (this.orderedCategories[0]?.slug ?? 'general-discussion');

    this.stmtTopics = this.db.prepare(
      `SELECT e.id, e.pubkey, e.created_at, e.tags_json
       FROM events e
       WHERE e.kind = ${NOSTR_KINDS.FORUM_TOPIC}
         AND NOT EXISTS (
           SELECT 1 FROM deleted_events d
           WHERE d.target_id = e.id AND d.author_pubkey = e.pubkey
         )
       ORDER BY e.created_at DESC, e.id ASC`,
    );

    this.stmtReplies = this.db.prepare(
      `SELECT e.id, e.pubkey, e.created_at, e.tags_json
       FROM events e
       WHERE e.kind = ${NOSTR_KINDS.FORUM_REPLY}
         AND NOT EXISTS (
           SELECT 1 FROM deleted_events d
           WHERE d.target_id = e.id AND d.author_pubkey = e.pubkey
         )
       ORDER BY e.created_at ASC, e.id ASC`,
    );

    this.stmtReactions = this.db.prepare(
      `SELECT e.id, e.pubkey, e.tags_json, e.content
       FROM events e
       WHERE e.kind = ${NOSTR_KINDS.REACTION}
         AND NOT EXISTS (
           SELECT 1 FROM deleted_events d
           WHERE d.target_id = e.id AND d.author_pubkey = e.pubkey
         )`,
    );

    this.stmtWhitelistMembers = this.db.prepare(
      `SELECT pubkey FROM whitelist ORDER BY granted_at ASC, pubkey ASC`,
    );
  }

  /** Clear cached analytics snapshots so the next read recomputes from SQLite. */
  invalidate(): void {
    this.cachedSnapshot = null;
  }

  /** Number of times analytics snapshots have been recomputed from SQLite (useful for diagnostics/tests). */
  get recomputeCount(): number {
    return this.computeCount;
  }

  getLeaderboard(): LeaderboardResponse {
    return this.getSnapshot().leaderboard;
  }

  getForumSummary(): ForumSummaryResponse {
    const base = this.getSnapshot().forumSummary;
    const rows = this.stmtWhitelistMembers.all() as unknown as Array<{ pubkey: string }>;
    const memberPubkeys = rows
      .map((r) => (typeof r.pubkey === 'string' ? r.pubkey.toLowerCase() : ''))
      .filter((pk) => pk.length === 64);
    return {
      ...base,
      memberPubkeys,
    };
  }

  private getSnapshot(): AnalyticsSnapshot {
    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }

    const computedAt = Math.floor(Date.now() / 1000);
    const byAuthor = new Map<string, LeaderboardEntry>();
    const postAuthorById = new Map<string, string>();
    const postCountByAuthor: Record<string, number> = {};

    const recordPost = (
      id: string,
      pubkey: string,
      createdAt: number,
      isTopic: boolean,
    ): void => {
      if (postAuthorById.has(id)) return;
      postAuthorById.set(id, pubkey);
      postCountByAuthor[pubkey] = (postCountByAuthor[pubkey] ?? 0) + 1;

      const existing = byAuthor.get(pubkey);
      if (existing) {
        if (createdAt < existing.firstPostAt) {
          existing.firstPostAt = createdAt;
        }
        if (isTopic) {
          existing.topicCount += 1;
        } else {
          existing.replyCount += 1;
        }
        existing.postCount += 1;
      } else {
        byAuthor.set(pubkey, {
          pubkey,
          firstPostAt: createdAt,
          topicCount: isTopic ? 1 : 0,
          replyCount: isTopic ? 0 : 1,
          postCount: 1,
          reactionsReceived: 0,
        });
      }
    };

    // 1. Active kind: 11 topics (ordered created_at DESC, id ASC)
    const topicRows = this.stmtTopics.all() as unknown as TopicEventRow[];
    interface ParsedTopicMeta {
      id: string;
      pubkey: string;
      createdAt: number;
      title: string;
      categorySlug: string;
    }
    const orderedTopics: ParsedTopicMeta[] = [];
    const activeTopicIds = new Set<string>();

    for (const row of topicRows) {
      const createdAt = Number(row.created_at);
      const tags = parseTagsJson(row.tags_json);
      const title = getFirstTagValue(tags, 'title') ?? 'Untitled Topic';
      const categorySlug = (getFirstTagValue(tags, 't') ?? this.fallbackCategorySlug).toLowerCase();
      activeTopicIds.add(row.id);
      orderedTopics.push({
        id: row.id,
        pubkey: row.pubkey,
        createdAt,
        title,
        categorySlug,
      });
      recordPost(row.id, row.pubkey, createdAt, true);
    }

    // 2. Active kind: 1111 replies (ordered created_at ASC, id ASC)
    const replyRows = this.stmtReplies.all() as unknown as ReplyEventRow[];
    const replyAggByTopic = new Map<
      string,
      { count: number; lastCreatedAt: number; lastPubkey: string }
    >();

    for (const row of replyRows) {
      const tags = parseTagsJson(row.tags_json);
      const topicId = getFirstTagValue(tags, 'E') ?? getFirstTagValue(tags, 'e');
      if (!topicId) continue;

      const createdAt = Number(row.created_at);
      recordPost(row.id, row.pubkey, createdAt, false);

      if (activeTopicIds.has(topicId)) {
        const agg = replyAggByTopic.get(topicId);
        if (agg) {
          agg.count += 1;
          agg.lastCreatedAt = createdAt;
          agg.lastPubkey = row.pubkey;
        } else {
          replyAggByTopic.set(topicId, {
            count: 1,
            lastCreatedAt: createdAt,
            lastPubkey: row.pubkey,
          });
        }
      }
    }

    // 3. Active kind: 7 reactions — deduplicated per (targetId, reactorPubkey, normalizedEmoji)
    const reactionRows = this.stmtReactions.all() as unknown as ReactionEventRow[];
    const seenByTarget = new Map<string, Set<string>>();
    const opReactionCountByTopic = new Map<string, number>();

    for (const row of reactionRows) {
      const tags = parseTagsJson(row.tags_json);
      const targetId = getFirstTagValue(tags, 'e');
      if (!targetId) continue;

      const postAuthor = postAuthorById.get(targetId);
      if (!postAuthor) continue;

      const authorEntry = byAuthor.get(postAuthor);
      if (!authorEntry) continue;

      const emoji = normalizeReactionEmoji(row.content);
      let seen = seenByTarget.get(targetId);
      if (!seen) {
        seen = new Set<string>();
        seenByTarget.set(targetId, seen);
      }
      const dedupKey = `${row.pubkey}\u0000${emoji}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      authorEntry.reactionsReceived += 1;
      if (activeTopicIds.has(targetId)) {
        opReactionCountByTopic.set(targetId, (opReactionCountByTopic.get(targetId) ?? 0) + 1);
      }
    }

    // 4. Build topicStats and category summaries
    const categoryBySlug = new Map<string, CategoryAnalyticsSummary>();
    const categories: CategoryAnalyticsSummary[] = this.orderedCategories.map((cat) => {
      const summary: CategoryAnalyticsSummary = {
        slug: cat.slug,
        topicCount: 0,
        replyCount: 0,
        lastActivityAt: 0,
        latestTopicId: null,
        latestTopicTitle: null,
        latestAuthorPubkey: null,
      };
      categoryBySlug.set(cat.slug, summary);
      return summary;
    });

    const topicStats: Record<string, TopicAnalyticsStat> = {};
    for (const topic of orderedTopics) {
      const replyAgg = replyAggByTopic.get(topic.id);
      const replyCount = replyAgg?.count ?? 0;
      const lastActivityAt = replyAgg
        ? Math.max(topic.createdAt, replyAgg.lastCreatedAt)
        : topic.createdAt;
      const lastAuthorPubkey = replyAgg ? replyAgg.lastPubkey : topic.pubkey;
      const reactionCount = opReactionCountByTopic.get(topic.id) ?? 0;

      topicStats[topic.id] = {
        topicId: topic.id,
        replyCount,
        reactionCount,
        lastActivityAt,
        lastAuthorPubkey,
      };

      const catSummary = categoryBySlug.get(topic.categorySlug);
      if (catSummary) {
        catSummary.topicCount += 1;
        catSummary.replyCount += replyCount;
        if (catSummary.latestTopicId === null || lastActivityAt > catSummary.lastActivityAt) {
          catSummary.lastActivityAt = lastActivityAt;
          catSummary.latestTopicId = topic.id;
          catSummary.latestTopicTitle = topic.title;
          catSummary.latestAuthorPubkey = lastAuthorPubkey;
        }
      }
    }

    // 5. Deterministically sort leaderboard entries (OG order: oldest firstPostAt -> postCount DESC -> reactionsReceived DESC -> pubkey ASC)
    const entries = Array.from(byAuthor.values()).sort(
      (a, b) =>
        a.firstPostAt - b.firstPostAt ||
        b.postCount - a.postCount ||
        b.reactionsReceived - a.reactionsReceived ||
        a.pubkey.localeCompare(b.pubkey),
    );

    this.computeCount += 1;
    this.cachedSnapshot = {
      leaderboard: { entries, computedAt },
      forumSummary: { categories, topicStats, postCountByAuthor, computedAt },
    };

    return this.cachedSnapshot;
  }
}

export interface AnalyticsHttpHandlerOptions {
  authSession: AuthSessionService;
  analytics: AnalyticsService;
}

/**
 * Create an HTTP handler serving `/api/auth/*` and whitelisted-only `/api/analytics/*` endpoints.
 */
export function createAnalyticsHttpHandler(options: AnalyticsHttpHandlerOptions): HttpHandler {
  const { authSession, analytics } = options;

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (await authSession.handleAuthRequest(req, res)) {
      return true;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return false;
    }

    if (pathname !== '/api/analytics/leaderboard' && pathname !== '/api/analytics/forum-summary') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Scruple-Pubkey');
      res.end();
      return true;
    }

    if (method !== 'GET') {
      sendError(res, 405, 'method_not_allowed', `Expected GET ${pathname}.`);
      return true;
    }

    const auth = authSession.authenticateWhitelistedRequest(req);
    if (!auth.ok) {
      sendError(res, auth.status, auth.error, auth.message);
      return true;
    }

    if (pathname === '/api/analytics/leaderboard') {
      sendJson(res, 200, analytics.getLeaderboard());
      return true;
    }

    sendJson(res, 200, analytics.getForumSummary());
    return true;
  };
}
