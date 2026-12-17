import { once } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { AgentNetSessionLinks, AgentNetWorkerSocket, agentNetSessionLane, routeSessionPeers } from '@cindy/agent-net';
import { createPrivateNetwork, issueCertificate, startAgentNetRelay } from '@cindy/agent-net-relay';
import { DeviceLinkClient, PROTOCOL_VERSION, type InvokePayload } from '@cindy/device-link';
import { app } from 'electron';
import { build } from 'esbuild';
import { expect, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { startBaselineRelay } from '../../../test/transfer-baseline/relay.js';
import { createAgentNetNode } from '../../device-link/agentNetNode.js';
import * as dispatch from '../../device-link/dispatch.desktop.js';
import { writeDeviceLinkSetting } from '../../device-link/settings-store.desktop.js';
import { desktopTransferCodec } from '../../device-link/transferCodec.js';
import type { DeviceAgentServiceDeps } from '../controller/service.js';
import type { createRemoteAgentHost } from '../host/runHost.js';

export const EXECUTOR = 'executor-computer';
export const TASK_COMPUTER = 'task-computer';

export type RemoteInvoke = DeviceAgentServiceDeps['remoteInvoke'];
type RemoteHost = ReturnType<typeof createRemoteAgentHost>;
type Cleanup = (dispose: () => unknown) => void;

export interface Transport {
  invoke: RemoteInvoke;
  path?(): 'direct' | 'relay' | null;
  deviceLinkInvokes?(): number;
  relayed?(): Buffer;
}

const ACCOUNT = 'same-account';
const PACKAGES = path.resolve(__dirname, '../../../../../../packages');
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const hello = (deviceName: string) => ({
  deviceName, platform: 'darwin' as const, appVersion: 'test', remoteControlEnabled: true, busy: false,
});
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

type Peer = Pick<DeviceLinkClient, 'invoke' | 'openLink'>;

async function serve(host: RemoteHost, executor: Parameters<typeof dispatch.wireInboundDispatch>[0], cleanup: Cleanup): Promise<void> {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  await writeDeviceLinkSetting('remoteControlEnabled', true);
  const unbind = dispatch.wireInboundDispatch(executor);
  dispatch.setRemoteAgentHandler(host as unknown as Parameters<typeof dispatch.setRemoteAgentHandler>[0]);
  cleanup(() => {
    dispatch.setRemoteAgentHandler(null);
    unbind();
    dispatch.__testing.reset();
  });
}

async function openTask(task: Peer): Promise<RemoteInvoke> {
  await task.openLink(EXECUTOR, {
    controllerName: TASK_COMPUTER, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [],
  });
  return (deviceId, channel, args) => task.invoke(deviceId, { channel, args } as InvokePayload, 15_000);
}

export async function inProcess(host: RemoteHost): Promise<Transport> {
  return { invoke: async (_deviceId, _channel, args) => {
    try { return { ok: true, result: clone(await host.handle(TASK_COMPUTER, clone(args[0]))) }; }
    catch (error) {
      const { code, message } = error as Error & { code?: string };
      return { ok: false, error: { code: code ?? 'IPC_ERROR', message } };
    }
  } };
}

async function deviceLink(host: RemoteHost, cleanup: Cleanup, url: (deviceId: string) => string, token: (deviceId: string) => string,
  authorizationScheme?: string): Promise<Transport> {
  const join = (deviceId: string) => {
    const client = new DeviceLinkClient({
      getWsUrl: () => url(deviceId), getToken: async () => token(deviceId), getHello: () => hello(deviceId),
      ...(authorizationScheme ? { authorizationScheme } : {}),
      createWebSocket: (target, headers) => new WebSocket(target, { headers }),
      transferCodec: desktopTransferCodec, logger: quiet,
    } as ConstructorParameters<typeof DeviceLinkClient>[0]);
    cleanup(() => client.stop());
    client.start();
    return client;
  };
  const [executor, task] = [join(EXECUTOR), join(TASK_COMPUTER)];
  await serve(host, executor, cleanup);
  await Promise.all([executor.waitUntilOnline(5_000), task.waitUntilOnline(5_000)]);
  return { invoke: await openTask(task) };
}

export async function forwardingRelay(host: RemoteHost, cleanup: Cleanup): Promise<Transport> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = new Map<string, WebSocket>();
  cleanup(() => new Promise<void>(resolve => {
    for (const socket of sockets.values()) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket, request) => {
    const deviceId = request.url!.slice(1);
    sockets.set(deviceId, socket);
    socket.on('message', bytes => {
      const envelope = JSON.parse(bytes.toString()) as { kind: string; dst?: string };
      const reply = (value: object) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...value }));
      if (envelope.kind === 'hello') {
        reply({ kind: 'hello-ack', payload: { deviceId, userId: ACCOUNT, serverProtocolVersion: PROTOCOL_VERSION } });
      } else if (envelope.kind === 'ping') reply({ kind: 'pong' });
      else sockets.get(envelope.dst ?? '')?.send(JSON.stringify({ ...envelope, src: deviceId }));
    });
  });
  const { port } = server.address() as AddressInfo;
  return deviceLink(host, cleanup, deviceId => `ws://127.0.0.1:${port}/${deviceId}`, () => 'fixture');
}

