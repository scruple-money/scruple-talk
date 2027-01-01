import React, { useMemo, useState } from 'react';
import { matchRoute } from '../lib/routes';
import { useAuth } from '../state/AuthContext';
import { useChatrooms, type ChatroomSummary } from '../state/ChatroomsContext';
import { useRelay } from '../state/RelayContext';

export interface ChatroomsSidebarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onOpenCreateRoom: () => void;
  onOpenModRoom: (groupId: string) => void;
}

const LockIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    aria-hidden="true"
  >
    <rect x="3" y="7" width="10" height="7" />
    <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" />
  </svg>
);

const KeyIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    aria-hidden="true"
  >
    <circle cx="5.5" cy="8" r="2.75" />
    <path d="M8.25 8H14M12 8v2.25M14 8v1.75" />
  </svg>
);

const GearIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" />
  </svg>
);

const ChevronIcon: React.FC<{ collapsed: boolean }> = ({ collapsed }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    aria-hidden="true"
  >
    {collapsed ? <path d="M6 3.5L10.5 8L6 12.5" /> : <path d="M10 3.5L5.5 8L10 12.5" />}
  </svg>
);

const RoomsGridIcon: React.FC = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    aria-hidden="true"
  >
    <rect x="2" y="2" width="5" height="5" />
    <rect x="9" y="2" width="5" height="5" />
    <rect x="2" y="9" width="5" height="5" />
    <rect x="9" y="9" width="5" height="5" />
  </svg>
);

function renderRoomPrefix(room: ChatroomSummary): React.ReactNode {
  if (room.isPrivate) return <LockIcon />;
  if (room.isClosed || room.isRestricted) return <KeyIcon />;
  return <span className="chatrooms-hash-glyph" aria-hidden="true">#</span>;
}

function getRoomMonogram(room: ChatroomSummary): string {
  const cleaned = room.name.trim();
  if (!cleaned) return '#';
  const ch = cleaned[0];
  return /[a-zA-Z0-9]/.test(ch) ? ch.toUpperCase() : '#';
}

