import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.ts';
import {
  isBotInvitationPersistencePaused,
  queueBotInvitation,
  setBotInvitationRuntimeReady,
} from '../../../desktop/src/main/maker-ipc/botInvitationCore.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { CompanionDeviceIdentityMismatch, createHostCompanionEntry } from './companion-entry.ts';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';

function stream(t, randomness = 0.5, firstRead, { readRegistryImpl, onInvalidate, onWarn, onResumed, readProfiles,
  verifyLocalHome, request } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  t.mock.method(Math, 'random', () => randomness);
  const sockets = [];
  const reads = [];
  const preferenceKeys = [];
  const inboxChanges = { count: 0 };
  const resumed = [];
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
      verifyLocalHome,
    },
    endpoint: 'https://chat.invalid', selfDeviceId: 'fixture', token: () => 'fixture-token',
    refreshToken: async () => { throw new Error('Fixture has a current token'); },
    request: request ?? (async () => { throw new Error('Unexpected room request'); }), readProfiles: readProfiles ?? (async () => []),
    current: () => true, changed() {}, accountPreferenceChanged(key) { preferenceKeys.push(key); },
    peerInboxChanged() { inboxChanges.count += 1; },
    accountChangesResumed(missed) { resumed.push(missed); onResumed?.(missed); },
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
  return { sockets, runtime, homes, preferenceKeys, inboxChanges, resumed, readTimes: reads, reads: () => reads.length, mismatch: () => { deviceMismatch = true; },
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

test('backs off after ready until the actor subscription succeeds and pings the quiet connection', async t => {
  const s = stream(t);
  await setImmediate();
  const first = await s.ackReady();
  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"UNRECOGNIZED"}}');
  const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
  await tick(374);
  assert.equal(s.sockets.length, 1);
  await tick(1);
  const second = await s.ackReady();
  second.emit('message', '{"type":"subscribed","scope":"actor:human"}');
  second.emit('message', '{"type":"changes","scope":"actor:human","cursor":"1","changes":[{}]}');
  await tick(749);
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
  await tick(375);
  assert.equal(s.sockets.length, 4, 'a connection that stayed healthy resets reconnect backoff');
});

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

test('reports each message inbox change once and acknowledges the batch', async t => {
  const s = stream(t);
  await setImmediate();
  const ws = await s.ackReady();
  ws.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:human', cursor: '7', changes: [
    { type: 'inbox.changed' },
    { type: 'preference.changed', entityId: 'peer-inbox.v1' },
    { type: 'inbox.changed' },
  ] }));
  assert.equal(s.inboxChanges.count, 2);
  assert.deepEqual(s.preferenceKeys, ['peer-inbox.v1']);
  assert.deepEqual(ws.sent.at(-1), { type: 'ack', scope: 'actor:human', cursor: '7' });
  assert.equal(s.reads(), 2, 'an inbox change is not a reason to re-read the account');
});

test('says when the account change stream is back, and whether the notices in between can be replayed', async t => {
  const warnings = [];
  let failing = false;
  const s = stream(t, 0.5, undefined, {
    onWarn: message => warnings.push(message),
    onResumed() { if (failing) throw new Error('a user of account preferences failed'); },
  });
  await setImmediate();
  assert.deepEqual(s.resumed, [], 'nothing is subscribed yet');
  const first = await s.ackReady();
  assert.deepEqual(s.resumed, [false]);
  first.emit('message', '{"type":"changes","scope":"actor:human","cursor":"7","changes":[]}');
  assert.deepEqual(s.resumed, [false], 'a batch of changes is not a reconnect');

  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"RESET_REQUIRED","details":{"head":"99"}}}');
  assert.deepEqual(s.resumed, [false], 'not before it has subscribed again');
  await setImmediate();
  assert.deepEqual(first.sent.at(-1), { type: 'subscribe', scope: 'actor:human', after: '99' });
  assert.deepEqual(s.resumed, [false, true]);

  first.emit('message', '{"type":"changes","scope":"actor:human","cursor":"100","changes":[]}');
  first.terminate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  const second = await s.ackReady();
  assert.deepEqual(second.sent.at(-1), { type: 'subscribe', scope: 'actor:human', after: '100' });
  assert.deepEqual(s.resumed, [false, true, false]);

  second.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"CURSOR_AHEAD"}}');
  await setImmediate();
  assert.deepEqual(second.sent.at(-1), { type: 'subscribe', scope: 'actor:human', after: '0' });
  assert.deepEqual(s.resumed, [false, true, false, true]);

  failing = true;
  second.emit('message', '{"type":"changes","scope":"actor:human","cursor":"3","changes":[]}');
  second.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"CURSOR_AHEAD"}}');
  await setImmediate();
  assert.deepEqual(s.resumed, [false, true, false, true, true]);
  assert.equal(second.readyState, second.OPEN);
  assert.deepEqual(warnings, ['Account change resume listener failed']);
});

test('still says that notices were lost when it could not pick the stream back up the first time', async t => {
  const s = stream(t);
  await setImmediate();
  const first = await s.ackReady();
  assert.deepEqual(s.resumed, [false]);

  s.setReadError(new Error('the account cannot be read right now'));
  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"RESET_REQUIRED","details":{"head":"99"}}}');
  await setImmediate();
  assert.notEqual(first.readyState, first.OPEN, 'the connection is given up');
  assert.deepEqual(s.resumed, [false], 'nothing has been picked back up yet');

  s.setReadError(undefined);
  t.mock.timers.tick(60_000);
  await setImmediate();
  const second = await s.ackReady();
  assert.deepEqual(second.sent.at(-1), { type: 'subscribe', scope: 'actor:human', after: '99' });
  assert.deepEqual(s.resumed, [false, true], 'the notices before 99 will never be replayed');

  second.terminate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  await s.ackReady();
  assert.deepEqual(s.resumed, [false, true, false], 'and that is said once');
});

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

test('recovers from a generic forbidden read and actor scope error', async t => {
  const s = stream(t);
  await setImmediate();
  const first = await s.ackReady();
  s.setReadError(Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }));
  await s.runtime.refresh();
  assert.equal(first.readyState, first.OPEN);
  s.setReadError(undefined);
  first.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"FORBIDDEN"}}');
  t.mock.timers.tick(375);
  await setImmediate();
  assert.equal(s.sockets.length, 2);
  await s.ackReady();
  assert.equal(s.homes.snapshot().enabled, true);
});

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
  hangNext = true;
  t.mock.timers.tick(65_000);
  await setImmediate();
  assert.equal(s.runtime.ready(), false, 'expired registry stops advertising readiness');
  const capture = s.runtime.captureHome('missing-bot');
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(await capture, null);
  assert.ok(invalidations >= 1, 'timed-out refresh invalidates the wedged entry');
  assert.ok(warnings.includes('Companion identity refresh timed out'));
  await s.runtime.authChanged();
  assert.equal(s.runtime.ready(), true);
});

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

