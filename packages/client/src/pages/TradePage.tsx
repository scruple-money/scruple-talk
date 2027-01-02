import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BTC_RAILS,
  calcSatsTotal,
  formatXslFromGrains,
  SCRUPLE_RAILS,
  SCRUPLE_SYMBOL,
  type BtcRail,
  type OrderSide,
  type ScrupleRail,
  type TradeOrder,
} from '@scruple-talk/shared';
import { Avatar } from '../components/Avatar';
import { AuthorName, ProfileLink } from '../components/AuthorName';
import { CommunityAdBanner } from '../components/CommunityAdBanner';
import { RelayAccessDeclined } from '../components/RelayAccessDeclined';
import { ChainIcon, TraderBadge } from '../components/TraderBadge';
import {
  formatBtcFromSats,
  formatRailLabel,
  TradeOrderModal,
} from '../components/TradeOrderModal';
import { TradeMarketChart } from '../components/TradeMarketChart';
import { TradeWorkbenchModal } from '../components/TradeWorkbenchModal';
import { formatCount, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import type { ActiveTrade } from '../lib/trade-crypto';
import type { VerifiedTradeRecord } from '../lib/trade-reputation';
import { useAuth } from '../state/AuthContext';
import { useRelay } from '../state/RelayContext';
import { useTrade } from '../state/TradeContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

interface TradePageProps {
  initialOrderId?: string;
  initialTradeId?: string;
  initialTab?: 'book' | 'my-trades' | 'recent';
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

const OrderMakerCell: React.FC<{
  pubkey: string;
  onNavigate: (path: string) => void;
}> = ({ pubkey, onNavigate }) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  return (
    <div className="topic-author-cell">
      <ProfileLink
        pubkey={pubkey}
        onNavigate={onNavigate}
        className="avatar-link"
        title={`View ${name}'s profile`}
      >
        <Avatar pubkey={pubkey} profile={profile} size={28} />
      </ProfileLink>
      <div style={{ minWidth: 0 }}>
        <div className="author-name">
          <AuthorName
            pubkey={pubkey}
            profile={profile}
            showCount={false}
            onNavigate={onNavigate}
          />
        </div>
        <div style={{ marginTop: '0.16rem' }}>
          <TraderBadge pubkey={pubkey} compact />
        </div>
      </div>
    </div>
  );
};

const MyTradeRow: React.FC<{
  trade: ActiveTrade;
  onOpen: (tradeId: string) => void;
  onNavigate: (path: string) => void;
}> = ({ trade, onOpen, onNavigate }) => {
  const peerProfile = useProfile(trade.counterpartyPubkey);
  const peerName = getDisplayName(trade.counterpartyPubkey, peerProfile);
  const iAmBuyingXsl =
    (trade.side === 'sell' && trade.role === 'taker') ||
    (trade.side === 'buy' && trade.role === 'maker');

  return (
    <div
      className={`my-trade-card ${trade.needsMyAction ? 'needs-action' : ''}`}
      data-testid="my-trade-row"
      onClick={() => onOpen(trade.tradeId)}
    >
      <div className="my-trade-left">
        <div className="my-trade-top">
          <span className={`trade-side-badge ${iAmBuyingXsl ? 'trade-side-buy' : 'trade-side-sell'}`}>
            {iAmBuyingXsl ? `BUYING ${SCRUPLE_SYMBOL}` : `SELLING ${SCRUPLE_SYMBOL}`}
          </span>
          <span className="badge badge-neutral">{trade.role.toUpperCase()}</span>
          <span
            className={`badge ${
              trade.status === 'completed'
                ? 'badge-olive'
                : trade.status === 'declined' || trade.status === 'cancelled'
                  ? 'badge-neutral'
                  : trade.needsMyAction
                    ? 'badge-rust'
                    : 'badge-gold'
            }`}
          >
            {trade.status.replace(/_/g, ' ').toUpperCase()}
          </span>
          {trade.needsMyAction && trade.actionReason && (
            <span className="badge badge-rust">
              <span className="status-dot status-dot-rust status-dot-pulse" />
              {trade.actionReason.toUpperCase()}
            </span>
          )}
          {trade.chainVerified && (
            <span className="badge badge-olive">
              <ChainIcon size={11} /> CHAIN-VERIFIED
            </span>
          )}
        </div>

        <div className="my-trade-amounts">
          {formatXslFromGrains(trade.grains)}{' '}
          <span className="glyph">{SCRUPLE_SYMBOL}</span>{' '}
          <span className="muted" style={{ fontWeight: 400 }}>
            @ {formatCount(trade.satsPerXsl)} sats/{SCRUPLE_SYMBOL}
          </span>{' '}
          · {formatCount(trade.satsTotal)} sats
        </div>

        <div className="my-trade-sub">
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}
            onClick={(e) => e.stopPropagation()}
          >
            <span>COUNTERPARTY:</span>
            <Avatar pubkey={trade.counterpartyPubkey} profile={peerProfile} size={18} />
            <AuthorName
              pubkey={trade.counterpartyPubkey}
              profile={peerProfile}
              showCount={false}
              onNavigate={onNavigate}
            />
            <span title={peerName}>
              <TraderBadge pubkey={trade.counterpartyPubkey} compact />
            </span>
          </span>
          <span>·</span>
          <span>
            {formatRailLabel(trade.xslRail)} ⇄ {formatRailLabel(trade.btcRail)}
          </span>
          <span>·</span>
          <time title={formatExactTimestamp(trade.updatedAt)}>
            {formatRelativeTime(trade.updatedAt)}
          </time>
        </div>
      </div>

      <div className="my-trade-right">
        <button
          type="button"
          className={`btn btn-sm ${trade.needsMyAction ? '' : 'btn-subtle'}`}
          onClick={(e) => {
            e.stopPropagation();
            onOpen(trade.tradeId);
          }}
        >
          OPEN WORKBENCH →
        </button>
      </div>
    </div>
  );
};

