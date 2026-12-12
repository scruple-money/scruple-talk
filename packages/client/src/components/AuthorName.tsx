import React from 'react';
import type { UserProfile } from '@scruple-talk/shared';
import { getDisplayName } from '../lib/profile-pool';
import { useForum } from '../state/ForumContext';

/** Client-side route for a user's profile page. */
export function profilePath(pubkey: string): string {
  return `/u/${pubkey}`;
}

interface ProfileLinkProps {
  pubkey: string;
  onNavigate: (path: string) => void;
  className?: string;
  title?: string;
  children: React.ReactNode;
}

/** Anchor to a user's profile page that keeps SPA navigation. */
export const ProfileLink: React.FC<ProfileLinkProps> = ({
  pubkey,
  onNavigate,
  className,
  title,
  children,
}) => (
  <a
    href={profilePath(pubkey)}
    className={className}
    title={title}
    onClick={(e) => {
      e.preventDefault();
      e.stopPropagation();
      onNavigate(profilePath(pubkey));
    }}
  >
    {children}
  </a>
);

interface AuthorNameProps {
  pubkey: string;
  profile?: UserProfile | null;
  /** Show the author's total forum post count (topics + replies) beside the name. */
  showCount?: boolean;
  onNavigate: (path: string) => void;
}

/**
 * Clickable display name linking to the author's profile page, optionally
 * followed by a small ledger-style count of their posts on the forum.
 */
export const AuthorName: React.FC<AuthorNameProps> = ({
  pubkey,
  profile,
  showCount = true,
  onNavigate,
}) => {
  const { postCountByAuthor } = useForum();
  const name = getDisplayName(pubkey, profile);
  const count = postCountByAuthor.get(pubkey) ?? 0;

  return (
    <>
      <ProfileLink pubkey={pubkey} onNavigate={onNavigate} className="author-link" title={`View ${name}'s profile`}>
        {name}
      </ProfileLink>
      {showCount && (
        <span className="author-post-count" title={`${count} ${count === 1 ? 'post' : 'posts'} on the forum`}>
          {count}
        </span>
      )}
    </>
  );
};
