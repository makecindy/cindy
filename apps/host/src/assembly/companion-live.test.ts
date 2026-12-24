import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHostDeviceLink } from '../device-link.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import {
  COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, DeviceLinkClient, DeviceLinkError, sharedTaskGuestPeer,
  type InvokePayload, type OutboundSendGuard,
} from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { companionSnapshot, createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostCompanionEntry } from '../agent/companion-entry.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostSessionActivityTracker } from '../agent/session-status-activity.js';
import { createHostMessageStore } from '../message-store.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { assembleCompanionLiveReader, companionLiveFields } from './companion-live.js';

const ownerId = 'synthetic-user';
const version = COMPANION_LIVE_VERSION;
const list = { version, kind: 'list' };
const reply = { version, kind: 'reply', companionId: 'ada' };
const history = { ...reply, kind: 'history', limit: 1 };

async function resources(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-buddy-live-')));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const source = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const state = { held: false, generation: 0, drains: 0, close: 0, inbound: 0, offline: false, stop: false,
    duringDrain: async () => {}, beforeDelivery: async () => {} };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource: source, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement() {
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  assert.ok(occupancy.admission);
  configureUserDataDir(profile);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, ownerId);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  async function replaceDatabase() {
    const alternate = path.join(tmp, 'alternate');
    fs.mkdirSync(alternate);
    const other = await openOwnerDatabase({ userDataDir: alternate, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    const replacement = createDbClientForHandle({ db: other.db, drizzle: other.drizzle, dispose: async () => { other.db.close(); } });
    setCurrentDbClient(replacement, ownerId);
    t.after(async () => { clearCurrentDbClient(replacement); await replacement.dispose(); });
  }
  const db = client.drizzle;
  for (const id of ['ada', 'away', 'hidden', 'archived', 'demoted']) {
    const sessionId = id + '-main';
    db.insert(sessions).values({ id: sessionId, source: 'bot', title: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(botProfiles).values({ id, displayName: id, description: 'reviewer', canonicalSessionId: sessionId,
      status: id === 'archived' ? 'archived' : 'active', hiddenAt: id === 'hidden' ? 1 : null, createdAt: 1, updatedAt: 1 }).run();
    db.insert(botSessionLinks).values({ id: id + '-link', botId: id, sessionId, role: 'canonical', createdAt: 1 }).run();
  }
  const write = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  await write('ada-main', { clientId: 'first', createdAt: 2, role: 'user', content: 'question' });
  await write('ada-main', { clientId: 'answer', createdAt: 3, role: 'assistant', content: '🐝'.repeat(8001) });
  const tracker = createHostSessionActivityTracker({ emit() {}, minIntervalMs: 0 });
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const request = { kind: 'permission' as const, requestId: 'ask', toolName: 'Bash', input: {} };
  tracker.handleEvent({ type: 'session_changed', sessionId: 'ada-main', patch: { title: 'ada', agentKind: 'cc' } });
  tracker.handleEvent({ sessionId: 'ada-main', event: { type: 'status', data: { isRunning: true } } });
  tracker.handleEvent({ type: 'interaction_request', sessionId: 'ada-main', request });
  const waiting = broker.requestHost('ada-main', request, new AbortController().signal, { isCurrent: () => true });
  t.after(async () => { broker.dispose(); tracker.dispose(); await waiting; });

  const homes = createCompanionHomeRegistry();
  const actors = ['ada', 'away'].map(externalId => ({ kind: 'bot', externalId, name: externalId,
    id: 'actor-' + externalId, homeDeviceId: externalId === 'ada' ? 'host' : 'elsewhere' }));
  homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'host', humanActorId: 'person', actors, demotedBotIds: ['demoted'] }));
  const entry = createHostCompanionEntry({
    profileHeld: () => state.held, profileHoldGeneration: () => state.generation, selfDeviceId: () => 'host',
    async request<T>(route: string): Promise<T> {
      assert.ok(route === '/me' || route === '/actors');
      return structuredClone(route === '/me' ? { actor: { id: 'person' }, deviceId: 'host', capabilities: { companionHome: true } } : actors) as T;
    },
  });
  t.after(() => entry.dispose());
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
  const access = createRemoteControlAccess(settings);
  const relayOptions = { devices: ['host', 'phone'], duplicateInvoke: () => false as const };
  const relay = await startClassicDeviceLinkRelay(relayOptions);
  t.after(() => relay.close());
  const services = {
    profileDir: profile, currentDeviceId: 'host', account: { authenticated: true, realm: 'global' }, accountUser: { id: ownerId, passportId: 'passport' },
    sessionControlAdmission: { profile, current: () => occupancy.admission },
    inputQueue: {
      isHeldForDesktop: () => state.held, profileHoldGeneration: () => state.generation,
      async drainHistories() { state.drains++; await state.duringDrain(); }, isTurnRunning: () => false,
    },
    entry, companionAssembly: { local: () => ({ host: { homes } }) }, pending: broker.pending,
  };
  const mount = { services, entry, pending: broker.pending };
  return { t, profile, mount, request, relay, access, services, state, homes, settings, tracker, entry, replaceDatabase, db, client, write };
}

