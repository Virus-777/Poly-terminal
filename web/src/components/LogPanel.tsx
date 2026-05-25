import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import type { LogEntry } from '../store';

interface DisplayItem {
  ts:    number;
  text:  string;
  color: string;
}

const SOURCE_COLOR: Record<string, string> = {
  binance: 'text-cyan-400',
  poly: 'text-pink-400',
  clob: 'text-blue-400',
  market: 'text-green-400',
  chainlink: 'text-purple-400',
  preflight: 'text-orange',
  strategy: 'text-yellow-300',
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

export default function LogPanel() {
  const logs = useStore(s => s.logs);
  const [stickToBottom, setStickToBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const items: DisplayItem[] = logs.map(logToItem);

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

  return (
    <div className="text-xs h-full flex flex-col">
      <div className="flex items-center gap-2 mb-2">
        <span className="font-bold uppercase tracking-wide text-text-dim">Log</span>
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
