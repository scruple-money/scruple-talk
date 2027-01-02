import React, { useEffect, useMemo, useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { ProfileLink, profilePath } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { ChainIcon } from '../components/TraderBadge';
import { fetchLeaderboard } from '../lib/analytics-client';
import { formatCount, formatExactTimestamp } from '../lib/format';
import {
  formatMemberAge,
  sortLeaderboardEntries,
  type LeaderboardEntry,
  type LeaderboardSort,
} from '../lib/leaderboard';
import { getDisplayName } from '../lib/profile-pool';
import type { TraderStats } from '../lib/trade-reputation';
import { useAuth } from '../state/AuthContext';
import { useRelay } from '../state/RelayContext';
import { useOptionalTrade } from '../state/TradeContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

interface LeaderboardPageProps {
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

const MOBILE_MEDIA_QUERY = '(max-width: 760px)';

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    setIsMobile(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  return isMobile;
}

function formatLedgerDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

const LeaderboardTableRow: React.FC<{
  entry: LeaderboardEntry;
  rank: number;
  sortBy: LeaderboardSort;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, sortBy, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;

  return (
    <tr
      className="topic-row lb-row"
      data-testid="leaderboard-row"
      data-pubkey={entry.pubkey}
      data-rank={rank}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <td className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
        {rankLabel}
      </td>
      <td>
        <div className="topic-author-cell">
          <ProfileLink
            pubkey={entry.pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${displayName}'s profile`}
          >
            <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
          </ProfileLink>
          <div className="lb-member-meta">
            <div className="author-name">
              <ProfileLink
                pubkey={entry.pubkey}
                onNavigate={onNavigate}
                className="author-link lb-member-name"
                title={`View ${displayName}'s profile`}
              >
                {displayName}
              </ProfileLink>
            </div>
            <div className="author-sub">
              {profile?.nip05 ? (
                <span style={{ color: 'var(--olive)' }}>✓ {profile.nip05}</span>
              ) : (
                <span>{truncateNpub(entry.pubkey, 10, 6)}</span>
              )}
            </div>
          </div>
        </div>
      </td>
      <td className={`num ${sortBy === 'og' ? 'lb-cell-active' : ''}`}>
        <div
          className="mono tabular lb-stat-primary"
          title={formatExactTimestamp(entry.firstPostAt)}
        >
          {formatLedgerDate(entry.firstPostAt)}
        </div>
        <div className="mono tabular lb-stat-sub">{formatMemberAge(entry.firstPostAt)}</div>
      </td>
      <td className={`num ${sortBy === 'posts' ? 'lb-cell-active' : ''}`}>
        <div
          className="mono tabular lb-stat-primary"
          title={`${entry.topicCount} ${entry.topicCount === 1 ? 'topic' : 'topics'}, ${entry.replyCount} ${entry.replyCount === 1 ? 'reply' : 'replies'}`}
        >
          {formatCount(entry.postCount)}
        </div>
        <div className="mono tabular lb-stat-sub">
          {formatCount(entry.topicCount)}T · {formatCount(entry.replyCount)}R
        </div>
      </td>
      <td className={`num ${sortBy === 'reactions' ? 'lb-cell-active' : ''}`}>
        <div
          className={`mono tabular lb-stat-primary ${
            entry.reactionsReceived === 0 ? 'muted' : ''
          }`}
        >
          {formatCount(entry.reactionsReceived)}
        </div>
        <div className="mono tabular lb-stat-sub">RECEIVED</div>
      </td>
    </tr>
  );
};

const LeaderboardMobileCard: React.FC<{
  entry: LeaderboardEntry;
  rank: number;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;

  return (
    <div
      className="mobile-row-card lb-mobile-card"
      data-testid="leaderboard-mobile-card"
      data-pubkey={entry.pubkey}
      style={{ cursor: 'pointer' }}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <div className="lb-mobile-head">
        <span className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
          {rankLabel}
        </span>
        <ProfileLink
          pubkey={entry.pubkey}
          onNavigate={onNavigate}
          className="avatar-link"
          title={`View ${displayName}'s profile`}
        >
          <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
        </ProfileLink>
        <div className="lb-member-meta">
          <div className="author-name">
            <ProfileLink
              pubkey={entry.pubkey}
              onNavigate={onNavigate}
              className="author-link lb-member-name"
              title={`View ${displayName}'s profile`}
            >
              {displayName}
            </ProfileLink>
          </div>
          <div className="author-sub">
            {profile?.nip05 ? (
              <span style={{ color: 'var(--olive)' }}>✓ {profile.nip05}</span>
            ) : (
              <span>{truncateNpub(entry.pubkey, 10, 6)}</span>
            )}
          </div>
        </div>
      </div>
      <div className="mobile-row-stats">
        <span title={formatExactTimestamp(entry.firstPostAt)}>
          FIRST POST {formatLedgerDate(entry.firstPostAt)}
        </span>
        <span>·</span>
        <span>
          {formatCount(entry.postCount)} {entry.postCount === 1 ? 'POST' : 'POSTS'}
        </span>
        <span>·</span>
        <span>
          {formatCount(entry.reactionsReceived)}{' '}
          {entry.reactionsReceived === 1 ? 'REACTION' : 'REACTIONS'}
        </span>
      </div>
    </div>
  );
};

const TraderLeaderboardRow: React.FC<{
  entry: TraderStats;
  rank: number;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;
  const ratedTotal = entry.positiveCount + entry.neutralCount + entry.negativeCount;

  return (
    <tr
      className="topic-row lb-row"
      data-testid="trader-leaderboard-row"
      data-pubkey={entry.pubkey}
      data-rank={rank}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <td className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
        {rankLabel}
      </td>
      <td>
        <div className="topic-author-cell">
          <ProfileLink
            pubkey={entry.pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${displayName}'s profile`}
          >
            <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
          </ProfileLink>
          <div className="lb-member-meta">
            <div className="author-name">
              <ProfileLink
                pubkey={entry.pubkey}
                onNavigate={onNavigate}
                className="author-link lb-member-name"
                title={`View ${displayName}'s profile`}
              >
                {displayName}
              </ProfileLink>
            </div>
            <div className="author-sub">
              {profile?.nip05 ? (
                <span style={{ color: 'var(--olive)' }}>✓ {profile.nip05}</span>
              ) : (
                <span>{truncateNpub(entry.pubkey, 10, 6)}</span>
              )}
            </div>
          </div>
        </div>
      </td>
      <td className="num lb-cell-active">
        <div className="mono tabular lb-stat-primary">{formatCount(entry.verifiedTradesCount)}</div>
        <div className="mono tabular lb-stat-sub">MUTUAL RECEIPTS</div>
      </td>
      <td className="num">
        <div
          className={`mono tabular lb-stat-primary ${
            entry.chainVerifiedCount === 0 ? 'muted' : ''
          }`}
        >
          {formatCount(entry.chainVerifiedCount)}
        </div>
        <div className="mono tabular lb-stat-sub">CHAIN-VERIFIED</div>
      </td>
      <td className="num">
        <div
          className={`mono tabular lb-stat-primary ${
            entry.positivePercent === null ? 'muted' : ''
          }`}
          style={entry.positivePercent !== null ? { color: 'var(--olive)' } : undefined}
        >
          {entry.positivePercent !== null ? `${entry.positivePercent}%` : '—'}
        </div>
        <div className="mono tabular lb-stat-sub">
          {ratedTotal > 0 ? `${formatCount(ratedTotal)} REVIEWS` : 'NO REVIEWS'}
        </div>
      </td>
      <td className="num">
        <div
          className={`mono tabular lb-stat-primary ${
            entry.openDisputesCount === 0 ? 'muted' : ''
          }`}
          style={entry.openDisputesCount > 0 ? { color: 'var(--rust)' } : undefined}
        >
          {formatCount(entry.openDisputesCount)}
        </div>
        <div className="mono tabular lb-stat-sub">DISPUTES</div>
      </td>
    </tr>
  );
};

const TraderLeaderboardMobileCard: React.FC<{
  entry: TraderStats;
  rank: number;
  onNavigate: (path: string) => void;
}> = ({ entry, rank, onNavigate }) => {
  const profile = useProfile(entry.pubkey);
  const displayName = getDisplayName(entry.pubkey, profile);
  const rankLabel = String(rank).padStart(2, '0');
  const isTopThree = rank <= 3;

  return (
    <div
      className="mobile-row-card lb-mobile-card"
      data-testid="trader-leaderboard-mobile-card"
      data-pubkey={entry.pubkey}
      style={{ cursor: 'pointer' }}
      onClick={() => onNavigate(profilePath(entry.pubkey))}
    >
      <div className="lb-mobile-head">
        <span className={`mono tabular lb-rank ${isTopThree ? 'lb-rank-top' : ''}`}>
          {rankLabel}
        </span>
        <ProfileLink
          pubkey={entry.pubkey}
          onNavigate={onNavigate}
          className="avatar-link"
          title={`View ${displayName}'s profile`}
        >
          <Avatar pubkey={entry.pubkey} profile={profile} size={28} />
        </ProfileLink>
        <div className="lb-member-meta">
          <div className="author-name">
            <ProfileLink
              pubkey={entry.pubkey}
              onNavigate={onNavigate}
              className="author-link lb-member-name"
              title={`View ${displayName}'s profile`}
            >
              {displayName}
            </ProfileLink>
          </div>
        </div>
      </div>
      <div className="mobile-row-stats">
        <span>{formatCount(entry.verifiedTradesCount)} VERIFIED TRADES</span>
        <span>·</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          <ChainIcon size={11} /> {formatCount(entry.chainVerifiedCount)} CHAIN
        </span>
        <span>·</span>
        <span>{entry.positivePercent !== null ? `${entry.positivePercent}% POS` : 'NO RATING'}</span>
        {entry.openDisputesCount > 0 && (
          <>
            <span>·</span>
            <span style={{ color: 'var(--rust)' }}>
              {formatCount(entry.openDisputesCount)} DISPUTES
            </span>
          </>
        )}
      </div>
    </div>
  );
};

export const LeaderboardPage: React.FC<LeaderboardPageProps> = ({ onNavigate, onOpenAuth }) => {
  const { signer, pubkey } = useAuth();
  const { isWhitelistedConnected } = useRelay();
  const trade = useOptionalTrade();
  const isMobile = useIsMobileViewport();

  const [sortBy, setSortBy] = useState<LeaderboardSort | 'traders'>('og');
  const [entries, setEntries] = useState<LeaderboardEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  useEffect(() => {
    if (!isWhitelistedConnected || !pubkey) {
      setEntries([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    void fetchLeaderboard(signer, pubkey, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setEntries(res.entries);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Failed to load leaderboard rankings.';
        setError(message);
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [isWhitelistedConnected, pubkey, signer, reloadSeq]);

  const sortedEntries = useMemo(
    () => (sortBy === 'traders' ? [] : sortLeaderboardEntries(entries, sortBy)),
    [entries, sortBy],
  );

  const traderEntries = useMemo(() => trade?.traderLeaderboard ?? [], [trade]);

  const memberPubkeys = useMemo(() => {
    const set = new Set<string>(entries.map((e) => e.pubkey));
    for (const t of traderEntries) set.add(t.pubkey);
    return Array.from(set);
  }, [entries, traderEntries]);
  useHydrateProfiles(memberPubkeys);

  if (!isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="the leaderboards"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  return (
    <div className="container page-section">
      <div className="category-head">
        <div>
          <div className="eyebrow" style={{ marginBottom: '0.5rem' }}>
            ALL MEMBERS · ARCHIVAL RANKINGS
          </div>
          <h1 className="category-h1">
            Member <em>leaderboards</em>
          </h1>
          <p className="category-desc">
            Members ranked by earliest post on the ledger, total posts filed, or reactions received
            on their posts.
          </p>
        </div>

        <div className="page-head-right">
          <CommunityAdBanner onNavigate={onNavigate} />
          {loading && (
            <span className="badge badge-gold" data-testid="leaderboard-loading-badge">
              <span className="status-dot status-dot-gold status-dot-pulse" />
              LOADING LEDGER…
            </span>
          )}
        </div>
      </div>

      <div className="panel-elevated">
        <div className="toolbar-bar">
          <div className="seg-tabs" role="tablist" aria-label="Order leaderboard by">
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'og'}
              className={`seg-tab ${sortBy === 'og' ? 'active' : ''}`}
              data-testid="leaderboard-sort-og"
              onClick={() => setSortBy('og')}
            >
              OLDEST OG
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'posts'}
              className={`seg-tab ${sortBy === 'posts' ? 'active' : ''}`}
              data-testid="leaderboard-sort-posts"
              onClick={() => setSortBy('posts')}
            >
              MOST POSTS
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'reactions'}
              className={`seg-tab ${sortBy === 'reactions' ? 'active' : ''}`}
              data-testid="leaderboard-sort-reactions"
              onClick={() => setSortBy('reactions')}
            >
              MOST REACTIONS
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sortBy === 'traders'}
              className={`seg-tab ${sortBy === 'traders' ? 'active' : ''}`}
              data-testid="leaderboard-sort-traders"
              onClick={() => setSortBy('traders')}
            >
              TRADERS
            </button>
          </div>

          <span className="mono-label lb-count-meta">
            {sortBy === 'traders'
              ? `${formatCount(traderEntries.length)} ${
                  traderEntries.length === 1 ? 'RANKED TRADER' : 'RANKED TRADERS'
                }`
              : `${formatCount(sortedEntries.length)} ${
                  sortedEntries.length === 1 ? 'RANKED MEMBER' : 'RANKED MEMBERS'
                }`}
          </span>
        </div>

        {sortBy === 'traders' ? (
          traderEntries.length === 0 ? (
            <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
              <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1rem' }}>
                No mutually verified P2P trades recorded on the ledger yet.
              </p>
              <button type="button" className="btn btn-sm" onClick={() => onNavigate('/trade')}>
                OPEN P2P ORDERBOOK →
              </button>
            </div>
          ) : !isMobile ? (
            <div className="desktop-table-wrap">
              <table className="ledger-table lb-table" data-testid="trader-leaderboard-table">
                <thead>
                  <tr>
                    <th style={{ width: '8%' }}>#</th>
                    <th style={{ width: '36%' }}>TRADER</th>
                    <th className="num" style={{ width: '16%' }}>
                      VERIFIED TRADES ▼
                    </th>
                    <th className="num" style={{ width: '14%' }}>
                      CHAIN-VERIFIED
                    </th>
                    <th className="num" style={{ width: '14%' }}>
                      POSITIVE
                    </th>
                    <th className="num" style={{ width: '12%' }}>
                      DISPUTES
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {traderEntries.map((entry, idx) => (
                    <TraderLeaderboardRow
                      key={entry.pubkey}
                      entry={entry}
                      rank={idx + 1}
                      onNavigate={onNavigate}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="cat-mobile-list">
              {traderEntries.map((entry, idx) => (
                <TraderLeaderboardMobileCard
                  key={entry.pubkey}
                  entry={entry}
                  rank={idx + 1}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          )
        ) : (
          <>
        {error && (
          <div
            className="callout"
            role="alert"
            data-testid="leaderboard-error"
            style={{
              margin: '1rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '1rem',
              flexWrap: 'wrap',
            }}
          >
            <span>{error}</span>
            <button
              type="button"
              className="btn btn-xs btn-subtle"
              data-testid="leaderboard-retry"
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              RETRY ↻
            </button>
          </div>
        )}

        {loading && sortedEntries.length === 0 ? (
          <div style={{ padding: '2.5rem', textAlign: 'center' }} data-testid="leaderboard-loading">
            <span className="mono-label muted">LOADING LEADERBOARD RANKINGS…</span>
          </div>
        ) : error && sortedEntries.length === 0 ? null : sortedEntries.length === 0 ? (
          <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
            <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1rem' }}>
              No members have filed posts on this ledger yet.
            </p>
            <button type="button" className="btn btn-sm" onClick={() => onNavigate('/')}>
              ← RETURN TO FORUMS
            </button>
          </div>
        ) : !isMobile ? (
          <div className="desktop-table-wrap">
            <table className="ledger-table lb-table">
              <thead>
                <tr>
                  <th style={{ width: '8%' }}>#</th>
                  <th style={{ width: '40%' }}>MEMBER</th>
                  <th
                    className="num"
                    style={{ width: '20%' }}
                    aria-sort={sortBy === 'og' ? 'ascending' : 'none'}
                  >
                    <button
                      type="button"
                      className={`lb-sort-th-btn ${sortBy === 'og' ? 'active' : ''}`}
                      onClick={() => setSortBy('og')}
                    >
                      FIRST POST {sortBy === 'og' ? '▲' : ''}
                    </button>
                  </th>
                  <th
                    className="num"
                    style={{ width: '16%' }}
                    aria-sort={sortBy === 'posts' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={`lb-sort-th-btn ${sortBy === 'posts' ? 'active' : ''}`}
                      onClick={() => setSortBy('posts')}
                    >
                      POSTS {sortBy === 'posts' ? '▼' : ''}
                    </button>
                  </th>
                  <th
                    className="num"
                    style={{ width: '16%' }}
                    aria-sort={sortBy === 'reactions' ? 'descending' : 'none'}
                  >
                    <button
                      type="button"
                      className={`lb-sort-th-btn ${sortBy === 'reactions' ? 'active' : ''}`}
                      onClick={() => setSortBy('reactions')}
                    >
                      REACTIONS {sortBy === 'reactions' ? '▼' : ''}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedEntries.map((entry, idx) => (
                  <LeaderboardTableRow
                    key={entry.pubkey}
                    entry={entry}
                    rank={idx + 1}
                    sortBy={sortBy}
                    onNavigate={onNavigate}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="cat-mobile-list">
            {sortedEntries.map((entry, idx) => (
              <LeaderboardMobileCard
                key={entry.pubkey}
                entry={entry}
                rank={idx + 1}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
};