async function connect(t: ReturnType<typeof lifoCleanup>, url: string) {
  const child = fork(new URL('./companion-live.fixture.ts', import.meta.url), [url], { execArgv: ['--import', 'tsx'] });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.connected) child.disconnect(); await exit; });
  async function receive() {
    const [message] = await Promise.race([once(child, 'message'), exit.then(() => assert.fail('Controller exited early'))]);
    return message;
  }
  const { ready } = await receive();
  assert.equal(ready, child.pid);
  assert.notEqual(ready, process.pid);
  let sequence = 0;
  async function invoke(request: Record<string, string | number>) {
    const id = ++sequence;
    const delivery = Promise.withResolvers<Awaited<ReturnType<typeof receive>>>();
    const accept = (message: Awaited<ReturnType<typeof receive>>) => {
      if (message.id === id) delivery.resolve(message);
    };
    child.on('message', accept);
    try {
      child.send({ id, request });
      return await Promise.race([delivery.promise, exit.then(() => assert.fail('Controller stopped during invoke'))]);
    } finally { child.off('message', accept); }
  }
  return { invoke, controller: child.pid };
}

async function fixture(context: TestContext) {
  const { t, mount, relay, access, services, state, homes, settings, tracker, entry, replaceDatabase, db, client, write } = await resources(context);
  const device = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host',
    getHello: () => ({ deviceName: 'host', platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  t.after(() => device.stop());
  const registry = createInvokeRegistry();
  const transport = {
    registry, captureInboundController: () => () => !state.stop, connectionFor: () => device, inboundEpoch: () => state.inbound, closeEpoch: () => state.close,
    isOffline: () => state.offline, scrubPending: () => device.scrubUnauthorizedPending(),
    captureResourceAccess(peer: string) {
      const generation = access.remoteControlAccessGeneration();
      const grant = access.deviceAccessGeneration(peer);
      return () => {
        if (state.stop || !settings.readDeviceLinkSettings().remoteControlEnabled || !access.isControllerAccessAllowed(peer) ||
            generation !== access.remoteControlAccessGeneration() || grant !== access.deviceAccessGeneration(peer))
          throwIpcError('PERMISSION_DENIED', 'Revoked');
      };
    },
  };
  const scope = assembleCompanionLiveReader(transport, mount, tracker);
  t.after(() => scope.dispose());
  const call = (peer: string, args: unknown[]) => runDeviceLinkInvokeContext({
    controllerDeviceId: peer, channel: COMPANION_LIVE_CHANNEL,
  }, () => registry.dispatch(COMPANION_LIVE_CHANNEL, args));
  let guard: OutboundSendGuard | undefined;
  device.onFrame(async frame => {
    const peer = frame.src;
    if (!peer || !frame.id) return;
    if (frame.kind === 'link-open') {
      device.sendLinkAccept(peer, frame.id, { appVersion: 'fixture', allowlistHash: 'fixture', capabilities: [] });
    }
    if (frame.kind !== 'invoke') return;
    const { channel, args } = frame.payload as InvokePayload;
    assert.equal(channel, COMPANION_LIVE_CHANNEL);
    try {
      const result = await call(peer, args);
      guard = scope.sendGuard(peer, result);
      await state.beforeDelivery();
      device.sendInvokeResult(peer, frame.id, { ok: true, result }, guard);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'UNKNOWN';
      device.sendInvokeResult(peer, frame.id, { ok: false, error: { code: 'IPC_ERROR', message: '[' + code + ']' } });
    }
  });
  device.start();
  await device.waitUntilOnline(8000);
  const { invoke, controller } = await connect(t, relay.url);
  return { invoke, call, registry, guard: () => guard, scope, homes, settings, client, state, services, device, tracker,
    transport, mount, db, entry, controller, access, replaceDatabase, write };
}

test('controlled companion device reads only local visible profiles, pending activity and persisted Unicode text', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const view = await f.invoke(list);
  assert.equal(view.error, undefined);
  assert.equal(view.result.version, version);
  assert.deepEqual(Object.keys(view.result).sort(), Object.keys(companionLiveFields.list).sort());
  assert.deepEqual(view.result.conversations, { ada: 'ada-main' });
  assert.equal(view.result.companions.length, 1);
  const [buddy] = view.result.companions;
  assert.equal(buddy.status, 'awaiting');
  assert.equal(buddy.interactions.length, 1);
  assert.equal(view.result.sessions[buddy.interactions[0].ref], 'ada-main');
  for (const companionId of ['away', 'hidden', 'archived', 'demoted']) {
    assert.match((await f.invoke({ ...reply, companionId })).error, /TARGET_UNAVAILABLE/);
  }
  assert.match((await f.invoke({ ...reply, version: 0 })).error, /INVALID_PARAMS/);
  assert.equal(f.state.drains, 0);
  const last = await f.invoke(reply);
  assert.equal(last.error, undefined);
  assert.equal(last.result.reply.text, '🐝'.repeat(8000));
  assert.equal(last.result.reply.truncated, true);
  const recent = await f.invoke(history);
  assert.equal(recent.result.history.more, true);
  assert.equal(recent.result.history.messages[0].text, '🐝'.repeat(2000));
  assert.equal(recent.result.history.messages[0].truncated, true);
  assert.equal(f.state.drains, 2);
  assert.equal(f.guard()?.isAuthorized(), false);
  for (let i = 0; i < 51; i++)
    await f.write('ada-main', { clientId: 'more-' + i, role: 'user', content: 'message ' + i });
  const limited = await f.invoke({ ...history, limit: 999 });
  assert.equal(limited.result.history.messages.length, 50);
  assert.equal(limited.result.history.more, true);
  const delivered = await f.call('phone', [list]);
  assert.equal(f.scope.sendGuard('another', delivered).isAuthorized(), false);
  assert.equal(f.scope.sendGuard('phone', { ...Object(delivered) }).isAuthorized(), false);
  assert.equal(f.scope.sendGuard('phone', delivered).isAuthorized(), true);
  f.state.inbound++;
  assert.equal(f.scope.sendGuard('phone', delivered).isAuthorized(), false);
  await assert.rejects(f.registry.dispatch(COMPANION_LIVE_CHANNEL, [list]), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.call(sharedTaskGuestPeer('t', 'person', 'phone'), [reply]), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.call('unknown', [list]), { code: 'PERMISSION_DENIED' });
  assert.throws(() => assembleCompanionLiveReader(f.transport, f.mount, f.tracker), /already registered/);
  f.scope.dispose();
  assert.ok(!f.registry.has(COMPANION_LIVE_CHANNEL));
});

function monitorSettings(t: TestContext) {
  const waits: number[] = [];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const wait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (array: Int32Array, index: number, value: number, timeout?: number) => {
      const trace = new Error().stack;
      const before = performance.now();
      const result = wait(array, index, value, timeout);
      if (trace?.includes('test-slow-fs.ts') && trace.includes('settings-store.ts') && result === 'timed-out')
        waits.push(performance.now() - before);
      return result;
    });
  }
  return waits;
}

