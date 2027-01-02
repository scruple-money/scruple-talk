import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  NOSTR_KINDS,
  pubkeyToNpub,
  truncateNpub,
  type ParsedReaction,
  type ParsedReply,
  type ParsedTopic,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { AuthorName, ProfileLink } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { ContentRenderer } from '../components/ContentRenderer';
import {
  collectMissingDmPreviewIds,
  ForumPostPreviewCard,
} from '../components/ForumPostPreviewCard';
import { ImageLightbox } from '../components/ImageLightbox';
import { PostComposer } from '../components/PostComposer';
import { ReactionBar } from '../components/ReactionBar';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { extractForumPostLinks } from '../lib/content';
import { copyToClipboard, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import {
  buildTopicPostPath,
  buildTopicPostUrl,
  type ForumLinkParseOptions,
  type ForumPostLinkRef,
  type NavigateOptions,
} from '../lib/routes';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useForum } from '../state/ForumContext';
import { useRelay } from '../state/RelayContext';
import { useProfile } from '../state/useProfile';

interface TopicPageProps {
  topicId: string;
  targetPostId?: string;
  focusTrigger?: number;
  onNavigate: (path: string, options?: NavigateOptions) => void;
  onOpenAuth: () => void;
}

interface PostCardProps {
  id: string;
  topicId: string;
  pubkey: string;
  createdAt: number;
  content: string;
  postIndex: number;
  isOp: boolean;
  isHighlighted: boolean;
  currentUserPubkey: string | null;
  reactions: readonly ParsedReaction[];
  parentRef?: {
    id: string;
    authorPubkey: string;
    postIndex: number;
    excerpt: string;
  } | null;
  onJumpToPost?: (postId: string) => void;
  onReplyTo: (target: { id: string; pubkey: string; kind: 11 | 1111; postIndex: number; excerpt: string }) => void;
  onQuote: (target: { id: string; pubkey: string; kind: 11 | 1111; postIndex: number; excerpt: string }) => void;
  onToggleReaction: (emoji: string, existingEventId?: string | null) => Promise<void>;
  onDelete?: () => Promise<void>;
  onImageClick: (url: string, alt?: string) => void;
  onOpenTopic: (eventId: string) => void;
  onNavigate: (path: string, options?: NavigateOptions) => void;
  forumLinkOptions?: ForumLinkParseOptions;
  renderForumPostPreview?: (ref: ForumPostLinkRef, key: string) => React.ReactNode;
}

function getScrollBehavior(): ScrollBehavior {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return 'auto';
  }
  return 'smooth';
}

