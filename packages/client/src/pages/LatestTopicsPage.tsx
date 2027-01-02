import React, { useMemo, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { AuthorName, ProfileLink } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { formatCount, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useConfig } from '../state/ConfigContext';
import { useForum, type TopicWithStats } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useProfile } from '../state/useProfile';

interface LatestTopicsPageProps {
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onOpenNewTopic: () => void;
}

const LatestRow: React.FC<{
  item: TopicWithStats;
  categoryName: string;
  onNavigate: (path: string) => void;
}> = ({ item, categoryName, onNavigate }) => {
  const authorProfile = useProfile(item.topic.pubkey);
  const lastProfile = useProfile(item.lastAuthorPubkey);
  const authorName = getDisplayName(item.topic.pubkey, authorProfile);
  const lastAuthorName = getDisplayName(item.lastAuthorPubkey, lastProfile);

  return (
    <tr className="topic-row" onClick={() => onNavigate(`/t/${item.topic.id}`)}>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <a
            href={`/t/${item.topic.id}`}
            className="topic-title-link"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onNavigate(`/t/${item.topic.id}`);
            }}
          >
            {item.topic.title}
          </a>
          <span className="badge badge-neutral">{categoryName}</span>
        </div>
      </td>
      <td>
        <div className="topic-author-cell">
          <ProfileLink
            pubkey={item.topic.pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${authorName}'s profile`}
          >
            <Avatar pubkey={item.topic.pubkey} profile={authorProfile} size={24} />
          </ProfileLink>
          <span className="author-name">
            <AuthorName pubkey={item.topic.pubkey} profile={authorProfile} onNavigate={onNavigate} />
          </span>
        </div>
      </td>
      <td className="num mono tabular">{formatCount(item.replyCount)}</td>
      <td className="num">
        <div className="mono tabular" style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>
          {formatRelativeTime(item.lastActivityAt)}
        </div>
        <div style={{ fontSize: '0.78rem', color: 'var(--ink-2)' }}>
          <ProfileLink
            pubkey={item.lastAuthorPubkey}
            onNavigate={onNavigate}
            className="author-link"
            title={`View ${lastAuthorName}'s profile`}
          >
            {lastAuthorName}
          </ProfileLink>
        </div>
      </td>
    </tr>
  );
};

const LatestMobileCard: React.FC<{
  item: TopicWithStats;
  categoryName: string;
  onNavigate: (path: string) => void;
}> = ({ item, categoryName, onNavigate }) => {
  const authorProfile = useProfile(item.topic.pubkey);
  const lastProfile = useProfile(item.lastAuthorPubkey);
  const authorName = getDisplayName(item.topic.pubkey, authorProfile);
  const lastAuthorName = getDisplayName(item.lastAuthorPubkey, lastProfile);

  return (
    <div
      className="mobile-row-card"
      data-testid="latest-mobile-card"
      style={{ cursor: 'pointer' }}
      onClick={() => onNavigate(`/t/${item.topic.id}`)}
    >
      <div className="mobile-card-head">
        <a
          href={`/t/${item.topic.id}`}
          className="topic-title-link"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onNavigate(`/t/${item.topic.id}`);
          }}
        >
          {item.topic.title}
        </a>
        <span className="badge badge-neutral">{categoryName}</span>
      </div>

      <div className="mobile-card-author" onClick={(e) => e.stopPropagation()}>
        <ProfileLink
          pubkey={item.topic.pubkey}
          onNavigate={onNavigate}
          className="avatar-link"
          title={`View ${authorName}'s profile`}
        >
          <Avatar pubkey={item.topic.pubkey} profile={authorProfile} size={20} />
        </ProfileLink>
        <span className="author-name">
          <AuthorName
            pubkey={item.topic.pubkey}
            profile={authorProfile}
            onNavigate={onNavigate}
          />
        </span>
      </div>

      <div className="mobile-row-stats">
        <span>{formatCount(item.replyCount)} REPLIES</span>
        <span>·</span>
        <span>{formatRelativeTime(item.lastActivityAt)}</span>
        {item.lastAuthorPubkey !== item.topic.pubkey && (
          <>
            <span>·</span>
            <span onClick={(e) => e.stopPropagation()}>
              LAST{' '}
              <ProfileLink
                pubkey={item.lastAuthorPubkey}
                onNavigate={onNavigate}
                className="author-link"
                title={`View ${lastAuthorName}'s profile`}
              >
                {lastAuthorName}
              </ProfileLink>
            </span>
          </>
        )}
      </div>
    </div>
  );
};

