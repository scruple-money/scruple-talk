import React, { useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import {
  publishPublicReply,
  publishPublicScrupleNote,
  type PublicPublishOutcome,
} from '../lib/public-nostr';
import { useAuth } from '../state/AuthContext';

export interface ReplyTargetInfo {
  rootId: string;
  rootKind: number;
  rootPubkey: string;
  parentId: string;
  parentKind: number;
  parentPubkey: string;
  parentAuthorLabel?: string;
  relayHint?: string | null;
  targetRelays?: readonly string[];
}

interface NostrReplyComposerProps {
  /** Omit `replyTo` to compose a new root Scruple note (`kind:1`). */
  replyTo?: ReplyTargetInfo | null;
  placeholder?: string;
  compact?: boolean;
  onPublished?: (outcome: PublicPublishOutcome) => void;
  onCancel?: () => void;
  onOpenAuth: () => void;
}

export const NostrReplyComposer: React.FC<NostrReplyComposerProps> = ({
  replyTo = null,
  placeholder,
  compact = false,
  onPublished,
  onCancel,
  onOpenAuth,
}) => {
  const { signer, pubkey } = useAuth();
  const mustUseKind1111 = Boolean(
    replyTo && (replyTo.parentKind === 1111 || replyTo.rootKind !== 1),
  );
  const [replyKind, setReplyKind] = useState<1 | 1111>(mustUseKind1111 ? 1111 : 1);
  const [includeScrupleTag, setIncludeScrupleTag] = useState(true);
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const effectiveKind: 1 | 1111 = mustUseKind1111 ? 1111 : replyKind;

  if (!signer || !pubkey) {
    return (
      <div className={`nostr-composer nostr-composer-signedout ${compact ? 'compact' : ''}`}>
        <div className="nostr-composer-signedout-copy">
          <span className="mono-micro" style={{ color: 'var(--rust)' }}>
            PUBLIC NOSTR CLIENT
          </span>
          <p className="muted" style={{ fontSize: '0.88rem', marginTop: '0.2rem' }}>
            {replyTo
              ? 'Sign in with a NIP-07 extension or NIP-46 bunker to publish kind:1 or kind:1111 replies to public relays.'
              : 'Sign in with your Nostr key (NIP-07 / NIP-46) to publish notes, comments, and reactions across public relays.'}
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={onOpenAuth}>
          SIGN IN WITH NOSTR
        </button>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = content.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    setStatusNote(null);

    try {
      let outcome: PublicPublishOutcome;
      if (replyTo) {
        outcome = await publishPublicReply({
          signer,
          authorPubkey: pubkey,
          replyKind: effectiveKind,
          rootId: replyTo.rootId,
          rootKind: replyTo.rootKind,
          rootPubkey: replyTo.rootPubkey,
          parentId: replyTo.parentId,
          parentKind: replyTo.parentKind,
          parentPubkey: replyTo.parentPubkey,
          relayHint: replyTo.relayHint,
          targetRelays: replyTo.targetRelays,
          content: trimmed,
        });
      } else {
        outcome = await publishPublicScrupleNote({
          signer,
          authorPubkey: pubkey,
          content: trimmed,
          includeScrupleTag,
        });
      }

      setContent('');
      setStatusNote(
        `Published kind:${outcome.event.kind} to ${outcome.relaysSucceeded}/${outcome.relaysAttempted} public relays` +
          (outcome.localIngested ? ' & saved to local DB.' : '.'),
      );
      onPublished?.(outcome);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sign or publish event.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className={`nostr-composer ${compact ? 'compact' : ''}`}
      data-testid={replyTo ? 'nostr-reply-composer' : 'nostr-note-composer'}
      onSubmit={(e) => void handleSubmit(e)}
    >
      <div className="nostr-composer-head">
        {replyTo ? (
          <div className="nostr-composer-target">
            <span className="mono-micro" style={{ color: 'var(--rust)' }}>
              REPLYING TO{' '}
              {replyTo.parentAuthorLabel ?? truncateNpub(replyTo.parentPubkey, 10, 6)}
            </span>
            <div
              className="nostr-kind-toggle"
              role="group"
              aria-label="Reply event kind"
            >
              <button
                type="button"
                className={`nostr-kind-pill ${effectiveKind === 1 ? 'active' : ''}`}
                disabled={mustUseKind1111 || submitting}
                title={
                  mustUseKind1111
                    ? 'NIP-22 requires kind:1111 when replying to a kind:1111 comment or non-kind:1 root'
                    : 'Standard NIP-10 note reply (kind:1)'
                }
                data-testid="reply-kind-1-btn"
                onClick={() => setReplyKind(1)}
              >
                kind:1 · NIP-10
              </button>
              <button
                type="button"
                className={`nostr-kind-pill ${effectiveKind === 1111 ? 'active' : ''}`}
                disabled={submitting}
                title="NIP-22 scoped comment (kind:1111)"
                data-testid="reply-kind-1111-btn"
                onClick={() => setReplyKind(1111)}
              >
                kind:1111 · NIP-22
              </button>
            </div>
          </div>
        ) : (
          <div className="nostr-composer-target">
            <span className="mono-micro" style={{ color: 'var(--rust)' }}>
              BROADCAST PUBLIC SCRUPLE NOTE (KIND:1)
            </span>
            <label className="nostr-checkbox-inline mono-micro">
              <input
                type="checkbox"
                checked={includeScrupleTag}
                onChange={(e) => setIncludeScrupleTag(e.target.checked)}
              />
              <span>TAG #scruple</span>
            </label>
          </div>
        )}
      </div>

      {mustUseKind1111 && (
        <div className="nostr-composer-hint mono-micro muted">
          NIP-22 requires <strong>kind:1111</strong> when replying to a kind:{replyTo?.parentKind}{' '}
          event (root kind:{replyTo?.rootKind}).
        </div>
      )}

      <textarea
        className="input nostr-composer-textarea"
        rows={compact ? 3 : 4}
        value={content}
        disabled={submitting}
        onChange={(e) => setContent(e.target.value)}
        placeholder={
          placeholder ??
          (replyTo
            ? `Write a public kind:${effectiveKind} ${effectiveKind === 1111 ? 'comment' : 'reply'}…`
            : 'Share something about Scruple, RandomX mining, or eCash tips on public Nostr…')
        }
      />

      {error && (
        <div className="alert alert-rust" style={{ marginTop: '0.5rem', padding: '0.5rem 0.7rem' }}>
          {error}
        </div>
      )}
      {statusNote && (
        <div className="alert alert-olive" style={{ marginTop: '0.5rem', padding: '0.5rem 0.7rem' }}>
          {statusNote}
        </div>
      )}

      <div className="nostr-composer-foot">
        <span className="mono-micro muted">
          Published directly from your signer to public relays (outbox + recipient inbox)
        </span>
        <div className="nostr-composer-actions">
          {onCancel && (
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              disabled={submitting}
              onClick={onCancel}
            >
              CANCEL
            </button>
          )}
          <button
            type="submit"
            className="btn btn-sm"
            disabled={submitting || !content.trim()}
            data-testid="nostr-composer-submit"
          >
            {submitting
              ? 'SIGNING & BROADCASTING…'
              : replyTo
                ? `POST KIND:${effectiveKind}`
                : 'PUBLISH NOTE'}
          </button>
        </div>
      </div>
    </form>
  );
};
