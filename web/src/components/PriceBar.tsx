import { useEffect, useState } from 'react';
import { useStore, openPositionsCost } from '../store';
import { fmtUSD, fmtChange } from '../format';

function ConnDot({ on, label }: { on: boolean; label: string }) {
  return (
    <span title={`${label} ${on ? 'connected' : 'disconnected'}`}
          className="inline-flex items-center gap-1 mr-3 text-text-dim">
      <span className={`inline-block w-2 h-2 rounded-full ${on ? 'bg-green-500' : 'bg-red-500'}`} />
      {label}
    </span>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-text-dim text-sm tabular-nums">{now.toLocaleTimeString()}</span>;
}

export default function PriceBar() {
  const btc              = useStore(s => s.btc);
  const target           = useStore(s => s.target);
  const balance          = useStore(s => s.balance);
  const portfolioVal     = useStore(s => s.portfolioVal);
  const conn             = useStore(s => s.conn);
  const paperMode        = useStore(s => s.paperMode);
  const paperBalanceInit = useStore(s => s.paperBalanceInit);
  const realizedPnlToday = useStore(s => s.auto.realizedPnlToday);
  const dailyKilled      = useStore(s => s.auto.dailyKilled);
  const holdingUp        = useStore(s => s.auto.holdingUp);
  const holdingDown      = useStore(s => s.auto.holdingDown);

  const change          = fmtChange(btc.price - btc.prev);
  // Cash-only paper balance: drops by the full trade cost on buy and rises
  // by the full proceeds on sell. Open positions' value is intentionally NOT
  // added back — this models the literal wallet, not equity.
  //   cash = init + realized_pnl_today − cost_of_open_positions
  const openCost        = openPositionsCost(holdingUp, holdingDown);
  const paperBal        = paperBalanceInit + realizedPnlToday - openCost;
  const paperPnlSign    = realizedPnlToday >= 0 ? 'up' : 'down';

  return (
    <div className="h-12 border-b border-border flex items-center px-4 bg-bg-elev gap-4 text-sm">
      {paperMode && (
        <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-bold text-xs uppercase tracking-wide">
          Paper
        </span>
      )}
      {dailyKilled && (
        <span className="px-2 py-0.5 rounded bg-red-700 text-white font-bold text-xs uppercase tracking-wide">
          Daily kill
        </span>
      )}

      <span className="text-text-dim">BTC/USD</span>
      <span className="text-cyan-400 font-bold tabular-nums">
        {btc.price ? fmtUSD(btc.price) : '—'}
      </span>
      {btc.price > 0 && (
        <span className={`tabular-nums ${change.sign === 'up' ? 'text-green-500' : 'text-red-500'}`}>
          {change.sign === 'up' ? '▲' : '▼'} {change.text}
        </span>
      )}

      {target > 0 && (
        <>
          <span className="text-text-dim ml-2">Target</span>
          <span className="text-orange tabular-nums">{fmtUSD(target)}</span>
        </>
      )}

      {paperMode ? (
        <>
          <span className="text-text-dim ml-2">Paper bal</span>
          <span className="tabular-nums">{fmtUSD(paperBal)}</span>
          <span
            className={`tabular-nums text-xs ${paperPnlSign === 'up' ? 'text-green-500' : 'text-red-500'}`}
            title={
              `Realized P&L today (booked profit from closed trades). ` +
              `Paper bal is wallet cash: init + realized − open-position cost ($${openCost.toFixed(2)} currently committed).`
            }
          >
            {(realizedPnlToday >= 0 ? '+' : '') + realizedPnlToday.toFixed(2)}
          </span>
        </>
      ) : (
        balance >= 0 && (
          <>
            <span className="text-text-dim ml-2">Bal</span>
            <span className="tabular-nums">{fmtUSD(balance)}</span>
          </>
        )
      )}

      {!paperMode && portfolioVal > 0 && (
        <>
          <span className="text-text-dim ml-2">Port</span>
          <span className="text-cyan-400 tabular-nums">{fmtUSD(portfolioVal)}</span>
        </>
      )}

      <div className="flex-1" />

      <ConnDot on={conn.pyth} label="Pyth" />
      <ConnDot on={conn.poly} label="Poly" />
      <ConnDot on={conn.clob} label="CLOB" />
      <Clock />
    </div>
  );
}
