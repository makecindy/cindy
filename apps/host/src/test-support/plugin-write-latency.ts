import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

export function measurePreferenceWrite(t: TestContext, op: string) {
  const waits: number[] = [];
  let writing = false;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const wait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (array: Int32Array, index: number, value: number, timeout?: number) => {
      const trace = writing && new Error().stack;
      const before = performance.now();
      const result = wait(array, index, value, timeout);
      if (trace && trace.includes('test-slow-fs.ts') && trace.includes('override-settings-file.ts') && result === 'timed-out')
        waits.push(performance.now() - before);
      return result;
    });
  }
  return {
    measure(write: () => void) {
      writing = true;
      try { write(); } finally { writing = false; }
    },
    verify() {
      if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
      t.diagnostic(JSON.stringify({ op, pid: process.pid, seed: process.env.CINDY_TEST_SLOW_FS_SEED, waits }));
      if (Number(process.env.CINDY_TEST_SLOW_FS_MIN_MS) > 0) assert.ok(waits.some(ms => ms > 0));
    },
  };
}
