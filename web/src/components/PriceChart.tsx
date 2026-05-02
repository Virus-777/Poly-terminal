import { useEffect, useRef } from 'react';
import {
  createChart,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type UTCTimestamp,
  LineStyle,
  CrosshairMode,
  LineType,
} from 'lightweight-charts';
import { useStore } from '../store';
import { fmtUSD, fmtChange } from '../format';

function PriceChartHeader() {
  const target = useStore(s => s.target);
  const btc    = useStore(s => s.btc);
  const change = fmtChange(btc.price - btc.prev);
  return (
    <div className="flex items-baseline gap-3 px-2 pb-2">
      <span className="text-text-dim text-xs uppercase tracking-wide">Price To Beat</span>
      <span className="text-2xl font-semibold tabular-nums">
        {target > 0 ? fmtUSD(target) : '—'}
      </span>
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

  const spotHistory = useStore(s => s.spotHistory);
  const target      = useStore(s => s.target);
  const slug        = useStore(s => s.market?.slug ?? '');

  // Create / re-create the chart whenever the market window rotates.
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      layout: { background: { color: '#0a0a0a' }, textColor: '#888' },
      grid:   { horzLines: { color: '#1a1a1a' }, vertLines: { color: '#1a1a1a' } },
      rightPriceScale: { borderVisible: false },
      timeScale:       { borderVisible: false, timeVisible: true, secondsVisible: false },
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
    };
  }, [slug]);  // remount on slug change so axis ranges reset cleanly

  // Push spot history to the series.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    series.setData(spotHistory.map(([t, p]) => ({
      time: Math.floor(t) as UTCTimestamp,
      value: p,
    })));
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
