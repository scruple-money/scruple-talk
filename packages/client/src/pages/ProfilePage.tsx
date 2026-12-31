import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatGrains,
  formatXslFromGrains,
  NOSTR_KINDS,
  normalizePubkey,
  pubkeyToNpub,
  SCRUPLE_SYMBOL,
  truncateNpub,
  type NostrProfileDetailDTO,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { AuthorName } from '../components/AuthorName';
import { ProfileAbout } from '../components/ProfileAbout';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { ChainIcon, TraderBadge, TraderStatsStrip } from '../components/TraderBadge';
import { formatRailLabel } from '../components/TradeOrderModal';
import {
  copyToClipboard,
  formatCount,
  formatExactTimestamp,
  formatRelativeTime,
} from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { fetchNostrProfileDetail } from '../lib/nostr-api';
import { buildTopicPostPath } from '../lib/routes';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useForum } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useOptionalTrade } from '../state/TradeContext';
import { useProfile } from '../state/useProfile';

interface ProfilePageProps {
  pubkeyParam: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

interface PostRow {
  id: string;
  kind: 'topic' | 'reply';
  createdAt: number;
  title: string;
  excerpt: string;
  topicId: string;
  categorySlug: string | null;
}

interface ReactionRow {
  id: string;
  emoji: string;
  createdAt: number;
  title: string;
  excerpt: string;
  topicId: string | null;
  targetPostId: string | null;
  targetAuthorPubkey: string | null;
}

const MAX_TARGET_IDS_PER_REQ = 500;
const PROFILE_TARGETS_DEBOUNCE_MS = 60;

export interface CollectMissingProfileTargetIdsInput {
  pubkey: string | null;
  myReactions: readonly ParsedReaction[];
  myReplies: readonly ParsedReply[];
  topicsById: ReadonlyMap<string, ParsedTopic>;
  repliesById: ReadonlyMap<string, ParsedReply>;
  alreadyRequestedIds?: ReadonlySet<string>;
  maxIds?: number;
}

/**
 * Pure helper selecting missing target event IDs and parent topic IDs needed to
 * render links/titles on a user's profile page, excluding already-loaded and
 * already-requested IDs.
 */
export function collectMissingProfileTargetIds({
  pubkey,
  myReactions,
  myReplies,
  topicsById,
  repliesById,
  alreadyRequestedIds,
  maxIds = MAX_TARGET_IDS_PER_REQ,
}: CollectMissingProfileTargetIdsInput): string[] {
  if (!pubkey) return [];
  const ids: string[] = [];
  const seen = new Set<string>();

  const addIfMissing = (id: string | null | undefined, isLoaded: boolean): boolean => {
    if (!id || isLoaded || seen.has(id) || alreadyRequestedIds?.has(id)) {
      return false;
    }
    seen.add(id);
    ids.push(id);
    return ids.length >= maxIds;
  };

  for (const r of myReactions) {
    const targetReply = repliesById.get(r.targetId);
    if (addIfMissing(r.targetId, topicsById.has(r.targetId) || Boolean(targetReply))) {
      break;
    }
    if (r.topicId && addIfMissing(r.topicId, topicsById.has(r.topicId))) {
      break;
    }
    if (targetReply && addIfMissing(targetReply.topicId, topicsById.has(targetReply.topicId))) {
      break;
    }
  }

  if (ids.length < maxIds) {
    for (const reply of myReplies) {
      if (addIfMissing(reply.topicId, topicsById.has(reply.topicId))) {
        break;
      }
    }
  }

  ids.sort();
  return ids;
}

export const ProfilePage: React.FC<ProfilePageProps> = ({
  pubkeyParam,
  onNavigate,
  onOpenAuth,
}) => {
  const pubkey = useMemo(() => normalizePubkey(pubkeyParam), [pubkeyParam]);
  const { pubkey: viewerPubkey } = useAuth();
  const { config } = useConfig();
  const { isWhitelistedConnected, subscribe } = useRelay();
  const { topics, topicsById, repliesById, reactionsByAuthorPubkey, ingestEvent } = useForum();
  const trade = useOptionalTrade();

  const traderStats = useMemo(
    () => (pubkey && trade ? trade.getTraderStats(pubkey) : null),
    [pubkey, trade],
  );
  const openUserOrders = useMemo(
    () =>
      pubkey && trade
        ? trade.getOrdersByPubkey(pubkey).filter((o) => o.status === 'open')
        : [],
    [pubkey, trade],
  );

  const [profileLoading, setProfileLoading] = useState(true);

  const profile = useProfile(pubkey);
  const [copiedNpub, setCopiedNpub] = useState(false);
  const [nostrDetail, setNostrDetail] = useState<NostrProfileDetailDTO | null>(null);

  useEffect(() => {
    if (!pubkey || !isWhitelistedConnected) {
      setNostrDetail(null);
      return;
    }
    let cancelled = false;
    fetchNostrProfileDetail(pubkey, { viewerPubkey })
      .then((data) => {
        if (!cancelled) setNostrDetail(data);
      })
      .catch(() => {
        if (!cancelled) setNostrDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pubkey, isWhitelistedConnected, viewerPubkey]);

  const topicsByIdRef = useRef(topicsById);
  topicsByIdRef.current = topicsById;
  const repliesByIdRef = useRef(repliesById);
  repliesByIdRef.current = repliesById;

  const requestedTargetIdsRef = useRef<Set<string>>(new Set());
  const activeTargetUnsubsRef = useRef<Set<() => void>>(new Set());
  const targetReqSeqRef = useRef(0);

  // Reset requested target tracking and close in-flight target fetches when the viewed
  // profile or relay connection changes (or on unmount).
  useEffect(() => {
    requestedTargetIdsRef.current.clear();
    return () => {
      for (const unsub of activeTargetUnsubsRef.current) {
        unsub();
      }
      activeTargetUnsubsRef.current.clear();
      requestedTargetIdsRef.current.clear();
    };
  }, [pubkey, isWhitelistedConnected]);

  // Fetch everything this author has published on the exclusive relay (topics, replies,
  // reactions given, and deletions), independent of ForumContext's global index filters.
  useEffect(() => {
    if (!isWhitelistedConnected || !pubkey) {
      setProfileLoading(false);
      return;
    }
    setProfileLoading(true);
    const unsub = subscribe(
      `profile-${pubkey.slice(0, 16)}`,
      [
        { kinds: [NOSTR_KINDS.FORUM_TOPIC], authors: [pubkey], limit: 500 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], authors: [pubkey], limit: 500 },
        { kinds: [NOSTR_KINDS.REACTION], authors: [pubkey], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], authors: [pubkey], limit: 500 },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => setProfileLoading(false),
        onClosed: () => setProfileLoading(false),
      },
    );
    return () => unsub();
  }, [isWhitelistedConnected, pubkey, subscribe, ingestEvent]);

  const myTopics = useMemo(
    () => topics.filter((t) => t.pubkey === pubkey),
    [topics, pubkey],
  );
  const myReplies = useMemo(
    () => Array.from(repliesById.values()).filter((r) => r.pubkey === pubkey),
    [repliesById, pubkey],
  );
  const myReactions = useMemo(
    () => (pubkey ? reactionsByAuthorPubkey.get(pubkey) ?? [] : []),
    [reactionsByAuthorPubkey, pubkey],
  );

  // Reaction targets and parent topics outside the forum-index window are fetched once
  // per missing ID in a one-shot subscription that closes cleanly on EOSE.
  useEffect(() => {
    if (!isWhitelistedConnected || !pubkey || profileLoading) return;

    const toRequest = collectMissingProfileTargetIds({
      pubkey,
      myReactions,
      myReplies,
      topicsById,
      repliesById,
      alreadyRequestedIds: requestedTargetIdsRef.current,
      maxIds: MAX_TARGET_IDS_PER_REQ,
    });
    if (toRequest.length === 0) return;

    const timer = setTimeout(() => {
      const freshIds = toRequest.filter(
        (id) =>
          !requestedTargetIdsRef.current.has(id) &&
          !topicsByIdRef.current.has(id) &&
          !repliesByIdRef.current.has(id),
      );
      if (freshIds.length === 0) return;

      for (const id of freshIds) {
        requestedTargetIdsRef.current.add(id);
      }

      const subId = `profile-targets-${pubkey.slice(0, 12)}-${++targetReqSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const closeSub = () => {
        finished = true;
        if (unsub) {
          activeTargetUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
      };

      unsub = subscribe(subId, [{ ids: freshIds }], {
        onEvent: (ev) => ingestEvent(ev),
        onEose: closeSub,
        onClosed: closeSub,
      });

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activeTargetUnsubsRef.current.add(unsub);
      }
    }, PROFILE_TARGETS_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [
    isWhitelistedConnected,
    pubkey,
    profileLoading,
    myReactions,
    myReplies,
    topicsById,
    repliesById,
    subscribe,
    ingestEvent,
  ]);

  const catNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of config.categories) map.set(c.slug, c.name);
    return map;
  }, [config.categories]);

  const postRows = useMemo<PostRow[]>(() => {
    const rows: PostRow[] = [];
    for (const t of myTopics) {
      rows.push({
        id: t.id,
        kind: 'topic',
        createdAt: t.createdAt,
        title: t.title,
        excerpt: t.content.replace(/\s+/g, ' ').trim().slice(0, 140),
        topicId: t.id,
        categorySlug: t.categorySlug,
      });
    }
    for (const r of myReplies) {
      const parentTopic = topicsById.get(r.topicId);
      rows.push({
        id: r.id,
        kind: 'reply',
        createdAt: r.createdAt,
        title: parentTopic ? `Re: ${parentTopic.title}` : 'Re: (topic unavailable)',
        excerpt: r.content.replace(/\s+/g, ' ').trim().slice(0, 140),
        topicId: r.topicId,
        categorySlug: r.categorySlug ?? parentTopic?.categorySlug ?? null,
      });
    }
    rows.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return rows;
  }, [myTopics, myReplies, topicsById]);

  const reactionRows = useMemo<ReactionRow[]>(() => {
    return myReactions.map((r) => {
      const targetTopic = topicsById.get(r.targetId);
      const targetReply = repliesById.get(r.targetId);
      if (targetTopic) {
        return {
          id: r.id,
          emoji: r.emoji,
          createdAt: r.createdAt,
          title: targetTopic.title,
          excerpt: targetTopic.content.replace(/\s+/g, ' ').trim().slice(0, 140),
          topicId: targetTopic.id,
          targetPostId: null,
          targetAuthorPubkey: targetTopic.pubkey,
        };
      }
      if (targetReply) {
        const parentTopic = topicsById.get(targetReply.topicId);
        return {
          id: r.id,
          emoji: r.emoji,
          createdAt: r.createdAt,
          title: parentTopic ? `Re: ${parentTopic.title}` : 'a reply',
          excerpt: targetReply.content.replace(/\s+/g, ' ').trim().slice(0, 140),
          topicId: targetReply.topicId,
          targetPostId: targetReply.id,
          targetAuthorPubkey: targetReply.pubkey,
        };
      }
      return {
        id: r.id,
        emoji: r.emoji,
        createdAt: r.createdAt,
        title: 'a deleted or unavailable post',
        excerpt: '',
        topicId: r.topicId,
        targetPostId: r.topicId && r.targetId !== r.topicId ? r.targetId : null,
        targetAuthorPubkey: null,
      };
    });
  }, [myReactions, topicsById, repliesById]);

  if (!pubkey) {
    return (
      <div className="container page-section">
        <div className="panel-elevated" style={{ padding: '2.2rem', textAlign: 'center' }}>
          <h1 className="display" style={{ fontSize: '2.1rem', marginBottom: '0.65rem' }}>
            Profile not found
          </h1>
          <p style={{ color: 'var(--ink-2)', marginBottom: '1.25rem' }}>
            <code className="inline-code">{pubkeyParam.slice(0, 64)}</code> is not a valid Nostr
            public key.
          </p>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('/')}>
            ← BACK TO FORUMS
          </button>
        </div>
      </div>
    );
  }

  if (!isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="this profile"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  const displayName = getDisplayName(pubkey, profile);
  const canDirectMessage = Boolean(viewerPubkey) && viewerPubkey !== pubkey;
  const npub = (() => {
    try {
      return pubkeyToNpub(pubkey);
    } catch {
      return pubkey;
    }
  })();

  const handleCopyNpub = async () => {
    const ok = await copyToClipboard(npub);
    if (ok) {
      setCopiedNpub(true);
      setTimeout(() => setCopiedNpub(false), 1500);
    }
  };

  return (
    <div className="container page-section profile-page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('/');
          }}
        >
          FORUMS
        </a>
        <span className="sep">/</span>
        <span>PROFILE</span>
      </nav>

      {/* Profile Masthead */}
      <header className="profile-masthead panel-elevated">
        <div className="profile-identity">
          <Avatar pubkey={pubkey} profile={profile} size={108} />
          <div>
            <h1 className="profile-h1">{displayName}</h1>
            <div className="profile-handle">
              {profile?.nip05 && <span className="post-author-nip05">✓ {profile.nip05}</span>}
              <span>{truncateNpub(npub, 14, 8)}</span>
              <button
                type="button"
                className="copy-mini-btn"
                onClick={() => void handleCopyNpub()}
                title="Copy npub"
              >
                {copiedNpub ? '[COPIED ✓]' : '[COPY NPUB]'}
              </button>
            </div>
            {traderStats &&
              (traderStats.verifiedTradesCount > 0 || traderStats.openDisputesCount > 0) && (
                <div style={{ marginTop: '0.5rem' }}>
                  <TraderBadge pubkey={pubkey} stats={traderStats} />
                </div>
              )}
            {nostrDetail?.tipConfig && (
              <div style={{ marginTop: '0.5rem', display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="badge badge-olive">
                  <span className="glyph">{SCRUPLE_SYMBOL}</span> SCRUPLE TIPS ENABLED ({nostrDetail.tipConfig.source})
                </span>
                {nostrDetail.stats.receivedGrains > 0 && (
                  <span className="badge badge-rust mono tabular">
                    {formatGrains(nostrDetail.stats.receivedGrains).toUpperCase()} RECEIVED
                  </span>
                )}
                <a
                  href={`/nostr/u/${npub}`}
                  className="mono-micro"
                  style={{ color: 'var(--rust)' }}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate(`/nostr/u/${npub}`);
                  }}
                >
                  PUBLIC NOSTR LEDGER →
                </a>
              </div>
            )}
            {profile?.about && (
              <ProfileAbout about={profile.about} resetKey={pubkey} onNavigate={onNavigate} />
            )}
          </div>
        </div>
        <div className="profile-masthead-aside">
          <ul className="profile-stats">
            <li>
              <strong>{myTopics.length}</strong> {myTopics.length === 1 ? 'TOPIC' : 'TOPICS'}
            </li>
            <li>
              <strong>{myReplies.length}</strong> {myReplies.length === 1 ? 'REPLY' : 'REPLIES'}
            </li>
            <li>
              <strong>{myReactions.length}</strong> REACTIONS GIVEN
            </li>
          </ul>
          {canDirectMessage && (
            <div className="profile-masthead-actions">
              <a
                href={`/messages/${pubkey}`}
                className="btn btn-sm profile-dm-btn"
                data-testid="profile-dm-button"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate(`/messages/${pubkey}`);
                }}
              >
                SEND PRIVATE MESSAGE →
              </a>
            </div>
          )}
        </div>
      </header>

      {profileLoading && postRows.length === 0 && reactionRows.length === 0 ? (
        <div style={{ padding: '2.5rem', textAlign: 'center' }}>
          <span className="mono-label muted">LOADING PROFILE FROM EXCLUSIVE RELAY…</span>
        </div>
      ) : (
        <>
          {/* Posts Section */}
          <div className="sec-head" style={{ marginTop: '1.75rem' }}>
            <div className="sec-head-left">
              <span className="sec-index">01 / POSTS ({postRows.length})</span>
              <h2 className="sec-title">
                Filed <em>writings</em>
              </h2>
            </div>
          </div>
          {postRows.length === 0 ? (
            <div className="panel profile-empty">No topics or replies filed on this ledger yet.</div>
          ) : (
            <div className="profile-list">
              {postRows.map((row) => {
                const rowHref = buildTopicPostPath(
                  row.topicId,
                  row.kind === 'reply' ? row.id : undefined,
                );
                return (
                  <a
                    key={row.id}
                    href={rowHref}
                    className="profile-item"
                    onClick={(e) => {
                      e.preventDefault();
                      onNavigate(rowHref);
                    }}
                  >
                    <div className="profile-item-head">
                      <span
                        className={`badge ${row.kind === 'topic' ? 'badge-rust' : 'badge-neutral'}`}
                      >
                        {row.kind === 'topic' ? 'TOPIC' : 'REPLY'}
                      </span>
                      {row.categorySlug && (
                        <span className="badge badge-neutral">
                          {(catNameBySlug.get(row.categorySlug) ?? row.categorySlug).toUpperCase()}
                        </span>
                      )}
                      <time
                        className="profile-item-time"
                        title={formatExactTimestamp(row.createdAt)}
                      >
                        {formatRelativeTime(row.createdAt)}
                      </time>
                    </div>
                    <div className="profile-item-title">{row.title}</div>
                    {row.excerpt && <div className="profile-item-excerpt">{row.excerpt}</div>}
                  </a>
                );
              })}
            </div>
          )}

          {/* Reactions Section */}
          <div className="sec-head" style={{ marginTop: '2rem' }}>
            <div className="sec-head-left">
              <span className="sec-index">02 / REACTIONS ({reactionRows.length})</span>
              <h2 className="sec-title">
                Posts they <em>reacted to</em>
              </h2>
            </div>
          </div>
          {reactionRows.length === 0 ? (
            <div className="panel profile-empty">
              {profileLoading
                ? 'SYNCING REACTIONS…'
                : `${displayName} has not reacted to any posts yet.`}
            </div>
          ) : (
            <div className="profile-list">
              {reactionRows.map((row) => {
                const rowHref = row.topicId
                  ? buildTopicPostPath(row.topicId, row.targetPostId)
                  : null;
                return (
                  <a
                    key={row.id}
                    href={rowHref ?? '#'}
                    className="profile-item"
                    onClick={(e) => {
                      e.preventDefault();
                      if (rowHref) onNavigate(rowHref);
                    }}
                  >
                    <div className="profile-item-head">
                      <span className="profile-reaction-emoji" aria-hidden="true">
                        {row.emoji}
                      </span>
                      {row.targetAuthorPubkey && (
                        <span className="profile-item-who">
                          on a post by{' '}
                          <AuthorName
                            pubkey={row.targetAuthorPubkey}
                            showCount={false}
                            onNavigate={onNavigate}
                          />
                        </span>
                      )}
                      <time
                        className="profile-item-time"
                        title={formatExactTimestamp(row.createdAt)}
                      >
                        {formatRelativeTime(row.createdAt)}
                      </time>
                    </div>
                    <div className="profile-item-title">{row.title}</div>
                    {row.excerpt && <div className="profile-item-excerpt">{row.excerpt}</div>}
                  </a>
                );
              })}
            </div>
          )}

          {/* Trading & Reviews Section (Privacy-safe: counts & reviews ONLY — NO volume!) */}
          {traderStats && (
            <section data-testid="profile-trading-section">
              <div className="sec-head" style={{ marginTop: '2rem' }}>
                <div className="sec-head-left">
                  <span className="sec-index">
                    03 / TRADING &amp; REVIEWS ({traderStats.reviewsReceived.length})
                  </span>
                  <h2 className="sec-title">
                    P2P <em>reputation</em>
                  </h2>
                </div>
                <a
                  href="/trade"
                  className="btn btn-xs btn-subtle"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate('/trade');
                  }}
                >
                  OPEN ORDERBOOK →
                </a>
              </div>

              <TraderStatsStrip stats={traderStats} />

              {openUserOrders.length > 0 && (
                <div style={{ marginBottom: '1.25rem' }}>
                  <div className="mono-label muted" style={{ marginBottom: '0.55rem' }}>
                    ACTIVE OPEN ORDERS ({openUserOrders.length})
                  </div>
                  <div className="profile-list">
                    {openUserOrders.map((order) => (
                      <a
                        key={`${order.pubkey}:${order.orderId}`}
                        href={`/trade/${encodeURIComponent(order.orderId)}`}
                        className="profile-item"
                        onClick={(e) => {
                          e.preventDefault();
                          onNavigate(`/trade/${encodeURIComponent(order.orderId)}`);
                        }}
                      >
                        <div className="profile-item-head">
                          <span
                            className={`trade-side-badge ${
                              order.side === 'buy' ? 'trade-side-buy' : 'trade-side-sell'
                            }`}
                          >
                            {order.side === 'buy'
                              ? `BUY ${SCRUPLE_SYMBOL}`
                              : `SELL ${SCRUPLE_SYMBOL}`}
                          </span>
                          <span className="mono tabular" style={{ fontWeight: 700 }}>
                            {formatCount(order.satsPerXsl)} sats/
                            <span className="glyph">{SCRUPLE_SYMBOL}</span>
                          </span>
                          <span className="mono tabular muted">
                            {formatXslFromGrains(order.minGrains)}–
                            {formatXslFromGrains(order.maxGrains)}{' '}
                            <span className="glyph">{SCRUPLE_SYMBOL}</span>
                          </span>
                          <time className="profile-item-time">
                            {formatRelativeTime(order.createdAt)}
                          </time>
                        </div>
                        <div className="trade-rail-list">
                          {order.btcRails.map((r) => (
                            <span key={r} className="trade-rail-chip btc">
                              {formatRailLabel(r)}
                            </span>
                          ))}
                          {order.xslRails.map((r) => (
                            <span key={r} className="trade-rail-chip xsl">
                              {formatRailLabel(r)}
                            </span>
                          ))}
                        </div>
                        {order.notes && <div className="profile-item-excerpt">{order.notes}</div>}
                      </a>
                    ))}
                  </div>
                </div>
              )}

              <div className="mono-label muted" style={{ marginBottom: '0.55rem' }}>
                SIGNED REVIEWS RECEIVED ({traderStats.reviewsReceived.length})
              </div>
              {traderStats.reviewsReceived.length === 0 ? (
                <div className="panel profile-empty">
                  No signed P2P trade reviews recorded for {displayName} yet.
                </div>
              ) : (
                <div className="profile-list">
                  {traderStats.reviewsReceived.map((entry) => {
                    const { review, verifiedTrade, chainVerified } = entry;
                    return (
                      <div key={review.id} className="profile-review-item">
                        <div className="profile-item-head">
                          {review.kindType === 'dispute' ? (
                            <span className="badge badge-rust">DISPUTE</span>
                          ) : (
                            <span
                              className={`badge ${
                                review.rating === 'positive'
                                  ? 'badge-olive'
                                  : review.rating === 'neutral'
                                    ? 'badge-gold'
                                    : 'badge-rust'
                              }`}
                            >
                              {review.rating.toUpperCase()}
                            </span>
                          )}
                          {chainVerified ? (
                            <span className="badge badge-olive">
                              <ChainIcon size={11} /> CHAIN-VERIFIED
                            </span>
                          ) : verifiedTrade ? (
                            <span className="badge badge-olive">✓ VERIFIED TRADE</span>
                          ) : (
                            <span className="badge badge-neutral">UNVERIFIED</span>
                          )}
                          <span className="profile-item-who">
                            by{' '}
                            <AuthorName
                              pubkey={review.pubkey}
                              showCount={false}
                              onNavigate={onNavigate}
                            />
                          </span>
                          <time
                            className="profile-item-time"
                            title={formatExactTimestamp(review.createdAt)}
                          >
                            {formatRelativeTime(review.createdAt)}
                          </time>
                        </div>

                        {review.tags.length > 0 && (
                          <div className="trade-rail-list" style={{ marginTop: '0.35rem' }}>
                            {review.tags.map((tag) => (
                              <span key={tag} className="trade-rail-chip">
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}

                        {review.content && (
                          <div className="profile-review-text">{review.content}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
};
