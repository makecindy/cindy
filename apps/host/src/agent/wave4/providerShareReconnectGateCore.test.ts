import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createProviderShareReconnectGate, RECONNECT_GATE_ABORT_RETRY, type ReconnectGateLifecycle } from './providerShareReconnectGateCore.ts';

const ACCESS = { shareId: 'share-a', memberId: 'member-a', providerId: 'anthropic' };
const PEER = 'guest-peer';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

type PendingAbort = { resolve(): void; reject(error: Error): void };

function harness(t: TestContext, options: { online?: boolean; manualAborts?: boolean; onAbortSettled?: () => void } = {}) {
  const pendingAborts: PendingAbort[] = [];
  const state = {
    online: options.online ?? true, sequence: 0, lastRead: 0, complete: true, nextComplete: true, failNext: 0,
    hold: null as ReturnType<typeof deferred> | null, inner: true,
    refreshes: 0, aborts: 0, abortFails: 0, reconnects: 0, abortSettledCalls: 0,
  };
  let reading: Promise<void> | null = null;
  let handles = 0;
  const timers = new Map<number, { work: () => void; ms: number }>();
  const delays: number[] = [];
  const warnings: string[] = [];
  function read(): Promise<void> {
    if (reading) return reading;
    const sequence = ++state.sequence;
    const hold = state.hold;
    reading = (async () => {
      await hold?.promise;
      await Promise.resolve();
      if (state.failNext > 0) { state.failNext--; state.complete = false; }
      else state.complete = state.nextComplete;
      state.lastRead = sequence;
    })().finally(() => { reading = null; });
    return reading;
  }
  const grant = () => ({ access: ACCESS, assertCurrent() { if (!state.inner) throw new Error('inner expired'); } });
  const lifecycle: ReconnectGateLifecycle & { extra: string } = {
    extra: 'kept',
    guestAccess: () => ({ access: ACCESS }),
    captureGuest: grant,
    captureExecutionGuest: grant,
    accessStamp: () => 'inner',
    refresh: async () => { state.refreshes++; await read(); },
    complete: () => (state.complete ? [] : null),
    lastReadFinished: () => state.lastRead,
  };
  const listeners = new Set<() => void>();
  const gate = createProviderShareReconnectGate(lifecycle, {
    online: () => state.online,
    onOnlineChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    readSequence: () => state.sequence,
    async abortGuests() {
      state.aborts++;
      if (options.manualAborts) {
        await new Promise<void>((resolve, reject) => { pendingAborts.push({ resolve, reject: error => reject(error) }); });
        return;
      }
      if (state.abortFails > 0) { state.abortFails--; throw new Error('abort failed'); }
    },
    reconnected: () => { state.reconnects++; },
    onAbortSettled: () => { state.abortSettledCalls++; options.onAbortSettled?.(); },
    timers: {
      set(work, ms) { const id = ++handles; timers.set(id, { work, ms }); delays.push(ms); return id; },
      clear(handle) { timers.delete(handle as number); },
    },
    warn: message => { warnings.push(message); },
  });
  t.after(() => gate.stop());
  const view = gate.view(lifecycle);
  const relay = (online: boolean) => { state.online = online; for (const listener of [...listeners]) listener(); };
  const fire = async () => {
    const [id, entry] = [...timers.entries()][0] ?? [];
    assert.ok(id !== undefined && entry, 'a retry is scheduled');
    timers.delete(id);
    entry.work();
    await settle();
  };
  return { state, gate, view, relay, read, listeners, pendingAborts, timers, delays, warnings, fire };
}

test('the guest view keeps every other lifecycle member and opens only after a read that began after the gate', async t => {
  const h = harness(t);
  assert.equal(h.view.extra, 'kept');
  assert.equal(h.gate.open(), false, 'no owner list has been read since the gate was created');
  assert.deepEqual(h.view.guestAccess(PEER), { denied: 'host-not-running' });
  await h.read();
  assert.equal(h.gate.open(), true);
  assert.deepEqual(h.view.guestAccess(PEER), { access: ACCESS });
  assert.equal(h.view.accessStamp(), '0:inner');
});

