import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  PROTOCOL_VERSION,
  sharedTaskHostPeer,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkOpenPayload,
} from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostRemotePluginUi, createRemotePluginDirectTargetTracker } from './remotePluginUiCore.js';

const OWNER = 'remote-plugin-ui-fixture-owner';

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('loopback fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function createHostLinkHarness(
  input: TestContext,
  peerHandler?: (frame: Record<string, unknown>, reply: (body: Record<string, unknown>) => void) => void,
) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-plugin-ui-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', OWNER, true);

  let hostSocket: WebSocket | null = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  wss.on('connection', (socket, request) => {
    if (request.headers.authorization !== 'Bearer synthetic-host') { socket.close(1008); return; }
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: 'same-user', capabilities: [] },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (peerHandler) {
        peerHandler(frame, body => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...body }));
          }
        });
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;

  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('Not part of this test'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online' && hostSocket !== null);

  const sendPresence = (payload: Record<string, unknown>) => {
    hostSocket!.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload }));
  };

  return { host, sendPresence };
}

test('cold-start Host opens outbound link on demand for remote viewer session check and rejects ineligible peers', async input => {
  let linkOpens = 0;
  let sessionRow: Record<string, unknown> | null = { id: 'remote-sess-1', status: 'active', remoteHostId: null };
  const receivedChannels: Array<{ channel: string; args: unknown[] }> = [];

  const { host, sendPresence } = await createHostLinkHarness(input, (frame, reply) => {
    if (frame.dst !== 'peer-b') return;
    if (frame.kind === 'link-open') {
      linkOpens += 1;
      reply({
        kind: 'link-accept',
        id: frame.id,
        src: 'peer-b',
        dst: 'host',
        payload: {
          appVersion: 'test',
          allowlistHash: 'fixture',
          capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        },
      });
    } else if (frame.kind === 'invoke') {
      const payload = frame.payload as InvokePayload;
      receivedChannels.push({ channel: payload.channel, args: payload.args });
      reply({
        kind: 'invoke-result',
        id: frame.id,
        src: 'peer-b',
        dst: 'host',
        payload: payload.channel === 'local-db:sessions:get'
          ? { ok: true, result: sessionRow }
          : { ok: false, error: { code: 'IPC_ERROR', message: 'unexpected channel' } },
      });
    }
  });

  const remoteUi = createHostRemotePluginUi({
    link: () => host,
    canUseDeviceLink: () => true,
    isCurrent: () => true,
  });

  sendPresence({ deviceId: 'peer-missing-flag', platform: 'darwin', online: true });
  sendPresence({ deviceId: 'peer-disabled', platform: 'darwin', online: true, remoteControlEnabled: false });
  sendPresence({ deviceId: 'peer-non-cindy', platform: 'darwin', app: 'cindy-friend', online: true, remoteControlEnabled: true });
  sendPresence({ deviceId: 'peer-phone', platform: 'ios', online: true, remoteControlEnabled: true });
  sendPresence({ deviceId: 'peer-b', platform: 'darwin', app: 'cindy', online: true, remoteControlEnabled: true });
  await until(() => host.isRemotePluginTargetAvailable('peer-b'));

  assert.equal(linkOpens, 0);
  assert.equal(host.isRemotePluginTargetAvailable('peer-missing-flag'), false);
  assert.equal(host.isRemotePluginTargetAvailable('peer-disabled'), false);
  assert.equal(host.isRemotePluginTargetAvailable('peer-non-cindy'), false);
  assert.equal(host.isRemotePluginTargetAvailable('peer-phone'), false);
  assert.equal(host.isRemotePluginTargetAvailable(sharedTaskHostPeer('s', 'h')), false);

  remoteUi.assertTarget('peer-b');
  await remoteUi.assertSession('peer-b', 'remote-sess-1');
  assert.equal(linkOpens, 1);
  assert.deepEqual(receivedChannels, [{ channel: 'local-db:sessions:get', args: ['remote-sess-1'] }]);

  sessionRow = { id: 'remote-sess-1', status: 'active', remoteHostId: 'ssh-box' };
  await assert.rejects(remoteUi.assertSession('peer-b', 'remote-sess-1'), /MCP_APP_SESSION_UNAVAILABLE/);

  sendPresence({ deviceId: 'peer-b', platform: 'darwin', app: 'cindy', online: false, remoteControlEnabled: true });
  await until(() => !host.isRemotePluginTargetAvailable('peer-b'));
  assert.throws(() => remoteUi.assertTarget('peer-b'), /MCP_APP_SESSION_UNAVAILABLE/);
});

