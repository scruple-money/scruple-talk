import React from 'react';
import { formatGrains, formatXslFromGrains } from '@scruple-talk/shared';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useRelay } from '../state/RelayContext';

interface RelayAccessDeclinedProps {
  resourceLabel: string;
  onOpenAuth: () => void;
  onNavigate: (path: string) => void;
}

export const RelayAccessDeclined: React.FC<RelayAccessDeclinedProps> = ({
  resourceLabel,
  onOpenAuth,
  onNavigate,
}) => {
  const { config } = useConfig();
  const { pubkey } = useAuth();
  const { connectionState, relayUrl, restrictedReason, lastError, isRestricted, reconnect } =
    useRelay();

  const feeGrains = formatGrains(config.requiredGrains);
  const feeXsl = formatXslFromGrains(config.requiredGrains);

  if (pubkey && (connectionState === 'connecting' || connectionState === 'authenticating')) {
    return (
      <div className="panel-elevated declined-status-panel" aria-live="polite">
        <span className="status-dot status-dot-gold status-dot-pulse" />
        <span className="mono-label">
          {connectionState === 'connecting'
            ? 'CONNECTING TO EXCLUSIVE RELAY…'
            : 'AUTHENTICATING OVER NIP-42…'}
        </span>
        <span className="mono muted" style={{ fontSize: '0.72rem' }}>
          {relayUrl}
        </span>
      </div>
    );
  }

  if (pubkey && connectionState === 'error') {
    return (
      <div className="receipt declined-panel" role="alert">
        <div className="stamp">CONNECTION ERROR</div>
        <div className="eyebrow">RELAY HANDSHAKE FAILED</div>
        <h2 className="declined-title">
          Could not open <em>{resourceLabel}</em>
        </h2>
        <div className="declined-code">
          <span className="declined-code-tag">ERROR</span>
          <code>{lastError || 'Unable to complete NIP-42 authentication with the relay.'}</code>
        </div>
        <p className="declined-copy">
          Check that your Nostr signer approved the NIP-42 challenge and retry connecting to the
          relay, or switch signers.
        </p>
        <div className="declined-actions">
          <button type="button" className="btn btn-sm" onClick={reconnect}>
            RETRY CONNECTION ↻
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenAuth}>
            SWITCH SIGNER
          </button>
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            onClick={() => onNavigate('/access')}
          >
            ADMISSION →
          </button>
        </div>
      </div>
    );
  }

  if (pubkey && isRestricted) {
    const reason =
      restrictedReason && restrictedReason.trim().length > 0
        ? restrictedReason
        : `restricted: ${feeGrains} required`;

    return (
      <div className="receipt declined-panel" role="status" aria-live="polite">
        <div className="stamp">DECLINED · RESTRICTED</div>
        <div className="eyebrow">RELAY ACCESS DECLINED · NOT WHITELISTED</div>
        <h2 className="declined-title">
          Access to <em>{resourceLabel}</em> was declined
        </h2>
        <div className="declined-code">
          <span className="declined-code-tag">CLOSED</span>
          <code>{reason}</code>
        </div>
        <p className="declined-copy">
          Your Nostr key authenticated over NIP-42, but this <code className="inline-code">npub</code>{' '}
          is not yet whitelisted on the relay. Send the one-time{' '}
          <strong>
            {feeGrains} ({feeXsl} <span className="glyph">{config.symbol}</span>)
          </strong>{' '}
          admission transfer to unlock immediately upon 0-conf mempool detection.
        </p>
        <div className="declined-actions">
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('/access')}>
            ADMISSION · PAY {feeGrains.toUpperCase()} →
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenAuth}>
            SIGN IN WITH ANOTHER KEY
          </button>
          <button type="button" className="btn btn-subtle btn-sm" onClick={() => onNavigate('/')}>
            ← BACK TO FORUMS
          </button>
        </div>
      </div>
    );
  }

  // Default: unauthenticated visitor — relay declines reads with auth-required
  return (
    <div className="receipt declined-panel" role="status" aria-live="polite">
      <div className="stamp">DECLINED · AUTH-REQUIRED</div>
      <div className="eyebrow">RELAY ACCESS DECLINED · NIP-42 REQUIRED</div>
      <h2 className="declined-title">
        Access to <em>{resourceLabel}</em> was declined
      </h2>
      <div className="declined-code">
        <span className="declined-code-tag">CLOSED</span>
        <code>
          auth-required: NIP-42 authentication required · restricted: {feeGrains} admission required
        </code>
      </div>
      <p className="declined-copy">
        This exclusive Nostr relay declines unauthenticated subscriptions. Sign in with a{' '}
        <strong>NIP-07 extension</strong> or <code className="inline-code">bunker://</code> remote
        signer, or visit Admission to whitelist your <code className="inline-code">npub</code> with
        a one-time{' '}
        <strong>
          {feeGrains} ({feeXsl} <span className="glyph">{config.symbol}</span>)
        </strong>{' '}
        transfer.
      </p>
      <div className="declined-actions">
        <button type="button" className="btn btn-sm" onClick={onOpenAuth}>
          SIGN IN (NIP-07 / BUNKER://)
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => onNavigate('/access')}
        >
          ADMISSION · PAY {feeGrains.toUpperCase()} →
        </button>
        <button type="button" className="btn btn-subtle btn-sm" onClick={() => onNavigate('/')}>
          ← BACK TO FORUMS
        </button>
      </div>
    </div>
  );
};
