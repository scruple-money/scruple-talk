import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_COMMUNITY_AD_SETTINGS,
  type CommunityAdSettingsDTO,
  type PublicCommunityAdDTO,
} from '@scruple-talk/shared';
import { fetchPublicAds } from '../lib/ads-client';

export interface AdsContextValue {
  enabled: boolean;
  settings: CommunityAdSettingsDTO;
  ads: PublicCommunityAdDTO[];
  loading: boolean;
  refreshPublicAds: () => Promise<void>;
}

const AdsContext = createContext<AdsContextValue | null>(null);

export const AdsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [enabled, setEnabled] = useState<boolean>(DEFAULT_COMMUNITY_AD_SETTINGS.enabled);
  const [settings, setSettings] = useState<CommunityAdSettingsDTO>(DEFAULT_COMMUNITY_AD_SETTINGS);
  const [ads, setAds] = useState<PublicCommunityAdDTO[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  const refreshPublicAds = useCallback(async () => {
    try {
      const data = await fetchPublicAds();
      setEnabled(Boolean(data.enabled));
      setSettings(data.settings ?? DEFAULT_COMMUNITY_AD_SETTINGS);
      setAds(Array.isArray(data.ads) ? data.ads : []);
    } catch {
      // Fail gracefully without blocking forum browsing
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetchPublicAds(controller.signal)
      .then((data) => {
        if (!active) return;
        setEnabled(Boolean(data.enabled));
        setSettings(data.settings ?? DEFAULT_COMMUNITY_AD_SETTINGS);
        setAds(Array.isArray(data.ads) ? data.ads : []);
      })
      .catch(() => {
        // Non-fatal
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const value = useMemo<AdsContextValue>(
    () => ({
      enabled,
      settings,
      ads,
      loading,
      refreshPublicAds,
    }),
    [enabled, settings, ads, loading, refreshPublicAds],
  );

  return <AdsContext.Provider value={value}>{children}</AdsContext.Provider>;
};

export function useAds(): AdsContextValue {
  const ctx = useContext(AdsContext);
  if (!ctx) throw new Error('useAds must be used inside AdsProvider');
  return ctx;
}

export function useOptionalAds(): AdsContextValue | null {
  return useContext(AdsContext);
}
