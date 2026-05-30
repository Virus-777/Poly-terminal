import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { fmtUSD, fmtChange, fmtCents } from '../format';
import ConfigModal from './ConfigModal';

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

// Build the badge's "held legs" description. After recovery was removed, the
// only post-emergency state with an open pair is "main sold, opp held pending
// sell at oppSellLimit". Unhedged emergency closes the pair fully.
function describeHeld(p: NonNullable<ReturnType<typeof useStore.getState>['strategy']['pair']>): string {
  const mainName = p.mainSide.toUpperCase();
  const oppName  = p.mainSide === 'up' ? 'DOWN' : 'UP';
  const mainHeld = p.mainExit === null;
  const oppHeld  = p.oppEntryPrice !== null;

  if (mainHeld) {
    return oppHeld
      ? `hold ${mainName} at ${fmtCents(p.mainEntryPrice)} + ${oppName} at ${fmtCents(p.oppEntryPrice as number)}`
      : `hold ${mainName} at ${fmtCents(p.mainEntryPrice)} — opp pending`;
  }
  // Main was emergency-sold; pair stays open only when opp was held.
  const ex = p.mainExit as NonNullable<typeof p.mainExit>;
  return `hold ${oppName} at ${fmtCents(p.oppEntryPrice as number)} (post-emergency, sell @ ${fmtCents(ex.oppSellLimit)})`;
}

function ModeBadge() {
  const strategy = useStore(s => s.strategy);
  if (!strategy.enabled) return null;

  const isReal  = strategy.mode === 'real';
  const balance = isReal ? strategy.realBalance      : strategy.paperBalance;
  const pnl     = isReal ? strategy.realRealizedPnl  : strategy.paperRealizedPnl;
  const label   = isReal ? 'REAL'                    : 'PAPER';
  const styles  = isReal
    ? 'bg-red-600/20 border-red-500/40 text-red-300'
    : 'bg-yellow-300/20 border-yellow-300/40 text-yellow-300';
  const tooltip = isReal
    ? `Real trading active — $${strategy.sizeUsd.toFixed(2)} per entry`
    : `Paper trading active — $${strategy.sizeUsd.toFixed(2)} per entry, ${strategy.latencyMs.toFixed(0)}ms latency sim`;

  const pnlSign = pnl >= 0 ? '+' : '';
  const pnlColor = pnl >= 0 ? 'text-green-500' : 'text-red-500';
  const heldText = strategy.pair ? describeHeld(strategy.pair) : '';
  return (
    <span className={`inline-flex items-center gap-2 ml-2 px-2 py-0.5 rounded border text-xs font-semibold tracking-wide ${styles}`}
          title={tooltip}>
      <span>{label}</span>
      <span className="text-text-dim font-normal">Bal</span>
      <span className="tabular-nums text-white">{fmtUSD(balance)}</span>
      <span className="text-text-dim font-normal">PnL</span>
      <span className={`tabular-nums ${pnlColor}`}>{pnlSign}{fmtUSD(pnl)}</span>
      {heldText && (
        <span className="text-text-dim font-normal">{heldText}</span>
      )}
    </span>
  );
}

export default function PriceBar() {
  const btc          = useStore(s => s.btc);
  const balance      = useStore(s => s.balance);
  const portfolioVal = useStore(s => s.portfolioVal);
  const conn         = useStore(s => s.conn);
  const [cfgOpen, setCfgOpen] = useState(false);

  const change = fmtChange(btc.price - btc.prev);

  return (
    <div className="h-12 border-b border-border flex items-center px-4 bg-bg-elev gap-4 text-sm">
      <span className="text-text-dim">BTC/USD</span>
      <span className="text-cyan-400 font-bold tabular-nums">
        {btc.price ? fmtUSD(btc.price) : '—'}
      </span>
      {btc.price > 0 && (
        <span className={`tabular-nums ${change.sign === 'up' ? 'text-green-500' : 'text-red-500'}`}>
          {change.sign === 'up' ? '▲' : '▼'} {change.text}
        </span>
      )}

      {balance >= 0 && (
        <>
          <span className="text-text-dim ml-2">Bal</span>
          <span className="tabular-nums">{fmtUSD(balance)}</span>
        </>
      )}

      {portfolioVal > 0 && (
        <>
          <span className="text-text-dim ml-2">Port</span>
          <span className="text-cyan-400 tabular-nums">{fmtUSD(portfolioVal)}</span>
        </>
      )}

      <ModeBadge />

      <div className="flex-1" />

      <ConnDot on={conn.spot} label="Binance" />
      <ConnDot on={conn.poly} label="Poly" />
      <ConnDot on={conn.clob} label="CLOB" />
      <button onClick={() => setCfgOpen(true)}
              className="text-text-dim hover:text-white border border-border hover:border-white/30 rounded px-2 py-0.5 text-xs mr-3"
              title="Open live strategy config">
        ⚙ Config
      </button>
      <Clock />
      <ConfigModal open={cfgOpen} onClose={() => setCfgOpen(false)} />
    </div>
  );
}
