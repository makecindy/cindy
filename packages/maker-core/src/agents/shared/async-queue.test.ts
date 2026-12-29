import { describe, expect, it } from 'vitest';

import { createAsyncQueue } from './async-queue.js';

describe('createAsyncQueue', () => {
  it('reports whether a push was accepted', async () => {
    const queue = createAsyncQueue<string>();
    const iterator = queue[Symbol.asyncIterator]();

    expect(queue.push('first')).toBe(true);
    await expect(iterator.next()).resolves.toEqual({ done: false, value: 'first' });

    queue.end();

    expect(queue.push('after-end')).toBe(false);
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('clears queued items without ending the queue', async () => {
    const queue = createAsyncQueue<string>();
    const iterator = queue[Symbol.asyncIterator]();

    expect(queue.push('stale')).toBe(true);
    expect(queue.pending).toBe(1);

    queue.clear();
    expect(queue.pending).toBe(0);

    expect(queue.push('fresh')).toBe(true);
    await expect(iterator.next()).resolves.toEqual({ done: false, value: 'fresh' });

    queue.end();
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('preserves FIFO order and accurate pending count across compaction cycles', async () => {
    const queue = createAsyncQueue<number>();
    const total = 1_500;
    for (let i = 0; i < total; i += 1) {
      expect(queue.push(i)).toBe(true);
    }
    expect(queue.pending).toBe(total);

    const iterator = queue[Symbol.asyncIterator]();
    for (let i = 0; i < 500; i += 1) {
      await expect(iterator.next()).resolves.toEqual({ done: false, value: i });
      expect(queue.pending).toBe(total - i - 1);
    }

    for (let i = total; i < total + 250; i += 1) {
      expect(queue.push(i)).toBe(true);
    }
    queue.end();

    const remaining: number[] = [];
    for await (const value of { [Symbol.asyncIterator]: () => iterator }) {
      remaining.push(value);
    }
    expect(remaining).toHaveLength(total - 500 + 250);
    expect(remaining[0]).toBe(500);
    expect(remaining.at(-1)).toBe(total + 249);
    expect(queue.pending).toBe(0);
  });

  it('wakes multiple concurrent waiters in order and terminates cleanly on end', async () => {
    const queue = createAsyncQueue<string>();
    const iterA = queue[Symbol.asyncIterator]();
    const iterB = queue[Symbol.asyncIterator]();

    const p1 = iterA.next();
    const p2 = iterB.next();
    queue.push('one');
    queue.push('two');
    await expect(p1).resolves.toEqual({ done: false, value: 'one' });
    await expect(p2).resolves.toEqual({ done: false, value: 'two' });

    const p3 = iterA.next();
    const p4 = iterB.next();
    queue.end();
    await expect(p3).resolves.toEqual({ done: true, value: undefined });
    await expect(p4).resolves.toEqual({ done: true, value: undefined });
  });
});