test('a relay drop refuses every guest admission, expires grants captured before it and aborts the guest runs', async t => {
  const h = harness(t);
  await h.read();
  const guest = h.view.captureGuest(PEER);
  const execution = h.view.captureExecutionGuest(PEER);
  guest.assertCurrent();
  execution.assertCurrent();
  h.relay(false);
  await settle();
  assert.equal(h.state.aborts, 1);
  assert.deepEqual(h.view.guestAccess(PEER), { denied: 'host-not-running' });
  assert.throws(() => h.view.captureGuest(PEER), /Share guest unavailable/);
  assert.throws(() => h.view.captureExecutionGuest(PEER), /Share member unavailable/);
  assert.equal(h.view.accessStamp(), null);
  assert.throws(() => guest.assertCurrent(), /Share guest authorization expired/);
  assert.throws(() => execution.assertCurrent(), /Share execution authorization expired/);
  assert.equal(h.state.reconnects, 0, 'a drop is not a reconnect');
});

test('after reconnecting the gate stays shut until a read that began after the reconnect completes the list', async t => {
  const h = harness(t);
  await h.read();
  const before = h.view.captureGuest(PEER);
  h.state.hold = deferred();
  const stale = h.read();
  h.relay(false);
  h.relay(true);
  assert.equal(h.state.reconnects, 1);
  assert.equal(h.gate.open(), false, 'the list read before the drop does not count');
  const firstHold = h.state.hold;
  h.state.hold = null;
  firstHold.resolve();
  await stale;
  assert.equal(h.gate.open(), false, 'a read that was already running at the reconnect does not open the gate');
  await settle();
  assert.equal(h.state.refreshes, 2, 'the gate refreshes twice, the second starting after the reconnect');
  assert.equal(h.gate.open(), true);
  assert.throws(() => before.assertCurrent(), /expired/, 'a grant from before the drop never comes back');
  h.view.captureGuest(PEER).assertCurrent();
  assert.equal(h.view.accessStamp(), '2:inner', 'the stamp changes with every drop and reconnect');
});

test('two failed or incomplete refreshes keep the gate shut, and any later complete read opens it without another reconnect', async t => {
  const h = harness(t);
  await h.read();
  h.relay(false);
  h.state.failNext = 1;
  h.state.nextComplete = false;
  h.relay(true);
  await settle();
  assert.equal(h.state.refreshes, 2);
  assert.equal(h.gate.open(), false, 'one failed and one incomplete read');
  assert.deepEqual(h.view.guestAccess(PEER), { denied: 'host-not-running' });
  h.state.nextComplete = true;
  await h.read();
  assert.equal(h.gate.open(), true, 'the lifecycle retry that completes the list opens the gate');
  h.state.nextComplete = false;
  await h.read();
  assert.equal(h.gate.open(), true, 'once open, a later incomplete read is left to the lifecycle as before');
});

test('a wall clock that jumps back or forward does not change the decision', async t => {
  const h = harness(t);
  await h.read();
  let now = Date.UTC(2026, 11, 23, 12);
  t.mock.method(Date, 'now', () => now);
  h.relay(false);
  now -= 6 * 3_600_000;
  h.state.hold = deferred();
  h.relay(true);
  now += 48 * 3_600_000;
  assert.equal(h.gate.open(), false, 'time passing alone never opens the gate');
  const hold = h.state.hold;
  h.state.hold = null;
  hold.resolve();
  await settle();
  now -= 72 * 3_600_000;
  assert.equal(h.gate.open(), true, 'only the read sequence counts');
});

test('a failed abort keeps the gate shut and is retried before the next reconnect refresh', async t => {
  const h = harness(t);
  await h.read();
  h.state.abortFails = 1;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.state.aborts, 2, 'the abort is retried on reconnect');
  assert.equal(h.gate.open(), true);
  h.state.abortFails = 2;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.state.aborts, 4);
  assert.equal(h.gate.open(), false, 'guest runs that may still be running keep admission shut');
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.gate.open(), true);
});