export async function selfHostedRelay(host: RemoteHost, cleanup: Cleanup): Promise<Transport> {
  const relay = await startBaselineRelay(EXECUTOR, [{ deviceId: TASK_COMPUTER, deviceName: TASK_COMPUTER, platform: 'darwin' }]);
  cleanup(() => relay.close());
  return deviceLink(host, cleanup, () => relay.wsUrl, deviceId => relay.credentials.get(deviceId)!, 'CindyRelay');
}

async function agentNet(host: RemoteHost, cleanup: Cleanup, root: string, direct: boolean): Promise<Transport> {
  const workerFile = path.join(root, 'agent-net-worker.mjs');
  const [core] = await Promise.all([
    readFile(path.join(PACKAGES, 'agent-net-core/prebuilt/core.wasm')).then(bytes => WebAssembly.compile(bytes)),
    build({
      entryPoints: [path.join(PACKAGES, 'agent-net/src/worker.ts')], outfile: workerFile, bundle: true,
      platform: 'node', target: 'node22', format: 'esm', external: ['bufferutil', 'utf-8-validate'], logLevel: 'silent',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    }),
  ]);
  const account = createPrivateNetwork('Account network');
  const networkId = `account:${ACCOUNT}`;
  const relay = await startAgentNetRelay({
    dataDir: path.join(root, 'agent-net'), mode: 'official', ...(direct ? { udpPort: 0, stunHost: '127.0.0.1' } : {}),
    enroll: async (_request, body) => {
      const identity = body as { deviceId: string; signingKey: string; transportKey: string; name: string };
      return {
        networkId, name: 'Account network', rootPublicKey: account.bootstrap.rootPublicKey, deviceName: identity.name,
        certificate: issueCertificate(account.root, { networkId, subject: ACCOUNT, identity, role: 'member' }),
      };
    },
  });
  cleanup(() => relay.close());
  const openWorker = AgentNetWorkerSocket.open.bind(AgentNetWorkerSocket);
  const worker = vi.spyOn(AgentNetWorkerSocket, 'open').mockImplementation(options => openWorker({
    ...options, udp: direct, lanDiscovery: false, bindAddress: '127.0.0.1',
  }));
  cleanup(() => worker.mockRestore());
  const wire: Buffer[] = [];
  const join = (deviceId: string) => {
    const secrets = new Map<string, string>();
    const node = createAgentNetNode({
      base: () => relay.url, subject: () => ACCOUNT, deviceId: () => deviceId, deviceName: () => deviceId,
      enabled: () => true, current: () => true,
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (base, body) => {
        const response = await fetch(`${base}/api/agent-net/enroll`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`enrollment failed with ${response.status}`);
        return response.json();
      },
      fetch,
      createWebSocket: async (url, options) => {
        const socket = new WebSocket(url, options);
        const send = socket.send.bind(socket) as (...args: unknown[]) => void;
        socket.send = ((data: unknown, ...rest: unknown[]) => {
          wire.push(Buffer.from(data as Uint8Array));
          send(data, ...rest);
        }) as typeof socket.send;
        return socket;
      },
      workerFile: () => workerFile, coreModule: async () => core, log: quiet,
    });
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://agent-net.invalid', getToken: async () => 'agent-net-local-node',
      getHello: () => ({ ...hello(deviceId), capabilities: ['agent-net-node-v2'] }),
      createWebSocket: async () => {
        const socket = await node.openSocket(ACCOUNT);
        if (!socket) throw new Error('AgentNet is not active');
        return socket;
      },
      transferCodec: desktopTransferCodec, logger: quiet,
    });
    const links = new AgentNetSessionLinks({
      session: peer => node.session(peer), connectionEpoch: () => client.getConnectionEpoch(),
      connect: peer => node.connect(peer), agentNetPeer: peer => node.agentNetPeer(peer), selfDeviceId: () => deviceId,
      transferCodec: desktopTransferCodec, connectedAt: peer => node.connectedAt(peer),
      path: peer => node.route(peer).path, rttMs: peer => node.route(peer).rttMs, log: quiet,
    });
    node.useSessions({ laneFor: agentNetSessionLane, handlers: peer => links.handlers(peer) });
    const routed = routeSessionPeers(client, links);
    cleanup(() => { client.stop(); node.close(); });
    client.start();
    return { node, client, routed };
  };
  const [executor, task] = [join(EXECUTOR), join(TASK_COMPUTER)];
  const deviceLinkInvoke = vi.spyOn(task.client, 'invoke');
  await serve(host, executor.routed, cleanup);
  await Promise.all([executor.client.waitUntilOnline(10_000), task.client.waitUntilOnline(10_000)]);
  await vi.waitFor(() => expect(task.node.agentNetPeer(EXECUTOR)).toBe('online'), { timeout: 5_000 });
  expect(await task.node.connect(EXECUTOR)).toBe(true);
  const invoke = await openTask(task.routed);
  if (direct) await vi.waitFor(() => expect(task.node.route(EXECUTOR).path).toBe('direct'), { timeout: 8_000 });
  return {
    invoke,
    path: () => task.node.route(EXECUTOR).path,
    deviceLinkInvokes: () => deviceLinkInvoke.mock.calls.length,
    relayed: () => Buffer.concat(wire),
  };
}

export const agentNetRelay = (host: RemoteHost, cleanup: Cleanup, root: string) => agentNet(host, cleanup, root, false);
export const agentNetDirect = (host: RemoteHost, cleanup: Cleanup, root: string) => agentNet(host, cleanup, root, true);
