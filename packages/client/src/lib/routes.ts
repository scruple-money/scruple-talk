export type RouteMatch =
  | { view: 'index' }
  | { view: 'latest' }
  | { view: 'leaderboards' }
  | { view: 'nostr'; tab: 'overview' | 'feed' | 'directory' | 'tips' | 'relays' }
  | { view: 'nostr-thread'; eventId: string }
  | { view: 'nostr-profile'; pubkeyParam: string }
  | { view: 'access' }
  | { view: 'trade'; orderId?: string; tradeId?: string; tab?: 'book' | 'my-trades' | 'recent' }
  | { view: 'category'; slug: string }
  | { view: 'topic'; topicId: string; targetPostId?: string }
  | { view: 'profile'; pubkeyParam: string }
  | { view: 'messages'; peerPubkeyParam?: string }
  | { view: 'chat'; groupId?: string; inviteCode?: string }
  | { view: 'admin' };

export interface NavigateOptions {
  replace?: boolean;
}

const HEX_EVENT_ID_RE = /^[0-9a-f]{64}$/i;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extracts a target forum message ID from a URL hash fragment.
 * Supports `#post-<id>` (matching `<article id="post-<id>">`) and bare 64-char
 * hex event IDs (`#<eventId>`), while ignoring unrelated page anchors such as
 * `#main-content`.
 */
export function parsePostHash(rawHash: string): string | undefined {
  const hash = rawHash.replace(/^#/, '').trim();
  if (!hash) return undefined;

  if (hash.startsWith('post-')) {
    const rest = safeDecode(hash.slice('post-'.length)).trim();
    return rest || undefined;
  }

  const decoded = safeDecode(hash).trim();
  if (HEX_EVENT_ID_RE.test(decoded)) {
    return decoded.toLowerCase();
  }

  return undefined;
}

/**
 * Builds the canonical in-app path for a forum topic or an individual message
 * inside that topic. When `postId` is omitted or equals `topicId` (the OP),
 * returns `/t/<topicId>`; otherwise returns `/t/<topicId>/<postId>`.
 */
export function buildTopicPostPath(topicId: string, postId?: string | null): string {
  const encodedTopic = encodeURIComponent(topicId);
  if (!postId || postId === topicId) {
    return `/t/${encodedTopic}`;
  }
  return `/t/${encodedTopic}/${encodeURIComponent(postId)}`;
}

/**
 * Builds a shareable absolute URL for a forum topic or individual message.
 */
export function buildTopicPostUrl(
  topicId: string,
  postId?: string | null,
  origin?: string,
): string {
  const path = buildTopicPostPath(topicId, postId);
  const resolvedOrigin =
    origin ?? (typeof window !== 'undefined' && window.location ? window.location.origin : '');
  return resolvedOrigin ? `${resolvedOrigin.replace(/\/+$/, '')}${path}` : path;
}

export function readCurrentLocation(): string {
  if (typeof window === 'undefined') return '/';
  const { hostname, pathname, search, hash } = window.location;
  if (hash === '#pay' || hash === '#/access') {
    return '/access';
  }
  if ((pathname === '/' || pathname === '') && hostname.toLowerCase().startsWith('nostr.')) {
    return '/nostr';
  }
  return `${pathname || '/'}${search || ''}${hash || ''}`;
}

export function matchRoute(locationStr: string): RouteMatch {
  const trimmed = (locationStr || '/').trim();
  const hashIdx = trimmed.indexOf('#');
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const queryIdx = withoutHash.indexOf('?');
  const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const rawQuery = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : '';

  if (rawHash === 'pay' || rawHash === '/access') {
    return { view: 'access' };
  }

  const clean = rawPath.replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '/forums') return { view: 'index' };
  if (clean === '/latest') return { view: 'latest' };
  if (clean === '/leaderboards' || clean === '/leaderboard') return { view: 'leaderboards' };
  if (clean === '/nostr') return { view: 'nostr', tab: 'overview' };
  if (clean === '/nostr/feed') return { view: 'nostr', tab: 'feed' };
  if (clean === '/nostr/directory') return { view: 'nostr', tab: 'directory' };
  if (clean === '/nostr/tips') return { view: 'nostr', tab: 'tips' };
  if (clean === '/nostr/relays') return { view: 'nostr', tab: 'relays' };
  const nostrThreadMatch = clean.match(/^\/nostr\/thread\/([^/]+)$/);
  if (nostrThreadMatch) {
    return { view: 'nostr-thread', eventId: safeDecode(nostrThreadMatch[1]) };
  }
  const nostrProfileMatch = clean.match(/^\/nostr\/(?:u|p)\/([^/]+)$/);
  if (nostrProfileMatch) {
    return { view: 'nostr-profile', pubkeyParam: safeDecode(nostrProfileMatch[1]) };
  }
  if (clean === '/access' || clean === '/pay') return { view: 'access' };
  if (clean === '/admin' || clean.startsWith('/admin/')) return { view: 'admin' };

  if (clean === '/trade' || clean.startsWith('/trade/')) {
    const params = new URLSearchParams(rawQuery);
    const tabRaw = params.get('tab');
    const tab =
      tabRaw === 'book' || tabRaw === 'my-trades' || tabRaw === 'recent' ? tabRaw : undefined;
    const tradeIdParam = params.get('trade')?.trim() || undefined;
    const orderQueryParam = params.get('order')?.trim() || undefined;
    const orderMatch = clean.match(/^\/trade\/([^/]+)$/);
    const orderId = orderMatch ? safeDecode(orderMatch[1]) : orderQueryParam;
    return {
      view: 'trade',
      ...(orderId ? { orderId } : {}),
      ...(tradeIdParam ? { tradeId: tradeIdParam } : {}),
      ...(tab ? { tab } : {}),
    };
  }

  const catMatch = clean.match(/^\/(?:c|forum)\/([^/]+)$/);
  if (catMatch) {
    return { view: 'category', slug: safeDecode(catMatch[1]) };
  }

  const topicPostMatch = clean.match(/^\/(?:t|topic)\/([^/]+)\/([^/]+)$/);
  if (topicPostMatch) {
    return {
      view: 'topic',
      topicId: safeDecode(topicPostMatch[1]),
      targetPostId: safeDecode(topicPostMatch[2]),
    };
  }

  const topicMatch = clean.match(/^\/(?:t|topic)\/([^/]+)$/);
  if (topicMatch) {
    const topicId = safeDecode(topicMatch[1]);
    const targetPostId = parsePostHash(rawHash);
    return targetPostId ? { view: 'topic', topicId, targetPostId } : { view: 'topic', topicId };
  }

  const profileMatch = clean.match(/^\/(?:u|p|people)\/([^/]+)$/);
  if (profileMatch) {
    return { view: 'profile', pubkeyParam: safeDecode(profileMatch[1]) };
  }

  if (clean === '/messages') {
    return { view: 'messages' };
  }

  const dmMatch = clean.match(/^\/messages\/([^/]+)$/);
  if (dmMatch) {
    return { view: 'messages', peerPubkeyParam: safeDecode(dmMatch[1]) };
  }

  if (clean === '/chat' || clean === '/chatrooms') {
    const params = new URLSearchParams(rawQuery);
    const inviteCode = params.get('invite')?.trim() || undefined;
    return inviteCode ? { view: 'chat', inviteCode } : { view: 'chat' };
  }

  const chatGroupMatch = clean.match(/^\/(?:chat|chatrooms)\/([^/]+)$/);
  if (chatGroupMatch) {
    const groupId = safeDecode(chatGroupMatch[1]);
    const params = new URLSearchParams(rawQuery);
    const inviteCode = params.get('invite')?.trim() || undefined;
    return inviteCode
      ? { view: 'chat', groupId, inviteCode }
      : { view: 'chat', groupId };
  }

  return { view: 'index' };
}

