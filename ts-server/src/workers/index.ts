import { BotEngine } from '../engine.js';
import { workerBinance } from './binance.js';
import { workerPolyWs } from './poly-ws.js';
// import { workerChainlink } from './chainlink.js';
import { workerMarketLoop } from './market-loop.js';
import { workerClobInit } from './clob-init.js';
import { workerPositionsLoop } from './positions-loop.js';
import { workerPreflight } from './preflight.js';
import { workerStrategy } from './strategy.js';
import { workerRealFillTracker } from './real-fill-tracker.js';

/**
 * Spawn every worker. Returns the array of promises so engine.stop() can
 * await them all. Each worker handles its own internal reconnect/retry —
 * the promise only settles when the AbortSignal fires (or, rarely, the
 * worker decides to exit, e.g. clob-init with no PRIVATE_KEY).
 */
export function spawnAllWorkers(engine: BotEngine, signal: AbortSignal): Promise<void>[] {
  return [
    workerBinance(engine, signal),
    workerMarketLoop(engine, signal),
    // workerChainlink(engine, signal),
    workerPolyWs(engine, signal),
    workerClobInit(engine, signal),
    workerPositionsLoop(engine, signal),
    workerPreflight(engine, signal),
    workerStrategy(engine, signal),
    workerRealFillTracker(engine, signal),
  ];
}
