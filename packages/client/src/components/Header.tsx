import React, { useEffect, useRef, useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import { copyToClipboard } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useAuth } from '../state/AuthContext';
import { useRelay } from '../state/RelayContext';
import { useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';
import { ScrupleMedallion } from './BrandMark';

interface HeaderProps {
  currentPath: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

export const Header: React.FC<HeaderProps> = ({ currentPath, onNavigate, onOpenAuth }) => {
  const { pubkey, npub, mode, disconnect } = useAuth();
  const { connectionState, isWhitelistedConnected, isRestricted, reconnect } = useRelay();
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

  const navClick = (e: React.MouseEvent, path: string) => {
    e.preventDefault();
    setMobileOpen(false);
    onNavigate(path);
  };

  const handleCopyNpub = async () => {
    if (!npub) return;
    const ok = await copyToClipboard(npub);
    if (ok) {
      setCopiedNpub(true);
      setTimeout(() => setCopiedNpub(false), 1600);
    }
  };

  const displayName = pubkey ? getDisplayName(pubkey, profile) : '';
  const isForumsActive =
    currentPath === '/' || currentPath.startsWith('/c/') || currentPath.startsWith('/t/');

  return (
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
            href="/access"
            className={`nav-link ${currentPath === '/access' ? 'active' : ''}`}
            onClick={(e) => navClick(e, '/access')}
          >
            ADMISSION
          </a>
          <a
            href="https://scruple.money"
            target="_blank"
            rel="noopener noreferrer"
            className="nav-link"
          >
            SCRUPLE.MONEY<span className="ext-arrow">↗</span>
          </a>
          <a
            href="https://explorer.scruple.money"
            target="_blank"
            rel="noopener noreferrer"
            className="nav-link"
          >
            EXPLORER<span className="ext-arrow">↗</span>
          </a>
        </nav>

        <div className="header-actions">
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
                onClick={() => setDropdownOpen((o) => !o)}
                title="Account not yet whitelisted — open menu for admission or sign out"
              >
                <Avatar pubkey={pubkey} profile={profile} size={22} />
                <span className="profile-pill-name">{displayName}</span>
                <span className="status-dot status-dot-rust" />
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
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
                onClick={() => setDropdownOpen((o) => !o)}
              >
                <Avatar pubkey={pubkey} profile={profile} size={22} />
                <span className="profile-pill-name">{displayName}</span>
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
                  className="mono-micro hide-xs"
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
            onClick={() => setMobileOpen((o) => !o)}
          >
            <span>MENU</span>
            <span className="menu-icon" aria-hidden="true">
              <span />
              <span />
            </span>
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div className="mobile-drawer">
          <div className="mobile-nav-list">
            <a href="/" className="mobile-nav-link" onClick={(e) => navClick(e, '/')}>
              <span className="idx">01</span>
              <span className="label">Forums</span>
            </a>
            <a href="/latest" className="mobile-nav-link" onClick={(e) => navClick(e, '/latest')}>
              <span className="idx">02</span>
              <span className="label">Latest Topics</span>
            </a>
            <a href="/access" className="mobile-nav-link" onClick={(e) => navClick(e, '/access')}>
              <span className="idx">03</span>
              <span className="label">Admission &amp; Whitelist</span>
            </a>
            <a
              href="https://scruple.money"
              target="_blank"
              rel="noopener noreferrer"
              className="mobile-nav-link"
            >
              <span className="idx">04</span>
              <span className="label">scruple.money ↗</span>
            </a>
          </div>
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
      )}
    </header>
  );
};
