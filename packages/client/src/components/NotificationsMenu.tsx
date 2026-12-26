import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import {
  useNotifications,
  type NotificationItem,
} from '../state/NotificationsContext';
import { useOptionalTrade } from '../state/TradeContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';

interface NotificationsMenuProps {
  onNavigate: (path: string) => void;
}

interface NotificationRowProps {
  item: NotificationItem;
  onSelect: (item: NotificationItem) => void;
}

const NotificationRow: React.FC<NotificationRowProps> = ({ item, onSelect }) => {
  const profile = useProfile(item.actorPubkey);
  const actorName = getDisplayName(item.actorPubkey, profile);

  return (
    <button
      type="button"
      role="menuitem"
      className={`notif-item${item.read ? '' : ' notif-item--unread'}`}
      onClick={() => onSelect(item)}
    >
      <Avatar pubkey={item.actorPubkey} profile={profile} size={28} />
      <div className="notif-item-body">
        <div className="notif-item-meta">
          <span
            className={`badge ${
              item.kind === 'dm'
                ? 'badge-olive'
                : item.kind === 'trade'
                  ? 'badge-gold'
                  : item.kind === 'mention'
                    ? 'badge-mention'
                    : 'badge-rust'
            }`}
          >
            {item.kind === 'dm'
              ? 'DM'
              : item.kind === 'trade'
                ? 'TRADE'
                : item.kind === 'mention'
                  ? 'MENTION'
                  : 'REPLY'}
          </span>
          <span className="notif-item-actor">{actorName}</span>
          <time
            className="notif-item-time"
            title={formatExactTimestamp(item.createdAt)}
          >
            {formatRelativeTime(item.createdAt)}
          </time>
          {!item.read && <span className="notif-item-dot" aria-hidden="true" />}
        </div>
        <div className="notif-item-title">{item.title}</div>
        {item.preview && <div className="notif-item-preview">{item.preview}</div>}
      </div>
    </button>
  );
};

export const NotificationsMenu: React.FC<NotificationsMenuProps> = ({ onNavigate }) => {
  const { notifications, unreadCount, hasUnread, markRead, markAllRead } = useNotifications();
  const trade = useOptionalTrade();
  const tradeActionCount = trade?.actionNeededCount ?? 0;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const actorPubkeys = useMemo(
    () => Array.from(new Set(notifications.map((n) => n.actorPubkey))),
    [notifications],
  );
  useHydrateProfiles(actorPubkeys);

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

  const handleSelect = (item: NotificationItem) => {
    markRead(item.id);
    setOpen(false);
    onNavigate(item.href);
  };

  return (
    <div className="notif-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`notif-bell-btn${open ? ' active' : ''}`}
        aria-label="Notifications"
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="notifications-bell"
        title={hasUnread ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        onClick={() => setOpen((o) => !o)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="square"
          strokeLinejoin="miter"
          aria-hidden="true"
        >
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {hasUnread && (
          <span
            className="notif-unread-dot"
            data-testid="notif-unread-dot"
            aria-hidden="true"
          />
        )}
      </button>

      {open && (
        <div className="notif-dropdown" role="menu" aria-label="Notifications">
          <div className="notif-dropdown-head">
            <div className="notif-dropdown-title">
              <span>NOTIFICATIONS</span>
              {hasUnread && <span className="badge badge-rust">{unreadCount} NEW</span>}
            </div>
            {hasUnread && (
              <button
                type="button"
                className="notif-mark-all-btn"
                onClick={markAllRead}
              >
                MARK ALL READ
              </button>
            )}
          </div>

          <div className="notif-dropdown-list">
            {notifications.length === 0 ? (
              <div className="notif-empty">No notifications yet.</div>
            ) : (
              notifications.map((item) => (
                <NotificationRow key={item.id} item={item} onSelect={handleSelect} />
              ))
            )}
          </div>

          <div className="notif-dropdown-foot">
            {tradeActionCount > 0 && (
              <button
                type="button"
                className="notif-foot-link"
                style={{ borderBottom: '1px solid var(--line)' }}
                onClick={() => {
                  setOpen(false);
                  onNavigate('/trade?tab=my-trades');
                }}
              >
                <span>PENDING TRADES ({tradeActionCount})</span>
                <span>→</span>
              </button>
            )}
            <button
              type="button"
              className="notif-foot-link"
              onClick={() => {
                setOpen(false);
                onNavigate('/messages');
              }}
            >
              <span>OPEN PRIVATE MESSAGES</span>
              <span>→</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