test('an inner refusal still refuses, a repeated status event is not a new outage, and stop detaches the gate', async t => {
  const h = harness(t);
  await h.read();
  const grant = h.view.captureGuest(PEER);
  h.state.inner = false;
  assert.throws(() => grant.assertCurrent(), /inner expired/);
  h.state.inner = true;
  h.relay(true);
  assert.equal(h.state.reconnects, 0);
  grant.assertCurrent();
  h.gate.stop();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.gate.open(), false);
});

test('a gate created while the relay is down opens only after it comes back and the list is read', async t => {
  const h = harness(t, { online: false });
  await h.read();
  assert.equal(h.gate.open(), false);
  h.relay(true);
  await settle();
  assert.equal(h.gate.open(), true);
  assert.equal(h.state.reconnects, 1);
});

test('an earlier abort that succeeds while a later one is still running keeps the gate shut until the later one ends', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  h.relay(false);
  h.relay(true);
  await settle();
  assert.equal(h.pendingAborts.length, 2, 'the drop abort and the reconnect retry overlap');
  await settle();
  assert.equal(h.state.refreshes, 0, 'the reconnect refresh waits for the retry');
  const [drop, retry] = h.pendingAborts.splice(0);
  drop!.resolve();
  await settle();
  await h.read();
  assert.ok(h.state.lastRead > 0);
  assert.equal(h.gate.open(), false, 'the retry is still running');
  assert.deepEqual(h.view.guestAccess(PEER), { denied: 'host-not-running' });
  retry!.resolve();
  await settle();
  assert.equal(h.gate.open(), true, 'both aborts ended well and a fresh list was read');
});

test('aborts that finish out of order, later one first, both well, open the gate once both are done', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  h.relay(false);
  h.relay(true);
  await settle();
  const [drop, retry] = h.pendingAborts.splice(0);
  retry!.resolve();
  await settle();
  await h.read();
  assert.equal(h.gate.open(), false, 'the earlier abort is still running');
  drop!.resolve();
  await settle();
  assert.equal(h.gate.open(), true, 'the earlier abort finishing late does not lower what already succeeded');
});

test('an earlier abort that succeeds after a later one failed does not cover the failure', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  h.relay(false);
  h.relay(true);
  await settle();
  const [drop, retry] = h.pendingAborts.splice(0);
  retry!.reject(new Error('abort failed'));
  await settle();
  drop!.resolve();
  await settle();
  await h.read();
  assert.equal(h.gate.open(), false, 'the newer failure stands even though the older abort finished later and well');
  h.relay(false);
  h.relay(true);
  await settle();
  for (const pending of h.pendingAborts.splice(0)) pending.resolve();
  await settle();
  assert.equal(h.gate.open(), true, 'a later abort that succeeds compensates and, with a fresh read, opens the gate');
});

test('a failed abort followed by a retry that also fails stays shut, and the next successful retry opens with a fresh list', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  h.relay(false);
  await settle();
  h.pendingAborts.shift()!.reject(new Error('abort failed'));
  await settle();
  h.relay(true);
  await settle();
  h.pendingAborts.shift()!.reject(new Error('abort failed again'));
  await settle();
  assert.equal(h.state.refreshes, 2, 'the reconnect still refreshes the list');
  assert.equal(h.gate.open(), false, 'a complete fresh list alone is not enough');
  h.relay(false);
  h.relay(true);
  await settle();
  for (const pending of h.pendingAborts.splice(0)) pending.resolve();
  await settle();
  assert.equal(h.gate.open(), true, 'abort succeeded and a list read after this reconnect completed');
});