const RecentTradeRow: React.FC<{
  record: VerifiedTradeRecord;
  onNavigate: (path: string) => void;
}> = ({ record, onNavigate }) => {
  const profA = useProfile(record.pubkeys[0]);
  const profB = useProfile(record.pubkeys[1]);

  return (
    <tr data-testid="recent-trade-row">
      <td className="mono tabular" style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
        <time title={formatExactTimestamp(record.completedAt)}>
          {formatRelativeTime(record.completedAt)}
        </time>
      </td>
      <td>
        <div className="trade-price-primary">
          {formatCount(record.satsPerXsl)}{' '}
          <span className="muted" style={{ fontSize: '0.7rem', fontWeight: 500 }}>
            sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
          </span>
        </div>
      </td>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <Avatar pubkey={record.pubkeys[0]} profile={profA} size={22} />
            <AuthorName
              pubkey={record.pubkeys[0]}
              profile={profA}
              showCount={false}
              onNavigate={onNavigate}
            />
          </span>
          <span className="mono-micro muted">⇄</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <Avatar pubkey={record.pubkeys[1]} profile={profB} size={22} />
            <AuthorName
              pubkey={record.pubkeys[1]}
              profile={profB}
              showCount={false}
              onNavigate={onNavigate}
            />
          </span>
        </div>
      </td>
      <td className="num">
        {record.chainVerified ? (
          <span
            className="badge badge-olive"
            title={`Chain-verified Scruple L1 settlement (${record.chainConfirmations} conf)`}
          >
            <ChainIcon size={11} /> CHAIN-VERIFIED
          </span>
        ) : (
          <span className="badge badge-neutral">✓ MUTUALLY VERIFIED</span>
        )}
      </td>
    </tr>
  );
};

