import { useState } from 'react';
import { useStore, type Holding } from '../store';
import { api } from '../api';
import { fmtPrice3 } from '../format';

interface DisplayRow {
  source:    'bot' | 'api';
  ts:        string;
  direction: string;     // "UP" | "DOWN" | other label
  qty:       number;
  entry:     number;
  cur:       number;
  pnl:       number;
  pnlPct:    number;
  holding?:  Holding;    // present only for bot rows
}

export default function PositionsTable() {
  const positions = useStore(s => s.positions);
  const auto      = useStore(s => s.auto);
  const orderbook = useStore(s => s.orderbook);
  const conn      = useStore(s => s.conn);
  const paperMode = useStore(s => s.paperMode);

  const [busy, setBusy] = useState<'UP' | 'DOWN' | null>(null);

  const rows: DisplayRow[] = [];

  // Bot-held positions (not yet visible in CLOB API)
  for (const h of [auto.holdingUp, auto.holdingDown].filter(Boolean) as Holding[]) {
    const cur = h.direction === 'UP' ? orderbook.upSell : orderbook.downSell;
    const fallbackCur = cur || h.entryPrice;
    const pnl = h.shares * (fallbackCur - h.entryPrice);
    const pnlPct = h.entryPrice > 0 ? (fallbackCur / h.entryPrice - 1) * 100 : 0;
    rows.push({
      source: 'bot', ts: h.ts, direction: h.direction,
      qty: h.shares, entry: h.entryPrice, cur: fallbackCur,
      pnl, pnlPct, holding: h,
    });
  }

  // API positions
  for (const p of positions) {
    rows.push({
      source: 'api', ts: p.createdAt, direction: p.label,
      qty: p.size, entry: p.avgPrice, cur: p.curPrice,
      pnl: p.pnl, pnlPct: p.pnlPct,
    });
  }

  async function sellNow(h: Holding) {
    if (busy) return;
    setBusy(h.direction);
    try {
      await api.manualSell({
        direction:  h.direction,
        shares:     h.shares,
        order_type: auto.orderType,
      });
    } catch (e) {
      console.warn('manualSell', e);
    } finally {
      setBusy(null);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="text-xs h-full flex flex-col">
        <div className="font-bold uppercase tracking-wide text-text-dim mb-2">Positions</div>
        <div className="text-text-dim">No open positions.</div>
      </div>
    );
  }

  return (
    <div className="text-xs h-full flex flex-col">
      <div className="font-bold uppercase tracking-wide text-text-dim mb-2">Positions</div>
      <div className="flex-1 overflow-y-auto">
        <table className="w-full font-mono">
          <thead>
            <tr className="text-text-dim text-left">
              <th className="font-normal pr-2">Time</th>
              <th className="font-normal pr-2">Token</th>
              <th className="font-normal pr-2 text-right">Qty</th>
              <th className="font-normal pr-2 text-right">Entry</th>
              <th className="font-normal pr-2 text-right">Now</th>
              <th className="font-normal pr-2 text-right">P&amp;L $</th>
              <th className="font-normal pr-2 text-right">P&amp;L %</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const dirIsUp   = r.direction.toUpperCase() === 'UP';
              const tokenColor = dirIsUp ? 'text-green-500' : 'text-red-500';
              const pnlColor   = r.pnl >= 0 ? 'text-green-500' : 'text-red-500';
              return (
                <tr key={i} className="hover:bg-bg-elev">
                  <td className="text-text-dim pr-2">{r.ts || '—'}</td>
                  <td className={`font-bold pr-2 ${tokenColor}`}>{r.direction.toUpperCase()}</td>
                  <td className="pr-2 text-right tabular-nums">{r.qty.toFixed(2)}</td>
                  <td className="pr-2 text-right tabular-nums">{fmtPrice3(r.entry)}</td>
                  <td className="pr-2 text-right tabular-nums">{fmtPrice3(r.cur)}</td>
                  <td className={`pr-2 text-right tabular-nums ${pnlColor}`}>
                    {(r.pnl >= 0 ? '+' : '') + r.pnl.toFixed(2)}
                  </td>
                  <td className={`pr-2 text-right tabular-nums ${pnlColor}`}>
                    {(r.pnlPct >= 0 ? '+' : '') + r.pnlPct.toFixed(1)}%
                  </td>
                  <td className="pr-2">
                    {r.source === 'bot' && r.holding && (
                      <button
                        className="px-2 py-0.5 rounded border border-red-600 text-red-500 font-bold hover:bg-red-900/30 disabled:opacity-40 disabled:cursor-not-allowed"
                        disabled={(!paperMode && !conn.clob) || auto.busy || busy === r.holding.direction}
                        onClick={() => sellNow(r.holding!)}
                      >
                        {busy === r.holding.direction ? 'Selling…' : 'Sell now'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
