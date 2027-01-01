import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  getPTagPubkeys,
  NOSTR_KINDS,
  normalizePubkey,
  pubkeyToNpub,
  type NostrEvent,
} from '@scruple-talk/shared';
import { getDisplayName } from '../lib/profile-pool';
import { useAuth } from '../state/AuthContext';
import { useOptionalChatrooms } from '../state/ChatroomsContext';
import { useOptionalConfig } from '../state/ConfigContext';
import { useRelay } from '../state/RelayContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';

interface OnlineUsersMenuProps {
  onNavigate: (path: string) => void;
}

interface OnlineUserRowProps {
  userPubkey: string;
  isSelf: boolean;
  isAdmin: boolean;
  onSelect: (pubkey: string) => void;
}

const OnlineUserRow: React.FC<OnlineUserRowProps> = ({
  userPubkey,
  isSelf,
  isAdmin,
  onSelect,
}) => {
  const profile = useProfile(userPubkey);
  const name = getDisplayName(userPubkey, profile);

  return (
    <button
      type="button"
      role="menuitem"
      className="online-user-row"
      data-testid={`online-user-${userPubkey}`}
      onClick={() => onSelect(userPubkey)}
    >
      <span className="online-avatar-wrap">
        <Avatar pubkey={userPubkey} profile={profile} size={28} />
        <span className="online-avatar-dot" aria-hidden="true" />
      </span>
      <span className="online-user-name">{name}</span>
      <span className="online-user-tags">
        {isAdmin && <span className="badge badge-rust online-user-tag">ADMIN</span>}
        {isSelf && <span className="badge badge-neutral online-user-tag">YOU</span>}
      </span>
    </button>
  );
};

export const OnlineUsersMenu: React.FC<OnlineUsersMenuProps> = ({ onNavigate }) => {
  const { pubkey } = useAuth();
  const optionalConfig = useOptionalConfig();
  const chatrooms = useOptionalChatrooms();
  const { isWhitelistedConnected, subscribe } = useRelay();

  const normalizedSelf = useMemo(
    () => (pubkey ? (normalizePubkey(pubkey) ?? pubkey.toLowerCase()) : null),
    [pubkey],
  );

  const expectedRelayPubkey = useMemo(() => {
    const raw = optionalConfig?.config.relayPubkey?.trim() ?? '';
    if (!raw) return '';
    return normalizePubkey(raw) ?? raw.toLowerCase();
  }, [optionalConfig?.config.relayPubkey]);

  const adminPubkeySet = useMemo(() => {
    if (chatrooms) return chatrooms.adminPubkeySet;
    const set = new Set<string>();
    for (const raw of optionalConfig?.config.adminPubkeys ?? []) {
      const pk = normalizePubkey(raw);
      if (pk) set.add(pk);
    }
    return set;
  }, [chatrooms, optionalConfig?.config.adminPubkeys]);

  const [onlinePubkeys, setOnlinePubkeys] = useState<string[]>(() =>
    normalizedSelf ? [normalizedSelf] : [],
  );
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isWhitelistedConnected || !normalizedSelf) {
      setOnlinePubkeys([]);
      setOpen(false);
      return;
    }

    // Seed with self immediately until the relay's live presence snapshot arrives
    setOnlinePubkeys((prev) => (prev.length > 0 ? prev : [normalizedSelf]));

    if (!expectedRelayPubkey) {
      return;
    }

    const handlePresenceEvent = (event: NostrEvent) => {
      if (event.kind !== NOSTR_KINDS.RELAY_PRESENCE) return;
      const signerPk = normalizePubkey(event.pubkey) ?? event.pubkey.toLowerCase();
      if (signerPk !== expectedRelayPubkey) return;
      const pks = getPTagPubkeys(event.tags);
      setOnlinePubkeys(pks);
    };

    const unsub = subscribe(
      'relay-online-presence',
      [{ kinds: [NOSTR_KINDS.RELAY_PRESENCE] }],
      { onEvent: handlePresenceEvent },
    );

    return () => {
      unsub();
    };
  }, [isWhitelistedConnected, normalizedSelf, expectedRelayPubkey, subscribe]);

  const sortedOnline = useMemo(() => {
    const list = [...onlinePubkeys];
    list.sort((a, b) => {
      if (a === normalizedSelf) return -1;
      if (b === normalizedSelf) return 1;
      const aAdmin = adminPubkeySet.has(a) ? 0 : 1;
      const bAdmin = adminPubkeySet.has(b) ? 0 : 1;
      if (aAdmin !== bAdmin) return aAdmin - bAdmin;
      return a.localeCompare(b);
    });
    return list;
  }, [onlinePubkeys, normalizedSelf, adminPubkeySet]);

  useHydrateProfiles(sortedOnline);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!normalizedSelf || !isWhitelistedConnected) {
    return null;
  }

  const count = sortedOnline.length;

  const handleSelectUser = (targetPk: string) => {
    setOpen(false);
    try {
      onNavigate(`/u/${pubkeyToNpub(targetPk)}`);
    } catch {
      onNavigate(`/u/${targetPk}`);
    }
  };

  return (
    <div className="online-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`online-users-btn${open ? ' active' : ''}`}
        data-testid="online-users-btn"
        aria-label={`${count} ${count === 1 ? 'member' : 'members'} online`}
        aria-expanded={open}
        aria-haspopup="menu"
        title={`${count} ${count === 1 ? 'member' : 'members'} currently online`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="online-dot" aria-hidden="true" />
        <span className="online-count" data-testid="online-users-count">
          {count}
        </span>
      </button>

      {open && (
        <div
          className="online-dropdown"
          role="menu"
          aria-label="Online members"
          data-testid="online-users-dropdown"
        >
          <div className="online-dropdown-head">
            <span className="online-dropdown-title">
              <span className="online-dot" aria-hidden="true" />
              <span>ONLINE NOW</span>
            </span>
            <span className="badge badge-olive">
              {count} {count === 1 ? 'MEMBER' : 'MEMBERS'}
            </span>
          </div>

          <div className="online-dropdown-list">
            {sortedOnline.length === 0 ? (
              <div className="online-empty">No members online right now.</div>
            ) : (
              sortedOnline.map((pk) => (
                <OnlineUserRow
                  key={pk}
                  userPubkey={pk}
                  isSelf={pk === normalizedSelf}
                  isAdmin={adminPubkeySet.has(pk)}
                  onSelect={handleSelectUser}
                />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
