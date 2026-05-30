import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { loadPersistedState, savePersistedState, PERSISTENCE_PATH } from '../src/persistence.js';

describe('persistence', () => {
  afterEach(() => {
    if (existsSync(PERSISTENCE_PATH)) unlinkSync(PERSISTENCE_PATH);
  });

  it('persists realRealizedPnl alongside paper fields', () => {
    savePersistedState({
      marketHistory: [], marketRotations: [], pnlHistory: [], tradeEvents: [],
      paperBalance: 47.5, paperRealizedPnl: -2.5,
      lastProfitExitTs: 0,
      realRealizedPnl: 3.25,
    });
    const loaded = loadPersistedState();
    expect(loaded).not.toBeNull();
    expect(loaded!.realRealizedPnl).toBeCloseTo(3.25, 6);
    expect(loaded!.paperRealizedPnl).toBeCloseTo(-2.5, 6);
  });

  it('returns realRealizedPnl=0 for older saves without the field', () => {
    const oldShape = {
      schemaVersion: 1,
      savedAt: Date.now() / 1000,
      marketHistory: [], marketRotations: [], pnlHistory: [], tradeEvents: [],
      paperBalance: 50, paperRealizedPnl: 0, lastProfitExitTs: 0,
    };
    writeFileSync(PERSISTENCE_PATH, JSON.stringify(oldShape), 'utf8');
    const loaded = loadPersistedState();
    expect(loaded).not.toBeNull();
    // Loader must coerce missing field to 0.
    expect(loaded!.realRealizedPnl).toBe(0);
  });
});
