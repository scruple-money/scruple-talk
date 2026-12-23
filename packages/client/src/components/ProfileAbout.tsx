import React, { useEffect, useId, useMemo, useState } from 'react';
import {
  DEFAULT_PROFILE_ABOUT_MAX_CHARS,
  DEFAULT_PROFILE_ABOUT_MAX_LINES,
  extractProfileAboutPubkeys,
  parseProfileAbout,
  truncateProfileAboutTokens,
  type ProfileAboutToken,
} from '../lib/profile-about';
import { getDisplayName } from '../lib/profile-pool';
import { parseForumPostLink } from '../lib/routes';
import { useHydrateProfiles, useProfile } from '../state/useProfile';
import { profilePath } from './AuthorName';

interface ProfileAboutProps {
  about: string;
  /** Changing this key (e.g. viewed profile pubkey) resets the expanded state. */
  resetKey?: string;
  onNavigate: (path: string) => void;
  maxChars?: number;
  maxLines?: number;
}

const ProfileAboutNostrLink: React.FC<{
  pubkey: string;
  bech32: string;
  onNavigate: (path: string) => void;
}> = ({ pubkey, bech32, onNavigate }) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  const href = profilePath(pubkey);

  return (
    <a
      href={href}
      className="nostr-chip profile-about-nostr-link"
      title={`nostr:${bech32}`}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        onNavigate(href);
      }}
    >
      @{name}
    </a>
  );
};

export const ProfileAbout: React.FC<ProfileAboutProps> = ({
  about,
  resetKey,
  onNavigate,
  maxChars = DEFAULT_PROFILE_ABOUT_MAX_CHARS,
  maxLines = DEFAULT_PROFILE_ABOUT_MAX_LINES,
}) => {
  const [expanded, setExpanded] = useState(false);
  const aboutId = useId();

  useEffect(() => {
    setExpanded(false);
  }, [about, resetKey]);

  const parsedTokens = useMemo(() => parseProfileAbout(about), [about]);
  const referencedPubkeys = useMemo(
    () => extractProfileAboutPubkeys(parsedTokens),
    [parsedTokens],
  );
  useHydrateProfiles(referencedPubkeys);

  const { tokens: collapsedTokens, truncated } = useMemo(
    () => truncateProfileAboutTokens(parsedTokens, { maxChars, maxLines }),
    [parsedTokens, maxChars, maxLines],
  );

  if (parsedTokens.length === 0) return null;

  const visibleTokens: readonly ProfileAboutToken[] =
    expanded || !truncated ? parsedTokens : collapsedTokens;
  const showEllipsis = truncated && !expanded;

  return (
    <div className="profile-about-wrap" data-testid="profile-about-wrap">
      <p id={aboutId} className="profile-about" data-testid="profile-about">
        {visibleTokens.map((token, idx) => {
          const key = `about-${idx}`;
          if (token.type === 'text') {
            return <React.Fragment key={key}>{token.text}</React.Fragment>;
          }
          if (token.type === 'url') {
            const forumRef = parseForumPostLink(token.href);
            if (forumRef) {
              return (
                <a
                  key={key}
                  href={forumRef.path}
                  className="profile-about-link"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    onNavigate(forumRef.path);
                  }}
                >
                  {token.label}
                </a>
              );
            }
            return (
              <a
                key={key}
                href={token.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="profile-about-link"
              >
                {token.label}
              </a>
            );
          }
          return (
            <ProfileAboutNostrLink
              key={key}
              pubkey={token.pubkey}
              bech32={token.bech32}
              onNavigate={onNavigate}
            />
          );
        })}
        {showEllipsis && (
          <span className="profile-about-ellipsis" aria-hidden="true">
            …
          </span>
        )}
      </p>
      {truncated && (
        <button
          type="button"
          className="profile-about-toggle"
          data-testid="profile-about-toggle"
          aria-expanded={expanded}
          aria-controls={aboutId}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
};
