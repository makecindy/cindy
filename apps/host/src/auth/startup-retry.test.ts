import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { createStartupRetry } from './startup-retry.ts';

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const starts: number[] = [];
  const state = { wanted: true, busy: false, watching: 0, shown: 'waiting', retryAt: undefined as number | undefined };
  const announced: string[] = [];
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
    retryAt: () => state.retryAt,
    readState: () => ({ shown: state.shown }),
    onStateChanged: () => { announced.push(state.shown); },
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
  return { retry, state, starts, announced, pass, fail, settle, finishStart, untilNext, changeNetwork: () => networkChanged() };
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
    await h.fail();
    const after = h.starts.length;
    await h.pass(100);
    assert.equal(h.starts.length, after, 'the next ones keep their interval');
  });
}

test('an attempt that fails after its next turn has passed is over before another one starts', async (t) => {
  const h = harness(t);
  h.retry.arm();
  await h.untilNext(4);
  await h.fail();
  assert.equal(h.retry.nudge(), true);
  await h.untilNext(3);
  await h.pass(15);
  h.retry.arm();
  assert.deepEqual([h.starts.length, h.retry.isRunning()], [2, true], 'the hurried one has not finished');
  h.finishStart();
  await h.settle();
  assert.deepEqual([h.starts.length, h.retry.isRunning()], [2, false], 'whoever waited for it goes first');
  await h.untilNext(1);
});

test('an account change keeps the next start waiting from the moment it is asked for', async (t) => {
  const h = harness(t);
  h.retry.arm();
  await h.untilNext(4);
  const releases = [h.retry.hold(), h.retry.hold()];
  await h.fail();
  for (const release of releases) {
    assert.equal(h.retry.nudge(), true);
    await h.pass(60);
    assert.equal(h.starts.length, 1);
    release();
  }
  await h.untilNext(6);
});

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
  h.state.wanted = false;
  h.finishStart();
  await h.settle();
  assert.equal(h.retry.isRunning(), false);
  h.state.wanted = true;
  h.retry.arm();
  assert.ok(await h.untilNext(4) <= 4);
});

const DAY = 86_400;
for (const [asked, share, least, most] of [
  [30, 0.5, 45, 46],
  [120, 0, 120, 121],
  [120, 0.5, 150, 151],
  [3 * DAY, 0, 300, 301],
  [3 * DAY, 0.999, 359, 360],
] as const) {
  test(`a service that asks for ${asked} s is asked again after ${least} s when chance gives ${share}`, async (t) => {
    t.mock.method(Math, 'random', () => share);
    const h = harness(t);
    h.retry.arm();
    await h.untilNext(4);
    h.state.retryAt = Date.now() + asked * 1_000;
    await h.fail();
    await h.pass(1);
    h.changeNetwork();
    const gap = 1 + await h.untilNext(400);
    assert.ok(gap >= least && gap <= most, String(gap));
  });
}

for (const [name, retryAt] of [
  ['is already over', 1_700_000_000_000], ['is not a number', Number.NaN], ['never ends', Number.POSITIVE_INFINITY],
  ['is text', 'tomorrow' as unknown as number],
] as const) {
  test(`a wait that ${name} leaves the usual interval`, async (t) => {
    const h = harness(t);
    h.state.retryAt = retryAt;
    h.retry.arm();
    await h.untilNext(4);
    await h.fail();
    const gap = await h.untilNext(7);
    assert.ok(gap >= 3, String(gap));
  });
}

test('opening Cindy again skips only what chance added to the wait the service asked for', async (t) => {
  t.mock.method(Math, 'random', () => 0.9);
  const h = harness(t);
  h.retry.arm();
  await h.untilNext(4);
  h.state.retryAt = Date.now() + 60_000;
  await h.fail();
  await h.pass(70);
  assert.equal(h.starts.length, 1);
  assert.equal(h.retry.nudge(), true);
  assert.equal(h.starts.length, 2);

  h.state.retryAt = Date.now() + 60_000;
  await h.fail();
  await h.pass(20);
  assert.equal(h.retry.nudge(), true);
  await h.pass(39);
  assert.equal(h.starts.length, 2);
  await h.untilNext(2);
});

test('opening Cindy again while the service asks to wait keeps the short intervals that follow', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const h = harness(t);
  h.retry.arm();
  await h.untilNext(4);
  h.state.retryAt = Date.now() + 60_000;
  await h.fail();
  h.retry.nudge();
  h.changeNetwork();
  await h.untilNext(61);
  h.state.retryAt = undefined;
  await h.fail();
  const gap = await h.untilNext(13);
  assert.ok(gap >= 6, String(gap));
});

test('opening Cindy again while the service asks to wait is answered right after that wait', async (t) => {
  const h = harness(t);
  h.retry.arm();
  for (const limit of [4, 7, 13, 121, 241]) {
    await h.untilNext(limit);
    await h.fail();
  }
  await h.untilNext(481);
  h.state.retryAt = Date.now() + 30_000;
  await h.fail();
  await h.pass(5);
  h.retry.nudge();
  await h.pass(24);
  const before = h.starts.length;
  assert.ok(await h.untilNext(5) >= 1);
  assert.equal(h.starts.length, before + 1);
});

test('open windows are told once when an attempt changes what they show, and not when it fails the same way', async (t) => {
  const h = harness(t);
  h.retry.arm();
  await h.untilNext(4);
  await h.fail();
  assert.deepEqual(h.announced, []);
  await h.untilNext(7);
  h.state.shown = 'another reason';
  await h.fail();
  assert.deepEqual(h.announced, ['another reason']);
  await h.untilNext(13);
  h.retry.stop();
  h.state.shown = 'closing';
  h.finishStart();
  await h.settle();
  assert.deepEqual(h.announced, ['another reason']);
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
