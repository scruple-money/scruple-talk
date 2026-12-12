import React, { useEffect, useMemo, useState } from 'react';
import {
  NOSTR_KINDS,
  normalizePubkey,
  pubkeyToNpub,
  truncateNpub,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { AuthorName } from '../components/AuthorName';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { copyToClipboard, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useConfig } from '../state/ConfigContext';
import { useForum } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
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
  targetAuthorPubkey: string | null;
}

const MAX_TARGET_IDS_PER_REQ = 500;

export const ProfilePage: React.FC<ProfilePageProps> = ({
  pubkeyParam,
  onNavigate,
  onOpenAuth,
}) => {
  const pubkey = useMemo(() => normalizePubkey(pubkeyParam), [pubkeyParam]);
  const { config } = useConfig();
  const { isWhitelistedConnected, subscribe } = useRelay();
  const { topics, topicsById, repliesById, reactionsByAuthorPubkey, ingestEvent } = useForum();

  const [profileLoading, setProfileLoading] = useState(true);

  const profile = useProfile(pubkey);
  const [copiedNpub, setCopiedNpub] = useState(false);

  // Fetch everything this author has ever published on the exclusive relay
  useEffect(() => {
    if (!isWhitelistedConnected || !pubkey) return;
    setProfileLoading(true);
    const unsub = subscribe(
      `profile-${pubkey.slice(0, 16)}`,
      [
        { kinds: [NOSTR_KINDS.FORUM_TOPIC], authors: [pubkey], limit: 200 },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], authors: [pubkey], limit: 500 },
        { kinds: [NOSTR_KINDS.REACTION], authors: [pubkey], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], authors: [pubkey], limit: 200 },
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

  // Reaction targets and parent topics outside the forum-index window must be
  // fetched by id so the profile lists can link and quote them.
  const missingTargetIds = useMemo(() => {
    const set = new Set<string>();
    if (!pubkey) return set;
    for (const r of myReactions) {
      const targetReply = repliesById.get(r.targetId);
      if (!topicsById.has(r.targetId) && !targetReply) {
        set.add(r.targetId);
      } else if (targetReply && !topicsById.has(targetReply.topicId)) {
        set.add(targetReply.topicId);
      }
    }
    for (const reply of myReplies) {
      if (!topicsById.has(reply.topicId)) set.add(reply.topicId);
    }
    return set;
  }, [pubkey, myReactions, myReplies, repliesById, topicsById]);

  const missingKey = Array.from(missingTargetIds).join(',');
  useEffect(() => {
    if (!isWhitelistedConnected || !pubkey || missingKey === '') return;
    const ids = missingKey.split(',').slice(0, MAX_TARGET_IDS_PER_REQ);
    const unsub = subscribe(`profile-targets-${pubkey.slice(0, 12)}`, [{ ids }], {
      onEvent: (ev) => ingestEvent(ev),
    });
    return () => unsub();
  }, [isWhitelistedConnected, pubkey, missingKey, subscribe, ingestEvent]);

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
            {profile?.about && <p className="profile-about">{profile.about}</p>}
          </div>
        </div>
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
              {postRows.map((row) => (
                <a
                  key={row.id}
                  href={`/t/${row.topicId}`}
                  className="profile-item"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate(`/t/${row.topicId}`);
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
              ))}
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
              {reactionRows.map((row) => (
                <a
                  key={row.id}
                  href={row.topicId ? `/t/${row.topicId}` : '#'}
                  className="profile-item"
                  onClick={(e) => {
                    e.preventDefault();
                    if (row.topicId) onNavigate(`/t/${row.topicId}`);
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
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};
