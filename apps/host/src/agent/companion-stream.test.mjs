import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { CompanionDeviceIdentityMismatch, createHostCompanionEntry } from './companion-entry.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';

function stream(t, randomness = 0.5, firstRead, { readRegistryImpl, onInvalidate, onWarn } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  t.mock.method(Math, 'random', () => randomness);
  const sockets = [];
  const reads = [];
  const preferenceKeys = [];
  const homes = createCompanionHomeRegistry();
  let deviceMismatch = false;
  let readError;
  const runtime = startHostCompanionRuntime({
    entry: {
      async readRegistry(maxAgeMs, signal) {
        const startedAt = Date.now();
        reads.push(startedAt);
        if (readRegistryImpl) return readRegistryImpl(reads.length, startedAt, maxAgeMs, signal);
        if (reads.length === 1) await firstRead;
        if (deviceMismatch) throw new CompanionDeviceIdentityMismatch();
        if (readError) throw readError;
        return { enabled: true, humanActorId: 'human', actors: new Map(), registeredActors: [],
          assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => Date.now() < startedAt + 60_000 };
      },
      invalidate() { onInvalidate?.(); },
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.invalid', selfDeviceId: 'fixture', token: () => 'fixture-token',
    refreshToken: async () => { throw new Error('Fixture has a current token'); },
    request: async () => { throw new Error('Unexpected room request'); }, readProfiles: async () => [],
    current: () => true, changed() {}, accountPreferenceChanged(key) { preferenceKeys.push(key); },
    deliverClaimed: async () => { throw new Error('No fixtures to deliver'); },
    host: {
      homes,
      openState: () => createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write() {} } }),
    },
    media: () => ({}), readDelivery: async () => false,
    log: { warn(message, meta) { onWarn?.(message, meta); } },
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
  return { sockets, runtime, homes, preferenceKeys, readTimes: reads, reads: () => reads.length, mismatch: () => { deviceMismatch = true; },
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

// Unit through the Host's stream: a preference of this account changed (written here or on
// another of its devices). Each changed key is handed on once; the stream itself carries on.
test('hands account preference changes to their users and keeps the stream going', async t => {
  const s = stream(t);
  await setImmediate();
  const ws = await s.ackReady();
  ws.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:human', cursor: '4', changes: [
    { type: 'preference.changed', entityId: 'providers.index.v1' },
    { type: 'preference.changed' },
    { type: 'work.available', data: { work: [] } },
    { type: 'preference.changed', entityId: 'providers.use.v1:device-a' },
  ] }));
  assert.deepEqual(s.preferenceKeys, ['providers.index.v1', 'providers.use.v1:device-a']);
  assert.deepEqual(ws.sent.at(-1), { type: 'ack', scope: 'actor:human', cursor: '4' });
  assert.equal(ws.readyState, ws.OPEN);
  assert.equal(s.reads(), 2, 'a preference change is not a reason to re-read the account');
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

// Live-acceptance P1 #2: a stalled readRegistry (even one ignoring AbortSignal) must
// time out cleanly, invalidate the entry cache, and self-heal on the next refresh
// instead of permanently wedging ready() / companionCloudReceive at 0.
test('recovers when a registry refresh hangs without settling', async t => {
  let invalidations = 0;
  const warnings = [];
  let hangNext = false;
  const s = stream(t, 0.5, undefined, {
    onInvalidate: () => { invalidations++; },
    onWarn: message => { warnings.push(message); },
    readRegistryImpl(_count, startedAt) {
      if (hangNext) {
        hangNext = false;
        return new Promise(() => {});
      }
      return Promise.resolve({
        enabled: true, humanActorId: 'human', actors: new Map(), registeredActors: [],
        assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => Date.now() < startedAt + 60_000,
      });
    },
  });
  await setImmediate();
  await s.ackReady();
  assert.equal(s.runtime.ready(), true);
  // Next scheduled refresh hangs forever; captureHome must not wedge indefinitely.
  hangNext = true;
  t.mock.timers.tick(65_000);
  await setImmediate();
  assert.equal(s.runtime.ready(), false, 'expired registry stops advertising readiness');
  const capture = s.runtime.captureHome('missing-bot');
  // Advance past REFRESH_TIMEOUT_MS (30s): stalled flight aborts, invalidates entry, and settles waiters.
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(await capture, null);
  assert.ok(invalidations >= 1, 'timed-out refresh invalidates the wedged entry');
  assert.ok(warnings.includes('Companion identity refresh timed out'));
  // Subsequent scheduled refresh (or authChanged) immediately restores ready().
  await s.runtime.authChanged();
  assert.equal(s.runtime.ready(), true);
});

// Live-acceptance P1 #2: dispose() must unblock an in-flight captureHome() immediately
// even if the underlying readRegistry ignores AbortSignal (no 90s systemd TimeoutStopSec).
test('unblocks in-flight captureHome immediately on dispose even when readRegistry hangs', async t => {
  const s = stream(t, 0.5, undefined, {
    readRegistryImpl() {
      return new Promise(() => {});
    },
  });
  const pending = s.runtime.captureHome('any-bot');
  s.runtime.dispose();
  assert.equal(await pending, null);
});

// Live-acceptance P1 #2: actor.changed invalidation detaches a stalled refreshFlight so
// the new refresh runs immediately and restores readiness without waiting on the old flight.
test('actor.changed detaches a stalled refresh and restores readiness', async t => {
  let hangNext = false;
  const s = stream(t, 0.5, undefined, {
    readRegistryImpl(_count, startedAt) {
      if (hangNext) {
        hangNext = false;
        return new Promise(() => {});
      }
      return Promise.resolve({
        enabled: true, humanActorId: 'human', actors: new Map(), registeredActors: [],
        assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => Date.now() < startedAt + 60_000,
      });
    },
  });
  await setImmediate();
  const ws = await s.ackReady();
  hangNext = true;
  void s.runtime.refresh();
  await setImmediate();
  const readsDuringHang = s.reads();
  ws.emit('message', JSON.stringify({
    type: 'changes', scope: 'actor:human', cursor: '1', changes: [{ type: 'actor.changed', entityId: 'bot-1' }],
  }));
  await setImmediate();
  assert.equal(s.reads(), readsDuringHang + 1, 'actor.changed starts a fresh read instead of joining the hung flight');
  assert.equal(s.runtime.ready(), true);
});

// Live-acceptance P1 #2: companion-entry must settle readRegistry on invalidate() or
// caller AbortSignal even if ports.request ignores AbortSignal and never resolves.
test('companion-entry settles readRegistry on invalidate and caller signal even when request hangs', async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-entry-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureHostOwner({ userDataDir: profile, ownerId: 'companion-entry-abort-fixture' });
  configureAppDataDir(path.join(profile, 'app-data'));
  setCurrentDbClient({ drizzle: {} }, 'companion-entry-abort-fixture');
  t.after(() => {
    clearCurrentDbClient();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    rmSync(profile, { recursive: true, force: true });
  });
  let calls = 0;
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request() {
      calls++;
      return new Promise(() => {});
    },
  });
  t.after(() => entry.dispose());
  const pending1 = entry.readRegistry();
  await setImmediate();
  assert.equal(calls, 1, 'first readRegistry actually entered ports.request');
  entry.invalidate();
  await assert.rejects(pending1);

  const caller = new AbortController();
  const reason = new Error('CALLER_ABORTED');
  const pending2 = entry.readRegistry(undefined, caller.signal);
  await setImmediate();
  assert.equal(calls, 2, 'second readRegistry entered ports.request');
  caller.abort(reason);
  await assert.rejects(pending2, err => err === reason);
});
