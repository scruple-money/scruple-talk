import React, { useMemo, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { AuthorName, ProfileLink } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { TradeSummaryBanner } from '../components/TradeSummaryBanner';
import { formatCount, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useConfig } from '../state/ConfigContext';
import { useForum, type TopicWithStats } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useProfile } from '../state/useProfile';

interface TopicTableRowProps {
  item: TopicWithStats;
  categoryName?: string;
  onNavigate: (path: string) => void;
}

const TopicTableRow: React.FC<TopicTableRowProps> = ({ item, categoryName, onNavigate }) => {
  const authorProfile = useProfile(item.topic.pubkey);
  const lastProfile = useProfile(item.lastAuthorPubkey);
  const authorName = getDisplayName(item.topic.pubkey, authorProfile);
  const lastAuthorName = getDisplayName(item.lastAuthorPubkey, lastProfile);

  const excerpt = item.topic.content.replace(/\s+/g, ' ').trim().slice(0, 120);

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
          {categoryName && <span className="badge badge-neutral">{categoryName}</span>}
          {item.reactionCount > 0 && (
            <span className="badge badge-rust">♥ {item.reactionCount}</span>
          )}
        </div>
        {excerpt && <div className="topic-excerpt">{excerpt}</div>}
      </td>
      <td>
        <div className="topic-author-cell">
          <ProfileLink
            pubkey={item.topic.pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${authorName}'s profile`}
          >
            <Avatar pubkey={item.topic.pubkey} profile={authorProfile} size={26} />
          </ProfileLink>
          <div>
            <div className="author-name">
              <AuthorName pubkey={item.topic.pubkey} profile={authorProfile} onNavigate={onNavigate} />
            </div>
            {authorProfile?.nip05 && (
              <div className="author-sub" style={{ color: 'var(--olive)' }}>
                ✓ {authorProfile.nip05}
              </div>
            )}
          </div>
        </div>
      </td>
      <td className={`num mono tabular ${item.replyCount === 0 ? 'muted' : ''}`}>
        {formatCount(item.replyCount)}
      </td>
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

const TopicMobileCard: React.FC<{
  item: TopicWithStats;
  onNavigate: (path: string) => void;
}> = ({ item, onNavigate }) => {
  const authorProfile = useProfile(item.topic.pubkey);
  const authorName = getDisplayName(item.topic.pubkey, authorProfile);

  return (
    <div
      className="mobile-row-card"
      data-testid="category-mobile-card"
      onClick={() => onNavigate(`/t/${item.topic.id}`)}
      style={{ cursor: 'pointer' }}
    >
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
        {item.reactionCount > 0 && (
          <>
            <span>·</span>
            <span>♥ {item.reactionCount}</span>
          </>
        )}
      </div>
    </div>
  );
};

interface CategoryPageProps {
  slug: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onOpenNewTopic: (categorySlug: string) => void;
}

export const CategoryPage: React.FC<CategoryPageProps> = ({
  slug,
  onNavigate,
  onOpenAuth,
  onOpenNewTopic,
}) => {
  const { config } = useConfig();
  const { isWhitelistedConnected } = useRelay();
  const { getTopicsForCategory, indexLoading } = useForum();

  const [sort, setSort] = useState<'activity' | 'newest' | 'replies'>('activity');
  const [search, setSearch] = useState('');

  const category = config.categories.find((c) => c.slug === slug);
  const rawTopics = getTopicsForCategory(slug);

  const filteredTopics = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = q
      ? rawTopics.filter(
          (item) =>
            item.topic.title.toLowerCase().includes(q) ||
            item.topic.content.toLowerCase().includes(q),
        )
      : [...rawTopics];

    if (sort === 'activity') {
      list.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    } else if (sort === 'newest') {
      list.sort((a, b) => b.topic.createdAt - a.topic.createdAt);
    } else {
      list.sort((a, b) => b.replyCount - a.replyCount || b.lastActivityAt - a.lastActivityAt);
    }
    return list;
  }, [rawTopics, sort, search]);

  if (!category) {
    return (
      <div className="container page-section">
        <div className="panel-elevated" style={{ padding: '2rem' }}>
          <h1 className="display" style={{ fontSize: '2.2rem', marginBottom: '0.75rem' }}>
            Board not found
          </h1>
          <p style={{ color: 'var(--ink-2)', marginBottom: '1.25rem' }}>
            The requested forum category <code className="inline-code">{slug}</code> does not exist.
          </p>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('/')}>
            ← RETURN TO FORUMS
          </button>
        </div>
      </div>
    );
  }

  const idx = String(category.order).padStart(2, '0');

  return (
    <div className="container page-section">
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
        <span>
          {idx} {category.name.toUpperCase()}
        </span>
      </nav>

      <div className="category-head">
        <div>
          <h1 className="category-h1">{category.name}</h1>
          <p className="category-desc">{category.description}</p>
        </div>

        <div className="page-head-right">
          <CommunityAdBanner onNavigate={onNavigate} />
          {isWhitelistedConnected && (
            <div className="page-head-actions">
              <span className="badge badge-olive">
                <span className="status-dot status-dot-olive" /> NIP-42 CONNECTED
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenNewTopic(category.slug)}
              >
                NEW TOPIC +
              </button>
            </div>
          )}
        </div>
      </div>

      {!isWhitelistedConnected ? (
        <RelayAccessDeclined
          resourceLabel={category.name}
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      ) : (
        <>
          {category.slug === 'p2p-trading' && (
            <TradeSummaryBanner onNavigate={onNavigate} />
          )}
          <div className="panel-elevated">
          <div className="toolbar-bar">
            <div className="seg-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sort === 'activity'}
                className={`seg-tab ${sort === 'activity' ? 'active' : ''}`}
                onClick={() => setSort('activity')}
              >
                RECENT ACTIVITY
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sort === 'newest'}
                className={`seg-tab ${sort === 'newest' ? 'active' : ''}`}
                onClick={() => setSort('newest')}
              >
                NEWEST
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sort === 'replies'}
                className={`seg-tab ${sort === 'replies' ? 'active' : ''}`}
                onClick={() => setSort('replies')}
              >
                MOST REPLIED
              </button>
            </div>

            <div className="toolbar-search">
              <input
                type="search"
                className="input"
                placeholder="Filter topics…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {indexLoading && filteredTopics.length === 0 ? (
            <div style={{ padding: '2.5rem', textAlign: 'center' }}>
              <span className="mono-label muted">SYNCING TOPICS FROM EXCLUSIVE RELAY…</span>
            </div>
          ) : filteredTopics.length === 0 ? (
            <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
              <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1.1rem' }}>
                {search.trim()
                  ? `No topics match "${search.trim()}".`
                  : 'No topics filed in this ledger yet. Start the first discussion.'}
              </p>
              {!search.trim() && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onOpenNewTopic(category.slug)}
                >
                  START FIRST TOPIC +
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="desktop-table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th style={{ width: '50%' }}>TOPIC</th>
                      <th style={{ width: '22%' }}>AUTHOR</th>
                      <th className="num" style={{ width: '10%' }}>
                        REPLIES
                      </th>
                      <th className="num" style={{ width: '18%' }}>
                        ACTIVITY
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredTopics.map((item) => (
                      <TopicTableRow
                        key={item.topic.id}
                        item={item}
                        onNavigate={onNavigate}
                      />
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="cat-mobile-list" data-testid="category-mobile-list">
                {filteredTopics.map((item) => (
                  <TopicMobileCard
                    key={item.topic.id}
                    item={item}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </>
          )}
          </div>
        </>
      )}
    </div>
  );
};
