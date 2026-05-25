import { BotEngine } from '../engine.js';
import { WALLET_ADDR } from '../config.js';
import { fetchPositions } from '../api.js';
import { fetchBalance, fetchOpenOrders, isTransient } from '../clob.js';
import { toWirePosition, toWireOpenOrder } from '../wire.js';
import type { Position } from '../models.js';
import { Wallet } from '@ethersproject/wallet';
import { PRIVATE_KEY } from '../config.js';

const FAST_INTERVAL_MS = 2000;
const SLOW_EVERY_N = 5;

export async function workerPositionsLoop(engine: BotEngine, signal: AbortSignal): Promise<void> {
  let counter = 0;
  while (!signal.aborted) {
    await sleep(FAST_INTERVAL_MS, signal);
    if (signal.aborted) return;
    counter += 1;
    const runSlow = (counter % SLOW_EVERY_N) === 0;

    if (engine.clob) {
      try {
        const bal = await fetchBalance(engine.clob);
        if (bal !== null) {
          engine.state.balance = bal;
          engine.broadcast({
            type: 'balance',
            ts: Date.now() / 1000,
            data: { balance: bal, portfolio_val: engine.state.portfolioVal },
          });
        }
      } catch (e) {
        if (!isTransient(e)) {
          const msg = e instanceof Error ? e.message : String(e);
          engine.log('clob', `Balance fetch error: ${msg}`, 'warn');
        }
      }
    }

    if (!runSlow) continue;

    let address = WALLET_ADDR;
    if (!address && PRIVATE_KEY) {
      try { address = await new Wallet(PRIVATE_KEY).getAddress(); }
      catch { /* swallow */ }
    }
    if (address) {
      const positions: Position[] = await fetchPositions(address);
      engine.state.positions = positions;
      const portfolio = positions.reduce((s, p) => s + p.size * p.curPrice, 0);
      engine.state.portfolioVal = portfolio;
      engine.broadcast({
        type: 'positions',
        ts: Date.now() / 1000,
        data: { positions: positions.map(toWirePosition) },
      });
      engine.broadcast({
        type: 'balance',
        ts: Date.now() / 1000,
        data: { balance: engine.state.balance, portfolio_val: portfolio },
      });
    }

    if (engine.clob && engine.state.market) {
      try {
        const orders = await fetchOpenOrders(
          engine.clob,
          engine.state.market.upToken,
          engine.state.market.downToken,
        );
        engine.state.openOrders = orders;
        engine.broadcast({
          type: 'orders',
          ts: Date.now() / 1000,
          data: { orders: orders.map(toWireOpenOrder) },
        });
      } catch (e) {
        if (!isTransient(e)) {
          const msg = e instanceof Error ? e.message : String(e);
          engine.log('clob', `Orders refresh error: ${msg}`, 'warn');
        }
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
