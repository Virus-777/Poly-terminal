import { useStore } from '../store';
import { fmtPrice3 } from '../format';

export default function OrdersTable() {
  const orders = useStore(s => s.orders);

  if (orders.length === 0) {
    return (
      <div className="text-xs h-full flex flex-col">
        <div className="font-bold uppercase tracking-wide text-text-dim mb-2">Open Orders</div>
        <div className="text-text-dim">No open orders.</div>
      </div>
    );
  }

  return (
    <div className="text-xs h-full flex flex-col">
      <div className="font-bold uppercase tracking-wide text-text-dim mb-2">Open Orders</div>
      <div className="flex-1 overflow-y-auto">
        <table className="w-full font-mono">
          <thead>
            <tr className="text-text-dim text-left">
              <th className="font-normal pr-2">Time</th>
              <th className="font-normal pr-2">Token</th>
              <th className="font-normal pr-2">Side</th>
              <th className="font-normal pr-2 text-right">Price</th>
              <th className="font-normal pr-2 text-right">Size</th>
              <th className="font-normal pr-2 text-right">Filled</th>
              <th className="font-normal pr-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o, i) => {
              const tokenColor = o.label === 'UP' ? 'text-green-500'
                              : o.label === 'DOWN' ? 'text-red-500' : 'text-text-dim';
              const sideColor  = o.side === 'BUY' ? 'text-green-500' : 'text-red-500';
              return (
                <tr key={`${o.orderId}-${i}`} className="hover:bg-bg-elev">
                  <td className="text-text-dim pr-2">{o.createdAt || '—'}</td>
                  <td className={`font-bold pr-2 ${tokenColor}`}>{o.label}</td>
                  <td className={`pr-2 ${sideColor}`}>{o.side}</td>
                  <td className="pr-2 text-right tabular-nums">{fmtPrice3(o.price)}</td>
                  <td className="pr-2 text-right tabular-nums">{o.originalSize.toFixed(2)}</td>
                  <td className="pr-2 text-right tabular-nums">{o.sizeMatched.toFixed(2)}</td>
                  <td className="pr-2">{o.status}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
