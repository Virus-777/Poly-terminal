import { useEffect } from 'react';
import { useStore } from './store';

function ConnectionBanner() {
  const ws = useStore(s => s.conn.ws);
  if (ws === 'open') return null;
  const text = ws === 'connecting' ? 'Disconnected — reconnecting…' : 'Disconnected';
  return (
    <div className="fixed top-0 left-0 right-0 z-50 bg-red-700 text-white text-center text-sm py-1">
      {text}
    </div>
  );
}

export default function App() {
  const connect    = useStore(s => s.connect);
  const disconnect = useStore(s => s.disconnect);

  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  return (
    <div className="h-screen w-screen flex flex-col bg-bg text-white">
      <ConnectionBanner />

      {/* Top: PriceBar */}
      <div className="h-12 border-b border-border flex items-center px-4 bg-bg-elev">
        <span className="text-text-dim">PriceBar (Task 8)</span>
      </div>

      {/* Middle: chart left, right column */}
      <div className="flex-1 grid grid-cols-[1fr_360px] overflow-hidden">
        <div className="border-r border-border p-3 overflow-hidden">
          <span className="text-text-dim">PriceChart (Task 9)</span>
        </div>
        <div className="flex flex-col overflow-y-auto">
          <div className="p-3 border-b border-border">
            <span className="text-text-dim">MarketPanel (Task 10)</span>
          </div>
          <div className="p-3 border-b border-border">
            <span className="text-text-dim">AutoTradeForm (Task 12)</span>
          </div>
          <div className="p-3 border-b border-border">
            <span className="text-text-dim">ManualTradePanel (Task 13)</span>
          </div>
          <div className="p-3 border-b border-border">
            <span className="text-text-dim">OrderBook (Task 11)</span>
          </div>
        </div>
      </div>

      {/* Bottom: three-column footer */}
      <div className="h-56 grid grid-cols-3 border-t border-border">
        <div className="p-3 border-r border-border">
          <span className="text-text-dim">PositionsTable (Task 14)</span>
        </div>
        <div className="p-3 border-r border-border">
          <span className="text-text-dim">OrdersTable (Task 15)</span>
        </div>
        <div className="p-3">
          <span className="text-text-dim">LogPanel (Task 16)</span>
        </div>
      </div>
    </div>
  );
}
