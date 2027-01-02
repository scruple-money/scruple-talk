import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pickNextAdIndex, type PublicCommunityAdDTO } from '@scruple-talk/shared';
import { recordAdClick, recordAdImpression } from '../lib/ads-client';
import { useOptionalAds } from '../state/AdsContext';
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
 * Pure visual ad unit rendered both in the live top-right forum header strip
 * and inside the `/admin` console WYSIWYG preview.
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
  const showBannerLayout = ad.layout === 'banner' && ad.imageUrl.trim().length > 0;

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
      rel={isInternal ? undefined : 'noopener noreferrer sponsored'}
      className={`ad-unit ${showBannerLayout ? 'ad-unit--banner' : 'ad-unit--card'}`}
      data-testid={preview ? 'ad-unit-preview' : 'header-ad-unit'}
      data-ad-id={ad.id}
      aria-label={`${badgeText}: ${ad.title}${ad.tagline ? ` — ${ad.tagline}` : ''}`}
      onClick={handleClick}
    >
      {showBannerLayout ? (
        <>
          <img
            src={ad.imageUrl.trim()}
            alt={ad.title}
            className="ad-unit-banner-img"
            loading="eager"
          />
          <span className="ad-unit-banner-chip" aria-hidden="true">
            {badgeText} {isInternal ? '→' : '↗'}
          </span>
        </>
      ) : (
        <>
          {ad.imageUrl.trim().length > 0 && (
            <span className="ad-unit-thumb-wrap" aria-hidden="true">
              <img
                src={ad.imageUrl.trim()}
                alt=""
                className="ad-unit-thumb"
                loading="eager"
              />
            </span>
          )}
          <span className="ad-unit-body">
            <span className="ad-unit-head-row">
              <span className="ad-unit-badge">{badgeText}</span>
              <span className="ad-unit-title">{ad.title || 'Untitled Community Project'}</span>
              <span className="ad-unit-arrow" aria-hidden="true">
                {isInternal ? '→' : '↗'}
              </span>
            </span>
            <span className="ad-unit-tagline">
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
}

export const CommunityAdBanner: React.FC<CommunityAdBannerProps> = ({ onNavigate }) => {
  const adsCtx = useOptionalAds();
  const { pubkey } = useAuth();
  const chatrooms = useOptionalChatrooms();
  const configCtx = useOptionalConfig();

  const isAdmin =
    chatrooms?.isAdmin ??
    Boolean(
      pubkey &&
        configCtx?.config.adminPubkeys?.some((pk) => pk.toLowerCase() === pubkey.toLowerCase()),
    );

  const enabled = adsCtx?.enabled ?? false;
  const settings = adsCtx?.settings;
  const ads = adsCtx?.ads ?? [];

  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [paused, setPaused] = useState<boolean>(false);
  const lastImpressedRef = useRef<{ id: string; at: number } | null>(null);

  // Pick initial ad when the live list changes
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

  // Record aggregate impression once per ad display cycle (deduped across strict-mode double renders)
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

  // Automatic rotation timer (pauses on hover/focus or hidden tab)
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
    <section
      className="header-ad-strip"
      data-testid="header-ad-strip"
      aria-label="Community project spotlight"
    >
      <div className="container header-ad-strip-inner">
        <div
          className="header-ad-cluster"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={() => setPaused(false)}
        >
          {(ads.length > 1 || isAdmin) && (
            <div className="header-ad-meta">
              <span className="header-ad-kicker">COMMUNITY</span>
              {ads.length > 1 && (
                <div className="header-ad-controls" aria-label="Rotate community projects">
                  <button
                    type="button"
                    className="header-ad-nav-btn"
                    data-testid="header-ad-prev"
                    aria-label="Previous community project"
                    onClick={() => handleStep(-1)}
                  >
                    ‹
                  </button>
                  <span className="header-ad-counter tabular" data-testid="header-ad-counter">
                    {activeIndex + 1}/{ads.length}
                  </span>
                  <button
                    type="button"
                    className="header-ad-nav-btn"
                    data-testid="header-ad-next"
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
                  className="header-ad-manage-btn"
                  data-testid="header-ad-manage-btn"
                  title="Manage community ads"
                  onClick={() => onNavigate('/admin')}
                >
                  MANAGE →
                </button>
              )}
            </div>
          )}

          <CommunityAdSlot
            key={currentAd.id}
            ad={currentAd}
            onNavigate={onNavigate}
            onTrackClick={recordAdClick}
          />
        </div>
      </div>
    </section>
  );
};
