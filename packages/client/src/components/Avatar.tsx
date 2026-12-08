import React, { useEffect, useState } from 'react';
import type { UserProfile } from '@scruple-talk/shared';
import { generateAvatarModel, getDisplayName } from '../lib/profile-pool';

interface AvatarProps {
  pubkey: string;
  profile?: UserProfile | null;
  size?: number;
}

export const Avatar: React.FC<AvatarProps> = ({ pubkey, profile, size = 32 }) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [profile?.picture, pubkey]);

  const displayName = getDisplayName(pubkey, profile);
  const model = generateAvatarModel(pubkey, profile?.displayName ?? profile?.name);

  if (profile?.picture && !imgFailed) {
    return (
      <span
        className="avatar"
        style={{ width: size, height: size }}
        title={displayName}
      >
        <img
          src={profile.picture}
          alt={displayName}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  return (
    <span
      className="avatar"
      style={{ width: size, height: size }}
      title={displayName}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 64 64"
        width={size}
        height={size}
        aria-hidden="true"
      >
        <circle cx="32" cy="32" r="32" fill={model.bg} />
        <circle
          cx="32"
          cy="32"
          r="27"
          fill="none"
          stroke={model.fg}
          strokeOpacity="0.28"
          strokeWidth="1.2"
          strokeDasharray="2 3"
        />
        <text
          x="32"
          y="39"
          textAnchor="middle"
          fontFamily="'JetBrains Mono Variable', 'JetBrains Mono', monospace"
          fontSize="20"
          fontWeight="600"
          fill={model.fg}
        >
          {model.initials}
        </text>
      </svg>
    </span>
  );
};
