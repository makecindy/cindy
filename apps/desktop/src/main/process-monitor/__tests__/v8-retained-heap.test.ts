import { PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { readV8RetainedHeapBytes, startV8RetainedHeapTracking } from '../v8-retained-heap.js';

const MB = 1024 * 1024;
const BLOCK_MB = 40;
const allocateBlock = () => new Array<number>(BLOCK_MB * MB / 8).fill(1.5);
let collect: (options?: { type: 'minor' }) => void;

function readRetained(): number {
  const bytes = readV8RetainedHeapBytes();
  if (bytes === undefined) throw new Error('no full collection recorded');
  return bytes;
}

function nextGcNotification(): Promise<void> {
  return new Promise(resolve => {
    const observer = new PerformanceObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe({ entryTypes: ['gc'] });
  });
}

beforeAll(() => {
  v8.setFlagsFromString('--expose-gc');
  collect = vm.runInNewContext('gc') as typeof collect;
  startV8RetainedHeapTracking();
});

afterEach(() => { vi.restoreAllMocks(); });

it('follows retained objects up and down across full collections', () => {
  collect();
  const before = readRetained();
  const held = [allocateBlock()];
  collect();
  expect(readRetained() - before).toBeGreaterThan((BLOCK_MB - 10) * MB);
  held.pop();
  collect();
  expect(readRetained() - before).toBeLessThan(10 * MB);
});

it('leaves out garbage allocated after the collection finished, before and after the notification arrives', async () => {
  collect();
  const before = readRetained();
  const notified = nextGcNotification();
  collect();
  let garbage: number[] | undefined = allocateBlock();
  expect(garbage).toHaveLength(BLOCK_MB * MB / 8);
  garbage = undefined;
  expect(v8.getHeapStatistics().used_heap_size - before).toBeGreaterThan((BLOCK_MB - 10) * MB);
  expect(readRetained() - before).toBeLessThan(10 * MB);
  await notified;
  expect(readRetained() - before).toBeLessThan(10 * MB);
});

it('keeps the last full reading through a minor collection', () => {
  collect();
  const before = readRetained();
  const held = allocateBlock();
  collect({ type: 'minor' });
  expect(readRetained()).toBe(before);
  expect(held).toHaveLength(BLOCK_MB * MB / 8);
});

it('drops the last reading when a full collection was notified but not recorded, until the next one', async () => {
  collect();
  readRetained();
  const stop = v8.GCProfiler.prototype.stop;
  const notified = nextGcNotification();
  vi.spyOn(v8.GCProfiler.prototype, 'stop').mockImplementationOnce(function (this: v8.GCProfiler) {
    const result = stop.call(this);
    collect();
    return result;
  });
  readRetained();
  await notified;
  expect(readV8RetainedHeapBytes()).toBeUndefined();
  collect();
  expect(readRetained()).toBeGreaterThan(0);
});

it('keeps a reading taken before its own notification arrives', async () => {
  const notified = nextGcNotification();
  collect();
  const reading = readRetained();
  await notified;
  expect(readRetained()).toBe(reading);
});