const RecentTradeMobileCard: React.FC<{
  record: VerifiedTradeRecord;
  onNavigate: (path: string) => void;
}> = ({ record, onNavigate }) => {
  const profA = useProfile(record.pubkeys[0]);
  const profB = useProfile(record.pubkeys[1]);

  return (
    <div className="mobile-row-card" data-testid="recent-trade-mobile-card">
      <div className="mobile-trade-head">
        <div className="trade-price-primary">
          {formatCount(record.satsPerXsl)}{' '}
          <span className="muted" style={{ fontSize: '0.7rem', fontWeight: 500 }}>
            sats/<span className="glyph">{SCRUPLE_SYMBOL}</span>
          </span>
        </div>
        {record.chainVerified ? (
          <span
            className="badge badge-olive"
            title={`Chain-verified Scruple L1 settlement (${record.chainConfirmations} conf)`}
          >
            <ChainIcon size={11} /> CHAIN-VERIFIED
          </span>
        ) : (
          <span className="badge badge-neutral">✓ MUTUALLY VERIFIED</span>
        )}
      </div>

      <div className="mobile-trade-peers">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
          <Avatar pubkey={record.pubkeys[0]} profile={profA} size={22} />
          <AuthorName
            pubkey={record.pubkeys[0]}
            profile={profA}
            showCount={false}
            onNavigate={onNavigate}
          />
        </span>
        <span className="mono-micro muted">⇄</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
          <Avatar pubkey={record.pubkeys[1]} profile={profB} size={22} />
          <AuthorName
            pubkey={record.pubkeys[1]}
            profile={profB}
            showCount={false}
            onNavigate={onNavigate}
          />
        </span>
      </div>

      <div className="mobile-row-stats">
        <time title={formatExactTimestamp(record.completedAt)}>
          {formatRelativeTime(record.completedAt)}
        </time>
      </div>
    </div>
  );
};