test('daemon-delegated Host routes remote viewer session checks through daemon outbound bridge and invalidates on disconnect', async input => {
  const { host } = await createHostLinkHarness(input);

  const opens: Array<{ target: string; payload: LinkOpenPayload }> = [];
  const invokes: Array<{ target: string; payload: InvokePayload }> = [];
  host.setDelegatedToDaemon(true, null, {
    isOnline: () => true,
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    sendPush: () => {},
    openOutboundLink: async (target, payload, _timeout, options) => {
      options?.preSend?.();
      opens.push({ target, payload });
      return {
        appVersion: 'test',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      };
    },
    invokeOutbound: async (target, payload, _timeout, options): Promise<InvokeResultPayload> => {
      options?.preSend?.();
      invokes.push({ target, payload });
      return { ok: true, result: { id: 'daemon-sess-1', status: 'active', remoteHostId: null } };
    },
    currentPresenceSnapshots: () => [
      {
        deviceId: 'daemon-peer',
        deviceName: 'Daemon Peer',
        platform: 'darwin',
        appVersion: 'test',
        app: 'cindy',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        lastSeenAt: 1_700_000_000_000,
      },
    ],
  });
  host.setDaemonEdgeStatus({ connected: true, issue: null });

  const remoteUi = createHostRemotePluginUi({
    link: () => host,
    canUseDeviceLink: () => true,
    isCurrent: () => true,
  });

  assert.equal(host.isRemotePluginTargetAvailable('daemon-peer'), true);
  remoteUi.assertTarget('daemon-peer');
  await remoteUi.assertSession('daemon-peer', 'daemon-sess-1');
  assert.equal(opens.length, 1);
  assert.equal(opens[0]!.target, 'daemon-peer');
  assert.equal(invokes.length, 1);
  assert.deepEqual(invokes[0], {
    target: 'daemon-peer',
    payload: { channel: 'local-db:sessions:get', args: ['daemon-sess-1'] },
  });

  const beforeCloseEpoch = host.getRemoteLinkCloseEpoch('daemon-peer');
  host.handleDaemonRemoteLinkClose({ srcDeviceId: 'daemon-peer', reason: 'user' });
  assert.equal(host.getRemoteLinkCloseEpoch('daemon-peer'), beforeCloseEpoch + 1);

  host.setDaemonEdgeStatus({ connected: false, issue: 'relay-disconnected' });
  assert.equal(host.isRemotePluginTargetAvailable('daemon-peer'), false);
  assert.throws(() => remoteUi.assertTarget('daemon-peer'), /MCP_APP_SESSION_UNAVAILABLE/);
});

test('offline direct target tracker retains last eligible peer across relay loss and clears on direct loss, control disable, or account switch', () => {
  const tracker = createRemotePluginDirectTargetTracker();

  tracker.notePresence({ deviceId: 'peer-direct', online: true, platform: 'darwin', app: 'cindy', remoteControlEnabled: true }, false);
  assert.equal(tracker.read('peer-direct', false), undefined);
  tracker.noteRelayOffline(id => id === 'peer-direct');
  tracker.noteOffline('peer-direct', true);
  assert.deepEqual(tracker.read('peer-direct', true), { platform: 'darwin', app: 'cindy', remoteControlEnabled: true });
  assert.equal(tracker.read('peer-direct', false), undefined);

  tracker.noteOffline('peer-direct', false);
  assert.equal(tracker.read('peer-direct', true), undefined);

  tracker.notePresence({ deviceId: 'peer-direct', online: true, platform: 'darwin', app: 'cindy', remoteControlEnabled: true }, false);
  assert.equal(tracker.read('peer-direct', false), undefined);
  tracker.notePresence({ deviceId: 'peer-direct', online: false, platform: 'darwin', app: 'cindy', remoteControlEnabled: false }, true);
  assert.equal(tracker.read('peer-direct', true), undefined);

  tracker.notePresence({ deviceId: 'peer-direct', online: true, platform: 'darwin', app: 'cindy', remoteControlEnabled: true }, true);
  tracker.forget('peer-direct');
  assert.equal(tracker.read('peer-direct', true), undefined);

  tracker.notePresence({ deviceId: 'peer-direct', online: true, platform: 'darwin', app: 'cindy', remoteControlEnabled: true }, true);
  tracker.clear();
  assert.equal(tracker.read('peer-direct', true), undefined);
});
