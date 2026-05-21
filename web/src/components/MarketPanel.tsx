import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { fmtDuration, fmtPct, fmtCents } from '../format';

function useCountdown(endTs: number) {
  // Use the client wall clock directly (same source Polymarket's UI uses).
  // We previously corrected by ev.ts-Date.now() at snapshot time, but that
  // bakes in the snapshot's one-way network latency as a permanent skew.
  const [remaining, setRemaining] = useState(() => endTs - Date.now() / 1000);
  useEffect(() => {
    const tick = () => setRemaining(endTs - Date.now() / 1000);
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [endTs]);
  return remaining;
}

export default function MarketPanel() {
  const market    = useStore(s => s.market);
  const orderbook = useStore(s => s.orderbook);
  const remaining = useCountdown(market?.endTs ?? 0);

  if (!market) {
    return <div className="text-text-dim text-xs">Fetching market…</div>;
  }

  const slugSuffix = market.slug.replace('btc-updown-5m-', '');
  const fillPct = Math.max(0, Math.min(1, remaining / 300));
  const color =
    remaining > 60 ? 'bg-green-600' :
    remaining > 20 ? 'bg-yellow-500' : 'bg-red-600';
  const textColor =
    remaining > 60 ? 'text-green-400' :
    remaining > 20 ? 'text-yellow-400' : 'text-red-400';

  const endIso = new Date(market.endTs * 1000).toISOString().substring(11, 19);

  return (
    <div className="text-xs space-y-2 font-mono mb-4">
      <div className="font-bold uppercase tracking-wide text-text-dim mb-4">
        <span className="text-text-dim">btc-updown-5m-</span>{slugSuffix}
      </div>
      <div className="mb-4">
        <span className="text-text-dim mr-1">Ends</span>
        <span className="text-yellow-400">{endIso} UTC</span>
      </div>
      <div className="flex items-center gap-2 mt-4">
        <div className="flex-1 h-1.5 bg-border rounded-full overflow-hidden">
          <div className={`h-full ${color} transition-[width] duration-200`}
               style={{ width: `${fillPct * 100}%` }} />
        </div>
        <span className={`tabular-nums ${textColor}`}>{fmtDuration(remaining)}</span>
      </div>

      <div className="grid grid-cols-[auto_auto_auto_auto] gap-x-3 gap-y-1 mt-3 items-center">
        <span className="font-bold text-green-500">UP</span>
        <span>
          <span className="text-text-dim">Buy </span>
          <span className="text-green-500">{fmtCents(orderbook.upBuy)}</span>
        </span>
        <span>
          <span className="text-text-dim">Sell </span>
          <span className="text-green-400">{fmtCents(orderbook.upSell)}</span>
        </span>
        <span className="text-green-700">{fmtPct(market.upPrice)}</span>

        <span className="font-bold text-red-500">DOWN</span>
        <span>
          <span className="text-text-dim">Buy </span>
          <span className="text-red-500">{fmtCents(orderbook.downBuy)}</span>
        </span>
        <span>
          <span className="text-text-dim">Sell </span>
          <span className="text-red-400">{fmtCents(orderbook.downSell)}</span>
        </span>
        <span className="text-red-700">{fmtPct(market.downPrice)}</span>
      </div>
    </div>
  );
}
