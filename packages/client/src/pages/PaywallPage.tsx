import React from 'react';
import { formatGrains, formatXslFromGrains } from '@scruple-talk/shared';
import { PaymentGate } from '../components/PaymentGate';
import { useConfig } from '../state/ConfigContext';

interface PaywallPageProps {
  onNavigate: (path: string) => void;
}

export const PaywallPage: React.FC<PaywallPageProps> = ({ onNavigate }) => {
  const { config } = useConfig();

  return (
    <>
      <section
        className="hero-grid-bg"
        style={{
          padding: 'clamp(2rem, 4vw, 3.25rem) 0 clamp(2.5rem, 5vw, 4rem)',
          borderBottom: '1px solid var(--line-strong)',
        }}
      >
        <div className="container">
          <PaymentGate onEnterForum={() => onNavigate('/')} />
        </div>
      </section>

      <section className="container page-section">
        <div className="sec-head">
          <div className="sec-head-left">
            <span className="sec-index">02 / PROTOCOL GUARANTEES</span>
            <h2 className="sec-title">
              How <em>admission</em> works
            </h2>
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            border: '1px solid var(--line-strong)',
            background: 'var(--paper-hi)',
            boxShadow: 'var(--shadow-card)',
          }}
        >
          <div style={{ padding: '1.35rem', borderRight: '1px solid var(--line)' }}>
            <div className="mono-micro" style={{ color: 'var(--rust)', marginBottom: '0.5rem' }}>
              01 · DUST-FLOOR ADMISSION
            </div>
            <h3 className="display" style={{ fontSize: '1.55rem', marginBottom: '0.45rem' }}>
              {formatGrains(config.requiredGrains)} ({formatXslFromGrains(config.requiredGrains)}{' '}
              <span className="glyph">{config.symbol}</span>)
            </h3>
            <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)' }}>
              Every npub receives a unique BIP-350 Bech32m Scruple deposit address. Admission is
              granted automatically on clean 0-conf mempool detection.
            </p>
          </div>

          <div style={{ padding: '1.35rem', borderRight: '1px solid var(--line)' }}>
            <div className="mono-micro" style={{ color: 'var(--rust)', marginBottom: '0.5rem' }}>
              02 · NIP-42 AUTHENTICATED RELAY
            </div>
            <h3 className="display" style={{ fontSize: '1.55rem', marginBottom: '0.45rem' }}>
              Strict read &amp; write gating
            </h3>
            <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)' }}>
              The relay challenges every WebSocket connection with NIP-42 before allowing any
              subscription (<code className="inline-code">REQ</code>) or publication (
              <code className="inline-code">EVENT</code>).
            </p>
          </div>

          <div style={{ padding: '1.35rem' }}>
            <div className="mono-micro" style={{ color: 'var(--rust)', marginBottom: '0.5rem' }}>
              03 · MANDATORY NIP-70 [&quot;-&quot;]
            </div>
            <h3 className="display" style={{ fontSize: '1.55rem', marginBottom: '0.45rem' }}>
              Protected events only
            </h3>
            <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)' }}>
              Every topic, reply, reaction, and deletion is signed with the NIP-70 protected tag (
              <code className="inline-code">[&quot;-&quot;]</code>), ensuring conversations remain
              private to this relay and authored only by their signer.
            </p>
          </div>
        </div>
      </section>
    </>
  );
};
