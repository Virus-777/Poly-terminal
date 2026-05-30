import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
// Both `src/` (tsx) and `dist/` (compiled) sit one level under ts-server/, so
// one level up always lands at ts-server/.
const STATE_PATH = resolve(__dirname, '../.state.json');
const TMP_PATH   = STATE_PATH + '.tmp';

const SCHEMA_VERSION  = 1;
const MAX_AGE_SECONDS = 86_400 * 7;   // ignore persisted state older than 7 days

export type PersistedTradeEvent = {
  ts:    number;
  side:  'up' | 'down';
  kind:  'buy' | 'sell';
  price: number;
  label: string;
};

export type PersistedState = {
  schemaVersion:    number;
  savedAt:          number;
  marketHistory:    [number, number, number][];
  marketRotations:  number[];
  pnlHistory:       [number, number][];
  tradeEvents:      PersistedTradeEvent[];
  paperBalance:     number;
  paperRealizedPnl: number;
  lastProfitExitTs: number;
  realRealizedPnl:  number;
};

/**
 * Load persisted engine state from disk. Returns null if the file is missing,
 * malformed, schema-mismatched, or older than MAX_AGE_SECONDS — caller treats
 * null as "start fresh".
 */
export function loadPersistedState(): PersistedState | null {
  try {
    if (!existsSync(STATE_PATH)) return null;
    const raw    = readFileSync(STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as PersistedState;
    if (parsed.schemaVersion !== SCHEMA_VERSION) return null;
    if (typeof parsed.savedAt !== 'number') return null;
    if (Date.now() / 1000 - parsed.savedAt > MAX_AGE_SECONDS) return null;
    if (typeof parsed.realRealizedPnl !== 'number') parsed.realRealizedPnl = 0;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persist engine state to disk via a tmp-file + rename so a crash mid-write
 * can't corrupt the file. All errors swallowed — a failed save should never
 * crash the engine.
 */
export function savePersistedState(
  state: Omit<PersistedState, 'schemaVersion' | 'savedAt'>,
): void {
  try {
    const full: PersistedState = {
      schemaVersion: SCHEMA_VERSION,
      savedAt:       Date.now() / 1000,
      ...state,
    };
    writeFileSync(TMP_PATH, JSON.stringify(full), 'utf8');
    renameSync(TMP_PATH, STATE_PATH);
  } catch {
    /* swallow */
  }
}

export const PERSISTENCE_PATH = STATE_PATH;