test('rapid drops and reconnects need the read after the last reconnect, and expire every grant on the way', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  const grants = [h.view.captureGuest(PEER)];
  h.relay(false);
  h.relay(true);
  await settle();
  for (const pending of h.pendingAborts.splice(0)) pending.resolve();
  await settle();
  assert.equal(h.gate.open(), true);
  grants.push(h.view.captureExecutionGuest(PEER));
  h.state.hold = deferred();
  const between = h.read();
  h.relay(false);
  h.relay(true);
  h.relay(false);
  h.relay(true);
  const hold = h.state.hold;
  h.state.hold = null;
  hold.resolve();
  await between;
  for (const pending of h.pendingAborts.splice(0)) pending.resolve();
  assert.equal(h.gate.open(), false, 'a read that began before the last reconnect does not count');
  await settle();
  for (const pending of h.pendingAborts.splice(0)) pending.resolve();
  await settle();
  assert.equal(h.gate.open(), true);
  for (const grant of grants) assert.throws(() => grant.assertCurrent(), /expired/);
  assert.equal(h.view.accessStamp(), '6:inner');
});

test('after reconnecting, a guest abort that failed twice is retried in the same epoch and the gate opens once it succeeds and the list is fresh', async t => {
  const h = harness(t);
  await h.read();
  h.state.abortFails = 2;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.state.aborts, 2);
  assert.equal(h.state.refreshes, 2);
  assert.equal(h.gate.open(), false, 'the list is fresh but guest runs may still be running');
  assert.equal(h.timers.size, 1, 'one retry is scheduled');
  assert.deepEqual(h.delays, [RECONNECT_GATE_ABORT_RETRY.baseMs]);
  await h.fire();
  assert.equal(h.state.aborts, 3);
  assert.equal(h.gate.open(), true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.state.reconnects, 1, 'a retry is not a reconnect');
  assert.deepEqual(h.warnings, ['share guest abort after relay loss failed']);
});

test('a successful abort retry does not stand in for a fresh list: the gate stays shut until a complete read after the reconnect', async t => {
  const h = harness(t);
  await h.read();
  const before = h.view.captureExecutionGuest(PEER);
  h.state.abortFails = 2;
  h.relay(false);
  await settle();
  h.state.nextComplete = false;
  h.relay(true);
  await settle();
  await h.fire();
  assert.equal(h.state.aborts, 3);
  assert.equal(h.gate.open(), false, 'the abort is done but no complete list was read since the reconnect');
  assert.deepEqual(h.view.guestAccess(PEER), { denied: 'host-not-running' });
  h.state.nextComplete = true;
  await h.read();
  assert.equal(h.gate.open(), true);
  assert.throws(() => before.assertCurrent(), /expired/, 'a grant captured before the drop stays expired');
});

test('a retry pending or in flight is void after a drop, a new epoch or stop', async t => {
  const h = harness(t, { manualAborts: true });
  await h.read();
  h.relay(false);
  await settle();
  h.pendingAborts.shift()!.reject(new Error('abort failed'));
  h.relay(true);
  await settle();
  h.pendingAborts.shift()!.reject(new Error('abort failed again'));
  await settle();
  assert.equal(h.timers.size, 1);
  const [stale] = [...h.timers.values()];
  h.relay(false);
  assert.equal(h.timers.size, 0, 'the drop clears the retry');
  const aborts = h.state.aborts;
  stale!.work();
  await settle();
  assert.equal(h.state.aborts, aborts, 'a stale timer does nothing');
  h.relay(true);
  await settle();
  const reconnected = h.state.aborts;
  stale!.work();
  await settle();
  assert.equal(h.state.aborts, reconnected, 'a timer from an earlier epoch does nothing after the reconnect either');
  const flight = h.pendingAborts.splice(0);
  h.relay(false);
  h.relay(true);
  await settle();
  for (const pending of flight) pending.reject(new Error('old epoch abort failed'));
  await settle();
  assert.equal(h.timers.size, 0, 'an abort of an earlier epoch that fails late schedules nothing');
  for (const pending of h.pendingAborts.splice(0)) pending.reject(new Error('current epoch abort failed'));
  await settle();
  assert.equal(h.timers.size, 1);
  await h.fire();
  const retrying = h.pendingAborts.splice(0);
  assert.equal(retrying.length, 1, 'the retry abort is in flight');
  h.relay(false);
  h.relay(true);
  await settle();
  for (const pending of retrying) pending.reject(new Error('retry of an earlier epoch failed'));
  await settle();
  assert.equal(h.timers.size, 0, 'a retry abort of an earlier epoch that fails late schedules nothing');
  for (const pending of h.pendingAborts.splice(0)) pending.reject(new Error('current epoch abort failed'));
  await settle();
  assert.equal(h.timers.size, 1);
  h.gate.stop();
  assert.equal(h.timers.size, 0, 'stop clears the retry');
  assert.equal(h.gate.open(), false);
});

