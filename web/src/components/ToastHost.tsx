import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';

type ToastKind = 'signal' | 'fill' | 'reject';

interface ToastItem {
  id:   number;
  text: string;
  kind: ToastKind;
}

const TOAST_TTL_MS = 4500;
const MAX_TOASTS   = 5;

/**
 * Fixed-position toast stack at top-right that watches strategy log
 * entries. Buckets:
 *   - "Signal: …"        -> yellow  (strategy decided to act)
 *   - "Paper BUY/SELL …" -> green   (paper fill happened ~200ms later)
 *   - "… rejected/skipped" -> red   (book moved during latency, no fill)
 *
 * Historical logs (those present on snapshot) are NOT toasted — only
 * brand-new ones that arrive while the dashboard is open.
 */
export default function ToastHost() {
  const logs = useStore(s => s.logs);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Index of the last log entry we've already "seen". Anything at or
  // below this index is treated as history and never toasted.
  const seenLen = useRef<number | null>(null);
  const nextId = useRef(0);

  useEffect(() => {
    if (seenLen.current === null) {
      // First render after snapshot arrives — anchor the high-water mark
      // so historical entries don't all toast at once.
      seenLen.current = logs.length;
      return;
    }
    if (logs.length <= seenLen.current) {
      seenLen.current = logs.length;  // log buffer was capped/reset
      return;
    }
    const fresh = logs.slice(seenLen.current);
    seenLen.current = logs.length;

    const newToasts: ToastItem[] = [];
    for (const l of fresh) {
      if (l.source !== 'strategy') continue;
      const msg = l.msg;
      let kind: ToastKind | null = null;
      if (msg.startsWith('Signal:')) kind = 'signal';
      else if (msg.startsWith('Paper BUY') || msg.startsWith('Paper SELL')) kind = 'fill';
      else if (msg.includes('rejected') || msg.includes('skipped')) kind = 'reject';
      if (kind === null) continue;
      newToasts.push({ id: nextId.current++, text: msg, kind });
    }
    if (newToasts.length > 0) {
      setToasts(prev => [...prev, ...newToasts].slice(-MAX_TOASTS));
    }
  }, [logs]);

  // Auto-dismiss the oldest toast after TOAST_TTL_MS.
  useEffect(() => {
    if (toasts.length === 0) return;
    const t = setTimeout(() => {
      setToasts(prev => prev.slice(1));
    }, TOAST_TTL_MS);
    return () => clearTimeout(t);
  }, [toasts]);

  if (toasts.length === 0) return null;

  return (
    <div className="fixed top-14 right-4 z-50 flex flex-col gap-2 max-w-md pointer-events-none">
      {toasts.map(t => (
        <div key={t.id}
             className={`px-3 py-2 rounded shadow-lg border text-sm font-medium pointer-events-auto
                         ${t.kind === 'fill'   ? 'bg-green-900/95 border-green-500 text-green-100' :
                           t.kind === 'reject' ? 'bg-red-900/95   border-red-500   text-red-100'   :
                                                 'bg-yellow-900/95 border-yellow-500 text-yellow-100'}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}