test('companion hold, controller revocation and link rotation invalidate reads before delivery', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const waits = monitorSettings(t);
  f.state.held = true;
  assert.match((await f.invoke(history)).error, /PRECONDITION_FAILED|WRITER_STILL_RUNNING/);
  assert.equal(f.state.drains, 0);
  f.state.held = false;
  f.state.duringDrain = async () => {
    await f.settings.writeDeviceLinkSetting('revokedControllers', ['phone']);
    await f.settings.writeDeviceLinkSetting('revokedControllers', []);
  };
  assert.match((await f.invoke(reply)).error, /PERMISSION_DENIED/);
  assert.equal(f.state.drains, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(waits.length >= 4 && waits.every(n => n > 0), JSON.stringify(waits));
    t.diagnostic(JSON.stringify({ op: 'companion-settings-revoke-restore', seed: process.env.CINDY_TEST_SLOW_FS_SEED,
      host: process.pid, controller: f.controller, waits }));
  }
  for (const change of [
    () => f.state.close++, () => f.state.inbound++, () => f.state.generation++,
    () => { f.services.accountUser.passportId += '2'; }, () => f.access.bumpDeviceAccessGeneration('phone'), () => setCurrentDbClient(f.client, ownerId),
  ]) {
    f.state.duringDrain = async () => { change(); };
    assert.match((await f.invoke(history)).error, /PERMISSION_DENIED|PRECONDITION_FAILED/);
    f.state.duringDrain = async () => {};
    assert.equal((await f.invoke(reply)).result.reply.truncated, true);
  }
  f.state.offline = true;
  assert.match((await f.invoke(list)).error, /PERMISSION_DENIED/);
  f.state.offline = false;
  f.state.beforeDelivery = async () => { f.state.inbound++; };
  assert.match((await f.invoke(list)).error, /PERMISSION_DENIED/);
  f.state.beforeDelivery = async () => {};
  f.state.duringDrain = async () => { commitVolatileAppSession('cloud', 'other', true); };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED/);
});

