import { makeDeferred, type Deferred } from './deferred.js';

export class SubscriberQueue<T> {
  private buffer: T[] = [];
  private pendingTake: Deferred<T> | null = null;
  private closed = false;

  constructor(private readonly maxSize: number = 256) {}

  push(value: T): void {
    if (this.closed) return;
    if (this.pendingTake) {
      const d = this.pendingTake;
      this.pendingTake = null;
      d.resolve(value);
      return;
    }
    if (this.buffer.length >= this.maxSize) {
      this.buffer.shift();
    }
    this.buffer.push(value);
  }

  take(): Promise<T> {
    if (this.closed) return Promise.reject(new Error('queue closed'));
    if (this.buffer.length > 0) {
      return Promise.resolve(this.buffer.shift()!);
    }
    this.pendingTake = makeDeferred<T>();
    return this.pendingTake.promise;
  }

  close(): void {
    this.closed = true;
    if (this.pendingTake) {
      const d = this.pendingTake;
      this.pendingTake = null;
      d.reject(new Error('queue closed'));
    }
    this.buffer.length = 0;
  }
}
