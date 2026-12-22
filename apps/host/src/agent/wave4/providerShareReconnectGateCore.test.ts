import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createProviderShareReconnectGate, type ReconnectGateLifecycle } from './providerShareReconnectGateCore.ts';

const ACCESS = { shareId: 'share-a', memberId: 'member-a', providerId: 'anthropic' };
const PEER = 'guest-peer';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

function harness(t: TestContext, options: { online?: boolean } = {}) {
  const state = {
    online: options.online ?? true, sequence: 0, lastRead: 0, complete: true, nextComplete: true, failNext: 0,
    hold: null as ReturnType<typeof deferred> | null, inner: true,
    refreshes: 0, aborts: 0, abortFails: 0, reconnects: 0,
  };
  let reading: Promise<void> | null = null;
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
      if (state.abortFails > 0) { state.abortFails--; throw new Error('abort failed'); }
    },
    reconnected: () => { state.reconnects++; },
  });
  t.after(() => gate.stop());
  const view = gate.view(lifecycle);
  const relay = (online: boolean) => { state.online = online; for (const listener of [...listeners]) listener(); };
  return { state, gate, view, relay, read, listeners };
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
