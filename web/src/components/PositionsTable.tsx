import { useStore } from '../store';
import { fmtPrice3 } from '../format';

export default function PositionsTable() {
  const positions = useStore(s => s.positions);

  if (positions.length === 0) {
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
            </tr>
          </thead>
          <tbody>
            {positions.map((p, i) => {
              const dirIsUp   = p.label.toUpperCase() === 'UP';
              const tokenColor = dirIsUp ? 'text-green-500' : 'text-red-500';
              const pnlColor   = p.pnl >= 0 ? 'text-green-500' : 'text-red-500';
              return (
                <tr key={i} className="hover:bg-bg-elev">
                  <td className="text-text-dim pr-2">{p.createdAt || '—'}</td>
                  <td className={`font-bold pr-2 ${tokenColor}`}>{p.label.toUpperCase()}</td>
                  <td className="pr-2 text-right tabular-nums">{p.size.toFixed(2)}</td>
                  <td className="pr-2 text-right tabular-nums">{fmtPrice3(p.avgPrice)}</td>
                  <td className="pr-2 text-right tabular-nums">{fmtPrice3(p.curPrice)}</td>
                  <td className={`pr-2 text-right tabular-nums ${pnlColor}`}>
                    {(p.pnl >= 0 ? '+' : '') + p.pnl.toFixed(2)}
                  </td>
                  <td className={`pr-2 text-right tabular-nums ${pnlColor}`}>
                    {(p.pnlPct >= 0 ? '+' : '') + p.pnlPct.toFixed(1)}%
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
