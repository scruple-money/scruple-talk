import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatGrains,
  formatXslFromGrains,
  pubkeyToNpub,
  SCRUPLE_SYMBOL,
  truncateNpub,
  type NostrDirectoryEntryDTO,
  type NostrDirectoryResponseDTO,
  type NostrFeedResponseDTO,
  type NostrOverviewDTO,
  type NostrPublicProfileDTO,
  type NostrRelaysResponseDTO,
  type NostrTipLedgerItemDTO,
  type NostrTipLedgerResponseDTO,
  type NostrTipPeriod,
  type NostrTipStatsDTO,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { ImageLightbox } from '../components/ImageLightbox';

function profilePath(pubkey: string): string {
  try {
    return `/nostr/u/${pubkeyToNpub(pubkey)}`;
  } catch {
    return `/nostr/u/${pubkey}`;
  }
}
import { NostrNoteCard } from '../components/NostrNoteCard';
import { NostrReplyComposer } from '../components/NostrReplyComposer';
import { NostrTipChart } from '../components/NostrTipChart';
import {
  copyToClipboard,
  formatCount,
  formatExactTimestamp,
  formatRelativeTime,
} from '../lib/format';
import {
  addNostrCustomRelay,
  fetchNostrDirectory,
  fetchNostrFeed,
  fetchNostrOverview,
  fetchNostrRelays,
  fetchNostrStats,
  fetchNostrTipsLedger,
  lookupNostrPubkey,
  subscribeNostrStream,
  triggerNostrSync,
} from '../lib/nostr-api';
import { hydratePublicProfilesIntoPool } from '../lib/public-nostr';
import { useAuth } from '../state/AuthContext';

export type NostrDashboardTab = 'overview' | 'feed' | 'directory' | 'tips' | 'relays';

