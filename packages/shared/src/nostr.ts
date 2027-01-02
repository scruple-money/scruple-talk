import { nip19 } from 'nostr-tools';

export const NOSTR_KINDS = {
  METADATA: 0,
  TEXT_NOTE: 1,
  DELETION: 5,
  REACTION: 7,
  GROUP_CHAT_MESSAGE: 9,
  FORUM_TOPIC: 11,
  SEAL: 13,
  PRIVATE_DM: 14,
  GIFT_WRAP: 1059,
  FORUM_REPLY: 1111,
  TRADE_STEP: 1410,
  GROUP_PUT_USER: 9000,
  GROUP_REMOVE_USER: 9001,
  GROUP_EDIT_METADATA: 9002,
  GROUP_DELETE_EVENT: 9005,
  GROUP_CREATE: 9007,
  GROUP_DELETE: 9008,
  GROUP_CREATE_INVITE: 9009,
  GROUP_JOIN_REQUEST: 9021,
  GROUP_LEAVE_REQUEST: 9022,
  SCRUPLE_TIP: 9322,
  RELAY_LIST: 10002,
  SCRUPLE_TIP_CONFIG: 10022,
  AUTH: 22242,
  RELAY_PRESENCE: 29029,
  TRADE_ORDER: 38383,
  TRADE_RECEIPT: 38384,
  TRADE_REVIEW: 38385,
  GROUP_METADATA: 39000,
  GROUP_ADMINS: 39001,
  GROUP_MEMBERS: 39002,
  GROUP_ROLES: 39003,
} as const;

export const PROTECTED_TAG: readonly [string] = ['-'] as const;

export const DEFAULT_PROFILE_RELAYS: readonly string[] = [
  'wss://purplepag.es',
  'wss://relay.primal.net',
  'wss://relay.damus.io',
  'wss://relay.ditto.pub',
  'wss://relay.nos.social',
  'wss://indexer.coracle.social',
];

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface UnsignedEventTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  [tagFilter: `#${string}`]: string[] | undefined;
}

export interface ForumCategory {
  slug: string;
  name: string;
  description: string;
  order: number;
}

export const DEFAULT_FORUM_CATEGORIES: readonly ForumCategory[] = [
  {
    slug: 'general-discussion',
    name: 'General Discussion',
    description: 'Announcements, introductions, monetary discussion, and general Scruple conversation.',
    order: 1,
  },
  {
    slug: 'technical-talk',
    name: 'Technical Talk',
    description: 'Protocol engineering, cryptography, full nodes, wallets, and Nostr integration.',
    order: 2,
  },
  {
    slug: 'mining',
    name: 'Mining',
    description: 'RandomX proof-of-work, LWMA difficulty, hardware benchmarks, and solo or pool operations.',
    order: 3,
  },
  {
    slug: 'mining-pools',
    name: 'Mining Pools',
    description: 'Pool operators, pool software, payouts, hashrate coordination, and mining pool discussion.',
    order: 4,
  },
  {
    slug: 'p2p-trading',
    name: 'P2P Trading',
    description: 'Peer-to-peer offers, atomic swaps, liquidity coordination, and settlement practices.',
    order: 5,
  },
  {
    slug: 'project-showcase',
    name: 'Project Showcase',
    description: 'Community tools, explorers, merchants, libraries, and software built on Scruple.',
    order: 6,
  },
  {
    slug: 'off-topic',
    name: 'Off Topic',
    description: 'Everything else worth discussing among Scruple holders.',
    order: 7,
  },
];

