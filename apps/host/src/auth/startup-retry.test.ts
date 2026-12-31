import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { createStartupRetry } from './startup-retry.ts';

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const starts: number[] = [];
  const state = { wanted: true, busy: false, watching: 0 };
  let networkChanged = () => {};
  let finish = () => {};
  let elapsed = 0;
  const retry = createStartupRetry({
    start: () => {
      starts.push(elapsed);
      return new Promise<void>(resolve => { finish = resolve; });
    },
    wanted: () => state.wanted,
    busy: () => state.busy,
    watchNetwork: (onChange) => {
      state.watching++;
      networkChanged = onChange;
      return () => { state.watching--; };
    },
  });
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second++) {
      elapsed++;
      t.mock.timers.tick(1_000);
      await Promise.resolve();
    }
  };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const finishStart = () => finish();
  const fail = async () => { retry.arm(); finish(); await settle(); };
  const untilNext = async (limit: number) => {
    const seen = starts.length;
    const from = elapsed;
    while (starts.length === seen && elapsed - from < limit) await pass(1);
    assert.ok(starts.length > seen, `no start within ${limit} s`);
    return elapsed - from;
  };
  return { retry, state, starts, pass, fail, settle, finishStart, untilNext, changeNetwork: () => networkChanged() };
}

test('waits longer after each failed start, up to ten minutes, and never starts twice at once', async (t) => {
  const h = harness(t);
  h.retry.arm();
  const gaps = [await h.untilNext(4)];
  await h.pass(900);
  assert.equal(h.starts.length, 1, 'the first one has not finished');
  for (const limit of [7, 13, 121, 241, 481, 601, 601]) {
    await h.fail();
    gaps.push(await h.untilNext(limit));
  }
  assert.ok(gaps[2]! < 13 && gaps[3]! >= 60 && gaps[4]! >= 120 && gaps[5]! >= 240 && gaps[6]! >= 300 && gaps[7]! >= 300, String(gaps));
});

for (const [name, signal] of [
  ['the network changes', (h: ReturnType<typeof harness>) => { h.changeNetwork(); }],
  ['Cindy is opened again', (h: ReturnType<typeof harness>) => { assert.equal(h.retry.nudge(), true); }],
] as const) {
  test(`starts at once when ${name}, however long the current wait is`, async (t) => {
    const h = harness(t);
    h.retry.arm();
    for (const limit of [4, 7, 13, 121, 241]) {
      await h.untilNext(limit);
      await h.fail();
    }
    const before = h.starts.length;
    signal(h);
    assert.ok(await h.untilNext(3) <= 3);
    await h.fail();
    for (let second = 0; second < 60; second++) { signal(h); await h.pass(1); }
    assert.ok(h.starts.length - before <= 3, 'repeated signals do not start it over and over');
  });
}

test('leaves an account change alone and stops once a start is no longer needed', async (t) => {
  const h = harness(t);
  h.state.busy = true;
  h.retry.arm();
  await h.pass(30);
  assert.equal(h.starts.length, 0);
  h.state.busy = false;
  await h.untilNext(5);
  await h.fail();
  assert.equal(h.state.watching, 1);
  h.state.wanted = false;
  await h.pass(20);
  assert.equal(h.starts.length, 1);
  assert.equal(h.state.watching, 0);
  assert.equal(h.retry.nudge(), false);
});

test('a finished start begins the next series from the shortest wait', async (t) => {
  const h = harness(t);
  h.retry.arm();
  for (const limit of [4, 7, 13, 121]) {
    await h.untilNext(limit);
    await h.fail();
  }
  await h.untilNext(241);
  h.finishStart();
  await h.settle();
  assert.equal(h.retry.isRunning(), false);
  h.retry.arm();
  assert.ok(await h.untilNext(4) <= 4);
});

test('nothing starts after the Host begins to stop', async (t) => {
  const h = harness(t);
  h.retry.arm();
  h.retry.stop();
  assert.equal(h.state.watching, 0);
  h.retry.arm();
  assert.equal(h.retry.nudge(), false);
  await h.pass(900);
  assert.deepEqual(h.starts, []);
});

test('a clock set back while waiting does not lengthen the wait', async (t) => {
  const h = harness(t);
  h.retry.arm();
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() - 8 * 3_600_000);
  await h.untilNext(9);
});