export interface ForumPostLinkRef {
  url: string;
  path: string;
  topicId: string;
  targetPostId?: string;
}

export interface ForumLinkParseOptions {
  currentOrigin?: string;
  relayUrl?: string;
}

function normalizeHostname(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedForumHost(hostname: string, options?: ForumLinkParseOptions): boolean {
  const host = hostname.toLowerCase();
  if (host === 'talk.scruple.money' || host.endsWith('.scruple.money')) {
    return true;
  }

  const currentOrigin =
    options?.currentOrigin ??
    (typeof window !== 'undefined' && window.location ? window.location.origin : '');
  const currentHost = normalizeHostname(currentOrigin);
  if (currentHost && host === currentHost) {
    return true;
  }

  const relayHost = normalizeHostname(options?.relayUrl);
  if (relayHost) {
    if (host === relayHost) return true;
    if (relayHost.startsWith('relay.') && host === relayHost.slice('relay.'.length)) {
      return true;
    }
  }

  return false;
}

/**
 * Parses an HTTP(S) URL pointing to a forum topic or individual message on this
 * Scruple Talk instance (supporting `/t/<topicId>`, `/t/<topicId>/<postId>`,
 * `/topic/...`, `#post-<postId>`, and `#<eventId>`). Returns `null` for external
 * sites or non-post routes.
 */
export function parseForumPostLink(
  rawUrl: string,
  options?: ForumLinkParseOptions,
): ForumPostLinkRef | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (!isAllowedForumHost(parsed.hostname, options)) {
    return null;
  }

  const route = matchRoute(`${parsed.pathname}${parsed.hash}`);
  if (route.view !== 'topic') return null;

  const topicId = route.topicId.trim().toLowerCase();
  if (!HEX_EVENT_ID_RE.test(topicId)) return null;

  const targetPostId = route.targetPostId?.trim().toLowerCase();
  if (targetPostId && !HEX_EVENT_ID_RE.test(targetPostId)) return null;

  const normalizedTarget =
    targetPostId && targetPostId !== topicId ? targetPostId : undefined;

  return {
    url: rawUrl,
    path: buildTopicPostPath(topicId, normalizedTarget),
    topicId,
    ...(normalizedTarget ? { targetPostId: normalizedTarget } : {}),
  };
}