test('an abort that keeps failing keeps the gate shut, backs off to 60 seconds, slows to 300 seconds after eight failures, stops at the round limit and warns three times', async t => {
  const h = harness(t);
  await h.read();
  h.state.abortFails = Number.POSITIVE_INFINITY;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  for (let round = 0; round < RECONNECT_GATE_ABORT_RETRY.rounds; round++) {
    assert.equal(h.gate.open(), false);
    await h.fire();
  }
  assert.equal(h.timers.size, 0, 'no retry after the round limit');
  assert.equal(h.gate.open(), false);
  assert.equal(h.delays.length, RECONNECT_GATE_ABORT_RETRY.rounds);
  assert.deepEqual(h.delays.slice(0, 9), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 300000]);
  assert.ok(h.delays.slice(8).every(ms => ms === RECONNECT_GATE_ABORT_RETRY.slowMs));
  assert.deepEqual(h.warnings, ['share guest abort after relay loss failed', 'share guest abort retries slowed', 'share guest abort retries exhausted']);
  h.state.abortFails = 0;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.gate.open(), true, 'the next reconnect starts over');
});

test('onAbortSettled notifies once abort settles online across retry or out-of-order completion, never while offline or stopped, and isolates listener errors', async t => {
  const h = harness(t);
  await h.read();
  h.relay(false);
  await settle();
  assert.equal(h.state.abortSettledCalls, 0, 'abort finishing while offline does not notify');
  h.relay(true);
  await settle();
  assert.equal(h.state.abortSettledCalls, 0, 'normal reconnect with no pending abort does not notify');

  h.state.abortFails = 2;
  h.relay(false);
  await settle();
  h.relay(true);
  await settle();
  assert.equal(h.state.abortSettledCalls, 0, 'failed retry aborts do not notify');
  await h.fire();
  assert.equal(h.state.abortSettledCalls, 1, 'successful retry abort notifies once');

  const outOfOrder = harness(t, { manualAborts: true });
  await outOfOrder.read();
  outOfOrder.relay(false);
  outOfOrder.relay(true);
  await settle();
  const [drop, retry] = outOfOrder.pendingAborts.splice(0);
  retry!.resolve();
  await settle();
  assert.equal(outOfOrder.state.abortSettledCalls, 0, 'does not notify while an earlier abort is still running');
  drop!.resolve();
  await settle();
  assert.equal(outOfOrder.state.abortSettledCalls, 1, 'notifies once the last in-flight abort finishes online');

  const stoppedWhileRunning = harness(t, { manualAborts: true });
  await stoppedWhileRunning.read();
  stoppedWhileRunning.relay(false);
  await settle();
  stoppedWhileRunning.pendingAborts.shift()!.reject(new Error('fail drop'));
  stoppedWhileRunning.relay(true);
  await settle();
  const inFlight = stoppedWhileRunning.pendingAborts.shift()!;
  stoppedWhileRunning.gate.stop();
  inFlight.resolve();
  await settle();
  assert.equal(stoppedWhileRunning.state.abortSettledCalls, 0, 'stopped gate never notifies when an in-flight abort resolves late');

  const throwing = harness(t, { onAbortSettled() { throw new Error('listener boom'); } });
  await throwing.read();
  throwing.state.abortFails = 2;
  throwing.relay(false);
  await settle();
  throwing.relay(true);
  await settle();
  await throwing.fire();
  assert.equal(throwing.state.abortSettledCalls, 1);
  assert.equal(throwing.gate.open(), true, 'listener error is isolated and gate still opens');
  assert.deepEqual(throwing.warnings, ['share guest abort after relay loss failed']);
});
