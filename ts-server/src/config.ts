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
// STRAT_INITIAL_BALANCE is the only strategy var that's read once at engine
// start — editing it later wouldn't reset the live paperBalance, so it stays
// as a module-level const. Everything else moved into STRAT_CFG so it can be
// mutated live by the dashboard config modal.
export const STRAT_INITIAL_BALANCE = num('STRAT_INITIAL_BALANCE', 50.0);

// Deprecated env vars (ignored if set): STRAT_TAKE_PROFIT, STRAT_FLUSH_WINDOW_S,
// STRAT_MAX_HOLD_S, STRAT_LOSS_COOLDOWN_S, STRAT_REVERSE_EXIT.

export type StratCfg = {
  // Master enable. 0 = strategy worker skips every tick (bot is dormant but
  // engine + UI keep running). Toggleable live.
  enabled: boolean;
  // Paper / real toggle. true = simulate fills locally; false = route real
  // orders via @polymarket/clob-client-v2. Live-editable, but only takes
  // effect on the NEXT pair entry — open pairs finish in whichever mode they
  // were entered.
  paperMode: boolean;
  // Dollar size per entry (main leg notional).
  sizeUsd: number;
  // Simulated round-trip latency from strategy decision to main-leg fill (ms).
  latencyMs: number;
  // Polymarket taker fee rate (0..1). Applied on every paper fill.
  feeRate: number;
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
  // Direction-gated emergency: emergency fires only when (main bid ≤ 0.52)
  // AND BTC has crossed target in the wrong direction by ≥ this many dollars.
  // (For a DOWN main: btc > target + buffer. For an UP main: btc < target − buffer.)
  // 0 = "any crossing counts as a thesis break". Higher values require a
  // larger move past target before bailing. In dollars (BTC units).
  emergencyReversalBuffer: number;
  // Hold-to-resolution gate: once a pair is open, NO sells (profit, emergency,
  // post-emergency opp sell) fire inside the last N seconds of the window.
  // Just hold and let resolution decide. Resolution payouts still happen.
  holdFinalSeconds: number;
  // Emergency threshold for UNHEDGED main (opp leg never bought). The spec
  // calls for a wider safety net here than the hedged case — a limit sell at
  // 30¢ that only fires on a catastrophic drop, while normal volatility holds
  // through to either profit exit or resolution. In cents.
  unhedgedEmergencyMain: number;
  // After every profit exit, suppress new entries (BuyPair) for this many
  // seconds. Prevents whipsaw re-entry into a market that just paid us out.
  profitCooldownSeconds: number;
};

export const STRAT_CFG: StratCfg = {
  enabled:          bool1('STRAT_ENABLED',           '0'),
  paperMode:        bool1('PAPER_MODE',              '1'),
  sizeUsd:          num('STRAT_SIZE_USD',            5.0),
  latencyMs:        num('STRAT_LATENCY_MS',          200),
  feeRate:          num('STRAT_FEE_RATE',            0.07),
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
  emergencyReversalBuffer: num('STRAT_EMERGENCY_REVERSAL_BUFFER', 0),
  holdFinalSeconds:        num('STRAT_HOLD_FINAL_SECONDS', 30),
  unhedgedEmergencyMain:   num('STRAT_UNHEDGED_EMERGENCY_MAIN', 30),
  profitCooldownSeconds:   num('STRAT_PROFIT_COOLDOWN_S', 10),
};

