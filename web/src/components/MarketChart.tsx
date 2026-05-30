import { useEffect, useRef, useState } from 'react';
import {
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
  CrosshairMode,
  LineType,
  LineStyle,
} from 'lightweight-charts';
import { useStore, computeMids } from '../store';
import { fmtCents, fmtDuration } from '../format';

// Local-time formatter — matches PnlChart.
const LOCAL_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour:   '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function formatLocal(time: Time): string {
  return typeof time === 'number'
    ? LOCAL_TIME_FMT.format(new Date(time * 1000))
    : '';
}

/**
 * Live countdown overlay anchored above the chart's x-axis. Shows the current
 * local time and the remaining duration until the active market window closes.
 * Re-renders once per second; uses the browser wall clock the same way
 * MarketPanel's countdown does (no server-time correction — Polymarket's UI
 * works off the same source).
 */
function CountdownOverlay() {
  const endTs = useStore(s => s.market?.endTs ?? 0);
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const tick = () => setNow(Date.now() / 1000);
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, []);
  if (endTs === 0) return null;
  const remaining = endTs - now;
  const remainingColor =
    remaining > 60 ? 'text-green-400' :
    remaining > 20 ? 'text-yellow-400' :
                     'text-red-400';
  const nowStr = new Date(now * 1000).toLocaleTimeString(undefined, { hour12: false });
  return (
    <div className="absolute bottom-7 right-3 text-[11px] font-mono tabular-nums
                    bg-bg/70 backdrop-blur-sm border border-border/60 rounded
                    px-2 py-0.5 pointer-events-none">
      <span className="text-text-dim">now </span>
      <span>{nowStr}</span>
      <span className="text-text-dim mx-1.5">·</span>
      <span className="text-text-dim">close in </span>
      <span className={remainingColor}>{fmtDuration(remaining)}</span>
    </div>
  );
}

function MarketChartHeader() {
  const orderbook = useStore(s => s.orderbook);
  // Reuse the store's robust mid logic so the header value matches what the
  // chart line plots (one-sided books and complement-fallback included).
  const { upMid, downMid } = computeMids({
    up_buy:    orderbook.upBuy,
    up_sell:   orderbook.upSell,
    down_buy:  orderbook.downBuy,
    down_sell: orderbook.downSell,
  });
  return (
    <div className="flex items-baseline gap-4 px-2 pb-2">
      <span className="text-text-dim text-xs uppercase tracking-wide">Share Prices</span>
      <span className="text-sm">
        <span className="text-green-500 font-semibold">UP </span>
        <span className="tabular-nums text-green-500">{upMid > 0 ? fmtCents(upMid) : '—'}</span>
        <span className="text-text-dim text-xs ml-1">
          ({fmtCents(orderbook.upSell)}/{fmtCents(orderbook.upBuy)})
        </span>
      </span>
      <span className="text-sm">
        <span className="text-red-500 font-semibold">DOWN </span>
        <span className="tabular-nums text-red-500">{downMid > 0 ? fmtCents(downMid) : '—'}</span>
        <span className="text-text-dim text-xs ml-1">
          ({fmtCents(orderbook.downSell)}/{fmtCents(orderbook.downBuy)})
        </span>
      </span>
    </div>
  );
}

