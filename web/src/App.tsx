import { useEffect } from 'react';
import { useStore } from './store';
import PriceBar from './components/PriceBar';
import PriceChart from './components/PriceChart';
import MarketPanel from './components/MarketPanel';
import OrderBook from './components/OrderBook';
import AutoTradeForm from './components/AutoTradeForm';
import ManualTradePanel from './components/ManualTradePanel';
import PositionsTable from './components/PositionsTable';
import OrdersTable from './components/OrdersTable';
import LogPanel from './components/LogPanel';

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
      <PriceBar />

      {/* Middle: chart left, right column */}
      <div className="flex-1 grid grid-cols-[1fr_360px] overflow-hidden">
        <div className="border-r border-border overflow-hidden p-3">
          <PriceChart />
        </div>
        <div className="flex flex-col overflow-y-auto">
          <div className="p-3 border-b border-border">
            <MarketPanel />
          </div>
          <div className="p-3 border-b border-border">
            <AutoTradeForm />
          </div>
          <div className="p-3 border-b border-border">
            <ManualTradePanel />
          </div>
          <div className="p-3 border-b border-border">
            <OrderBook />
          </div>
        </div>
      </div>

      {/* Bottom: three-column footer */}
      <div className="h-56 grid grid-cols-3 border-t border-border">
        <div className="p-3 border-r border-border">
          <PositionsTable />
        </div>
        <div className="p-3 border-r border-border">
          <OrdersTable />
        </div>
        <div className="p-3">
          <LogPanel />
        </div>
      </div>
    </div>
  );
}
