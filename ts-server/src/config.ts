import { config as loadEnv } from 'dotenv';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/ (tsx) and dist/ (compiled) are one level under ts-server/,
// so one level up lands at ts-server/. Falls back to the project-root .env
// if ts-server/.env doesn't exist, for parity with the Python build.
loadEnv({ path: resolve(__dirname, '../.env') });
loadEnv({ path: resolve(__dirname, '../../.env') });

const env = process.env;
const num = (k: string, d: number) => Number(env[k] ?? d);
const str = (k: string, d: string) => env[k] ?? d;
const bool1 = (k: string, d: string) => (env[k] ?? d) === '1';

// ── Wallet credentials ──────────────────────────────────────────────────────
export const PRIVATE_KEY = str('PRIVATE_KEY', '');
export const WALLET_ADDR = str('WALLET_ADDRESS', '');
export const FUNDER_ADDR = str('FUNDER_ADDRESS', WALLET_ADDR);
export const SIG_TYPE    = num('SIG_TYPE', 0);

// ── Server bind ─────────────────────────────────────────────────────────────
export const SERVER_HOST = str('SERVER_HOST', '127.0.0.1');
export const SERVER_PORT = num('SERVER_PORT', 8000);

// ── Network endpoints ───────────────────────────────────────────────────────
export const CLOB_HOST     = 'https://clob.polymarket.com';
export const GAMMA_HOST    = 'https://gamma-api.polymarket.com';
export const DATA_HOST     = 'https://data-api.polymarket.com';
export const POLY_WS_URL   = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
export const POLY_LIVE_WS  = 'wss://ws-live-data.polymarket.com';
export const BINANCE_WS_URL = 'wss://stream.binance.com:9443/ws/btcusdt@trade';
export const CHAIN_ID      = 137;

// ── BTC price source ────────────────────────────────────────────────────────
// Which feed drives engine.onSpotTick (i.e. state.btcPrice, spotHistory,
// last10Prices, tickSignal, btc_tick broadcast).
//   'binance'   — Binance BTC/USDT @trade WS (sub-second, what we used originally)
//   'chainlink' — Polymarket live-data Chainlink BTC/USD WS (what the market
//                 actually resolves on; slower cadence but matches resolution)
// The non-chosen feed still connects (UI shows its dot, chainlinkPrice still
// tracked for the secondary display) — it just doesn't feed strategy.
const _src = str('BTC_PRICE_SOURCE', 'binance').toLowerCase();
export const BTC_PRICE_SOURCE: 'binance' | 'chainlink' =
  _src === 'chainlink' ? 'chainlink' : 'binance';
export const OUTCOME_TOKEN_DECIMALS = 6;

// ── Strategy v4 (paper) ─────────────────────────────────────────────────────
export const STRAT_ENABLED          = bool1('STRAT_ENABLED', '0');
export const STRAT_SIZE_USD         = num('STRAT_SIZE_USD', 5.0);
export const STRAT_INITIAL_BALANCE  = num('STRAT_INITIAL_BALANCE', 50.0);
export const STRAT_LATENCY_MS       = num('STRAT_LATENCY_MS', 200);

// Polymarket taker-fee rate. Applied on every paper buy AND sell because the
// bot always crosses the spread (lifts asks to enter, hits bids to exit), so
// it is a taker on both legs. Formula: fee = shares × rate × p × (1 − p)
// where p is the share price (0..1). Defaults to 0.07 (the Crypto category
// rate per docs.polymarket.com/trading/fees). Set to 0 to disable.
export const STRAT_FEE_RATE         = num('STRAT_FEE_RATE', 0.07);

// Deprecated env vars (ignored if set): STRAT_TAKE_PROFIT, STRAT_FLUSH_WINDOW_S,
// STRAT_MAX_HOLD_S, STRAT_LOSS_COOLDOWN_S, STRAT_REVERSE_EXIT.

export type StratCfg = {
  avgGap: number;
  targetGapA: number;
  targetGapB: number;
  bSustainSeconds: number;
  minEntryPrice: number;
  maxEntryPrice: number;
  minTimeToClose: number;
  minTimeFromOpen: number;
  deadZone: number;
  // Hedge params (all in cents — divided by 100 at the comparison/fill site)
  hedgeOffset: number;
  hedgeDeltaMain: number;
  hedgeDeltaOpp: number;
  hedgeEmergencyMain: number;
  hedgeEmergencyOpp: number;
  hedgeOppFloor: number;
  hedgeOppFloorTrigger: number;
  // Recovery prices used when emergency fires but the opp leg was never
  // bought at entry. Limit-buy opp at recoveryOppBuy, then limit-sell opp
  // at recoveryOppSell. Both in cents.
  hedgeRecoveryOppBuy:  number;
  hedgeRecoveryOppSell: number;
};

export const STRAT_CFG: StratCfg = {
  avgGap:           num('STRAT_AVG_GAP',             5.0),
  targetGapA:       num('STRAT_TARGET_GAP_A',        10.0),
  targetGapB:       num('STRAT_TARGET_GAP_B',        50.0),
  bSustainSeconds:  num('STRAT_B_SUSTAIN_S',         10.0),
  minEntryPrice:    num('STRAT_MIN_ENTRY_PRICE',     0.40),
  maxEntryPrice:    num('STRAT_MAX_ENTRY_PRICE',     0.90),
  minTimeToClose:   num('STRAT_MIN_TIME_TO_CLOSE_S', 30.0),
  minTimeFromOpen:  num('STRAT_MIN_TIME_FROM_OPEN_S', 30.0),
  deadZone:         num('STRAT_DEAD_ZONE',           10.0),
  hedgeOffset:           num('STRAT_HEDGE_OFFSET',            3),
  hedgeDeltaMain:        num('STRAT_HEDGE_DELTA_MAIN',        15),
  hedgeDeltaOpp:         num('STRAT_HEDGE_DELTA_OPP',         8),
  hedgeEmergencyMain:    num('STRAT_HEDGE_EMERGENCY_MAIN',    51),
  hedgeEmergencyOpp:     num('STRAT_HEDGE_EMERGENCY_OPP',     57),
  hedgeOppFloor:         num('STRAT_HEDGE_OPP_FLOOR',         10),
  hedgeOppFloorTrigger:  num('STRAT_HEDGE_OPP_FLOOR_TRIGGER', 8),
  hedgeRecoveryOppBuy:   num('STRAT_HEDGE_RECOVERY_OPP_BUY',  47),
  hedgeRecoveryOppSell:  num('STRAT_HEDGE_RECOVERY_OPP_SELL', 52),
};