test('companion home changes, hidden profiles and retired leases cannot deliver a drained result', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const prior = f.homes.snapshot();
  f.state.duringDrain = async () => { f.homes.update({ ...prior, demotedBotIds: ['ada'] }); };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED/);
  f.homes.update(prior);
  f.state.duringDrain = async () => { f.db.update(botProfiles).set({ hiddenAt: 23 }).run(); };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED/);
  assert.deepEqual((await f.invoke(list)).result.companions, []);
  f.db.update(botProfiles).set({ hiddenAt: null }).run();
  f.state.duringDrain = async () => { f.services.sessionControlAdmission = { ...f.services.sessionControlAdmission }; };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED/);
  f.state.duringDrain = f.replaceDatabase;
  assert.match((await f.invoke(history)).error, /PRECONDITION_FAILED/);
  assert.match((await f.invoke(list)).error, /PRECONDITION_FAILED/);
  setCurrentDbClient(f.client, ownerId);
  f.state.duringDrain = async () => { f.scope.dispose(); };
  assert.match((await f.invoke(reply)).error, /PERMISSION_DENIED/);
  assert.equal(f.registry.has(COMPANION_LIVE_CHANNEL), false);
});

async function productionFixture(context: TestContext) {
  const data = await resources(context);
  const { t, profile, relay, entry, mount, request, settings, state } = data;
  await settings.writeDeviceLinkSetting('agentNetEnabled', false);
  const noWrite = () => assert.fail('Unexpected mutation during companion read');
  let publish: (event: unknown) => void = noWrite;
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture',
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => !state.stop,
    invoke: async () => ({ status: 404, body: {} }), subscribe(listener) { publish = listener; return () => { publish = noWrite; }; },
    disableShareAvailability: noWrite, send: noWrite, preparePiSkillRuntime: noWrite, createRuntimeSession: noWrite,
    closeRuntimeSession: noWrite, atContext: noWrite, abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite, setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false, companionEntry: entry, companionLive: mount,
    companionControl: { receiveVersion: () => 1, active: () => null, directory: async () => [], holdGeneration: () => state.generation },
  });
  t.after(() => host.stop());
  const deadline = performance.now() + 8000;
  while (host.state().status !== 'online') {
    if (performance.now() > deadline) assert.fail('Host did not reach the isolated relay');
    await nextTurn();
  }
  const phone = await connect(t, relay.url);
  publish({ type: 'session_changed', sessionId: 'ada-main', patch: { title: 'ada', agentKind: 'cc' } });
  publish({ sessionId: 'ada-main', event: { type: 'status', data: { isRunning: true } } });
  publish({ type: 'interaction_request', sessionId: 'ada-main', request });
  return { ...data, ...phone, host };
}