function MarketChartCanvas() {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef     = useRef<IChartApi | null>(null);
  const upSeriesRef  = useRef<ISeriesApi<'Line'> | null>(null);
  const downSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const lastDataRef  = useRef<readonly [number, number, number][]>([]);

  const marketHistory   = useStore(s => s.marketHistory);
  const marketRotations = useStore(s => s.marketRotations);
  const tradeEvents     = useStore(s => s.tradeEvents);

  // Create chart once on mount.
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      layout: { background: { color: '#0a0a0a' }, textColor: '#888' },
      grid:   { horzLines: { color: '#1a1a1a' }, vertLines: { color: '#1a1a1a' } },
      rightPriceScale: {
        borderVisible: false,
        // autoScale is on so the price scale fits both series' actual data.
        // The autoscaleInfoProvider on upSeries below pins the union to 0..1.
        autoScale: true,
        scaleMargins: { top: 0.05, bottom: 0.05 },
      },
      timeScale: {
        borderVisible:     false,
        timeVisible:       true,
        secondsVisible:    true,
        barSpacing:        10,
        rightOffset:       2,
        tickMarkFormatter: (t: Time) => formatLocal(t),
      },
      localization: {
        timeFormatter:  (t: Time) => formatLocal(t),
        priceFormatter: (p: number) => fmtCents(p),
      },
      crosshair:    { mode: CrosshairMode.Normal },
      handleScroll: true,
      handleScale:  { mouseWheel: true, pinch: true, axisPressedMouseMove: false, axisDoubleClickReset: true },
    });

    const upSeries = chart.addLineSeries({
      lineType:  LineType.Curved,
      lineWidth: 2,
      color:     '#22c55e',
      priceLineVisible: true,
      lastValueVisible: true,
      title:     'UP',
    });
    const downSeries = chart.addLineSeries({
      lineType:  LineType.Curved,
      lineWidth: 2,
      color:     '#ef4444',
      priceLineVisible: true,
      lastValueVisible: true,
      title:     'DOWN',
    });

    // Pin price scale to 0..1 (full share-price range, autoscale off above).
    upSeries.applyOptions({
      autoscaleInfoProvider: () => ({
        priceRange: { minValue: 0, maxValue: 1 },
      }),
    });

    // 50¢ reference line (the natural mid for two-outcome markets).
    upSeries.createPriceLine({
      price: 0.5,
      color: '#444',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: '50¢',
    });

    chartRef.current    = chart;
    upSeriesRef.current = upSeries;
    downSeriesRef.current = downSeries;

    let resizeRaf = 0;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (!e) return;
      const w = Math.floor(e.contentRect.width);
      const h = Math.floor(e.contentRect.height);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        chart.applyOptions({ width: w, height: h });
      });
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      chart.remove();
      chartRef.current    = null;
      upSeriesRef.current = null;
      downSeriesRef.current = null;
      lastDataRef.current = [];
    };
  }, []);

  // Combined markers — rotations + per-trade buy/sell markers, partitioned
  // onto the UP and DOWN series by `trade.side`. lightweight-charts replaces
  // all markers on a series each call, so the union must be rebuilt together.
  useEffect(() => {
    const upSeries   = upSeriesRef.current;
    const downSeries = downSeriesRef.current;
    if (!upSeries || !downSeries) return;

    const upMarkers:   SeriesMarker<UTCTimestamp>[] = [];
    const downMarkers: SeriesMarker<UTCTimestamp>[] = [];

    // Rotation dividers go on the UP line (arbitrary but consistent), shown
    // above-bar with a small ↻ glyph.
    for (const t of marketRotations) {
      upMarkers.push({
        time:     Math.floor(t) as UTCTimestamp,
        position: 'aboveBar',
        color:    '#fbbf24',
        shape:    'arrowDown',
        text:     '↻',
      });
    }

    // Trade markers: buys = green arrowUp below the line; sells = red arrowDown
    // above the line. Settlement payouts ($1 winner / $0 loser) carry the
    // 'resolution' label — they pin at the chart top/bottom respectively.
    for (const e of tradeEvents) {
      const target = e.side === 'up' ? upMarkers : downMarkers;
      target.push({
        time:     Math.floor(e.ts) as UTCTimestamp,
        position: e.kind === 'buy' ? 'belowBar' : 'aboveBar',
        color:    e.kind === 'buy' ? '#22c55e' : '#ef4444',
        shape:    e.kind === 'buy' ? 'arrowUp' : 'arrowDown',
        text:     `${e.kind === 'buy' ? 'B' : 'S'} ${e.label} ${(e.price * 100).toFixed(0)}¢`,
      });
    }

    // lightweight-charts requires markers in strictly ascending time order.
    // Rotation markers and trade markers can interleave (a trade earlier in
    // a window vs a rotation later), so sort before applying.
    upMarkers.sort((a, b)   => (a.time as number) - (b.time as number));
    downMarkers.sort((a, b) => (a.time as number) - (b.time as number));
    upSeries.setMarkers(upMarkers);
    downSeries.setMarkers(downMarkers);
  }, [marketRotations, tradeEvents]);

  // Push market history to the series. Append-detect for single-tick updates;
  // collapse same-second points (last wins) on full redraw.
  useEffect(() => {
    const upSeries   = upSeriesRef.current;
    const downSeries = downSeriesRef.current;
    if (!upSeries || !downSeries) return;

    const prev = lastDataRef.current;
    const cur  = marketHistory;

    const isAppend =
      prev.length >= 1 &&
      cur.length  >= 2 &&
      cur.length - prev.length === 1 &&
      cur[cur.length - 2] === prev[prev.length - 1];

    if (isAppend) {
      const [t, up, down] = cur[cur.length - 1];
      const sec = Math.floor(t) as UTCTimestamp;
      upSeries.update({ time: sec, value: up });
      downSeries.update({ time: sec, value: down });
    } else {
      const upPoints:   { time: UTCTimestamp; value: number }[] = [];
      const downPoints: { time: UTCTimestamp; value: number }[] = [];
      for (const [t, up, down] of cur) {
        const sec = Math.floor(t) as UTCTimestamp;
        const lastU = upPoints[upPoints.length - 1];
        const lastD = downPoints[downPoints.length - 1];
        if (lastU && lastU.time === sec) {
          lastU.value = up;
          lastD!.value = down;
        } else {
          upPoints.push({ time: sec, value: up });
          downPoints.push({ time: sec, value: down });
        }
      }
      upSeries.setData(upPoints);
      downSeries.setData(downPoints);
    }

    lastDataRef.current = cur;
  }, [marketHistory]);

  return <div ref={containerRef} className="w-full h-full" />;
}

export default function MarketChart() {
  return (
    <div className="flex flex-col h-full">
      <MarketChartHeader />
      <div className="flex-1 min-h-0 relative">
        <MarketChartCanvas />
        <CountdownOverlay />
      </div>
    </div>
  );
}