export interface UserProfile {
  pubkey: string;
  npub: string;
  name?: string;
  displayName?: string;
  picture?: string;
  nip05?: string;
  about?: string;
  lud16?: string;
  updatedAt: number;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Normalize a Nostr pubkey from 64-char hex, `npub1...`, or `nprofile1...`
 * (optionally prefixed with `nostr:`) into lowercase 64-char hex.
 */
export function normalizePubkey(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  if (raw.toLowerCase().startsWith('nostr:')) {
    raw = raw.slice(6).trim();
  }
  if (HEX_64_RE.test(raw)) {
    return raw.toLowerCase();
  }
  if (raw.toLowerCase().startsWith('npub1') || raw.toLowerCase().startsWith('nprofile1')) {
    try {
      const decoded = nip19.decode(raw);
      if (decoded.type === 'npub' && HEX_64_RE.test(decoded.data)) {
        return decoded.data.toLowerCase();
      }
      if (decoded.type === 'nprofile' && HEX_64_RE.test(decoded.data.pubkey)) {
        return decoded.data.pubkey.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function pubkeyToNpub(pubkeyHex: string): string {
  const normalized = normalizePubkey(pubkeyHex);
  if (!normalized) {
    throw new Error(`Invalid pubkey: ${pubkeyHex}`);
  }
  return nip19.npubEncode(normalized);
}

export function truncateNpub(npubOrHex: string, head = 10, tail = 6): string {
  const npub = HEX_64_RE.test(npubOrHex.trim())
    ? nip19.npubEncode(npubOrHex.trim().toLowerCase())
    : npubOrHex.trim();
  if (npub.length <= head + tail + 1) return npub;
  return `${npub.slice(0, head)}…${npub.slice(-tail)}`;
}

/**
 * Normalize a WebSocket relay URL for strict NIP-42 `relay` tag comparison:
 * - requires `ws:` or `wss:`
 * - lowercases scheme and hostname
 * - strips default ports (80 for ws, 443 for wss)
 * - strips trailing slashes from pathname
 */
export function normalizeRelayUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'ws:' && protocol !== 'wss:') {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  let port = url.port;
  if ((protocol === 'ws:' && port === '80') || (protocol === 'wss:' && port === '443')) {
    port = '';
  }
  const host = port ? `${hostname}:${port}` : hostname;
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${protocol}//${host}${pathname}`;
}

/** Check whether a Nostr event contains the NIP-70 protected tag `["-"]`. */
export function hasProtectedTag(event: Pick<NostrEvent, 'tags'>): boolean {
  if (!Array.isArray(event.tags)) return false;
  return event.tags.some((t) => Array.isArray(t) && t.length === 1 && t[0] === '-');
}

/** Return a copy of `tags` guaranteed to include the NIP-70 `["-"]` tag. */
export function ensureProtectedTag(tags: string[][]): string[][] {
  const alreadyHas = tags.some((t) => Array.isArray(t) && t.length === 1 && t[0] === '-');
  if (alreadyHas) {
    return tags.map((t) => [...t]);
  }
  return [['-'], ...tags.map((t) => [...t])];
}

/** Build an unsigned NIP-42 `kind: 22242` authentication event template. */
export function buildAuthTemplate(
  relayUrl: string,
  challenge: string,
  createdAt = Math.floor(Date.now() / 1000),
): UnsignedEventTemplate {
  const normalized = normalizeRelayUrl(relayUrl) ?? relayUrl;
  return {
    kind: NOSTR_KINDS.AUTH,
    created_at: createdAt,
    tags: [
      ['relay', normalized],
      ['challenge', challenge],
    ],
    content: '',
  };
}

const NOSTR_MENTION_RE = /nostr:(?:npub1|nprofile1)[023456789acdefghjklmnpqrstuvwxyz]+/gi;

/**
 * Extract unique lowercase 64-hex pubkeys referenced via NIP-27 `nostr:npub1...`
 * or `nostr:nprofile1...` URIs in `content` (ignoring fenced code blocks and inline code).
 */
export function extractMentionedPubkeys(content: string): string[] {
  if (!content) return [];
  const stripped = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(NOSTR_MENTION_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const pk = normalizePubkey(match[0]);
    if (pk && !seen.has(pk)) {
      seen.add(pk);
      out.push(pk);
    }
  }
  return out;
}

/** Extract unique lowercase 64-hex pubkeys from `["p", pubkey]` tags in an event. */
export function getPTagPubkeys(tags: readonly string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'p' || typeof tag[1] !== 'string') continue;
    const pk = normalizePubkey(tag[1]);
    if (pk && !seen.has(pk)) {
      seen.add(pk);
      out.push(pk);
    }
  }
  return out;
}

/** Build a NIP-70-protected NIP-7D `kind: 11` forum topic event template. */
export function buildTopicTemplate(input: {
  title: string;
  categorySlug: string;
  content: string;
  mentionedPubkeys?: readonly string[];
  extraTags?: string[][];
  createdAt?: number;
}): UnsignedEventTemplate {
  const title = input.title.trim();
  const slug = input.categorySlug.trim().toLowerCase();
  const baseTags: string[][] = [
    ['-'],
    ['title', title],
    ['t', slug],
    ['client', 'scruple-talk'],
  ];
  const seenPTags = new Set<string>();
  if (input.extraTags) {
    for (const tag of input.extraTags) {
      if (tag.length === 1 && tag[0] === '-') continue;
      if (tag[0] === 'p' && typeof tag[1] === 'string') {
        const pk = normalizePubkey(tag[1]);
        if (pk) {
          if (seenPTags.has(pk)) continue;
          seenPTags.add(pk);
        }
      }
      baseTags.push([...tag]);
    }
  }
  const mentioned = [
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ];
  for (const rawPk of mentioned) {
    const pk = normalizePubkey(rawPk);
    if (pk && !seenPTags.has(pk)) {
      seenPTags.add(pk);
      baseTags.push(['p', pk]);
    }
  }
  return {
    kind: NOSTR_KINDS.FORUM_TOPIC,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: baseTags,
    content: input.content,
  };
}

/** Build a NIP-70-protected NIP-22 `kind: 1111` reply event template. */
export function buildReplyTemplate(input: {
  topicId: string;
  topicAuthorPubkey: string;
  parentId: string;
  parentAuthorPubkey: string;
  parentKind: 11 | 1111;
  categorySlug: string;
  relayUrl: string;
  content: string;
  mentionedPubkeys?: readonly string[];
  extraTags?: string[][];
  createdAt?: number;
}): UnsignedEventTemplate {
  const normalizedRelay = normalizeRelayUrl(input.relayUrl) ?? input.relayUrl;
  const slug = input.categorySlug.trim().toLowerCase();
  const baseTags: string[][] = [
    ['-'],
    ['E', input.topicId, normalizedRelay, input.topicAuthorPubkey],
    ['K', String(NOSTR_KINDS.FORUM_TOPIC)],
    ['P', input.topicAuthorPubkey],
    ['e', input.parentId, normalizedRelay, input.parentAuthorPubkey],
    ['k', String(input.parentKind)],
    ['p', input.parentAuthorPubkey],
    ['t', slug],
    ['client', 'scruple-talk'],
  ];
  const seenPTags = new Set<string>();
  const normParentPk = normalizePubkey(input.parentAuthorPubkey);
  if (normParentPk) seenPTags.add(normParentPk);

  if (input.extraTags) {
    for (const tag of input.extraTags) {
      if (tag.length === 1 && tag[0] === '-') continue;
      if (tag[0] === 'p' && typeof tag[1] === 'string') {
        const pk = normalizePubkey(tag[1]);
        if (pk) {
          if (seenPTags.has(pk)) continue;
          seenPTags.add(pk);
        }
      }
      baseTags.push([...tag]);
    }
  }
  const mentioned = [
    ...(input.mentionedPubkeys ?? []),
    ...extractMentionedPubkeys(input.content),
  ];
  for (const rawPk of mentioned) {
    const pk = normalizePubkey(rawPk);
    if (pk && !seenPTags.has(pk)) {
      seenPTags.add(pk);
      baseTags.push(['p', pk]);
    }
  }
  return {
    kind: NOSTR_KINDS.FORUM_REPLY,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: baseTags,
    content: input.content,
  };
}

/** Build a NIP-70-protected NIP-25 `kind: 7` emoji reaction event template. */
export function buildReactionTemplate(input: {
  targetId: string;
  targetAuthorPubkey: string;
  targetKind: 11 | 1111;
  topicId: string;
  relayUrl: string;
  emoji: string;
  createdAt?: number;
}): UnsignedEventTemplate {
  const normalizedRelay = normalizeRelayUrl(input.relayUrl) ?? input.relayUrl;
  return {
    kind: NOSTR_KINDS.REACTION,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ['-'],
      ['e', input.targetId, normalizedRelay],
      ['p', input.targetAuthorPubkey],
      ['k', String(input.targetKind)],
      ['E', input.topicId, normalizedRelay],
    ],
    content: input.emoji,
  };
}

/** Build a NIP-70-protected NIP-09 `kind: 5` deletion request event template. */
export function buildDeletionTemplate(input: {
  targetIds: string[];
  targetKind?: number;
  reason?: string;
  createdAt?: number;
}): UnsignedEventTemplate {
  const tags: string[][] = [['-']];
  for (const id of input.targetIds) {
    tags.push(['e', id]);
  }
  if (input.targetKind !== undefined) {
    tags.push(['k', String(input.targetKind)]);
  }
  return {
    kind: NOSTR_KINDS.DELETION,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: input.reason ?? '',
  };
}

export interface ParsedTopic {
  id: string;
  pubkey: string;
  createdAt: number;
  title: string;
  categorySlug: string;
  content: string;
  event: NostrEvent;
}

export interface ParsedReply {
  id: string;
  pubkey: string;
  createdAt: number;
  topicId: string;
  topicAuthorPubkey: string | null;
  parentId: string;
  parentKind: number;
  parentAuthorPubkey: string | null;
  categorySlug: string | null;
  content: string;
  event: NostrEvent;
}

export interface ParsedReaction {
  id: string;
  pubkey: string;
  createdAt: number;
  targetId: string;
  topicId: string | null;
  emoji: string;
  event: NostrEvent;
}

function getTagValue(tags: string[][], name: string): string | null {
  const found = tags.find((t) => t[0] === name && typeof t[1] === 'string' && t[1].length > 0);
  return found ? found[1] : null;
}

export function parseTopicEvent(event: NostrEvent): ParsedTopic | null {
  if (event.kind !== NOSTR_KINDS.FORUM_TOPIC) return null;
  const title = getTagValue(event.tags, 'title') ?? 'Untitled Topic';
  const categorySlug = (getTagValue(event.tags, 't') ?? 'general-discussion').toLowerCase();
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    title,
    categorySlug,
    content: event.content,
    event,
  };
}