test('default Host serves same-account companion calls through its private Device Link registry', { timeout: 30000 }, async t => {
  const f = await productionFixture(t);
  assert.deepEqual((await f.invoke({ kind: 'caps' })).result, { companionCloud: 2, companionCloudReceive: 1 });
  const view = await f.invoke(list);
  assert.equal(view.error, undefined);
  assert.equal(view.result.companions[0].status, 'awaiting');
  assert.deepEqual(view.result.conversations, { ada: 'ada-main' });
  assert.equal((await f.invoke(reply)).result.reply.text, '🐝'.repeat(8000));
  assert.equal((await f.invoke(history)).result.history.messages[0].text, '🐝'.repeat(2000));
  assert.match((await f.invoke({ ...reply, companionId: 'away' })).error, /TARGET_UNAVAILABLE/);
  f.state.duringDrain = async () => { throw new Error('private-source-sentinel'); };
  assert.equal((await f.invoke(reply)).error, '[INTERNAL] Companion read unavailable');
  f.state.duringDrain = async () => { f.services.accountUser.passportId += '-changed'; };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED/);
});

test('default Host rechecks the actual WS send and removes the sensitive payload under backpressure', { timeout: 30000 }, async t => {
  const f = await productionFixture(t);
  const send = DeviceLinkClient.prototype.sendInvokeResult;
  const captures: OutboundSendGuard[] = [];
  let fail = true;
  t.mock.method(DeviceLinkClient.prototype, 'sendInvokeResult', function (this: DeviceLinkClient, ...args: Parameters<typeof send>) {
    const [peer, , payload, guard] = args;
    if (peer === 'phone' && payload.ok) {
      assert.ok(guard && guard.isAuthorized());
      captures.push(guard);
      if (fail) {
        f.state.generation++;
        assert.equal(guard.isAuthorized(), false);
        if (captures.length === 2) throw new DeviceLinkError('BACKPRESSURE', 'synthetic pressure');
      }
    }
    return send.apply(this, args);
  });
  for (const request of [reply, history]) {
    const outcome = await f.invoke(request);
    assert.equal(outcome.result, undefined);
    assert.match(outcome.error, /PERMISSION_DENIED/);
  }
  fail = false;
  assert.equal((await f.invoke(reply)).result.reply.truncated, true);
  assert.equal(captures.length, 3);
  assert.ok(captures.every(guard => !guard.isAuthorized()));
});

test('default Host does not deliver pending companion history across reconnect, hold or database replacement', { timeout: 30000 }, async t => {
  const f = await productionFixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.duringDrain = () => { entered.resolve(); return release.promise; };
  const old = f.invoke(history);
  await entered.promise;
  try {
    assert.equal((await f.invoke({ kind: 'reconnect' })).reconnected, true);
  } finally { release.resolve(); }
  const lost = await old;
  assert.equal(lost.result, undefined);
  assert.ok(lost.error);
  f.state.duringDrain = async () => {};
  assert.equal((await f.invoke(history)).result.history.more, true);
  f.state.duringDrain = async () => { f.state.held = true; };
  assert.match((await f.invoke(reply)).error, /PRECONDITION_FAILED|WRITER_STILL_RUNNING/);
  f.state.held = false;
  f.state.duringDrain = f.replaceDatabase;
  assert.match((await f.invoke(history)).error, /PRECONDITION_FAILED/);
});

test('default Host revokes the admitted controller during a real read and persists the denial', { timeout: 30000 }, async t => {
  const f = await productionFixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.duringDrain = () => { entered.resolve(); return release.promise; };
  const read = f.invoke(reply);
  await entered.promise;
  try {
    const waits = monitorSettings(t);
    await f.host.revoke('phone');
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      assert.ok(waits.length && waits.every(n => n > 0), JSON.stringify(waits));
      t.diagnostic(JSON.stringify({ op: 'default-host-revoke', seed: process.env.CINDY_TEST_SLOW_FS_SEED,
        host: process.pid, controller: f.controller, waits }));
    }
    assert.ok(f.settings.readDeviceLinkSettings(true).revokedControllers.includes('phone'));
  } finally { release.resolve(); }
  const lost = await read;
  assert.equal(lost.result, undefined);
  assert.ok(lost.error);
  assert.equal(f.state.drains, 1);
});