test('invitation authority requires a fresh read without WebSocket events, including on recovery', async t => {
  let actor;
  let cached;
  let patches = 0;
  let failRead = false;
  const s = stream(t, 0.5, undefined, {
    readRegistryImpl(_count, startedAt, maxAgeMs) {
      if (failRead) throw new Error('Fixture registry read failed');
      const registered = actor && { ...actor };
      if (!cached || maxAgeMs === 0) {
        cached = { enabled: true, humanActorId: 'human', registeredActors: registered ? [registered] : [],
          actors: new Map(registered?.homeDeviceId === 'fixture' ? [[registered.externalId, registered]] : []),
          assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => true };
      }
      return Promise.resolve(cached);
    },
    onInvalidate() { cached = undefined; },
    readProfiles: async () => [{ id: 'new-bot', status: 'active' }],
    verifyLocalHome: async () => actor?.homeDeviceId === 'fixture' ? {
      actorId: actor.id, humanActorId: 'human', deviceId: 'fixture', assertCurrent() {}, isFresh: () => true,
    } : null,
    async request(route, _signal, method, body, _actorId, assertCurrent) {
      assert.equal(route, '/actors/new-actor');
      assert.equal(method, 'PATCH');
      assert.deepEqual(body, { expectedHomeDeviceId: null, homeDeviceId: 'fixture' });
      assertCurrent();
      patches++;
      actor.homeDeviceId = body.homeDeviceId;
    },
  });
  await s.runtime.refresh();
  assert.deepEqual(cached.registeredActors, []);
  actor = { id: 'new-actor', kind: 'bot', externalId: 'new-bot', name: 'Fixture', homeDeviceId: null };
  const proof = await s.runtime.captureInvitationHome('new-bot', () => {});
  assert.equal(proof?.actorId, actor.id);
  proof.assertCurrent();
  assert.equal(patches, 1);

  const recovered = await s.runtime.captureInvitationHome('new-bot', () => {});
  assert.equal(recovered?.actorId, actor.id);
  assert.equal(patches, 1);

  failRead = true;
  await assert.rejects(s.runtime.captureInvitationHome('new-bot', () => {}), /COMPANION_AUTHORITY_UNAVAILABLE/);
  failRead = false;

  actor.homeDeviceId = 'another-device';
  assert.equal(await s.runtime.captureInvitationHome('new-bot', () => {}), null);
  assert.equal(patches, 1, 'A retry does not claim another device’s actor');
  await assert.rejects(s.runtime.captureInvitationHome('new-bot', () => { throw new Error('profile held'); }), /profile held/);
});

test('overlapping invitations preserve each other’s unassigned-home check and local home proof', { timeout: 5_000 }, async t => {
  const actors = ['first', 'second'].map(id => ({ id, externalId: id, kind: 'bot', name: id, homeDeviceId: null }));
  const firstPatch = Promise.withResolvers();
  const allowFirstPatch = Promise.withResolvers();
  const secondProof = Promise.withResolvers();
  const allowSecondProof = Promise.withResolvers();
  let invalidations = 0;
  const s = stream(t, 0.5, undefined, {
    readRegistryImpl(_count, startedAt) {
      const registeredActors = actors.map(actor => ({ ...actor }));
      return { enabled: true, humanActorId: 'human', registeredActors,
        actors: new Map(registeredActors.filter(actor => actor.homeDeviceId === 'fixture').map(actor => [actor.externalId, actor])),
        assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => true };
    },
    onInvalidate() { invalidations++; },
    readProfiles: async () => actors.map(actor => ({ id: actor.externalId, status: 'active' })),
    async verifyLocalHome(botId) {
      if (botId === 'second') {
        secondProof.resolve();
        await allowSecondProof.promise;
      }
      return { actorId: botId, humanActorId: 'human', deviceId: 'fixture', assertCurrent() {}, isFresh: () => true };
    },
    async request(route, _signal, method, body, _actorId, assertCurrent) {
      assert.equal(method, 'PATCH');
      const actor = actors.find(candidate => route === '/actors/' + candidate.id);
      assert.ok(actor);
      if (actor.id === 'first') {
        firstPatch.resolve();
        await allowFirstPatch.promise;
      }
      assertCurrent();
      assert.equal(actor.homeDeviceId, body.expectedHomeDeviceId);
      actor.homeDeviceId = body.homeDeviceId;
    },
  });
  const first = s.runtime.captureInvitationHome('first', () => {});
  await firstPatch.promise;
  const second = s.runtime.captureInvitationHome('second', () => {});
  const proofs = Promise.all([first, second]);
  void proofs.catch(() => {});
  await secondProof.promise;
  allowFirstPatch.resolve();
  try {
    assert.equal((await first)?.actorId, 'first');
  } finally {
    allowSecondProof.resolve();
  }
  const [firstHome, secondHome] = await proofs;
  assert.equal(secondHome?.actorId, 'second');
  firstHome.assertCurrent();
  secondHome.assertCurrent();
  assert.equal(invalidations, 0);
});

