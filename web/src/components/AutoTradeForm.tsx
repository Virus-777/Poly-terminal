import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { api } from '../api';
import { fmtDuration } from '../format';

export default function AutoTradeForm() {
  const auto      = useStore(s => s.auto);
  const market    = useStore(s => s.market);
  const conn      = useStore(s => s.conn);
  const offset    = useStore(s => s.serverTimeOffsetMs);

  const [sizeStr, setSizeStr] = useState(() => auto.size.toString());

  useEffect(() => {
    setSizeStr(auto.size.toString());
  }, [auto.size]);

  const remaining = market ? Math.max(0, market.endTs - (Date.now() + offset) / 1000) : 0;

  async function commitSize() {
    const v = Number(sizeStr);
    if (!Number.isFinite(v) || v <= 0 || v === auto.size) return;
    try {
      await api.setAutoConfig({ size: v, order_type: auto.orderType });
    } catch (e) {
      console.warn('setAutoConfig', e);
    }
  }

  async function changeOrderType(t: 'FOK' | 'GTC') {
    if (t === auto.orderType) return;
    try {
      await api.setAutoConfig({ size: auto.size, order_type: t });
    } catch (e) {
      console.warn('setAutoConfig', e);
    }
  }

  async function toggle() {
    try {
      await api.toggleAuto();
    } catch (e) {
      console.warn('toggleAuto', e);
    }
  }

  const enabled = auto.enabled;
  const disabled = !conn.clob;

  let status = '';
  if (auto.holdingUp || auto.holdingDown) {
    const parts: string[] = [];
    if (auto.holdingUp)   parts.push(`UP@${auto.holdingUp.entryPrice.toFixed(3)}`);
    if (auto.holdingDown) parts.push(`DOWN@${auto.holdingDown.entryPrice.toFixed(3)}`);
    status = `Holding ${parts.join(' + ')}   T=${fmtDuration(remaining)}`;
  } else {
    status = `Flat   T=${fmtDuration(remaining)}` + (auto.buyCount > 0 ? `   buys=${auto.buyCount}/3` : '');
  }

  return (
    <div className="space-y-2 text-xs">
      <div className="font-bold uppercase tracking-wide text-text-dim">Auto Trade</div>
      <div className="flex items-center gap-2">
        <label className="text-text-dim">Size $</label>
        <input
          type="number" min="0" step="0.5"
          className="bg-bg border border-border rounded px-2 py-1 w-20 tabular-nums"
          value={sizeStr}
          onChange={e => setSizeStr(e.target.value)}
          onBlur={commitSize}
          onKeyDown={e => { if (e.key === 'Enter') commitSize(); }}
        />
      </div>
      <div className="flex items-center gap-2">
        <label className="text-text-dim">Type</label>
        <select
          className="bg-bg border border-border rounded px-2 py-1"
          value={auto.orderType}
          onChange={e => changeOrderType(e.target.value as 'FOK' | 'GTC')}
        >
          <option value="FOK">Market FOK</option>
          <option value="GTC">Limit GTC</option>
        </select>
      </div>
      <button
        className={`w-full py-2 rounded border text-sm font-bold ${
          enabled
            ? 'bg-green-900/40 border-green-600 text-green-400'
            : 'bg-bg border-border text-text-dim'
        } ${disabled ? 'opacity-40 cursor-not-allowed' : 'hover:bg-bg-elev'}`}
        onClick={() => { if (!disabled) toggle(); }}
        disabled={disabled}
        title={disabled ? 'CLOB not authenticated' : ''}
      >
        ◉ AUTO TRADE: {enabled ? 'ON' : 'OFF'}
      </button>
      <div className="text-text-dim font-mono">{status}</div>
    </div>
  );
}
