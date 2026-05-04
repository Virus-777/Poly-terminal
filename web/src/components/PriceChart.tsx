import { useEffect, useRef } from 'react';
import {
  createChart,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type Time,
  type UTCTimestamp,
  LineStyle,
  CrosshairMode,
  LineType,
} from 'lightweight-charts';
import { useStore } from '../store';
import { fmtUSD, fmtChange } from '../format';

const ET_TIME_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone:    'America/New_York',
  hour:        '2-digit',
  minute:      '2-digit',
  second:      '2-digit',
  hour12:      false,
});

function formatET(time: Time): string {
  return typeof time === 'number'
    ? ET_TIME_FMT.format(new Date(time * 1000))
    : '';
}

function PriceChartHeader() {
  const target = useStore(s => s.target);
  const btc    = useStore(s => s.btc);
  const change = fmtChange(btc.price - btc.prev);
  const vsTarget =
    btc.price > 0 && target > 0 ? fmtChange(btc.price - target) : null;
  return (
    <div className="flex items-baseline gap-3 px-2 pb-2">
      <span className="text-text-dim text-xs uppercase tracking-wide">Price To Beat</span>
      <span className="text-2xl font-semibold tabular-nums">
        {target > 0 ? fmtUSD(target) : '—'}
      </span>
      {vsTarget && (
        <span className={`text-sm tabular-nums ${vsTarget.sign === 'up' ? 'text-green-500' : 'text-red-500'}`}>
          Δ {vsTarget.text}
        </span>
      )}
      {btc.price > 0 && (
        <span className={`text-sm tabular-nums ${change.sign === 'up' ? 'text-green-500' : 'text-red-500'}`}>
          {change.sign === 'up' ? '▲' : '▼'} {change.text}
        </span>
      )}
    </div>
  );
}

function ChartCanvas() {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef     = useRef<IChartApi | null>(null);
  const seriesRef    = useRef<ISeriesApi<'Area'> | null>(null);
  const targetLineRef = useRef<IPriceLine | null>(null);
  // Tracks the last spotHistory we rendered, so we can detect "one new tick
  // appended" and update incrementally instead of redrawing everything.
  const lastDataRef  = useRef<readonly [number, number][]>([]);

  const spotHistory = useStore(s => s.spotHistory);
  const target      = useStore(s => s.target);

  // Create the chart once on mount; persists across market rotations so the
  // price line stays continuous. The backend keeps spot_history through
  // rotations and the target line is updated by its own effect below.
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
        rightOffset:       6,
        tickMarkFormatter: (t: Time) => formatET(t),
      },
      localization: {
        timeFormatter: (t: Time) => formatET(t),
      },
      crosshair:       { mode: CrosshairMode.Normal },
      handleScroll:    false,
      handleScale:     false,
    });
    const series = chart.addAreaSeries({
      lineType:          LineType.Curved,
      lineColor:         '#f5a623',
      lineWidth:         2,
      topColor:          'rgba(245, 166, 35, 0.18)',
      bottomColor:       'rgba(245, 166, 35, 0)',
      priceLineVisible:  false,
      lastValueVisible:  false,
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
      targetLineRef.current = null;
      lastDataRef.current = [];
    };
  }, []);  // create once; do NOT remount on slug change (continuous line)

  // Push spot history to the series. lightweight-charts requires strictly
  // ascending unique timestamps; Pyth ticks can arrive sub-second, so
  // collapse same-second points (last wins). For smooth realtime updates,
  // detect single-tick appends and call series.update() instead of redrawing
  // the whole dataset with setData().
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;

    const prev = lastDataRef.current;
    const cur  = spotHistory;

    // Append-only detection: cur ends with one new tick relative to prev,
    // possibly with the oldest point trimmed. Inner tuple references are
    // preserved by the store's immutable updates, so identity comparison works.
    const isAppend =
      prev.length >= 1 &&
      cur.length  >= 2 &&
      cur.length - prev.length <= 1 &&
      cur[cur.length - 2] === prev[prev.length - 1];

    if (isAppend) {
      const [t, p] = cur[cur.length - 1];
      // series.update() either updates the last bar (same time) or appends.
      series.update({ time: Math.floor(t) as UTCTimestamp, value: p });
    } else {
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
      series.setData(points);
    }

    lastDataRef.current = cur;
  }, [spotHistory]);

  // Maintain the dashed target priceLine.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    if (targetLineRef.current) {
      series.removePriceLine(targetLineRef.current);
      targetLineRef.current = null;
    }
    if (target > 0) {
      targetLineRef.current = series.createPriceLine({
        price:            target,
        color:            '#f5a623',
        lineWidth:        1,
        lineStyle:        LineStyle.Dashed,
        axisLabelVisible: true,
        title:            'Target',
      });
    }
  }, [target]);

  return <div ref={containerRef} className="w-full h-full" />;
}

export default function PriceChart() {
  return (
    <div className="flex flex-col h-full">
      <PriceChartHeader />
      <div className="flex-1 min-h-0">
        <ChartCanvas />
      </div>
    </div>
  );
}