for (const outcome of ['same home', 'moved home', 'profile held']) test(
  'an invitation follows notification replacement reads: ' + outcome, { timeout: 5_000 }, async t => {
  const actor = { id: 'invited-actor', externalId: 'invited-bot', kind: 'bot', name: 'Fixture', homeDeviceId: null };
  const firstRead = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  const verifyStarted = Promise.withResolvers();
  const verify = Promise.withResolvers();
  let nextRead;
  let verifications = 0;
  let patches = 0;
  let held = false;
  const s = stream(t, 0.5, undefined, {
    async readRegistryImpl(_count, startedAt) {
      const barrier = nextRead;
      nextRead = undefined;
      await barrier?.();
      const record = { ...actor };
      return { enabled: true, humanActorId: 'human', registeredActors: [record],
        actors: new Map(record.homeDeviceId === 'fixture' ? [[record.externalId, record]] : []),
        assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => true };
    },
    readProfiles: async () => [{ id: actor.externalId, status: 'active' }],
    async request(route, _signal, method, body, _actorId, assertCurrent) {
      assert.equal(route, '/actors/' + actor.id);
      assert.equal(method, 'PATCH');
      assertCurrent();
      patches++;
      actor.homeDeviceId = body.homeDeviceId;
      nextRead = () => {
        firstRead.resolve();
        return new Promise(() => {});
      };
    },
    async verifyLocalHome() {
      if (++verifications === 1) {
        verifyStarted.resolve();
        await verify.promise;
        throw new Error('Fixture read invalidated');
      }
      return { actorId: actor.id, humanActorId: 'human', deviceId: 'fixture', assertCurrent() {}, isFresh: () => true };
    },
  });
  await s.runtime.refresh();
  const ws = await s.ackReady();
  const notify = cursor => ws.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:human', cursor,
    changes: [{ type: 'actor.changed', entityId: actor.id }] }));
  const invitation = s.runtime.captureInvitationHome(actor.externalId, () => {
    if (held) throw new Error('Fixture profile held');
  });
  let settled = false;
  void invitation.then(() => { settled = true; }, () => { settled = true; });
  await firstRead.promise;
  nextRead = () => replacement.promise;
  notify('1');
  await setImmediate();
  const settledBeforeReplacement = settled;
  replacement.resolve();
  assert.equal(settledBeforeReplacement, false, 'an aborted read is not the completion of the invitation');
  await verifyStarted.promise;

  if (outcome === 'moved home') actor.homeDeviceId = 'another-device';
  if (outcome === 'profile held') held = true;
  notify('2');
  verify.resolve();
  if (outcome === 'profile held') {
    await assert.rejects(invitation, /Fixture profile held/);
  } else {
    const proof = await invitation;
    if (outcome === 'moved home') assert.equal(proof, null);
    else {
      assert.equal(proof?.actorId, actor.id);
      proof.assertCurrent();
    }
  }
  assert.equal(patches, 1, 'observing a replacement never replays the home write');
  assert.equal(verifications, outcome === 'same home' ? 2 : 1);
});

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
  let respond = () => new Promise(() => {});
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request(route) {
      calls++;
      return respond(route);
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

  entry.invalidate();
  const previous = Promise.withResolvers();
  const actor = { id: 'new-actor', externalId: 'new-bot', kind: 'bot', name: 'New', homeDeviceId: 'host-1' };
  let actorReads = 0;
  respond = route => route === '/me'
    ? Promise.resolve({ actor: { id: 'human' }, deviceId: 'host-1', capabilities: { companionHome: true } })
    : ++actorReads === 1 ? previous.promise : Promise.resolve([actor]);
  const stale = entry.readRegistry();
  await setImmediate();
  const fresh = entry.readRegistry(0);
  previous.resolve([]);
  const staleSnapshot = await stale;
  assert.equal(staleSnapshot.actors.size, 0);
  assert.equal((await fresh).actors.get('new-bot')?.id, actor.id);
  staleSnapshot.assertCurrent();
});

test('companion-entry lists from the last roster while one refresh runs, and waits once the roster is too old or rejected', async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-entry-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureHostOwner({ userDataDir: profile, ownerId: 'companion-entry-stale-list-fixture' });
  configureAppDataDir(path.join(profile, 'app-data'));
  const rows = {
    profiles: [{ id: 'home-bot', description: 'Fixture buddy', avatar: '🙂', avatarColor: 'blue', status: 'active',
      hiddenAt: null, pinnedAt: null, updatedAt: 1, currentVersion: 1 }],
    links: [{ botId: 'home-bot', sessionId: 'home-session' }],
  };
  let profilesRead;
  const query = result => {
    const chain = { from: () => chain, innerJoin: () => chain, async where() {
      if (result === rows.profiles && profilesRead) await profilesRead;
      return result;
    } };
    return chain;
  };
  setCurrentDbClient({ drizzle: { select: fields => query(fields ? rows.links : rows.profiles) } },
    'companion-entry-stale-list-fixture');
  t.after(() => {
    clearCurrentDbClient();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    rmSync(profile, { recursive: true, force: true });
  });
  let clock = 0;
  const routes = [];
  const identity = deviceId => ({ actor: { id: 'human' }, deviceId, capabilities: { companionHome: true } });
  let me = () => Promise.resolve(identity('host-1'));
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    now: () => clock,
    request(route) {
      routes.push(route);
      return route === '/me' ? me()
        : Promise.resolve([{ id: 'actor-home', kind: 'bot', externalId: 'home-bot', name: 'Home buddy', homeDeviceId: 'host-1' }]);
    },
  });
  t.after(() => entry.dispose());
  const list = () => {
    const read = entry.list({}, {});
    const state = { settled: false, read };
    read.then(() => { state.settled = true; }, () => { state.settled = true; });
    return state;
  };
  const listedNow = async read => {
    await setImmediate();
    return read.settled;
  };
  const roster = async read => (await read.read).items.map(item => item.ref.id);

  assert.deepEqual(await roster(list()), ['home-bot']);
  assert.deepEqual(routes, ['/me', '/actors']);

  clock = 60_001;
  const hung = Promise.withResolvers();
  me = () => hung.promise;
  const first = list();
  const second = list();
  assert.equal(await listedNow(first), true, 'an expired roster is listed without waiting for the identity read');
  assert.equal(await listedNow(second), true);
  assert.deepEqual(await roster(first), ['home-bot']);
  assert.deepEqual(await roster(second), ['home-bot']);
  assert.deepEqual(routes, ['/me', '/actors', '/me'], 'concurrent stale lists share one background refresh');
  hung.reject(new Error('network unavailable'));
  await setImmediate();

  me = () => Promise.reject(new Error('network unavailable'));
  const afterFailure = list();
  assert.equal(await listedNow(afterFailure), true);
  assert.deepEqual(await roster(afterFailure), ['home-bot'], 'a failed background refresh keeps the last good roster');
  await setImmediate();

  clock = 5 * 60_000;
  const late = Promise.withResolvers();
  me = () => late.promise;
  const tooOld = list();
  assert.equal(await listedNow(tooOld), false, 'a roster past the stale limit waits for a fresh read');
  late.resolve(identity('host-1'));
  assert.deepEqual(await roster(tooOld), ['home-bot']);

  for (const [denied, error] of [
    [() => Promise.resolve(identity('other-device')), CompanionDeviceIdentityMismatch],
    [() => Promise.reject(new ChatResponseError('IDENTITY_MISMATCH', 403)), { message: 'IDENTITY_MISMATCH' }],
  ]) {
    me = () => Promise.resolve(identity('host-1'));
    assert.deepEqual(await roster(list()), ['home-bot']);
    clock += 60_001;
    const refresh = Promise.withResolvers();
    me = () => refresh.promise;
    assert.deepEqual(await roster(list()), ['home-bot']);
    const pendingProfiles = Promise.withResolvers();
    profilesRead = pendingProfiles.promise;
    const pendingList = list();
    assert.equal(await listedNow(pendingList), false);
    me = denied;
    refresh.resolve(denied());
    await setImmediate();
    profilesRead = undefined;
    pendingProfiles.resolve();
    await assert.rejects(pendingList.read, { message: 'Companion identity changed' });
    await assert.rejects(list().read, error, 'an identity rejection from the refresh stops serving the previous roster');
  }
});

