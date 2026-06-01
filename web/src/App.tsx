import { useEffect } from 'react';
import { useStore } from './store';
import PriceBar from './components/PriceBar';
import PriceChart from './components/PriceChart';
import PnlChart from './components/PnlChart';
import MarketChart from './components/MarketChart';
import MarketPanel from './components/MarketPanel';
import OrderBook from './components/OrderBook';
import PositionsTable from './components/PositionsTable';
import OrdersTable from './components/OrdersTable';
import LogPanel from './components/LogPanel';
import ToastHost from './components/ToastHost';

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
  const connect = useStore(s => s.connect);
  const disconnect = useStore(s => s.disconnect);

  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  return (
    <div className="min-h-screen flex flex-col bg-bg text-white">
      <ConnectionBanner />
      <ToastHost />

      <PriceBar />

      <div className="grid grid-cols-[5fr_1fr] overflow-hidden">
        <div>
          <div className="grid grid-cols-[2fr_1fr] h-[28rem] border-r border-border overflow-hidden">
            <div className="border-r border-border px-1">
              <PriceChart />
            </div>
            <div className="pl-1">
              <PnlChart />
            </div>
          </div>
          <div className="h-[28rem] border-t border-border border-r overflow-hidden px-1 py-1">
            <MarketChart />
          </div>
          <div className="h-60 grid grid-cols-[1fr_1fr] border-t border-border">
            <div className="p-3 border-r border-border overflow-hidden">
              <PositionsTable />
            </div>
            <div className="p-3 border-r border-border overflow-hidden">
              <OrdersTable />
            </div>
          </div>
        </div>

        <div className="flex flex-col overflow-y-auto">
          <div className="h-[46rem] p-3 overflow-hidden border-b border-border">
            <OrderBook />
          </div>
          <div className="p-3 border-b border-border">
            <MarketPanel />
          </div>
        </div>
      </div>

      <div className="h-56 border-t border-border p-3 overflow-hidden">
        <LogPanel />
      </div>
    </div>
  );
}
