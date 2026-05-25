import { describe, it, expect } from 'vitest';
import { SubscriberQueue } from '../src/util/pubsub.js';

describe('SubscriberQueue', () => {
  it('take resolves with previously pushed value', async () => {
    const q = new SubscriberQueue<number>(8);
    q.push(1);
    expect(await q.take()).toBe(1);
  });

  it('take suspends until push arrives', async () => {
    const q = new SubscriberQueue<number>(8);
    const p = q.take();
    setTimeout(() => q.push(42), 5);
    expect(await p).toBe(42);
  });

  it('drops oldest when full', async () => {
    const q = new SubscriberQueue<number>(3);
    q.push(1); q.push(2); q.push(3); q.push(4);
    expect(await q.take()).toBe(2);
    expect(await q.take()).toBe(3);
    expect(await q.take()).toBe(4);
  });

  it('close rejects pending take', async () => {
    const q = new SubscriberQueue<number>(8);
    const p = q.take();
    q.close();
    await expect(p).rejects.toThrow();
  });
});
