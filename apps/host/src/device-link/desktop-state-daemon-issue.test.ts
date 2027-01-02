import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { DeviceLinkClient } from '@cindy/device-link';
import {
  DEVICE_LINK_GET_STATE_CHANNEL, checkHostIpcValue, findHostIpcEntry, type HostIpcHandlerContext,
} from '@cindy/maker-shared/host-ipc-registry';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { deviceLinkReadsFamily } from '../assembly/device-link-reads.js';
import { wireDeviceLinkReads } from '../assembly/wiring/device-link-reads.js';
import { createHostDeviceLink } from '../device-link.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const OWNER = 'synthetic-daemon-issue-owner';

type Published = { type?: string; channel?: string; payload?: unknown; ownerStamp?: unknown };

function fixture(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-daemon-issue-'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  let connected = false;
  t.mock.method(DeviceLinkClient.prototype, 'start', () => { connected = true; });
  t.mock.method(DeviceLinkClient.prototype, 'getStatus', () => connected ? 'online' : 'stopped');
  t.mock.method(DeviceLinkClient.prototype, 'stop', () => { connected = false; });
  const noWrite = (): never => assert.fail('unexpected side effect');
  const published: Published[] = [];
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture', settingsAuthority: 'desktop',
    getWsUrl: noWrite, getToken: noWrite, canRegister: () => true, createWebSocket: noWrite,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    disableShareAvailability: noWrite, send: noWrite, preparePiSkillRuntime: noWrite,
    createRuntimeSession: noWrite, closeRuntimeSession: noWrite, atContext: noWrite,
    abortRuntimeSession: noWrite, onProjectTaskStatus: noWrite, assertRemoteInputControlBoundary: noWrite,
    setExtraDirs: noWrite,
    publish: (event: Published) => { published.push(event); },
    piSubagent: { control: noWrite, stopDetachedTask: noWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const deviceLinkPublished = () => published.filter(event =>
    event.type === 'plugin_push' && typeof event.channel === 'string' && event.channel.startsWith('device-link:'));
  const clear = () => { published.length = 0; };
  return { host, published, deviceLinkPublished, clear };
}

test('Host owns the relay connection while the daemon holds it on its behalf, and not while remote control is off', t => {
  const { host } = fixture(t);
  assert.equal(host.ownsRelayConnection(), false);
  host.setDelegatedToDaemon(true, null, null);
  assert.equal(host.ownsRelayConnection(), true);
});

test('delegated daemon edge issues reach desktopState and the stamped connection-issue push, and clear on recovery', async t => {
  const { host, deviceLinkPublished, clear } = fixture(t);

  host.setDelegatedToDaemon(true, null, null);
  clear();

  host.setDaemonEdgeStatus({ connected: false, issue: 'device-removed' });
  assert.equal(host.state().issue, 'device-removed');
  const removed = host.desktopState();
  assert.equal(removed.linkStatus, 'connecting');
  assert.equal(removed.connectionIssue?.kind, 'device-removed');
  assert.equal(typeof removed.connectionIssue?.at, 'number');
  let events = deviceLinkPublished();
  assert.deepEqual(events.map(event => event.channel), ['device-link:status-changed', 'device-link:connection-issue']);
  assert.deepEqual(events[0]?.payload, { status: 'connecting' });
  assert.deepEqual(events[1]?.payload, { issue: removed.connectionIssue });
  assert.equal((events[1]?.ownerStamp as { dataOwnerId?: string } | undefined)?.dataOwnerId, OWNER);

  const stamp = getActiveDataOwnerPushStamp();
  const bindings = deviceLinkReadsFamily.bind(testAssemblyContext({
    ...wireDeviceLinkReads({ deviceLink: () => host }),
    localDbAdmission: {
      readOwnerStamp: () => stamp,
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable() {},
    },
  }));
  const request = {
    caller: 'local', owner: stamp, signal: new AbortController().signal,
  } as unknown as HostIpcHandlerContext;
  const boundState = await bindings[DEVICE_LINK_GET_STATE_CHANNEL]!([], request) as { connectionIssue?: { kind?: string } | null };
  assert.equal(boundState.connectionIssue?.kind, 'device-removed');
  assert.equal(checkHostIpcValue(findHostIpcEntry(DEVICE_LINK_GET_STATE_CHANNEL)!.result, boundState), null);

  const at = removed.connectionIssue?.at;
  host.setDaemonEdgeStatus({ connected: false, issue: 'device-removed' });
  assert.equal(host.desktopState().connectionIssue?.at, at);

  clear();
  host.setDaemonEdgeStatus({ connected: true, issue: null });
  assert.equal(host.desktopState().linkStatus, 'online');
  assert.equal(host.desktopState().connectionIssue, null);
  events = deviceLinkPublished();
  assert.deepEqual(events.map(event => event.channel), ['device-link:status-changed', 'device-link:connection-issue']);
  assert.deepEqual(events[0]?.payload, { status: 'online' });
  assert.deepEqual(events[1]?.payload, { issue: null });

  clear();
  host.setDaemonEdgeStatus({ connected: true, issue: 'revocation-unresolved' });
  assert.equal(host.state().issue, 'revocation-unresolved');
  assert.equal(host.desktopState().connectionIssue, null);
  assert.deepEqual(deviceLinkPublished().map(event => event.channel), ['device-link:status-changed']);

  clear();
  host.setDaemonEdgeStatus({ connected: false, issue: 'auth-failed' });
  assert.equal(host.desktopState().connectionIssue?.kind, 'auth-failed');

  clear();
  host.setDelegatedToDaemon(false, null, null);
  assert.equal(host.desktopState().connectionIssue, null);
  assert.ok(deviceLinkPublished().some(event =>
    event.channel === 'device-link:connection-issue'
    && JSON.stringify(event.payload) === JSON.stringify({ issue: null })));

  clear();
  host.setDaemonEdgeStatus({ connected: false, issue: 'device-removed' });
  assert.equal(host.desktopState().connectionIssue, null);
  assert.equal(deviceLinkPublished().some(event => event.channel === 'device-link:connection-issue'), false);

  clear();
  host.setDelegatedToDaemon(true, null, null);
  assert.equal(host.desktopState().connectionIssue?.kind, 'device-removed');
  assert.ok(deviceLinkPublished().some(event =>
    event.channel === 'device-link:connection-issue'
    && (event.payload as { issue?: { kind?: string } } | undefined)?.issue?.kind === 'device-removed'));
});
