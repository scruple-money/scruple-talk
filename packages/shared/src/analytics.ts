export interface LeaderboardEntry {
  pubkey: string;
  firstPostAt: number;
  topicCount: number;
  replyCount: number;
  postCount: number;
  reactionsReceived: number;
}

export interface LeaderboardResponse {
  entries: LeaderboardEntry[];
  computedAt: number;
}

export interface TopicAnalyticsStat {
  topicId: string;
  replyCount: number;
  reactionCount: number;
  lastActivityAt: number;
  lastAuthorPubkey: string;
}

export interface CategoryAnalyticsSummary {
  slug: string;
  topicCount: number;
  replyCount: number;
  lastActivityAt: number;
  latestTopicId: string | null;
  latestTopicTitle: string | null;
  latestAuthorPubkey: string | null;
}

export interface ForumSummaryResponse {
  categories: CategoryAnalyticsSummary[];
  topicStats: Record<string, TopicAnalyticsStat>;
  postCountByAuthor: Record<string, number>;
  /** Whitelisted forum member pubkeys (64-char lowercase hex) for @mention autocomplete. */
  memberPubkeys?: string[];
  computedAt: number;
}

export interface AuthChallengeResponse {
  challenge: string;
  expiresAt: number;
}

export interface AuthSessionResponse {
  pubkey: string;
  expiresAt: number;
}