export function parseReplyEvent(event: NostrEvent): ParsedReply | null {
  if (event.kind !== NOSTR_KINDS.FORUM_REPLY) return null;
  const topicId = getTagValue(event.tags, 'E') ?? getTagValue(event.tags, 'e');
  if (!topicId) return null;
  const parentId = getTagValue(event.tags, 'e') ?? topicId;
  const parentKindRaw = getTagValue(event.tags, 'k');
  const parentKind = parentKindRaw ? Number.parseInt(parentKindRaw, 10) : NOSTR_KINDS.FORUM_TOPIC;
  const topicAuthorPubkey = getTagValue(event.tags, 'P');
  const parentAuthorPubkey = getTagValue(event.tags, 'p') ?? topicAuthorPubkey;
  const categorySlug = getTagValue(event.tags, 't')?.toLowerCase() ?? null;
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    topicId,
    topicAuthorPubkey,
    parentId,
    parentKind: Number.isNaN(parentKind) ? NOSTR_KINDS.FORUM_TOPIC : parentKind,
    parentAuthorPubkey,
    categorySlug,
    content: event.content,
    event,
  };
}

export function parseReactionEvent(event: NostrEvent): ParsedReaction | null {
  if (event.kind !== NOSTR_KINDS.REACTION) return null;
  const targetId = getTagValue(event.tags, 'e');
  if (!targetId) return null;
  const topicId = getTagValue(event.tags, 'E');
  const rawEmoji = event.content.trim();
  const emoji = !rawEmoji || rawEmoji === '+' ? '👍' : rawEmoji;
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    targetId,
    topicId,
    emoji,
    event,
  };
}