interface NostrDashboardPageProps {
  initialTab?: NostrDashboardTab;
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

const PERIOD_OPTIONS: ReadonlyArray<{ value: NostrTipPeriod; label: string }> = [
  { value: '24h', label: '24H' },
  { value: '7d', label: '7D' },
  { value: '30d', label: '30D' },
  { value: '90d', label: '90D' },
  { value: '1y', label: '1Y' },
  { value: 'all', label: 'ALL TIME' },
];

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

function shortHex(hex: string, head = 10, tail = 8): string {
  if (hex.length <= head + tail + 1) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

function hostFromUrl(url: string | null): string {
  if (!url) return 'Unknown mint';
  return url.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

const TabPathMap: Record<NostrDashboardTab, string> = {
  overview: '/nostr',
  feed: '/nostr/feed',
  directory: '/nostr/directory',
  tips: '/nostr/tips',
  relays: '/nostr/relays',
};

export const NostrDashboardPage: React.FC<NostrDashboardPageProps> = ({
  initialTab = 'overview',
  onNavigate,
  onOpenAuth,
}) => {
  const { pubkey: viewerPubkey } = useAuth();
  const [tab, setTab] = useState<NostrDashboardTab>(initialTab);
  const [period, setPeriod] = useState<NostrTipPeriod>('30d');
  const [selectedMintFedId, setSelectedMintFedId] = useState<string>('');
  const [lightbox, setLightbox] = useState<{ url: string; alt?: string } | null>(null);

  // Overview state
  const [overview, setOverview] = useState<NostrOverviewDTO | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  // Feed state
  const [feedData, setFeedData] = useState<NostrFeedResponseDTO | null>(null);
  const [feedFilter, setFeedFilter] = useState<'all' | 'tipped' | 'tips' | 'discussions'>('all');
  const [feedSort, setFeedSort] = useState<'recent' | 'tipped' | 'discussed'>('recent');
  const [feedQuery, setFeedQuery] = useState('');
  const [feedOffset, setFeedOffset] = useState(0);
  const [feedLoading, setFeedLoading] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);

  // Directory state
  const [dirData, setDirData] = useState<NostrDirectoryResponseDTO | null>(null);
  const [dirQuery, setDirQuery] = useState('');
  const [dirSource, setDirSource] = useState<'all' | '10022' | '0'>('all');
  const [dirFedId, setDirFedId] = useState('');
  const [dirSort, setDirSort] = useState<'received' | 'sent' | 'recent' | 'name'>('received');
  const [dirLoading, setDirLoading] = useState(false);
  const [lookupInput, setLookupInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupMsg, setLookupMsg] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Tips Analytics & Ledger state
  const [statsData, setStatsData] = useState<NostrTipStatsDTO | null>(null);
  const [ledgerData, setLedgerData] = useState<NostrTipLedgerResponseDTO | null>(null);
  const [ledgerStatus, setLedgerStatus] = useState<'all' | 'verified' | 'pending_config'>('all');
  const [ledgerFedId, setLedgerFedId] = useState('');
  const [expandedTipId, setExpandedTipId] = useState<string | null>(null);
  const [tipsLoading, setTipsLoading] = useState(false);

  // Relays state
  const [relaysData, setRelaysData] = useState<NostrRelaysResponseDTO | null>(null);
  const [relaysLoading, setRelaysLoading] = useState(false);
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [addRelayMsg, setAddRelayMsg] = useState<string | null>(null);

  // Shared live banner & manual sync state
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [liveUpdateCount, setLiveUpdateCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const switchTab = (next: NostrDashboardTab) => {
    setTab(next);
    onNavigate(TabPathMap[next]);
  };

  const loadOverview = useCallback(async () => {
    setOverviewLoading(true);
    setError(null);
    try {
      const data = await fetchNostrOverview(period, viewerPubkey, selectedMintFedId || undefined);
      hydratePublicProfilesIntoPool(data.profiles);
      setOverview(data);
      setStatsData(data.stats);
      setLiveUpdateCount(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Nostr overview.');
    } finally {
      setOverviewLoading(false);
    }
  }, [period, viewerPubkey, selectedMintFedId]);

  const loadFeed = useCallback(
    async (offset = 0, append = false) => {
      setFeedLoading(true);
      setError(null);
      try {
        const data = await fetchNostrFeed({
          filter: feedFilter,
          sort: feedSort,
          q: feedQuery.trim() || undefined,
          limit: 25,
          offset,
          viewerPubkey,
        });
        hydratePublicProfilesIntoPool(data.profiles);
        if (append && feedData) {
          const seen = new Set(feedData.items.map((i) => i.eventId));
          const merged = [
            ...feedData.items,
            ...data.items.filter((i) => !seen.has(i.eventId)),
          ];
          setFeedData({
            ...data,
            items: merged,
            profiles: { ...feedData.profiles, ...data.profiles },
          });
        } else {
          setFeedData(data);
        }
        setFeedOffset(offset);
        setLiveUpdateCount(0);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load Nostr feed.');
      } finally {
        setFeedLoading(false);
      }
    },
    [feedFilter, feedSort, feedQuery, viewerPubkey, feedData],
  );

  const loadDirectory = useCallback(async () => {
    setDirLoading(true);
    setError(null);
    try {
      const data = await fetchNostrDirectory({
        q: dirQuery.trim() || undefined,
        source: dirSource,
        fedId: dirFedId || undefined,
        sort: dirSort,
        limit: 120,
      });
      const profMap: Record<string, NostrPublicProfileDTO> = {};
      for (const e of data.entries) profMap[e.pubkey] = e.profile;
      hydratePublicProfilesIntoPool(profMap);
      setDirData(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tip-enabled directory.');
    } finally {
      setDirLoading(false);
    }
  }, [dirQuery, dirSource, dirFedId, dirSort]);

  const loadTipsTab = useCallback(async () => {
    setTipsLoading(true);
    setError(null);
    const activeFed = ledgerFedId || selectedMintFedId || undefined;
    try {
      const [stats, ledger] = await Promise.all([
        fetchNostrStats(period, activeFed),
        fetchNostrTipsLedger({
          period,
          status: ledgerStatus,
          fedId: activeFed,
          limit: 60,
        }),
      ]);
      hydratePublicProfilesIntoPool(stats.profiles);
      hydratePublicProfilesIntoPool(ledger.profiles);
      setStatsData(stats);
      setLedgerData(ledger);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Scruple tip analytics.');
    } finally {
      setTipsLoading(false);
    }
  }, [period, ledgerStatus, ledgerFedId, selectedMintFedId]);

  const loadRelays = useCallback(async () => {
    setRelaysLoading(true);
    setError(null);
    try {
      const data = await fetchNostrRelays();
      setRelaysData(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load relay status.');
    } finally {
      setRelaysLoading(false);
    }
  }, []);

  // Load active tab data
  useEffect(() => {
    if (tab === 'overview') {
      void loadOverview();
    } else if (tab === 'feed') {
      void loadFeed(0, false);
    } else if (tab === 'directory') {
      void loadDirectory();
    } else if (tab === 'tips') {
      void loadTipsTab();
    } else if (tab === 'relays') {
      void loadRelays();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, period, selectedMintFedId, feedFilter, feedSort, dirSource, dirFedId, dirSort, ledgerStatus, ledgerFedId, viewerPubkey]);

  // Debounced search refresh for feed and directory
  useEffect(() => {
    if (tab !== 'feed') return;
    const t = setTimeout(() => {
      void loadFeed(0, false);
    }, 260);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedQuery]);

  useEffect(() => {
    if (tab !== 'directory') return;
    const t = setTimeout(() => {
      void loadDirectory();
    }, 220);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirQuery]);

  // Live SSE pulse subscription — auto-refreshes active view (debounced) so new tips appear within seconds!
  const liveRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshLatestRef = useRef<() => void>(() => {});
  refreshLatestRef.current = () => {
    if (tab === 'overview') void loadOverview();
    else if (tab === 'feed') void loadFeed(0, false);
    else if (tab === 'directory') void loadDirectory();
    else if (tab === 'tips') void loadTipsTab();
    else if (tab === 'relays') void loadRelays();
  };

  useEffect(() => {
    return () => {
      if (liveRefreshTimerRef.current) {
        clearTimeout(liveRefreshTimerRef.current);
        liveRefreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return subscribeNostrStream((pulse) => {
      if (pulse.type === 'tip' || pulse.type === 'feed' || pulse.type === 'config' || pulse.type === 'sync') {
        const canAutoRefresh =
          (tab === 'overview' && !composeOpen) ||
          tab === 'tips' ||
          tab === 'relays' ||
          (tab === 'directory' && !dirQuery.trim()) ||
          (tab === 'feed' && feedOffset === 0 && !feedQuery.trim() && !composeOpen);

        if (canAutoRefresh) {
          if (liveRefreshTimerRef.current) clearTimeout(liveRefreshTimerRef.current);
          liveRefreshTimerRef.current = setTimeout(() => {
            liveRefreshTimerRef.current = null;
            refreshLatestRef.current();
          }, 1800);
        } else if (pulse.type !== 'sync') {
          setLiveUpdateCount((c) => c + 1);
        }
      }
    });
  }, [tab, composeOpen, dirQuery, feedOffset, feedQuery]);

  const refreshActiveTab = () => {
    setLiveUpdateCount(0);
    if (tab === 'overview') void loadOverview();
    else if (tab === 'feed') void loadFeed(0, false);
    else if (tab === 'directory') void loadDirectory();
    else if (tab === 'tips') void loadTipsTab();
    else if (tab === 'relays') void loadRelays();
  };

  const handleManualSync = async () => {
    if (syncBusy) return;
    setSyncBusy(true);
    setSyncMsg(null);
    try {
      const res = await triggerNostrSync();
      setSyncMsg(
        res.started
          ? 'Inbox-aware relay sweep started in background — new events stream into SQLite automatically.'
          : res.reason ?? 'Sync sweep queued.',
      );
      setTimeout(() => {
        refreshActiveTab();
      }, 2500);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : 'Failed to start sync sweep.');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleLookupPubkey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = lookupInput.trim();
    if (!trimmed || lookupBusy) return;
    setLookupBusy(true);
    setLookupMsg(null);
    try {
      const res = await lookupNostrPubkey(trimmed, viewerPubkey);
      setLookupInput('');
      setLookupMsg(
        res.profile?.tipConfig
          ? `Indexed ${displayLabel(res.pubkey, { [res.pubkey]: res.profile.profile })} (${res.profile.tipConfig.source}) and swept their personal inbox relays.`
          : `Checked relays for ${truncateNpub(res.pubkey, 12, 6)} — no kind:10022 or legacy scruple_pk advertisement found yet.`,
      );
      void loadDirectory();
    } catch (err) {
      setLookupMsg(err instanceof Error ? err.message : 'Lookup failed.');
    } finally {
      setLookupBusy(false);
    }
  };

  const handleAddRelay = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newRelayUrl.trim();
    if (!trimmed) return;
    setAddRelayMsg(null);
    try {
      const res = await addNostrCustomRelay(trimmed);
      setNewRelayUrl('');
      setAddRelayMsg(`Added ${res.url} and started incremental sync.`);
      void loadRelays();
    } catch (err) {
      setAddRelayMsg(err instanceof Error ? err.message : 'Invalid relay URL.');
    }
  };

  const handleCopy = async (id: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(id);
      setTimeout(() => setCopiedKey(null), 1500);
    }
  };

  const activeStats = statsData ?? overview?.stats ?? null;
  const indexerHealth = overview?.indexer ?? null;

  const saltPct = useMemo(() => {
    if (!activeStats || activeStats.totals.verifiedGrains <= 0) return 0;
    return Math.round(
      (activeStats.totals.saltAttributedGrains / activeStats.totals.verifiedGrains) * 100,
    );
  }, [activeStats]);

  return (
    <div className="container nostr-page" data-testid="nostr-dashboard-page">
      {/* Masthead */}
      <section className="nostr-masthead">
        <div>
          <span className="eyebrow">01 · PUBLIC NOSTR LEDGER &amp; MINI-CLIENT</span>
          <h1 className="nostr-h1">
            Scruple on <em>Nostr</em>
          </h1>
          <p className="muted nostr-lede">
            Persistent SQLite archive &amp; inbox-aware relay indexer tracking{' '}
            <span className="mono">kind:9322</span> Scruple eCash tips,{' '}
            <span className="mono">kind:10022</span> tip configurations, and live Scruple
            conversations across the open Nostr network.
          </p>
        </div>

        <div className="nostr-masthead-controls">
          <div className="nostr-telemetry-pill">
            <span
              className={`status-dot ${
                indexerHealth?.sweepInProgress
                  ? 'status-dot-gold status-dot-pulse'
                  : 'status-dot-olive'
              }`}
            />
            <span className="mono-micro">
              {indexerHealth
                ? `${formatCount(indexerHealth.tipEnabledCount)} TIP-ENABLED · ${formatCount(indexerHealth.monitoredRelayCount)} RELAYS (${formatCount(indexerHealth.liveRelayCount)} LIVE)`
                : 'LOCAL SQLITE ARCHIVE'}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            disabled={syncBusy}
            onClick={() => void handleManualSync()}
            data-testid="nostr-sync-btn"
          >
            {syncBusy ? 'SWEEPING…' : '↻ SYNC RELAYS'}
          </button>
        </div>
      </section>

      {syncMsg && (
        <div className="alert alert-olive" style={{ marginBottom: '1rem' }}>
          {syncMsg}
        </div>
      )}
      {error && (
        <div className="alert alert-rust" style={{ marginBottom: '1rem' }}>
          {error}
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <nav className="nostr-tabs" aria-label="Nostr dashboard views">
        {(
          [
            { id: 'overview', label: 'OVERVIEW' },
            { id: 'feed', label: 'SCRUPLE FEED' },
            { id: 'directory', label: 'TIP DIRECTORY' },
            { id: 'tips', label: 'TIPS & STATS' },
            { id: 'relays', label: 'INBOX RELAYS' },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            className={`nostr-tab-btn ${tab === t.id ? 'active' : ''}`}
            data-testid={`nostr-tab-${t.id}`}
            onClick={() => switchTab(t.id)}
          >
            {t.label}
            {t.id === 'directory' && indexerHealth && (
              <span className="nostr-tab-count mono tabular">
                {formatCount(indexerHealth.tipEnabledCount)}
              </span>
            )}
            {t.id === 'relays' && indexerHealth && (
              <span className="nostr-tab-count mono tabular">
                {formatCount(indexerHealth.monitoredRelayCount)}
              </span>
            )}
          </button>
        ))}

        {liveUpdateCount > 0 && (
          <button
            type="button"
            className="nostr-live-banner-btn"
            onClick={refreshActiveTab}
          >
            <span className="status-dot status-dot-rust status-dot-pulse" />
            <span>
              {liveUpdateCount} NEW {liveUpdateCount === 1 ? 'EVENT' : 'EVENTS'} · REFRESH
            </span>
          </button>
        )}
      </nav>

      {/* ============================================================
          TAB 1: OVERVIEW
         ============================================================ */}
      {tab === 'overview' && (
        <div className="nostr-section-stack">
          {/* Period selector bar */}
          <div className="nostr-period-bar">
            <span className="mono-micro muted">TIP TELEMETRY WINDOW</span>
            <div className="nostr-period-pills" role="group" aria-label="Time period">
              {PERIOD_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`nostr-period-pill ${period === opt.value ? 'active' : ''}`}
                  data-testid={`period-btn-${opt.value}`}
                  onClick={() => setPeriod(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 4 Primary Ledger KPI Cards */}
          <section className="nostr-kpi-grid" data-testid="nostr-kpi-grid">
            <div className="nostr-kpi-card">
              <span className="mono-micro muted">VERIFIED SCRUPLE TIPS ({period.toUpperCase()})</span>
              <div className="nostr-kpi-value mono tabular">
                <span className="glyph" style={{ color: 'var(--rust)' }}>
                  {SCRUPLE_SYMBOL}
                </span>{' '}
                {activeStats ? formatXslFromGrains(activeStats.totals.verifiedGrains) : '—'}
              </div>
              <div className="nostr-kpi-sub mono-micro muted">
                {activeStats ? formatGrains(activeStats.totals.verifiedGrains) : 'Loading…'}
                {activeStats?.previousPeriod?.grainsChangePct !== null &&
                  activeStats?.previousPeriod?.grainsChangePct !== undefined && (
                    <span
                      style={{
                        color:
                          activeStats.previousPeriod.grainsChangePct >= 0
                            ? 'var(--olive)'
                            : 'var(--rust)',
                        marginLeft: '0.45rem',
                      }}
                    >
                      {activeStats.previousPeriod.grainsChangePct >= 0 ? '▲' : '▼'}{' '}
                      {Math.abs(activeStats.previousPeriod.grainsChangePct)}% vs prev
                    </span>
                  )}
              </div>
            </div>

            <div className="nostr-kpi-card">
              <span className="mono-micro muted">VERIFIED TRANSACTIONS</span>
              <div className="nostr-kpi-value mono tabular">
                {activeStats ? formatCount(activeStats.totals.verifiedTipCount) : '—'}
              </div>
              <div className="nostr-kpi-sub mono-micro muted">
                {activeStats
                  ? `${formatCount(activeStats.totals.verifiedNoteCount)} unique cm notes · ${saltPct}% salt-attributed`
                  : 'Deduplicated by note cm'}
              </div>
            </div>

            <div className="nostr-kpi-card">
              <span className="mono-micro muted">ACTIVE TIP ECONOMY</span>
              <div className="nostr-kpi-value mono tabular">
                {activeStats
                  ? `${formatCount(activeStats.totals.uniqueTippers)} → ${formatCount(activeStats.totals.uniqueRecipients)}`
                  : '—'}
              </div>
              <div className="nostr-kpi-sub mono-micro muted">
                {activeStats
                  ? `Unique tippers → recipients · avg ${formatGrains(activeStats.totals.averageTipGrains)}`
                  : '—'}
              </div>
            </div>

            <div className="nostr-kpi-card">
              <span className="mono-micro muted">TIP-ENABLED DIRECTORY</span>
              <div className="nostr-kpi-value mono tabular">
                {indexerHealth ? formatCount(indexerHealth.tipEnabledCount) : '—'}
              </div>
              <div className="nostr-kpi-sub mono-micro muted">
                {indexerHealth
                  ? `${formatCount(indexerHealth.inboxRelayCount)} inbox relays tracked · ${formatCount(indexerHealth.totalEventsStored)} events stored`
                  : '—'}
              </div>
            </div>
          </section>

          {/* Chart + Mint Breakdown */}
          <section className="nostr-panel">
            <div className="nostr-panel-head">
              <div>
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                  PRE-AGGREGATED ROLLUP SERIES
                </span>
                <h2 className="nostr-h2">Verified Tip Volume ({period.toUpperCase()})</h2>
              </div>
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={() => switchTab('tips')}
              >
                FULL ANALYTICS &amp; AUDIT →
              </button>
            </div>
            <div className="nostr-panel-body">
              {activeStats ? (
                <NostrTipChart
                  buckets={activeStats.buckets}
                  bucketSize={activeStats.bucketSize}
                />
              ) : (
                <div className="nostr-empty muted">Loading pre-aggregated rollups…</div>
              )}

              {activeStats && activeStats.mints.length > 0 && (
                <div className="nostr-mint-strip">
                  <span className="mono-micro muted">FILTER BY MINT:</span>
                  <button
                    type="button"
                    className={`nostr-mint-chip mono tabular ${selectedMintFedId === '' ? 'active' : ''}`}
                    onClick={() => setSelectedMintFedId('')}
                  >
                    <strong>All Mints</strong>
                  </button>
                  {activeStats.mints.slice(0, 6).map((m) => (
                    <button
                      type="button"
                      key={m.fedId}
                      className={`nostr-mint-chip mono tabular ${selectedMintFedId === m.fedId ? 'active' : ''}`}
                      onClick={() =>
                        setSelectedMintFedId(selectedMintFedId === m.fedId ? '' : m.fedId)
                      }
                    >
                      <strong>{hostFromUrl(m.url)}</strong>
                      <span>
                        {formatXslFromGrains(m.verifiedGrains)} {SCRUPLE_SYMBOL}
                      </span>
                      <span className="muted">({m.enabledUserCount} users)</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Split 2-column Ledger: Feed preview + Live Tips & Leaderboard */}
          <div className="nostr-overview-split">
            <section className="nostr-col-main">
              <div className="nostr-section-header">
                <div>
                  <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                    02 · LIVE DISCOURSE
                  </span>
                  <h2 className="nostr-h2">Latest Scruple Talk on Nostr</h2>
                </div>
                <div className="nostr-section-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setComposeOpen((v) => !v)}
                  >
                    {composeOpen ? 'HIDE COMPOSER' : '+ POST NOTE'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={() => switchTab('feed')}
                  >
                    FULL FEED →
                  </button>
                </div>
              </div>

              {composeOpen && (
                <div style={{ marginBottom: '1rem' }}>
                  <NostrReplyComposer
                    onOpenAuth={onOpenAuth}
                    onPublished={() => {
                      setComposeOpen(false);
                      void loadOverview();
                    }}
                    onCancel={() => setComposeOpen(false)}
                  />
                </div>
              )}

              {overviewLoading && !overview ? (
                <div className="nostr-panel nostr-empty muted">Loading cached Nostr feed…</div>
              ) : overview && overview.recentFeed.length > 0 ? (
                <div className="nostr-feed-list">
                  {overview.recentFeed.map((item) => (
                    <NostrNoteCard
                      key={item.eventId}
                      item={item}
                      profiles={overview.profiles}
                      onNavigate={onNavigate}
                      onOpenAuth={onOpenAuth}
                      onImageClick={(url, alt) => setLightbox({ url, alt })}
                      onInteraction={() => void loadOverview()}
                    />
                  ))}
                </div>
              ) : (
                <div className="nostr-panel nostr-empty">
                  <p>No Scruple Nostr notes indexed yet.</p>
                  <p className="muted small" style={{ marginTop: '0.35rem' }}>
                    The background indexer is sweeping public relays and NIP-50 search right now.
                    Click <strong>SYNC RELAYS</strong> above or check back in a few seconds.
                  </p>
                </div>
              )}
            </section>

            <aside className="nostr-col-side">
              {/* Recent Verified Tips */}
              <section className="nostr-panel">
                <div className="nostr-panel-head">
                  <div>
                    <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                      KIND:9322 LIVE LEDGER
                    </span>
                    <h3 className="nostr-h3">Recent Verified Tips</h3>
                  </div>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={() => switchTab('tips')}
                  >
                    ALL →
                  </button>
                </div>
                <div className="nostr-side-list">
                  {overview && overview.recentTips.length > 0 ? (
                    overview.recentTips.slice(0, 8).map((tip) => (
                      <div key={tip.eventId} className="nostr-side-tip-row">
                        <div className="nostr-side-tip-top">
                          <span className="mono tabular nostr-side-tip-amt">
                            <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
                            {formatXslFromGrains(tip.verifiedGrains)}
                            <span className="mono-micro muted" style={{ marginLeft: '0.4rem', fontWeight: 400 }}>
                              ({formatGrains(tip.verifiedGrains)})
                            </span>
                          </span>
                          <span className="mono-micro muted">
                            {formatRelativeTime(tip.createdAt)}
                          </span>
                        </div>
                        <div className="nostr-side-tip-parties">
                          <a
                            href={profilePath(tip.senderPubkey)}
                            className="author-link"
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigate(profilePath(tip.senderPubkey));
                            }}
                          >
                            {displayLabel(tip.senderPubkey, overview.profiles)}
                          </a>
                          <span className="muted">→</span>
                          <a
                            href={profilePath(tip.recipientPubkey)}
                            className="author-link"
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigate(profilePath(tip.recipientPubkey));
                            }}
                          >
                            {displayLabel(tip.recipientPubkey, overview.profiles)}
                          </a>
                        </div>
                        {tip.message && (
                          <p className="nostr-side-tip-msg">“{tip.message.slice(0, 120)}”</p>
                        )}
                        {tip.targetExcerpt && (
                          <p className="nostr-side-tip-excerpt muted">
                            On: “{tip.targetExcerpt.slice(0, 110)}”
                          </p>
                        )}
                        {tip.targetEventId && (
                          <a
                            href={`/nostr/thread/${tip.targetEventId}`}
                            className="mono-micro"
                            style={{ color: 'var(--rust)' }}
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigate(`/nostr/thread/${tip.targetEventId}`);
                            }}
                          >
                            VIEW TIPPED NOTE →
                          </a>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="nostr-empty muted small">
                      No verified tips indexed yet.
                    </div>
                  )}
                </div>
              </section>

              {/* Top Recipients in current period */}
              {activeStats && activeStats.topRecipients.length > 0 && (
                <section className="nostr-panel">
                  <div className="nostr-panel-head">
                    <div>
                      <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                        LEADERBOARD ({period.toUpperCase()})
                      </span>
                      <h3 className="nostr-h3">Top Tipped Recipients</h3>
                    </div>
                  </div>
                  <div className="nostr-side-list">
                    {activeStats.topRecipients.slice(0, 6).map((row, idx) => (
                      <a
                        key={row.pubkey}
                        href={profilePath(row.pubkey)}
                        className="nostr-side-rank-row"
                        onClick={(e) => {
                          e.preventDefault();
                          onNavigate(profilePath(row.pubkey));
                        }}
                      >
                        <span className="mono tabular muted" style={{ width: '1.4rem' }}>
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <Avatar
                          pubkey={row.pubkey}
                          profile={toAvatarProfile(activeStats.profiles[row.pubkey])}
                          size={24}
                        />
                        <span className="nostr-side-rank-name">
                          {displayLabel(row.pubkey, activeStats.profiles)}
                        </span>
                        <span className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 600 }}>
                          {formatXslFromGrains(row.verifiedGrains)} {SCRUPLE_SYMBOL}
                        </span>
                      </a>
                    ))}
                  </div>
                </section>
              )}

              {/* Recently Tip-Enabled */}
              {overview && overview.recentlyEnabled.length > 0 && (
                <section className="nostr-panel">
                  <div className="nostr-panel-head">
                    <div>
                      <span className="mono-micro" style={{ color: 'var(--olive)' }}>
                        KIND:10022 DISCOVERY
                      </span>
                      <h3 className="nostr-h3">Recently Tip-Enabled</h3>
                    </div>
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      onClick={() => switchTab('directory')}
                    >
                      DIRECTORY →
                    </button>
                  </div>
                  <div className="nostr-side-list">
                    {overview.recentlyEnabled.slice(0, 6).map((entry) => (
                      <a
                        key={entry.pubkey}
                        href={profilePath(entry.pubkey)}
                        className="nostr-side-rank-row"
                        onClick={(e) => {
                          e.preventDefault();
                          onNavigate(profilePath(entry.pubkey));
                        }}
                      >
                        <Avatar
                          pubkey={entry.pubkey}
                          profile={toAvatarProfile(entry.profile)}
                          size={24}
                        />
                        <span className="nostr-side-rank-name">
                          {entry.profile.displayName ||
                            entry.profile.name ||
                            truncateNpub(entry.pubkey, 10, 6)}
                        </span>
                        <span className="badge badge-olive">
                          {entry.source === 'kind10022' ? '10022' : 'kind:0'}
                        </span>
                      </a>
                    ))}
                  </div>
                </section>
              )}
            </aside>
          </div>
        </div>
      )}

      {/* ============================================================
          TAB 2: INTERACTIVE SCRUPLE FEED & MINI-CLIENT
         ============================================================ */}
      {tab === 'feed' && (
        <div className="nostr-section-stack">
          <NostrReplyComposer
            onOpenAuth={onOpenAuth}
            onPublished={() => void loadFeed(0, false)}
          />

          <div className="nostr-filter-bar">
            <div className="nostr-period-pills" role="group" aria-label="Feed filter">
              {(
                [
                  { id: 'all', label: 'ALL TALK' },
                  { id: 'tipped', label: 'TIPPED NOTES' },
                  { id: 'tips', label: 'TIPS STREAM (9322)' },
                  { id: 'discussions', label: 'DISCUSSIONS (1 & 1111)' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`nostr-period-pill ${feedFilter === f.id ? 'active' : ''}`}
                  data-testid={`feed-filter-${f.id}`}
                  onClick={() => setFeedFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="nostr-filter-right">
              <input
                type="search"
                className="input nostr-search-input"
                value={feedQuery}
                onChange={(e) => setFeedQuery(e.target.value)}
                placeholder="Filter notes or authors…"
                aria-label="Search Scruple Nostr feed"
              />
              <select
                className="input nostr-select-sm"
                value={feedSort}
                onChange={(e) =>
                  setFeedSort(e.target.value as 'recent' | 'tipped' | 'discussed')
                }
                aria-label="Sort feed"
              >
                <option value="recent">Newest First</option>
                <option value="tipped">Most Tipped</option>
                <option value="discussed">Most Discussed</option>
              </select>
            </div>
          </div>

          {feedLoading && !feedData ? (
            <div className="nostr-panel nostr-empty muted">Loading Scruple Nostr feed…</div>
          ) : feedData && feedData.items.length > 0 ? (
            <>
              <div className="mono-micro muted">
                SHOWING {feedData.items.length} OF {formatCount(feedData.total)} INDEXED ITEMS
              </div>
              <div className="nostr-feed-list">
                {feedData.items.map((item) => (
                  <NostrNoteCard
                    key={item.eventId}
                    item={item}
                    profiles={feedData.profiles}
                    onNavigate={onNavigate}
                    onOpenAuth={onOpenAuth}
                    onImageClick={(url, alt) => setLightbox({ url, alt })}
                    onInteraction={() => void loadFeed(0, false)}
                  />
                ))}
              </div>
              {feedData.hasMore && (
                <div style={{ textAlign: 'center', marginTop: '0.75rem' }}>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    disabled={feedLoading}
                    onClick={() => void loadFeed(feedOffset + 25, true)}
                  >
                    {feedLoading ? 'LOADING…' : 'LOAD MORE NOTES'}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="nostr-panel nostr-empty muted">
              No notes match the current filter. Try clearing search or triggering a relay sync.
            </div>
          )}
        </div>
      )}

      {/* ============================================================
          TAB 3: SCRUPLE TIPS-ENABLED DIRECTORY
         ============================================================ */}
      {tab === 'directory' && (
        <div className="nostr-section-stack">
          {/* On-demand pubkey lookup & inbox backfill */}
          <section className="nostr-panel">
            <div className="nostr-panel-body nostr-lookup-bar">
              <div>
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                  ON-DEMAND INBOX DISCOVERY
                </span>
                <p className="muted" style={{ fontSize: '0.88rem', marginTop: '0.2rem' }}>
                  Missing someone? Paste any <span className="mono">npub1…</span> or hex pubkey to
                  fetch their <span className="mono">kind:10022</span> tip config, NIP-65 relay
                  list, and personal inbox tips right away.
                </p>
              </div>
              <form className="nostr-lookup-form" onSubmit={(e) => void handleLookupPubkey(e)}>
                <input
                  type="text"
                  className="input"
                  value={lookupInput}
                  onChange={(e) => setLookupInput(e.target.value)}
                  placeholder="npub1… or 64-char hex pubkey"
                  disabled={lookupBusy}
                />
                <button
                  type="submit"
                  className="btn btn-sm"
                  disabled={lookupBusy || !lookupInput.trim()}
                >
                  {lookupBusy ? 'DISCOVERING…' : 'INDEX NPUB'}
                </button>
              </form>
            </div>
            {lookupMsg && (
              <div
                className="mono-micro"
                style={{
                  padding: '0 1.15rem 0.9rem',
                  color: 'var(--olive)',
                }}
              >
                {lookupMsg}
              </div>
            )}
          </section>

          {/* Directory stats + filters */}
          <div className="nostr-filter-bar">
            <div className="nostr-period-pills" role="group" aria-label="Config source filter">
              <button
                type="button"
                className={`nostr-period-pill ${dirSource === 'all' ? 'active' : ''}`}
                onClick={() => setDirSource('all')}
              >
                ALL ({dirData ? formatCount(dirData.kind10022Count + dirData.legacyKind0Count) : '—'})
              </button>
              <button
                type="button"
                className={`nostr-period-pill ${dirSource === '10022' ? 'active' : ''}`}
                onClick={() => setDirSource('10022')}
              >
                KIND:10022 ({dirData ? formatCount(dirData.kind10022Count) : '—'})
              </button>
              {dirData && dirData.legacyKind0Count > 0 && (
                <button
                  type="button"
                  className={`nostr-period-pill ${dirSource === '0' ? 'active' : ''}`}
                  onClick={() => setDirSource('0')}
                >
                  LEGACY KIND:0 ({formatCount(dirData.legacyKind0Count)})
                </button>
              )}
            </div>

            <div className="nostr-filter-right">
              <input
                type="search"
                className="input nostr-search-input"
                value={dirQuery}
                onChange={(e) => setDirQuery(e.target.value)}
                placeholder="Search name, nip05, npub, mint, SQIsign pk…"
                aria-label="Search tip-enabled directory"
              />
              {dirData && dirData.mints.length > 0 && (
                <select
                  className="input nostr-select-sm"
                  value={dirFedId}
                  onChange={(e) => setDirFedId(e.target.value)}
                  aria-label="Filter by mint"
                >
                  <option value="">All Mints</option>
                  {dirData.mints.map((m) => (
                    <option key={m.fedId} value={m.fedId}>
                      {hostFromUrl(m.url)} ({m.enabledUserCount})
                    </option>
                  ))}
                </select>
              )}
              <select
                className="input nostr-select-sm"
                value={dirSort}
                onChange={(e) =>
                  setDirSort(e.target.value as 'received' | 'sent' | 'recent' | 'name')
                }
                aria-label="Sort directory"
              >
                <option value="received">Most Tips Received</option>
                <option value="sent">Most Tips Sent</option>
                <option value="recent">Recently Updated</option>
                <option value="name">Alphabetical</option>
              </select>
            </div>
          </div>

          {dirLoading && !dirData ? (
            <div className="nostr-panel nostr-empty muted">Loading tip-enabled directory…</div>
          ) : dirData && dirData.entries.length > 0 ? (
            <div className="nostr-dir-grid" data-testid="nostr-directory-grid">
              {dirData.entries.map((entry: NostrDirectoryEntryDTO) => {
                const name =
                  entry.profile.displayName ||
                  entry.profile.name ||
                  truncateNpub(entry.pubkey, 10, 6);
                return (
                  <article
                    key={entry.pubkey}
                    className="nostr-dir-card"
                    data-testid="nostr-directory-card"
                  >
                    <div className="nostr-dir-head">
                      <a
                        href={profilePath(entry.pubkey)}
                        className="nostr-note-author"
                        onClick={(e) => {
                          e.preventDefault();
                          onNavigate(profilePath(entry.pubkey));
                        }}
                      >
                        <Avatar
                          pubkey={entry.pubkey}
                          profile={toAvatarProfile(entry.profile)}
                          size={40}
                        />
                        <div style={{ minWidth: 0 }}>
                          <div className="nostr-note-name">{name}</div>
                          <div className="mono-micro muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {entry.profile.nip05
                              ? `✓ ${entry.profile.nip05}`
                              : truncateNpub(entry.npub, 12, 8)}
                          </div>
                        </div>
                      </a>
                      <span
                        className={`badge ${
                          entry.source === 'kind10022' ? 'badge-olive' : 'badge-gold'
                        }`}
                      >
                        {entry.source === 'kind10022' ? 'kind:10022' : 'kind:0'}
                      </span>
                    </div>

                    {entry.profile.about && (
                      <p className="nostr-dir-about">{entry.profile.about.slice(0, 140)}</p>
                    )}

                    <div className="nostr-dir-metrics">
                      <div>
                        <span className="mono-micro muted">RECEIVED</span>
                        <div className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 600 }}>
                          {formatXslFromGrains(entry.receivedGrains)} {SCRUPLE_SYMBOL}
                        </div>
                        <span className="mono-micro muted">
                          {entry.receivedTipCount} {entry.receivedTipCount === 1 ? 'tip' : 'tips'}
                        </span>
                      </div>
                      <div>
                        <span className="mono-micro muted">SENT</span>
                        <div className="mono tabular" style={{ fontWeight: 600 }}>
                          {formatXslFromGrains(entry.sentGrains)} {SCRUPLE_SYMBOL}
                        </div>
                        <span className="mono-micro muted">
                          {entry.sentTipCount} {entry.sentTipCount === 1 ? 'tip' : 'tips'}
                        </span>
                      </div>
                      <div>
                        <span className="mono-micro muted">INBOXES</span>
                        <div className="mono tabular" style={{ fontWeight: 600 }}>
                          {entry.monitoredInboxCount}
                        </div>
                        <span className="mono-micro muted">relays</span>
                      </div>
                    </div>

                    <div className="nostr-dir-meta-rows">
                      <div className="nostr-dir-meta-row">
                        <span className="mono-micro muted">SQISIGN PK</span>
                        <button
                          type="button"
                          className="nostr-copy-chip mono"
                          onClick={() => void handleCopy(`sq:${entry.pubkey}`, entry.activeSqisignPk)}
                          title="Copy 166-char SQIsign Round-3 Level 1 public key"
                        >
                          {copiedKey === `sq:${entry.pubkey}`
                            ? 'COPIED ✓'
                            : shortHex(entry.activeSqisignPk, 10, 8)}
                        </button>
                      </div>

                      <div className="nostr-dir-meta-row">
                        <span className="mono-micro muted">MINTS</span>
                        <div className="nostr-dir-mints">
                          {entry.mints.slice(0, 2).map((m) => (
                            <span key={m.fedId} className="badge badge-neutral">
                              {hostFromUrl(m.url)}
                            </span>
                          ))}
                          {entry.mints.length > 2 && (
                            <span className="mono-micro muted">+{entry.mints.length - 2}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="nostr-dir-foot">
                      <span className="mono-micro muted">
                        Updated {formatRelativeTime(entry.configUpdatedAt)}
                      </span>
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          onClick={() => void handleCopy(`npub:${entry.pubkey}`, entry.npub)}
                        >
                          {copiedKey === `npub:${entry.pubkey}` ? 'NPUB ✓' : 'COPY NPUB'}
                        </button>
                        <a
                          href={profilePath(entry.pubkey)}
                          className="btn btn-sm"
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(profilePath(entry.pubkey));
                          }}
                        >
                          PROFILE →
                        </a>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="nostr-panel nostr-empty muted">
              No tip-enabled accounts match your filter yet.
            </div>
          )}
        </div>
      )}

      {/* ============================================================
          TAB 4: TIPS & STATS (DEEP ANALYTICS + VERIFIED LEDGER)
         ============================================================ */}
      {tab === 'tips' && (
        <div className="nostr-section-stack">
          <div className="nostr-period-bar">
            <span className="mono-micro muted">ANALYTICS PERIOD</span>
            <div className="nostr-period-pills">
              {PERIOD_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`nostr-period-pill ${period === opt.value ? 'active' : ''}`}
                  onClick={() => setPeriod(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {activeStats && (
            <>
              <section className="nostr-kpi-grid">
                <div className="nostr-kpi-card">
                  <span className="mono-micro muted">VERIFIED VOLUME</span>
                  <div className="nostr-kpi-value mono tabular">
                    <span className="glyph" style={{ color: 'var(--rust)' }}>
                      {SCRUPLE_SYMBOL}
                    </span>{' '}
                    {formatXslFromGrains(activeStats.totals.verifiedGrains)}
                  </div>
                  <div className="nostr-kpi-sub mono-micro muted">
                    {formatGrains(activeStats.totals.verifiedGrains)}
                  </div>
                </div>
                <div className="nostr-kpi-card">
                  <span className="mono-micro muted">AVERAGE / LARGEST TIP</span>
                  <div className="nostr-kpi-value mono tabular">
                    {formatGrains(activeStats.totals.averageTipGrains)}
                  </div>
                  <div className="nostr-kpi-sub mono-micro muted">
                    Largest: {formatXslFromGrains(activeStats.totals.largestTipGrains)}{' '}
                    {SCRUPLE_SYMBOL}
                  </div>
                </div>
                <div className="nostr-kpi-card">
                  <span className="mono-micro muted">SALT-ATTRIBUTED SHARE</span>
                  <div className="nostr-kpi-value mono tabular">{saltPct}%</div>
                  <div className="nostr-kpi-sub mono-micro muted">
                    {formatCount(activeStats.totals.saltAttributedTipCount)} of{' '}
                    {formatCount(activeStats.totals.verifiedTipCount)} tips verified via §3.7 salt
                  </div>
                </div>
                <div className="nostr-kpi-card">
                  <span className="mono-micro muted">OBSERVER AUDIT QUEUE</span>
                  <div className="nostr-kpi-value mono tabular">
                    {formatCount(activeStats.totals.pendingConfigCount)}
                  </div>
                  <div className="nostr-kpi-sub mono-micro muted">
                    pending 10022 · {activeStats.totals.mismatchCount} mismatch ·{' '}
                    {activeStats.totals.refundableOnlyCount} timelocked
                  </div>
                </div>
              </section>

              <section className="nostr-panel">
                <div className="nostr-panel-head">
                  <h2 className="nostr-h2">
                    Verified Volume Timeline ({period.toUpperCase()})
                  </h2>
                </div>
                <div className="nostr-panel-body">
                  <NostrTipChart
                    buckets={activeStats.buckets}
                    bucketSize={activeStats.bucketSize}
                    height={250}
                  />
                </div>
              </section>

              {/* Top Recipients + Top Tippers side by side */}
              <div className="nostr-two-col">
                <section className="nostr-panel">
                  <div className="nostr-panel-head">
                    <h3 className="nostr-h3">Top Recipients ({period.toUpperCase()})</h3>
                  </div>
                  <div className="nostr-side-list">
                    {activeStats.topRecipients.length > 0 ? (
                      activeStats.topRecipients.map((r, i) => (
                        <a
                          key={r.pubkey}
                          href={profilePath(r.pubkey)}
                          className="nostr-side-rank-row"
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(profilePath(r.pubkey));
                          }}
                        >
                          <span className="mono tabular muted" style={{ width: '1.5rem' }}>
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <Avatar
                            pubkey={r.pubkey}
                            profile={toAvatarProfile(activeStats.profiles[r.pubkey])}
                            size={24}
                          />
                          <span className="nostr-side-rank-name">
                            {displayLabel(r.pubkey, activeStats.profiles)}
                          </span>
                          <span className="mono-micro muted">{r.tipCount} tips</span>
                          <span className="mono tabular" style={{ color: 'var(--rust)', fontWeight: 600 }}>
                            {formatXslFromGrains(r.verifiedGrains)} {SCRUPLE_SYMBOL}
                          </span>
                        </a>
                      ))
                    ) : (
                      <div className="nostr-empty muted small">No recipients in this window.</div>
                    )}
                  </div>
                </section>

                <section className="nostr-panel">
                  <div className="nostr-panel-head">
                    <h3 className="nostr-h3">Top Tippers ({period.toUpperCase()})</h3>
                  </div>
                  <div className="nostr-side-list">
                    {activeStats.topTippers.length > 0 ? (
                      activeStats.topTippers.map((r, i) => (
                        <a
                          key={r.pubkey}
                          href={profilePath(r.pubkey)}
                          className="nostr-side-rank-row"
                          onClick={(e) => {
                            e.preventDefault();
                            onNavigate(profilePath(r.pubkey));
                          }}
                        >
                          <span className="mono tabular muted" style={{ width: '1.5rem' }}>
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <Avatar
                            pubkey={r.pubkey}
                            profile={toAvatarProfile(activeStats.profiles[r.pubkey])}
                            size={24}
                          />
                          <span className="nostr-side-rank-name">
                            {displayLabel(r.pubkey, activeStats.profiles)}
                          </span>
                          <span className="mono-micro muted">{r.tipCount} tips</span>
                          <span className="mono tabular" style={{ fontWeight: 600 }}>
                            {formatXslFromGrains(r.verifiedGrains)} {SCRUPLE_SYMBOL}
                          </span>
                        </a>
                      ))
                    ) : (
                      <div className="nostr-empty muted small">No tippers in this window.</div>
                    )}
                  </div>
                </section>
              </div>
              {/* Largest Verified Tips in current period */}
              {activeStats.largestTips.length > 0 && (
                <section className="nostr-panel">
                  <div className="nostr-panel-head">
                    <div>
                      <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                        TOP INDIVIDUAL TRANSFERS ({period.toUpperCase()})
                      </span>
                      <h3 className="nostr-h3">Largest Verified Tips</h3>
                    </div>
                  </div>
                  <div className="nostr-largest-tips-grid">
                    {activeStats.largestTips.slice(0, 6).map((tip) => (
                      <div key={tip.eventId} className="nostr-largest-tip-card">
                        <div className="nostr-side-tip-top">
                          <span className="mono tabular nostr-side-tip-amt">
                            <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
                            {formatXslFromGrains(tip.verifiedGrains)}
                          </span>
                          <span className="mono-micro muted">
                            {formatGrains(tip.verifiedGrains)}
                          </span>
                        </div>
                        <div className="nostr-side-tip-parties">
                          <a
                            href={profilePath(tip.senderPubkey)}
                            className="author-link"
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigate(profilePath(tip.senderPubkey));
                            }}
                          >
                            {displayLabel(tip.senderPubkey, activeStats.profiles)}
                          </a>
                          <span className="muted">→</span>
                          <a
                            href={profilePath(tip.recipientPubkey)}
                            className="author-link"
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigate(profilePath(tip.recipientPubkey));
                            }}
                          >
                            {displayLabel(tip.recipientPubkey, activeStats.profiles)}
                          </a>
                        </div>
                        {(tip.message || tip.targetExcerpt) && (
                          <p className="nostr-side-tip-excerpt muted">
                            “{(tip.message || tip.targetExcerpt || '').slice(0, 110)}”
                          </p>
                        )}
                        <div className="nostr-side-tip-top" style={{ marginTop: 'auto' }}>
                          <span className="mono-micro muted">
                            {formatRelativeTime(tip.createdAt)}
                          </span>
                          {tip.targetEventId && (
                            <a
                              href={`/nostr/thread/${tip.targetEventId}`}
                              className="mono-micro"
                              style={{ color: 'var(--rust)' }}
                              onClick={(e) => {
                                e.preventDefault();
                                onNavigate(`/nostr/thread/${tip.targetEventId}`);
                              }}
                            >
                              VIEW NOTE →
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          {/* Verified Tip Ledger Table with expandable scashA note commitment proof */}
          <section className="nostr-panel">
            <div className="nostr-panel-head">
              <div>
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                  CRYPTOGRAPHIC AUDIT LEDGER (KIND:9322)
                </span>
                <h3 className="nostr-h3">
                  Scruple Tip Events ({ledgerData ? formatCount(ledgerData.total) : '—'})
                </h3>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <select
                  className="input nostr-select-sm"
                  value={ledgerStatus}
                  onChange={(e) =>
                    setLedgerStatus(e.target.value as 'all' | 'verified' | 'pending_config')
                  }
                >
                  <option value="all">All Statuses</option>
                  <option value="verified">Verified Only</option>
                  <option value="pending_config">Pending 10022 Config</option>
                </select>
                {activeStats && activeStats.mints.length > 0 && (
                  <select
                    className="input nostr-select-sm"
                    value={ledgerFedId}
                    onChange={(e) => setLedgerFedId(e.target.value)}
                  >
                    <option value="">All Federations</option>
                    {activeStats.mints.map((m) => (
                      <option key={m.fedId} value={m.fedId}>
                        {hostFromUrl(m.url)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {tipsLoading && !ledgerData ? (
              <div className="nostr-empty muted">Loading tip ledger…</div>
            ) : ledgerData && ledgerData.items.length > 0 ? (
              <div className="nostr-table-wrap">
                <table className="nostr-ledger-table">
                  <thead>
                    <tr>
                      <th>TIME</th>
                      <th>SENDER → RECIPIENT</th>
                      <th className="num">AMOUNT</th>
                      <th>MINT</th>
                      <th>VERIFICATION</th>
                      <th>PROOF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerData.items.map((tip: NostrTipLedgerItemDTO) => {
                      const isExpanded = expandedTipId === tip.eventId;
                      return (
                        <React.Fragment key={tip.eventId}>
                          <tr>
                            <td className="mono tabular" title={formatExactTimestamp(tip.createdAt)}>
                              {formatRelativeTime(tip.createdAt)}
                            </td>
                            <td>
                              <div className="nostr-ledger-parties">
                                <a
                                  href={profilePath(tip.senderPubkey)}
                                  className="author-link"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    onNavigate(profilePath(tip.senderPubkey));
                                  }}
                                >
                                  {displayLabel(tip.senderPubkey, ledgerData.profiles)}
                                </a>
                                <span className="muted">→</span>
                                <a
                                  href={profilePath(tip.recipientPubkey)}
                                  className="author-link"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    onNavigate(profilePath(tip.recipientPubkey));
                                  }}
                                >
                                  {displayLabel(tip.recipientPubkey, ledgerData.profiles)}
                                </a>
                              </div>
                              {tip.message && (
                                <div className="muted" style={{ fontSize: '0.8rem', marginTop: '0.15rem' }}>
                                  “{tip.message.slice(0, 100)}”
                                </div>
                              )}
                              {tip.targetExcerpt && (
                                <div className="muted" style={{ fontSize: '0.78rem', marginTop: '0.15rem' }}>
                                  On: “{tip.targetExcerpt.slice(0, 110)}”
                                </div>
                              )}
                              {tip.targetEventId && (
                                <a
                                  href={`/nostr/thread/${tip.targetEventId}`}
                                  className="mono-micro"
                                  style={{ color: 'var(--rust)' }}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    onNavigate(`/nostr/thread/${tip.targetEventId}`);
                                  }}
                                >
                                  ON NOTE {tip.targetEventId.slice(0, 8)}… →
                                </a>
                              )}
                            </td>
                            <td className="num mono tabular">
                              <strong style={{ color: 'var(--rust)' }}>
                                {formatXslFromGrains(
                                  tip.verifiedGrains > 0
                                    ? tip.verifiedGrains
                                    : tip.decodedAmountGrains,
                                )}{' '}
                                {SCRUPLE_SYMBOL}
                              </strong>
                              <div className="mono-micro muted">
                                {formatGrains(tip.decodedAmountGrains)}
                              </div>
                            </td>
                            <td className="mono-micro">{hostFromUrl(tip.fedUrl)}</td>
                            <td>
                              <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                                <span
                                  className={`badge ${
                                    tip.status === 'verified'
                                      ? 'badge-olive'
                                      : tip.status === 'pending_config'
                                        ? 'badge-gold'
                                        : 'badge-rust'
                                  }`}
                                >
                                  {tip.status.toUpperCase()}
                                </span>
                                {tip.saltVerified && (
                                  <span className="badge badge-olive">SALT ✓</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-subtle btn-sm"
                                onClick={() =>
                                  setExpandedTipId(isExpanded ? null : tip.eventId)
                                }
                              >
                                {isExpanded ? 'HIDE' : `CM (${tip.notes.length})`}
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="nostr-proof-row">
                              <td colSpan={6}>
                                <div className="nostr-proof-box mono">
                                  <div>
                                    EVENT: {tip.eventId} · RELAY SEEN:{' '}
                                    {tip.relaySeen ?? 'client-ingest'} · FED_ID: {tip.fedId}
                                  </div>
                                  {tip.notes.map((n) => (
                                    <div key={n.cm} className="nostr-proof-note">
                                      <span>
                                        cm={shortHex(n.cm, 14, 10)} · tree={n.treeId} leaf=
                                        {n.leafIndex} · amount={formatGrains(n.amountGrains)} ·
                                        locktime={n.locktime} · receiver_pk=
                                        {shortHex(n.receiverPk, 10, 6)} ·{' '}
                                        {n.countedInStats ? 'COUNTED ✓' : 'UNCOUNTED'}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="nostr-empty muted">No tips in this filter window.</div>
            )}
          </section>
        </div>
      )}

      {/* ============================================================
          TAB 5: SMART INBOX RELAYS & HEALTH MONITOR
         ============================================================ */}
      {tab === 'relays' && (
        <div className="nostr-section-stack">
          {relaysData && (
            <section className="nostr-kpi-grid">
              <div className="nostr-kpi-card">
                <span className="mono-micro muted">MONITORED RELAYS</span>
                <div className="nostr-kpi-value mono tabular">
                  {formatCount(relaysData.summary.totalRelays)}
                </div>
                <div className="nostr-kpi-sub mono-micro muted">
                  {relaysData.summary.liveConnectedRelays} persistent live ·{' '}
                  {relaysData.summary.seedRelays} seed · {relaysData.summary.searchRelays} NIP-50
                </div>
              </div>
              <div className="nostr-kpi-card">
                <span className="mono-micro muted">USER INBOX RELAYS</span>
                <div className="nostr-kpi-value mono tabular">
                  {formatCount(relaysData.summary.inboxRelays)}
                </div>
                <div className="nostr-kpi-sub mono-micro muted">
                  Covering {formatCount(relaysData.summary.tipEnabledUsersCovered)} tip-enabled
                  pubkeys
                </div>
              </div>
              <div className="nostr-kpi-card">
                <span className="mono-micro muted">LOCAL SQLITE MEMORY</span>
                <div className="nostr-kpi-value mono tabular">
                  {formatCount(relaysData.summary.totalEventsStored)}
                </div>
                <div className="nostr-kpi-sub mono-micro muted">
                  Verified events cached with per-relay since cursors
                </div>
              </div>
              <div className="nostr-kpi-card">
                <span className="mono-micro muted">LAST SWEEP / COOLDOWN</span>
                <div className="nostr-kpi-value mono tabular">
                  {relaysData.summary.lastSweepAt
                    ? formatRelativeTime(relaysData.summary.lastSweepAt)
                    : 'Running…'}
                </div>
                <div className="nostr-kpi-sub mono-micro muted">
                  {relaysData.summary.cooldownRelays} relays in backoff cooldown
                </div>
              </div>
            </section>
          )}

          {/* Add custom relay */}
          <section className="nostr-panel">
            <div className="nostr-panel-body nostr-lookup-bar">
              <div>
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                  ADD COMMUNITY OR PERSONAL RELAY
                </span>
                <p className="muted" style={{ fontSize: '0.88rem', marginTop: '0.2rem' }}>
                  Inbox relays from <span className="mono">kind:10022</span> and NIP-65{' '}
                  <span className="mono">kind:10002</span> are discovered automatically. You can
                  also register any public <span className="mono">wss://</span> relay manually.
                </p>
              </div>
              <form className="nostr-lookup-form" onSubmit={(e) => void handleAddRelay(e)}>
                <input
                  type="url"
                  className="input"
                  value={newRelayUrl}
                  onChange={(e) => setNewRelayUrl(e.target.value)}
                  placeholder="wss://relay.example.com"
                />
                <button type="submit" className="btn btn-sm" disabled={!newRelayUrl.trim()}>
                  ADD RELAY
                </button>
              </form>
            </div>
            {addRelayMsg && (
              <div className="mono-micro" style={{ padding: '0 1.15rem 0.9rem', color: 'var(--olive)' }}>
                {addRelayMsg}
              </div>
            )}
          </section>

          <section className="nostr-panel">
            <div className="nostr-panel-head">
              <h3 className="nostr-h3">Relay Registry &amp; Persistent Cursors</h3>
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={() => void loadRelays()}
              >
                ↻ REFRESH TABLE
              </button>
            </div>

            {relaysLoading && !relaysData ? (
              <div className="nostr-empty muted">Loading relay telemetry…</div>
            ) : relaysData && relaysData.relays.length > 0 ? (
              <div className="nostr-table-wrap">
                <table className="nostr-ledger-table">
                  <thead>
                    <tr>
                      <th>RELAY URL</th>
                      <th>ROLES</th>
                      <th className="num">INBOX USERS</th>
                      <th className="num">EVENTS</th>
                      <th className="num">LATENCY</th>
                      <th>STATUS / CURSOR</th>
                    </tr>
                  </thead>
                  <tbody>
                    {relaysData.relays.map((r) => (
                      <tr key={r.url}>
                        <td className="mono" style={{ fontWeight: 500 }}>
                          {r.url}
                          {r.lastError && (
                            <div className="mono-micro" style={{ color: 'var(--rust)', marginTop: '0.15rem' }}>
                              {r.lastError}
                            </div>
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap' }}>
                            {r.roles.map((role) => (
                              <span
                                key={role}
                                className={`badge ${
                                  role === 'inbox'
                                    ? 'badge-olive'
                                    : role === 'seed'
                                      ? 'badge-neutral'
                                      : 'badge-gold'
                                }`}
                              >
                                {role.toUpperCase()}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="num mono tabular">{formatCount(r.inboxUserCount)}</td>
                        <td className="num mono tabular">{formatCount(r.eventsReceived)}</td>
                        <td className="num mono tabular">
                          {r.avgLatencyMs !== null ? `${r.avgLatencyMs} ms` : '—'}
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                            <span
                              className={`status-dot ${
                                r.isLiveConnected
                                  ? 'status-dot-olive'
                                  : r.status === 'cooldown'
                                    ? 'status-dot-rust'
                                    : 'status-dot-gold'
                              }`}
                            />
                            <span className="mono-micro">
                              {r.isLiveConnected
                                ? 'LIVE'
                                : r.status === 'cooldown'
                                  ? `COOLDOWN (${r.failCount}x)`
                                  : r.lastSyncAt
                                    ? `SYNCED ${formatRelativeTime(r.lastSyncAt)}`
                                    : 'PENDING'}
                            </span>
                          </div>
                          {r.cursors.length > 0 && (
                            <div className="mono-micro muted" style={{ marginTop: '0.15rem' }}>
                              {r.cursors
                                .map(
                                  (c) =>
                                    `${c.streamKey}${c.backfillComplete ? ' ✓' : ''}`,
                                )
                                .join(' · ')}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="nostr-empty muted">No relays tracked yet.</div>
            )}
          </section>
        </div>
      )}

      <ImageLightbox
        url={lightbox?.url ?? null}
        alt={lightbox?.alt}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
};
