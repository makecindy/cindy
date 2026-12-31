import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createShareRecoveryRetry,
  DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS,
  type ShareRecoveryRetryTimers,
} from './providerShareRecoveryRetryCore.ts';

function fakeTimers() {
  let nextId = 1;
  const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
  const cleared: number[] = [];
  const timers: ShareRecoveryRetryTimers = {
    set(fn, ms) {
      const id = nextId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clear(handle) {
      const id = handle as number;
      cleared.push(id);
      const index = scheduled.findIndex(item => item.id === id);
      if (index >= 0) scheduled.splice(index, 1);
    },
  };
  return { timers, scheduled, cleared };
}

test('recovery retry backs off monotonically, caps attempts, and stops scheduling after success', async () => {
  const { timers, scheduled } = fakeTimers();
  let runs = 0;
  let succeedOn = 99;
  const retry = createShareRecoveryRetry({
    timers,
    canRetry: () => true,
    async run() {
      runs++;
      return runs >= succeedOn;
    },
  });

  retry.failed();
  const seenDelays: number[] = [];
  while (scheduled.length > 0) {
    assert.equal(scheduled.length, 1);
    const entry = scheduled.shift()!;
    seenDelays.push(entry.ms);
    entry.fn();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(seenDelays, [...DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS]);
  assert.equal(runs, DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS.length);
  assert.equal(scheduled.length, 0);

  retry.reset();
  runs = 0;
  succeedOn = 2;
  retry.failed();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.ms, DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS[0]);
  scheduled.shift()!.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.ms, DEFAULT_SHARE_RECOVERY_RETRY_DELAYS_MS[1]);
  scheduled.shift()!.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 2);
  assert.equal(scheduled.length, 0);
});

test('signal preempts armed timer, enforces single-flight, and respects signal retry cap', async () => {
  const { timers, scheduled, cleared } = fakeTimers();
  const gate = Promise.withResolvers<boolean>();
  let runs = 0;
  const retry = createShareRecoveryRetry({
    timers,
    delaysMs: [1_000],
    maxSignalRetries: 2,
    canRetry: () => true,
    async run() {
      runs++;
      if (runs === 1) return gate.promise;
      return false;
    },
  });

  retry.signal();
  assert.equal(runs, 0);

  retry.failed();
  assert.equal(scheduled.length, 1);
  const timerId = scheduled[0]!.id;
  retry.signal();
  assert.deepEqual(cleared, [timerId]);
  assert.equal(scheduled.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);

  retry.signal();
  retry.signal();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);

  gate.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 2);
  assert.equal(scheduled.length, 1);

  retry.signal();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 2);
});

test('cancel, stop, and ineligibility clear timers and ignore late in-flight completions', async () => {
  const { timers, scheduled, cleared } = fakeTimers();
  let eligible = true;
  let runs = 0;
  let active = Promise.withResolvers<boolean>();
  const retry = createShareRecoveryRetry({
    timers,
    delaysMs: [500, 1_000],
    canRetry: () => eligible,
    async run() {
      runs++;
      return active.promise;
    },
  });

  retry.failed();
  assert.equal(scheduled.length, 1);
  const firstId = scheduled[0]!.id;
  retry.cancel();
  assert.equal(scheduled.length, 0);
  assert.deepEqual(cleared, [firstId]);

  retry.failed();
  assert.equal(scheduled.length, 1);
  scheduled.shift()!.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);

  eligible = false;
  active.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduled.length, 0);

  eligible = true;
  active = Promise.withResolvers<boolean>();
  retry.failed();
  assert.equal(scheduled.length, 1);
  scheduled.shift()!.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 2);
  retry.stop();
  active.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduled.length, 0);

  retry.failed();
  retry.signal();
  assert.equal(scheduled.length, 0);
  assert.equal(runs, 2);
});

test('signal arriving during an external refresh triggers one retry only if the external refresh fails', async () => {
  const { timers, scheduled } = fakeTimers();
  let runs = 0;
  const retry = createShareRecoveryRetry({
    timers,
    delaysMs: [500],
    maxSignalRetries: 2,
    canRetry: () => true,
    async run() {
      runs++;
      return true;
    },
  });

  retry.begin();
  retry.signal();
  assert.equal(runs, 0);
  retry.succeeded();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 0);
  assert.equal(scheduled.length, 0);

  retry.begin();
  retry.signal();
  retry.failed();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
  assert.equal(scheduled.length, 0);
});

test('queued launch microtask skips run after same-turn stop, cancel, ineligibility, or begin', async () => {
  for (const action of ['stop', 'cancel', 'ineligible', 'begin'] as const) {
    const { timers, scheduled } = fakeTimers();
    let eligible = true;
    let runs = 0;
    const retry = createShareRecoveryRetry({
      timers,
      delaysMs: [500],
      maxSignalRetries: 2,
      canRetry: () => eligible,
      async run() {
        runs++;
        return false;
      },
    });
    retry.failed();
    assert.equal(scheduled.length, 1);
    retry.signal();
    if (action === 'stop') retry.stop();
    else if (action === 'cancel') retry.cancel();
    else if (action === 'ineligible') eligible = false;
    else retry.begin();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs, 0);
    if (action === 'begin') {
      retry.failed();
      assert.equal(scheduled.length, 1);
    } else {
      assert.equal(scheduled.length, 0);
    }
  }
});