const PostCard: React.FC<PostCardProps> = ({
  id,
  topicId,
  pubkey,
  createdAt,
  content,
  postIndex,
  isOp,
  isHighlighted,
  currentUserPubkey,
  reactions,
  parentRef,
  onJumpToPost,
  onReplyTo,
  onQuote,
  onToggleReaction,
  onDelete,
  onImageClick,
  onOpenTopic,
  onNavigate,
  forumLinkOptions,
  renderForumPostPreview,
}) => {
  const profile = useProfile(pubkey);
  const parentProfile = useProfile(parentRef?.authorPubkey);
  const [copiedNpub, setCopiedNpub] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const displayName = getDisplayName(pubkey, profile);
  const npub = useMemo(() => {
    try {
      return pubkeyToNpub(pubkey);
    } catch {
      return pubkey;
    }
  }, [pubkey]);

  const isOwnPost = Boolean(currentUserPubkey && currentUserPubkey === pubkey);
  const postKind: 11 | 1111 = isOp ? 11 : 1111;
  const postPath = buildTopicPostPath(topicId, isOp ? undefined : id);

  const handleCopyNpub = async () => {
    const ok = await copyToClipboard(npub);
    if (ok) {
      setCopiedNpub(true);
      setTimeout(() => setCopiedNpub(false), 1500);
    }
  };

  const handleCopyLink = async () => {
    const ok = await copyToClipboard(buildTopicPostUrl(topicId, isOp ? undefined : id));
    if (ok) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1500);
    }
  };

  const handleDelete = async () => {
    if (!onDelete || deleting) return;
    setDeleting(true);
    try {
      await onDelete();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <article
      id={`post-${id}`}
      className={`post-card ${isOp ? 'post-card-op' : 'post-card-reply'} ${
        isHighlighted ? 'post-card-highlighted' : ''
      }`}
    >
      {parentRef && (
        <button
          type="button"
          className="reply-context-bar"
          onClick={() => onJumpToPost?.(parentRef.id)}
        >
          <span className="reply-context-who">
            ↵ REPLYING TO @{getDisplayName(parentRef.authorPubkey, parentProfile)} (#
            {parentRef.postIndex}):
          </span>
          <span className="reply-context-snippet">&ldquo;{parentRef.excerpt}&rdquo;</span>
        </button>
      )}

      <div className="post-header">
        <div className="post-author-info">
          <ProfileLink
            pubkey={pubkey}
            onNavigate={onNavigate}
            className="avatar-link"
            title={`View ${displayName}'s profile`}
          >
            <Avatar pubkey={pubkey} profile={profile} size={isOp ? 38 : 32} />
          </ProfileLink>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
              <span className="post-author-name">
                <AuthorName pubkey={pubkey} profile={profile} onNavigate={onNavigate} />
              </span>
              {isOp && <span className="badge badge-rust">OP</span>}
              {isOwnPost && <span className="badge badge-neutral">YOU</span>}
            </div>
            <div className="post-author-handle">
              {profile?.nip05 ? (
                <span className="post-author-nip05">✓ {profile.nip05}</span>
              ) : (
                <span>{truncateNpub(npub, 10, 6)}</span>
              )}
              <button
                type="button"
                className="copy-mini-btn"
                onClick={() => void handleCopyNpub()}
                title="Copy author npub"
              >
                {copiedNpub ? '[COPIED ✓]' : '[COPY NPUB]'}
              </button>
            </div>
          </div>
        </div>

        <div className="post-meta-right">
          <time title={formatExactTimestamp(createdAt)}>{formatExactTimestamp(createdAt)}</time>
          <a
            href={postPath}
            className="post-permalink"
            title={`Direct link to post #${postIndex}`}
            aria-label={`Direct link to post #${postIndex}`}
            data-testid={`post-permalink-${postIndex}`}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              onJumpToPost?.(id);
            }}
          >
            #{postIndex}
          </a>
        </div>
      </div>

      <div className="post-body">
        <ContentRenderer
          content={content}
          onImageClick={onImageClick}
          onOpenTopic={onOpenTopic}
          onNavigate={(path) => onNavigate(path)}
          forumLinkOptions={forumLinkOptions}
          renderForumPostPreview={renderForumPostPreview}
          enableUrlPreviews
        />
      </div>

      <div className="post-footer">
        <ReactionBar
          reactions={reactions}
          currentUserPubkey={currentUserPubkey}
          disabled={!currentUserPubkey}
          onNavigate={onNavigate}
          onToggleReaction={onToggleReaction}
        />

        <div className="post-actions">
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            data-testid={`copy-post-link-${postIndex}`}
            title={`Copy direct link to post #${postIndex}`}
            onClick={() => void handleCopyLink()}
          >
            {copiedLink ? 'COPIED ✓' : 'LINK'}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={() =>
              onReplyTo({
                id,
                pubkey,
                kind: postKind,
                postIndex,
                excerpt: content.replace(/\s+/g, ' ').trim().slice(0, 90),
              })
            }
          >
            REPLY ↵
          </button>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={() =>
              onQuote({
                id,
                pubkey,
                kind: postKind,
                postIndex,
                excerpt: content.trim(),
              })
            }
          >
            QUOTE
          </button>
          {isOwnPost && onDelete && (
            <button
              type="button"
              className="btn btn-xs btn-rust-outline"
              disabled={deleting}
              onClick={() => void handleDelete()}
            >
              {deleting ? 'DELETING…' : 'DELETE'}
            </button>
          )}
        </div>
      </div>
    </article>
  );
};

