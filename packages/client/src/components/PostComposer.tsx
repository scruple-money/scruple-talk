import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ContentRenderer } from './ContentRenderer';
import { EmojiPicker } from './EmojiPicker';
import { MediaUploader, type MediaUploaderHandle } from './MediaUploader';
import { MentionAutocomplete } from './MentionAutocomplete';
import { pastedImages } from '../lib/clipboard';
import {
  detectMentionTrigger,
  insertTrackedMention,
  materializeTrackedMentions,
  rankMentionCandidates,
  shiftTrackedMentions,
  type MentionCandidate,
  type MentionTrigger,
  type TrackedMention,
} from '../lib/mentions';
import { profilePool } from '../lib/profile-pool';

interface PostComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (resolvedContent?: string) => Promise<void>;
  submitLabel: string;
  submitting?: boolean;
  placeholder?: string;
  error?: string | null;
  replyBanner?: {
    authorName: string;
    postIndex: number;
    onClear: () => void;
  } | null;
  /** Pubkeys participating in the current thread (boosted to top of `@` mention suggestions). */
  priorityPubkeys?: readonly string[];
  /** Forum member pubkeys available in the `@` mention popout. */
  memberPubkeys?: readonly string[];
  /** Optional forum post counts by author pubkey for mention ranking & badges. */
  postCountByAuthor?: ReadonlyMap<string, number>;
  /** Signed-in user's pubkey (excluded from `@` mention candidates). */
  currentUserPubkey?: string | null;
  disabled?: boolean;
}

