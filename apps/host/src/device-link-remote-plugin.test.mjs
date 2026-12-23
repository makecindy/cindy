import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import {
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
} from '@cindy/device-link';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from './device-link.ts';
import { createEventHub } from './events.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

const OWNER_ID = 'host-remote-plugin-owner';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-plugin-')));
const dirA = path.join(root, 'host-a');
const dirB = path.join(root, 'host-b');
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });

configureAppDataDir(path.join(root, 'app-data'));
configureHostOwner({ userDataDir: root, ownerId: OWNER_ID });
const layout = hostRuntimeLayout();
const opened = await openOwnerDatabase({
  userDataDir: root,
  ownerId: OWNER_ID,
  isPackaged: false,
  drizzleDir: layout.drizzleDir,
  sqliteVecExtPath: layout.sqliteVecPath,
});
const dbClient = createDbClientForHandle({
  db: opened.db,
  drizzle: opened.drizzle,
  dispose: async () => opened.db.close(),
});
setCurrentDbClient(dbClient);

async function waitFor(check, timeoutMs = 6_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    // real-wait: poll real loopback WebSocket relay state between Host A and Host B
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const sampleGhostOnB = {
  dir: path.join(dirB, 'feishu'),
  enabled: true,
  namespace: null,
  namespaceState: 'confirmed',
  approval: { state: 'approved', revision: 'rev-host-1', fingerprint: 'fp-host-1' },
  manifest: {
    id: 'feishu',
    kind: 'chip',
    name: '飞书 Host 版',
    version: '1.0.0',
    whenToUse: '查询飞书消息',
    tools: [{ name: 'read_messages', description: '查询飞书群消息', approval: 'auto' }],
  },
  approvedAutoTools: ['read_messages'],
};

let relay;
let hostA;
let hostB;
const executedCallsOnB = [];

function makeBaseHostDeps(profileDir, token, remotePluginCalls) {
  const hub = createEventHub();
  return {
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    version: 'test',
    getWsUrl: () => relay.url,
    getToken: async () => token,
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: hub.subscribe,
    publish: hub.publish,
    sessionInTurn: () => false,
    isBusyForProjectArchive: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({}),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    disableShareAvailability: async () => {},
    profileHold: () => null,
    remotePluginCalls,
  };
}

before(async () => {
  relay = await startClassicDeviceLinkRelay({ devices: ['host-a', 'host-b'] });

  hostA = createHostDeviceLink(makeBaseHostDeps(dirA, 'synthetic-host-a', () => ({
    listLocalReadyPluginSnapshots: async () => [],
    readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
    executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
  })));

  hostB = createHostDeviceLink(makeBaseHostDeps(dirB, 'synthetic-host-b', () => ({
    listLocalReadyPluginSnapshots: async () => [{
      ghost: sampleGhostOnB,
      info: {
        id: 'feishu',
        namespace: null,
        name: '飞书 Host 版',
        version: '1.0.0',
        whenToUse: '查询飞书消息',
        tools: [{ name: 'read_messages', description: '查询飞书群消息' }],
        manual: [],
      },
      approvalSnapshot: {
        ghostInstanceId: 'feishu',
        ghostId: 'feishu',
        namespace: null,
        approvalToken: 'approved:rev-host-1:fp-host-1',
        catalogVersion: '',
        tools: { read_messages: 'auto-approve' },
      },
    }],
    readRemoteGhostManual: async (req) => ({
      ok: true,
      manual: [],
      content: `Host B manual for ${req.ghostId}`,
    }),
    executeRemoteGhostCall: async (req) => {
      executedCallsOnB.push(req);
      return {
        ok: true,
        result: { fromHostB: true, tool: req.tool, args: req.args },
      };
    },
  })));

  await hostA.setEnabled(true);
  await hostB.setEnabled(true);
  await waitFor(() => hostA.state().status === 'online' && hostB.state().status === 'online', 6_000, 'both hosts online');
});

after(async () => {
  await hostA?.stop();
  await hostB?.stop();
  await relay?.close();
  clearCurrentDbClient(dbClient);
  opened.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('standalone Host A discovers and invokes ready plugins on standalone Host B over DeviceLink and daemon dispatch', async () => {
  await waitFor(
    () => hostA.remotePluginCallService.isPeerSupported('host-b')
      && hostA.remotePluginCallService.catalogStore.hasDevice('host-b'),
    6_000,
    'standalone Host A <-> Host B handshake and catalog sync',
  );

  const firstCallAbort = new AbortController();
  const firstCalled = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    {
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      args: { limit: 1 },
    },
    firstCallAbort.signal,
  );
  assert.deepEqual(firstCalled, {
    ok: true,
    result: { fromHostB: true, tool: 'read_messages', args: { limit: 1 } },
  });
  assert.equal(executedCallsOnB.length, 1);

  const listed = await hostA.remotePluginCallService.listRemotePlugins();
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].ghostId, 'feishu');
  assert.equal(listed.entries[0].deviceId, 'host-b');

  const info = await hostA.remotePluginCallService.getRemotePluginInfo('host-b', 'feishu', null);
  assert.equal(info.ok, true);
  assert.equal(
    hostA.remotePluginCallService.resolveRemoteToolApproval({
      device: 'host-b',
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      sessionId: 'host-sess-1',
      toolUseId: 'host-tu-1',
    }),
    'auto-approve',
  );

  const manual = await hostA.remotePluginCallService.readRemotePluginManual('host-b', {
    ghostId: 'feishu',
    namespace: null,
  });
  assert.equal(manual.ok, true);
  assert.match(manual.content, /Host B manual for feishu/);

  const called = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    {
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      args: { limit: 2 },
    },
    new AbortController().signal,
    { sessionId: 'host-sess-1', toolUseId: 'host-tu-1' },
  );
  assert.deepEqual(called, {
    ok: true,
    result: { fromHostB: true, tool: 'read_messages', args: { limit: 2 } },
  });
  assert.equal(executedCallsOnB.length, 2);

  const daemonOpenCalls = [];
  const daemonInvokeCalls = [];
  const daemonBridgeOnA = {
    isOnline: () => true,
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    currentPresenceSnapshots: () => [{
      deviceId: 'host-b',
      deviceName: 'Host B',
      platform: 'darwin',
      online: true,
      remoteControlEnabled: true,
    }],
    sendPush: (dst, channel, payload) => {
      if (dst === 'host-b') {
        hostB.handleDaemonRemotePush({ srcDeviceId: 'host-a', channel, payload });
      }
    },
    openOutboundLink: async (targetDeviceId, payload, _timeoutMs, openOpts) => {
      openOpts?.preSend?.();
      daemonOpenCalls.push({ targetDeviceId, payload });
      return {
        deviceName: 'Host B',
        platform: 'darwin',
        appVersion: 'test',
        capabilities: ['background-link-v1'],
      };
    },
    invokeOutbound: async (targetDeviceId, payload, _timeoutMs, invokeOpts) => {
      invokeOpts?.preSend?.();
      invokeOpts?.onRequestWritten?.();
      daemonInvokeCalls.push({ targetDeviceId, channel: payload.channel, args: payload.args });
      const result = await hostB.dispatchDaemonBusinessInvoke('host-a', payload.channel, payload.args);
      return { ok: true, result };
    },
  };
  const daemonBridgeOnB = {
    isOnline: () => true,
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    currentPresenceSnapshots: () => [{
      deviceId: 'host-a',
      deviceName: 'Host A',
      platform: 'darwin',
      online: true,
      remoteControlEnabled: true,
    }],
    sendPush: (dst, channel, payload) => {
      if (dst === 'host-a') {
        hostA.handleDaemonRemotePush({ srcDeviceId: 'host-b', channel, payload });
      }
    },
  };

  hostB.setDelegatedToDaemon(true, null, daemonBridgeOnB);
  hostA.setDelegatedToDaemon(true, null, daemonBridgeOnA);

  await waitFor(
    () => hostA.remotePluginCallService.isPeerSupported('host-b')
      && hostA.remotePluginCallService.catalogStore.hasDevice('host-b'),
    4_000,
    'daemon-delegated Host A <-> Host B handshake and catalog sync',
  );

  const daemonCalled = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    {
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      args: { viaDaemon: true },
    },
    new AbortController().signal,
  );
  assert.deepEqual(daemonCalled, {
    ok: true,
    result: { fromHostB: true, tool: 'read_messages', args: { viaDaemon: true } },
  });
  assert.equal(daemonOpenCalls.length, 1);
  assert.equal(daemonInvokeCalls.length, 1);
  assert.equal(executedCallsOnB.length, 3);

  hostA.handleDaemonRemoteLinkClose({ srcDeviceId: 'host-b', reason: 'user' });
  const daemonReopened = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    {
      ghostId: 'feishu',
      namespace: null,
      tool: 'read_messages',
      args: { afterClose: true },
    },
    new AbortController().signal,
  );
  assert.deepEqual(daemonReopened, {
    ok: true,
    result: { fromHostB: true, tool: 'read_messages', args: { afterClose: true } },
  });
  assert.equal(daemonOpenCalls.length, 2);
  assert.equal(executedCallsOnB.length, 4);

  hostA.handleDaemonRemoteLinkClose({ srcDeviceId: 'host-b', reason: 'revoked' });
  const revokedAfterDaemonClose = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    { ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
    new AbortController().signal,
  );
  assert.equal(revokedAfterDaemonClose.ok, false);
  assert.equal(revokedAfterDaemonClose.errorCode, 'PERMISSION_DENIED');
  assert.match(revokedAfterDaemonClose.message, /目标电脑已撤销/);

  hostA.handleDaemonRemotePush({
    srcDeviceId: 'host-b',
    channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
    payload: { version: 1, kind: 'revoke', revocationEpoch: 9 },
  });
  const stillRevokedAfterLateCatalogRevoke = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    { ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
    new AbortController().signal,
  );
  assert.equal(stillRevokedAfterLateCatalogRevoke.ok, false);
  assert.equal(stillRevokedAfterLateCatalogRevoke.errorCode, 'PERMISSION_DENIED');
  assert.match(stillRevokedAfterLateCatalogRevoke.message, /目标电脑已撤销/);

  hostA.handleDaemonRemotePush({
    srcDeviceId: 'host-b',
    channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
    payload: { version: 1, kind: 'authorized', nonce: 'stale-unmatched-nonce' },
  });
  hostA.handleDaemonRemotePush({
    srcDeviceId: 'host-b',
    channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
    payload: { version: 1, kind: 'snapshot', catalogVersion: 'stale-v', revocationEpoch: 99, plugins: [] },
  });
  const stillRevokedAfterStaleFrames = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    { ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
    new AbortController().signal,
  );
  assert.equal(stillRevokedAfterStaleFrames.ok, false);
  assert.equal(stillRevokedAfterStaleFrames.errorCode, 'PERMISSION_DENIED');
  assert.match(stillRevokedAfterStaleFrames.message, /目标电脑已撤销/);

  hostA.handleDaemonRemotePush({
    srcDeviceId: 'host-b',
    channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
    payload: { version: 1, kind: 'authorize', nonce: 'recover-nonce' },
  });
  await waitFor(() => hostA.remotePluginCallService.isPeerSupported('host-b'));
  const recoveredCall = await hostA.remotePluginCallService.callRemotePluginTool(
    'host-b',
    { ghostId: 'feishu', namespace: null, tool: 'read_messages', args: { recovered: true } },
    new AbortController().signal,
  );
  assert.deepEqual(recoveredCall, {
    ok: true,
    result: { fromHostB: true, tool: 'read_messages', args: { recovered: true } },
  });

  hostA.setDelegatedToDaemon(false, null, null);
  hostB.setDelegatedToDaemon(false, null, null);
});
