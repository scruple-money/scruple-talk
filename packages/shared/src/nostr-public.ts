import { verifyEvent } from 'nostr-tools';
import {
  extractMentionedPubkeys,
  normalizePubkey,
  normalizeRelayUrl,
  type NostrEvent,
  type UnsignedEventTemplate,
} from './nostr.js';
import {
  extractStegoPeanutTokens,
  stripVariationSelectorPayloads,
  type ScrupleMintEntry,
  type TipValidationStatus,
} from './scruple-tips.js';

export const PUBLIC_NOSTR_KINDS = {
  METADATA: 0,
  TEXT_NOTE: 1,
  DELETION: 5,
  REACTION: 7,
  FORUM_TOPIC: 11,
  COMMENT: 1111,
  SCRUPLE_TIP: 9322,
  RELAY_LIST: 10002,
  SCRUPLE_TIP_CONFIG: 10022,
} as const;

export const SCRUPLE_CORE_HASHTAGS: readonly string[] = [
  'scruple',
  'scruplemoney',
  'scroop',
  'scrupletips',
  'scrupleecash',
  'sip0002',
];

export const SCRUPLE_DISCOURSE_HASHTAGS: readonly string[] = [
  ...SCRUPLE_CORE_HASHTAGS,
  'grains',
];

export const DEFAULT_PUBLIC_SEED_RELAYS: readonly string[] = [
  'wss://relay.primal.net',
  'wss://relay.ditto.pub',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.nos.social',
  'wss://nostr.land',
  'wss://nostr.mom',
];

export const DEFAULT_PUBLIC_INDEXER_RELAYS: readonly string[] = [
  'wss://purplepag.es',
  'wss://indexer.coracle.social',
  'wss://relay.primal.net',
  'wss://relay.ditto.pub',
  'wss://nos.lol',
];

export const DEFAULT_PUBLIC_SEARCH_RELAYS: readonly string[] = [
  'wss://nostr.wine',
  'wss://relay.ditto.pub',
  'wss://search.nos.today',
  'wss://relay.noswhere.com',
];

const HEX_64_RE = /^[0-9a-f]{64}$/i;

/** Verify a Nostr event's canonical id and Schnorr signature using nostr-tools. */
export function verifyPublicNostrEvent(event: unknown): event is NostrEvent {
  if (!event || typeof event !== 'object') return false;
  const e = event as Partial<NostrEvent>;
  if (
    typeof e.id !== 'string' ||
    typeof e.pubkey !== 'string' ||
    typeof e.sig !== 'string' ||
    typeof e.kind !== 'number' ||
    typeof e.created_at !== 'number' ||
    typeof e.content !== 'string' ||
    !Array.isArray(e.tags)
  ) {
    return false;
  }
  if (!HEX_64_RE.test(e.id) || !HEX_64_RE.test(e.pubkey)) return false;
  try {
    return verifyEvent(e as NostrEvent);
  } catch {
    return false;
  }
}

export interface ParsedThreadReference {
  eventId: string;
  kind: 1 | 1111;
  pubkey: string;
  createdAt: number;
  rootEventId: string;
  rootKind: number | null;
  rootPubkey: string | null;
  parentEventId: string;
  parentKind: number | null;
  parentPubkey: string | null;
  relayHint: string | null;
  content: string;
}

/**
 * Check if a `kind:1` event is a standalone quote post (has `q` tag but no marked root/reply `e` tag).
 */
export function isStandaloneQuoteNote(event: Pick<NostrEvent, 'kind' | 'tags'>): boolean {
  if (event.kind !== 1) return false;
  const hasQ = event.tags.some((t) => Array.isArray(t) && t[0] === 'q' && typeof t[1] === 'string');
  if (!hasQ) return false;
  const hasMarkedE = event.tags.some(
    (t) =>
      Array.isArray(t) &&
      t[0] === 'e' &&
      (t[3] === 'root' || t[3] === 'reply'),
  );
  return !hasMarkedE;
}

/**
 * Parse NIP-10 (`kind:1`) OR NIP-22 (`kind:1111`) threading references into a single unified shape.
 * Returns `null` if the event is a root note (not replying to an event ID).
 */
