import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pickNextAdIndex, type PublicCommunityAdDTO } from '@scruple-talk/shared';
import { recordAdClick, recordAdImpression } from '../lib/ads-client';
import { useOptionalAds, type AdsContextValue } from '../state/AdsContext';
import { useAuth } from '../state/AuthContext';
import { useOptionalChatrooms } from '../state/ChatroomsContext';
import { useOptionalConfig } from '../state/ConfigContext';

function formatDestinationHost(targetUrl: string): string {
  const trimmed = targetUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  try {
    return new URL(trimmed).hostname.replace(/^www\./, '');
  } catch {
    return trimmed;
  }
}

export interface CommunityAdSlotProps {
  ad: Pick<
    PublicCommunityAdDTO,
    'id' | 'title' | 'tagline' | 'badge' | 'targetUrl' | 'imageUrl' | 'layout'
  >;
  onNavigate?: (path: string) => void;
  onTrackClick?: (adId: string) => void;
  preview?: boolean;
}

/**
 * Pure visual spotlight card rendered both beside page titles across the forum
 * and inside the `/admin` console WYSIWYG preview. Uses semantic `spotlight-*`
 * classes and attributes so self-hosted community spotlights are not hidden by
 * generic ad-blocker cosmetic rules.
 */
export const CommunityAdSlot: React.FC<CommunityAdSlotProps> = ({
  ad,
  onNavigate,
  onTrackClick,
  preview = false,
}) => {
  const isInternal = ad.targetUrl.trim().startsWith('/');
  const hostLabel = formatDestinationHost(ad.targetUrl);
  const badgeText = ad.badge.trim() || 'COMMUNITY';
  const showGraphicLayout = ad.layout === 'banner' && ad.imageUrl.trim().length > 0;

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (preview) {
      e.preventDefault();
      return;
    }
    onTrackClick?.(ad.id);
    if (isInternal && onNavigate) {
      e.preventDefault();
      onNavigate(ad.targetUrl.trim());
    }
  };

  return (
    <a
      href={ad.targetUrl.trim() || '#'}
      target={isInternal ? undefined : '_blank'}
      rel={isInternal ? undefined : 'noopener noreferrer'}
      className={`spotlight-card ${
        showGraphicLayout ? 'spotlight-card--graphic' : 'spotlight-card--editorial'
      }`}
      data-testid={preview ? 'spotlight-card-preview' : 'spotlight-card'}
      data-spotlight-id={ad.id}
      aria-label={`${badgeText}: ${ad.title}${ad.tagline ? ` — ${ad.tagline}` : ''}`}
      onClick={handleClick}
    >
      {showGraphicLayout ? (
        <>
          <img
            src={ad.imageUrl.trim()}
            alt={ad.title}
            className="spotlight-graphic-img"
            loading="eager"
          />
          <span className="spotlight-graphic-chip" aria-hidden="true">
            {badgeText} {isInternal ? '→' : '↗'}
          </span>
        </>
      ) : (
        <>
          {ad.imageUrl.trim().length > 0 && (
            <span className="spotlight-thumb-wrap" aria-hidden="true">
              <img
                src={ad.imageUrl.trim()}
                alt=""
                className="spotlight-thumb"
                loading="eager"
              />
            </span>
          )}
          <span className="spotlight-body">
            <span className="spotlight-head-row">
              <span className="spotlight-badge">{badgeText}</span>
              <span className="spotlight-title">{ad.title || 'Untitled Community Project'}</span>
              <span className="spotlight-arrow" aria-hidden="true">
                {isInternal ? '→' : '↗'}
              </span>
            </span>
            <span className="spotlight-tagline">
              {ad.tagline.trim() || hostLabel || 'Community project on Scruple'}
            </span>
          </span>
        </>
      )}
    </a>
  );
};

export interface CommunityAdBannerProps {
  onNavigate: (path: string) => void;
  className?: string;
}

