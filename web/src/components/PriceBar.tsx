import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { fmtUSD, fmtChange, fmtCents } from '../format';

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

// Build the badge's "held legs" description, reflecting whether main has been
// emergency-sold (mainExit set) and whether opp is held, pending entry-time
// buy, or pending recovery buy.
function describeHeld(p: NonNullable<ReturnType<typeof useStore.getState>['strategy']['paperPair']>): string {
  const mainName = p.mainSide.toUpperCase();
  const oppName  = p.mainSide === 'up' ? 'DOWN' : 'UP';
  const mainHeld = p.mainExit === null;
  const oppHeld  = p.oppEntryPrice !== null;

  if (mainHeld) {
    // Pair fully open. Main always held; opp may or may not be filled.
    return oppHeld
      ? `hold ${mainName} at ${fmtCents(p.mainEntryPrice)} + ${oppName} at ${fmtCents(p.oppEntryPrice as number)}`
      : `hold ${mainName} at ${fmtCents(p.mainEntryPrice)} — opp pending`;
  }

  // Main has been emergency-sold. Three sub-cases.
  const ex = p.mainExit as NonNullable<typeof p.mainExit>;
  if (oppHeld) {
    // Half-closed: opp leg held, pending sell at oppSellLimit.
    const tag = ex.oppBuyLimit !== null ? 'recovery' : 'post-emergency';
    return `hold ${oppName} at ${fmtCents(p.oppEntryPrice as number)} (${tag}, sell @ ${fmtCents(ex.oppSellLimit)})`;
  }
  // Recovery: main sold, opp not yet bought, waiting on recovery limit.
  if (ex.oppBuyLimit !== null) {
    return `recovery — opp ${oppName} pending buy @ ${fmtCents(ex.oppBuyLimit)}`;
  }
  // Defensive: main sold with no opp held and no recovery limit. Shouldn't
  // normally render (the pair would have closed) but degrade gracefully.
  return `${mainName} sold @ ${fmtCents(ex.sellPrice)} — no opp`;
}

function PaperBadge() {
  const strategy = useStore(s => s.strategy);
  if (!strategy.enabled) return null;
  const pnl = strategy.realizedPnl;
  const pnlSign = pnl >= 0 ? '+' : '';
  const pnlColor = pnl >= 0 ? 'text-green-500' : 'text-red-500';
  const heldText = strategy.paperPair ? describeHeld(strategy.paperPair) : '';
  return (
    <span className="inline-flex items-center gap-2 ml-2 px-2 py-0.5 rounded bg-yellow-300/20 border border-yellow-300/40 text-yellow-300 text-xs font-semibold tracking-wide"
          title={`Paper trading active — $${strategy.sizeUsd.toFixed(2)} per entry, ${strategy.latencyMs.toFixed(0)}ms latency sim`}>
      <span>PAPER</span>
      <span className="text-text-dim font-normal">Bal</span>
      <span className="tabular-nums text-white">{fmtUSD(strategy.balance)}</span>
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

      <PaperBadge />

      <div className="flex-1" />

      <ConnDot on={conn.spot} label="Binance" />
      <ConnDot on={conn.poly} label="Poly" />
      <ConnDot on={conn.clob} label="CLOB" />
      <Clock />
    </div>
  );
}
