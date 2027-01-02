import React, { useEffect, useRef, useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import { copyToClipboard } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useAuth } from '../state/AuthContext';
import { useOptionalChatrooms } from '../state/ChatroomsContext';
import { useOptionalConfig } from '../state/ConfigContext';
import { useMessages } from '../state/MessagesContext';
import { usePreferences } from '../state/PreferencesContext';
import { useRelay } from '../state/RelayContext';
import { THEME_INFO, useTheme } from '../state/ThemeContext';
import { useOptionalTrade } from '../state/TradeContext';
import { useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';
import { ScrupleMedallion } from './BrandMark';
import { NotificationsMenu } from './NotificationsMenu';
import { OnlineUsersMenu } from './OnlineUsersMenu';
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
  const configCtx = useOptionalConfig();
  const totalUnreadChatrooms = chatrooms?.totalUnreadChatrooms ?? 0;
  const isAdmin =
    chatrooms?.isAdmin ??
    Boolean(
      pubkey &&
        configCtx?.config.adminPubkeys?.some((pk) => pk.toLowerCase() === pubkey.toLowerCase()),
    );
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
  const showAdmissionLink = !(isLoggedIn && isWhitelistedConnected);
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
  const isAdminActive =
    currentPath === '/admin' || currentPath.startsWith('/admin/');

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
          <span className="nav-icon-divider" aria-hidden="true" />
          <span className="nav-icon-group">
            <span className="nav-icon-wrap">
              <a
                href="/leaderboards"
                className={`nav-link nav-icon-link ${isLeaderboardsActive ? 'active' : ''}`}
                data-testid="nav-leaderboards-link"
                aria-label="Leaderboards"
                title="Leaderboards"
                onClick={(e) => navClick(e, '/leaderboards')}
              >
                <svg
                  className="nav-icon-svg"
                  width="17"
                  height="17"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <rect x="3" y="12" width="4.5" height="9" />
                  <rect x="9.75" y="4" width="4.5" height="17" />
                  <rect x="16.5" y="8.5" width="4.5" height="12.5" />
                </svg>
              </a>
              <span className="nav-icon-tip" aria-hidden="true">
                Leaderboards
              </span>
            </span>

            <span className="nav-icon-wrap">
              <a
                href="/nostr"
                className={`nav-link nav-icon-link ${isNostrActive ? 'active' : ''}`}
                data-testid="nav-nostr-link"
                aria-label="Nostr"
                title="Nostr"
                onClick={(e) => navClick(e, '/nostr')}
              >
                <svg
                  className="nav-icon-svg"
                  width="18"
                  height="18"
                  viewBox="0 0 256 256"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M210.8 199.4c0 3.1-2.5 5.7-5.7 5.7h-68c-3.1 0-5.7-2.5-5.7-5.7v-15.5c.3-19 2.3-37.2 6.5-45.5 2.5-5 6.7-7.7 11.5-9.1 9.1-2.7 24.9-.9 31.7-1.2 0 0 20.4.8 20.4-10.7s-9.1-8.6-9.1-8.6c-10 .3-17.7-.4-22.6-2.4-8.3-3.3-8.6-9.2-8.6-11.2-.4-23.1-34.5-25.9-64.5-20.1-32.8 6.2.4 53.3.4 116.1v8.4c0 3.1-2.6 5.6-5.7 5.6H57.7c-3.1 0-5.7-2.5-5.7-5.7v-144c0-3.1 2.5-5.7 5.7-5.7h31.7c3.1 0 5.7 2.5 5.7 5.7 0 4.7 5.2 7.2 9 4.5 11.4-8.2 26-12.5 42.4-12.5 36.6 0 64.4 21.4 64.4 68.7v83.2ZM150 99.3c0-6.7-5.4-12.1-12.1-12.1s-12.1 5.4-12.1 12.1 5.4 12.1 12.1 12.1S150 106 150 99.3Z" />
                </svg>
              </a>
              <span className="nav-icon-tip" aria-hidden="true">
                Nostr
              </span>
            </span>

            {isLoggedIn && (
              <span className="nav-icon-wrap">
                <a
                  href="/messages"
                  className={`nav-link nav-icon-link nav-link-messages ${isMessagesActive ? 'active' : ''}`}
                  data-testid="nav-messages-link"
                  aria-label={
                    totalUnreadDms > 0
                      ? `Messages (${totalUnreadDms} unread)`
                      : 'Messages'
                  }
                  title={
                    totalUnreadDms > 0
                      ? `Messages (${totalUnreadDms} unread)`
                      : 'Messages'
                  }
                  onClick={(e) => navClick(e, '/messages')}
                >
                  <svg
                    className="nav-icon-svg"
                    width="17"
                    height="17"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="square"
                    strokeLinejoin="miter"
                    aria-hidden="true"
                  >
                    <rect x="2.5" y="4.5" width="19" height="15" />
                    <path d="M3 5.5l9 7 9-7" />
                  </svg>
                  {totalUnreadDms > 0 && (
                    <span
                      className="nav-unread-count nav-icon-bubble"
                      data-testid="nav-messages-unread-bubble"
                      aria-label={`${totalUnreadDms} unread messages`}
                    >
                      {totalUnreadDms > 99 ? '99+' : totalUnreadDms}
                    </span>
                  )}
                </a>
                <span className="nav-icon-tip" aria-hidden="true">
                  {totalUnreadDms > 0 ? `Messages · ${totalUnreadDms}` : 'Messages'}
                </span>
              </span>
            )}
          </span>
          {showAdmissionLink && (
            <a
              href="/access"
              className={`nav-link ${currentPath === '/access' ? 'active' : ''}`}
              data-testid="nav-admission-link"
              onClick={(e) => navClick(e, '/access')}
            >
              ADMISSION
            </a>
          )}
        </nav>

        <div className="header-actions">
          {isLoggedIn && isAdmin && (
            <a
              href="/admin"
              className={`header-admin-nav-btn ${isAdminActive ? 'active' : ''}`}
              data-testid="header-admin-console-link"
              title="Open Admin Console (Community Ads)"
              onClick={(e) => navClick(e, '/admin')}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="square"
                strokeLinejoin="miter"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="3.5" />
                <path d="M12 2v3M12 19v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M2 12h3M19 12h3M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12" />
              </svg>
              ADMIN
            </a>
          )}
          {isLoggedIn && isWhitelistedConnected && <OnlineUsersMenu onNavigate={onNavigate} />}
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

                  {isAdmin && (
                    <button
                      type="button"
                      className="profile-dropdown-item"
                      data-testid="dropdown-admin-console"
                      onClick={() => {
                        setDropdownOpen(false);
                        onNavigate('/admin');
                      }}
                    >
                      <span>ADMIN CONSOLE · ADS</span>
                      <span>→</span>
                    </button>
                  )}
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
            {isLoggedIn && isAdmin && (
              <a
                href="/admin"
                className="mobile-nav-link"
                data-testid="mobile-nav-admin-link"
                onClick={(e) => navClick(e, '/admin')}
              >
                <span className="idx">AD</span>
                <span className="label">Admin Console · Ads</span>
              </a>
            )}
            {showAdmissionLink && (
              <a
                href="/access"
                className="mobile-nav-link"
                data-testid="mobile-nav-admission-link"
                onClick={(e) => navClick(e, '/access')}
              >
                <span className="idx">{isLoggedIn ? '08' : '07'}</span>
                <span className="label">Admission &amp; Whitelist</span>
              </a>
            )}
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