export const TradePage: React.FC<TradePageProps> = ({
  initialOrderId,
  initialTradeId,
  initialTab,
  onNavigate,
  onOpenAuth,
}) => {
  const { pubkey } = useAuth();
  const { isWhitelistedConnected } = useRelay();
  const {
    openOrders,
    myOrders,
    ordersById,
    activeTrades,
    actionNeededCount,
    verifiedTradesTape,
    marketSummary,
    loading,
    decrypting,
    decryptError,
    retryDecrypt,
  } = useTrade();

  const [tab, setTab] = useState<'book' | 'my-trades' | 'recent'>(() =>
    initialTradeId ? 'my-trades' : (initialTab ?? 'book'),
  );
  const [sideFilter, setSideFilter] = useState<'all' | OrderSide>('all');
  const [btcRailFilter, setBtcRailFilter] = useState<'all' | BtcRail>('all');
  const [xslRailFilter, setXslRailFilter] = useState<'all' | ScrupleRail>('all');
  const [showMyNonOpen, setShowMyNonOpen] = useState(false);

  // Modals
  const [orderModalOpen, setOrderModalOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState<TradeOrder | null>(null);
  const [workbenchOrder, setWorkbenchOrder] = useState<TradeOrder | null>(null);
  const [workbenchTradeId, setWorkbenchTradeId] = useState<string | null>(
    initialTradeId ?? null,
  );

  // Sync tab / deep links when route params change
  const handledOrderParamRef = useRef<string | null>(null);
  useEffect(() => {
    if (initialTradeId) {
      setTab('my-trades');
      setWorkbenchTradeId(initialTradeId);
      setWorkbenchOrder(null);
    } else if (initialTab) {
      setTab(initialTab);
    }
  }, [initialTradeId, initialTab]);

  useEffect(() => {
    if (!initialOrderId || handledOrderParamRef.current === initialOrderId) return;
    const found = ordersById.get(initialOrderId);
    if (!found) return;
    handledOrderParamRef.current = initialOrderId;
    if (found.pubkey === pubkey) {
      setEditingOrder(found);
      setOrderModalOpen(true);
    } else if (found.status === 'open') {
      setWorkbenchOrder(found);
      setWorkbenchTradeId(null);
    }
  }, [initialOrderId, ordersById, pubkey]);

  // Hydrate all visible trader profiles
  const visiblePubkeys = useMemo(() => {
    const set = new Set<string>();
    for (const o of openOrders) set.add(o.pubkey);
    for (const t of activeTrades) set.add(t.counterpartyPubkey);
    for (const r of verifiedTradesTape) {
      set.add(r.pubkeys[0]);
      set.add(r.pubkeys[1]);
    }
    return Array.from(set);
  }, [openOrders, activeTrades, verifiedTradesTape]);
  useHydrateProfiles(visiblePubkeys);

  const displayedOrders = useMemo(() => {
    const base = showMyNonOpen
      ? [
          ...openOrders,
          ...myOrders.filter((o) => o.status !== 'open'),
        ]
      : [...openOrders];

    const filtered = base.filter((o) => {
      if (sideFilter !== 'all' && o.side !== sideFilter) return false;
      if (btcRailFilter !== 'all' && !o.btcRails.includes(btcRailFilter)) return false;
      if (xslRailFilter !== 'all' && !o.xslRails.includes(xslRailFilter)) return false;
      return true;
    });

    // Sort: open before non-open, then best price (sells lowest ask first, buys highest bid first)
    filtered.sort((a, b) => {
      const aOpen = a.status === 'open' ? 0 : 1;
      const bOpen = b.status === 'open' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      if (sideFilter === 'buy') return b.satsPerXsl - a.satsPerXsl || b.createdAt - a.createdAt;
      if (sideFilter === 'sell') return a.satsPerXsl - b.satsPerXsl || b.createdAt - a.createdAt;
      return b.createdAt - a.createdAt;
    });
    return filtered;
  }, [openOrders, myOrders, showMyNonOpen, sideFilter, btcRailFilter, xslRailFilter]);

  const myNonOpenCount = useMemo(
    () => myOrders.filter((o) => o.status !== 'open').length,
    [myOrders],
  );

  const depthOrders = useMemo(() => {
    if (btcRailFilter === 'all' && xslRailFilter === 'all') return openOrders;
    return openOrders.filter((o) => {
      if (btcRailFilter !== 'all' && !o.btcRails.includes(btcRailFilter)) return false;
      if (xslRailFilter !== 'all' && !o.xslRails.includes(xslRailFilter)) return false;
      return true;
    });
  }, [openOrders, btcRailFilter, xslRailFilter]);

  const activeRailFilterLabel = useMemo(() => {
    const parts: string[] = [];
    if (btcRailFilter !== 'all') parts.push(formatRailLabel(btcRailFilter));
    if (xslRailFilter !== 'all') parts.push(formatRailLabel(xslRailFilter));
    return parts.length > 0 ? parts.join(' + ') : null;
  }, [btcRailFilter, xslRailFilter]);

  if (!isWhitelistedConnected) {
    return (
      <div className="container page-section">
        <RelayAccessDeclined
          resourceLabel="the Scruple P2P Orderbook"
          onOpenAuth={onOpenAuth}
          onNavigate={onNavigate}
        />
      </div>
    );
  }

  const openCreateOrder = () => {
    setEditingOrder(null);
    setOrderModalOpen(true);
  };

  const openEditOrder = (order: TradeOrder) => {
    setEditingOrder(order);
    setOrderModalOpen(true);
  };

  const openTakeOrder = (order: TradeOrder) => {
    setWorkbenchTradeId(null);
    setWorkbenchOrder(order);
  };

  const openExistingTrade = (id: string) => {
    setWorkbenchOrder(null);
    setWorkbenchTradeId(id);
  };

  const closeWorkbench = () => {
    setWorkbenchOrder(null);
    setWorkbenchTradeId(null);
  };

  return (
    <div className="container page-section trade-page">
      <div className="category-head">
        <div>
          <div className="eyebrow" style={{ marginBottom: '0.5rem' }}>
            EXCLUSIVE RELAY · ZERO-DM P2P EXCHANGE
          </div>
          <h1 className="category-h1">
            Scruple <span className="glyph">{SCRUPLE_SYMBOL}</span> <em>orderbook</em>
          </h1>
          <p className="category-desc">
            Peer-to-peer Bitcoin ⇄ Scruple listings settled privately via NIP-44 guided workbench
            steps, live 0-conf dsproof checks, and mutually signed receipts.
          </p>
        </div>

        <div className="page-head-right">
          <CommunityAdBanner onNavigate={onNavigate} />
          <div className="trade-head-actions">
            <span className="badge badge-olive">
              <span className="status-dot status-dot-olive" /> NIP-44 PRIVATE WORKBENCH
            </span>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="post-order-btn"
              onClick={openCreateOrder}
            >
              POST ORDER +
            </button>
          </div>
        </div>
      </div>

      {/* Market Ledger Strip — Strictly NO volume! */}
      <section
        className="trade-ledger-strip"
        data-testid="market-ledger-strip"
        aria-label="Market ledger overview"
      >
        <div className="trade-ledger-cell">
          <div className="trade-ledger-label">BEST BID</div>
          <div className="trade-ledger-val mono-num bid">
            {marketSummary.bestBidSatsPerXsl !== null
              ? formatCount(marketSummary.bestBidSatsPerXsl)
              : '—'}
          </div>
          <div className="trade-ledger-sub">
            sats / <span className="glyph">{SCRUPLE_SYMBOL}</span> · {marketSummary.openBuyCount}{' '}
            BUY
          </div>
        </div>

        <div className="trade-ledger-cell">
          <div className="trade-ledger-label">BEST ASK</div>
          <div className="trade-ledger-val mono-num ask">
            {marketSummary.bestAskSatsPerXsl !== null
              ? formatCount(marketSummary.bestAskSatsPerXsl)
              : '—'}
          </div>
          <div className="trade-ledger-sub">
            sats / <span className="glyph">{SCRUPLE_SYMBOL}</span> · {marketSummary.openSellCount}{' '}
            SELL
          </div>
        </div>

        <div className="trade-ledger-cell">
          <div className="trade-ledger-label">LAST VERIFIED RATE</div>
          <div className="trade-ledger-val mono-num">
            {marketSummary.lastTradeSatsPerXsl !== null
              ? formatCount(marketSummary.lastTradeSatsPerXsl)
              : '—'}
          </div>
          <div className="trade-ledger-sub">
            sats / <span className="glyph">{SCRUPLE_SYMBOL}</span>
          </div>
        </div>

        <div className="trade-ledger-cell">
          <div className="trade-ledger-label">OPEN ORDERS</div>
          <div className="trade-ledger-val">{formatCount(marketSummary.openOrdersCount)}</div>
          <div className="trade-ledger-sub">ACTIVE LISTINGS</div>
        </div>

        <div className="trade-ledger-cell">
          <div className="trade-ledger-label">7D VERIFIED TRADES</div>
          <div className="trade-ledger-val">{formatCount(marketSummary.verifiedTrades7dCount)}</div>
          <div className="trade-ledger-sub">MUTUAL RECEIPTS</div>
        </div>
      </section>

      {/* Price History & Orderbook Depth Charts */}
      <TradeMarketChart
        openOrders={depthOrders}
        verifiedTrades={verifiedTradesTape}
        marketSummary={marketSummary}
        activeRailFilterLabel={activeRailFilterLabel}
      />

      {/* Main Tabbed Panel */}
      <div className="panel-elevated">
        <div className="toolbar-bar">
          <div className="seg-tabs" role="tablist" aria-label="Trade views">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'book'}
              className={`seg-tab ${tab === 'book' ? 'active' : ''}`}
              data-testid="trade-tab-book"
              onClick={() => setTab('book')}
            >
              ORDER BOOK
              <span className="trade-tab-count">{formatCount(openOrders.length)}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'my-trades'}
              className={`seg-tab ${tab === 'my-trades' ? 'active' : ''}`}
              data-testid="trade-tab-my-trades"
              onClick={() => setTab('my-trades')}
            >
              MY TRADES
              <span className={`trade-tab-count ${actionNeededCount > 0 ? 'alert' : ''}`}>
                {actionNeededCount > 0
                  ? `${actionNeededCount} ACTION`
                  : formatCount(activeTrades.length)}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recent'}
              className={`seg-tab ${tab === 'recent' ? 'active' : ''}`}
              data-testid="trade-tab-recent"
              onClick={() => setTab('recent')}
            >
              RECENT TRADES
              <span className="trade-tab-count">{formatCount(verifiedTradesTape.length)}</span>
            </button>
          </div>

          {decrypting && (
            <span className="badge badge-gold" style={{ marginRight: '0.85rem' }}>
              <span className="status-dot status-dot-gold status-dot-pulse" /> DECRYPTING STEPS…
            </span>
          )}
        </div>

        {/* ============================================================
            TAB 1: ORDER BOOK
           ============================================================ */}
        {tab === 'book' && (
          <>
            <div className="trade-filter-bar">
              <div className="trade-filter-group">
                <span className="trade-filter-label">SIDE:</span>
                <button
                  type="button"
                  className={`trade-filter-pill ${sideFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setSideFilter('all')}
                >
                  ALL
                </button>
                <button
                  type="button"
                  className={`trade-filter-pill ${sideFilter === 'buy' ? 'active-buy' : ''}`}
                  onClick={() => setSideFilter('buy')}
                >
                  BUY <span className="glyph">{SCRUPLE_SYMBOL}</span>
                </button>
                <button
                  type="button"
                  className={`trade-filter-pill ${sideFilter === 'sell' ? 'active-sell' : ''}`}
                  onClick={() => setSideFilter('sell')}
                >
                  SELL <span className="glyph">{SCRUPLE_SYMBOL}</span>
                </button>
              </div>

              <div className="trade-filter-group">
                <span className="trade-filter-label">RAILS:</span>
                {BTC_RAILS.map((rail) => (
                  <button
                    key={rail}
                    type="button"
                    className={`trade-filter-pill ${btcRailFilter === rail ? 'active' : ''}`}
                    onClick={() =>
                      setBtcRailFilter((prev) => (prev === rail ? 'all' : rail))
                    }
                  >
                    {formatRailLabel(rail)}
                  </button>
                ))}
                {SCRUPLE_RAILS.map((rail) => (
                  <button
                    key={rail}
                    type="button"
                    className={`trade-filter-pill ${xslRailFilter === rail ? 'active' : ''}`}
                    onClick={() =>
                      setXslRailFilter((prev) => (prev === rail ? 'all' : rail))
                    }
                  >
                    {formatRailLabel(rail)}
                  </button>
                ))}
                {myNonOpenCount > 0 && (
                  <button
                    type="button"
                    className={`trade-filter-pill ${showMyNonOpen ? 'active' : ''}`}
                    onClick={() => setShowMyNonOpen((v) => !v)}
                  >
                    MY PAUSED/CLOSED ({myNonOpenCount})
                  </button>
                )}
              </div>
            </div>

            {loading && displayedOrders.length === 0 ? (
              <div style={{ padding: '2.5rem', textAlign: 'center' }}>
                <span className="mono-label muted">SYNCING ORDERBOOK FROM EXCLUSIVE RELAY…</span>
              </div>
            ) : displayedOrders.length === 0 ? (
              <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
                <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1.1rem' }}>
                  No matching orders on the ledger yet. Post the first listing to establish a market.
                </p>
                <button type="button" className="btn btn-sm" onClick={openCreateOrder}>
                  POST FIRST ORDER +
                </button>
              </div>
            ) : (
              <>
                <div className="desktop-table-wrap">
                  <table className="ledger-table" data-testid="orderbook-table">
                    <thead>
                      <tr>
                        <th style={{ width: '10%' }}>SIDE</th>
                        <th style={{ width: '16%' }}>PRICE (SATS / {SCRUPLE_SYMBOL})</th>
                        <th style={{ width: '15%' }}>RANGE ({SCRUPLE_SYMBOL})</th>
                        <th style={{ width: '16%' }}>TOTAL (SATS / BTC)</th>
                        <th style={{ width: '15%' }}>RAILS</th>
                        <th style={{ width: '18%' }}>MAKER</th>
                        <th className="num" style={{ width: '10%' }}>
                          ACTION
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedOrders.map((order) => {
                        const isMine = order.pubkey === pubkey;
                        const minSats = calcSatsTotal(order.minGrains, order.satsPerXsl);
                        const maxSats = calcSatsTotal(order.maxGrains, order.satsPerXsl);
                        const isSingleAmount = order.minGrains === order.maxGrains;

                        return (
                          <tr
                            key={`${order.pubkey}:${order.orderId}`}
                            className={order.status !== 'open' ? 'trade-row-paused' : ''}
                            data-testid="orderbook-row"
                          >
                            <td>
                              <span
                                className={`trade-side-badge ${
                                  order.side === 'buy' ? 'trade-side-buy' : 'trade-side-sell'
                                }`}
                              >
                                {order.side === 'buy'
                                  ? `BUY ${SCRUPLE_SYMBOL}`
                                  : `SELL ${SCRUPLE_SYMBOL}`}
                              </span>
                              {order.status !== 'open' && (
                                <div style={{ marginTop: '0.28rem' }}>
                                  <span className="badge badge-neutral">
                                    {order.status.toUpperCase()}
                                  </span>
                                </div>
                              )}
                            </td>

                            <td>
                              <div className="trade-price-primary">
                                {formatCount(order.satsPerXsl)}
                              </div>
                              <div className="trade-price-sub">
                                {formatBtcFromSats(order.satsPerXsl)} /{' '}
                                <span className="glyph">{SCRUPLE_SYMBOL}</span>
                              </div>
                            </td>

                            <td className="mono tabular">
                              <div style={{ fontWeight: 600, color: 'var(--ink)' }}>
                                {isSingleAmount
                                  ? formatXslFromGrains(order.minGrains)
                                  : `${formatXslFromGrains(order.minGrains)}–${formatXslFromGrains(
                                      order.maxGrains,
                                    )}`}{' '}
                                <span className="glyph">{SCRUPLE_SYMBOL}</span>
                              </div>
                              {order.notes && (
                                <div className="trade-order-terms" title={order.notes}>
                                  {order.notes}
                                </div>
                              )}
                            </td>

                            <td className="mono tabular">
                              <div style={{ fontSize: '0.82rem', color: 'var(--ink)' }}>
                                {isSingleAmount
                                  ? `${formatCount(minSats)} sats`
                                  : `${formatCount(minSats)}–${formatCount(maxSats)} sats`}
                              </div>
                              <div className="trade-price-sub">
                                {isSingleAmount
                                  ? formatBtcFromSats(minSats)
                                  : `${formatBtcFromSats(minSats)} – ${formatBtcFromSats(maxSats)}`}
                              </div>
                            </td>

                            <td>
                              <div className="trade-rail-list">
                                {order.btcRails.map((r) => (
                                  <span key={r} className="trade-rail-chip btc">
                                    {formatRailLabel(r)}
                                  </span>
                                ))}
                                {order.xslRails.map((r) => (
                                  <span key={r} className="trade-rail-chip xsl">
                                    {formatRailLabel(r)}
                                  </span>
                                ))}
                              </div>
                            </td>

                            <td>
                              <OrderMakerCell pubkey={order.pubkey} onNavigate={onNavigate} />
                            </td>

                            <td className="num">
                              <div className="trade-row-actions">
                                {isMine ? (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-subtle"
                                    onClick={() => openEditOrder(order)}
                                  >
                                    EDIT / MANAGE
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => openTakeOrder(order)}
                                  >
                                    TAKE / OFFER →
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Orderbook Cards */}
                <div className="cat-mobile-list">
                  {displayedOrders.map((order) => {
                    const isMine = order.pubkey === pubkey;
                    const minSats = calcSatsTotal(order.minGrains, order.satsPerXsl);
                    const maxSats = calcSatsTotal(order.maxGrains, order.satsPerXsl);
                    return (
                      <div key={`${order.pubkey}:${order.orderId}`} className="mobile-row-card">
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.5rem',
                            marginBottom: '0.55rem',
                          }}
                        >
                          <span
                            className={`trade-side-badge ${
                              order.side === 'buy' ? 'trade-side-buy' : 'trade-side-sell'
                            }`}
                          >
                            {order.side === 'buy'
                              ? `BUY ${SCRUPLE_SYMBOL}`
                              : `SELL ${SCRUPLE_SYMBOL}`}
                          </span>
                          <span className="trade-price-primary">
                            {formatCount(order.satsPerXsl)} sats/{SCRUPLE_SYMBOL}
                          </span>
                        </div>

                        <div className="mono tabular" style={{ fontSize: '0.84rem', marginBottom: '0.45rem' }}>
                          {formatXslFromGrains(order.minGrains)}–
                          {formatXslFromGrains(order.maxGrains)}{' '}
                          <span className="glyph">{SCRUPLE_SYMBOL}</span> ·{' '}
                          {formatCount(minSats)}–{formatCount(maxSats)} sats
                        </div>

                        <div className="trade-rail-list" style={{ marginBottom: '0.55rem' }}>
                          {order.btcRails.map((r) => (
                            <span key={r} className="trade-rail-chip btc">
                              {formatRailLabel(r)}
                            </span>
                          ))}
                          {order.xslRails.map((r) => (
                            <span key={r} className="trade-rail-chip xsl">
                              {formatRailLabel(r)}
                            </span>
                          ))}
                        </div>

                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.6rem',
                            flexWrap: 'wrap',
                          }}
                        >
                          <OrderMakerCell pubkey={order.pubkey} onNavigate={onNavigate} />
                          {isMine ? (
                            <button
                              type="button"
                              className="btn btn-xs btn-subtle"
                              onClick={() => openEditOrder(order)}
                            >
                              EDIT / MANAGE
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => openTakeOrder(order)}
                            >
                              TAKE / OFFER →
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}

        {/* ============================================================
            TAB 2: MY TRADES (PRIVATE WORKBENCH LIST)
           ============================================================ */}
        {tab === 'my-trades' && (
          <div>
            {decryptError && (
              <div
                className="callout"
                role="alert"
                style={{
                  margin: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                }}
              >
                <span>{decryptError}</span>
                <button
                  type="button"
                  className="btn btn-xs btn-subtle"
                  onClick={retryDecrypt}
                >
                  RETRY DECRYPT ↻
                </button>
              </div>
            )}

            {activeTrades.length === 0 ? (
              <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
                <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)', marginBottom: '1rem' }}>
                  No private trades yet. Take an order from the Order Book or post your own listing
                  to begin.
                </p>
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={() => setTab('book')}
                >
                  BROWSE ORDER BOOK →
                </button>
              </div>
            ) : (
              <div className="my-trades-list" data-testid="my-trades-list">
                {activeTrades.map((trade) => (
                  <MyTradeRow
                    key={trade.tradeId}
                    trade={trade}
                    onOpen={openExistingTrade}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* ============================================================
            TAB 3: RECENT TRADES (PUBLIC TAPE — STRICTLY NO AMOUNTS!)
           ============================================================ */}
        {tab === 'recent' && (
          <div>
            {verifiedTradesTape.length === 0 ? (
              <div style={{ padding: '2.75rem 1.5rem', textAlign: 'center' }}>
                <p style={{ fontSize: '1.05rem', color: 'var(--ink-2)' }}>
                  No mutually verified trades recorded on the ledger yet.
                </p>
              </div>
            ) : (
              <>
                <div className="desktop-table-wrap">
                  <table className="ledger-table" data-testid="recent-trades-table">
                    <thead>
                      <tr>
                        <th style={{ width: '18%' }}>TIMESTAMP</th>
                        <th style={{ width: '24%' }}>RATE (SATS / {SCRUPLE_SYMBOL})</th>
                        <th style={{ width: '38%' }}>PARTICIPANTS</th>
                        <th className="num" style={{ width: '20%' }}>
                          VERIFICATION
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {verifiedTradesTape.map((record) => (
                        <RecentTradeRow
                          key={record.tradeId}
                          record={record}
                          onNavigate={onNavigate}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="cat-mobile-list" data-testid="recent-trades-mobile-list">
                  {verifiedTradesTape.map((record) => (
                    <RecentTradeMobileCard
                      key={record.tradeId}
                      record={record}
                      onNavigate={onNavigate}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Create / Edit Order Modal */}
      <TradeOrderModal
        open={orderModalOpen}
        editingOrder={editingOrder}
        onClose={() => {
          setOrderModalOpen(false);
          setEditingOrder(null);
        }}
      />

      {/* Zero-DM Private Trade Workbench Modal */}
      <TradeWorkbenchModal
        open={workbenchOrder !== null || workbenchTradeId !== null}
        order={workbenchOrder}
        tradeId={workbenchTradeId}
        onClose={closeWorkbench}
        onNavigate={onNavigate}
        onTradeStarted={(newTradeId) => {
          setWorkbenchOrder(null);
          setWorkbenchTradeId(newTradeId);
          setTab('my-trades');
        }}
      />
    </div>
  );
};