// ── Live-edit metadata + mutator ────────────────────────────────────────────
// The dashboard renders one input per field using these labels/sections/units
// for human context. Order in this object controls modal field order.
export type StratFieldKind = 'bool' | 'number';
export type StratFieldMeta = {
  label:       string;
  section:     string;
  unit:        string;       // suffix shown in the input row (¢, $, s, '')
  kind:        StratFieldKind;
  description: string;
};
export const STRAT_META: Record<keyof StratCfg, StratFieldMeta> = {
  enabled:                 { label: 'Strategy enabled',       section: 'Master',       unit: '',  kind: 'bool',   description: 'Master switch. When off the strategy worker skips every tick; engine + UI keep running.' },
  paperMode:               { label: 'Paper mode',             section: 'Master',       unit: '',  kind: 'bool',   description: 'Off = route real orders via Polymarket SDK (FAK market, GTC limits). On = simulate locally. Live-editable, but only takes effect on the NEXT pair entry — open pairs finish in whichever mode they were entered.' },
  sizeUsd:                 { label: 'Entry size',              section: 'Sizing',       unit: '$', kind: 'number', description: 'USD notional per main-leg entry. Polymarket min order is $5.' },
  latencyMs:               { label: 'Fill latency',            section: 'Sizing',       unit: 'ms', kind: 'number', description: 'Simulated round-trip from strategy decision to main-leg paper fill.' },
  feeRate:                 { label: 'Taker fee rate',          section: 'Sizing',       unit: '',  kind: 'number', description: '0..1 fraction. fee = shares × rate × p × (1−p). 0.07 = Polymarket Crypto.' },
  avgGap:                  { label: 'Strategy A avg gap',      section: 'Strategy A',   unit: '$', kind: 'number', description: '|btc − avg10| threshold; current BTC vs short-term mean.' },
  targetGapA:              { label: 'Strategy A target gap',   section: 'Strategy A',   unit: '$', kind: 'number', description: '|avg10 − target| threshold; mean vs window-open snapshot.' },
  targetGapB:              { label: 'Strategy B band',         section: 'Strategy B',   unit: '$', kind: 'number', description: '|btc − target| threshold to start the sustained-breakout band.' },
  bSustainSeconds:         { label: 'Strategy B sustain',      section: 'Strategy B',   unit: 's', kind: 'number', description: 'Required continuous duration inside the band before B fires.' },
  minEntryPrice:           { label: 'Min entry price',         section: 'Entry filters', unit: '', kind: 'number', description: 'Main-leg best-ask floor (0..1). Filters out lottery-priced entries.' },
  maxEntryPrice:           { label: 'Max entry price',         section: 'Entry filters', unit: '', kind: 'number', description: 'Main-leg best-ask ceiling (0..1). Above this, scalp economics break.' },
  minTimeToClose:          { label: 'Min time to close',       section: 'Entry filters', unit: 's', kind: 'number', description: 'Don’t enter inside the last N seconds of the window.' },
  minTimeFromOpen:         { label: 'Min time from open',      section: 'Entry filters', unit: 's', kind: 'number', description: 'Don’t enter inside the first N seconds of the window.' },
  deadZone:                { label: 'Dead zone',               section: 'Entry filters', unit: '$', kind: 'number', description: 'Skip entries when |btc − target| is below this.' },
  hedgeOffset:             { label: 'Hedge offset',            section: 'Hedge sizing', unit: '¢', kind: 'number', description: 'oppLimit = (99 − mainCents − offset)/100. Higher = cheaper hedge attempt.' },
  hedgeDeltaMain:          { label: 'Profit Δ (main)',         section: 'Profit exit',  unit: '¢', kind: 'number', description: 'Main sells at entry + this many cents when bid crosses up.' },
  hedgeDeltaOpp:           { label: 'Profit Δ (opp)',          section: 'Profit exit',  unit: '¢', kind: 'number', description: 'Opp sells at (100 − mainEntryCents − this) on profit exit.' },
  hedgeOppFloor:           { label: 'Opp sell floor',          section: 'Profit exit',  unit: '¢', kind: 'number', description: 'Minimum opp sell price on profit when natural inverse is too low.' },
  hedgeOppFloorTrigger:    { label: 'Opp floor trigger',       section: 'Profit exit',  unit: '¢', kind: 'number', description: 'If (100 − mainSellCents) < this, opp sells at the floor.' },
  hedgeEmergencyMain:      { label: 'Emergency main sell',     section: 'Emergency',    unit: '¢', kind: 'number', description: 'Main sells here when bid hits this price (and gate opens).' },
  hedgeEmergencyOpp:       { label: 'Emergency opp sell',      section: 'Emergency',    unit: '¢', kind: 'number', description: 'Post-emergency opp pending-sell limit (when opp was already held).' },
  emergencyReversalBuffer: { label: 'Reversal buffer',         section: 'Emergency',    unit: '$', kind: 'number', description: 'Emergency fires only when BTC crossed target the wrong way by ≥ this many dollars. 0 = any crossing.' },
  holdFinalSeconds:        { label: 'Hold-to-resolution',      section: 'Risk',         unit: 's', kind: 'number', description: 'Inside the last N seconds of a window, suppress all sells. Let resolution decide.' },
  unhedgedEmergencyMain:   { label: 'Unhedged emergency',      section: 'Risk',         unit: '¢', kind: 'number', description: 'Emergency main-sell threshold when opp leg was never bought. Wider safety net (catastrophic-drop floor) vs the hedged 52¢.' },
  profitCooldownSeconds:   { label: 'Profit cooldown',         section: 'Risk',         unit: 's', kind: 'number', description: 'After every profit exit, block new BuyPair entries for this many seconds (prevents whipsaw re-entry).' },
};

/**
 * Apply a partial update to STRAT_CFG in place. Unknown keys and type
 * mismatches are silently dropped. Returns the keys that actually changed.
 */
export function updateStratCfg(updates: Partial<StratCfg>): (keyof StratCfg)[] {
  const changed: (keyof StratCfg)[] = [];
  const cfg = STRAT_CFG as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(updates)) {
    if (!(k in STRAT_META)) continue;
    const expected = STRAT_META[k as keyof StratCfg].kind;
    const ok = (expected === 'bool' && typeof v === 'boolean')
            || (expected === 'number' && typeof v === 'number' && Number.isFinite(v));
    if (!ok) continue;
    if (cfg[k] === v) continue;
    cfg[k] = v;
    changed.push(k as keyof StratCfg);
  }
  return changed;
}
