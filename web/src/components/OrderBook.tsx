import { useStore } from '../store';
import { fmtCents } from '../format';

const ROWS = 10;

interface DepthRowProps {
  price: number;
  size:  number;
  max:   number;
  side:  'ask' | 'bid';
}

function DepthRow({ price, size, max, side }: DepthRowProps) {
  const pct = max > 0 ? Math.min(size / max, 1) * 100 : 0;
  const barColor   = side === 'ask' ? 'bg-red-500/15'   : 'bg-green-500/15';
  const priceColor = side === 'ask' ? 'text-red-500'    : 'text-green-500';
  return (
    <div className="relative grid grid-cols-2 gap-2 px-1 leading-4">
      <div
        className={`absolute inset-y-0 right-0 ${barColor} pointer-events-none`}
        style={{ width: `${pct}%` }}
      />
      <span className={`relative tabular-nums ${priceColor}`}>{fmtCents(price)}</span>
      <span className="relative text-right tabular-nums">{size.toFixed(1)}</span>
    </div>
  );
}

export default function OrderBook() {
  const upBids = useStore(s => s.orderbook.upBids);
  const upAsks = useStore(s => s.orderbook.upAsks);

  // Top 10 asks ascending, top 10 bids descending.
  const asks = [...upAsks].sort((a, b) => a[0] - b[0]).slice(0, ROWS);
  const bids = [...upBids].sort((a, b) => b[0] - a[0]).slice(0, ROWS);
  const sizes = asks.map(([, s]) => s).concat(bids.map(([, s]) => s));
  const maxSize = sizes.length ? Math.max(...sizes, 1) : 1;

  const spread = asks.length && bids.length ? asks[0][0] - bids[0][0] : null;

  return (
    <div className="text-xs font-mono">
      <div className="font-bold text-red-500 mb-0.5">ASKS</div>
      {/* Closest to mid at the bottom: render asks in reverse */}
      {[...asks].reverse().map(([price, size]) => (
        <DepthRow key={`a-${price}`} price={price} size={size} max={maxSize} side="ask" />
      ))}
      <div className="text-text-dim my-1 px-1 flex items-center gap-2">
        <div className="flex-1 border-t border-border" />
        {spread !== null && (
          <span className="tabular-nums">spr {(spread * 100).toFixed(2)}¢</span>
        )}
        <div className="flex-1 border-t border-border" />
      </div>
      <div className="font-bold text-green-500 mb-0.5">BIDS</div>
      {bids.map(([price, size]) => (
        <DepthRow key={`b-${price}`} price={price} size={size} max={maxSize} side="bid" />
      ))}
    </div>
  );
}
