import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ParsedReaction } from '@scruple-talk/shared';
import { Avatar } from './Avatar';
import { profilePath } from './AuthorName';
import { EmojiPicker } from './EmojiPicker';
import { getDisplayName } from '../lib/profile-pool';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

interface ReactionBarProps {
  reactions: readonly ParsedReaction[];
  currentUserPubkey: string | null;
  disabled?: boolean;
  onNavigate: (path: string) => void;
  onToggleReaction: (emoji: string, existingReactionEventId?: string | null) => Promise<void>;
}

interface GroupedReaction {
  emoji: string;
  pubkeys: string[];
  count: number;
  myEventId: string | null;
}

const MAX_PILL_AVATARS = 3;

const PillAvatar: React.FC<{ pubkey: string; onNavigate: (path: string) => void }> = ({
  pubkey,
  onNavigate,
}) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  return (
    <a
      href={profilePath(pubkey)}
      className="reaction-avatar-link"
      title={name}
      aria-label={`View ${name}'s profile`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onNavigate(profilePath(pubkey));
      }}
    >
      <Avatar pubkey={pubkey} profile={profile} size={24} />
    </a>
  );
};

export const ReactionBar: React.FC<ReactionBarProps> = ({
  reactions,
  currentUserPubkey,
  disabled = false,
  onNavigate,
  onToggleReaction,
}) => {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busyEmoji, setBusyEmoji] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pickerOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  const grouped = useMemo<GroupedReaction[]>(() => {
    const byEmoji = new Map<string, { pubkeys: string[]; seen: Set<string>; myEventId: string | null }>();
    for (const r of reactions) {
      const entry =
        byEmoji.get(r.emoji) ?? { pubkeys: [] as string[], seen: new Set<string>(), myEventId: null };
      if (!entry.seen.has(r.pubkey)) {
        entry.seen.add(r.pubkey);
        entry.pubkeys.push(r.pubkey);
      }
      if (currentUserPubkey && r.pubkey === currentUserPubkey) {
        entry.myEventId = r.id;
      }
      byEmoji.set(r.emoji, entry);
    }
    return Array.from(byEmoji.entries())
      .map(([emoji, info]) => ({
        emoji,
        pubkeys: info.pubkeys,
        count: info.pubkeys.length,
        myEventId: info.myEventId,
      }))
      .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
  }, [reactions, currentUserPubkey]);

  const reactorPubkeys = useMemo(
    () => Array.from(new Set(reactions.map((r) => r.pubkey))),
    [reactions],
  );
  useHydrateProfiles(reactorPubkeys);

  const handleToggle = async (emoji: string, myEventId?: string | null) => {
    if (disabled || busyEmoji) return;
    setBusyEmoji(emoji);
    try {
      await onToggleReaction(emoji, myEventId);
    } finally {
      setBusyEmoji(null);
    }
  };

  return (
    <div className="reaction-bar" ref={wrapRef}>
      {grouped.map((g) => {
        const hidden = g.pubkeys.length - MAX_PILL_AVATARS;
        return (
          <span
            key={g.emoji}
            className={`reaction-pill ${g.myEventId ? 'active' : ''}`}
            title={g.myEventId ? `Remove your ${g.emoji} reaction` : `React with ${g.emoji}`}
          >
            <span className="reaction-avatars" aria-hidden="true">
              {g.pubkeys.slice(0, MAX_PILL_AVATARS).map((pk) => (
                <PillAvatar key={pk} pubkey={pk} onNavigate={onNavigate} />
              ))}
              {hidden > 0 && (
                <span className="reaction-avatar-more">+{hidden}</span>
              )}
            </span>
            <button
              type="button"
              className="reaction-pill-btn"
              disabled={disabled || busyEmoji !== null}
              onClick={() => void handleToggle(g.emoji, g.myEventId)}
            >
              <span>{g.emoji}</span>
              <span>{g.count}</span>
            </button>
          </span>
        );
      })}
      <button
        type="button"
        className="reaction-add-btn"
        disabled={disabled || busyEmoji !== null}
        onClick={() => setPickerOpen((o) => !o)}
        aria-expanded={pickerOpen}
        aria-label="Add emoji reaction"
      >
        + REACT
      </button>
      {pickerOpen && (
        <EmojiPicker
          onSelect={(emoji) => {
            const existing = grouped.find((g) => g.emoji === emoji)?.myEventId ?? null;
            void handleToggle(emoji, existing);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
};
