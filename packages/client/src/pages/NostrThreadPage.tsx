import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  formatGrains,
  formatXslFromGrains,
  pubkeyToNpub,
  SCRUPLE_SYMBOL,
  stripVariationSelectorPayloads,
  truncateNpub,
  type NostrPublicProfileDTO,
  type NostrReplyNodeDTO,
  type NostrThreadResponseDTO,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { ContentRenderer } from '../components/ContentRenderer';

function profilePath(pubkey: string): string {
  try {
    return `/nostr/u/${pubkeyToNpub(pubkey)}`;
  } catch {
    return `/nostr/u/${pubkey}`;
  }
}
import { EmojiPicker } from '../components/EmojiPicker';
import { ImageLightbox } from '../components/ImageLightbox';
import { NostrNoteCard } from '../components/NostrNoteCard';
import { NostrReplyComposer } from '../components/NostrReplyComposer';
import { formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { fetchNostrThread } from '../lib/nostr-api';
import {
  hydratePublicProfilesIntoPool,
  publishPublicDeletion,
  publishPublicReaction,
} from '../lib/public-nostr';
import { useAuth } from '../state/AuthContext';

interface NostrThreadPageProps {
  eventId: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

interface ReplyTreeBranch {
  node: NostrReplyNodeDTO;
  children: ReplyTreeBranch[];
}

function toAvatarProfile(p?: NostrPublicProfileDTO | null) {
  if (!p) return null;
  return {
    pubkey: p.pubkey,
    npub: p.npub,
    name: p.name ?? undefined,
    displayName: p.displayName ?? undefined,
    picture: p.picture ?? undefined,
    nip05: p.nip05 ?? undefined,
    about: p.about ?? undefined,
    lud16: p.lud16 ?? undefined,
    updatedAt: p.updatedAt,
  };
}

function displayLabel(pubkey: string, profiles: Record<string, NostrPublicProfileDTO>): string {
  const p = profiles[pubkey];
  if (p?.displayName?.trim()) return p.displayName.trim();
  if (p?.name?.trim()) return p.name.trim();
  return truncateNpub(pubkey, 10, 6);
}

/** Build a clean nested tree across BOTH kind:1 (NIP-10) and kind:1111 (NIP-22) replies. */
function buildReplyTree(
  rootId: string,
  replies: readonly NostrReplyNodeDTO[],
): ReplyTreeBranch[] {
  const byId = new Map<string, ReplyTreeBranch>();
  for (const node of replies) {
    byId.set(node.eventId, { node, children: [] });
  }

  const topLevel: ReplyTreeBranch[] = [];
  for (const node of replies) {
    const branch = byId.get(node.eventId)!;
    const parent =
      node.parentEventId &&
      node.parentEventId !== rootId &&
      node.parentEventId !== node.eventId
        ? byId.get(node.parentEventId)
        : undefined;
    if (parent) {
      parent.children.push(branch);
    } else {
      topLevel.push(branch);
    }
  }

  return topLevel;
}

const ReplyBranchView: React.FC<{
  branch: ReplyTreeBranch;
  depth: number;
  rootId: string;
  rootKind: number;
  rootPubkey: string;
  focusEventId: string;
  profiles: Record<string, NostrPublicProfileDTO>;
  targetRelays: readonly string[];
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onImageClick: (url: string, alt?: string) => void;
  onReload: () => void;
}> = ({
  branch,
  depth,
  rootId,
  rootKind,
  rootPubkey,
  focusEventId,
  profiles,
  targetRelays,
  onNavigate,
  onOpenAuth,
  onImageClick,
  onReload,
}) => {
  const { node } = branch;
  const { signer, pubkey: viewerPubkey } = useAuth();
  const [replyOpen, setReplyOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busyEmoji, setBusyEmoji] = useState<string | null>(null);

  const authorProfile = profiles[node.pubkey] ?? null;
  const authorName = displayLabel(node.pubkey, profiles);
  const isFocused = node.eventId === focusEventId;

  const handleReact = async (emoji: string, myEventId?: string | null) => {
    if (!signer || !viewerPubkey) {
      onOpenAuth();
      return;
    }
    if (busyEmoji) return;
    setBusyEmoji(emoji);
    try {
      if (myEventId) {
        await publishPublicDeletion({
          signer,
          authorPubkey: viewerPubkey,
          targetId: myEventId,
          targetKind: 7,
          targetRelays,
        });
      } else {
        await publishPublicReaction({
          signer,
          authorPubkey: viewerPubkey,
          targetId: node.eventId,
          targetPubkey: node.pubkey,
          targetKind: node.kind,
          emoji,
          relayHint: node.relayHint,
          targetRelays,
        });
      }
      onReload();
    } finally {
      setBusyEmoji(null);
      setPickerOpen(false);
    }
  };

  return (
    <div
      className={`nostr-reply-branch ${depth > 0 ? 'nested' : ''}`}
      style={{ marginLeft: depth > 0 ? `${Math.min(depth, 4) * 1.15}rem` : 0 }}
    >
      <article
        className={`nostr-reply-card ${isFocused ? 'focused' : ''}`}
        data-testid="nostr-thread-reply"
        data-reply-kind={node.kind}
      >
        <header className="nostr-note-head">
          <a
            href={profilePath(node.pubkey)}
            className="nostr-note-author"
            onClick={(e) => {
              e.preventDefault();
              onNavigate(profilePath(node.pubkey));
            }}
          >
            <Avatar pubkey={node.pubkey} profile={toAvatarProfile(authorProfile)} size={30} />
            <div className="nostr-note-author-meta">
              <div className="nostr-note-name-row">
                <span className="nostr-note-name">{authorName}</span>
                {authorProfile?.tipsEnabled && (
                  <span className="badge badge-olive nostr-tip-ready-badge">
                    <span className="glyph">{SCRUPLE_SYMBOL}</span>
                  </span>
                )}
              </div>
              <div className="nostr-note-sub mono-micro muted">
                <time title={formatExactTimestamp(node.createdAt)}>
                  {formatRelativeTime(node.createdAt)}
                </time>
              </div>
            </div>
          </a>

          <div className="nostr-note-badges">
            <span
              className={`badge ${node.kind === 1111 ? 'badge-gold' : 'badge-neutral'}`}
              title={
                node.kind === 1111
                  ? 'NIP-22 Scoped Comment (kind:1111)'
                  : 'NIP-10 Note Reply (kind:1)'
              }
            >
              {node.kind === 1111 ? 'kind:1111 · NIP-22' : 'kind:1 · NIP-10'}
            </span>
            {node.tipGrainsTotal > 0 && (
              <span
                className="badge badge-rust"
                title={`${formatGrains(node.tipGrainsTotal)} across ${node.tipCount} tip(s)`}
              >
                <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
                {formatXslFromGrains(node.tipGrainsTotal)}
              </span>
            )}
          </div>
        </header>

        <div className="nostr-note-body">
          <ContentRenderer
            content={stripVariationSelectorPayloads(node.content)}
            onNavigate={onNavigate}
            onImageClick={onImageClick}
            onOpenTopic={(eid) => onNavigate(`/nostr/thread/${eid}`)}
            enableUrlPreviews={true}
          />
        </div>

        <footer className="nostr-note-foot">
          <div className="nostr-note-actions">
            <button
              type="button"
              className={`nostr-action-btn ${replyOpen ? 'active' : ''}`}
              onClick={() => setReplyOpen((v) => !v)}
            >
              ↩ REPLY
            </button>

            <div className="nostr-inline-reactions">
              {node.reactions.map((rx) => (
                <button
                  key={rx.emoji}
                  type="button"
                  className={`nostr-rx-pill ${rx.myEventId ? 'active' : ''}`}
                  disabled={busyEmoji !== null}
                  onClick={() => void handleReact(rx.emoji, rx.myEventId)}
                >
                  <span>{rx.emoji}</span>
                  <span className="mono tabular">{rx.count}</span>
                </button>
              ))}
              <button
                type="button"
                className="nostr-action-btn"
                disabled={busyEmoji !== null}
                onClick={() => {
                  if (!signer || !viewerPubkey) {
                    onOpenAuth();
                    return;
                  }
                  setPickerOpen((v) => !v);
                }}
              >
                + REACT
              </button>
              {pickerOpen && (
                <div className="nostr-rx-popover">
                  <EmojiPicker
                    onSelect={(emoji) => {
                      const mine = node.reactions.find((r) => r.emoji === emoji)?.myEventId ?? null;
                      void handleReact(emoji, mine);
                    }}
                    onClose={() => setPickerOpen(false)}
                  />
                </div>
              )}
            </div>
          </div>
        </footer>

        {replyOpen && (
          <div className="nostr-inline-composer-wrap">
            <NostrReplyComposer
              compact
              replyTo={{
                rootId,
                rootKind,
                rootPubkey,
                parentId: node.eventId,
                parentKind: node.kind,
                parentPubkey: node.pubkey,
                parentAuthorLabel: authorName,
                relayHint: node.relayHint,
                targetRelays,
              }}
              onOpenAuth={onOpenAuth}
              onPublished={() => {
                setReplyOpen(false);
                onReload();
              }}
              onCancel={() => setReplyOpen(false)}
            />
          </div>
        )}
      </article>

      {branch.children.map((child) => (
        <ReplyBranchView
          key={child.node.eventId}
          branch={child}
          depth={depth + 1}
          rootId={rootId}
          rootKind={rootKind}
          rootPubkey={rootPubkey}
          focusEventId={focusEventId}
          profiles={profiles}
          targetRelays={targetRelays}
          onNavigate={onNavigate}
          onOpenAuth={onOpenAuth}
          onImageClick={onImageClick}
          onReload={onReload}
        />
      ))}
    </div>
  );
};

export const NostrThreadPage: React.FC<NostrThreadPageProps> = ({
  eventId,
  onNavigate,
  onOpenAuth,
}) => {
  const { pubkey: viewerPubkey } = useAuth();
  const [thread, setThread] = useState<NostrThreadResponseDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [kindFilter, setKindFilter] = useState<'all' | '1' | '1111'>('all');
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; alt?: string } | null>(null);

  const loadThread = useCallback(
    async (refresh = false) => {
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const data = await fetchNostrThread(eventId, { refresh, viewerPubkey });
        hydratePublicProfilesIntoPool(data.profiles);
        setThread(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load Nostr thread.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [eventId, viewerPubkey],
  );

  useEffect(() => {
    void loadThread(false);
  }, [loadThread]);

  const filteredReplies = useMemo(() => {
    if (!thread) return [];
    if (kindFilter === '1') return thread.replies.filter((r) => r.kind === 1);
    if (kindFilter === '1111') return thread.replies.filter((r) => r.kind === 1111);
    return thread.replies;
  }, [thread, kindFilter]);

  const tree = useMemo(() => {
    if (!thread) return [];
    const rootId = thread.root?.eventId ?? thread.focusEventId;
    return buildReplyTree(rootId, filteredReplies);
  }, [thread, filteredReplies]);

  const k1Count = thread?.replies.filter((r) => r.kind === 1).length ?? 0;
  const k1111Count = thread?.replies.filter((r) => r.kind === 1111).length ?? 0;

  return (
    <div className="container nostr-page" data-testid="nostr-thread-page">
      <div className="nostr-thread-topbar">
        <button
          type="button"
          className="btn btn-subtle btn-sm"
          onClick={() => onNavigate('/nostr/feed')}
        >
          ← BACK TO SCRUPLE NOSTR FEED
        </button>

        <button
          type="button"
          className="btn btn-subtle btn-sm"
          disabled={refreshing}
          onClick={() => void loadThread(true)}
        >
          {refreshing ? 'QUERYING INBOX RELAYS…' : '↻ FETCH LATEST FROM RELAYS'}
        </button>
      </div>

      {error && (
        <div className="alert alert-rust" style={{ marginBottom: '1rem' }}>
          {error}
        </div>
      )}

      {loading && !thread ? (
        <div className="nostr-panel nostr-empty muted">Loading thread from SQLite archive…</div>
      ) : thread?.root ? (
        <div className="nostr-section-stack">
          <NostrNoteCard
            item={thread.root}
            profiles={thread.profiles}
            targetRelays={thread.targetRelays}
            hideThreadLink
            onNavigate={onNavigate}
            onOpenAuth={onOpenAuth}
            onImageClick={(url, alt) => setLightbox({ url, alt })}
            onInteraction={() => void loadThread(false)}
          />

          {/* Main reply composer targeting the root event */}
          <NostrReplyComposer
            replyTo={{
              rootId: thread.root.eventId,
              rootKind: thread.root.kind,
              rootPubkey: thread.root.pubkey,
              parentId: thread.root.eventId,
              parentKind: thread.root.kind,
              parentPubkey: thread.root.pubkey,
              parentAuthorLabel: displayLabel(thread.root.pubkey, thread.profiles),
              relayHint: thread.root.relayHint,
              targetRelays: thread.targetRelays,
            }}
            onOpenAuth={onOpenAuth}
            onPublished={() => void loadThread(false)}
          />

          {/* Replies header + kind:1 / kind:1111 filter */}
          <div className="nostr-section-header">
            <div>
              <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                UNIFIED NIP-10 &amp; NIP-22 THREAD
              </span>
              <h2 className="nostr-h2">
                Replies ({thread.replies.length})
              </h2>
            </div>

            <div className="nostr-period-pills">
              <button
                type="button"
                className={`nostr-period-pill ${kindFilter === 'all' ? 'active' : ''}`}
                onClick={() => setKindFilter('all')}
              >
                ALL ({thread.replies.length})
              </button>
              <button
                type="button"
                className={`nostr-period-pill ${kindFilter === '1' ? 'active' : ''}`}
                onClick={() => setKindFilter('1')}
              >
                KIND:1 ({k1Count})
              </button>
              <button
                type="button"
                className={`nostr-period-pill ${kindFilter === '1111' ? 'active' : ''}`}
                onClick={() => setKindFilter('1111')}
              >
                KIND:1111 ({k1111Count})
              </button>
            </div>
          </div>

          {tree.length > 0 ? (
            <div className="nostr-reply-tree">
              {tree.map((branch) => (
                <ReplyBranchView
                  key={branch.node.eventId}
                  branch={branch}
                  depth={0}
                  rootId={thread.root!.eventId}
                  rootKind={thread.root!.kind}
                  rootPubkey={thread.root!.pubkey}
                  focusEventId={thread.focusEventId}
                  profiles={thread.profiles}
                  targetRelays={thread.targetRelays}
                  onNavigate={onNavigate}
                  onOpenAuth={onOpenAuth}
                  onImageClick={(url, alt) => setLightbox({ url, alt })}
                  onReload={() => void loadThread(false)}
                />
              ))}
            </div>
          ) : (
            <div className="nostr-panel nostr-empty muted">
              No {kindFilter === 'all' ? '' : `kind:${kindFilter} `}replies stored for this note
              yet. Be the first to reply above or click <strong>FETCH LATEST FROM RELAYS</strong>.
            </div>
          )}
        </div>
      ) : (
        <div className="nostr-panel nostr-empty">
          <p>Event {eventId.slice(0, 12)}… was not found in the local archive or seed relays.</p>
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginTop: '0.75rem' }}
            onClick={() => void loadThread(true)}
          >
            RETRY RELAY LOOKUP
          </button>
        </div>
      )}

      <ImageLightbox
        url={lightbox?.url ?? null}
        alt={lightbox?.alt}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
};
