import React, { useMemo, useState } from 'react';
import {
  formatGrains,
  formatXslFromGrains,
  SCRUPLE_SYMBOL,
  type NostrTimeBucketDTO,
} from '@scruple-talk/shared';

interface NostrTipChartProps {
  buckets: readonly NostrTimeBucketDTO[];
  bucketSize: 'hour' | 'day';
  height?: number;
}

function formatBucketLabel(ts: number, bucketSize: 'hour' | 'day'): string {
  const d = new Date(ts * 1000);
  if (bucketSize === 'hour') {
    return d.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true });
  }
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatBucketFull(ts: number, bucketSize: 'hour' | 'day'): string {
  const d = new Date(ts * 1000);
  if (bucketSize === 'hour') {
    return d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  return d.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatCompactGrainsAxis(grains: number): string {
  if (grains >= 100_000_000) {
    return `${(grains / 100_000_000).toFixed(2)} ${SCRUPLE_SYMBOL}`;
  }
  if (grains >= 1_000_000) {
    return `${(grains / 1_000_000).toFixed(1)}M`;
  }
  if (grains >= 1_000) {
    return `${(grains / 1_000).toFixed(0)}k`;
  }
  return String(grains);
}

/**
 * Archival-ledger SVG bar & salt-attribution chart for verified Scruple Tip volume.
 */
export const NostrTipChart: React.FC<NostrTipChartProps> = ({
  buckets,
  bucketSize,
  height = 230,
}) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const width = 760;
  const padLeft = 58;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const { maxGrains, bars, yTicks, xTickIndices } = useMemo(() => {
    const max = Math.max(1, ...buckets.map((b) => b.verifiedGrains));
    const count = Math.max(1, buckets.length);
    const slotW = plotW / count;
    const barW = Math.max(2, Math.min(28, slotW * 0.72));

    const computedBars = buckets.map((b, idx) => {
      const x = padLeft + idx * slotW + (slotW - barW) / 2;
      const h = b.verifiedGrains > 0 ? Math.max(2, (b.verifiedGrains / max) * plotH) : 0;
      const saltH =
        b.saltAttributedGrains > 0
          ? Math.min(h, Math.max(2, (b.saltAttributedGrains / max) * plotH))
          : 0;
      return {
        idx,
        bucket: b,
        x,
        slotX: padLeft + idx * slotW,
        slotW,
        barW,
        y: padTop + plotH - h,
        h,
        saltY: padTop + plotH - saltH,
        saltH,
      };
    });

    const ticks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      y: padTop + plotH - frac * plotH,
      value: Math.round(max * frac),
    }));

    const desiredXTicks = Math.min(6, count);
    const xIndices: number[] = [];
    if (count === 1) {
      xIndices.push(0);
    } else {
      for (let i = 0; i < desiredXTicks; i += 1) {
        const idx = Math.round((i / (desiredXTicks - 1)) * (count - 1));
        if (!xIndices.includes(idx)) xIndices.push(idx);
      }
    }

    return { maxGrains: max, bars: computedBars, yTicks: ticks, xTickIndices: xIndices };
  }, [buckets, plotH, plotW]);

  const hasData = buckets.some((b) => b.verifiedGrains > 0);
  const hovered = hoveredIdx !== null ? bars[hoveredIdx] ?? null : null;

  return (
    <div className="nostr-chart-wrap" data-testid="nostr-tip-chart">
      <div className="nostr-chart-legend">
        <span className="nostr-chart-legend-item">
          <span className="nostr-swatch nostr-swatch-rust" />
          <span className="mono-micro">SALT-ATTRIBUTED VOLUME</span>
        </span>
        <span className="nostr-chart-legend-item">
          <span className="nostr-swatch nostr-swatch-gold" />
          <span className="mono-micro">VERIFIED P2PK VOLUME</span>
        </span>
        {hovered ? (
          <span className="nostr-chart-readout mono tabular">
            <strong>{formatBucketFull(hovered.bucket.bucketTs, bucketSize)}</strong>
            {' · '}
            <span style={{ color: 'var(--rust)' }}>
              {formatXslFromGrains(hovered.bucket.verifiedGrains)} {SCRUPLE_SYMBOL}
            </span>{' '}
            ({formatGrains(hovered.bucket.verifiedGrains)}) · {hovered.bucket.tipCount}{' '}
            {hovered.bucket.tipCount === 1 ? 'tip' : 'tips'}
          </span>
        ) : (
          <span className="nostr-chart-readout mono-micro muted">
            {hasData
              ? `PEAK BUCKET: ${formatXslFromGrains(maxGrains)} ${SCRUPLE_SYMBOL} · HOVER BAR TO INSPECT`
              : 'NO VERIFIED TIPS RECORDED IN THIS PERIOD YET'}
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="nostr-chart-svg"
        role="img"
        aria-label="Verified Scruple Tip volume over time"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        {/* Horizontal ledger grid lines */}
        {yTicks.map((t, i) => (
          <g key={i}>
            <line
              x1={padLeft}
              x2={width - padRight}
              y1={t.y}
              y2={t.y}
              className={i === 0 ? 'nostr-chart-axis' : 'nostr-chart-grid'}
            />
            <text
              x={padLeft - 8}
              y={t.y + 3}
              textAnchor="end"
              className="nostr-chart-tick"
            >
              {hasData ? formatCompactGrainsAxis(t.value) : i === 0 ? '0' : ''}
            </text>
          </g>
        ))}

        {/* Bars */}
        {bars.map((b) => {
          const isHovered = hoveredIdx === b.idx;
          return (
            <g
              key={b.bucket.bucketTs}
              onMouseEnter={() => setHoveredIdx(b.idx)}
              style={{ cursor: 'pointer' }}
            >
              {/* Full-column hover hit zone */}
              <rect
                x={b.slotX}
                y={padTop}
                width={b.slotW}
                height={plotH}
                fill={isHovered ? 'var(--rust-soft)' : 'transparent'}
              />
              {b.h > 0 && (
                <>
                  <rect
                    x={b.x}
                    y={b.y}
                    width={b.barW}
                    height={b.h}
                    className="nostr-bar-verified"
                    opacity={isHovered ? 1 : 0.85}
                  />
                  {b.saltH > 0 && (
                    <rect
                      x={b.x}
                      y={b.saltY}
                      width={b.barW}
                      height={b.saltH}
                      className="nostr-bar-salt"
                      opacity={isHovered ? 1 : 0.92}
                    />
                  )}
                </>
              )}
            </g>
          );
        })}

        {/* X-axis tick labels */}
        {xTickIndices.map((idx) => {
          const b = bars[idx];
          if (!b) return null;
          return (
            <text
              key={idx}
              x={b.x + b.barW / 2}
              y={height - 8}
              textAnchor="middle"
              className="nostr-chart-tick"
            >
              {formatBucketLabel(b.bucket.bucketTs, bucketSize)}
            </text>
          );
        })}
      </svg>
    </div>
  );
};
