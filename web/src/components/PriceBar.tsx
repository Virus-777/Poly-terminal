import { useEffect, useState } from 'react';
import { useStore } from '../store';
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
  const btc          = useStore(s => s.btc);
  const target       = useStore(s => s.target);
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

      {target > 0 && (
        <>
          <span className="text-text-dim ml-2">Target</span>
          <span className="text-orange tabular-nums">{fmtUSD(target)}</span>
        </>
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

      <div className="flex-1" />

      <ConnDot on={conn.pyth} label="Pyth" />
      <ConnDot on={conn.poly} label="Poly" />
      <ConnDot on={conn.clob} label="CLOB" />
      <Clock />
    </div>
  );
}
