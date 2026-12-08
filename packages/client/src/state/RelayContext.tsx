import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { NostrEvent, NostrFilter, UnsignedEventTemplate } from '@scruple-talk/shared';
import {
  ExclusiveRelayClient,
  type RelayConnectionState,
  type RelayStateSnapshot,
  type SubscriptionHandlers,
} from '../lib/relay-client';
import { useConfig } from './ConfigContext';
import { useAuth } from './AuthContext';

interface RelayContextValue {
  connectionState: RelayConnectionState;
  relayUrl: string;
  restrictedReason: string | null;
  lastError: string | null;
  lastNotice: string | null;
  isWhitelistedConnected: boolean;
  isRestricted: boolean;
  retryAccess: () => void;
  reconnect: () => void;
  subscribe: (subId: string, filters: NostrFilter[], handlers: SubscriptionHandlers) => () => void;
  publishEvent: (template: UnsignedEventTemplate) => Promise<NostrEvent>;
}

const RelayContext = createContext<RelayContextValue | null>(null);

export const RelayProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { config } = useConfig();
  const { signer } = useAuth();

  const clientRef = useRef<ExclusiveRelayClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new ExclusiveRelayClient(config.relayUrl);
  }

  const [snapshot, setSnapshot] = useState<RelayStateSnapshot>(() =>
    clientRef.current!.getSnapshot(),
  );

  useEffect(() => {
    const client = clientRef.current!;
    const unsub = client.onStateChange((next) => setSnapshot(next));
    return () => {
      unsub();
      client.disconnect(true);
    };
  }, []);

  useEffect(() => {
    clientRef.current?.setRelayUrl(config.relayUrl);
  }, [config.relayUrl]);

  useEffect(() => {
    clientRef.current?.setSigner(signer);
  }, [signer]);

  const retryAccess = useCallback(() => {
    clientRef.current?.retrySubscriptions();
  }, []);

  const reconnect = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.disconnect(false);
    client.connect();
  }, []);

  const subscribe = useCallback(
    (subId: string, filters: NostrFilter[], handlers: SubscriptionHandlers) => {
      return clientRef.current!.subscribe(subId, filters, handlers);
    },
    [],
  );

  const publishEvent = useCallback((template: UnsignedEventTemplate) => {
    return clientRef.current!.publish(template);
  }, []);

  return (
    <RelayContext.Provider
      value={{
        connectionState: snapshot.state,
        relayUrl: snapshot.relayUrl,
        restrictedReason: snapshot.restrictedReason,
        lastError: snapshot.lastError,
        lastNotice: snapshot.lastNotice,
        isWhitelistedConnected: snapshot.state === 'authenticated',
        isRestricted: snapshot.state === 'restricted',
        retryAccess,
        reconnect,
        subscribe,
        publishEvent,
      }}
    >
      {children}
    </RelayContext.Provider>
  );
};

export function useRelay(): RelayContextValue {
  const ctx = useContext(RelayContext);
  if (!ctx) throw new Error('useRelay must be used inside RelayProvider');
  return ctx;
}
