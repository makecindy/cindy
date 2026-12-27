import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentNetSessionLinks } from '@cindy/agent-net';
import { DeviceLinkClient, DeviceLinkError, SETUP_SNAPSHOT_CHANNEL, SETUP_TRANSFER_CHANNEL, type InvokePayload } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';

const owner = 'synthetic-setup';

function receiver(context: TestContext, agentNet = false) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-outbound-'));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  let connected = false;
  let registered = true;
  let waiting = 'online';
  const calls: unknown[] = [];
  const client = DeviceLinkClient.prototype;
  const start = context.mock.method(client, 'start', () => { connected = true; });
  context.mock.method(client, 'getStatus', () => connected ? 'online' : 'stopped');
  let epoch = 0;
  context.mock.method(client, 'stop', () => { connected = false; epoch++; });
  context.mock.method(client, 'getConnectionEpoch', () => epoch);
  context.mock.method(client, 'waitUntilOnline', async (timeout: number) => {
    assert.ok(connected);
    assert.equal(timeout, 5_000);
    if (waiting === 'timeout') throw new DeviceLinkError('NOT_CONNECTED', 'timeout');
    if (waiting === 'revoked') registered = false;
  });
  context.mock.method(client, 'needsLinkRecovery', () => false);
  context.mock.method(client, 'invoke', async (peer: string, payload: InvokePayload) => {
    assert.ok(connected, 'receiver is offline');
    calls.push([peer, payload]);
    if (peer === 'outdated') return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Unsupported' } };
    return { ok: true, result: {} };
  });
  const noWrite = (): never => assert.fail('unexpected side effect');
  const maintenance = {
    closed: false,
    assertAccepting() { if (maintenance.closed) throw new Error('MAINTENANCE_RETRY'); },
    invalidate: noWrite,
  };
  const host = createHostDeviceLink({
    maintenance,
    agentNet: agentNet ? {
      base: () => null, subject: () => owner, deviceId: () => 'receiver', deviceName: () => 'Receiver',
      readSecret: noWrite, writeSecret: noWrite, enroll: noWrite, fetch: noWrite, createWebSocket: noWrite,
      workerFile: () => null, coreModule: noWrite, log: { info() {}, warn() {} },
    } : undefined,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture', settingsAuthority: 'desktop',
    getWsUrl: noWrite, getToken: noWrite, canRegister: () => registered, createWebSocket: noWrite,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    disableShareAvailability: noWrite, send: noWrite, preparePiSkillRuntime: noWrite, createRuntimeSession: noWrite,
    closeRuntimeSession: noWrite, atContext: noWrite, abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite,
    assertRemoteInputControlBoundary: noWrite, setExtraDirs: noWrite,
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  context.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  let window = new AbortController();
  const read = (action: string) => host.invokeRemoteWorker('peer', SETUP_SNAPSHOT_CHANNEL, [{ action }],
    host.captureRemoteAgentAccess('peer', true), true, window.signal);
  return { host, read, calls, maintenance, start, client, connected: () => connected,
    setWaiting(value: string) { waiting = value; },
    resetWindow() { window = new AbortController(); },
    get window() { return window; } };
}

test('setup reads from a fresh receiver without enabling inbound control', async context => {
  const fixture = receiver(context);
  const { host, read, calls, maintenance, start, client, connected } = fixture;
  assert.equal(connected(), false);
  maintenance.closed = true;
  await assert.rejects(read('caps'), /MAINTENANCE_RETRY/);
  assert.equal(start.mock.callCount(), 0);
  maintenance.closed = false;
  await read('caps');
  await read('snapshot');
  assert.equal(host.state().enabled, false);
  assert.equal(host.canAuthorize('peer'), false);
  assert.deepEqual(calls, ['caps', 'snapshot'].map(action => ['peer', { channel: SETUP_SNAPSHOT_CHANNEL, args: [{ action }] }]));
  fixture.window.abort();
  assert.equal(connected(), false);
  await assert.rejects(async () => read('caps'));
  fixture.resetWindow();
  const guard = host.captureRemoteAgentAccess('outdated', true);
  const unsupported = await host.invokeRemoteWorker('outdated', SETUP_SNAPSHOT_CHANNEL, [{ action: 'caps' }],
    guard, true, fixture.window.signal);
  assert.equal(unsupported.ok, false);
  guard.assertDeliveryCurrent();
  assert.equal((await read('caps')).ok, true);
  guard.assertDeliveryCurrent();
  assert.equal(host.state().enabled, false);
  fixture.window.abort();
  assert.equal(connected(), false);
  assert.throws(() => guard.assertDeliveryCurrent());
  fixture.setWaiting('timeout');
  fixture.resetWindow();
  const ready = context.mock.method(client, 'isLinkReady', (peer: string) => peer === 'peer');
  await read('caps');
  ready.mock.restore();
  const legacy: DeviceLinkClient = Object.create(client);
  const online = context.mock.method(legacy, 'waitUntilOnline', async (timeout: number) => {
    assert.equal(timeout, 5_000);
  });
  const route = context.mock.method(client, 'connectionFor', (peer: string) => {
    assert.equal(peer, 'peer');
    return legacy;
  });
  await read('snapshot');
  assert.equal(online.mock.callCount(), 1);
  route.mock.restore();
  fixture.window.abort();
  assert.equal(connected(), false);
  fixture.resetWindow();
  await assert.rejects(async () => read('caps'), { code: 'SETUP_LOCAL_CONNECTION_UNAVAILABLE' });
  assert.equal(connected(), false);
  fixture.setWaiting('revoked');
  fixture.resetWindow();
  await assert.rejects(async () => read('caps'));
  assert.equal(connected(), false);
  assert.equal(calls.length, 6);
});

test('maintenance counts waiting setup reads but ignores idle retention', async context => {
  const { host, read, connected } = receiver(context);
  const pending = [read('caps'), read('snapshot')];
  const activity = host.maintenanceActivity();
  await Promise.all(pending);
  assert.equal(activity.count, 2);
  assert.equal(connected(), true);
  assert.equal(host.maintenanceActivity().count, 0);
});

test('first setup read uses an available session before a link opens', async context => {
  const fixture = receiver(context, true);
  fixture.setWaiting('timeout');
  const sessions = AgentNetSessionLinks.prototype;
  context.mock.method(sessions, 'available', (peer: string) => peer === 'peer');
  const invoke = context.mock.method(sessions, 'invoke', async () => ({ ok: true, result: {} }));
  assert.equal((await fixture.read('caps')).ok, true);
  assert.equal(invoke.mock.callCount(), 1);
  assert.equal(fixture.calls.length, 0);
});

test('setup does not bypass a queued device link for an available session', async context => {
  const fixture = receiver(context, true);
  fixture.setWaiting('timeout');
  context.mock.method(AgentNetSessionLinks.prototype, 'available', () => true);
  context.mock.method(fixture.client, 'getReliableSendQueueDepth', () => 1);
  await assert.rejects(fixture.read('caps'), { code: 'SETUP_LOCAL_CONNECTION_UNAVAILABLE' });
  assert.equal(fixture.host.maintenanceActivity().count, 0);
  assert.equal(fixture.connected(), false);
});

test('setup transfer reports a local readiness timeout as a local connection failure without sending', async context => {
  const fixture = receiver(context);
  const legacy: DeviceLinkClient = Object.create(fixture.client);
  context.mock.method(legacy, 'waitUntilOnline', async (timeout: number) => {
    assert.equal(timeout, 5_000);
    throw new DeviceLinkError('NOT_CONNECTED', 'timeout');
  });
  const route = context.mock.method(fixture.client, 'connectionFor', (peer: string) => {
    assert.equal(peer, 'peer');
    return legacy;
  });
  await assert.rejects(
    fixture.host.invokeRemoteWorker('peer', SETUP_TRANSFER_CHANNEL, [{ action: 'caps' }],
      fixture.host.captureRemoteAgentAccess('peer', true), true, fixture.window.signal),
    { code: 'SETUP_LOCAL_CONNECTION_UNAVAILABLE' },
  );
  route.mock.restore();
  assert.equal(fixture.calls.length, 0);
});

test('setup transfer keeps a peer link close distinct from a local connection failure', async context => {
  const fixture = receiver(context);
  context.mock.method(fixture.client, 'isLinkReady', (peer: string) => peer === 'peer');
  context.mock.method(fixture.client, 'invoke', async () => {
    throw new DeviceLinkError('NOT_CONNECTED', 'control link closed by peer');
  });
  await assert.rejects(
    fixture.host.invokeRemoteWorker('peer', SETUP_TRANSFER_CHANNEL, [{ action: 'caps' }],
      fixture.host.captureRemoteAgentAccess('peer', true), true, fixture.window.signal),
    (error: unknown) => error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED',
  );
});

test('plugin management marks dispatch only at the transport boundary even if the reply is lost', async context => {
  const { host, client } = receiver(context);
  const events: string[] = [];
  const guards = { preSend() {}, beforeDispatch() { events.push('dispatch'); } };
  const transport = context.mock.method(client, 'invoke', async (...args: Parameters<DeviceLinkClient['invoke']>) => {
    events.push('transport');
    args[3]?.preSend?.();
    args[3]?.beforeDispatch?.();
    throw new Error('reply lost');
  });
  await assert.rejects(host.invokePluginManagement('peer', [], {
    ...guards, preSend() { throw new Error('revoked'); },
  }), /revoked/);
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(events, []);
  await assert.rejects(host.invokePluginManagement('peer', [], guards), /reply lost/);
  assert.deepEqual(events, ['transport', 'dispatch']);
  assert.equal(host.maintenanceActivity().count, 0);
});
