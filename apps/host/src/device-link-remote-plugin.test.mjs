import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import {
  PROTOCOL_VERSION,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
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

  const cancelled = new AbortController();
  cancelled.abort(new Error('cancelled-by-test'));
  await assert.rejects(
    hostA.remotePluginCallService
      .captureMediaSource('host-b', `cindy-media://blobs/${'a'.repeat(64)}.png`)
      .fetch(true, () => {}, cancelled.signal),
    /cancelled-by-test/,
  );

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

test('Host preserves compatibility-connection remote plugin peers on primary disconnect and cleans them up when compatibility disconnects', async (t) => {
  const isolatedProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-plugin-scoped-'));
  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') {
        queueMicrotask(() => this.push({
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: 'host-scoped',
            userId: OWNER_ID,
            capabilities: ['background-link-v1'],
          },
        }));
      } else if (frame.kind === 'link-open' && frame.dst && frame.id) {
        queueMicrotask(() => this.push({
          kind: 'link-accept',
          src: frame.dst,
          dst: 'host-scoped',
          id: frame.id,
          payload: {
            accepted: true,
            protocolVersion: PROTOCOL_VERSION,
            deviceName: frame.dst,
            platform: 'darwin',
            appVersion: 'test',
            capabilities: ['background-link-v1'],
          },
        }));
      } else if (frame.kind === 'push' && frame.dst && frame.payload?.channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
        const pushPayload = frame.payload.payload;
        if (pushPayload?.kind === 'authorize' && typeof pushPayload.nonce === 'string') {
          queueMicrotask(() => {
            this.push({
              kind: 'push',
              src: frame.dst,
              payload: {
                channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
                payload: {
                  version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
                  kind: 'authorized',
                  nonce: pushPayload.nonce,
                },
              },
            });
            this.push({
              kind: 'push',
              src: frame.dst,
              payload: {
                channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
                payload: {
                  version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
                  kind: 'snapshot',
                  deviceName: frame.dst,
                  catalogVersion: `cat-${frame.dst}`,
                  revocationEpoch: 1,
                  plugins: [{
                    ghostId: 'feishu',
                    namespace: null,
                    name: `飞书-${frame.dst}`,
                    catalogVersion: `cat-${frame.dst}`,
                    approvalToken: 'approved:rev-1:fp-1',
                  }],
                },
              },
            });
          });
        }
      } else if (frame.kind === 'invoke' && frame.dst && frame.id && frame.payload?.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL) {
        const req = frame.payload.args?.[0];
        if (req?.op === 'call-submit') {
          queueMicrotask(() => this.push({
            kind: 'invoke-result',
            src: frame.dst,
            id: frame.id,
            payload: {
              ok: true,
              result: { ok: true, accepted: true, callId: req.callId },
            },
          }));
        }
      }
    }
    push(frame) {
      this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame }));
    }
    close(code = 1000) {
      this.emit('close', code);
    }
    knowsPeer(peer) {
      return peer === 'desktop-primary';
    }
    supports(peer) {
      return this.knowsPeer(peer);
    }
    pathTo() {
      return 'relay';
    }
    peerSnapshot() {
      return null;
    }
  }
  const openWire = () => {
    const socket = new Wire();
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root: netRoot, bootstrap } = createPrivateNetwork('Host remote plugin test net', generateIdentity('root-rp'));
  const secrets = new Map();
  let primary;
  let compatibility;
  t.mock.method(AgentNetWorkerSocket, 'open', async () => {
    if (primary) return new Wire();
    primary = openWire();
    return primary;
  });
  const scopedHost = createHostDeviceLink({
    ...makeBaseHostDeps(isolatedProfile, 'synthetic-host-scoped', () => ({
      listLocalReadyPluginSnapshots: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
    })),
    getWsUrl: () => 'ws://127.0.0.1:9',
    createWebSocket: () => {
      if (compatibility) return new Wire();
      compatibility = openWire();
      return compatibility;
    },
    agentNet: {
      base: () => 'https://test-agent-net.invalid',
      subject: () => OWNER_ID,
      deviceId: () => 'host-scoped',
      deviceName: () => 'Scoped Host',
      readSecret: async (key) => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(netRoot, { networkId: 'account:test', subject: OWNER_ID, identity, role: 'member' }),
      }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs',
      coreModule: async () => ({}),
      log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    await scopedHost.stop();
    fs.rmSync(isolatedProfile, { recursive: true, force: true });
  });

  await scopedHost.setAgentNetEnabled(true);
  await scopedHost.setEnabled(true);
  await waitFor(
    () => scopedHost.state().status === 'online' && compatibility?.sent.some((f) => f.kind === 'hello'),
    6_000,
    'primary and compatibility hello',
  );

  primary.push({
    kind: 'presence-changed',
    payload: { deviceId: 'desktop-primary', deviceName: 'Primary Desktop', platform: 'darwin', online: true, remoteControlEnabled: true },
  });
  compatibility.push({
    kind: 'presence-changed',
    payload: { deviceId: 'desktop-legacy', deviceName: 'Legacy Desktop', platform: 'darwin', online: true, remoteControlEnabled: true },
  });

  await waitFor(
    () => scopedHost.remotePluginCallService.isPeerSupported('desktop-primary')
      && scopedHost.remotePluginCallService.catalogStore.hasDevice('desktop-primary')
      && scopedHost.remotePluginCallService.isPeerSupported('desktop-legacy')
      && scopedHost.remotePluginCallService.catalogStore.hasDevice('desktop-legacy'),
    6_000,
    'both primary and legacy peers ready for remote plugins',
  );

  const primaryCall = scopedHost.remotePluginCallService.callRemotePluginTool(
    'desktop-primary',
    { callId: 'call-primary-1', ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
  );
  const legacyCall = scopedHost.remotePluginCallService.callRemotePluginTool(
    'desktop-legacy',
    { callId: 'call-legacy-1', ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
  );

  await waitFor(
    () => primary.sent.some((f) => f.kind === 'invoke' && f.payload?.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL)
      && compatibility.sent.some((f) => f.kind === 'invoke' && f.payload?.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL),
    6_000,
    'both call-submit frames sent',
  );

  primary.close(1006);

  const primaryRes = await primaryCall;
  assert.equal(primaryRes.ok, false);
  assert.equal(primaryRes.errorCode, 'REMOTE_RESULT_UNKNOWN');
  assert.equal(scopedHost.remotePluginCallService.isPeerSupported('desktop-primary'), false);
  assert.equal(scopedHost.remotePluginCallService.catalogStore.hasDevice('desktop-primary'), false);

  assert.equal(scopedHost.remotePluginCallService.isPeerSupported('desktop-legacy'), true);
  assert.equal(scopedHost.remotePluginCallService.catalogStore.hasDevice('desktop-legacy'), true);

  compatibility.push({
    kind: 'push',
    src: 'desktop-legacy',
    payload: {
      channel: REMOTE_PLUGIN_RECEIPT_CHANNEL,
      payload: {
        version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
        callId: 'call-legacy-1',
        response: { ok: true, result: { via: 'legacy' } },
      },
    },
  });
  assert.deepEqual(await legacyCall, { ok: true, result: { via: 'legacy' } });

  const legacyCall2 = scopedHost.remotePluginCallService.callRemotePluginTool(
    'desktop-legacy',
    { callId: 'call-legacy-2', ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
  );
  await waitFor(
    () => compatibility.sent.filter((f) => f.kind === 'invoke' && f.payload?.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL).length >= 2,
    6_000,
    'second legacy call-submit sent',
  );

  compatibility.close(1006);

  const legacyRes2 = await legacyCall2;
  assert.equal(legacyRes2.ok, false);
  assert.equal(legacyRes2.errorCode, 'REMOTE_RESULT_UNKNOWN');
  assert.equal(scopedHost.remotePluginCallService.isPeerSupported('desktop-legacy'), false);
  assert.equal(scopedHost.remotePluginCallService.catalogStore.hasDevice('desktop-legacy'), false);
});

test('Host clears compatibility-connection remote plugin peers on explicit setEnabled(false) shutdown', async (t) => {
  const shutdownProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-plugin-shutdown-'));
  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') {
        queueMicrotask(() => this.push({
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: 'host-shutdown',
            userId: OWNER_ID,
            capabilities: ['background-link-v1'],
          },
        }));
      } else if (frame.kind === 'push' && frame.dst && frame.payload?.channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
        const pushPayload = frame.payload.payload;
        if (pushPayload?.kind === 'authorize' && typeof pushPayload.nonce === 'string') {
          queueMicrotask(() => {
            this.push({
              kind: 'push',
              src: frame.dst,
              payload: {
                channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
                payload: {
                  version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
                  kind: 'authorized',
                  nonce: pushPayload.nonce,
                },
              },
            });
            this.push({
              kind: 'push',
              src: frame.dst,
              payload: {
                channel: REMOTE_PLUGIN_CATALOG_CHANNEL,
                payload: {
                  version: REMOTE_PLUGIN_CALL_PROTOCOL_VERSION,
                  kind: 'snapshot',
                  deviceName: frame.dst,
                  catalogVersion: `cat-${frame.dst}`,
                  revocationEpoch: 1,
                  plugins: [{
                    ghostId: 'feishu',
                    namespace: null,
                    name: `飞书-${frame.dst}`,
                    catalogVersion: `cat-${frame.dst}`,
                    approvalToken: 'approved:rev-1:fp-1',
                  }],
                },
              },
            });
          });
        }
      } else if (frame.kind === 'invoke' && frame.dst && frame.id && frame.payload?.channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL) {
        const req = frame.payload.args?.[0];
        if (req?.op === 'call-submit') {
          queueMicrotask(() => this.push({
            kind: 'invoke-result',
            src: frame.dst,
            id: frame.id,
            payload: { ok: true, result: { ok: true, accepted: true, callId: req.callId } },
          }));
        }
      }
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) { this.emit('close', code); }
    knowsPeer(peer) { return peer === 'desktop-primary'; }
    supports(peer) { return this.knowsPeer(peer); }
    pathTo() { return 'relay'; }
    peerSnapshot() { return null; }
  }
  const openWire = () => {
    const socket = new Wire();
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root: netRoot, bootstrap } = createPrivateNetwork('Host remote plugin shutdown net', generateIdentity('root-rp-stop'));
  const secrets = new Map();
  let primary;
  let compatibility;
  t.mock.method(AgentNetWorkerSocket, 'open', async () => {
    if (primary) return new Wire();
    primary = openWire();
    return primary;
  });
  const shutdownHost = createHostDeviceLink({
    ...makeBaseHostDeps(shutdownProfile, 'synthetic-host-shutdown', () => ({
      listLocalReadyPluginSnapshots: async () => [],
      readRemoteGhostManual: async () => ({ ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
      executeRemoteGhostCall: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'none' }),
    })),
    getWsUrl: () => 'ws://127.0.0.1:9',
    createWebSocket: () => {
      if (compatibility) return new Wire();
      compatibility = openWire();
      return compatibility;
    },
    agentNet: {
      base: () => 'https://test-agent-net.invalid',
      subject: () => OWNER_ID,
      deviceId: () => 'host-shutdown',
      deviceName: () => 'Shutdown Host',
      readSecret: async (key) => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(netRoot, { networkId: 'account:test', subject: OWNER_ID, identity, role: 'member' }),
      }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs',
      coreModule: async () => ({}),
      log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    await shutdownHost.stop();
    fs.rmSync(shutdownProfile, { recursive: true, force: true });
  });

  await shutdownHost.setAgentNetEnabled(true);
  await shutdownHost.setEnabled(true);
  await waitFor(
    () => shutdownHost.state().status === 'online' && compatibility?.sent.some((f) => f.kind === 'hello'),
    6_000,
    'shutdown host primary and compatibility hello',
  );
  compatibility.push({
    kind: 'presence-changed',
    payload: { deviceId: 'desktop-legacy', deviceName: 'Legacy Desktop', platform: 'darwin', online: true, remoteControlEnabled: true },
  });
  await waitFor(
    () => shutdownHost.remotePluginCallService.isPeerSupported('desktop-legacy')
      && shutdownHost.remotePluginCallService.catalogStore.hasDevice('desktop-legacy'),
    6_000,
    'legacy peer ready before explicit shutdown',
  );
  const inFlightBeforeStop = shutdownHost.remotePluginCallService.callRemotePluginTool(
    'desktop-legacy',
    { callId: 'call-legacy-shutdown', ghostId: 'feishu', namespace: null, tool: 'read_messages', args: {} },
  );
  await waitFor(
    () => compatibility.sent.some((f) => f.kind === 'invoke' && f.payload?.args?.[0]?.callId === 'call-legacy-shutdown'),
    6_000,
    'shutdown call-submit sent',
  );

  await shutdownHost.setEnabled(false);

  const stopRes = await inFlightBeforeStop;
  assert.equal(stopRes.ok, false);
  assert.equal(stopRes.errorCode, 'REMOTE_RESULT_UNKNOWN');
  assert.equal(shutdownHost.state().status, 'stopped');
  assert.equal(shutdownHost.remotePluginCallService.isPeerSupported('desktop-legacy'), false);
  assert.equal(shutdownHost.remotePluginCallService.catalogStore.hasDevice('desktop-legacy'), false);
});
