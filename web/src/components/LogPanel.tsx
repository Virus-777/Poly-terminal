import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import type { LogEntry, TradeEvent } from '../store';

type Filter = 'logs' | 'trades' | 'all';

interface DisplayItem {
  ts:    number;
  text:  string;
  color: string;
}

const SOURCE_COLOR: Record<string, string> = {
  pyth: 'text-cyan-400',
  poly: 'text-pink-400',
  auto: 'text-yellow-400',
  clob: 'text-blue-400',
  market: 'text-green-400',
  chainlink: 'text-purple-400',
  preflight: 'text-orange',
  approve: 'text-orange',
  engine: 'text-text-dim',
};

function logColor(l: LogEntry): string {
  if (l.level === 'error') return 'text-red-500';
  if (l.level === 'warn')  return 'text-yellow-500';
  return SOURCE_COLOR[l.source] ?? 'text-text-dim';
}

function fmtClock(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString();
}

function logToItem(l: LogEntry): DisplayItem {
  return {
    ts:    l.ts,
    text:  `[${fmtClock(l.ts)}]  ${l.source.padStart(9)}  ${l.msg}`,
    color: logColor(l),
  };
}

function tradeToItem(t: TradeEvent): DisplayItem {
  const arrow = t.action === 'buy' ? '▶' : '◀';
  const sign  = t.status === 'failed' ? '✗'
              : t.status === 'confirmed' ? '✓' : '…';
  const reason = t.reason ? ` [${t.reason}]` : '';
  const tail = t.status === 'failed' && t.error
    ? ` — ${t.error.slice(0, 80)}`
    : '';
  const color = t.status === 'failed' ? 'text-red-500'
              : t.status === 'confirmed' ? 'text-green-500'
              : 'text-yellow-400';
  return {
    ts:    t.ts,
    text:  `[${fmtClock(t.ts)}]  trade   ${arrow} ${sign} ${t.action.toUpperCase()} ${t.direction}${reason} @ ${t.price.toFixed(3)} size=${t.size.toFixed(2)} (${t.status})${tail}`,
    color,
  };
}

export default function LogPanel() {
  const logs   = useStore(s => s.logs);
  const trades = useStore(s => s.trades);
  const [filter, setFilter] = useState<Filter>('logs');
  const [stickToBottom, setStickToBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Compose the display list based on the filter.
  let items: DisplayItem[] = [];
  if (filter === 'logs')       items = logs.map(logToItem);
  else if (filter === 'trades') items = trades.map(tradeToItem);
  else {
    items = [
      ...logs.map(logToItem),
      ...trades.map(tradeToItem),
    ].sort((a, b) => a.ts - b.ts);
  }

  useEffect(() => {
    if (!stickToBottom) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, stickToBottom]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    setStickToBottom(atBottom);
  }

  // Keyboard shortcut: 'L' toggles filter cycle (logs → trades → all → logs)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key.toLowerCase() === 'l') {
        setFilter(f => f === 'logs' ? 'trades' : f === 'trades' ? 'all' : 'logs');
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="text-xs h-full flex flex-col">
      <div className="flex items-center gap-2 mb-2">
        <span className="font-bold uppercase tracking-wide text-text-dim">Log</span>
        <div className="flex gap-1">
          {(['logs', 'trades', 'all'] as Filter[]).map(f => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`px-2 py-0.5 rounded border text-xs ${
                filter === f
                  ? 'border-orange text-orange bg-orange/10'
                  : 'border-border text-text-dim hover:bg-bg-elev'
              }`}
            >
              {f}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="flex-1 overflow-y-auto font-mono space-y-0.5"
      >
        {items.map((it, i) => (
          <div key={i} className={`whitespace-pre-wrap ${it.color}`}>{it.text}</div>
        ))}
      </div>
    </div>
  );
}