const CommunityAdBannerInner: React.FC<{
  adsCtx: AdsContextValue;
  onNavigate: (path: string) => void;
  className?: string;
}> = ({ adsCtx, onNavigate, className = '' }) => {
  const { pubkey } = useAuth();
  const chatrooms = useOptionalChatrooms();
  const configCtx = useOptionalConfig();

  const isAdmin =
    chatrooms?.isAdmin ??
    Boolean(
      pubkey &&
        configCtx?.config.adminPubkeys?.some((pk) => pk.toLowerCase() === pubkey.toLowerCase()),
    );

  const { enabled, settings, ads } = adsCtx;

  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [paused, setPaused] = useState<boolean>(false);
  const lastImpressedRef = useRef<{ id: string; at: number } | null>(null);

  const adIdsKey = useMemo(() => ads.map((a) => `${a.id}:${a.weight}`).join('|'), [ads]);

  useEffect(() => {
    if (ads.length === 0) {
      setCurrentIndex(0);
      return;
    }
    const mode = settings?.rotationMode ?? 'weighted';
    const nextIdx = mode === 'sequential' ? 0 : pickNextAdIndex(ads, -1, mode);
    setCurrentIndex(nextIdx >= 0 ? nextIdx : 0);
  }, [adIdsKey, settings?.rotationMode]);

  const activeIndex = ads.length > 0 ? Math.min(currentIndex, ads.length - 1) : -1;
  const currentAd = activeIndex >= 0 ? ads[activeIndex] : null;

  useEffect(() => {
    if (!enabled || !currentAd) return;
    const now = Date.now();
    const prev = lastImpressedRef.current;
    if (prev && prev.id === currentAd.id && now - prev.at < 2000) {
      return;
    }
    lastImpressedRef.current = { id: currentAd.id, at: now };
    recordAdImpression(currentAd.id);
  }, [enabled, currentAd?.id, activeIndex]);

  useEffect(() => {
    if (!enabled || ads.length <= 1 || paused) return;
    const intervalSec = Math.max(5, settings?.rotationIntervalSeconds ?? 12);
    const mode = settings?.rotationMode ?? 'weighted';

    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      setCurrentIndex((prev) => pickNextAdIndex(ads, prev, mode));
    }, intervalSec * 1000);

    return () => clearInterval(timer);
  }, [enabled, ads, paused, settings?.rotationIntervalSeconds, settings?.rotationMode]);

  const handleStep = useCallback(
    (delta: number) => {
      if (ads.length <= 1) return;
      setCurrentIndex((prev) => (prev + delta + ads.length) % ads.length);
    },
    [ads.length],
  );

  if (!enabled || !currentAd) {
    return null;
  }

  return (
    <aside
      className={`community-spotlight ${className}`.trim()}
      data-testid="community-spotlight"
      aria-label="Community project spotlight"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className="spotlight-meta-bar">
        <span className="spotlight-kicker">COMMUNITY SPOTLIGHT</span>
        <div className="spotlight-meta-right">
          {ads.length > 1 && (
            <div className="spotlight-controls" aria-label="Rotate community projects">
              <button
                type="button"
                className="spotlight-nav-btn"
                data-testid="spotlight-prev"
                aria-label="Previous community project"
                onClick={() => handleStep(-1)}
              >
                ‹
              </button>
              <span className="spotlight-counter tabular" data-testid="spotlight-counter">
                {activeIndex + 1}/{ads.length}
              </span>
              <button
                type="button"
                className="spotlight-nav-btn"
                data-testid="spotlight-next"
                aria-label="Next community project"
                onClick={() => handleStep(1)}
              >
                ›
              </button>
            </div>
          )}
          {isAdmin && (
            <button
              type="button"
              className="spotlight-manage-btn"
              data-testid="spotlight-manage-btn"
              title="Manage community spotlights"
              onClick={() => onNavigate('/admin')}
            >
              MANAGE →
            </button>
          )}
        </div>
      </div>

      <CommunityAdSlot
        key={currentAd.id}
        ad={currentAd}
        onNavigate={onNavigate}
        onTrackClick={recordAdClick}
      />
    </aside>
  );
};

/**
 * Inline rotating community project spotlight designed to sit cleanly to the
 * right of forum page titles (Topics, Boards, Categories, Latest, Leaderboards,
 * Trade, and Nostr).
 */
export const CommunityAdBanner: React.FC<CommunityAdBannerProps> = ({
  onNavigate,
  className = '',
}) => {
  const adsCtx = useOptionalAds();
  if (!adsCtx || !adsCtx.enabled || adsCtx.ads.length === 0) {
    return null;
  }
  return <CommunityAdBannerInner adsCtx={adsCtx} onNavigate={onNavigate} className={className} />;
};
