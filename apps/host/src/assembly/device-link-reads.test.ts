import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, REMOTE_DESKTOP_SERVICE_IPC,
  checkHostIpcValue, findHostIpcEntry, hostIpcFingerprint, type HostIpcHandlerContext,
} from '@cindy/maker-shared/host-ipc-registry';
import type { createHostDeviceLink } from '../device-link.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { familyExpectationProblems, readFamilyExpectationFiles } from '../test-support/family-expectations.ts';
import { deviceLinkReadsFamily } from './device-link-reads.js';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wireDeviceLinkReads } from './wiring/device-link-reads.js';

const FAMILY = 'device-link-reads';
const LIST_CHANNEL = 'device-link:list-devices';
const GET_STATE_CHANNEL = 'device-link:get-state';
const owner = { dataOwnerId: 'synthetic-owner', ownerGeneration: 3 };

const hostState = {
  remoteControlEnabled: true,
  remoteTerminalEnabled: true,
  keepAwake: false,
  linkStatus: 'online' as const,
  connectionIssue: null,
  standby: false,
  controlledBy: [{ deviceId: 'peer-1', name: 'Peer' }],
  revokedControllers: [],
  disabledControlDeviceIds: ['peer-2'],
  unresponsiveDeviceIds: [],
};

function fakeLink() {
  const calls = { list: 0, state: 0 };
  return {
    calls,
    async listAccountDevices() {
      calls.list += 1;
      return {
        devices: [{
          deviceId: 'dev-self', name: 'Self', platform: 'darwin',
          selfName: 'Self', deviceInfo: { cpuLabel: 'Synthetic chip', unexpected: 'drop' },
          app: 'cindy', appVersion: '1.2.3', lastSeenAt: null,
          online: true, busy: false, remoteControlEnabled: true,
          remoteDesktopEnabled: true, controlEnabled: true, isSelf: true,
          unexpectedOnDevice: 'drop',
        }],
        accountDirectory: true as const,
      };
    },
    desktopState() {
      calls.state += 1;
      return hostState;
    },
  };
}

function bound(link: ReturnType<typeof fakeLink> | null, stamp = owner) {
  const ctx = testAssemblyContext({
    ...wireDeviceLinkReads({ deviceLink: () => link as unknown as ReturnType<typeof createHostDeviceLink> | null }),
    localDbAdmission: {
      readOwnerStamp: () => stamp,
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable() {},
    },
  });
  return deviceLinkReadsFamily.bind(ctx);
}

function request(): HostIpcHandlerContext {
  return {
    caller: 'local', owner, signal: new AbortController().signal,
  } as unknown as HostIpcHandlerContext;
}

test('both device-link reads are read-only native-local entries in the shared registry', () => {
  const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel === LIST_CHANNEL || entry.channel === GET_STATE_CHANNEL);
  assert.deepEqual(entries.map(entry => entry.channel).sort(), [GET_STATE_CHANNEL, LIST_CHANNEL].sort());
  for (const entry of entries) {
    assert.equal(entry.access, 'read', entry.channel);
    assert.equal(entry.nativeOnly, true, entry.channel);
    assert.deepEqual(entry.audience, ['local'], entry.channel);
    assert.equal(entry.sender, 'trusted-app-renderer', entry.channel);
    assert.deepEqual(entry.params, [], entry.channel);
  }
  assert.deepEqual(HOST_IPC_FAMILIES[FAMILY].map(entry => entry.channel), [GET_STATE_CHANNEL, LIST_CHANNEL]);
});

test('the Host assembly manifest carries the family, its stamped push channels and expectations', () => {
  assert.deepEqual(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === FAMILY), [deviceLinkReadsFamily]);
  assert.deepEqual(deviceLinkReadsFamily.nativeOwnerPushChannels, [
    { channel: 'device-link:status-changed', stampedOnly: true },
    { channel: 'device-link:connection-issue', stampedOnly: true },
    { channel: 'remote-desktop:host-service-changed', stampedOnly: true },
  ]);
  assert.deepEqual(
    familyExpectationProblems(readFamilyExpectationFiles()).filter(problem => problem.includes(FAMILY)),
    [],
  );
});

