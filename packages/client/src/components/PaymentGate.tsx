import React, { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  formatGrains,
  formatGrainsWithXsl,
  formatXslFromGrains,
  normalizePubkey,
  truncateNpub,
  type InvoiceStatusResponse,
} from '@scruple-talk/shared';
import {
  createOrGetInvoice,
  fetchInvoiceStatus,
  payWithEcash,
  simulatePayment,
} from '../lib/api-client';
import { copyToClipboard, explorerTxUrl, truncateMiddle } from '../lib/format';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useRelay } from '../state/RelayContext';
import { Nip07SignerGuide, SIDECAR_SIGNER } from './Nip07SignerGuide';

interface PaymentGateProps {
  onEnterForum?: () => void;
  compact?: boolean;
}

export const PaymentGate: React.FC<PaymentGateProps> = ({ onEnterForum, compact = false }) => {
  const { config } = useConfig();
  const {
    signer,
    pubkey,
    npub,
    connecting,
    statusMessage,
    bunkerAuthUrl,
    error: authError,
    nip07Detected,
    refreshNip07Detection,
    connectNip07,
    connectBunker,
    disconnect,
    clearError,
  } = useAuth();
  const { isWhitelistedConnected, retryAccess } = useRelay();

  const [authTab, setAuthTab] = useState<'nip07' | 'bunker' | 'npub'>(() =>
    signer ? 'npub' : 'nip07',
  );
  const [bunkerUri, setBunkerUri] = useState('');
  const [rememberBunker, setRememberBunker] = useState(true);

  const [pubkeyInput, setPubkeyInput] = useState<string>(npub ?? '');
  const [invoiceStatus, setInvoiceStatus] = useState<InvoiceStatusResponse | null>(null);
  const [loadingInvoice, setLoadingInvoice] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [payMethod, setPayMethod] = useState<'onchain' | 'ecash'>('onchain');
  const [ecashToken, setEcashToken] = useState('');
  const [redeemingEcash, setRedeemingEcash] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedAddr, setCopiedAddr] = useState(false);

  // Sync pubkeyInput and auto-fetch invoice whenever a user signs in
  useEffect(() => {
    if (!npub || !pubkey) return;
    setPubkeyInput(npub);
    let cancelled = false;
    setLoadingInvoice(true);
    setInvoiceError(null);
    createOrGetInvoice(pubkey)
      .then((res) => {
        if (cancelled) return;
        setInvoiceStatus(res);
        if (res.whitelisted) {
          retryAccess();
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setInvoiceError(err instanceof Error ? err.message : 'Unable to fetch admission invoice.');
      })
      .finally(() => {
        if (!cancelled) setLoadingInvoice(false);
      });
    return () => {
      cancelled = true;
    };
  }, [npub, pubkey, retryAccess]);

  // Render crisp 0px-edged QR code whenever deposit address updates
  const depositAddress = invoiceStatus?.invoice?.depositAddress ?? null;
  useEffect(() => {
    if (!depositAddress) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(depositAddress, {
      width: 200,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#17140d',
        light: '#faf7ef',
      },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [depositAddress]);

  const pollStatus = useCallback(
    async (targetPubkey: string, manual = false) => {
      if (manual) setCheckingNow(true);
      try {
        const res = await fetchInvoiceStatus(targetPubkey);
        setInvoiceStatus(res);
        setInvoiceError(null);
        if (res.whitelisted && signer && pubkey === res.pubkey) {
          retryAccess();
        }
      } catch (err) {
        if (manual) {
          setInvoiceError(
            err instanceof Error ? err.message : 'Could not check mempool status.',
          );
        }
      } finally {
        if (manual) setCheckingNow(false);
      }
    },
    [signer, pubkey, retryAccess],
  );

  // Live 3-second polling while invoice is pending or awaiting confirmation
  const activePollPubkey = invoiceStatus?.pubkey ?? null;
  const shouldPoll =
    Boolean(activePollPubkey) &&
    (!invoiceStatus?.whitelisted || invoiceStatus?.invoice?.status === 'mempool');

  useEffect(() => {
    if (!shouldPoll || !activePollPubkey) return;
    const interval = setInterval(() => {
      void pollStatus(activePollPubkey, false);
    }, 3000);
    return () => clearInterval(interval);
  }, [shouldPoll, activePollPubkey, pollStatus]);

  const handleGenerateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pubkeyInput.trim();
    const normalized = normalizePubkey(clean);
    if (!normalized) {
      setInvoiceError('Enter a valid Nostr public key (npub1… or 64-character hex).');
      return;
    }
    setLoadingInvoice(true);
    setInvoiceError(null);
    try {
      const res = await createOrGetInvoice(normalized);
      setInvoiceStatus(res);
      if (res.whitelisted && signer && pubkey === res.pubkey) {
        retryAccess();
      }
    } catch (err) {
      setInvoiceError(err instanceof Error ? err.message : 'Failed to allocate deposit address.');
    } finally {
      setLoadingInvoice(false);
    }
  };

  const handleSimulatePayment = async () => {
    const inv = invoiceStatus?.invoice;
    if (!inv) return;
    setSimulating(true);
    setInvoiceError(null);
    try {
      const needed = inv.remainingGrains > 0 ? inv.remainingGrains : inv.requiredGrains;
      const res = await simulatePayment({
        address: inv.depositAddress,
        grains: needed,
        confirmations: 0,
      });
      setInvoiceStatus(res);
      if (res.whitelisted && signer && pubkey === res.pubkey) {
        retryAccess();
      }
    } catch (err) {
      setInvoiceError(err instanceof Error ? err.message : 'Failed to simulate mempool deposit.');
    } finally {
      setSimulating(false);
    }
  };

  const handleRedeemEcash = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetPubkey = invoiceStatus?.pubkey ?? pubkey ?? normalizePubkey(pubkeyInput.trim());
    if (!targetPubkey) {
      setInvoiceError('Connect a signer or enter your Nostr pubkey first.');
      return;
    }
    if (!ecashToken.trim()) {
      setInvoiceError('Paste a Scruple eCash token (scashA…) to redeem.');
      return;
    }
    setRedeemingEcash(true);
    setInvoiceError(null);
    try {
      const res = await payWithEcash({
        pubkey: targetPubkey,
        token: ecashToken.trim(),
      });
      setInvoiceStatus(res);
      setEcashToken('');
      if (res.whitelisted && signer && pubkey === res.pubkey) {
        retryAccess();
      }
    } catch (err) {
      setInvoiceError(
        err instanceof Error ? err.message : 'Failed to redeem Scruple eCash token.',
      );
    } finally {
      setRedeemingEcash(false);
    }
  };

  const handleCopyAddress = async () => {
    if (!depositAddress) return;
    const ok = await copyToClipboard(depositAddress);
    if (ok) {
      setCopiedAddr(true);
      setTimeout(() => setCopiedAddr(false), 1800);
    }
  };

  const invoice = invoiceStatus?.invoice ?? null;
  const ecashPayment = invoiceStatus?.ecashPayment ?? null;
  const ecashEnabled = Boolean(config.ecash?.enabled);
  const ecashNetworksLabel =
    config.ecash?.acceptedNetworks && config.ecash.acceptedNetworks.length > 0
      ? config.ecash.acceptedNetworks.map((n) => n.toUpperCase()).join(' / ')
      : 'MAINNET';
  const isWhitelisted = Boolean(invoiceStatus?.whitelisted);
  const isPartial =
    !isWhitelisted && Boolean(invoice && invoice.receivedGrains > 0 && invoice.remainingGrains > 0);
  const isDoubleSpend = Boolean(invoice?.doubleSpendDetected && !isWhitelisted);

  // Stamp text & style
  let stampText = `AWAITING ${formatGrains(config.requiredGrains).toUpperCase()}`;
  let stampClass = 'stamp';
  if (isWhitelisted) {
    stampText = ecashPayment
      ? `ADMITTED · ECASH (${ecashPayment.network.toUpperCase()}) ✓`
      : invoice?.status === 'confirmed'
        ? 'ADMITTED · CONFIRMED ✓'
        : 'ADMITTED · WHITELISTED ✓';
    stampClass = 'stamp stamp-olive';
  } else if (isDoubleSpend) {
    stampText = 'DOUBLE-SPEND · WAIT CONFIRM';
    stampClass = 'stamp';
  } else if (isPartial) {
    stampText = 'PARTIAL · SEND REMAINDER';
    stampClass = 'stamp stamp-gold';
  }

  const step1Done = Boolean(pubkey || invoiceStatus?.pubkey);
  const step2Done = isWhitelisted;
  const step3Done = isWhitelisted && isWhitelistedConnected;

  return (
    <div className="gate-split">
      {/* Left column — Identity & Steps */}
      <div>
        {!compact && <div className="eyebrow">EXCLUSIVE ACCESS · ONE-TIME ADMISSION</div>}
        <h1 className="gate-headline" style={compact ? { fontSize: 'clamp(2rem, 3.6vw, 3rem)' } : undefined}>
          Prove a scruple. <em>Join the relay.</em>
        </h1>
        <p className="gate-lede">
          Access requires a one-time admission transfer of{' '}
          <strong>
            {formatGrains(config.requiredGrains)} ({formatXslFromGrains(config.requiredGrains)}
            {'\u00A0'}
            <span className="glyph">{config.symbol}</span>)
          </strong>{' '}
          — Scruple&apos;s standard dust floor. Your Nostr key is whitelisted the moment your
          transaction enters the mempool.
        </p>

        {/* Identity / Pubkey Panel */}
        <div className="panel" style={{ marginTop: '1.5rem' }}>
          <div className="seg-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={authTab === 'nip07'}
              className={`seg-tab seg-tab-with-badge ${authTab === 'nip07' ? 'active' : ''}`}
              onClick={() => {
                setAuthTab('nip07');
                clearError();
                refreshNip07Detection?.();
              }}
            >
              <span>NIP-07 EXTENSION</span>
              <span className="auth-tab-badge">RECOMMENDED</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authTab === 'bunker'}
              className={`seg-tab ${authTab === 'bunker' ? 'active' : ''}`}
              onClick={() => {
                setAuthTab('bunker');
                clearError();
              }}
            >
              BUNKER:// SIGNER
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authTab === 'npub'}
              className={`seg-tab ${authTab === 'npub' ? 'active' : ''}`}
              onClick={() => {
                setAuthTab('npub');
                clearError();
              }}
            >
              ENTER NPUB
            </button>
          </div>

          <div style={{ padding: '1.15rem' }}>
            {authTab === 'nip07' && (
              <div>
                {signer && pubkey && npub ? (
                  <div
                    className="callout callout-olive"
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}
                  >
                    <div>
                      <div className="mono-micro" style={{ color: 'var(--olive)' }}>
                        SIGNER CONNECTED ({signer.mode.toUpperCase()})
                      </div>
                      <div className="mono" style={{ fontSize: '0.78rem', marginTop: '0.25rem' }}>
                        {truncateNpub(npub, 14, 10)}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span className="badge badge-olive">READY</span>
                      <button
                        type="button"
                        className="btn btn-xs btn-subtle"
                        onClick={() => {
                          setInvoiceStatus(null);
                          setPubkeyInput('');
                          void disconnect();
                        }}
                      >
                        SIGN OUT
                      </button>
                    </div>
                  </div>
                ) : nip07Detected ? (
                  <>
                    <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)', marginBottom: '0.95rem' }}>
                      Connect your browser Nostr extension to auto-fill your{' '}
                      <code className="inline-code">npub</code> and authenticate over NIP-42.
                    </p>
                    <button
                      type="button"
                      className="btn"
                      disabled={connecting}
                      onClick={() => void connectNip07()}
                    >
                      {connecting ? 'CONNECTING…' : 'CONNECT EXTENSION →'}
                    </button>
                    <p style={{ marginTop: '0.7rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
                      Need a side-panel Nostr signer with PIN-encrypted keys? Try{' '}
                      <a
                        href={SIDECAR_SIGNER.siteUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="auth-inline-link"
                      >
                        Sidecar ({SIDECAR_SIGNER.siteLabel}) ↗
                      </a>
                      .
                    </p>
                  </>
                ) : (
                  <>
                    <p style={{ fontSize: '0.94rem', color: 'var(--ink-2)', marginBottom: '0.85rem' }}>
                      <strong>New to Nostr?</strong> Install a browser signer extension to create
                      your <code className="inline-code">npub</code> and authenticate over NIP-42.
                    </p>
                    <Nip07SignerGuide compact />
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', marginTop: '0.85rem' }}>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={connecting}
                        onClick={() => void connectNip07()}
                      >
                        {connecting ? 'CONNECTING…' : 'CONNECT EXTENSION →'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-subtle"
                        onClick={() => refreshNip07Detection?.()}
                        disabled={connecting}
                      >
                        RE-CHECK
                      </button>
                    </div>
                    <p style={{ marginTop: '0.65rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
                      Already have an <code className="inline-code">npub</code>? Switch to{' '}
                      <strong>ENTER NPUB</strong> to pay first, or reload after installing an
                      extension.
                    </p>
                  </>
                )}
              </div>
            )}

            {authTab === 'bunker' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void connectBunker(bunkerUri, rememberBunker);
                }}
              >
                <label htmlFor="gate-bunker-uri" className="field-label">
                  REMOTE SIGNER URI (NIP-46)
                </label>
                <input
                  id="gate-bunker-uri"
                  type="text"
                  className="input input-mono"
                  placeholder="bunker://<64-hex-pubkey>?relay=wss://...&secret=..."
                  value={bunkerUri}
                  onChange={(e) => setBunkerUri(e.target.value)}
                  disabled={connecting}
                />
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    marginTop: '0.65rem',
                    marginBottom: '0.95rem',
                    fontSize: '0.86rem',
                    color: 'var(--ink-2)',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={rememberBunker}
                    onChange={(e) => setRememberBunker(e.target.checked)}
                    disabled={connecting}
                  />
                  <span>Remember bunker session on this browser</span>
                </label>
                <button
                  type="submit"
                  className="btn"
                  disabled={connecting || !bunkerUri.trim()}
                >
                  {connecting ? 'CONNECTING BUNKER…' : 'CONNECT BUNKER →'}
                </button>
              </form>
            )}

            {authTab === 'npub' && (
              <form onSubmit={(e) => void handleGenerateInvoice(e)}>
                <label htmlFor="gate-npub-input" className="field-label">
                  NOSTR PUBLIC KEY (NPUB1… OR 64-CHAR HEX)
                </label>
                <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
                  <input
                    id="gate-npub-input"
                    type="text"
                    className="input input-mono"
                    style={{ flex: '1 1 260px' }}
                    placeholder="npub1… or 64-character hex pubkey"
                    value={pubkeyInput}
                    onChange={(e) => setPubkeyInput(e.target.value)}
                    disabled={loadingInvoice}
                  />
                  <button
                    type="submit"
                    className="btn"
                    disabled={loadingInvoice || !pubkeyInput.trim()}
                  >
                    {loadingInvoice ? 'ALLOCATING…' : 'GET ADDRESS →'}
                  </button>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.55rem' }}>
                  <p style={{ fontSize: '0.84rem', color: 'var(--muted)' }}>
                    You can generate your dedicated Scruple deposit address and pay before connecting
                    a signer.
                  </p>
                  {signer && (
                    <button
                      type="button"
                      className="btn btn-xs btn-subtle"
                      onClick={() => {
                        setInvoiceStatus(null);
                        setPubkeyInput('');
                        void disconnect();
                      }}
                    >
                      SIGN OUT / SWITCH KEY
                    </button>
                  )}
                </div>
              </form>
            )}

            {statusMessage && (
              <div className="callout callout-gold" style={{ marginTop: '0.9rem' }} aria-live="polite">
                <div className="mono-micro" style={{ color: 'var(--gold)' }}>
                  {statusMessage}
                </div>
                {bunkerAuthUrl && (
                  <a
                    href={bunkerAuthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-xs btn-ghost"
                    style={{ marginTop: '0.5rem' }}
                  >
                    APPROVE IN SIGNER ↗
                  </a>
                )}
              </div>
            )}

            {(authError || invoiceError) && (
              <div className="callout" style={{ marginTop: '0.9rem' }} role="alert">
                {authError || invoiceError}
              </div>
            )}
          </div>
        </div>

        {/* 3-Step Checklist */}
        <div className="gate-checklist" aria-label="Onboarding checklist">
          <div className={`gate-step ${step1Done ? 'done' : 'active'}`}>
            <span className="gate-step-num">01</span>
            <span className="gate-step-mark">{step1Done ? '✓' : '→'}</span>
            <span>Identify your Nostr public key (npub)</span>
          </div>
          <div className={`gate-step ${step2Done ? 'done' : step1Done ? 'active' : ''}`}>
            <span className="gate-step-num">02</span>
            <span className="gate-step-mark">{step2Done ? '✓' : step1Done ? '→' : '·'}</span>
            <span>
              Send {formatGrains(config.requiredGrains)} ({formatXslFromGrains(config.requiredGrains)}
              {'\u00A0'}
              <span className="glyph">{config.symbol}</span>) to your unique Bech32m deposit address
            </span>
          </div>
          <div className={`gate-step ${step3Done ? 'done' : step2Done ? 'active' : ''}`}>
            <span className="gate-step-num">03</span>
            <span className="gate-step-mark">{step3Done ? '✓' : step2Done ? '→' : '·'}</span>
            <span>Authenticate via NIP-42 &amp; enter the exclusive relay</span>
          </div>
        </div>
      </div>

      {/* Right column — Stamped Admission Receipt */}
      <div className="receipt" aria-live="polite">
        <div className={stampClass}>{stampText}</div>
        <div className="receipt-header">
          {ecashEnabled
            ? `SCRUPLE ADMISSION LEDGER · ON-CHAIN OR ECASH (${ecashNetworksLabel})`
            : `SCRUPLE ADMISSION LEDGER · 0-CONF MEMPOOL (${config.network.toUpperCase()})`}
        </div>

        {!invoiceStatus ? (
          <div style={{ padding: '1.6rem 0.5rem', textAlign: 'center' }}>
            <div
              className="glyph"
              style={{ fontSize: '3.4rem', lineHeight: 1, color: 'var(--line-strong)' }}
              aria-hidden="true"
            >
              {config.symbol}
            </div>
            <p style={{ marginTop: '0.9rem', fontSize: '0.96rem', color: 'var(--ink-2)' }}>
              Connect your Nostr signer or enter your <code className="inline-code">npub</code> on
              the left to issue a unique Scruple Bech32m deposit address.
            </p>
            <p
              className="mono"
              style={{ marginTop: '0.65rem', fontSize: '0.72rem', color: 'var(--muted)' }}
            >
              ADMISSION: {formatGrainsWithXsl(config.requiredGrains)} · ZERO PREMINE · 0-CONF UNLOCK
            </p>
          </div>
        ) : (
          <>
            {ecashEnabled && !isWhitelisted && (
              <div className="seg-tabs" role="tablist" style={{ marginBottom: '1rem' }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={payMethod === 'onchain'}
                  className={`seg-tab ${payMethod === 'onchain' ? 'active' : ''}`}
                  onClick={() => {
                    setPayMethod('onchain');
                    setInvoiceError(null);
                  }}
                >
                  ON-CHAIN ({config.network.toUpperCase()})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={payMethod === 'ecash'}
                  className={`seg-tab ${payMethod === 'ecash' ? 'active' : ''}`}
                  onClick={() => {
                    setPayMethod('ecash');
                    setInvoiceError(null);
                  }}
                >
                  ECASH ({ecashNetworksLabel})
                </button>
              </div>
            )}

            {/* eCash Bearer Token Redemption Form */}
            {ecashEnabled && !isWhitelisted && payMethod === 'ecash' && (
              <form onSubmit={(e) => void handleRedeemEcash(e)} style={{ marginBottom: '1rem' }}>
                <label htmlFor="gate-ecash-token" className="field-label">
                  SCRUPLE ECASH TOKEN (SCASHA… · {ecashNetworksLabel})
                </label>
                <textarea
                  id="gate-ecash-token"
                  className="input input-mono"
                  rows={3}
                  style={{ width: '100%', resize: 'vertical', marginBottom: '0.65rem' }}
                  placeholder="scashA…"
                  value={ecashToken}
                  onChange={(e) => setEcashToken(e.target.value)}
                  disabled={redeemingEcash}
                />
                <button
                  type="submit"
                  className="btn"
                  style={{ width: '100%' }}
                  disabled={redeemingEcash || !ecashToken.trim()}
                >
                  {redeemingEcash
                    ? 'REDEEMING ECASH…'
                    : `REDEEM ${formatGrains(config.requiredGrains).toUpperCase()} ECASH →`}
                </button>
                <p style={{ marginTop: '0.55rem', fontSize: '0.82rem', color: 'var(--muted)' }}>
                  Instant admission via SIP-0002 bearer eCash from trusted {ecashNetworksLabel.toLowerCase()} mints.
                </p>
              </form>
            )}

            {/* QR Code when an invoice exists */}
            {depositAddress && !isWhitelisted && payMethod === 'onchain' && (
              <div className="qr-stage">
                <div className="qr-frame">
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt={`QR code for Scruple deposit address ${depositAddress}`}
                      width={200}
                      height={200}
                    />
                  ) : (
                    <div
                      style={{
                        width: 200,
                        height: 200,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontFamily: 'var(--mono)',
                        fontSize: '0.7rem',
                        color: 'var(--muted)',
                      }}
                    >
                      GENERATING QR…
                    </div>
                  )}
                </div>
                <span
                  className="mono-micro"
                  style={{ marginTop: '0.5rem', color: 'var(--muted)' }}
                >
                  SCAN WITH SCRUPLE WALLET · BIP-350 BECH32M
                </span>
              </div>
            )}

            {isDoubleSpend && (
              <div className="callout" style={{ marginBottom: '1rem' }} role="alert">
                <strong>Double-spend proof detected on 0-conf transaction.</strong> Zero-conf
                whitelisting is paused for safety; admission will unlock once the deposit confirms
                on-chain.
              </div>
            )}

            <dl className="ledger-dl">
              <div className="ledger-row">
                <dt>REQUIRED AMOUNT</dt>
                <dd>
                  <strong>{formatGrains(invoice?.requiredGrains ?? config.requiredGrains)}</strong> (
                  {formatXslFromGrains(invoice?.requiredGrains ?? config.requiredGrains)}
                  {'\u00A0'}
                  <span className="glyph">{config.symbol}</span>)
                </dd>
              </div>

              {depositAddress && (
                <div className="ledger-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '0.45rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <dt>DEPOSIT ADDRESS</dt>
                    <button
                      type="button"
                      className={`btn btn-xs ${copiedAddr ? 'btn-olive' : 'btn-subtle'}`}
                      onClick={() => void handleCopyAddress()}
                    >
                      {copiedAddr ? 'COPIED ✓' : 'COPY ADDRESS'}
                    </button>
                  </div>
                  <dd style={{ textAlign: 'left', fontSize: '0.74rem', lineHeight: 1.45 }}>
                    {depositAddress}
                  </dd>
                </div>
              )}

              <div className="ledger-row">
                <dt>BOUND PUBKEY</dt>
                <dd title={invoiceStatus.npub}>{truncateNpub(invoiceStatus.npub, 12, 8)}</dd>
              </div>

              <div className="ledger-row">
                <dt>RECEIVED</dt>
                <dd>
                  {invoice
                    ? `${formatGrains(invoice.receivedGrains)} / ${formatGrains(invoice.requiredGrains)}`
                    : isWhitelisted
                      ? `GRANTED (${(invoiceStatus.grantReason ?? 'whitelist').toUpperCase()})`
                      : `0 / ${formatGrains(config.requiredGrains)}`}
                </dd>
              </div>

              {isPartial && invoice && (
                <div className="ledger-row">
                  <dt>REMAINING DUE</dt>
                  <dd style={{ color: 'var(--rust)', fontWeight: 600 }}>
                    {formatGrainsWithXsl(invoice.remainingGrains)}
                  </dd>
                </div>
              )}

              <div className="ledger-row">
                <dt>MEMPOOL STATUS</dt>
                <dd
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.45rem',
                    justifyContent: 'flex-end',
                  }}
                >
                  {isWhitelisted ? (
                    <>
                      <span className="status-dot status-dot-olive" />
                      <span style={{ color: 'var(--olive)', fontWeight: 600 }}>
                        {ecashPayment
                          ? `Paid via eCash (${ecashPayment.network})`
                          : invoice?.status === 'confirmed'
                            ? `Confirmed (${invoice.confirmations} conf)`
                            : invoice?.status === 'mempool'
                              ? 'Detected in mempool (0-conf)'
                              : 'Whitelisted'}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="status-dot status-dot-gold status-dot-pulse" />
                      <span>Polling mempool every 3s</span>
                    </>
                  )}
                </dd>
              </div>

              {invoice?.txid && (
                <div className="ledger-row">
                  <dt>TXID</dt>
                  <dd>
                    <a
                      href={explorerTxUrl(invoice.txid, invoice.network)}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--rust-deep)' }}
                    >
                      {truncateMiddle(invoice.txid, 12, 8)} ↗
                    </a>
                  </dd>
                </div>
              )}
            </dl>

            {/* Dev Mode Simulator */}
            {config.devSimulateEnabled && !isWhitelisted && invoice && (
              <div className="dev-sim-box">
                <div className="dev-sim-head">
                  <span className="badge badge-gold">DEV MODE · MOCK BACKEND</span>
                  <span className="mono-micro" style={{ color: 'var(--ink-2)' }}>
                    LOCAL TEST ONLY
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ width: '100%' }}
                  disabled={simulating}
                  onClick={() => void handleSimulatePayment()}
                >
                  {simulating
                    ? 'BROADCASTING SIMULATED MEMPOOL TX…'
                    : `SIMULATE ${formatGrains(invoice.remainingGrains > 0 ? invoice.remainingGrains : invoice.requiredGrains).toUpperCase()} MEMPOOL TX →`}
                </button>
              </div>
            )}

            {/* Receipt Action Footer */}
            <div
              style={{
                marginTop: '1.15rem',
                paddingTop: '1rem',
                borderTop: '1px solid var(--line)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.65rem',
              }}
            >
              {isWhitelisted ? (
                signer ? (
                  <button
                    type="button"
                    className="btn btn-olive"
                    style={{ width: '100%' }}
                    onClick={() => {
                      retryAccess();
                      onEnterForum?.();
                    }}
                  >
                    ENTER SCRUPLE TALK →
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    style={{ width: '100%' }}
                    onClick={() => setAuthTab('nip07')}
                  >
                    COMPLETE NIP-42 SIGN IN TO ENTER →
                  </button>
                )
              ) : (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: '0.84rem', color: 'var(--muted)' }}>
                    0-conf mempool detection unlocks access immediately.
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs btn-subtle"
                    disabled={checkingNow}
                    onClick={() => void pollStatus(invoiceStatus.pubkey, true)}
                  >
                    {checkingNow ? 'CHECKING…' : 'CHECK NOW'}
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
