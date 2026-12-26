import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { pubkeyToNpub } from '@scruple-talk/shared';
import {
  clearSignerSession,
  isNip07Available,
  loadSignerSession,
  Nip07Signer,
  Nip46BunkerSigner,
  saveSignerSession,
  type NostrSigner,
  type SignerMode,
} from '../lib/signer';
import { clearAnalyticsSession } from '../lib/analytics-client';
import { profilePool } from '../lib/profile-pool';

export interface AuthContextValue {
  signer: NostrSigner | null;
  mode: SignerMode | null;
  pubkey: string | null;
  npub: string | null;
  connecting: boolean;
  restoring: boolean;
  statusMessage: string | null;
  bunkerAuthUrl: string | null;
  error: string | null;
  nip07Detected: boolean;
  refreshNip07Detection: () => boolean;
  connectNip07: () => Promise<boolean>;
  connectBunker: (bunkerUri: string, remember?: boolean) => Promise<boolean>;
  disconnect: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [signer, setSigner] = useState<NostrSigner | null>(null);
  const [pubkey, setPubkey] = useState<string | null>(null);
  const [npub, setNpub] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [bunkerAuthUrl, setBunkerAuthUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nip07Detected, setNip07Detected] = useState<boolean>(() => isNip07Available());

  const signerRef = useRef<NostrSigner | null>(null);
  signerRef.current = signer;

  const refreshNip07Detection = useCallback((): boolean => {
    const detected = isNip07Available();
    setNip07Detected(detected);
    return detected;
  }, []);

  // Poll briefly for async window.nostr injection from browser extensions
  useEffect(() => {
    if (nip07Detected) return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (isNip07Available()) {
        setNip07Detected(true);
        clearInterval(timer);
      } else if (attempts >= 12) {
        clearInterval(timer);
      }
    }, 250);
    return () => clearInterval(timer);
  }, [nip07Detected]);

  const applyConnectedSigner = useCallback((nextSigner: NostrSigner, pk: string) => {
    const encoded = pubkeyToNpub(pk);
    setSigner(nextSigner);
    setPubkey(pk);
    setNpub(encoded);
    setError(null);
    setStatusMessage(null);
    setBunkerAuthUrl(null);
    profilePool.request([pk]);
  }, []);

  const disconnect = useCallback(async () => {
    const current = signerRef.current;
    setSigner(null);
    setPubkey(null);
    setNpub(null);
    setError(null);
    setStatusMessage(null);
    setBunkerAuthUrl(null);
    clearSignerSession();
    void clearAnalyticsSession();
    if (current) {
      try {
        await current.disconnect();
      } catch {
        // ignore
      }
    }
  }, []);

  const connectNip07 = useCallback(async (): Promise<boolean> => {
    setConnecting(true);
    setError(null);
    setBunkerAuthUrl(null);
    setStatusMessage('Requesting public key from browser extension…');

    try {
      if (signerRef.current) {
        await signerRef.current.disconnect();
      }
      const next = new Nip07Signer();
      const pk = await next.getPublicKey();
      saveSignerSession({ mode: 'nip07' });
      applyConnectedSigner(next, pk);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to connect NIP-07 extension.');
      setStatusMessage(null);
      return false;
    } finally {
      setConnecting(false);
    }
  }, [applyConnectedSigner]);

  const connectBunker = useCallback(
    async (bunkerUri: string, remember = false): Promise<boolean> => {
      setConnecting(true);
      setError(null);
      setBunkerAuthUrl(null);
      setStatusMessage('Connecting to remote NIP-46 bunker…');

      try {
        if (signerRef.current) {
          await signerRef.current.disconnect();
        }
        const existingSession = loadSignerSession();
        const reuseKey =
          existingSession?.mode === 'nip46' && existingSession.bunkerUri === bunkerUri.trim()
            ? existingSession.clientSecretKeyHex
            : undefined;

        const next = await Nip46BunkerSigner.connect({
          bunkerUri,
          clientSecretKeyHex: reuseKey,
          remember,
          onStatus: (msg) => setStatusMessage(msg),
          onAuthUrl: (url) => setBunkerAuthUrl(url),
        });
        const pk = await next.getPublicKey();
        applyConnectedSigner(next, pk);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to connect NIP-46 bunker.');
        setStatusMessage(null);
        return false;
      } finally {
        setConnecting(false);
      }
    },
    [applyConnectedSigner],
  );

  // Silent session restore on reload
  useEffect(() => {
    let cancelled = false;
    const saved = loadSignerSession();
    if (!saved) {
      setRestoring(false);
      return;
    }

    const runRestore = async () => {
      try {
        if (saved.mode === 'nip07') {
          // Give extension a brief moment to inject window.nostr
          for (let i = 0; i < 8 && !isNip07Available(); i += 1) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (!isNip07Available() || cancelled) return;
          setNip07Detected(true);
          const next = new Nip07Signer();
          const pk = await next.getPublicKey();
          if (!cancelled) {
            applyConnectedSigner(next, pk);
          }
        } else if (saved.mode === 'nip46' && saved.bunkerUri) {
          const next = await Nip46BunkerSigner.connect({
            bunkerUri: saved.bunkerUri,
            clientSecretKeyHex: saved.clientSecretKeyHex,
            remember: saved.remember,
            timeoutMs: 20_000,
          });
          const pk = await next.getPublicKey();
          if (!cancelled) {
            applyConnectedSigner(next, pk);
          } else {
            await next.disconnect();
          }
        }
      } catch {
        // Silent failure on restore; keep UI clean so user can sign in manually
      } finally {
        if (!cancelled) {
          setRestoring(false);
        }
      }
    };

    void runRestore();
    return () => {
      cancelled = true;
    };
  }, [applyConnectedSigner]);

  const clearError = useCallback(() => setError(null), []);

  return (
    <AuthContext.Provider
      value={{
        signer,
        mode: signer?.mode ?? null,
        pubkey,
        npub,
        connecting,
        restoring,
        statusMessage,
        bunkerAuthUrl,
        error,
        nip07Detected,
        refreshNip07Detection,
        connectNip07,
        connectBunker,
        disconnect,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