test('list-devices returns the Host-authenticated directory as schema-valid device views', async () => {
  const link = fakeLink();
  const bindings = bound(link);
  const result = await bindings[LIST_CHANNEL]!([], request()) as { devices: Record<string, unknown>[]; accountDirectory?: unknown };
  assert.equal(link.calls.list, 1);
  assert.equal(result.accountDirectory, true);
  assert.deepEqual(result.devices, [{
    deviceId: 'dev-self', name: 'Self', platform: 'darwin',
    selfName: 'Self', deviceInfo: { cpuLabel: 'Synthetic chip' },
    app: 'cindy', appVersion: '1.2.3', lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true,
    remoteDesktopEnabled: true, controlEnabled: true, isSelf: true,
  }]);
  assert.equal(checkHostIpcValue(findHostIpcEntry(LIST_CHANNEL)!.result, result), null);
});

test('get-state returns the real Host link state as a schema-valid DeviceLinkState', async () => {
  const link = fakeLink();
  const bindings = bound(link);
  const result = await bindings[GET_STATE_CHANNEL]!([], request());
  assert.equal(link.calls.state, 1);
  assert.deepEqual(result, hostState);
  assert.equal(checkHostIpcValue(findHostIpcEntry(GET_STATE_CHANNEL)!.result, result), null);
});

test('without a started Device Link, get-state reports stopped and list-devices refuses', async () => {
  const bindings = bound(null);
  const state = await bindings[GET_STATE_CHANNEL]!([], request()) as { linkStatus?: unknown; remoteControlEnabled?: unknown };
  assert.equal(state.linkStatus, 'stopped');
  assert.equal(state.remoteControlEnabled, false);
  assert.equal(checkHostIpcValue(findHostIpcEntry(GET_STATE_CHANNEL)!.result, state), null);
  await assert.rejects(async () => bindings[LIST_CHANNEL]!([], request()), /PERMISSION_DENIED/);
});

test('an owner stamp from another account generation never reaches the Device Link', async () => {
  const link = fakeLink();
  const bindings = bound(link, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration + 1 });
  assert.throws(() => bindings[GET_STATE_CHANNEL]!([], request()), /OWNER_CHANGED/);
  await assert.rejects(async () => bindings[LIST_CHANNEL]!([], request()), /OWNER_CHANGED/);
  assert.deepEqual(link.calls, { list: 0, state: 0 });
});

test('the real route serves local native callers and refuses peer and untrusted renderer callers', async () => {
  const link = fakeLink();
  const route = createHostIpcRoute({
    instanceId: 'host', entries: HOST_IPC_FAMILIES[FAMILY], readOwnerStamp: () => owner, assertWritable() {},
    bindings: bound(link),
  });
  for (const channel of [LIST_CHANNEL, GET_STATE_CHANNEL]) {
    const headers = { [HOST_INSTANCE_HEADER]: 'host', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(findHostIpcEntry(channel)!) };
    const body = { args: [], owner };
    const peer = await route.handle({ channel, headers, body, caller: 'device:peer', trustedNativeClient: true });
    assert.equal(peer.status, 403, channel);
    const renderer = await route.handle({ channel, headers, body, caller: 'local-api:renderer', trustedNativeClient: false });
    assert.equal(renderer.status, 403, channel);
    const native = await route.handle({ channel, headers, body, caller: 'local-api:native', trustedNativeClient: true });
    assert.equal(native.status, 200, channel);
  }
  assert.equal(link.calls.list, 1);
  assert.equal(link.calls.state, 1);
});

test('the window reads the remote desktop permissions and stops the session through Host', async () => {
  const calls: string[] = [];
  const service = {
    readPermissions: async () => { calls.push('permissions'); return { capture: true, control: false }; },
    stopByUser: async () => { calls.push('stop'); },
  };
  const call = (remoteDesktopService: typeof service | undefined, action: string) =>
    deviceLinkReadsFamily.nativeInternal(testAssemblyContext({ remoteDesktopService }))[REMOTE_DESKTOP_SERVICE_IPC.channel]!([action]);
  assert.deepEqual(await call(service, 'permissions'), { capture: true, control: false });
  assert.equal(await call(service, 'stop'), null);
  assert.deepEqual(calls, ['permissions', 'stop']);
  await assert.rejects(call(undefined, 'permissions'), /PRECONDITION_FAILED/);
});
