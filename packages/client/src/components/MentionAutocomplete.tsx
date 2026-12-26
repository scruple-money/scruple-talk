import React from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import type { MentionCandidate } from '../lib/mentions';
import { Avatar } from './Avatar';

interface MentionAutocompleteProps {
  candidates: readonly MentionCandidate[];
  activeIndex: number;
  query: string;
  onSelect: (candidate: MentionCandidate) => void;
  onHover: (index: number) => void;
}

export const MentionAutocomplete: React.FC<MentionAutocompleteProps> = ({
  candidates,
  activeIndex,
  query,
  onSelect,
  onHover,
}) => {
  if (candidates.length === 0) {
    return null;
  }

  return (
    <div
      className="mention-popover"
      role="listbox"
      aria-label="Mention a forum member"
      data-testid="mention-autocomplete"
    >
      <div className="mention-popover-head">
        <span>MENTION MEMBER</span>
        {query && <span className="mention-popover-query">@{query}</span>}
      </div>
      <div className="mention-popover-list">
        {candidates.map((candidate, idx) => {
          const isActive = idx === activeIndex;
          const secondary =
            candidate.handle &&
            candidate.handle.toLowerCase() !== candidate.displayName.toLowerCase()
              ? `@${candidate.handle}`
              : candidate.nip05 || truncateNpub(candidate.npub, 10, 6);
          return (
            <button
              key={candidate.pubkey}
              type="button"
              role="option"
              aria-selected={isActive}
              className={`mention-option${isActive ? ' active' : ''}`}
              onMouseEnter={() => onHover(idx)}
              onMouseDown={(e) => {
                // Keep focus on the composer textarea so cursor placement works seamlessly
                e.preventDefault();
                onSelect(candidate);
              }}
            >
              <Avatar pubkey={candidate.pubkey} profile={candidate.profile} size={26} />
              <span className="mention-option-text">
                <span className="mention-option-name">{candidate.displayName}</span>
                <span className="mention-option-sub">{secondary}</span>
              </span>
              {candidate.isThreadParticipant ? (
                <span className="badge badge-rust mention-option-badge">IN THREAD</span>
              ) : candidate.postCount > 0 ? (
                <span className="mention-option-posts">
                  {candidate.postCount} {candidate.postCount === 1 ? 'post' : 'posts'}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
};
