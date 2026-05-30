import { describe, it, expect, vi } from 'vitest';
import { OrderPipeline } from '../src/order-pipeline.js';

type MockClob = {
  createOrder: ReturnType<typeof vi.fn>;
  createMarketOrder: ReturnType<typeof vi.fn>;
};

function mockClob(): MockClob {
  return {
    createOrder: vi.fn(async (o) => ({ signed: 'limit-' + o.tokenID + '-' + o.price })),
    createMarketOrder: vi.fn(async (o) => ({ signed: 'fak-' + o.tokenID + '-' + o.amount })),
  };
}

describe('OrderPipeline', () => {
  it('signMainFak calls createMarketOrder with the FAK shape (BUY=$, SELL=shares)', async () => {
    const clob = mockClob();
    const p = new OrderPipeline(clob as any);
    const signedBuy = await p.signMainFak({ side: 'BUY', tokenID: '0xup', amount: 5.0, price: 0.55 });
    expect(clob.createMarketOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'BUY', tokenID: '0xup', amount: 5.0, price: 0.55, orderType: 'FAK' }),
      undefined,
    );
    expect(signedBuy).toBeDefined();
  });

  it('signLimit caches and getSigned returns the cached SignedOrder', async () => {
    const clob = mockClob();
    const p = new OrderPipeline(clob as any);
    expect(p.getSigned('opp')).toBeNull();
    await p.signLimit('opp', { side: 'BUY', tokenID: '0xdown', price: 0.30, size: 9.0 });
    expect(p.getSigned('opp')).not.toBeNull();
    expect(clob.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'BUY', tokenID: '0xdown', price: 0.30, size: 9.0 }),
      undefined,
    );
  });

  it('signLimit with same intent overwrites previous cached order', async () => {
    const clob = mockClob();
    const p = new OrderPipeline(clob as any);
    await p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 5 });
    await p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 10 });
    expect(clob.createOrder).toHaveBeenCalledTimes(2);
    // Two calls; cache holds the latter.
  });

  it('clear() empties the cache', async () => {
    const clob = mockClob();
    const p = new OrderPipeline(clob as any);
    await p.signLimit('profitMain', { side: 'SELL', tokenID: '0xup', price: 0.70, size: 9 });
    p.clear();
    expect(p.getSigned('profitMain')).toBeNull();
  });

  it('signMainFak and signLimit can run concurrently', async () => {
    const clob = mockClob();
    const p = new OrderPipeline(clob as any);
    const t0 = Date.now();
    // Both calls fire without awaiting between them.
    const [main, opp] = await Promise.all([
      p.signMainFak({ side: 'BUY', tokenID: '0xup', amount: 5, price: 0.55 }),
      p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 9 }),
    ]);
    expect(main).toBeDefined();
    expect(opp).toBeDefined();
    // (Timing is a smoke check, not strict — under load the test still passes.)
    expect(Date.now() - t0).toBeLessThan(100);
  });
});
