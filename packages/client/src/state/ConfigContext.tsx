import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { AppConfigResponse } from '@scruple-talk/shared';
import { fetchAppConfig, getFallbackAppConfig } from '../lib/api-client';
import { profilePool } from '../lib/profile-pool';

interface ConfigContextValue {
  config: AppConfigResponse;
  loading: boolean;
  error: string | null;
  refreshConfig: () => Promise<void>;
}

const ConfigContext = createContext<ConfigContextValue | null>(null);

export const ConfigProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [config, setConfig] = useState<AppConfigResponse>(() => getFallbackAppConfig());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshConfig = useCallback(async () => {
    setLoading(true);
    try {
      const next = await fetchAppConfig();
      setConfig(next);
      setError(null);
      if (next.profileRelays && next.profileRelays.length > 0) {
        profilePool.setRelays(next.profileRelays);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load server configuration.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshConfig();
  }, [refreshConfig]);

  return (
    <ConfigContext.Provider value={{ config, loading, error, refreshConfig }}>
      {children}
    </ConfigContext.Provider>
  );
};

export function useConfig(): ConfigContextValue {
  const ctx = useContext(ConfigContext);
  if (!ctx) throw new Error('useConfig must be used inside ConfigProvider');
  return ctx;
}