export function parsePublicThreadReply(event: NostrEvent): ParsedThreadReference | null {
  if (event.kind !== 1 && event.kind !== 1111) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey || !Array.isArray(event.tags)) return null;

  if (event.kind === 1111) {
    // NIP-22: uppercase E/K/P = root scope, lowercase e/k/p = immediate parent
    const upperE = event.tags.find(
      (t) => Array.isArray(t) && t[0] === 'E' && typeof t[1] === 'string' && HEX_64_RE.test(t[1]),
    );
    const lowerE = event.tags.find(
      (t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string' && HEX_64_RE.test(t[1]),
    );
    const rootEventId = (upperE?.[1] ?? lowerE?.[1])?.toLowerCase();
    if (!rootEventId) return null;
    const parentEventId = (lowerE?.[1] ?? rootEventId).toLowerCase();

    const upperK = event.tags.find((t) => Array.isArray(t) && t[0] === 'K' && typeof t[1] === 'string');
    const lowerK = event.tags.find((t) => Array.isArray(t) && t[0] === 'k' && typeof t[1] === 'string');
    const upperP = event.tags.find((t) => Array.isArray(t) && t[0] === 'P' && typeof t[1] === 'string');
    const lowerP = event.tags.find((t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string');

    const rootKind = upperK ? Number.parseInt(upperK[1], 10) : null;
    const parentKind = lowerK ? Number.parseInt(lowerK[1], 10) : rootKind;
    const relayHint =
      normalizeRelayUrl(lowerE?.[2]) ?? normalizeRelayUrl(upperE?.[2]) ?? null;

    return {
      eventId: event.id.toLowerCase(),
      kind: 1111,
      pubkey,
      createdAt: event.created_at,
      rootEventId,
      rootKind: rootKind !== null && !Number.isNaN(rootKind) ? rootKind : null,
      rootPubkey: normalizePubkey(upperP?.[1] ?? upperE?.[3]),
      parentEventId,
      parentKind: parentKind !== null && !Number.isNaN(parentKind) ? parentKind : null,
      parentPubkey: normalizePubkey(lowerP?.[1] ?? lowerE?.[3] ?? upperP?.[1]),
      relayHint,
      content: event.content ?? '',
    };
  }

  // kind:1 — NIP-10 marked + legacy positional e-tags
  if (isStandaloneQuoteNote(event)) return null;

  const eTags = event.tags.filter(
    (t) =>
      Array.isArray(t) &&
      t[0] === 'e' &&
      typeof t[1] === 'string' &&
      HEX_64_RE.test(t[1]) &&
      t[3] !== 'mention',
  );
  if (eTags.length === 0) return null;

  const markedRoot = eTags.find((t) => t[3] === 'root');
  const markedReply = eTags.find((t) => t[3] === 'reply');

  let rootTag: string[];
  let parentTag: string[];
  if (markedRoot || markedReply) {
    rootTag = markedRoot ?? markedReply!;
    parentTag = markedReply ?? markedRoot!;
  } else {
    // Legacy NIP-10 positional: first is root, last is direct reply target
    rootTag = eTags[0];
    parentTag = eTags[eTags.length - 1];
  }

  const rootEventId = rootTag[1].toLowerCase();
  const parentEventId = parentTag[1].toLowerCase();
  const relayHint = normalizeRelayUrl(parentTag[2]) ?? normalizeRelayUrl(rootTag[2]) ?? null;

  const firstPTag = event.tags.find((t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string');
  const lastPTag = [...event.tags]
    .reverse()
    .find((t) => Array.isArray(t) && t[0] === 'p' && typeof t[1] === 'string');

  return {
    eventId: event.id.toLowerCase(),
    kind: 1,
    pubkey,
    createdAt: event.created_at,
    rootEventId,
    rootKind: 1,
    rootPubkey: normalizePubkey(rootTag[4] ?? firstPTag?.[1]),
    parentEventId,
    parentKind: 1,
    parentPubkey: normalizePubkey(parentTag[4] ?? lastPTag?.[1] ?? firstPTag?.[1]),
    relayHint,
    content: event.content ?? '',
  };
}

const FOOD_AGRI_NOISE_RE =
  /\b(carnivore|keto|vegan|gluten|wheat|barley|oats|oatmeal|rye|quinoa|millet|sorghum|rice|corn|soy|seed\s*oils?|whole\s*grains?|refined\s*grains?|sprouted|flour|bread|pasta|cereal|bakery|recipe|recipes|diet|diets|nutrition|nutrient|fiber|fibre|cholesterol|carbs|carbohydrates|protein|calories|gut\s*health|digestion|raw\s*milk|grass[- ]?fed|livestock|cattle|poultry|harvest|post[- ]harvest|agriculture|agricultural|farming|farmer|crop|crops|soil|fertilizer|silo|bushel|whisky|whiskey|bourbon|distill|malt|brew|brewing|beer|sourdough|pollen|sand\s*grains?|film\s*grain|wood\s*grain|grain\s*of\s*salt)\b/i;

const FOOD_AGRI_HASHTAGS = new Set<string>([
  'carnivore',
  'keto',
  'nutrition',
  'diet',
  'food',
  'foodstr',
  'cooking',
  'recipe',
  'recipes',
  'baking',
  'agriculture',
  'farming',
  'whisky',
  'whiskey',
  'health',
  'fitness',
  'vegan',
]);

const GRAINS_CRYPTO_CONTEXT_RE =
  /\b(xsl|ecash|mint|mints|mine|mining|miner|miners|block|blocks|pool|pow|randomx|sqisign|quantum|nostr|tip|tips|tipping|tipped|zap|zaps|zapped|sats|satoshi|bitcoin|btc|monero|xmr|wallet|swap|swaps|faucet|stack|stacking|gather|gathering|drip|dripping|flow|must\s+flow|life[- ]?chang\w*|peanut|peanuts|satori|scroop|gm|gn|poker|claim|redeem|token|tokens|bearer|scruple\w*)\b/i;

const GRAINS_CRYPTO_HASHTAGS = new Set<string>([
  'nostr',
  'bitcoin',
  'btc',
  'ecash',
  'crypto',
  'mining',
  'gm',
  'zaps',
  'zap',
  'cashu',
  'monero',
  'xmr',
  'privacy',
  'freedom',
  'xsl',
  'scruplegang',
]);

export interface MatchScrupleDiscourseOptions {
  /** Author is a known Scruple tip-enabled user (`kind:10022` or legacy `kind:0`). */
  authorIsTipEnabled?: boolean;
}

/**
 * Determine whether a public `kind:1` or `kind:1111` note is talking about Scruple or Scruple grains.
 * Returns the matched reason or `null` if unrelated (guarding against XML/XSLT `#xsl` and diet/farming "grains" noise).
 */
export function matchScrupleDiscourse(
  event: Pick<NostrEvent, 'kind' | 'tags' | 'content'>,
  options?: MatchScrupleDiscourseOptions,
): 'hashtag' | 'content' | null {
  if (event.kind !== 1 && event.kind !== 1111) return null;
  const rawContent = event.content ?? '';
  const content = stripVariationSelectorPayloads(rawContent);
  const lower = content.toLowerCase();

  const hashtags = new Set<string>();
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === 't' && typeof tag[1] === 'string') {
      hashtags.add(tag[1].trim().toLowerCase().replace(/^#/, ''));
    }
  }

  for (const ht of SCRUPLE_CORE_HASHTAGS) {
    if (hashtags.has(ht)) return 'hashtag';
  }
  // Also accept hashtags like #scruplegang / #scrupletip
  for (const ht of hashtags) {
    if (ht.startsWith('scruple') || ht.startsWith('scroop')) return 'hashtag';
  }

  // Embedded steganographic Scruple eCash peanut token (`🌾` + variation selectors decoding to valid `scashA...`)
  if (extractStegoPeanutTokens(rawContent).length > 0) {
    return 'content';
  }

  // Explicit Scruple terms in content
  if (
    /\bscruple\.money\b/i.test(content) ||
    /\bscruple\b/i.test(content) ||
    /\bscroop\b/i.test(content) ||
    /\bscashA[A-Za-z0-9_-]{20,}/.test(content) ||
    content.includes('℈')
  ) {
    // Exclude unrelated English dictionary uses only if it's purely "without scruple" / "no scruples" without crypto context
    const hasHardSignal =
      /\bscruple\.money\b/i.test(content) ||
      /\bscroop\b/i.test(content) ||
      /\bscashA[A-Za-z0-9_-]{20,}/.test(content) ||
      content.includes('℈') ||
      /\b(xsl|ecash|mint|grain|grains|randomx|sqisign|post[- ]quantum|nostr|tip|tips|mine|mining|miner|wallet|utxo|blockchain|block|mempool|pool|satori|sip-?0002|kind:?9322|kind:?10022|talk\.scruple|explorer\.scruple|faucet|pow|satoshi|bitcoin|btc|monero|xmr)\b/i.test(
        content,
      ) ||
      hashtags.has('xsl') ||
      hashtags.has('nostr') ||
      hashtags.has('ecash') ||
      hashtags.has('bitcoin') ||
      hashtags.has('crypto') ||
      hashtags.has('mining');

    if (hasHardSignal) {
      return 'content';
    }
    // Check if the word "scruple" appears capitalized or as a hashtag in body text
    if (/#scruple\b/i.test(content) || /\bScruple\b/.test(content)) {
      return 'content';
    }
    return null;
  }

  // `#xsl` hashtag only counts when accompanied by Scruple/crypto context (avoids XSLT XML posts)
  if (
    hashtags.has('xsl') &&
    /\b(scruple|grain|grains|ecash|mint|mine|mining|randomx|sqisign|quantum|wallet|block|pow|scroop|satori|℈)\b/i.test(
      lower,
    )
  ) {
    return 'hashtag';
  }

  // Watch for "grains" / `#grains` while strictly rejecting food/diet/whisky/agriculture spam
  const hasGrainsHashtag = hashtags.has('grains') || /#grains\b/i.test(content);
  const hasGrainsWord = /\bgrains\b/i.test(content);
  if (hasGrainsHashtag || hasGrainsWord) {
    const hasFoodTag = [...hashtags].some((h) => FOOD_AGRI_HASHTAGS.has(h));
    const isFoodNoise = hasFoodTag || FOOD_AGRI_NOISE_RE.test(content);
    if (isFoodNoise) {
      return null;
    }

    if (options?.authorIsTipEnabled) {
      return hasGrainsHashtag ? 'hashtag' : 'content';
    }
    if (hasGrainsHashtag) {
      return 'hashtag';
    }
    const hasCryptoTag = [...hashtags].some((h) => GRAINS_CRYPTO_HASHTAGS.has(h));
    const hasEmojiCue = /🌾|⛏|⚡|℈/.test(content);
    if (hasCryptoTag || hasEmojiCue || GRAINS_CRYPTO_CONTEXT_RE.test(content)) {
      return 'content';
    }
  }

  return null;
}

/** Build a public `kind:1` note template (NO NIP-70 protected tag). */
export function buildPublicNoteTemplate(input: {
  content: string;
  hashtags?: readonly string[];
  mentionedPubkeys?: readonly string[];
  createdAt?: number;
}): UnsignedEventTemplate {
  const tags: string[][] = [];
  const seenT = new Set<string>();
  const rawHashtags = input.hashtags ?? ['scruple'];
  for (const raw of rawHashtags) {
    const clean = raw.trim().toLowerCase().replace(/^#/, '');
    if (clean && !seenT.has(clean)) {
      seenT.add(clean);
      tags.push(['t', clean]);
    }
  }
  // Extract inline #hashtags from content too
  const inlineTags = input.content.matchAll(/(?:^|\s)#([a-zA-Z0-9_]{2,40})/g);
  for (const match of inlineTags) {
    const clean = match[1].toLowerCase();
    if (!seenT.has(clean)) {
      seenT.add(clean);
      tags.push(['t', clean]);
    }
  }

  const seenP = new Set<string>();
  for (const pk of [
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ]) {
    const norm = normalizePubkey(pk);
    if (norm && !seenP.has(norm)) {
      seenP.add(norm);
      tags.push(['p', norm]);
    }
  }

  tags.push(['client', 'scruple-talk']);
  return {
    kind: PUBLIC_NOSTR_KINDS.TEXT_NOTE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.content,
  };
}

/**
 * Build a public NIP-10 `kind:1` reply template (for replying to `kind:1` notes).
 */
export function buildPublicNip10ReplyTemplate(input: {
  rootId: string;
  rootPubkey: string;
  parentId: string;
  parentPubkey: string;
  relayHint?: string | null;
  content: string;
  mentionedPubkeys?: readonly string[];
  createdAt?: number;
}): UnsignedEventTemplate {
  const hint = normalizeRelayUrl(input.relayHint) ?? '';
  const rootId = input.rootId.toLowerCase();
  const parentId = input.parentId.toLowerCase();
  const rootPk = normalizePubkey(input.rootPubkey) ?? input.rootPubkey.toLowerCase();
  const parentPk = normalizePubkey(input.parentPubkey) ?? input.parentPubkey.toLowerCase();

  const tags: string[][] = [];
  if (rootId === parentId) {
    tags.push(['e', rootId, hint, 'root', rootPk]);
  } else {
    tags.push(['e', rootId, hint, 'root', rootPk]);
    tags.push(['e', parentId, hint, 'reply', parentPk]);
  }

  const seenP = new Set<string>();
  for (const pk of [
    parentPk,
    rootPk,
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ]) {
    const norm = normalizePubkey(pk);
    if (norm && !seenP.has(norm)) {
      seenP.add(norm);
      tags.push(['p', norm]);
    }
  }

  tags.push(['client', 'scruple-talk']);

  return {
    kind: PUBLIC_NOSTR_KINDS.TEXT_NOTE,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.content,
  };
}

/**
 * Build a public NIP-22 `kind:1111` comment/reply template (works on ANY root kind —
 * `kind:1`, `kind:1111`, `kind:9322`, `kind:30023`, etc. — and required when replying to a `kind:1111` comment).
 */
export function buildPublicNip22CommentTemplate(input: {
  rootId: string;
  rootKind: number;
  rootPubkey: string;
  parentId: string;
  parentKind: number;
  parentPubkey: string;
  relayHint?: string | null;
  content: string;
  mentionedPubkeys?: readonly string[];
  createdAt?: number;
}): UnsignedEventTemplate {
  const hint = normalizeRelayUrl(input.relayHint) ?? '';
  const rootId = input.rootId.toLowerCase();
  const parentId = input.parentId.toLowerCase();
  const rootPk = normalizePubkey(input.rootPubkey) ?? input.rootPubkey.toLowerCase();
  const parentPk = normalizePubkey(input.parentPubkey) ?? input.parentPubkey.toLowerCase();

  const tags: string[][] = [
    ['E', rootId, hint, rootPk],
    ['K', String(input.rootKind)],
    ['P', rootPk],
    ['e', parentId, hint, parentPk],
    ['k', String(input.parentKind)],
    ['p', parentPk],
  ];

  const seenP = new Set<string>([parentPk]);
  for (const pk of [
    rootPk,
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ]) {
    const norm = normalizePubkey(pk);
    if (norm && !seenP.has(norm)) {
      seenP.add(norm);
      tags.push(['p', norm]);
    }
  }

  tags.push(['client', 'scruple-talk']);

  return {
    kind: PUBLIC_NOSTR_KINDS.COMMENT,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.content,
  };
}

/** Build a public NIP-25 `kind:7` reaction template (NO NIP-70 protected tag). */
export function buildPublicReactionTemplate(input: {
  targetId: string;
  targetPubkey: string;
  targetKind: number;
  emoji: string;
  relayHint?: string | null;
  createdAt?: number;
}): UnsignedEventTemplate {
  const hint = normalizeRelayUrl(input.relayHint) ?? '';
  const targetId = input.targetId.toLowerCase();
  const targetPk = normalizePubkey(input.targetPubkey) ?? input.targetPubkey.toLowerCase();
  const emoji = input.emoji.trim() || '+';

  return {
    kind: PUBLIC_NOSTR_KINDS.REACTION,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['e', targetId, hint, targetPk],
      ['p', targetPk],
      ['k', String(input.targetKind)],
    ],
    content: emoji,
  };
}

// ============================================================================
// Nostr Dashboard API DTOs
// ============================================================================

export type NostrTipPeriod = '24h' | '7d' | '30d' | '90d' | '1y' | 'all';

export interface NostrPublicProfileDTO {
  pubkey: string;
  npub: string;
  name: string | null;
  displayName: string | null;
  about: string | null;
  picture: string | null;
  banner: string | null;
  nip05: string | null;
  lud16: string | null;
  tipsEnabled: boolean;
  tipConfigSource: 'kind10022' | 'kind0' | null;
  sqisignPk: string | null;
  mints: ScrupleMintEntry[];
  updatedAt: number;
}

export interface NostrReactionSummaryDTO {
  emoji: string;
  count: number;
  pubkeys: string[];
  myEventId?: string | null;
}

export interface NostrTipSummaryItemDTO {
  eventId: string;
  senderPubkey: string;
  recipientPubkey: string;
  createdAt: number;
  verifiedGrains: number;
  decodedAmountGrains: number;
  declaredAmountGrains: number | null;
  fedId: string;
  fedUrl: string | null;
  saltVerified: boolean | null;
  status: TipValidationStatus;
  message: string;
  targetEventId: string | null;
  targetKind: number | null;
  targetExcerpt?: string | null;
}

export interface NostrFeedItemDTO {
  eventId: string;
  pubkey: string;
  kind: number;
  createdAt: number;
  content: string;
  rootId: string | null;
  parentId: string | null;
  isReply: boolean;
  matchReason: string;
  replyCount: number;
  kind1ReplyCount: number;
  kind1111ReplyCount: number;
  reactionCount: number;
  tipCount: number;
  tipGrainsTotal: number;
  lastActivityAt: number;
  tags: string[][];
  relayHint: string | null;
  reactions: NostrReactionSummaryDTO[];
  recentTips: NostrTipSummaryItemDTO[];
  /** Present when kind === 9322 (tip activity card). */
  tipDetail?: NostrTipSummaryItemDTO | null;
  /** Target note excerpt when a kind:9322 tip targets another note. */
  targetNoteSnippet?: {
    eventId: string;
    pubkey: string;
    kind: number;
    content: string;
    createdAt: number;
  } | null;
}

export interface NostrFeedResponseDTO {
  items: NostrFeedItemDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
}

export interface NostrReplyNodeDTO {
  eventId: string;
  kind: 1 | 1111;
  pubkey: string;
  createdAt: number;
  rootEventId: string;
  rootKind: number | null;
  rootPubkey: string | null;
  parentEventId: string;
  parentKind: number | null;
  parentPubkey: string | null;
  content: string;
  relayHint: string | null;
  tags: string[][];
  reactions: NostrReactionSummaryDTO[];
  tipCount: number;
  tipGrainsTotal: number;
  tips: NostrTipSummaryItemDTO[];
}

export interface NostrThreadResponseDTO {
  root: NostrFeedItemDTO | null;
  focusEventId: string;
  replies: NostrReplyNodeDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
  targetRelays: string[];
  hydratedFromRelays: boolean;
}

export interface NostrTimeBucketDTO {
  bucketTs: number;
  verifiedGrains: number;
  tipCount: number;
  noteCount: number;
  saltAttributedGrains: number;
}

export interface NostrMintStatDTO {
  fedId: string;
  url: string | null;
  verifiedGrains: number;
  tipCount: number;
  noteCount: number;
  enabledUserCount: number;
}

export interface NostrTipLeaderboardRowDTO {
  pubkey: string;
  verifiedGrains: number;
  tipCount: number;
  noteCount: number;
  lastTipAt: number;
}

export interface NostrTipStatsDTO {
  period: NostrTipPeriod;
  periodStartTs: number;
  generatedAt: number;
  bucketSize: 'hour' | 'day';
  totals: {
    verifiedGrains: number;
    verifiedTipCount: number;
    verifiedNoteCount: number;
    saltAttributedGrains: number;
    saltAttributedTipCount: number;
    uniqueTippers: number;
    uniqueRecipients: number;
    averageTipGrains: number;
    largestTipGrains: number;
    pendingConfigCount: number;
    mismatchCount: number;
    refundableOnlyCount: number;
    invalidTokenCount: number;
  };
  previousPeriod: {
    verifiedGrains: number;
    verifiedTipCount: number;
    grainsChangePct: number | null;
  } | null;
  buckets: NostrTimeBucketDTO[];
  mints: NostrMintStatDTO[];
  topRecipients: NostrTipLeaderboardRowDTO[];
  topTippers: NostrTipLeaderboardRowDTO[];
  largestTips: NostrTipSummaryItemDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
}

export interface NostrDirectoryEntryDTO {
  pubkey: string;
  npub: string;
  profile: NostrPublicProfileDTO;
  source: 'kind10022' | 'kind0';
  activeSqisignPk: string;
  prevSqisignPks: string[];
  mints: ScrupleMintEntry[];
  tipRelays: string[];
  nip65ReadRelays: string[];
  nip65WriteRelays: string[];
  monitoredInboxCount: number;
  configUpdatedAt: number;
  receivedGrains: number;
  receivedTipCount: number;
  sentGrains: number;
  sentTipCount: number;
  lastTipAt: number | null;
}

export interface NostrDirectoryResponseDTO {
  entries: NostrDirectoryEntryDTO[];
  total: number;
  kind10022Count: number;
  legacyKind0Count: number;
  mints: NostrMintStatDTO[];
  hasMore: boolean;
  offset: number;
  limit: number;
}

export interface NostrTipLedgerNoteProofDTO {
  cm: string;
  treeId: number;
  leafIndex: number;
  amountGrains: number;
  receiverPk: string;
  locktime: number;
  countedInStats: boolean;
}

export interface NostrTipLedgerItemDTO extends NostrTipSummaryItemDTO {
  noteCount: number;
  claimableGrains: number;
  recipientPkMatch: boolean | null;
  mintAccepted: boolean | null;
  relaySeen: string | null;
  notes: NostrTipLedgerNoteProofDTO[];
  targetExcerpt: string | null;
}

export interface NostrTipLedgerResponseDTO {
  items: NostrTipLedgerItemDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
}

export interface NostrRelayCursorDTO {
  streamKey: string;
  newestEventAt: number;
  oldestEventAt: number;
  backfillComplete: boolean;
  lastSyncedAt: number;
}

export interface NostrRelayInfoDTO {
  url: string;
  roles: string[];
  inboxUserCount: number;
  outboxUserCount: number;
  status: string;
  isLiveConnected: boolean;
  lastConnectedAt: number | null;
  lastSyncAt: number | null;
  lastError: string | null;
  failCount: number;
  cooldownUntil: number | null;
  eventsReceived: number;
  avgLatencyMs: number | null;
  supportsNip50: boolean;
  cursors: NostrRelayCursorDTO[];
}

export interface NostrRelaysResponseDTO {
  relays: NostrRelayInfoDTO[];
  summary: {
    totalRelays: number;
    liveConnectedRelays: number;
    inboxRelays: number;
    seedRelays: number;
    searchRelays: number;
    cooldownRelays: number;
    totalEventsStored: number;
    tipEnabledUsersCovered: number;
    lastSweepAt: number | null;
    sweepInProgress: boolean;
  };
}

export interface NostrIndexerHealthDTO {
  running: boolean;
  sweepInProgress: boolean;
  lastSweepAt: number | null;
  lastSearchSweepAt: number | null;
  liveRelayCount: number;
  monitoredRelayCount: number;
  inboxRelayCount: number;
  tipEnabledCount: number;
  totalEventsStored: number;
  totalFeedNotes: number;
}

export interface NostrOverviewDTO {
  stats: NostrTipStatsDTO;
  indexer: NostrIndexerHealthDTO;
  recentFeed: NostrFeedItemDTO[];
  recentTips: NostrTipSummaryItemDTO[];
  recentlyEnabled: NostrDirectoryEntryDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
}

export interface NostrProfileDetailDTO {
  pubkey: string;
  npub: string;
  profile: NostrPublicProfileDTO;
  tipConfig: {
    source: 'kind10022' | 'kind0';
    activeSqisignPk: string;
    prevSqisignPks: string[];
    mints: ScrupleMintEntry[];
    tipRelays: string[];
    updatedAt: number;
  } | null;
  nip65: {
    readRelays: string[];
    writeRelays: string[];
    updatedAt: number;
  } | null;
  stats: {
    receivedGrains: number;
    receivedTipCount: number;
    sentGrains: number;
    sentTipCount: number;
    scrupleNoteCount: number;
  };
  recentReceivedTips: NostrTipSummaryItemDTO[];
  recentSentTips: NostrTipSummaryItemDTO[];
  recentNotes: NostrFeedItemDTO[];
  profiles: Record<string, NostrPublicProfileDTO>;
}