test('companion-entry handles roster pin action idempotently and enforces access and param validation', async t => {
  const Database = (await import('better-sqlite3')).default;
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-pin-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL,
      avatar TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      status TEXT NOT NULL,
      current_version INTEGER NOT NULL,
      hidden_at INTEGER,
      pinned_at INTEGER,
      attention_at INTEGER,
      attention_reason TEXT,
      canonical_session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, archived_at INTEGER, created_at INTEGER);
    INSERT INTO bot_profiles VALUES ('bot-1', 'Sora', 'Designer', '', 'teal', 'active', 1, NULL, NULL, NULL, NULL, 'sess-1', 100, 100);
    INSERT INTO sessions VALUES ('sess-1', 'active');
    INSERT INTO bot_session_links VALUES ('link-1', 'bot-1', 'sess-1', 'canonical', NULL, 100);
  `);
  configureHostOwner({ userDataDir: profile, ownerId: 'companion-pin-fixture' });
  configureAppDataDir(path.join(profile, 'app-data'));
  setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'companion-pin-fixture');
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    rmSync(profile, { recursive: true, force: true });
  });

  let pinnedAtInDb = null;
  let pinWrites = 0;
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    async request(route) {
      if (route === '/me') return { actor: { id: 'human-1' }, deviceId: 'host-1', capabilities: { companionHome: true } };
      if (route === '/actors') return [{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Sora', avatar: null, homeDeviceId: 'host-1' }];
      throw new Error(`Unexpected route ${route}`);
    },
    async setPinned(botId, pinned, assertAccess) {
      assertAccess();
      pinWrites += 1;
      pinnedAtInDb = pinned ? 1_725_000_010_000 : null;
      sqlite.prepare('UPDATE bot_profiles SET pinned_at = ? WHERE id = ?').run(pinnedAtInDb, botId);
      return pinnedAtInDb;
    },
  });
  t.after(() => entry.dispose());

  const context = { controllerDeviceId: 'phone-1' };
  const client = { protocolVersion: 1, primitives: [] };
  const ref = { collectionId: 'teammates', kind: 'bot', id: 'bot-1' };

  const first = await entry.invokeSettingsAction(context, {
    client, collectionId: 'teammates', actionId: 'pin', resourceRef: ref, input: { pinned: true },
  }, () => {});
  assert.deepEqual(first, {
    effects: [{ kind: 'refresh-collection', collectionId: 'teammates' }],
    pinned: true,
    pinnedAt: 1_725_000_010_000,
  });
  assert.equal(pinWrites, 1);

  const second = await entry.invokeSettingsAction(context, {
    client, collectionId: 'teammates', actionId: 'pin', resourceRef: ref, input: { pinned: true },
  }, () => {});
  assert.equal(second.pinned, true);
  assert.equal(pinWrites, 1);

  assert.equal(entry.collection.actions, undefined);
  const listed = await entry.list(context, { client, collectionId: 'teammates' });
  assert.equal(listed.items[0]?.display.pinned, true);
  assert.equal(listed.items[0]?.display.pinnedAt, 1_725_000_010_000);
  assert.equal(sqlite.prepare('SELECT updated_at AS updatedAt FROM bot_profiles WHERE id = ?').get('bot-1').updatedAt, 100);

  await assert.rejects(
    entry.invokeSettingsAction(context, {
      client, collectionId: 'teammates', actionId: 'pin', resourceRef: ref, input: { pinned: 'bad' },
    }, () => {}),
    err => err?.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    entry.invokeSettingsAction(context, {
      client, collectionId: 'teammates', actionId: 'pin', resourceRef: ref, input: { pinned: false },
    }, () => { throw new Error('ACCESS_DENIED'); }),
    /ACCESS_DENIED/,
  );
});

test('companion-entry serves the remote create form and creates one buddy per request id', async t => {
  const Database = (await import('better-sqlite3')).default;
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-create-'));
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, description TEXT NOT NULL, avatar TEXT NOT NULL,
      avatar_color TEXT NOT NULL, status TEXT NOT NULL, current_version INTEGER NOT NULL, hidden_at INTEGER,
      pinned_at INTEGER, attention_at INTEGER, attention_reason TEXT, canonical_session_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_profile_versions (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, version INTEGER NOT NULL, identity_source TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, status TEXT NOT NULL
    );
    CREATE TABLE bot_session_links (
      bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, archived_at INTEGER
    );
  `);
  configureHostOwner({ userDataDir: profile, ownerId: 'companion-create-fixture' });
  configureAppDataDir(path.join(profile, 'app-data'));
  setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'companion-create-fixture');
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    rmSync(profile, { recursive: true, force: true });
  });

  let held = false;
  let failure;
  let retryFailure;
  let canonicalFailure;
  let onCreateInsert;
  let onRetryInvitation;
  let onCreateCanonical;
  let remoteActors = [];
  let homesError;
  let onHomesRequest;
  const created = [];
  const retriedInvitations = [];
  const canonicalRecoveries = [];
  const resumedInvitationBotIds = [];
  const pinnedCalls = [];
  const seedVersion = (botId, version, capabilities) => {
    sqlite.prepare(`INSERT OR REPLACE INTO bot_profile_versions VALUES (?, ?, ?, '', ?, 1)`)
      .run(`${botId}-v${version}`, botId, version, JSON.stringify(capabilities));
  };
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => held,
    async request(route, signal) {
      if (onHomesRequest) return onHomesRequest(route, signal);
      if (homesError) throw homesError;
      if (route === '/me') {
        return { actor: { id: 'human-1' }, deviceId: 'host-1', capabilities: { companionHome: true } };
      }
      if (route === '/actors') return remoteActors;
      throw new Error(`Unexpected route ${route}`);
    },
    async setPinned(botId, pinned, assertAccess) {
      assertAccess();
      pinnedCalls.push({ botId, pinned });
      const value = pinned ? 1234 : null;
      sqlite.prepare(`UPDATE bot_profiles SET pinned_at = ? WHERE id = ?`).run(value, botId);
      return value;
    },
    async createCompanion(input, assertAccess) {
      assertAccess();
      if (failure) {
        onCreateInsert?.(input);
        throw failure;
      }
      created.push(input);
      sqlite.prepare(`INSERT INTO bot_profiles VALUES (?, ?, '', '', 'violet', 'active', 1, NULL, NULL, NULL, NULL, NULL, 1, 1)`)
        .run(input.id, input.name);
      seedVersion(input.id, 1, { invitation: { stage: 'skills', startedAt: 1, updatedAt: 1 } });
      onCreateInsert?.(input);
    },
    async retryCompanionInvitation(botId, assertAccess) {
      assertAccess();
      retriedInvitations.push(botId);
      if (retryFailure) {
        onRetryInvitation?.(botId);
        throw retryFailure;
      }
      seedVersion(botId, 1, { invitation: { stage: 'skills', startedAt: 1, updatedAt: 2 } });
      onRetryInvitation?.(botId);
    },
    async createCompanionCanonicalSession(input, assertAccess) {
      assertAccess();
      canonicalRecoveries.push(input);
      if (canonicalFailure) {
        onCreateCanonical?.(input, assertAccess);
        throw canonicalFailure;
      }
      if (onCreateCanonical) {
        onCreateCanonical(input, assertAccess);
        return;
      }
      const sessionId = `session-${canonicalRecoveries.length}`;
      sqlite.prepare(`INSERT OR REPLACE INTO sessions VALUES (?, 'active')`).run(sessionId);
      sqlite.prepare(`DELETE FROM bot_session_links WHERE bot_id = ? AND role = 'canonical' AND archived_at IS NULL`).run(input.botId);
      sqlite.prepare(`INSERT INTO bot_session_links VALUES (?, ?, 'canonical', NULL)`).run(input.botId, sessionId);
      sqlite.prepare(`UPDATE bot_profiles SET canonical_session_id = ? WHERE id = ?`).run(sessionId, input.botId);
    },
    resumeCompanionInvitation(botId) {
      resumedInvitationBotIds.push(botId);
    },
  });
  t.after(() => entry.dispose());

  const context = { controllerDeviceId: 'laptop-1' };
  const client = { protocolVersion: 1, primitives: ['form', 'action'], locale: 'zh-CN' };
  const ref = { collectionId: 'teammates', kind: 'bot', id: 'create' };
  const submit = async (input, assertAccess = () => {}) => {
    const form = await entry.get(context, { ref, client });
    return entry.invokeSettingsAction(context, {
      client, collectionId: 'teammates', actionId: form.actions[0].id, resourceRef: ref, input,
    }, assertAccess);
  };

  assert.deepEqual(entry.collection.actions?.map(action => action.id), ['open-create']);
  const form = await entry.get(context, { ref, client });
  assert.equal(form.blocks[0].id, 'create');
  assert.equal(form.blocks[0].primitive, 'form');
  assert.deepEqual(form.actions[0].fields.map(field => field.id), ['name', 'avatarImageBase64']);
  assert.equal(form.blocks[0].data.actionId, form.actions[0].id);
  assert.equal(form.actions[1].id, 'open-agent-import');
  assert.deepEqual(await entry.invokeSettingsAction(context, {
    client, collectionId: 'teammates', actionId: 'open-agent-import', resourceRef: ref,
  }, () => {}), { effects: [{ kind: 'navigate',
    target: { kind: 'resource', ref: { collectionId: 'companion-import', kind: 'import', id: 'sources' } } }] });
  await assert.rejects(entry.get(context, { ref, client: { ...client, primitives: ['action'] } }),
    err => err?.code === 'NOT_FOUND');

  const input = { name: ' Mochi ', avatarImageBase64: 'aW1n', requestId: 'request-0123456789ab' };
  const first = await submit(input);
  assert.equal(created.length, 1);
  assert.deepEqual({ ...created[0], id: undefined }, { id: undefined, name: 'Mochi', avatarImageBase64: 'aW1n', locale: 'zh-CN' });
  assert.match(created[0].id, /^bot_mobile_[a-f0-9]{40}$/);
  assert.deepEqual(first.effects, [
    { kind: 'refresh-collection', collectionId: 'teammates' },
    { kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: created[0].id } } },
  ]);
  const botId = created[0].id;
  assert.deepEqual(resumedInvitationBotIds, []);

  const pendingListing = await entry.list(context, { collectionId: 'teammates', client });
  assert.deepEqual(pendingListing.items.map(item => item.ref.id), [botId]);
  const pendingResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.deepEqual(pendingResource.blocks?.find(block => block.id === 'invitation')?.data, { stage: 'skills' });
  assert.equal(pendingResource.actions, undefined);
  const pinnedPending = await entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    actionId: 'pin',
    input: { pinned: true },
  }, () => {});
  assert.equal(pinnedPending.pinnedAt, 1234);
  assert.deepEqual(pinnedCalls, [{ botId, pinned: true }]);
  sqlite.prepare(`UPDATE bot_profiles SET pinned_at = NULL WHERE id = ?`).run(botId);

  const retried = await submit(input);
  assert.equal(created.length, 1);
  assert.equal(retriedInvitations.length, 0);
  assert.equal(canonicalRecoveries.length, 0);
  assert.deepEqual(resumedInvitationBotIds, [botId]);
  assert.deepEqual(retried.effects, first.effects);

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  homesError = new ChatResponseError('IDENTITY_MISMATCH', 403);
  await assert.rejects(
    entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client }),
    err => err instanceof ChatResponseError && err.message === 'IDENTITY_MISMATCH',
  );
  homesError = new Error('cloud unavailable');
  const failedResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(failedResource.actions?.length, 1);
  assert.deepEqual(failedResource.blocks?.find(block => block.id === 'invitation')?.data, {
    stage: 'failed',
    operationActions: { 'retry-invitation': failedResource.actions[0].id },
  });
  const retryResult = await entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: failedResource.ref,
    actionId: failedResource.actions[0].id,
  }, () => {});
  assert.deepEqual(retryResult, { effects: [{ kind: 'refresh-collection', collectionId: 'teammates' }] });
  assert.deepEqual(retriedInvitations, [botId]);
  homesError = undefined;

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error', avatarRequested: true } });
  const nonOrdinaryFailed = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(nonOrdinaryFailed.actions, undefined);
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  const staleFailedResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  seedVersion(botId, 1, { invitation: { stage: 'ready', startedAt: 1, updatedAt: 3 } });
  await assert.rejects(entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: staleFailedResource.ref,
    actionId: staleFailedResource.actions[0].id,
  }, () => {}), err => err?.code === 'PRECONDITION_FAILED');

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  const movedFailedResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  remoteActors = [{ id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mochi', homeDeviceId: 'other-host' }];
  entry.invalidate();
  await assert.rejects(entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: movedFailedResource.ref,
    actionId: movedFailedResource.actions[0].id,
  }, () => {}), err => err?.code === 'PRECONDITION_FAILED');
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  assert.deepEqual(retriedInvitations, [botId]);
  remoteActors = [];
  entry.invalidate();

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  entry.invalidate();
  onHomesRequest = (_route, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    queueMicrotask(() => entry.invalidate());
  });
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  assert.deepEqual(retriedInvitations, [botId]);
  onHomesRequest = undefined;

  sqlite.prepare(`UPDATE bot_profile_versions SET capabilities_json = '{corrupt' WHERE bot_id = ?`).run(botId);
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  sqlite.prepare(`UPDATE bot_profile_versions SET capabilities_json = '' WHERE bot_id = ?`).run(botId);
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  remoteActors = [{ id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mochi', homeDeviceId: 'host-1', disabled: true }];
  entry.invalidate();
  await assert.rejects(entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client }),
    err => err?.code === 'NOT_FOUND');
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  assert.deepEqual(retriedInvitations, [botId]);
  remoteActors = [];
  entry.invalidate();

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 2, error: 'network error' } });
  const recoveredFailed = await submit(input);
  assert.deepEqual(retriedInvitations, [botId, botId]);
  assert.equal(canonicalRecoveries.length, 0);
  assert.deepEqual(recoveredFailed.effects, first.effects);

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 3, error: 'network error' } });
  retryFailure = new Error('[PRECONDITION_FAILED] No failed ordinary invitation to retry');
  onRetryInvitation = () => {
    seedVersion(botId, 1, { invitation: { stage: 'skills', startedAt: 1, updatedAt: 4 } });
  };
  const concurrentRetried = await submit(input);
  assert.deepEqual(concurrentRetried.effects, first.effects);
  onRetryInvitation = undefined;

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 5, error: 'network error' } });
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  retryFailure = undefined;

  seedVersion(botId, 1, { invitation: { stage: 'ready', startedAt: 1, updatedAt: 6 } });
  remoteActors = [{ id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mochi', homeDeviceId: 'other-host' }];
  entry.invalidate();
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  assert.equal(canonicalRecoveries.length, 0);

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 6, error: 'network error' } });
  await assert.rejects(entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client }),
    err => err?.code === 'NOT_FOUND');

  seedVersion(botId, 1, { invitation: { stage: 'ready', startedAt: 1, updatedAt: 6 } });
  remoteActors = [{ id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mochi', homeDeviceId: 'host-1' }];
  entry.invalidate();
  let capturedCanonicalGuard;
  onCreateCanonical = (_input, assertAccess) => {
    capturedCanonicalGuard = assertAccess;
    entry.invalidate();
    assert.throws(() => capturedCanonicalGuard(), err => err?.code === 'NOT_FOUND');
    throw new Error('[PRECONDITION_FAILED] Home proof invalidated');
  };
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  onCreateCanonical = undefined;
  canonicalRecoveries.length = 0;

  entry.invalidate();
  const recoveredCanonical = await submit(input);
  assert.deepEqual(canonicalRecoveries, [{
    botId,
    expectedCanonicalSessionId: null,
    expectedProfileVersion: 1,
    recoverMissingOnly: false,
  }]);
  assert.deepEqual(recoveredCanonical.effects, first.effects);

  seedVersion(botId, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 7, error: 'welcome failed' } });
  const failedWithCanonical = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(failedWithCanonical.actions?.length, 1);
  assert.deepEqual(failedWithCanonical.blocks?.find(block => block.id === 'invitation')?.data, {
    stage: 'failed',
    operationActions: { 'retry-invitation': failedWithCanonical.actions[0].id },
  });
  assert.equal(failedWithCanonical.links.some(link =>
    link.rel === 'conversation' && link.target.kind === 'session' && link.target.sessionId === 'session-1'), true);
  seedVersion(botId, 1, { invitation: { stage: 'avatar', startedAt: 1, updatedAt: 7 } });
  const avatarRetryWithCanonical = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(Boolean(avatarRetryWithCanonical.blocks?.some(block => block.id === 'invitation')), false);
  assert.equal(avatarRetryWithCanonical.links.some(link =>
    link.rel === 'conversation' && link.target.kind === 'session' && link.target.sessionId === 'session-1'), true);
  seedVersion(botId, 1, { invitation: { stage: 'ready', startedAt: 1, updatedAt: 8 } });

  const readyAgain = await submit(input);
  assert.equal(canonicalRecoveries.length, 1);
  assert.deepEqual(readyAgain.effects, first.effects);

  sqlite.prepare(`UPDATE sessions SET status = 'deleted' WHERE id = 'session-1'`).run();
  const recoveredDeletedCanonical = await submit(input);
  assert.deepEqual(canonicalRecoveries[1], {
    botId,
    expectedCanonicalSessionId: 'session-1',
    expectedProfileVersion: 1,
    recoverMissingOnly: false,
  });
  assert.deepEqual(recoveredDeletedCanonical.effects, first.effects);

  sqlite.prepare(`UPDATE sessions SET status = 'archived' WHERE id = 'session-2'`).run();
  onCreateCanonical = () => {};
  await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  onCreateCanonical = undefined;

  sqlite.prepare(`UPDATE sessions SET status = 'active' WHERE id = 'session-2'`).run();
  for (const update of [
    `UPDATE bot_profiles SET status = 'archived' WHERE id = ?`,
    `UPDATE bot_profiles SET status = 'deleting' WHERE id = ?`,
    `UPDATE bot_profiles SET status = 'paused' WHERE id = ?`,
    `UPDATE bot_profiles SET status = 'active', hidden_at = 10 WHERE id = ?`,
  ]) {
    sqlite.prepare(update).run(botId);
    await assert.rejects(submit(input), err => err?.code === 'PRECONDITION_FAILED');
  }
  sqlite.prepare(`UPDATE bot_profiles SET status = 'active', hidden_at = NULL WHERE id = ?`).run(botId);

  onCreateInsert = createdInput => {
    seedVersion(createdInput.id, 1, { invitation: { stage: 'failed', startedAt: 1, updatedAt: 1, error: 'sync fail' } });
  };
  await assert.rejects(
    submit({ ...input, requestId: 'request-immediate-failed-1' }),
    err => err?.code === 'PRECONDITION_FAILED',
  );
  onCreateInsert = undefined;

  failure = new Error('[ALREADY_EXISTS] already exists');
  onCreateInsert = raceInput => {
    sqlite.prepare(`INSERT INTO bot_profiles VALUES (?, ?, '', '', 'violet', 'active', 1, NULL, NULL, NULL, NULL, NULL, 1, 1)`)
      .run(raceInput.id, raceInput.name);
    seedVersion(raceInput.id, 1, { invitation: { stage: 'skills', startedAt: 1, updatedAt: 1 } });
  };
  const raced = await submit({ ...input, requestId: 'request-concurrent-race-1' });
  assert.equal(raced.effects[1].target.ref.id.startsWith('bot_mobile_'), true);
  failure = undefined;
  onCreateInsert = undefined;

  for (const bad of [
    { ...input, requestId: 'short' },
    { ...input, name: '   ' },
    { ...input, avatarImageBase64: '' },
    { ...input, modelChain: '[]' },
  ]) await assert.rejects(submit(bad), err => err?.code === 'INVALID_PARAMS');
  await assert.rejects(submit({ ...input, requestId: 'request-access-denied-1' }, () => { throw new Error('ACCESS_DENIED'); }),
    /ACCESS_DENIED/);

  failure = new Error('[INVALID_PARAMS] Model route unavailable');
  await assert.rejects(submit({ ...input, requestId: 'request-model-missing-1' }),
    err => err?.code === 'INVALID_PARAMS' && err.message === 'Model route unavailable');
  failure = new Error('[ALREADY_EXISTS] 已有同名伙伴，请换一个名字');
  await assert.rejects(submit({ ...input, requestId: 'request-duplicate-name' }), err => err?.code === 'ALREADY_EXISTS');
  failure = new Error('[PRECONDITION_FAILED] Companion database is not ready');
  await assert.rejects(submit({ ...input, requestId: 'request-db-not-ready-1' }), err => err?.code === 'PRECONDITION_FAILED');
  assert.equal(created.length, 2);
  failure = undefined;

  const fetchedBeforeBlock = await entry.get(context, { ref, client });
  entry.setIdentityBlocked(true);
  await assert.rejects(entry.invokeSettingsAction(context, {
    client, collectionId: 'teammates', actionId: fetchedBeforeBlock.actions[0].id, resourceRef: ref,
    input: { ...input, requestId: 'request-identity-blocked' },
  }, () => {}), err => err?.code === 'PRECONDITION_FAILED');
  assert.equal(created.length, 2);
  await assert.rejects(entry.get(context, { ref, client }), err => err?.code === 'NOT_FOUND');
  entry.setIdentityBlocked(false);

  held = true;
  await assert.rejects(entry.get(context, { ref, client }), err => err?.code === 'NOT_FOUND');
});

