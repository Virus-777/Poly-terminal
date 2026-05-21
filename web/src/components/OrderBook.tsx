import { useStore } from '../store';
import { fmtCents } from '../format';

const ROWS = 12;

interface DepthRowProps {
  price: number;
  size: number;
  max: number;
  side: 'ask' | 'bid';
}

function DepthRow({ price, size, max, side }: DepthRowProps) {
  const pct = max > 0 ? Math.min(size / max, 1) * 100 : 0;
  const barColor = side === 'ask' ? 'bg-red-500/15' : 'bg-green-500/15';
  const priceColor = side === 'ask' ? 'text-red-500' : 'text-green-500';
  return (
    <div className="relative grid grid-cols-2 gap-1 px-1 leading-4">
      <div
        className={`absolute inset-y-0 right-0 ${barColor} pointer-events-none`}
        style={{ width: `${pct}%` }}
      />
      <span className={`relative tabular-nums ${priceColor}`}>{fmtCents(price)}</span>
      <span className="relative text-right tabular-nums">{size.toFixed(1)}</span>
    </div>
  );
}

interface BookSideProps {
  label: 'UP' | 'DOWN';
  bids: [number, number][];
  asks: [number, number][];
}

function BookSide({ label, bids: bidsRaw, asks: asksRaw }: BookSideProps) {
  // Top N asks ascending, top N bids descending.
  const asks = [...asksRaw].sort((a, b) => a[0] - b[0]).slice(0, ROWS);
  const bids = [...bidsRaw].sort((a, b) => b[0] - a[0]).slice(0, ROWS);
  // Scale depth bars to the largest visible row on this side only — keeps
  // each book's bars meaningful even when UP and DOWN have wildly different
  // liquidity (e.g. 800 vs 50).
  const sizes = asks.map(([, s]) => s).concat(bids.map(([, s]) => s));
  const maxSize = sizes.length ? Math.max(...sizes, 1) : 1;
  const spread = asks.length && bids.length ? asks[0][0] - bids[0][0] : null;

  // UP and DOWN must be visually distinguishable at a glance — the columns
  // can look identical when one side has thin liquidity. Color the header.
  const headerColor = label === 'UP' ? 'text-green-400' : 'text-yellow-400';

  return (
    <div className="text-xs font-mono">
      <div className={`text-center font-bold ${headerColor} mb-1 tracking-wide`}>
        {label}
      </div>
      <div className="font-bold text-red-500 mb-0.5">ASKS</div>
      {/* Closest to mid at the bottom: render asks in reverse */}
      {[...asks].reverse().map(([price, size]) => (
        <DepthRow key={`a-${price}`} price={price} size={size} max={maxSize} side="ask" />
      ))}
      <div className="text-text-dim my-1 px-1 flex items-center gap-1">
        <div className="flex-1 border-t border-border" />
        {spread !== null && (
          <span className="tabular-nums text-[10px]">
            spr {(spread * 100).toFixed(1)}¢
          </span>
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

export default function OrderBook() {
  const upBids = useStore(s => s.orderbook.upBids);
  const upAsks = useStore(s => s.orderbook.upAsks);
  const downBids = useStore(s => s.orderbook.downBids);
  const downAsks = useStore(s => s.orderbook.downAsks);

  return (
    <div>
      <div className="font-bold uppercase tracking-wide text-xs text-text-dim mb-2">Order Book</div>
      <div className="grid grid-cols-2 gap-3 h-full overflow-y-auto">
        <BookSide label="UP" bids={upBids} asks={upAsks} />
        <BookSide label="DOWN" bids={downBids} asks={downAsks} />
      </div>
    </div>
  );
}
