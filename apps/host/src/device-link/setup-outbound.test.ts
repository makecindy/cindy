import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeviceLinkClient, SETUP_SNAPSHOT_CHANNEL, type InvokePayload } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';

const owner = 'synthetic-setup';

test('setup reads from a fresh receiver without enabling inbound control', async context => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-outbound-'));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  let connected = false;
  let registered = true;
  let waiting = 'online';
  const calls: unknown[] = [];
  const client = DeviceLinkClient.prototype;
  const start = context.mock.method(client, 'start', () => { connected = true; });
  let epoch = 0;
  context.mock.method(client, 'stop', () => { connected = false; epoch++; });
  context.mock.method(client, 'getConnectionEpoch', () => epoch);
  context.mock.method(client, 'waitUntilOnline', async (timeout: number) => {
    assert.ok(connected);
    assert.equal(timeout, 5_000);
    if (waiting === 'timeout') throw new Error('timeout');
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
  assert.equal(connected, false);
  maintenance.closed = true;
  await assert.rejects(read('caps'), /MAINTENANCE_RETRY/);
  assert.equal(start.mock.callCount(), 0);
  maintenance.closed = false;
  await read('caps');
  await read('snapshot');
  assert.equal(host.state().enabled, false);
  assert.equal(host.canAuthorize('peer'), false);
  assert.deepEqual(calls, ['caps', 'snapshot'].map(action => ['peer', { channel: SETUP_SNAPSHOT_CHANNEL, args: [{ action }] }]));
  window.abort();
  assert.equal(connected, false);
  await assert.rejects(async () => read('caps'));
  window = new AbortController();
  const guard = host.captureRemoteAgentAccess('outdated', true);
  const unsupported = await host.invokeRemoteWorker('outdated', SETUP_SNAPSHOT_CHANNEL, [{ action: 'caps' }],
    guard, true, window.signal);
  assert.equal(unsupported.ok, false);
  guard.assertDeliveryCurrent();
  assert.equal((await read('caps')).ok, true);
  guard.assertDeliveryCurrent();
  assert.equal(host.state().enabled, false);
  window.abort();
  assert.equal(connected, false);
  assert.throws(() => guard.assertDeliveryCurrent());
  waiting = 'timeout';
  window = new AbortController();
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
  window.abort();
  assert.equal(connected, false);
  for (waiting of ['timeout', 'revoked']) {
    window = new AbortController();
    await assert.rejects(async () => read('caps'));
    assert.equal(connected, false);
  }
  assert.equal(calls.length, 6);
});
