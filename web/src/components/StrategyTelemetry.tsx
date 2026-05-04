import { useStore, unrealizedPnl, openPositionsCost } from '../store';
import { fmtUSD } from '../format';

function pct(v: number): string {
  return (v * 100).toFixed(1) + '%';
}

export default function StrategyTelemetry() {
  const auto             = useStore(s => s.auto);
  const paperMode        = useStore(s => s.paperMode);
  const paperBalanceInit = useStore(s => s.paperBalanceInit);
  const upSell           = useStore(s => s.orderbook.upSell);
  const downSell         = useStore(s => s.orderbook.downSell);

  const fairUp     = auto.lastFairUp;
  const fairDn     = auto.lastFairDn;
  const sigma      = auto.sigmaPerSec;
  const realized   = auto.realizedPnlToday;
  const killed     = auto.dailyKilled;
  // Cash-only paper balance: init + realized − cost of currently-open positions.
  // Drops by full trade cost on buy; rises by full proceeds on sell.
  const openCost   = openPositionsCost(auto.holdingUp, auto.holdingDown);
  const paperBal   = paperBalanceInit + realized - openCost;
  // Unrealized row stays as a breakdown so the operator can see how open
  // positions are tracking without conflating cash and MTM.
  const unrealized = unrealizedPnl(auto.holdingUp, auto.holdingDown, upSell, downSell);

  const realizedColor   = realized   >= 0 ? 'text-green-500' : 'text-red-500';
  const unrealizedColor = unrealized >= 0 ? 'text-green-500' : 'text-red-500';
  const balColor        = paperBal   >= paperBalanceInit ? 'text-green-500' : 'text-red-500';

  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex items-center gap-2">
        <span className="font-bold uppercase tracking-wide text-text-dim">Strategy v2</span>
        {paperMode && (
          <span className="px-1.5 py-0.5 rounded bg-amber-500 text-black font-bold text-[10px] uppercase">
            Paper
          </span>
        )}
        {killed && (
          <span className="px-1.5 py-0.5 rounded bg-red-700 text-white font-bold text-[10px] uppercase">
            Killed
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono tabular-nums">
        <div className="flex justify-between">
          <span className="text-text-dim">σ/sec</span>
          <span>{sigma > 0 ? `$${sigma.toFixed(2)}` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-text-dim">Fair UP</span>
          <span className="text-green-500">{fairUp > 0 ? pct(fairUp) : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-text-dim">Realized</span>
          <span className={realizedColor}>
            {(realized >= 0 ? '+' : '') + realized.toFixed(2)}
          </span>
        </div>
        <div className="flex justify-between">
          <span className="text-text-dim">Fair DN</span>
          <span className="text-red-500">{fairDn > 0 ? pct(fairDn) : '—'}</span>
        </div>
        {paperMode && (
          <>
            <div className="flex justify-between">
              <span className="text-text-dim">Unrealized</span>
              <span className={unrealizedColor}>
                {(unrealized >= 0 ? '+' : '') + unrealized.toFixed(2)}
              </span>
            </div>
            <div />
            <div className="flex justify-between col-span-2 pt-1 border-t border-border mt-1">
              <span className="text-text-dim" title="Wallet cash: init + realized − cost of open positions">Paper balance</span>
              <span className={balColor}>{fmtUSD(paperBal)}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