export const ChatroomsSidebar: React.FC<ChatroomsSidebarProps> = ({
  currentPath,
  onNavigate,
  onOpenAuth,
  onOpenCreateRoom,
  onOpenModRoom,
}) => {
  const { pubkey } = useAuth();
  const { connectionState, isWhitelistedConnected, isRestricted } = useRelay();
  const {
    isAdmin,
    rooms,
    totalUnreadChatrooms,
    directoryLoading,
    sidebarCollapsed,
    toggleSidebar,
  } = useChatrooms();

  const [filterText, setFilterText] = useState('');

  const route = matchRoute(currentPath);
  const activeRouteGroupId = route.view === 'chat' ? route.groupId ?? null : null;
  const isLobbyActive = route.view === 'chat' && !route.groupId;

  const filteredRooms = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return rooms;
    return rooms.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.groupId.toLowerCase().includes(q) ||
        r.about.toLowerCase().includes(q),
    );
  }, [rooms, filterText]);

  const statusDotClass = isWhitelistedConnected
    ? 'status-dot-olive'
    : connectionState === 'connecting' || connectionState === 'authenticating'
      ? 'status-dot-gold status-dot-pulse'
      : isRestricted || connectionState === 'error'
        ? 'status-dot-rust'
        : 'status-dot-muted';

  const statusLabel = isWhitelistedConnected
    ? 'NIP-29 LIVE'
    : connectionState === 'connecting' || connectionState === 'authenticating'
      ? 'SYNCING…'
      : isRestricted
        ? 'RESTRICTED'
        : 'OFFLINE';

  return (
    <aside
      className={`chatrooms-sidebar ${sidebarCollapsed ? 'is-collapsed' : 'is-expanded'}`}
      data-testid="chatrooms-sidebar"
      aria-label="Chatrooms sidebar"
    >
      {sidebarCollapsed ? (
        <div className="chatrooms-rail">
          <div className="chatrooms-rail-top">
            <button
              type="button"
              className="chatrooms-toggle-btn"
              data-testid="chatrooms-sidebar-toggle"
              aria-expanded="false"
              aria-label="Expand chatrooms sidebar"
              title="Expand chatrooms sidebar"
              onClick={toggleSidebar}
            >
              <ChevronIcon collapsed />
              {totalUnreadChatrooms > 0 && (
                <span
                  className="chatrooms-rail-unread-dot"
                  data-testid="chatrooms-rail-unread-dot"
                  aria-label={`${totalUnreadChatrooms} unread chatroom messages`}
                />
              )}
            </button>
          </div>

          <div className="chatrooms-rail-list" role="list" aria-label="Chatrooms">
            {isWhitelistedConnected &&
              rooms.map((room) => {
                const isActive = activeRouteGroupId === room.groupId;
                return (
                  <button
                    key={room.groupId}
                    type="button"
                    role="listitem"
                    className={`chatrooms-rail-item ${isActive ? 'active' : ''}`}
                    data-testid={`sidebar-rail-room-${room.groupId}`}
                    title={`${room.name}${room.unreadCount > 0 ? ` (${room.unreadCount} unread)` : ''}`}
                    aria-label={room.name}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => onNavigate(`/chat/${encodeURIComponent(room.groupId)}`)}
                  >
                    <span className="chatrooms-rail-glyph">{getRoomMonogram(room)}</span>
                    {room.unreadCount > 0 && (
                      <span className="chatrooms-rail-item-pip" aria-hidden="true" />
                    )}
                  </button>
                );
              })}

            {isWhitelistedConnected && isAdmin && (
              <button
                type="button"
                className="chatrooms-rail-add"
                data-testid="sidebar-create-chatroom-btn"
                title="New Chatroom"
                aria-label="New Chatroom"
                onClick={onOpenCreateRoom}
              >
                +
              </button>
            )}
          </div>

          <div className="chatrooms-rail-foot">
            <a
              href="/chat"
              className={`chatrooms-rail-lobby ${isLobbyActive ? 'active' : ''}`}
              title={`All Chatrooms · ${statusLabel}`}
              aria-label="All Chatrooms"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('/chat');
              }}
            >
              <RoomsGridIcon />
              <span className={`status-dot ${statusDotClass} chatrooms-rail-status`} />
            </a>
          </div>
        </div>
      ) : (
        <div className="chatrooms-panel-inner">
          <div className="chatrooms-sidebar-head">
            <div className="chatrooms-sidebar-title-group">
              <span className="mono-label chatrooms-sidebar-label">CHATROOMS</span>
              <span className="badge badge-neutral chatrooms-count-badge" data-testid="sidebar-room-count">
                {rooms.length}
              </span>
              {isAdmin && (
                <span className="badge badge-rust" data-testid="sidebar-admin-badge">
                  ADMIN
                </span>
              )}
            </div>

            <button
              type="button"
              className="chatrooms-toggle-btn"
              data-testid="chatrooms-sidebar-toggle"
              aria-expanded="true"
              aria-label="Collapse chatrooms sidebar"
              title="Collapse chatrooms sidebar"
              onClick={toggleSidebar}
            >
              <ChevronIcon collapsed={false} />
            </button>
          </div>

          {isWhitelistedConnected && isAdmin && (
            <div className="chatrooms-sidebar-create">
              <button
                type="button"
                className="btn btn-xs chatrooms-create-btn"
                data-testid="sidebar-create-chatroom-btn"
                onClick={onOpenCreateRoom}
              >
                + NEW CHATROOM
              </button>
            </div>
          )}

          {isWhitelistedConnected && rooms.length > 6 && (
            <div className="chatrooms-sidebar-filter">
              <input
                type="search"
                className="input chatrooms-filter-input"
                placeholder="Filter rooms…"
                aria-label="Filter chatrooms"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
              />
            </div>
          )}

          <div className="chatrooms-sidebar-body">
            {!pubkey ? (
              <div className="chatrooms-sidebar-state" data-testid="sidebar-logged-out">
                <div className="mono-micro muted" style={{ marginBottom: '0.4rem' }}>
                  NIP-29 RELAY GROUPS
                </div>
                <p className="chatrooms-state-copy">
                  Sign in with your Nostr key to enter live member chatrooms.
                </p>
                <button type="button" className="btn btn-xs btn-ghost" onClick={onOpenAuth}>
                  SIGN IN
                </button>
              </div>
            ) : isRestricted ? (
              <div className="chatrooms-sidebar-state" data-testid="sidebar-restricted">
                <div className="mono-micro" style={{ color: 'var(--rust)', marginBottom: '0.4rem' }}>
                  ADMISSION REQUIRED
                </div>
                <p className="chatrooms-state-copy">
                  Whitelist your npub to access exclusive relay chatrooms.
                </p>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => onNavigate('/access')}
                >
                  ADMISSION →
                </button>
              </div>
            ) : !isWhitelistedConnected ? (
              <div className="chatrooms-sidebar-state">
                <div className="chatrooms-sync-row">
                  <span className={`status-dot ${statusDotClass}`} />
                  <span className="mono-micro muted">{statusLabel}</span>
                </div>
              </div>
            ) : rooms.length === 0 ? (
              <div className="chatrooms-sidebar-state" data-testid="sidebar-empty">
                {directoryLoading ? (
                  <div className="chatrooms-sync-row">
                    <span className="status-dot status-dot-gold status-dot-pulse" />
                    <span className="mono-micro muted">LOADING ROOMS…</span>
                  </div>
                ) : (
                  <>
                    <p className="chatrooms-state-copy">
                      {isAdmin
                        ? 'No chatrooms exist yet. Create the first room for members.'
                        : 'No chatrooms are open yet.'}
                    </p>
                    {isAdmin && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        data-testid="sidebar-create-first-room-btn"
                        onClick={onOpenCreateRoom}
                      >
                        + CREATE FIRST CHATROOM
                      </button>
                    )}
                  </>
                )}
              </div>
            ) : filteredRooms.length === 0 ? (
              <div className="chatrooms-sidebar-state">
                <p className="chatrooms-state-copy">No chatrooms match &ldquo;{filterText}&rdquo;.</p>
              </div>
            ) : (
              <ul className="chatrooms-list" role="list">
                {filteredRooms.map((room) => {
                  const isActive = activeRouteGroupId === room.groupId;
                  return (
                    <li
                      key={room.groupId}
                      className={`chatrooms-list-item ${isActive ? 'active' : ''} ${
                        room.unreadCount > 0 ? 'has-unread' : ''
                      }`}
                    >
                      <a
                        href={`/chat/${encodeURIComponent(room.groupId)}`}
                        className="chatrooms-room-link"
                        data-testid={`sidebar-room-${room.groupId}`}
                        aria-current={isActive ? 'page' : undefined}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                            return;
                          }
                          e.preventDefault();
                          onNavigate(`/chat/${encodeURIComponent(room.groupId)}`);
                        }}
                      >
                        <span className="chatrooms-room-icon">{renderRoomPrefix(room)}</span>
                        <span className="chatrooms-room-text">
                          <span className="chatrooms-room-name">{room.name}</span>
                          <span className="chatrooms-room-meta">
                            {room.memberCount} {room.memberCount === 1 ? 'member' : 'members'}
                            {room.isHidden ? ' · hidden' : ''}
                          </span>
                        </span>
                        {room.unreadCount > 0 && (
                          <span
                            className="chatrooms-unread-pill"
                            data-testid={`sidebar-unread-${room.groupId}`}
                            aria-label={`${room.unreadCount} unread messages`}
                          >
                            {room.unreadCount}
                          </span>
                        )}
                      </a>

                      {isAdmin && (
                        <button
                          type="button"
                          className="chatrooms-mod-icon-btn"
                          data-testid={`sidebar-mod-room-${room.groupId}`}
                          title={`Moderate #${room.name}`}
                          aria-label={`Moderate ${room.name}`}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onOpenModRoom(room.groupId);
                          }}
                        >
                          <GearIcon />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="chatrooms-sidebar-foot">
            <a
              href="/chat"
              className={`chatrooms-foot-link ${isLobbyActive ? 'active' : ''}`}
              data-testid="sidebar-all-chatrooms-link"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onNavigate('/chat');
              }}
            >
              <span>ALL CHATROOMS</span>
              <span className="chatrooms-foot-status">
                <span className={`status-dot ${statusDotClass}`} />
                <span className="mono-micro">{statusLabel}</span>
              </span>
            </a>
          </div>
        </div>
      )}
    </aside>
  );
};
