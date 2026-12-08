import React, { useEffect, useState } from 'react';
import { useAuth } from '../state/AuthContext';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onOpenAccess: () => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, onClose, onOpenAccess }) => {
  const {
    nip07Detected,
    connecting,
    statusMessage,
    bunkerAuthUrl,
    error,
    connectNip07,
    connectBunker,
    clearError,
  } = useAuth();

  const [tab, setTab] = useState<'nip07' | 'bunker'>(() => (nip07Detected ? 'nip07' : 'bunker'));
  const [bunkerUri, setBunkerUri] = useState('');
  const [remember, setRemember] = useState(true);

  useEffect(() => {
    if (!open) return;
    clearError();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, clearError]);

  if (!open) return null;

  const handleNip07 = async () => {
    const ok = await connectNip07();
    if (ok) onClose();
  };

  const handleBunker = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await connectBunker(bunkerUri, remember);
    if (ok) onClose();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      onClick={onClose}
    >
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              NIP-42 IDENTITY SIGN-IN
            </div>
            <h2 id="auth-modal-title" className="modal-title">
              Authenticate with Nostr
            </h2>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close modal">
            ×
          </button>
        </div>

        <div className="seg-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'nip07'}
            className={`seg-tab ${tab === 'nip07' ? 'active' : ''}`}
            onClick={() => {
              setTab('nip07');
              clearError();
            }}
          >
            NIP-07 EXTENSION
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'bunker'}
            className={`seg-tab ${tab === 'bunker' ? 'active' : ''}`}
            onClick={() => {
              setTab('bunker');
              clearError();
            }}
          >
            BUNKER:// SIGNER
          </button>
        </div>

        <div className="modal-body">
          {tab === 'nip07' ? (
            <div>
              <p style={{ color: 'var(--ink-2)', marginBottom: '1rem' }}>
                Connect your browser Nostr extension (Alby, nos2x, Flamingo, etc.) to sign the
                NIP-42 relay challenge and NIP-70 protected posts. Your private key never leaves
                your extension.
              </p>

              <div
                className="panel"
                style={{
                  padding: '0.85rem 1rem',
                  marginBottom: '1.1rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                }}
              >
                <span className="mono-label">WINDOW.NOSTR STATUS</span>
                {nip07Detected ? (
                  <span className="badge badge-olive">
                    <span className="status-dot status-dot-olive" /> DETECTED
                  </span>
                ) : (
                  <span className="badge badge-rust">NOT FOUND</span>
                )}
              </div>

              <button
                type="button"
                className="btn"
                style={{ width: '100%' }}
                disabled={connecting}
                onClick={() => void handleNip07()}
              >
                {connecting ? 'CONNECTING EXTENSION…' : 'CONNECT NIP-07 EXTENSION →'}
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void handleBunker(e)}>
              <p style={{ color: 'var(--ink-2)', marginBottom: '1rem' }}>
                Connect a remote NIP-46 signer (Amber, nsecBunker, Nostr Connect, Nak) using a{' '}
                <code className="inline-code">bunker://</code> connection string or NIP-05 bunker
                address.
              </p>

              <label htmlFor="modal-bunker-uri" className="field-label">
                BUNKER CONNECTION URI
              </label>
              <input
                id="modal-bunker-uri"
                type="text"
                className="input input-mono"
                placeholder="bunker://<64-hex-pubkey>?relay=wss://relay.nsec.app&secret=..."
                value={bunkerUri}
                onChange={(e) => setBunkerUri(e.target.value)}
                disabled={connecting}
                required
              />

              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.55rem',
                  marginTop: '0.85rem',
                  marginBottom: '1.1rem',
                  fontSize: '0.9rem',
                  color: 'var(--ink-2)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  disabled={connecting}
                />
                <span>Remember ephemeral client key on this device (cleared on sign-out)</span>
              </label>

              <button
                type="submit"
                className="btn"
                style={{ width: '100%' }}
                disabled={connecting || !bunkerUri.trim()}
              >
                {connecting ? 'CONNECTING BUNKER…' : 'CONNECT REMOTE SIGNER →'}
              </button>
            </form>
          )}

          {statusMessage && (
            <div className="callout callout-gold" style={{ marginTop: '1rem' }} aria-live="polite">
              <div className="mono-label" style={{ color: 'var(--gold)' }}>
                {statusMessage}
              </div>
              {bunkerAuthUrl && (
                <div style={{ marginTop: '0.5rem' }}>
                  <a
                    href={bunkerAuthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm btn-ghost"
                  >
                    OPEN REMOTE SIGNER APPROVAL ↗
                  </a>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="callout" style={{ marginTop: '1rem' }} role="alert">
              {error}
            </div>
          )}

          <div
            style={{
              marginTop: '1.25rem',
              paddingTop: '1rem',
              borderTop: '1px solid var(--line)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: '0.88rem', color: 'var(--muted)' }}>
              Need to whitelist your npub first?
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                onClose();
                onOpenAccess();
              }}
            >
              ADMISSION GATE · 5,000 GRAINS →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
