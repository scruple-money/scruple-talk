import React, { useEffect, useRef, useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import { copyToClipboard } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useAuth } from '../state/AuthContext';
import { useOptionalChatrooms } from '../state/ChatroomsContext';
import { useMessages } from '../state/MessagesContext';
import { usePreferences } from '../state/PreferencesContext';
import { useRelay } from '../state/RelayContext';
import { THEME_INFO, useTheme } from '../state/ThemeContext';
import { useOptionalTrade } from '../state/TradeContext';
import { useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';
import { ScrupleMedallion } from './BrandMark';
import { NotificationsMenu } from './NotificationsMenu';
import { ThemeIcon, ThemeToggle } from './ThemeToggle';

interface HeaderProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
  onOpenPreferences?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  currentPath,
  onNavigate,
  onOpenAuth,
  onOpenPreferences,
}) => {
  const { pubkey, npub, mode, disconnect } = useAuth();
  const { connectionState, isWhitelistedConnected, isRestricted, reconnect } = useRelay();
  const { totalUnreadDms } = useMessages();
  const chatrooms = useOptionalChatrooms();
  const totalUnreadChatrooms = chatrooms?.totalUnreadChatrooms ?? 0;
  const isAdmin = chatrooms?.isAdmin ?? false;
  const trade = useOptionalTrade();
  const tradeActionCount = trade?.actionNeededCount ?? 0;
  const { nextTheme, cycleTheme } = useTheme();
  const { fontSizeOption } = usePreferences();
  const profile = useProfile(pubkey);

  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [copiedNpub, setCopiedNpub] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!dropdownOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropdownOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [dropdownOpen]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [mobileOpen]);

  const navClick = (e: React.MouseEvent, path: string) => {
    e.preventDefault();
    setMobileOpen(false);
    setDropdownOpen(false);
    onNavigate(path);
  };

  const handleOpenPrefs = () => {
    setDropdownOpen(false);
    setMobileOpen(false);
    onOpenPreferences?.();
  };

  const handleCopyNpub = async () => {
    if (!npub) return;
    const ok = await copyToClipboard(npub);
    if (ok) {
      setCopiedNpub(true);
      setTimeout(() => setCopiedNpub(false), 1600);
    }
  };

  const isLoggedIn = Boolean(pubkey);
  const displayName = pubkey ? getDisplayName(pubkey, profile) : '';
  const hasMenuBadges =
    isLoggedIn && (totalUnreadDms > 0 || tradeActionCount > 0 || totalUnreadChatrooms > 0);
  const isForumsActive =
    currentPath === '/' || currentPath.startsWith('/c/') || currentPath.startsWith('/t/');
  const isChatActive =
    currentPath === '/chat' ||
    currentPath.startsWith('/chat/') ||
    currentPath === '/chatrooms' ||
    currentPath.startsWith('/chatrooms/');
  const isTradeActive =
    currentPath === '/trade' || currentPath.startsWith('/trade/');
  const isLeaderboardsActive =
    currentPath === '/leaderboards' || currentPath === '/leaderboard';
  const isNostrActive =
    currentPath === '/nostr' || currentPath.startsWith('/nostr/');
  const isMessagesActive =
    currentPath === '/messages' || currentPath.startsWith('/messages/');

  return (
    <>
    <header className="site-header">
      <div className="container header-inner">
        <a
          href="/"
          className="brand-lockup"
          onClick={(e) => navClick(e, '/')}
          aria-label="Scruple Talk home"
        >
          <ScrupleMedallion size={32} className="brand-medallion" />
          <span className="brand-wordmark">Scruple</span>
          <span className="brand-divider" aria-hidden="true" />
          <span className="brand-sub">TALK</span>
        </a>

        <nav className="primary-nav" aria-label="Primary navigation">
          <a
            href="/"
            className={`nav-link ${isForumsActive ? 'active' : ''}`}
            onClick={(e) => navClick(e, '/')}
          >
            FORUMS
          </a>
          <a
            href="/latest"
            className={`nav-link ${currentPath === '/latest' ? 'active' : ''}`}
            onClick={(e) => navClick(e, '/latest')}
          >
            LATEST
          </a>
          <a
            href="/chat"
            className={`nav-link nav-link-messages ${isChatActive ? 'active' : ''}`}
            data-testid="nav-chatrooms-link"
            onClick={(e) => navClick(e, '/chat')}
          >
            CHATROOMS
            {isLoggedIn && totalUnreadChatrooms > 0 && (
              <span
                className="nav-unread-count"
                data-testid="nav-chatrooms-unread-count"
                aria-label={`${totalUnreadChatrooms} unread chatroom messages`}
              >
                {totalUnreadChatrooms}
              </span>
            )}
          </a>
          <a
            href="/trade"
            className={`nav-link nav-link-trade ${isTradeActive ? 'active' : ''}`}
            data-testid="nav-trade-link"
            onClick={(e) => navClick(e, '/trade')}
          >
            TRADE
            {isLoggedIn && tradeActionCount > 0 && (
              <span
                className="nav-unread-count"
                data-testid="nav-trade-action-count"
                aria-label={`${tradeActionCount} pending trade actions`}
              >
                {tradeActionCount}
              </span>
            )}
          </a>
          <a
            href="/leaderboards"
            className={`nav-link ${isLeaderboardsActive ? 'active' : ''}`}
            data-testid="nav-leaderboards-link"
            onClick={(e) => navClick(e, '/leaderboards')}
          >
            LEADERBOARDS
          </a>
          <a
            href="/nostr"
            className={`nav-link ${isNostrActive ? 'active' : ''}`}
            data-testid="nav-nostr-link"
            onClick={(e) => navClick(e, '/nostr')}
          >
            NOSTR
          </a>
          {isLoggedIn && (
            <a
              href="/messages"
              className={`nav-link nav-link-messages ${isMessagesActive ? 'active' : ''}`}
              data-testid="nav-messages-link"
              onClick={(e) => navClick(e, '/messages')}
            >
              MESSAGES
              {totalUnreadDms > 0 && (
                <span
                  className="nav-unread-count"
                  aria-label={`${totalUnreadDms} unread messages`}
                >
                  {totalUnreadDms}
                </span>
              )}
            </a>
          )}
          <a
            href="/access"
            className={`nav-link ${currentPath === '/access' ? 'active' : ''}`}
            onClick={(e) => navClick(e, '/access')}
          >
            ADMISSION
          </a>
        </nav>

        <div className="header-actions">
          {isLoggedIn && <NotificationsMenu onNavigate={onNavigate} />}
          {!pubkey || !npub ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenAuth}
            >
              SIGN IN
            </button>
          ) : isRestricted ? (
            <div className="profile-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className="profile-pill profile-pill-unpaid"
                aria-expanded={dropdownOpen}
                aria-label={`${displayName} — account not yet whitelisted`}
                onClick={() => {
                  setMobileOpen(false);
                  setDropdownOpen((o) => !o);
                }}
                title="Account not yet whitelisted — open menu for admission or sign out"
              >
                <Avatar pubkey={pubkey} profile={profile} size={22} />
                <span className="profile-pill-name">{displayName}</span>
                <span className="status-dot status-dot-rust" />
                <span className="mono-micro profile-pill-status-text" style={{ color: 'var(--rust)' }}>
                  UNPAID
                </span>
              </button>

              {dropdownOpen && (
                <div className="profile-dropdown" role="menu">
                  <div className="profile-dropdown-head">
                    <div style={{ fontWeight: 600, fontSize: '0.96rem', color: 'var(--ink)' }}>
                      {displayName}
                    </div>
                    <div className="profile-dropdown-npub">{truncateNpub(npub, 16, 10)}</div>
                    <div style={{ marginTop: '0.45rem', display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                      <span className="badge badge-neutral">
                        {mode === 'nip46' ? 'NIP-46 BUNKER' : 'NIP-07 EXT'}
                      </span>
                      <span className="badge badge-rust">NOT WHITELISTED</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      onNavigate('/access');
                    }}
                  >
                    <span>ADMISSION GATE · PAY</span>
                    <span>→</span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => void handleCopyNpub()}
                  >
                    <span>{copiedNpub ? 'COPIED NPUB ✓' : 'COPY NPUB'}</span>
                    <span>⎘</span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    data-testid="dropdown-prefs-open"
                    onClick={handleOpenPrefs}
                  >
                    <span>PREFERENCES · TEXT SIZE</span>
                    <span>Aa {fontSizeOption.percent}%</span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    data-testid="dropdown-theme-toggle"
                    onClick={(e) => cycleTheme(e.currentTarget)}
                  >
                    <span>SWITCH TO {THEME_INFO[nextTheme].name.toUpperCase()}</span>
                    <span className="theme-dropdown-icon">
                      <ThemeIcon target={nextTheme} size={15} />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      void disconnect();
                    }}
                  >
                    <span>SIGN OUT / SWITCH KEY</span>
                    <span>×</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="profile-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className="profile-pill"
                aria-expanded={dropdownOpen}
                aria-label={`${displayName} — account and preferences`}
                onClick={() => {
                  setMobileOpen(false);
                  setDropdownOpen((o) => !o);
                }}
              >
                <Avatar pubkey={pubkey} profile={profile} size={22} />
                <span className="profile-pill-name">{displayName}</span>
                {isAdmin && (
                  <span
                    className="badge badge-rust header-admin-badge"
                    data-testid="header-admin-badge"
                  >
                    ADMIN
                  </span>
                )}
                <span
                  className={`status-dot ${
                    isWhitelistedConnected
                      ? 'status-dot-olive'
                      : connectionState === 'error'
                        ? 'status-dot-rust'
                        : 'status-dot-gold status-dot-pulse'
                  }`}
                />
                <span
                  className="mono-micro hide-xs hide-md profile-pill-status-text"
                  style={{
                    color: isWhitelistedConnected
                      ? 'var(--olive)'
                      : connectionState === 'error'
                        ? 'var(--rust)'
                        : 'var(--gold)',
                  }}
                >
                  {isWhitelistedConnected
                    ? 'NIP-42 ✓'
                    : connectionState === 'authenticating'
                      ? 'AUTH…'
                      : connectionState === 'connecting'
                        ? 'CONNECTING'
                        : 'OFFLINE'}
                </span>
              </button>

              {dropdownOpen && (
                <div className="profile-dropdown" role="menu">
                  <div className="profile-dropdown-head">
                    <div style={{ fontWeight: 600, fontSize: '0.96rem', color: 'var(--ink)' }}>
                      {displayName}
                    </div>
                    {profile?.nip05 && (
                      <div className="mono-micro" style={{ color: 'var(--olive)', marginTop: '0.15rem' }}>
                        ✓ {profile.nip05}
                      </div>
                    )}
                    <div className="profile-dropdown-npub">{truncateNpub(npub, 16, 10)}</div>
                    <div style={{ marginTop: '0.45rem', display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                      {isAdmin && (
                        <span className="badge badge-rust" data-testid="dropdown-admin-badge">
                          ADMIN
                        </span>
                      )}
                      <span className="badge badge-neutral">
                        {mode === 'nip46' ? 'NIP-46 BUNKER' : 'NIP-07 EXT'}
                      </span>
                      <span
                        className={`badge ${
                          isWhitelistedConnected ? 'badge-olive' : 'badge-gold'
                        }`}
                      >
                        {connectionState.toUpperCase()}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => void handleCopyNpub()}
                  >
                    <span>{copiedNpub ? 'COPIED NPUB ✓' : 'COPY NPUB'}</span>
                    <span>⎘</span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      onNavigate('/access');
                    }}
                  >
                    <span>ADMISSION RECEIPT</span>
                    <span>→</span>
                  </button>
                  {!isWhitelistedConnected && (
                    <button
                      type="button"
                      className="profile-dropdown-item"
                      onClick={() => {
                        setDropdownOpen(false);
                        reconnect();
                      }}
                    >
                      <span>RECONNECT RELAY</span>
                      <span>↻</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    data-testid="dropdown-prefs-open"
                    onClick={handleOpenPrefs}
                  >
                    <span>PREFERENCES · TEXT SIZE</span>
                    <span>Aa {fontSizeOption.percent}%</span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    data-testid="dropdown-theme-toggle"
                    onClick={(e) => cycleTheme(e.currentTarget)}
                  >
                    <span>SWITCH TO {THEME_INFO[nextTheme].name.toUpperCase()}</span>
                    <span className="theme-dropdown-icon">
                      <ThemeIcon target={nextTheme} size={15} />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="profile-dropdown-item"
                    onClick={() => {
                      setDropdownOpen(false);
                      void disconnect();
                    }}
                  >
                    <span>SIGN OUT / SWITCH KEY</span>
                    <span>×</span>
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="menu-toggle"
            aria-expanded={mobileOpen}
            aria-label="Toggle navigation menu"
            onClick={() => {
              setDropdownOpen(false);
              setMobileOpen((o) => !o);
            }}
          >
            <span className="menu-toggle-label">MENU</span>
            <span className="menu-icon" aria-hidden="true">
              <span />
              <span />
            </span>
            {!mobileOpen && hasMenuBadges && (
              <span className="menu-toggle-dot" aria-hidden="true" />
            )}
          </button>

          <div className="theme-control prefs-control">
            <button
              type="button"
              className="prefs-toggle-btn"
              data-testid="prefs-toggle"
              aria-label={`Display preferences (Text size ${fontSizeOption.percent}%)`}
              onClick={handleOpenPrefs}
            >
              Aa
            </button>
            <span className="theme-toggle-tip" aria-hidden="true">
              Preferences · {fontSizeOption.percent}%
            </span>
          </div>

          <ThemeToggle />
        </div>
      </div>

      {mobileOpen && (
        <div className="mobile-drawer" data-testid="mobile-drawer">
          <div className="mobile-nav-list">
            <a href="/" className="mobile-nav-link" onClick={(e) => navClick(e, '/')}>
              <span className="idx">01</span>
              <span className="label">Forums</span>
            </a>
            <a href="/latest" className="mobile-nav-link" onClick={(e) => navClick(e, '/latest')}>
              <span className="idx">02</span>
              <span className="label">Latest Topics</span>
            </a>
            <a
              href="/chat"
              className="mobile-nav-link"
              data-testid="mobile-nav-chatrooms-link"
              onClick={(e) => navClick(e, '/chat')}
            >
              <span className="idx">03</span>
              <span className="label">
                Chatrooms
                {isLoggedIn && totalUnreadChatrooms > 0 && (
                  <span className="nav-unread-count mobile-unread-count">
                    {totalUnreadChatrooms}
                  </span>
                )}
              </span>
            </a>
            <a
              href="/trade"
              className="mobile-nav-link"
              data-testid="mobile-nav-trade-link"
              onClick={(e) => navClick(e, '/trade')}
            >
              <span className="idx">04</span>
              <span className="label">
                Trade
                {isLoggedIn && tradeActionCount > 0 && (
                  <span className="nav-unread-count mobile-unread-count">
                    {tradeActionCount}
                  </span>
                )}
              </span>
            </a>
            <a
              href="/leaderboards"
              className="mobile-nav-link"
              data-testid="mobile-nav-leaderboards-link"
              onClick={(e) => navClick(e, '/leaderboards')}
            >
              <span className="idx">05</span>
              <span className="label">Leaderboards</span>
            </a>
            <a
              href="/nostr"
              className="mobile-nav-link"
              data-testid="mobile-nav-nostr-link"
              onClick={(e) => navClick(e, '/nostr')}
            >
              <span className="idx">06</span>
              <span className="label">Nostr Dashboard</span>
            </a>
            {isLoggedIn && (
              <a
                href="/messages"
                className="mobile-nav-link"
                onClick={(e) => navClick(e, '/messages')}
              >
                <span className="idx">07</span>
                <span className="label">
                  Messages
                  {totalUnreadDms > 0 && (
                    <span className="nav-unread-count mobile-unread-count">
                      {totalUnreadDms}
                    </span>
                  )}
                </span>
              </a>
            )}
            <a href="/access" className="mobile-nav-link" onClick={(e) => navClick(e, '/access')}>
              <span className="idx">{isLoggedIn ? '08' : '07'}</span>
              <span className="label">Admission &amp; Whitelist</span>
            </a>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              style={{ width: '100%' }}
              onClick={handleOpenPrefs}
            >
              PREFERENCES · TEXT SIZE ({fontSizeOption.percent}%)
            </button>
            {pubkey && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ width: '100%' }}
                onClick={() => {
                  setMobileOpen(false);
                  void disconnect();
                }}
              >
                SIGN OUT / SWITCH IDENTITY
              </button>
            )}
          </div>
        </div>
      )}
    </header>
    {mobileOpen && (
      <div
        className="mobile-drawer-backdrop"
        data-testid="mobile-drawer-backdrop"
        aria-hidden="true"
        onClick={() => setMobileOpen(false)}
      />
    )}
    </>
  );
};