export const PostComposer: React.FC<PostComposerProps> = ({
  value,
  onChange,
  onSubmit,
  submitLabel,
  submitting = false,
  placeholder = 'Write your post… Type @ to mention a member. Markdown, code blocks, and image URLs are supported.',
  error,
  replyBanner,
  priorityPubkeys,
  memberPubkeys: explicitMemberPubkeys,
  postCountByAuthor,
  currentUserPubkey,
  disabled = false,
}) => {
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [mediaUploading, setMediaUploading] = useState(false);
  const [trackedMentions, setTrackedMentions] = useState<TrackedMention[]>([]);
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [profileTick, setProfileTick] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const uploaderRef = useRef<MediaUploaderHandle | null>(null);
  const emojiWrapRef = useRef<HTMLDivElement | null>(null);
  const prevValueRef = useRef(value);

  // Sync tracked mention spans whenever `value` changes (including external resets/quotes/uploads)
  useEffect(() => {
    const prev = prevValueRef.current;
    prevValueRef.current = value;
    if (!value) {
      setTrackedMentions([]);
      setMentionTrigger(null);
      return;
    }
    if (prev !== value) {
      setTrackedMentions((curr) => shiftTrackedMentions(prev, value, curr));
    }
  }, [value]);

  const effectiveMemberPubkeys = useMemo(() => {
    const base = explicitMemberPubkeys ?? [];
    if (!priorityPubkeys || priorityPubkeys.length === 0) return base;
    const merged = new Set<string>(priorityPubkeys);
    for (const pk of base) merged.add(pk);
    return Array.from(merged);
  }, [explicitMemberPubkeys, priorityPubkeys]);

  const priorityPubkeySet = useMemo(
    () => new Set(priorityPubkeys ?? []),
    [priorityPubkeys],
  );

  // Hydrate member profiles & re-render candidate list as kind:0 profiles resolve
  useEffect(() => {
    if (!mentionTrigger) return;
    if (effectiveMemberPubkeys.length > 0) {
      profilePool.request(effectiveMemberPubkeys);
    }
    return profilePool.subscribe(() => {
      setProfileTick((t) => t + 1);
    });
  }, [mentionTrigger !== null, effectiveMemberPubkeys]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger) return [];
    void profileTick;
    return rankMentionCandidates({
      query: mentionTrigger.query,
      memberPubkeys: effectiveMemberPubkeys,
      getProfile: (pk) => profilePool.getCached(pk),
      postCountByAuthor,
      priorityPubkeys: priorityPubkeySet,
      excludePubkey: currentUserPubkey ?? null,
      limit: 8,
    });
  }, [
    mentionTrigger,
    effectiveMemberPubkeys,
    postCountByAuthor,
    priorityPubkeySet,
    currentUserPubkey,
    profileTick,
  ]);

  useEffect(() => {
    setMentionActiveIdx(0);
  }, [mentionTrigger?.query, mentionCandidates.length]);

  useEffect(() => {
    if (!emojiOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (emojiWrapRef.current && !emojiWrapRef.current.contains(e.target as Node)) {
        setEmojiOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEmojiOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [emojiOpen]);

  const updateMentionFromCursor = useCallback((nextText: string, cursorPos: number | null) => {
    if (cursorPos === null) {
      setMentionTrigger(null);
      return;
    }
    setMentionTrigger(detectMentionTrigger(nextText, cursorPos));
  }, []);

  const handleSelectMention = useCallback(
    (candidate: MentionCandidate) => {
      if (!mentionTrigger) return;
      const el = textareaRef.current;
      const cursor = el ? el.selectionStart : value.length;
      const { nextText, nextCursor, nextMentions } = insertTrackedMention(
        value,
        cursor,
        mentionTrigger.startIndex,
        candidate,
        trackedMentions,
      );
      prevValueRef.current = nextText;
      setTrackedMentions(nextMentions);
      setMentionTrigger(null);
      onChange(nextText);
      requestAnimationFrame(() => {
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [mentionTrigger, value, trackedMentions, onChange],
  );

  const insertAround = (before: string, after: string, fallback: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChange(`${value}${before}${fallback}${after}`);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = value.slice(start, end) || fallback;
    const next = `${value.slice(0, start)}${before}${selected}${after}${value.slice(end)}`;
    onChange(next);
    setTab('write');
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const triggerMentionButton = () => {
    const el = textareaRef.current;
    setTab('write');
    if (!el) {
      const prefix = value.length > 0 && !/\s$/.test(value) ? ' @' : '@';
      const next = `${value}${prefix}`;
      onChange(next);
      setMentionTrigger(detectMentionTrigger(next, next.length));
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const needsLeadingSpace = start > 0 && !/[\s([\]{}>]/.test(value[start - 1]);
    const insert = needsLeadingSpace ? ' @' : '@';
    const next = `${value.slice(0, start)}${insert}${value.slice(end)}`;
    const nextCursor = start + insert.length;
    onChange(next);
    setMentionTrigger(detectMentionTrigger(next, nextCursor));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    const cursor = e.target.selectionStart;
    onChange(next);
    updateMentionFromCursor(next, cursor);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mentionTrigger || mentionCandidates.length === 0) {
      if (mentionTrigger && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation?.();
        setMentionTrigger(null);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setMentionActiveIdx((i) => (i + 1) % mentionCandidates.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setMentionActiveIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const chosen = mentionCandidates[mentionActiveIdx] ?? mentionCandidates[0];
      if (chosen) handleSelectMention(chosen);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation?.();
      setMentionTrigger(null);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const images = pastedImages(e.clipboardData);
    if (images.length === 0) return;
    e.preventDefault();
    uploaderRef.current?.uploadFiles(images);
  };

  const previewContent = useMemo(
    () => materializeTrackedMentions(value, trackedMentions),
    [value, trackedMentions],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim() || submitting || disabled || mediaUploading) return;
    setMentionTrigger(null);
    const resolved = materializeTrackedMentions(value, trackedMentions);
    void onSubmit(resolved);
  };

  return (
    <form className="composer-panel" onSubmit={handleSubmit}>
      <div className="composer-top">
        <div className="seg-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'write'}
            className={`seg-tab ${tab === 'write' ? 'active' : ''}`}
            onClick={() => setTab('write')}
          >
            WRITE
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'preview'}
            className={`seg-tab ${tab === 'preview' ? 'active' : ''}`}
            onClick={() => setTab('preview')}
          >
            PREVIEW
          </button>
        </div>

        <div className="composer-tools">
          <button
            type="button"
            className="composer-tool-btn"
            title="Bold"
            onClick={() => insertAround('**', '**', 'bold text')}
          >
            B
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Italic"
            onClick={() => insertAround('*', '*', 'italic text')}
          >
            <em>I</em>
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Code block"
            onClick={() => insertAround('\n```\n', '\n```\n', 'code')}
          >
            {'</>'}
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Blockquote"
            onClick={() => insertAround('\n> ', '\n', 'quoted text')}
          >
            ""
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Insert image URL"
            onClick={() => insertAround('https://', '.png', 'example.com/image')}
          >
            IMG
          </button>
          <button
            type="button"
            className="composer-tool-btn"
            title="Mention a member (@)"
            onClick={triggerMentionButton}
          >
            @
          </button>
          <div ref={emojiWrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              type="button"
              className="composer-tool-btn"
              title="Insert emoji"
              aria-expanded={emojiOpen}
              onClick={() => setEmojiOpen((o) => !o)}
            >
              ☺
            </button>
            {emojiOpen && (
              <div style={{ position: 'absolute', right: 0, bottom: '100%' }}>
                <EmojiPicker
                  onSelect={(emoji) => insertAround(emoji, '', '')}
                  onClose={() => setEmojiOpen(false)}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {replyBanner && (
        <div className="composer-reply-banner">
          <span>
            REPLYING TO @{replyBanner.authorName} (#{replyBanner.postIndex})
          </span>
          <button
            type="button"
            className="btn btn-xs btn-subtle"
            onClick={replyBanner.onClear}
            aria-label="Cancel reply target"
          >
            CLEAR ×
          </button>
        </div>
      )}

      <div className="composer-body">
        {tab === 'write' ? (
          <div className="composer-textarea-wrap">
            {mentionTrigger && mentionCandidates.length > 0 && (
              <MentionAutocomplete
                candidates={mentionCandidates}
                activeIndex={mentionActiveIdx}
                query={mentionTrigger.query}
                onSelect={handleSelectMention}
                onHover={setMentionActiveIdx}
              />
            )}
            <textarea
              ref={textareaRef}
              className="textarea"
              value={value}
              onChange={handleTextareaChange}
              onKeyDown={handleTextareaKeyDown}
              onKeyUp={(e) => {
                if (
                  e.key === 'ArrowLeft' ||
                  e.key === 'ArrowRight' ||
                  e.key === 'Home' ||
                  e.key === 'End'
                ) {
                  updateMentionFromCursor(e.currentTarget.value, e.currentTarget.selectionStart);
                }
              }}
              onClick={(e) =>
                updateMentionFromCursor(e.currentTarget.value, e.currentTarget.selectionStart)
              }
              onBlur={() => {
                // Delay close slightly so clicks inside the popover complete cleanly
                setTimeout(() => setMentionTrigger(null), 120);
              }}
              onPaste={handlePaste}
              placeholder={placeholder}
              disabled={submitting || disabled}
              rows={6}
            />
          </div>
        ) : (
          <div className="composer-preview">
            {previewContent.trim() ? (
              <ContentRenderer content={previewContent} />
            ) : (
              <p className="muted" style={{ fontStyle: 'italic' }}>
                Nothing to preview yet.
              </p>
            )}
          </div>
        )}

        <MediaUploader
          ref={uploaderRef}
          value={value}
          onChange={onChange}
          disabled={submitting}
          onUploadingChange={setMediaUploading}
        />

        {error && (
          <div className="callout" style={{ marginTop: '0.85rem' }} role="alert">
            {error}
          </div>
        )}
      </div>

      <div className="composer-footer">
        <div className="composer-hint">
          <span className="badge badge-olive">NIP-70 [&quot;-&quot;]</span>
          <span>Signed as a NIP-70 protected event · Stays inside this relay.</span>
        </div>
        <button
          type="submit"
          className="btn"
          disabled={!value.trim() || submitting || disabled || mediaUploading}
        >
          {submitting
            ? 'AWAITING SIGNATURE…'
            : mediaUploading
              ? 'UPLOADING MEDIA…'
              : submitLabel}{' '}
          {!submitting && !mediaUploading && <span className="arrow">→</span>}
        </button>
      </div>
    </form>
  );
};
