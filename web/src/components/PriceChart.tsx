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

// Refresh the dashed target priceLine. When the target lies outside the
// chart's visible price range, the line is clamped to the top/bottom edge
// of the pane (with an arrow in the title and a red color so the operator
// knows the actual target is out of view). When the target is in range,
// the line is drawn at the target with the default styling.
function refreshTargetLine(
  chart: IChartApi | null,
  series: ISeriesApi<'Area'> | null,
  lineRef: { current: IPriceLine | null },
  target: number,
): void {
  if (!chart || !series) return;
  if (lineRef.current) {
    series.removePriceLine(lineRef.current);
    lineRef.current = null;
  }
  if (target <= 0) return;

  // Map y=0 (top of chart container) and y=paneHeight (bottom of price
  // pane, just above the time axis) back to prices to recover the visible
  // price range. Subtracting the time-scale height keeps the bottom probe
  // inside the price pane.
  const totalHeight = chart.chartElement()?.clientHeight ?? 0;
  const tsHeight    = chart.timeScale().height();
  const paneHeight  = Math.max(1, totalHeight - tsHeight);
  const pTop = series.coordinateToPrice(0);
  const pBot = series.coordinateToPrice(paneHeight);

  let drawPrice = target;
  let title     = 'Target';
  let color     = '#c4c4c4';

  if (pTop !== null && pBot !== null) {
    const visibleHigh = Math.max(Number(pTop), Number(pBot));
    const visibleLow  = Math.min(Number(pTop), Number(pBot));
    if (target > visibleHigh) {
      drawPrice = visibleHigh;
      title     = 'Target ↑';
      color     = '#ef4444';
    } else if (target < visibleLow) {
      drawPrice = visibleLow;
      title     = 'Target ↓';
      color     = '#ef4444';
    }
  }

  lineRef.current = series.createPriceLine({
    price:            drawPrice,
    color,
    lineWidth:        1,
    lineStyle:        LineStyle.Dashed,
    axisLabelVisible: true,
    title,
  });
}

function PriceChartHeader() {
  const target = useStore(s => s.target);
  const btc    = useStore(s => s.btc);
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
  // Latest target value, accessible from the ResizeObserver closure (which
  // is created once on mount and would otherwise see only the initial value).
  const targetRef   = useRef(target);
  useEffect(() => { targetRef.current = target; }, [target]);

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
        rightOffset:       2,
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
      priceLineVisible:  true,
      lastValueVisible:  true,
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
        // Resizing changes the visible price range — re-clamp the target line.
        refreshTargetLine(chart, series, targetLineRef, targetRef.current);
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
  // ascending unique timestamps; Binance trade prints can arrive sub-second, so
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

  // Maintain the dashed target priceLine. Re-runs on every data tick so the
  // line stays clamped to the visible range as autoscale shifts it. Declared
  // after the data-push effect so React runs it second within a tick.
  useEffect(() => {
    refreshTargetLine(chartRef.current, seriesRef.current, targetLineRef, target);
  }, [spotHistory, target]);

  return <div ref={containerRef} className="w-full h-full" />;
}

export default function PriceChart() {
  return (
    <div className="flex flex-col h-[99%]">
      <PriceChartHeader />
      <div className="flex-1 min-h-0">
        <ChartCanvas />
      </div>
    </div>
  );
}
