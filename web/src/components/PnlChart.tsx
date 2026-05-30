import { useEffect, useRef } from 'react';
import {
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
  CrosshairMode,
  LineType,
} from 'lightweight-charts';
import { useStore } from '../store';
import { fmtUSD } from '../format';

// Local-time formatter — omits timeZone so the browser's locale is used.
const LOCAL_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour:     '2-digit',
  minute:   '2-digit',
  second:   '2-digit',
  hour12:   false,
});

function formatLocal(time: Time): string {
  return typeof time === 'number'
    ? LOCAL_TIME_FMT.format(new Date(time * 1000))
    : '';
}

function PnlChartHeader() {
  const strategy = useStore(s => s.strategy);
  const isReal = strategy.mode === 'real';
  const pnl     = isReal ? strategy.realRealizedPnl  : strategy.paperRealizedPnl;
  const balance = isReal ? strategy.realBalance       : strategy.paperBalance;
  const sign = pnl >= 0 ? '+' : '';
  const color = pnl >= 0 ? 'text-green-500' : 'text-red-500';
  return (
    <div className="flex items-baseline gap-3 px-2 pb-2">
      <span className="text-text-dim text-xs uppercase tracking-wide">Realized PnL</span>
      <span className={`text-2xl font-semibold tabular-nums ${color}`}>
        {sign}{fmtUSD(pnl)}
      </span>
      <span className="text-text-dim text-sm">
        Bal {fmtUSD(balance)}
      </span>
    </div>
  );
}

function PnlChartCanvas() {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef     = useRef<IChartApi | null>(null);
  const seriesRef    = useRef<ISeriesApi<'Baseline'> | null>(null);
  // Tracks the last pnlHistory we rendered, so we can detect "one new point
  // appended" and update incrementally instead of redrawing everything.
  const lastDataRef  = useRef<readonly [number, number][]>([]);

  const pnlHistory = useStore(s => s.pnlHistory);

  // Create the chart once on mount; persists across market rotations so the
  // PnL line stays continuous.
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      layout: { background: { color: '#0a0a0a' }, textColor: '#888' },
      grid:   { horzLines: { color: '#1a1a1a' }, vertLines: { color: '#1a1a1a' } },
      rightPriceScale: { borderVisible: false, autoScale: true },
      timeScale: {
        borderVisible:     false,
        timeVisible:       true,
        secondsVisible:    true,
        barSpacing:        18,
        rightOffset:       2,
        tickMarkFormatter: (t: Time) => formatLocal(t),
      },
      localization: {
        timeFormatter: (t: Time) => formatLocal(t),
      },
      crosshair:       { mode: CrosshairMode.Normal },
      handleScroll:    true,
      handleScale:     { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
    });
    const series = chart.addBaselineSeries({
      baseValue:        { type: 'price', price: 0 },
      lineType:         LineType.Curved,
      lineWidth:        2,
      topLineColor:     '#22c55e',
      topFillColor1:    'rgba(34, 197, 94, 0.24)',
      topFillColor2:    'rgba(34, 197, 94, 0)',
      bottomLineColor:  '#ef4444',
      bottomFillColor1: 'rgba(239, 68, 68, 0)',
      bottomFillColor2: 'rgba(239, 68, 68, 0.24)',
      priceLineVisible: true,
      lastValueVisible: true,
    });
    chartRef.current  = chart;
    seriesRef.current = series;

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
      chartRef.current  = null;
      seriesRef.current = null;
      lastDataRef.current = [];
    };
  }, []);

  // Push pnl history to the series. Same append-detection optimization as
  // PriceChart: detect single-point appends and call series.update() rather
  // than series.setData() on every change.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const prev = lastDataRef.current;
    const cur  = pnlHistory;

    const isAppend =
      prev.length >= 1 &&
      cur.length  >= 2 &&
      cur.length - prev.length === 1 &&
      cur[cur.length - 2] === prev[prev.length - 1];

    // Collapse same-second points (last wins) — strategy events can fire
    // multiple times per second when emergency-exit loops; lightweight-charts
    // requires strictly ascending unique timestamps.
    const points: { time: UTCTimestamp; value: number }[] = [];
    for (const [t, p] of cur) {
      const sec = Math.floor(t) as UTCTimestamp;
      const last = points[points.length - 1];
      if (last && last.time === sec) {
        last.value = p;
      } else {
        points.push({ time: sec, value: p });
      }
    }

    if (isAppend) {
      const [t, p] = cur[cur.length - 1];
      series.update({ time: Math.floor(t) as UTCTimestamp, value: p });
    } else {
      series.setData(points);
    }

    // Per-trade markers: each point after the first represents one (or more,
    // if collapsed) realized trade(s). Marker value = cumulative_now − cumulative_prev.
    // Positive trades get a green up-arrow above the line; negative trades a red
    // down-arrow below. Skip the seed point and any zero-delta entries.
    const markers: SeriesMarker<UTCTimestamp>[] = [];
    for (let i = 1; i < points.length; i++) {
      const delta = points[i].value - points[i - 1].value;
      if (delta === 0) continue;
      const sign = delta >= 0 ? '+' : '−';
      const abs  = Math.abs(delta).toFixed(2);
      markers.push({
        time:     points[i].time,
        position: delta >= 0 ? 'aboveBar' : 'belowBar',
        color:    delta >= 0 ? '#22c55e' : '#ef4444',
        shape:    delta >= 0 ? 'arrowUp' : 'arrowDown',
        text:     `${sign}$${abs}`,
      });
    }
    series.setMarkers(markers);

    lastDataRef.current = cur;
  }, [pnlHistory]);

  return <div ref={containerRef} className="w-full h-full" />;
}

export default function PnlChart() {
  return (
    <div className="flex flex-col h-[99%]">
      <PnlChartHeader />
      <div className="flex-1 min-h-0">
        <PnlChartCanvas />
      </div>
    </div>
  );
}
