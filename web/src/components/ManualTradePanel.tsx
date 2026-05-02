import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { api } from '../api';
import { fmtPrice3 } from '../format';
import type { TradeEvent } from '../store';

function PillStatus({ tr }: { tr: TradeEvent | null }) {
  if (!tr) return null;
  const colors = {
    submitted: 'bg-yellow-900/40 border-yellow-600 text-yellow-400',
    confirmed: 'bg-green-900/40 border-green-600 text-green-400',
    failed:    'bg-red-900/40 border-red-600 text-red-400',
  } as const;
  const c = colors[tr.status];
  const text = tr.status === 'failed' && tr.error
    ? `${tr.action.toUpperCase()} ${tr.direction} failed: ${tr.error.slice(0, 80)}`
    : `${tr.action.toUpperCase()} ${tr.direction} ${tr.status}`;
  return (
    <div className={`mt-2 px-2 py-1 rounded border text-xs ${c}`}>
      {text}
    </div>
  );
}

export default function ManualTradePanel() {
  const orderbook = useStore(s => s.orderbook);
  const auto      = useStore(s => s.auto);
  const conn      = useStore(s => s.conn);
  const trades    = useStore(s => s.trades);

  const [pill, setPill] = useState<TradeEvent | null>(null);
  const [busy, setBusy] = useState<'UP' | 'DOWN' | null>(null);

  // Track the latest manual trade event and clear after 6s.
  useEffect(() => {
    const latest = [...trades].reverse().find(t => t.reason === 'Manual') ?? null;
    setPill(latest);
    if (latest) {
      const id = setTimeout(() => setPill(null), 6000);
      return () => clearTimeout(id);
    }
  }, [trades]);

  async function buy(direction: 'UP' | 'DOWN') {
    if (busy) return;
    setBusy(direction);
    try {
      await api.manualBuy({
        direction, size_usd: auto.size, order_type: auto.orderType,
      });
    } catch (e: any) {
      setPill({
        ts: Date.now() / 1000, action: 'buy', direction,
        reason: 'Manual', price: 0, size: auto.size,
        status: 'failed', error: String(e?.message ?? e),
      });
    } finally {
      setBusy(null);
    }
  }

  const upPrice   = orderbook.upBuy;
  const downPrice = orderbook.downBuy;

  const disabled = !conn.clob || auto.busy;

  return (
    <div className="space-y-2 text-xs">
      <div className="font-bold uppercase tracking-wide text-text-dim">Manual</div>
      <button
        className={`w-full py-2 rounded border font-bold ${
          upPrice > 0
            ? 'border-green-600 text-green-500 hover:bg-green-900/30'
            : 'border-border text-text-dim'
        } ${(disabled || upPrice === 0) ? 'opacity-40 cursor-not-allowed' : ''}`}
        onClick={() => upPrice > 0 && buy('UP')}
        disabled={disabled || upPrice === 0}
      >
        BUY UP {upPrice > 0 ? `@ ${fmtPrice3(upPrice)}` : '(no liquidity)'}
      </button>
      <button
        className={`w-full py-2 rounded border font-bold ${
          downPrice > 0
            ? 'border-red-600 text-red-500 hover:bg-red-900/30'
            : 'border-border text-text-dim'
        } ${(disabled || downPrice === 0) ? 'opacity-40 cursor-not-allowed' : ''}`}
        onClick={() => downPrice > 0 && buy('DOWN')}
        disabled={disabled || downPrice === 0}
      >
        BUY DOWN {downPrice > 0 ? `@ ${fmtPrice3(downPrice)}` : '(no liquidity)'}
      </button>
      <PillStatus tr={pill} />
    </div>
  );
}