test('projects breaker-paused ordinary invitations as failed with Retry in Host remote teammate resources', async t => {
  const { default: Database } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-paused-'));
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, description TEXT NOT NULL, avatar TEXT NOT NULL,
      avatar_color TEXT NOT NULL, status TEXT NOT NULL, current_version INTEGER NOT NULL, hidden_at INTEGER,
      pinned_at INTEGER, attention_at INTEGER, attention_reason TEXT, canonical_session_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_profile_versions (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, version INTEGER NOT NULL, identity_source TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, status TEXT NOT NULL
    );
    CREATE TABLE bot_session_links (
      bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, archived_at INTEGER
    );
  `);
  configureHostOwner({ userDataDir: profile, ownerId: 'companion-paused-fixture' });
  configureAppDataDir(path.join(profile, 'app-data'));
  let failWrites = true;
  let failedAttempts = 0;
  let onFailedAttempt;
  const dbClient = {
    drizzle: drizzle(sqlite),
    async tx(name) {
      if (failWrites && name === 'bots.updateProfile') {
        failedAttempts += 1;
        onFailedAttempt?.(failedAttempts);
        throw new Error('UNIQUE constraint failed: bot_profile_versions.bot_id, bot_profile_versions.version');
      }
      return {};
    },
  };
  setCurrentDbClient(dbClient, 'companion-paused-fixture');
  setBotInvitationRuntimeReady({});
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    rmSync(profile, { recursive: true, force: true });
  });

  const retriedInvitations = [];
  const resumedInvitationBotIds = [];
  let remoteActors = [];
  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-1',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    async request(route) {
      if (route === '/me') {
        return { actor: { id: 'human-1' }, deviceId: 'host-1', capabilities: { companionHome: true } };
      }
      if (route === '/actors') return remoteActors;
      throw new Error(`Unexpected route ${route}`);
    },
    async createCompanion() {},
    async retryCompanionInvitation(botId, assertAccess) {
      assertAccess();
      retriedInvitations.push(botId);
      queueBotInvitation(botId, {
        createCanonicalSession: async () => null,
        broadcastProfileChanged() {},
      }, true, {
        translate: key => key,
        insertOpening: async () => ({}),
      });
    },
    resumeCompanionInvitation(botId) {
      resumedInvitationBotIds.push(botId);
    },
  });
  t.after(() => entry.dispose());

  const context = { controllerDeviceId: 'laptop-1' };
  const client = { protocolVersion: 1, primitives: ['form', 'action'], locale: 'zh-CN' };
  const requestId = 'request-paused-0123456789';
  const botId = `bot_mobile_${(await import('node:crypto')).createHash('sha256')
    .update(JSON.stringify([activeOwnerScopeKey(), context.controllerDeviceId, requestId]))
    .digest('hex').slice(0, 40)}`;
  sqlite.prepare(`INSERT INTO bot_profiles VALUES (?, 'Mochi', '', '', 'violet', 'active', 1, NULL, NULL, NULL, NULL, NULL, 1, 1)`)
    .run(botId);
  sqlite.prepare(`INSERT INTO bot_profile_versions VALUES (?, ?, 1, '', ?, 1)`)
    .run(`${botId}-v1`, botId, JSON.stringify({ invitation: { id: 'inv-paused', stage: 'profile', locale: 'zh-CN', avatarRequested: false } }));

  const beforePause = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.deepEqual(beforePause.blocks?.find(block => block.id === 'invitation')?.data, { stage: 'profile' });
  assert.equal(beforePause.actions, undefined);

  const attempt1 = Promise.withResolvers();
  const attempt2 = Promise.withResolvers();
  const paused = Promise.withResolvers();
  onFailedAttempt = count => {
    if (count === 1) attempt1.resolve();
    if (count === 2) attempt2.resolve();
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    queueBotInvitation(botId, {
      createCanonicalSession: async () => null,
      broadcastProfileChanged: ({ botId: id }) => {
        if (id === botId && isBotInvitationPersistencePaused(botId, dbClient)) paused.resolve();
      },
    }, false, {
      translate: key => key,
      insertOpening: async () => ({}),
    });
    await attempt1.promise;
    await flushMicrotasks();
    t.mock.timers.tick(2_000);
    await attempt2.promise;
    await flushMicrotasks();
    t.mock.timers.tick(10_000);
    await paused.promise;
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(isBotInvitationPersistencePaused(botId, dbClient), true);

  const pausedList = await entry.list(context, { collectionId: 'teammates', client });
  assert.equal(pausedList.items[0].ref.id, botId);
  assert.notEqual(pausedList.items[0].revision, beforePause.revision);

  const pausedResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(pausedResource.actions?.length, 1);
  assert.deepEqual(pausedResource.blocks?.find(block => block.id === 'invitation')?.data, {
    stage: 'failed',
    operationActions: { 'retry-invitation': pausedResource.actions[0].id },
  });

  const createRef = { collectionId: 'teammates', kind: 'bot', id: 'create' };
  const createForm = await entry.get(context, { ref: createRef, client });
  await entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    actionId: createForm.actions[0].id,
    resourceRef: createRef,
    input: { name: 'Mochi', avatarImageBase64: 'aW1n', requestId },
  }, () => {});
  assert.deepEqual(retriedInvitations, [botId]);
  assert.deepEqual(resumedInvitationBotIds, []);

  await flushMicrotasks();
  assert.equal(isBotInvitationPersistencePaused(botId, dbClient), true);

  const retryAgainResource = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(retryAgainResource.actions?.length, 1);
  failWrites = false;
  const retryResult = await entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    actionId: retryAgainResource.actions[0].id,
    input: {},
  }, () => {});
  assert.deepEqual(retryResult, { effects: [{ kind: 'refresh-collection', collectionId: 'teammates' }] });
  assert.deepEqual(retriedInvitations, [botId, botId]);
  assert.equal(isBotInvitationPersistencePaused(botId, dbClient), false);

  await assert.rejects(entry.invokeSettingsAction(context, {
    client,
    collectionId: 'teammates',
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId },
    actionId: retryAgainResource.actions[0].id,
    input: {},
  }, () => {}), err => err?.code === 'PRECONDITION_FAILED');

  sqlite.prepare(`INSERT INTO sessions VALUES ('session-avatar', 'active')`).run();
  sqlite.prepare(`INSERT INTO bot_session_links VALUES (?, 'session-avatar', 'canonical', NULL)`).run(botId);
  sqlite.prepare(`UPDATE bot_profiles SET canonical_session_id = 'session-avatar' WHERE id = ?`).run(botId);
  sqlite.prepare(`UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?`)
    .run(JSON.stringify({ invitation: { id: 'inv-avatar', stage: 'avatar', locale: 'zh-CN', avatarRequested: false } }), botId);
  remoteActors = [{ id: 'actor-1', kind: 'bot', externalId: botId, name: 'Mochi', homeDeviceId: 'host-1' }];
  entry.invalidate();
  const avatarReady = await entry.get(context, { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, client });
  assert.equal(Boolean(avatarReady.blocks?.some(block => block.id === 'invitation')), false);
  assert.equal(avatarReady.links.some(link =>
    link.rel === 'conversation' && link.target.kind === 'session' && link.target.sessionId === 'session-avatar'), true);
});

for (const [randomness, wait] of [[0, 1_000], [0.5, 5_500], [1, 10_000]]) {
  test(`spreads a chat service restart over one to ten seconds (random ${randomness})`, async t => {
    const s = stream(t, randomness);
    await setImmediate();
    const ws = await s.ackReady();
    ws.emit('message', '{"type":"subscribed","scope":"actor:human"}');
    ws.readyState = 0;
    ws.emit('close', 1012);
    t.mock.timers.tick(wait - 1); await setImmediate();
    assert.equal(s.sockets.length, 1);
    t.mock.timers.tick(1); await setImmediate();
    assert.equal(s.sockets.length, 2);
  });
}

for (const [stableMs, wait] of [[9_999, 1_000], [10_000, 500]]) {
  test(`resets the reconnect backoff only after ${stableMs === 10_000 ? 'ten stable seconds' : 'more than a short connection'}`, async t => {
    const s = stream(t, 1);
    await setImmediate();
    s.sockets[0].terminate();
    t.mock.timers.tick(500); await setImmediate();
    assert.equal(s.sockets.length, 2);
    const ws = await s.ackReady();
    ws.emit('message', '{"type":"changes","scope":"actor:human","cursor":"1","changes":[]}');
    t.mock.timers.tick(stableMs); await setImmediate();
    ws.terminate();
    t.mock.timers.tick(wait - 1); await setImmediate();
    assert.equal(s.sockets.length, 2);
    t.mock.timers.tick(1); await setImmediate();
    assert.equal(s.sockets.length, 3);
  });
}

test('a long connection that never confirmed its subscription keeps the reconnect backoff', async t => {
  const s = stream(t, 1);
  await setImmediate();
  const ws = await s.ackReady();
  t.mock.timers.tick(30_000); await setImmediate();
  ws.emit('pong');
  t.mock.timers.tick(30_000); await setImmediate();
  assert.notEqual(ws.readyState, ws.OPEN);
  t.mock.timers.tick(500); await setImmediate();
  assert.equal(s.sockets.length, 2);
  await s.ackReady();
  t.mock.timers.tick(30_000); await setImmediate();
  s.sockets[1].emit('pong');
  t.mock.timers.tick(30_000); await setImmediate();
  t.mock.timers.tick(999); await setImmediate();
  assert.equal(s.sockets.length, 2);
  t.mock.timers.tick(1); await setImmediate();
  assert.equal(s.sockets.length, 3);
});

test('a recovered cursor has to confirm its new subscription before the connection counts as healthy', async t => {
  const s = stream(t, 1);
  await setImmediate();
  s.sockets[0].terminate();
  t.mock.timers.tick(500); await setImmediate();
  const ws = await s.ackReady();
  ws.emit('message', '{"type":"subscribed","scope":"actor:human"}');
  t.mock.timers.tick(20_000); await setImmediate();
  ws.emit('message', '{"type":"scope_error","scope":"actor:human","error":{"code":"RESET_REQUIRED","details":{"head":"9"}}}');
  await setImmediate();
  assert.deepEqual(ws.sent.at(-1), { type: 'subscribe', scope: 'actor:human', after: '9' });
  t.mock.timers.tick(10_000); await setImmediate();
  ws.emit('pong');
  assert.equal(ws.readyState, ws.OPEN);
  t.mock.timers.tick(30_000); await setImmediate();
  assert.notEqual(ws.readyState, ws.OPEN, 'an unconfirmed subscription is given up after two pings');
  t.mock.timers.tick(999); await setImmediate();
  assert.equal(s.sockets.length, 2);
  t.mock.timers.tick(1); await setImmediate();
  assert.equal(s.sockets.length, 3);
});

test('an account refresh during a service restart wait neither shortens it nor connects twice', async t => {
  const s = stream(t, 1);
  await setImmediate();
  const ws = await s.ackReady();
  ws.readyState = 0;
  ws.emit('close', 1012);
  await s.runtime.authChanged();
  t.mock.timers.tick(9_999); await setImmediate();
  assert.equal(s.sockets.length, 1);
  t.mock.timers.tick(1); await setImmediate();
  assert.equal(s.sockets.length, 2);
  t.mock.timers.tick(10_000); await setImmediate();
  assert.equal(s.sockets.length, 2);
});
