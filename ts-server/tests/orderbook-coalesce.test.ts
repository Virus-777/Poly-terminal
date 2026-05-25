import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BotEngine } from '../src/engine.js';

describe('orderbook coalescer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('collapses a burst of dirty marks into one event', async () => {
    const eng = new BotEngine();
    const q = eng.subscribe();
    eng.state.upBids = new Map([[0.40, 100]]);
    eng.state.upAsks = new Map([[0.45, 100]]);

    eng.markOrderBookDirty();
    vi.advanceTimersByTime(20);
    eng.state.upAsks = new Map([[0.46, 50]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(20);
    eng.state.upAsks = new Map([[0.47, 25]]);
    eng.markOrderBookDirty();

    vi.advanceTimersByTime(150);

    // Drain the queue with real timers so take() promises resolve
    vi.useRealTimers();
    const events: any[] = [];
    while (true) {
      const ev = await Promise.race([
        q.take(),
        new Promise((res) => setTimeout(() => res(null), 30)),
      ]);
      if (ev === null) break;
      events.push(ev);
    }
    const obs = events.filter((e: any) => e.type === 'orderbook');
    expect(obs.length).toBe(1);
    expect(obs[0].data.up_asks).toEqual([[0.47, 25]]);
  });
});
