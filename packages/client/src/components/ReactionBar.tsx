import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ParsedReaction } from '@scruple-talk/shared';
import { EmojiPicker } from './EmojiPicker';

interface ReactionBarProps {
  reactions: readonly ParsedReaction[];
  currentUserPubkey: string | null;
  disabled?: boolean;
  onToggleReaction: (emoji: string, existingReactionEventId?: string | null) => Promise<void>;
}

interface GroupedReaction {
  emoji: string;
  count: number;
  myEventId: string | null;
}

export const ReactionBar: React.FC<ReactionBarProps> = ({
  reactions,
  currentUserPubkey,
  disabled = false,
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
    const byEmoji = new Map<string, { pubkeys: Set<string>; myEventId: string | null }>();
    for (const r of reactions) {
      const entry = byEmoji.get(r.emoji) ?? { pubkeys: new Set<string>(), myEventId: null };
      entry.pubkeys.add(r.pubkey);
      if (currentUserPubkey && r.pubkey === currentUserPubkey) {
        entry.myEventId = r.id;
      }
      byEmoji.set(r.emoji, entry);
    }
    return Array.from(byEmoji.entries())
      .map(([emoji, info]) => ({
        emoji,
        count: info.pubkeys.size,
        myEventId: info.myEventId,
      }))
      .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
  }, [reactions, currentUserPubkey]);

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
      {grouped.map((g) => (
        <button
          key={g.emoji}
          type="button"
          className={`reaction-pill ${g.myEventId ? 'active' : ''}`}
          disabled={disabled || busyEmoji !== null}
          onClick={() => void handleToggle(g.emoji, g.myEventId)}
          title={g.myEventId ? `Remove your ${g.emoji} reaction` : `React with ${g.emoji}`}
        >
          <span>{g.emoji}</span>
          <span>{g.count}</span>
        </button>
      ))}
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
