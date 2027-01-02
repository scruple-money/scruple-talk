import React from 'react';
import { Avatar } from '../components/Avatar';
import { ProfileLink } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { formatCount, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useAuth } from '../state/AuthContext';
import { useForum, type CategorySummary } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useProfile } from '../state/useProfile';

interface ForumIndexPageProps {
  onNavigate: (path: string) => void;
  onOpenNewTopic: (categorySlug?: string) => void;
}

const LatestAuthorMini: React.FC<{
  pubkey: string;
  activityAt: number;
  onNavigate: (path: string) => void;
}> = ({ pubkey, activityAt, onNavigate }) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  return (
    <div className="cat-latest-meta">
      <ProfileLink pubkey={pubkey} onNavigate={onNavigate} className="avatar-link" title={`View ${name}'s profile`}>
        <Avatar pubkey={pubkey} profile={profile} size={18} />
      </ProfileLink>
      <ProfileLink pubkey={pubkey} onNavigate={onNavigate} className="author-link" title={`View ${name}'s profile`}>
        {name}
      </ProfileLink>
      <span>·</span>
      <span>{formatRelativeTime(activityAt)}</span>
    </div>
  );
};

const CategoryRow: React.FC<{
  summary: CategorySummary;
  locked: boolean;
  onNavigate: (path: string) => void;
}> = ({ summary, locked, onNavigate }) => {
  const { category, topicCount, replyCount, latestTopic, latestAuthorPubkey, latestActivityAt } =
    summary;
  const idx = String(category.order).padStart(2, '0');

  return (
    <tr className="board-row" onClick={() => onNavigate(`/c/${category.slug}`)}>
      <td>
        <div className="cat-board-cell">
          <span className="cat-index">{idx}</span>
          <div>
            <a
              href={`/c/${category.slug}`}
              className="cat-name-link"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onNavigate(`/c/${category.slug}`);
              }}
            >
              {category.name}
            </a>
            <p className="cat-desc">{category.description}</p>
          </div>
        </div>
      </td>
      <td className="num mono tabular">{locked ? '—' : formatCount(topicCount)}</td>
      <td className="num mono tabular">{locked ? '—' : formatCount(topicCount + replyCount)}</td>
      <td>
        {locked ? (
          <span className="mono-micro muted">WHITELISTED MEMBERS ONLY</span>
        ) : latestTopic && latestAuthorPubkey && latestActivityAt ? (
          <div>
            <a
              href={`/t/${latestTopic.id}`}
              className="cat-latest-title"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onNavigate(`/t/${latestTopic.id}`);
              }}
            >
              {latestTopic.title}
            </a>
            <LatestAuthorMini
              pubkey={latestAuthorPubkey}
              activityAt={latestActivityAt}
              onNavigate={onNavigate}
            />
          </div>
        ) : (
          <span className="mono-micro muted">NO TOPICS FILED YET</span>
        )}
      </td>
    </tr>
  );
};

export const ForumIndexPage: React.FC<ForumIndexPageProps> = ({
  onNavigate,
  onOpenNewTopic,
}) => {
  const { pubkey } = useAuth();
  const { connectionState, isWhitelistedConnected, lastError, reconnect } = useRelay();
  const { categorySummaries, indexLoading } = useForum();

  const isLocked = !isWhitelistedConnected;

  return (
    <div className="container page-section page-section-index">
      {/* Connection error callout (only shown if a signed-in user encounters a relay error) */}
      {pubkey && connectionState === 'error' && lastError && (
        <div
          className="callout"
          style={{
            marginBottom: '1.25rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '1rem',
            flexWrap: 'wrap',
          }}
          role="alert"
        >
          <span>{lastError}</span>
          <button type="button" className="btn btn-xs btn-subtle" onClick={reconnect}>
            RETRY CONNECTION ↻
          </button>
        </div>
      )}

      <div className="forum-index-bar forum-index-bar--with-spotlight">
        <div className="forum-index-head-left">
          <div className="sec-head-left">
            <span className="sec-index">01 / FORUMS</span>
            <h1 className="sec-title">Boards</h1>
          </div>

          {isWhitelistedConnected && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
              <span className="badge badge-olive">
                <span className="status-dot status-dot-olive" />
                {indexLoading ? 'SYNCING LEDGER…' : 'NIP-42 CONNECTED'}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenNewTopic()}
              >
                NEW TOPIC +
              </button>
            </div>
          )}
        </div>

        <CommunityAdBanner onNavigate={onNavigate} />
      </div>

      <div className="panel-elevated">
        {/* Desktop Editorial Table */}
        <div className="desktop-table-wrap">
          <table className="ledger-table">
            <thead>
              <tr>
                <th style={{ width: '48%' }}>BOARD</th>
                <th className="num" style={{ width: '10%' }}>
                  TOPICS
                </th>
                <th className="num" style={{ width: '10%' }}>
                  POSTS
                </th>
                <th style={{ width: '32%' }}>LATEST ACTIVITY</th>
              </tr>
            </thead>
            <tbody>
              {categorySummaries.map((summary) => (
                <CategoryRow
                  key={summary.category.slug}
                  summary={summary}
                  locked={isLocked}
                  onNavigate={onNavigate}
                />
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile Stacked Editorial Cards */}
        <div className="cat-mobile-list" data-testid="boards-mobile-list">
          {categorySummaries.map((summary) => {
            const idx = String(summary.category.order).padStart(2, '0');
            return (
              <div
                key={summary.category.slug}
                className="mobile-row-card"
                data-testid="board-mobile-card"
                style={{ cursor: 'pointer' }}
                onClick={() => onNavigate(`/c/${summary.category.slug}`)}
              >
                <div className="cat-board-cell">
                  <span className="cat-index">{idx}</span>
                  <div>
                    <a
                      href={`/c/${summary.category.slug}`}
                      className="cat-name-link"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onNavigate(`/c/${summary.category.slug}`);
                      }}
                    >
                      {summary.category.name}
                    </a>
                    <p className="cat-desc">{summary.category.description}</p>
                  </div>
                </div>
                <div className="mobile-row-stats">
                  <span>
                    {isLocked ? '— TOPICS' : `${formatCount(summary.topicCount)} TOPICS`}
                  </span>
                  <span>·</span>
                  <span>
                    {isLocked
                      ? '— POSTS'
                      : `${formatCount(summary.topicCount + summary.replyCount)} POSTS`}
                  </span>
                  {!isLocked && !summary.latestTopic && summary.latestActivityAt && (
                    <>
                      <span>·</span>
                      <span>{formatRelativeTime(summary.latestActivityAt)}</span>
                    </>
                  )}
                </div>
                {!isLocked &&
                  summary.latestTopic &&
                  summary.latestAuthorPubkey &&
                  summary.latestActivityAt && (
                    <div
                      className="mobile-board-latest"
                      data-testid="board-mobile-latest"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="mono-micro muted">LATEST</span>
                      <a
                        href={`/t/${summary.latestTopic.id}`}
                        className="cat-latest-title mobile-board-latest-title"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onNavigate(`/t/${summary.latestTopic!.id}`);
                        }}
                      >
                        {summary.latestTopic.title}
                      </a>
                      <LatestAuthorMini
                        pubkey={summary.latestAuthorPubkey}
                        activityAt={summary.latestActivityAt}
                        onNavigate={onNavigate}
                      />
                    </div>
                  )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
