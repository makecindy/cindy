import { setImmediate as nextTurn } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

import { readV8RetainedHeapBytes, startV8RetainedHeapTracking } from '../v8-retained-heap.js';

const MB = 1024 * 1024;
const usedHeap = () => v8.getHeapStatistics().used_heap_size;

it('reports heap use measured after a full collection instead of garbage still waiting for one', async () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc') as () => void;
  startV8RetainedHeapTracking();
  gc();
  await vi.waitFor(() => expect(readV8RetainedHeapBytes()).toBeGreaterThan(0));

  let garbage: string[][] | undefined = Array.from({ length: 40 }, (_, block) =>
    Array.from({ length: 20_000 }, (_, item) => `${block}:${item}:${'x'.repeat(16)}`));
  const filled = usedHeap();
  expect(garbage).toHaveLength(40);
  garbage = undefined;
  gc();
  await nextTurn();
  await vi.waitFor(() => expect(readV8RetainedHeapBytes()).toBeLessThan(filled - 20 * MB));
  expect(readV8RetainedHeapBytes()).toBeLessThanOrEqual(usedHeap() + 5 * MB);
});
