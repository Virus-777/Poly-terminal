import { useStore } from '../store';
import { fmtPrice3 } from '../format';

const ROWS = 5;

function depthBar(size: number, max: number, width = 14): string {
  if (max <= 0) return ' '.repeat(width);
  const n = Math.floor(Math.min(size / max, 1) * width);
  return '█'.repeat(n) + '░'.repeat(width - n);
}

export default function OrderBook() {
  const upBids = useStore(s => s.orderbook.upBids);
  const upAsks = useStore(s => s.orderbook.upAsks);

  // Top 5 asks ascending, top 5 bids descending
  const asks = [...upAsks].sort((a, b) => a[0] - b[0]).slice(0, ROWS);
  const bids = [...upBids].sort((a, b) => b[0] - a[0]).slice(0, ROWS);
  const sizes = asks.map(([, s]) => s).concat(bids.map(([, s]) => s));
  const maxSize = sizes.length ? Math.max(...sizes, 1) : 1;

  const spread = asks.length && bids.length ? asks[0][0] - bids[0][0] : null;

  return (
    <div className="text-xs font-mono space-y-1">
      <div className="font-bold text-red-500">ASKS</div>
      {/* Closest to mid at the bottom: render asks in reverse */}
      {[...asks].reverse().map(([price, size]) => (
        <div key={`a-${price}`} className="grid grid-cols-[60px_70px_1fr] gap-2">
          <span className="text-red-500 tabular-nums">{fmtPrice3(price)}</span>
          <span className="text-right tabular-nums">{size.toFixed(1)}</span>
          <span className="text-red-500 tracking-tighter">{depthBar(size, maxSize)}</span>
        </div>
      ))}
      <div className="text-text-dim">
        {spread !== null
          ? <>{'─'.repeat(28)}  spr {spread.toFixed(4)}</>
          : '─'.repeat(36)}
      </div>
      <div className="font-bold text-green-500">BIDS</div>
      {bids.map(([price, size]) => (
        <div key={`b-${price}`} className="grid grid-cols-[60px_70px_1fr] gap-2">
          <span className="text-green-500 tabular-nums">{fmtPrice3(price)}</span>
          <span className="text-right tabular-nums">{size.toFixed(1)}</span>
          <span className="text-green-500 tracking-tighter">{depthBar(size, maxSize)}</span>
        </div>
      ))}
    </div>
  );
}
