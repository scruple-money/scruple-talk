import React, { useEffect, useMemo, useRef, useState } from 'react';
import { nip19 } from 'nostr-tools';
import {
  extractStegoPeanutTokens,
  formatGrains,
  formatXslFromGrains,
  safeExcerpt,
  SCRUPLE_SYMBOL,
  SCRUPLE_TIP_KIND,
  stripVariationSelectorPayloads,
  truncateNpub,
  type NostrFeedItemDTO,
  type NostrPublicProfileDTO,
  type NostrReactionSummaryDTO,
} from '@scruple-talk/shared';
import { copyToClipboard, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import {
  publishPublicDeletion,
  publishPublicReaction,
  type PublicPublishOutcome,
} from '../lib/public-nostr';
import { useAuth } from '../state/AuthContext';
import { Avatar } from './Avatar';
import { ContentRenderer } from './ContentRenderer';
import { EmojiPicker } from './EmojiPicker';
import { NostrReplyComposer } from './NostrReplyComposer';

function nostrProfilePath(pubkey: string): string {
  try {
    return `/nostr/u/${nip19.npubEncode(pubkey)}`;
  } catch {
    return `/nostr/u/${pubkey}`;
  }
}

interface NostrNoteCardProps {
  item: NostrFeedItemDTO;
  profiles: Record<string, NostrPublicProfileDTO>;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onImageClick?: (url: string, alt?: string) => void;
  onInteraction?: () => void;
  hideThreadLink?: boolean;
  targetRelays?: readonly string[];
}

function toUserProfileCompat(p?: NostrPublicProfileDTO | null) {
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

function profileDisplayLabel(pubkey: string, profiles: Record<string, NostrPublicProfileDTO>): string {
  const p = profiles[pubkey];
  if (p?.displayName?.trim()) return p.displayName.trim();
  if (p?.name?.trim()) return p.name.trim();
  return truncateNpub(pubkey, 10, 6);
}

const QUICK_EMOJIS = ['❤️', '🔥', '℈', '⚡', '🫡'];

export const NostrNoteCard: React.FC<NostrNoteCardProps> = ({
  item,
  profiles,
  onNavigate,
  onOpenAuth,
  onImageClick,
  onInteraction,
  hideThreadLink = false,
  targetRelays,
}) => {
  const { signer, pubkey: viewerPubkey } = useAuth();
  const [reactions, setReactions] = useState<NostrReactionSummaryDTO[]>(item.reactions);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busyEmoji, setBusyEmoji] = useState<string | null>(null);
  const [replyOpen, setReplyOpen] = useState(false);
  const [tipsExpanded, setTipsExpanded] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [copiedPeanutIdx, setCopiedPeanutIdx] = useState<number | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  const peanuts = useMemo(() => extractStegoPeanutTokens(item.content), [item.content]);
  const cleanContent = useMemo(
    () => stripVariationSelectorPayloads(item.content),
    [item.content],
  );

  useEffect(() => {
    setReactions(item.reactions);
  }, [item.reactions]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [pickerOpen]);

  const authorProfile = profiles[item.pubkey] ?? null;
  const authorName = profileDisplayLabel(item.pubkey, profiles);
  const isTipCard = item.kind === SCRUPLE_TIP_KIND && item.tipDetail;
  const tipRecipientName = isTipCard
    ? profileDisplayLabel(item.tipDetail!.recipientPubkey, profiles)
    : null;

  const handleToggleReaction = async (emoji: string, myEventId?: string | null) => {
    if (!signer || !viewerPubkey) {
      onOpenAuth();
      return;
    }
    if (busyEmoji) return;
    setBusyEmoji(emoji);
    setActionMsg(null);

    try {
      if (myEventId) {
        await publishPublicDeletion({
          signer,
          authorPubkey: viewerPubkey,
          targetId: myEventId,
          targetKind: 7,
          targetRelays: targetRelays ?? (item.relayHint ? [item.relayHint] : []),
        });
        setReactions((prev) =>
          prev
            .map((r) =>
              r.emoji === emoji
                ? {
                    ...r,
                    count: Math.max(0, r.count - 1),
                    pubkeys: r.pubkeys.filter((pk) => pk !== viewerPubkey),
                    myEventId: null,
                  }
                : r,
            )
            .filter((r) => r.count > 0),
        );
      } else {
        const res = await publishPublicReaction({
          signer,
          authorPubkey: viewerPubkey,
          targetId: item.eventId,
          targetPubkey: item.pubkey,
          targetKind: item.kind,
          emoji,
          relayHint: item.relayHint,
          targetRelays: targetRelays ?? (item.relayHint ? [item.relayHint] : []),
        });
        setReactions((prev) => {
          const exists = prev.find((r) => r.emoji === emoji);
          if (exists) {
            return prev.map((r) =>
              r.emoji === emoji
                ? {
                    ...r,
                    count: r.pubkeys.includes(viewerPubkey) ? r.count : r.count + 1,
                    pubkeys: r.pubkeys.includes(viewerPubkey)
                      ? r.pubkeys
                      : [...r.pubkeys, viewerPubkey],
                    myEventId: res.event.id,
                  }
                : r,
            );
          }
          return [
            ...prev,
            { emoji, count: 1, pubkeys: [viewerPubkey], myEventId: res.event.id },
          ];
        });
        setActionMsg(`Reacted ${emoji} (${res.relaysSucceeded}/${res.relaysAttempted} relays)`);
      }
      onInteraction?.();
    } catch (err) {
      setActionMsg(err instanceof Error ? err.message : 'Reaction failed.');
    } finally {
      setBusyEmoji(null);
      setPickerOpen(false);
    }
  };

  const handleCopyNevent = async () => {
    try {
      const encoded = nip19.neventEncode({
        id: item.eventId,
        author: item.pubkey,
        kind: item.kind,
        relays: item.relayHint ? [item.relayHint] : [],
      });
      const ok = await copyToClipboard(`nostr:${encoded}`);
      if (ok) {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 1600);
      }
    } catch {
      await copyToClipboard(item.eventId);
    }
  };

  const handleReplyPublished = (_outcome: PublicPublishOutcome) => {
    setReplyOpen(false);
    onInteraction?.();
  };

  const threadHref = `/nostr/thread/${item.eventId}`;

  return (
    <article
      className={`nostr-note-card ${isTipCard ? 'nostr-note-card-tip' : ''}`}
      data-testid="nostr-note-card"
      data-event-id={item.eventId}
    >
      <header className="nostr-note-head">
        <a
          href={nostrProfilePath(item.pubkey)}
          className="nostr-note-author"
          onClick={(e) => {
            e.preventDefault();
            onNavigate(nostrProfilePath(item.pubkey));
          }}
        >
          <Avatar pubkey={item.pubkey} profile={toUserProfileCompat(authorProfile)} size={36} />
          <div className="nostr-note-author-meta">
            <div className="nostr-note-name-row">
              <span className="nostr-note-name">{authorName}</span>
              {authorProfile?.tipsEnabled && (
                <span
                  className="badge badge-olive nostr-tip-ready-badge"
                  title={`Scruple Tips enabled (${authorProfile.tipConfigSource === 'kind10022' ? 'kind:10022' : 'legacy kind:0'})`}
                >
                  <span className="glyph">{SCRUPLE_SYMBOL}</span> TIPS ON
                </span>
              )}
            </div>
            <div className="nostr-note-sub mono-micro muted">
              {authorProfile?.nip05 ? (
                <span style={{ color: 'var(--olive)' }}>✓ {authorProfile.nip05}</span>
              ) : (
                <span>{truncateNpub(item.pubkey, 10, 6)}</span>
              )}
              <span>·</span>
              <time title={formatExactTimestamp(item.createdAt)}>
                {formatRelativeTime(item.createdAt)}
              </time>
            </div>
          </div>
        </a>

        <div className="nostr-note-badges">
          <span
            className={`badge ${
              item.kind === 1111
                ? 'badge-gold'
                : item.kind === SCRUPLE_TIP_KIND
                  ? 'badge-rust'
                  : 'badge-neutral'
            }`}
            title={
              item.kind === 1111
                ? 'NIP-22 Comment (kind:1111)'
                : item.kind === SCRUPLE_TIP_KIND
                  ? 'Scruple eCash Tip (kind:9322)'
                  : 'Short Text Note (kind:1)'
            }
          >
            kind:{item.kind}
          </span>
          {item.tipGrainsTotal > 0 && !isTipCard && (
            <button
              type="button"
              className="badge badge-rust nostr-tip-pill-btn"
              onClick={() => setTipsExpanded((v) => !v)}
              title={`${formatGrains(item.tipGrainsTotal)} across ${item.tipCount} verified tip(s)`}
            >
              <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
              {formatXslFromGrains(item.tipGrainsTotal)} ({item.tipCount})
            </button>
          )}
        </div>
      </header>

      {/* Dedicated Scruple Tip banner for kind:9322 activity cards */}
      {isTipCard && item.tipDetail && (
        <div className="nostr-tip-banner">
          <div className="nostr-tip-banner-main">
            <span className="nostr-tip-amount mono tabular">
              <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
              {formatXslFromGrains(
                item.tipDetail.verifiedGrains > 0
                  ? item.tipDetail.verifiedGrains
                  : item.tipDetail.decodedAmountGrains,
              )}
            </span>
            <span className="mono-micro muted">
              ({formatGrains(
                item.tipDetail.verifiedGrains > 0
                  ? item.tipDetail.verifiedGrains
                  : item.tipDetail.decodedAmountGrains,
              )})
            </span>
            <span className="nostr-tip-arrow">→</span>
            <a
              href={nostrProfilePath(item.tipDetail.recipientPubkey)}
              className="nostr-tip-recipient"
              onClick={(e) => {
                e.preventDefault();
                onNavigate(nostrProfilePath(item.tipDetail!.recipientPubkey));
              }}
            >
              {tipRecipientName}
            </a>
          </div>
          <div className="nostr-tip-banner-meta">
            <span
              className={`badge ${
                item.tipDetail.status === 'verified' ? 'badge-olive' : 'badge-gold'
              }`}
            >
              {item.tipDetail.status === 'verified'
                ? item.tipDetail.saltVerified
                  ? '✓ P2PK + SALT VERIFIED'
                  : '✓ P2PK VERIFIED'
                : item.tipDetail.status.replace('_', ' ').toUpperCase()}
            </span>
            {item.tipDetail.fedUrl && (
              <span className="mono-micro muted">
                {item.tipDetail.fedUrl.replace(/^https?:\/\//, '')}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Main content */}
      {cleanContent.trim().length > 0 && (
        <div className="nostr-note-body">
          <ContentRenderer
            content={cleanContent}
            onNavigate={onNavigate}
            onImageClick={onImageClick}
            onOpenTopic={(eid) => onNavigate(`/nostr/thread/${eid}`)}
            enableUrlPreviews={true}
          />
        </div>
      )}

      {/* Embedded Steganographic Scruple eCash Peanut Token(s) */}
      {peanuts.length > 0 && (
        <div className="nostr-peanut-stack" data-testid="nostr-peanut-badge">
          {peanuts.map((p, idx) => (
            <div key={`${p.fedId}-${idx}`} className="nostr-peanut-card">
              <div className="nostr-peanut-main">
                <span className="nostr-peanut-carrier" aria-hidden="true">
                  {p.carrier}
                </span>
                <span className="mono-micro" style={{ color: 'var(--olive)', fontWeight: 600 }}>
                  EMBEDDED ECASH PEANUT
                </span>
                <span className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 700 }}>
                  {formatGrains(p.amountGrains)}
                </span>
                <span className="mono-micro muted">
                  ({formatXslFromGrains(p.amountGrains)} {SCRUPLE_SYMBOL})
                </span>
                <span className={`badge ${p.isP2pkLocked ? 'badge-olive' : 'badge-gold'}`}>
                  {p.isP2pkLocked ? 'P2PK LOCKED' : 'BEARER TOKEN'}
                </span>
              </div>
              <div className="nostr-peanut-sub">
                {p.memo && <span className="muted small">“{p.memo}”</span>}
                {p.gatewayUrl && (
                  <span className="mono-micro muted">
                    {p.gatewayUrl.replace(/^https?:\/\//, '')}
                  </span>
                )}
                <button
                  type="button"
                  className="nostr-copy-chip mono"
                  onClick={async () => {
                    const ok = await copyToClipboard(p.token);
                    if (ok) {
                      setCopiedPeanutIdx(idx);
                      setTimeout(() => setCopiedPeanutIdx(null), 1600);
                    }
                  }}
                >
                  {copiedPeanutIdx === idx ? 'TOKEN COPIED ✓' : 'COPY SCASHA'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Embedded snippet of the tipped note when viewing a kind:9322 tip card */}
      {isTipCard && item.targetNoteSnippet && (
        <a
          href={`/nostr/thread/${item.targetNoteSnippet.eventId}`}
          className="nostr-quoted-snippet"
          onClick={(e) => {
            e.preventDefault();
            onNavigate(`/nostr/thread/${item.targetNoteSnippet!.eventId}`);
          }}
        >
          <div className="mono-micro muted" style={{ marginBottom: '0.25rem' }}>
            TIPPED NOTE (kind:{item.targetNoteSnippet.kind}) BY{' '}
            {profileDisplayLabel(item.targetNoteSnippet.pubkey, profiles)}
          </div>
          <p className="nostr-quoted-text">
            {safeExcerpt(item.targetNoteSnippet.content, 240)}
          </p>
        </a>
      )}

      {/* Expandable list of verified Scruple tips received on this note */}
      {tipsExpanded && item.recentTips.length > 0 && (
        <div className="nostr-tips-drawer">
          <div className="mono-micro" style={{ color: 'var(--rust)', marginBottom: '0.4rem' }}>
            SCRUPLE TIPS ON THIS NOTE ({item.recentTips.length})
          </div>
          {item.recentTips.map((tp) => (
            <div key={tp.eventId} className="nostr-tips-drawer-row">
              <a
                href={nostrProfilePath(tp.senderPubkey)}
                className="author-link"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate(nostrProfilePath(tp.senderPubkey));
                }}
              >
                {profileDisplayLabel(tp.senderPubkey, profiles)}
              </a>
              <span className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 600 }}>
                {formatGrains(tp.verifiedGrains > 0 ? tp.verifiedGrains : tp.decodedAmountGrains)}
              </span>
              {tp.saltVerified && <span className="badge badge-olive">SALT ✓</span>}
              {tp.message && <span className="muted">“{tp.message}”</span>}
            </div>
          ))}
        </div>
      )}

      {/* Action & reaction footer */}
      <footer className="nostr-note-foot">
        <div className="nostr-note-actions">
          {!hideThreadLink && (
            <a
              href={threadHref}
              className="nostr-action-btn"
              data-testid="nostr-open-thread-btn"
              onClick={(e) => {
                e.preventDefault();
                onNavigate(threadHref);
              }}
            >
              <span>💬</span>
              <span className="mono tabular">
                {item.replyCount} {item.replyCount === 1 ? 'REPLY' : 'REPLIES'}
              </span>
              {(item.kind1ReplyCount > 0 || item.kind1111ReplyCount > 0) && (
                <span className="mono-micro muted">
                  ({item.kind1ReplyCount}·k1 / {item.kind1111ReplyCount}·k1111)
                </span>
              )}
            </a>
          )}

          <button
            type="button"
            className={`nostr-action-btn ${replyOpen ? 'active' : ''}`}
            data-testid="nostr-inline-reply-btn"
            onClick={() => setReplyOpen((v) => !v)}
          >
            <span>↩</span>
            <span>REPLY</span>
          </button>

          {/* Reactions */}
          <div className="nostr-inline-reactions" ref={pickerRef}>
            {reactions.map((rx) => (
              <button
                key={rx.emoji}
                type="button"
                className={`nostr-rx-pill ${rx.myEventId ? 'active' : ''}`}
                disabled={busyEmoji !== null}
                onClick={() => void handleToggleReaction(rx.emoji, rx.myEventId)}
                title={rx.myEventId ? `Remove ${rx.emoji}` : `React with ${rx.emoji}`}
              >
                <span>{rx.emoji}</span>
                <span className="mono tabular">{rx.count}</span>
              </button>
            ))}

            <button
              type="button"
              className="nostr-action-btn"
              disabled={busyEmoji !== null}
              data-testid="nostr-react-btn"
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
                <div className="nostr-rx-quick-row">
                  {QUICK_EMOJIS.map((em) => {
                    const mine = reactions.find((r) => r.emoji === em)?.myEventId ?? null;
                    return (
                      <button
                        key={em}
                        type="button"
                        className="nostr-rx-quick-btn"
                        onClick={() => void handleToggleReaction(em, mine)}
                      >
                        {em}
                      </button>
                    );
                  })}
                </div>
                <EmojiPicker
                  onSelect={(emoji) => {
                    const mine = reactions.find((r) => r.emoji === emoji)?.myEventId ?? null;
                    void handleToggleReaction(emoji, mine);
                  }}
                  onClose={() => setPickerOpen(false)}
                />
              </div>
            )}
          </div>

          <button
            type="button"
            className="nostr-action-btn nostr-action-subtle"
            onClick={() => void handleCopyNevent()}
            title="Copy NIP-19 nostr:nevent1... link"
          >
            {copiedId ? 'COPIED ✓' : 'NEVENT'}
          </button>
        </div>

        {actionMsg && (
          <div className="mono-micro muted" style={{ marginTop: '0.35rem' }}>
            {actionMsg}
          </div>
        )}
      </footer>

      {replyOpen && (
        <div className="nostr-inline-composer-wrap">
          <NostrReplyComposer
            compact
            replyTo={{
              rootId: item.rootId ?? item.eventId,
              rootKind: item.rootId ? 1 : item.kind,
              rootPubkey: item.pubkey,
              parentId: item.eventId,
              parentKind: item.kind,
              parentPubkey: item.pubkey,
              parentAuthorLabel: authorName,
              relayHint: item.relayHint,
              targetRelays,
            }}
            onOpenAuth={onOpenAuth}
            onPublished={handleReplyPublished}
            onCancel={() => setReplyOpen(false)}
          />
        </div>
      )}
    </article>
  );
};