export const LatestTopicsPage: React.FC<LatestTopicsPageProps> = ({
  onNavigate,
  onOpenAuth,
  onOpenNewTopic,
}) => {
  const { config } = useConfig();
  const { isWhitelistedConnected } = useRelay();
  const { getAllTopicsWithStats, indexLoading } = useForum();
  const [search, setSearch] = useState('');

  const catNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of config.categories) map.set(c.slug, c.name);
    return map;
  }, [config.categories]);

  const items = useMemo(() => {
    const all = [...getAllTopicsWithStats()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (i) =>
        i.topic.title.toLowerCase().includes(q) ||
        i.topic.content.toLowerCase().includes(q) ||
        i.topic.categorySlug.includes(q),
    );
  }, [getAllTopicsWithStats, search]);

  return (
    <div className="container page-section">
      <div className="category-head">
        <div>
          <div className="eyebrow" style={{ marginBottom: '0.5rem' }}>
            ALL BOARDS · CHRONOLOGICAL LEDGER
          </div>
          <h1 className="category-h1">
            Latest <em>discussions</em>
          </h1>
        </div>
        <div className="page-head-right">
          <CommunityAdBanner onNavigate={onNavigate} />
          {isWhitelistedConnected && (
            <div className="page-head-actions">
              <button type="button" className="btn btn-sm" onClick={onOpenNewTopic}>
                NEW TOPIC +
              </button>
            </div>
          )}
        </div>
      </div>

      {!isWhitelistedConnected ? (
        <RelayAccessDeclined
          resourceLabel="Latest discussions"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      ) : (
        <div className="panel-elevated">
          <div className="toolbar-bar">
            <span className="mono-label" style={{ padding: '0.7rem 1rem', color: 'var(--muted)' }}>
              {formatCount(items.length)} ACTIVE TOPICS
            </span>
            <div className="toolbar-search">
              <input
                type="search"
                className="input"
                placeholder="Search all topics…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {indexLoading && items.length === 0 ? (
            <div style={{ padding: '2.5rem', textAlign: 'center' }}>
              <span className="mono-label muted">SYNCING LATEST TOPICS…</span>
            </div>
          ) : items.length === 0 ? (
            <div style={{ padding: '2.5rem', textAlign: 'center' }}>
              <p style={{ color: 'var(--ink-2)', marginBottom: '1rem' }}>
                No topics published on this relay yet.
              </p>
              <button type="button" className="btn btn-sm" onClick={onOpenNewTopic}>
                START THE FIRST TOPIC +
              </button>
            </div>
          ) : (
            <>
              <div className="desktop-table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th style={{ width: '52%' }}>TOPIC</th>
                      <th style={{ width: '20%' }}>AUTHOR</th>
                      <th className="num" style={{ width: '10%' }}>
                        REPLIES
                      </th>
                      <th className="num" style={{ width: '18%' }}>
                        ACTIVITY
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <LatestRow
                        key={item.topic.id}
                        item={item}
                        categoryName={catNameBySlug.get(item.topic.categorySlug) ?? item.topic.categorySlug}
                        onNavigate={onNavigate}
                      />
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="cat-mobile-list" data-testid="latest-mobile-list">
                {items.map((item) => (
                  <LatestMobileCard
                    key={item.topic.id}
                    item={item}
                    categoryName={catNameBySlug.get(item.topic.categorySlug) ?? item.topic.categorySlug}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
