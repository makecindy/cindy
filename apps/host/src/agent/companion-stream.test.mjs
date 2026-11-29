import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { CompanionDeviceIdentityMismatch } from './companion-entry.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';

function stream(t, randomness = 0.5, firstRead) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  t.mock.method(Math, 'random', () => randomness);
  const sockets = [];
  const reads = [];
  const homes = createCompanionHomeRegistry();
  let deviceMismatch = false;
  let readError;
  const runtime = startHostCompanionRuntime({
    entry: {
      async readRegistry() {
        const startedAt = Date.now();
        reads.push(startedAt);
        if (reads.length === 1) await firstRead;
        if (deviceMismatch) throw new CompanionDeviceIdentityMismatch();
        if (readError) throw readError;
        return { enabled: true, humanActorId: 'human', actors: new Map(), registeredActors: [],
          assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => Date.now() < startedAt + 60_000 };
      },
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.invalid', selfDeviceId: 'fixture', token: () => 'fixture-token',
    refreshToken: async () => { throw new Error('Fixture has a current token'); },
    request: async () => { throw new Error('Unexpected room request'); }, readProfiles: async () => [],
    current: () => true, changed() {}, deliverClaimed: async () => { throw new Error('No fixtures to deliver'); },
    host: {
      homes,
      openState: () => createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write() {} } }),
    },
    media: () => ({}), readDelivery: async () => false,
    log: { warn() {} },
    async openSocket() {
      const ws = new EventEmitter();
      Object.assign(ws, {
        openedAt: Date.now(), OPEN: 1, readyState: 1, sent: [], pings: 0,
        send(frame) { ws.sent.push(JSON.parse(frame)); },
        ping() { ws.pings++; },
        terminate() { if (ws.readyState) { ws.readyState = 0; ws.emit('close'); } },
      });
      sockets.push(ws);
      return ws;
    },
  });
  t.after(() => runtime.dispose());
  return { sockets, runtime, homes, readTimes: reads, reads: () => reads.length, mismatch: () => { deviceMismatch = true; },
    setReadError(error) { readError = error; },
    async ackReady() {
      const ws = sockets.at(-1);
      ws.emit('open');
      ws.emit('message', '{"type":"ready"}');
      await setImmediate();
      assert.ok(ws.sent.some(frame => frame.type === 'subscribe' && frame.scope === 'actor:human'));
      return ws;
    },
  };
}

// §3.2 unit through the Host's stream assembly with a virtual clock. A ready
// frame alone used to erase backoff every time the scope subscription broke.
test('backs off after ready until the actor subscription succeeds and pings the quiet connection', async t => {
  const s = stream(t);
  await setImmediate();
  const first = await s.ackReady();
  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"UNRECOGNIZED"}}');
  const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
  await tick(561);
  assert.equal(s.sockets.length, 1);
  await tick(1);
  const second = await s.ackReady();
  second.emit('message', '{"type":"subscribed","scope":"actor:human"}');
  second.emit('message', '{"type":"changes","scope":"actor:human","cursor":"1","changes":[{}]}');
  await tick(1124);
  assert.equal(s.sockets.length, 2, 'ready did not reset the second reconnect');
  await tick(1);
  const healthy = await s.ackReady();
  healthy.emit('message', '{"type":"changes","scope":"actor:human","cursor":"1","changes":[]}');
  await tick(30_000);
  assert.equal(healthy.pings, 1);
  healthy.emit('pong');
  await tick(30_000);
  assert.equal(healthy.pings, 2);
  assert.equal(healthy.readyState, healthy.OPEN);
  healthy.terminate();
  await tick(562);
  assert.equal(s.sockets.length, 4, 'a valid change batch resets reconnect backoff');
});

// §3.2 unit: an authenticated server rejecting the actor identity does not
// re-open this account's WebSocket or re-read its identity until auth_changed.
test('stops reconnecting for an identity mismatch until auth_changed', async t => {
  const s = stream(t);
  await setImmediate();
  const ws = await s.ackReady();
  ws.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"IDENTITY_MISMATCH"}}');
  assert.equal(s.homes.snapshot().enabled, false, 'a known identity mismatch invalidates the visible snapshot immediately');
  t.mock.timers.tick(10 * 60_000);
  await s.runtime.refresh();
  assert.equal(s.sockets.length, 1);
  assert.equal(s.reads(), 2, 'only startup and ready read the initial projection');
  s.mismatch();
  await s.runtime.authChanged();
  assert.equal(s.reads(), 3, 'one re-check after an account event');
  t.mock.timers.tick(10 * 60_000);
  await setImmediate();
  assert.equal(s.reads(), 3, 'a mismatched registered device stays stopped');
  assert.equal(s.sockets.length, 1);
});

// §3.2 unit (B2 review P3-5): HTTP and scope failures alone carry no device or
// account mismatch evidence. Each must recover without waiting for auth_changed.
test('recovers from a generic forbidden read and actor scope error', async t => {
  const s = stream(t);
  await setImmediate();
  const first = await s.ackReady();
  s.setReadError(Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }));
  await s.runtime.refresh();
  assert.equal(first.readyState, first.OPEN);
  s.setReadError(undefined);
  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"FORBIDDEN"}}');
  t.mock.timers.tick(562);
  await setImmediate();
  assert.equal(s.sockets.length, 2);
  await s.ackReady();
  assert.equal(s.homes.snapshot().enabled, true);
});

// §3.2 unit (B2 review N1/N2): a slow initial registry read cannot push the
// fallback beyond its TTL. The range endpoints also verify the scan is spread out.
for (const [randomness, delay] of [[0, 40_500], [0.99, 49_410]]) {
  test(`schedules the fallback ${delay}ms after the registry read started`, async t => {
    const release = Promise.withResolvers();
    const s = stream(t, randomness, release.promise);
    t.mock.timers.tick(12_000);
    release.resolve();
    await setImmediate();
    const before = s.readTimes.length;
    t.mock.timers.tick(delay - 12_000 - 1);
    await setImmediate();
    assert.equal(s.readTimes.length, before);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(s.readTimes.length, before + 1);
    assert.equal(s.readTimes.at(-1), 1000 + delay);
  });
}
