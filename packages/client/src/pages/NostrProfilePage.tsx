import React, { useCallback, useEffect, useState } from 'react';
import {
  formatGrains,
  formatXslFromGrains,
  normalizePubkey,
  pubkeyToNpub,
  SCRUPLE_SYMBOL,
  truncateNpub,
  type NostrProfileDetailDTO,
  type NostrPublicProfileDTO,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { ImageLightbox } from '../components/ImageLightbox';
import { NostrNoteCard } from '../components/NostrNoteCard';
import { ProfileAbout } from '../components/ProfileAbout';
import { copyToClipboard, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { fetchNostrProfileDetail } from '../lib/nostr-api';
import { hydratePublicProfilesIntoPool } from '../lib/public-nostr';
import { useAuth } from '../state/AuthContext';
import { useRelay } from '../state/RelayContext';

interface NostrProfilePageProps {
  pubkeyParam: string;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

function toAvatarProfile(p?: NostrPublicProfileDTO | null) {
  if (!p) return null;
  return {
    pubkey: p.pubkey,
    npub: p.npub,
    name: p.name ?? undefined,
    displayName: p.displayName ?? undefined,
    picture: p.picture ?? undefined,
    nip05: p.nip05 ?? undefined,
    about: p.about ?? undefined,
    lud16: p.lud16 ?? undefined,
    updatedAt: p.updatedAt,
  };
}

function displayLabel(pubkey: string, profiles: Record<string, NostrPublicProfileDTO>): string {
  const p = profiles[pubkey];
  if (p?.displayName?.trim()) return p.displayName.trim();
  if (p?.name?.trim()) return p.name.trim();
  return truncateNpub(pubkey, 10, 6);
}

export const NostrProfilePage: React.FC<NostrProfilePageProps> = ({
  pubkeyParam,
  onNavigate,
  onOpenAuth,
}) => {
  const pubkey = normalizePubkey(pubkeyParam);
  const { pubkey: viewerPubkey } = useAuth();
  const { isWhitelistedConnected } = useRelay();

  const [detail, setDetail] = useState<NostrProfileDetailDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; alt?: string } | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      if (!pubkey) return;
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const data = await fetchNostrProfileDetail(pubkey, { refresh, viewerPubkey });
        if (data) hydratePublicProfilesIntoPool(data.profiles);
        setDetail(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load public Nostr profile.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [pubkey, viewerPubkey],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleCopy = async (key: string, val: string) => {
    const ok = await copyToClipboard(val);
    if (ok) {
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1500);
    }
  };

  if (!pubkey) {
    return (
      <div className="container nostr-page">
        <div className="nostr-panel nostr-empty">
          <p>Invalid Nostr public key.</p>
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginTop: '0.75rem' }}
            onClick={() => onNavigate('/nostr/directory')}
          >
            ← BACK TO TIP DIRECTORY
          </button>
        </div>
      </div>
    );
  }

  const npub = pubkeyToNpub(pubkey);
  const name = detail
    ? detail.profile.displayName || detail.profile.name || truncateNpub(npub, 12, 6)
    : truncateNpub(npub, 12, 6);

  return (
    <div className="container nostr-page" data-testid="nostr-profile-page">
      <div className="nostr-thread-topbar">
        <button
          type="button"
          className="btn btn-subtle btn-sm"
          onClick={() => onNavigate('/nostr/directory')}
        >
          ← BACK TO TIP DIRECTORY
        </button>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {isWhitelistedConnected && (
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              onClick={() => onNavigate(`/u/${npub}`)}
            >
              FORUM PROFILE →
            </button>
          )}
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            disabled={refreshing}
            onClick={() => void load(true)}
          >
            {refreshing ? 'SYNCING INBOX RELAYS…' : '↻ REFRESH FROM RELAYS'}
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-rust" style={{ marginBottom: '1rem' }}>
          {error}
        </div>
      )}

      {loading && !detail ? (
        <div className="nostr-panel nostr-empty muted">Loading public Nostr profile…</div>
      ) : detail ? (
        <div className="nostr-section-stack">
          {/* Identity Masthead */}
          <header className="nostr-panel">
            <div className="nostr-panel-body" style={{ display: 'flex', gap: '1.15rem', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', gap: '1rem', alignItems: 'flex-start', minWidth: 0, flex: '1 1 320px' }}>
                <Avatar pubkey={pubkey} profile={toAvatarProfile(detail.profile)} size={78} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <h1 className="nostr-h1" style={{ marginTop: 0, fontSize: 'clamp(1.8rem, 3vw, 2.5rem)' }}>
                      {name}
                    </h1>
                    {detail.tipConfig && (
                      <span className="badge badge-olive">
                        <span className="glyph">{SCRUPLE_SYMBOL}</span> TIPS ENABLED ({detail.tipConfig.source})
                      </span>
                    )}
                  </div>
                  <div className="mono-micro muted" style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginTop: '0.35rem', alignItems: 'center' }}>
                    {detail.profile.nip05 && (
                      <span style={{ color: 'var(--olive)' }}>✓ {detail.profile.nip05}</span>
                    )}
                    <span>{truncateNpub(npub, 16, 10)}</span>
                    <button
                      type="button"
                      className="nostr-copy-chip mono"
                      onClick={() => void handleCopy('npub', npub)}
                    >
                      {copiedField === 'npub' ? 'COPIED ✓' : 'COPY NPUB'}
                    </button>
                  </div>
                  {detail.profile.about && (
                    <div style={{ marginTop: '0.55rem' }}>
                      <ProfileAbout about={detail.profile.about} resetKey={pubkey} onNavigate={onNavigate} />
                    </div>
                  )}
                </div>
              </div>

              <div className="nostr-profile-grid" style={{ flex: '0 1 380px' }}>
                <div className="nostr-kpi-card" style={{ boxShadow: 'none', padding: '0.7rem 0.85rem' }}>
                  <span className="mono-micro muted">RECEIVED</span>
                  <div className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 700, fontSize: '1.05rem' }}>
                    {formatXslFromGrains(detail.stats.receivedGrains)} {SCRUPLE_SYMBOL}
                  </div>
                  <span className="mono-micro muted">{detail.stats.receivedTipCount} verified</span>
                </div>
                <div className="nostr-kpi-card" style={{ boxShadow: 'none', padding: '0.7rem 0.85rem' }}>
                  <span className="mono-micro muted">SENT</span>
                  <div className="mono tabular" style={{ fontWeight: 700, fontSize: '1.05rem' }}>
                    {formatXslFromGrains(detail.stats.sentGrains)} {SCRUPLE_SYMBOL}
                  </div>
                  <span className="mono-micro muted">{detail.stats.sentTipCount} verified</span>
                </div>
                <div className="nostr-kpi-card" style={{ boxShadow: 'none', padding: '0.7rem 0.85rem' }}>
                  <span className="mono-micro muted">SCRUPLE NOTES</span>
                  <div className="mono tabular" style={{ fontWeight: 700, fontSize: '1.05rem' }}>
                    {detail.stats.scrupleNoteCount}
                  </div>
                  <span className="mono-micro muted">indexed</span>
                </div>
              </div>
            </div>
          </header>

          {/* Scruple Tip Config & Monitored Inbox Relays */}
          <div className="nostr-two-col">
            <section className="nostr-panel">
              <div className="nostr-panel-head">
                <div>
                  <span className="mono-micro" style={{ color: 'var(--olive)' }}>
                    SIP-0002 TIP CONFIGURATION
                  </span>
                  <h2 className="nostr-h3">SQIsign Key &amp; Accepted Mints</h2>
                </div>
              </div>
              <div className="nostr-panel-body">
                {detail.tipConfig ? (
                  <div className="nostr-section-stack" style={{ gap: '0.75rem' }}>
                    <div>
                      <div className="mono-micro muted" style={{ marginBottom: '0.25rem' }}>
                        ACTIVE SQISIGN ROUND-3 L1 PUBKEY (166 HEX)
                      </div>
                      <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
                        <code className="inline-code" style={{ wordBreak: 'break-all', fontSize: '0.72rem' }}>
                          {detail.tipConfig.activeSqisignPk}
                        </code>
                        <button
                          type="button"
                          className="nostr-copy-chip mono"
                          onClick={() => void handleCopy('sqpk', detail.tipConfig!.activeSqisignPk)}
                        >
                          {copiedField === 'sqpk' ? 'COPIED ✓' : 'COPY KEY'}
                        </button>
                      </div>
                    </div>

                    {detail.tipConfig.prevSqisignPks.length > 0 && (
                      <div>
                        <div className="mono-micro muted" style={{ marginBottom: '0.25rem' }}>
                          ROTATED PREVIOUS KEYS ({detail.tipConfig.prevSqisignPks.length})
                        </div>
                        {detail.tipConfig.prevSqisignPks.map((pk) => (
                          <div key={pk} className="mono" style={{ fontSize: '0.7rem', color: 'var(--muted)' }}>
                            {pk.slice(0, 24)}…{pk.slice(-12)}
                          </div>
                        ))}
                      </div>
                    )}

                    <div>
                      <div className="mono-micro muted" style={{ marginBottom: '0.3rem' }}>
                        ACCEPTED FEDERATIONS ({detail.tipConfig.mints.length})
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                        {detail.tipConfig.mints.map((m) => (
                          <div key={m.fedId} className="nostr-mint-chip mono" style={{ justifyContent: 'space-between' }}>
                            <strong>{m.url}</strong>
                            <span className="muted">{m.fedId.slice(0, 14)}…</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="muted">
                    No <span className="mono">kind:10022</span> or legacy <span className="mono">kind:0</span> Scruple Tip advertisement found for this pubkey yet.
                  </p>
                )}
              </div>
            </section>

            <section className="nostr-panel">
              <div className="nostr-panel-head">
                <div>
                  <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                    INBOX / OUTBOX ROUTING
                  </span>
                  <h2 className="nostr-h3">Monitored Relays</h2>
                </div>
              </div>
              <div className="nostr-panel-body">
                <div className="nostr-section-stack" style={{ gap: '0.75rem' }}>
                  <div>
                    <div className="mono-micro muted" style={{ marginBottom: '0.3rem' }}>
                      KIND:10022 PREFERRED TIP RELAYS ({detail.tipConfig?.tipRelays.length ?? 0})
                    </div>
                    {detail.tipConfig && detail.tipConfig.tipRelays.length > 0 ? (
                      <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                        {detail.tipConfig.tipRelays.slice(0, 14).map((u) => (
                          <span key={u} className="badge badge-olive mono">
                            {u.replace(/^wss:\/\//, '')}
                          </span>
                        ))}
                        {detail.tipConfig.tipRelays.length > 14 && (
                          <span className="mono-micro muted">
                            +{detail.tipConfig.tipRelays.length - 14} more
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="muted small">None explicitly listed — falls back to NIP-65 read relays.</span>
                    )}
                  </div>

                  <div>
                    <div className="mono-micro muted" style={{ marginBottom: '0.3rem' }}>
                      NIP-65 INBOX (READ) RELAYS ({detail.nip65?.readRelays.length ?? 0})
                    </div>
                    {detail.nip65 && detail.nip65.readRelays.length > 0 ? (
                      <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                        {detail.nip65.readRelays.slice(0, 12).map((u) => (
                          <span key={u} className="badge badge-neutral mono">
                            {u.replace(/^wss:\/\//, '')}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="muted small">No NIP-65 kind:10002 relay list cached yet.</span>
                    )}
                  </div>
                </div>
              </div>
            </section>
          </div>

          {/* Received & Sent Tips */}
          <div className="nostr-two-col">
            <section className="nostr-panel">
              <div className="nostr-panel-head">
                <h3 className="nostr-h3">Recent Tips Received</h3>
              </div>
              <div className="nostr-side-list">
                {detail.recentReceivedTips.length > 0 ? (
                  detail.recentReceivedTips.map((t) => (
                    <div key={t.eventId} className="nostr-side-tip-row">
                      <div className="nostr-side-tip-top">
                        <span className="mono tabular nostr-side-tip-amt">
                          +{formatXslFromGrains(t.verifiedGrains > 0 ? t.verifiedGrains : t.decodedAmountGrains)}{' '}
                          {SCRUPLE_SYMBOL}
                        </span>
                        <span className="mono-micro muted" title={formatExactTimestamp(t.createdAt)}>
                          {formatRelativeTime(t.createdAt)}
                        </span>
                      </div>
                      <div className="nostr-side-tip-parties">
                        <span className="muted">from</span>
                        <a
                          href={`/nostr/u/${pubkeyToNpub(t.senderPubkey)}`}
                          className="author-link"
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(`/nostr/u/${pubkeyToNpub(t.senderPubkey)}`);
                          }}
                        >
                          {displayLabel(t.senderPubkey, detail.profiles)}
                        </a>
                        <span className="mono-micro muted">({formatGrains(t.decodedAmountGrains)})</span>
                      </div>
                      {t.message && <p className="nostr-side-tip-msg">“{t.message}”</p>}
                    </div>
                  ))
                ) : (
                  <div className="nostr-empty muted small">No tips received yet.</div>
                )}
              </div>
            </section>

            <section className="nostr-panel">
              <div className="nostr-panel-head">
                <h3 className="nostr-h3">Recent Tips Sent</h3>
              </div>
              <div className="nostr-side-list">
                {detail.recentSentTips.length > 0 ? (
                  detail.recentSentTips.map((t) => (
                    <div key={t.eventId} className="nostr-side-tip-row">
                      <div className="nostr-side-tip-top">
                        <span className="mono tabular" style={{ fontWeight: 600 }}>
                          {formatXslFromGrains(t.verifiedGrains > 0 ? t.verifiedGrains : t.decodedAmountGrains)}{' '}
                          {SCRUPLE_SYMBOL}
                        </span>
                        <span className="mono-micro muted" title={formatExactTimestamp(t.createdAt)}>
                          {formatRelativeTime(t.createdAt)}
                        </span>
                      </div>
                      <div className="nostr-side-tip-parties">
                        <span className="muted">to</span>
                        <a
                          href={`/nostr/u/${pubkeyToNpub(t.recipientPubkey)}`}
                          className="author-link"
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(`/nostr/u/${pubkeyToNpub(t.recipientPubkey)}`);
                          }}
                        >
                          {displayLabel(t.recipientPubkey, detail.profiles)}
                        </a>
                      </div>
                      {t.message && <p className="nostr-side-tip-msg">“{t.message}”</p>}
                    </div>
                  ))
                ) : (
                  <div className="nostr-empty muted small">No tips sent yet.</div>
                )}
              </div>
            </section>
          </div>

          {/* Recent Scruple Nostr Notes */}
          {detail.recentNotes.length > 0 && (
            <section className="nostr-section-stack">
              <h2 className="nostr-h2">Recent Scruple Notes on Nostr</h2>
              <div className="nostr-feed-list">
                {detail.recentNotes.map((item) => (
                  <NostrNoteCard
                    key={item.eventId}
                    item={item}
                    profiles={detail.profiles}
                    onNavigate={onNavigate}
                    onOpenAuth={onOpenAuth}
                    onImageClick={(url, alt) => setLightbox({ url, alt })}
                    onInteraction={() => void load(false)}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      ) : null}

      <ImageLightbox
        url={lightbox?.url ?? null}
        alt={lightbox?.alt}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
};