export const TopicPage: React.FC<TopicPageProps> = ({
  topicId,
  targetPostId,
  focusTrigger = 0,
  onNavigate,
  onOpenAuth,
}) => {
  const { config } = useConfig();
  const { pubkey } = useAuth();
  const { isWhitelistedConnected, relayUrl, subscribe } = useRelay();
  const {
    topicsById,
    repliesByTopicId,
    repliesById,
    reactionsByTargetId,
    postCountByAuthor,
    memberPubkeys,
    createReply,
    toggleReaction,
    deleteOwnEvent,
    ingestEvent,
  } = useForum();

  // Support bare `/t/<replyId>` links (e.g. from nostr: note/nevent references) by
  // resolving the reply to its parent topic and targeting that reply.
  const matchedReply =
    !targetPostId && !topicsById.has(topicId) ? repliesById.get(topicId) : undefined;
  const resolvedTopicId = matchedReply ? matchedReply.topicId : topicId;
  const resolvedTargetPostId = targetPostId ?? (matchedReply ? matchedReply.id : undefined);

  const [threadLoading, setThreadLoading] = useState(true);
  const [syncedTopicId, setSyncedTopicId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'flat' | 'threaded'>('flat');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [dismissedMissingTarget, setDismissedMissingTarget] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<{
    id: string;
    pubkey: string;
    kind: 11 | 1111;
    postIndex: number;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; alt?: string } | null>(null);

  const composerAnchorRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrolledKeyRef = useRef<string | null>(null);

  const highlightPost = useCallback((postId: string, durationMs = 2400) => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
    }
    setHighlightedId(postId);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedId((curr) => (curr === postId ? null : curr));
    }, durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  // Canonicalize `/t/<replyId>` to `/t/<topicId>/<replyId>` once the reply resolves
  useEffect(() => {
    if (!matchedReply) return;
    onNavigate(buildTopicPostPath(matchedReply.topicId, matchedReply.id), { replace: true });
  }, [matchedReply, onNavigate]);

  // Subscribe directly to thread-<resolvedTopicId> for live topic, replies, reactions, and deletions
  useEffect(() => {
    if (!isWhitelistedConnected || !resolvedTopicId) {
      setThreadLoading(false);
      return;
    }
    setThreadLoading(true);
    const activeTopicId = resolvedTopicId;
    const unsub = subscribe(
      `thread-${activeTopicId.slice(0, 16)}`,
      [
        { ids: [activeTopicId], kinds: [NOSTR_KINDS.FORUM_TOPIC, NOSTR_KINDS.FORUM_REPLY] },
        { kinds: [NOSTR_KINDS.FORUM_REPLY], '#E': [activeTopicId], limit: 500 },
        { kinds: [NOSTR_KINDS.REACTION], '#E': [activeTopicId], limit: 500 },
        { kinds: [NOSTR_KINDS.DELETION], limit: 200 },
      ],
      {
        onEvent: (ev) => ingestEvent(ev),
        onEose: () => {
          setSyncedTopicId(activeTopicId);
          setThreadLoading(false);
        },
        onClosed: () => {
          setSyncedTopicId(activeTopicId);
          setThreadLoading(false);
        },
      },
    );
    return () => unsub();
  }, [isWhitelistedConnected, resolvedTopicId, subscribe, ingestEvent]);

  const topic: ParsedTopic | undefined = topicsById.get(resolvedTopicId);
  const replies: ParsedReply[] = repliesByTopicId.get(resolvedTopicId) ?? [];
  const topicAuthorProfile = useProfile(topic?.pubkey);
  const replyTargetProfile = useProfile(replyTarget?.pubkey);

  const [settledPreviewIds, setSettledPreviewIds] = useState<ReadonlySet<string>>(() => new Set());
  const topicsByIdRef = useRef(topicsById);
  topicsByIdRef.current = topicsById;
  const repliesByIdRef = useRef(repliesById);
  repliesByIdRef.current = repliesById;
  const requestedPreviewIdsRef = useRef<Set<string>>(new Set());
  const activePreviewUnsubsRef = useRef<Set<() => void>>(new Set());
  const previewReqSeqRef = useRef(0);

  const forumLinkOptions = useMemo<ForumLinkParseOptions>(() => ({ relayUrl }), [relayUrl]);

  const categoryNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of config.categories) map.set(c.slug, c.name);
    return map;
  }, [config.categories]);

  const threadForumLinks = useMemo(() => {
    const seen = new Set<string>();
    const links: ForumPostLinkRef[] = [];
    const contents: string[] = [];
    if (topic) contents.push(topic.content);
    for (const r of replies) contents.push(r.content);
    for (const body of contents) {
      for (const ref of extractForumPostLinks(body, forumLinkOptions)) {
        if (!seen.has(ref.path)) {
          seen.add(ref.path);
          links.push(ref);
        }
      }
    }
    return links;
  }, [topic, replies, forumLinkOptions]);

  useEffect(() => {
    requestedPreviewIdsRef.current.clear();
    setSettledPreviewIds(new Set());
    return () => {
      for (const unsub of activePreviewUnsubsRef.current) {
        unsub();
      }
      activePreviewUnsubsRef.current.clear();
      requestedPreviewIdsRef.current.clear();
    };
  }, [isWhitelistedConnected]);

  useEffect(() => {
    if (!isWhitelistedConnected || !ingestEvent || threadForumLinks.length === 0) return;

    const toRequest = collectMissingDmPreviewIds({
      links: threadForumLinks,
      topicsById,
      repliesById,
      alreadyRequestedIds: requestedPreviewIdsRef.current,
    });
    if (toRequest.length === 0) return;

    const timer = setTimeout(() => {
      const freshIds = toRequest.filter(
        (id) =>
          !requestedPreviewIdsRef.current.has(id) &&
          !topicsByIdRef.current.has(id) &&
          !repliesByIdRef.current.has(id),
      );
      if (freshIds.length === 0) return;

      for (const id of freshIds) requestedPreviewIdsRef.current.add(id);

      const subId = `topic-preview-${++previewReqSeqRef.current}`;
      let finished = false;
      let unsub: (() => void) | null = null;
      const closeSub = () => {
        if (finished) return;
        finished = true;
        if (unsub) {
          activePreviewUnsubsRef.current.delete(unsub);
          const fn = unsub;
          unsub = null;
          fn();
        }
        setSettledPreviewIds((prev) => {
          const next = new Set(prev);
          for (const id of freshIds) next.add(id);
          return next;
        });
      };

      unsub = subscribe(
        subId,
        [{ ids: freshIds, kinds: [NOSTR_KINDS.FORUM_TOPIC, NOSTR_KINDS.FORUM_REPLY] }],
        {
          onEvent: (ev) => ingestEvent(ev),
          onEose: closeSub,
          onClosed: closeSub,
        },
      );

      if (finished) {
        unsub();
        unsub = null;
      } else {
        activePreviewUnsubsRef.current.add(unsub);
      }
    }, 40);

    return () => clearTimeout(timer);
  }, [isWhitelistedConnected, ingestEvent, threadForumLinks, topicsById, repliesById, subscribe]);

  const renderForumPostPreview = useCallback(
    (ref: ForumPostLinkRef, key: string) => (
      <ForumPostPreviewCard
        key={key}
        link={ref}
        topicsById={topicsById}
        repliesById={repliesById}
        categoryNameBySlug={categoryNameBySlug}
        settledIds={settledPreviewIds}
        onNavigate={(path) => onNavigate(path)}
      />
    ),
    [topicsById, repliesById, categoryNameBySlug, settledPreviewIds, onNavigate],
  );

  // Post index map (#1 = OP, #2..N = replies in chronological order)
  const postLookup = useMemo(() => {
    const map = new Map<
      string,
      { id: string; pubkey: string; postIndex: number; excerpt: string }
    >();
    if (topic) {
      map.set(topic.id, {
        id: topic.id,
        pubkey: topic.pubkey,
        postIndex: 1,
        excerpt: topic.content.replace(/\s+/g, ' ').trim().slice(0, 95),
      });
    }
    replies.forEach((r, idx) => {
      map.set(r.id, {
        id: r.id,
        pubkey: r.pubkey,
        postIndex: idx + 2,
        excerpt: r.content.replace(/\s+/g, ' ').trim().slice(0, 95),
      });
    });
    return map;
  }, [topic, replies]);

  const hasResolvedTarget = Boolean(
    resolvedTargetPostId && postLookup.has(resolvedTargetPostId),
  );

  // Auto-scroll to and highlight a deeplinked message once it mounts in the DOM
  useEffect(() => {
    if (!resolvedTargetPostId) {
      scrolledKeyRef.current = null;
      setDismissedMissingTarget(null);
      return;
    }
    if (!hasResolvedTarget) return;

    const targetKey = `${resolvedTopicId}:${resolvedTargetPostId}:${focusTrigger}`;
    if (scrolledKeyRef.current === targetKey) return;

    const el = document.getElementById(`post-${resolvedTargetPostId}`);
    if (!el) return;

    scrolledKeyRef.current = targetKey;
    el.scrollIntoView?.({ behavior: getScrollBehavior(), block: 'center' });
    highlightPost(resolvedTargetPostId, 3200);
  }, [resolvedTopicId, resolvedTargetPostId, hasResolvedTarget, focusTrigger, highlightPost]);

  const jumpToPost = (postId: string) => {
    const el = document.getElementById(`post-${postId}`);
    if (el) {
      el.scrollIntoView?.({ behavior: getScrollBehavior(), block: 'center' });
      highlightPost(postId, 2400);
    }
    const nextTargetId = postId === resolvedTopicId ? undefined : postId;
    scrolledKeyRef.current = nextTargetId
      ? `${resolvedTopicId}:${nextTargetId}:${focusTrigger}`
      : null;
    onNavigate(buildTopicPostPath(resolvedTopicId, nextTargetId), { replace: true });
  };

  const scrollToComposer = () => {
    composerAnchorRef.current?.scrollIntoView?.({ behavior: getScrollBehavior(), block: 'center' });
  };

  const handleReplyTo = (target: {
    id: string;
    pubkey: string;
    kind: 11 | 1111;
    postIndex: number;
  }) => {
    setReplyTarget(target);
    scrollToComposer();
  };

  const handleQuote = (target: {
    id: string;
    pubkey: string;
    kind: 11 | 1111;
    postIndex: number;
    excerpt: string;
  }) => {
    setReplyTarget({
      id: target.id,
      pubkey: target.pubkey,
      kind: target.kind,
      postIndex: target.postIndex,
    });
    const quotedLines = target.excerpt
      .split('\n')
      .slice(0, 5)
      .map((line) => `> ${line}`)
      .join('\n');
    setReplyDraft((prev) => (prev ? `${prev}\n\n${quotedLines}\n\n` : `${quotedLines}\n\n`));
    scrollToComposer();
  };

  const handlePublishReply = async (resolvedContent?: string) => {
    const body = (resolvedContent ?? replyDraft).trim();
    if (!topic || !body) return;
    setSubmitting(true);
    setReplyError(null);
    try {
      await createReply({
        topic,
        parentId: replyTarget?.id ?? topic.id,
        parentAuthorPubkey: replyTarget?.pubkey ?? topic.pubkey,
        parentKind: replyTarget?.kind ?? 11,
        content: body,
      });
      setReplyDraft('');
      setReplyTarget(null);
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : 'Failed to publish reply.');
    } finally {
      setSubmitting(false);
    }
  };

  const threadParticipantPubkeys = useMemo(() => {
    const set = new Set<string>();
    if (topic) set.add(topic.pubkey);
    for (const r of replies) set.add(r.pubkey);
    return Array.from(set);
  }, [topic, replies]);

  const category = topic
    ? config.categories.find((c) => c.slug === topic.categorySlug)
    : undefined;

  // Build threaded tree for optional Threaded mode
  const childrenByParentId = useMemo(() => {
    const map = new Map<string, ParsedReply[]>();
    for (const r of replies) {
      const parentKey = r.parentId && postLookup.has(r.parentId) ? r.parentId : resolvedTopicId;
      const list = map.get(parentKey) ?? [];
      list.push(r);
      map.set(parentKey, list);
    }
    return map;
  }, [replies, postLookup, resolvedTopicId]);

  const renderReplyNode = (reply: ParsedReply, depth: number): React.ReactNode => {
    const info = postLookup.get(reply.id);
    const postIndex = info?.postIndex ?? 2;
    const parentInfo =
      reply.parentId && reply.parentId !== resolvedTopicId ? postLookup.get(reply.parentId) : null;
    const children = viewMode === 'threaded' ? childrenByParentId.get(reply.id) ?? [] : [];

    return (
      <div key={reply.id} className={depth > 0 ? 'threaded-branch' : undefined}>
        <PostCard
          id={reply.id}
          topicId={resolvedTopicId}
          pubkey={reply.pubkey}
          createdAt={reply.createdAt}
          content={reply.content}
          postIndex={postIndex}
          isOp={false}
          isHighlighted={highlightedId === reply.id}
          currentUserPubkey={pubkey}
          reactions={reactionsByTargetId.get(reply.id) ?? []}
          parentRef={
            parentInfo
              ? {
                  id: parentInfo.id,
                  authorPubkey: parentInfo.pubkey,
                  postIndex: parentInfo.postIndex,
                  excerpt: parentInfo.excerpt,
                }
              : null
          }
          onJumpToPost={jumpToPost}
          onReplyTo={handleReplyTo}
          onQuote={handleQuote}
          onToggleReaction={(emoji, existingId) =>
            toggleReaction({
              targetId: reply.id,
              targetAuthorPubkey: reply.pubkey,
              targetKind: 1111,
              topicId: resolvedTopicId,
              emoji,
              existingReactionEventId: existingId,
            })
          }
          onDelete={() => deleteOwnEvent(reply.id, NOSTR_KINDS.FORUM_REPLY)}
          onImageClick={(url, alt) => setLightbox({ url, alt })}
          onOpenTopic={(id) => onNavigate(`/t/${id}`)}
          onNavigate={onNavigate}
          forumLinkOptions={forumLinkOptions}
          renderForumPostPreview={renderForumPostPreview}
        />
        {children.map((child) => renderReplyNode(child, Math.min(depth + 1, 4)))}
      </div>
    );
  };

  if (!isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="this thread"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  const isThreadSynced = syncedTopicId === resolvedTopicId && !threadLoading;

  if (!topic) {
    return (
      <div className="container page-section">
        <div className="panel-elevated" style={{ padding: '2.2rem', textAlign: 'center' }}>
          {!isThreadSynced ? (
            <span className="mono-label muted">LOADING TOPIC FROM EXCLUSIVE RELAY…</span>
          ) : (
            <>
              <h1 className="display" style={{ fontSize: '2.1rem', marginBottom: '0.65rem' }}>
                Topic not found
              </h1>
              <p style={{ color: 'var(--ink-2)', marginBottom: '1.25rem' }}>
                This topic may have been deleted by its author or does not exist on this relay.
              </p>
              <button type="button" className="btn btn-sm" onClick={() => onNavigate('/')}>
                ← BACK TO FORUMS
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const showMissingTargetNotice =
    isThreadSynced &&
    Boolean(resolvedTargetPostId) &&
    !hasResolvedTarget &&
    dismissedMissingTarget !== resolvedTargetPostId;

  const catIndex = category ? String(category.order).padStart(2, '0') : '00';
  const renderedReplies =
    viewMode === 'threaded' ? childrenByParentId.get(resolvedTopicId) ?? [] : replies;

  return (
    <div className="container page-section">
      {/* Breadcrumb */}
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
        <a
          href={`/c/${topic.categorySlug}`}
          onClick={(e) => {
            e.preventDefault();
            onNavigate(`/c/${topic.categorySlug}`);
          }}
        >
          {catIndex} {(category?.name ?? topic.categorySlug).toUpperCase()}
        </a>
        <span className="sep">/</span>
        <span>TOPIC</span>
      </nav>

      {/* Thread Masthead */}
      <header className="thread-masthead thread-masthead--with-spotlight">
        <div className="thread-masthead-main">
          <h1 className="thread-h1">{topic.title}</h1>
          <ul className="middot-meta">
            <li>
              STARTED BY{' '}
              <AuthorName
                pubkey={topic.pubkey}
                profile={topicAuthorProfile}
                onNavigate={onNavigate}
              />
            </li>
            <li>
              {replies.length} {replies.length === 1 ? 'REPLY' : 'REPLIES'}
            </li>
            <li>{formatRelativeTime(topic.createdAt)}</li>
            <li style={{ color: 'var(--olive)' }}>NIP-70 PROTECTED</li>
          </ul>
        </div>
        <CommunityAdBanner onNavigate={onNavigate} />
      </header>

      {showMissingTargetNotice && (
        <div className="deeplink-notice" role="status" data-testid="deeplink-missing-notice">
          <span>
            The linked message could not be found in this thread — it may have been deleted or is
            not available on this relay.
          </span>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={() => {
              setDismissedMissingTarget(resolvedTargetPostId ?? null);
              onNavigate(buildTopicPostPath(resolvedTopicId), { replace: true });
            }}
          >
            DISMISS
          </button>
        </div>
      )}

      {/* Original Post (#1) */}
      <PostCard
        id={topic.id}
        topicId={topic.id}
        pubkey={topic.pubkey}
        createdAt={topic.createdAt}
        content={topic.content}
        postIndex={1}
        isOp
        isHighlighted={highlightedId === topic.id}
        currentUserPubkey={pubkey}
        reactions={reactionsByTargetId.get(topic.id) ?? []}
        onJumpToPost={jumpToPost}
        onReplyTo={handleReplyTo}
        onQuote={handleQuote}
        onToggleReaction={(emoji, existingId) =>
          toggleReaction({
            targetId: topic.id,
            targetAuthorPubkey: topic.pubkey,
            targetKind: 11,
            topicId: topic.id,
            emoji,
            existingReactionEventId: existingId,
          })
        }
        onDelete={async () => {
          await deleteOwnEvent(topic.id, NOSTR_KINDS.FORUM_TOPIC);
          onNavigate(`/c/${topic.categorySlug}`);
        }}
        onImageClick={(url, alt) => setLightbox({ url, alt })}
        onOpenTopic={(id) => onNavigate(`/t/${id}`)}
        onNavigate={onNavigate}
        forumLinkOptions={forumLinkOptions}
        renderForumPostPreview={renderForumPostPreview}
      />

      {/* Replies Stream Header */}
      <div className="sec-head" style={{ marginTop: '2rem' }}>
        <div className="sec-head-left">
          <span className="sec-index">02 / REPLIES ({replies.length})</span>
          <h2 className="sec-title">Discussion</h2>
        </div>

        <div className="seg-tabs" style={{ border: '1px solid var(--line-strong)' }}>
          <button
            type="button"
            className={`seg-tab ${viewMode === 'flat' ? 'active' : ''}`}
            onClick={() => setViewMode('flat')}
          >
            CHRONOLOGICAL
          </button>
          <button
            type="button"
            className={`seg-tab ${viewMode === 'threaded' ? 'active' : ''}`}
            onClick={() => setViewMode('threaded')}
          >
            THREADED
          </button>
        </div>
      </div>

      {replies.length === 0 ? (
        <div
          className="panel"
          style={{ padding: '1.4rem 1.25rem', marginBottom: '1.5rem', color: 'var(--muted)' }}
        >
          No replies yet. Add the first response below.
        </div>
      ) : (
        <div style={{ marginBottom: '1.75rem' }}>
          {renderedReplies.map((reply) => renderReplyNode(reply, 0))}
        </div>
      )}

      {/* Anchored Reply Composer */}
      <div ref={composerAnchorRef} style={{ marginTop: '2rem' }}>
        <div className="sec-head">
          <div className="sec-head-left">
            <span className="sec-index">03 / REPLY</span>
            <h2 className="sec-title">
              Add to the <em>ledger</em>
            </h2>
          </div>
        </div>

        <PostComposer
          value={replyDraft}
          onChange={setReplyDraft}
          onSubmit={handlePublishReply}
          submitLabel="PUBLISH REPLY"
          submitting={submitting}
          error={replyError}
          priorityPubkeys={threadParticipantPubkeys}
          memberPubkeys={memberPubkeys}
          postCountByAuthor={postCountByAuthor}
          currentUserPubkey={pubkey}
          replyBanner={
            replyTarget
              ? {
                  authorName: getDisplayName(replyTarget.pubkey, replyTargetProfile),
                  postIndex: replyTarget.postIndex,
                  onClear: () => setReplyTarget(null),
                }
              : null
          }
        />
      </div>

      <ImageLightbox
        url={lightbox?.url ?? null}
        alt={lightbox?.alt}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
};
