import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { AgentNetSessionLinks, AgentNetWorkerSocket, agentNetSessionLane, routeSessionPeers } from '@cindy/agent-net';
import { createPrivateNetwork, issueCertificate, startAgentNetRelay } from '@cindy/agent-net-relay';
import { DeviceLinkClient, PROTOCOL_VERSION, type InvokePayload } from '@cindy/device-link';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createAgentNetNode } from '../../device-link/agentNetNode.js';
import * as dispatch from '../../device-link/dispatch.desktop.js';
import { writeDeviceLinkSetting } from '../../device-link/settings-store.desktop.js';
import { desktopTransferCodec } from '../../device-link/transferCodec.js';
import { remoteAgentInvoker } from '../controller/runClient.js';
import {
  createSession, createSupplier, installModelCatalog, modelRequestItems, observeInvoke, resetModelRequestState,
  SUPPLIER_API_KEY, temporaryRoot, type RemoteConnection, type RemoteHost,
} from './modelRequestHarness.js';

const ACCOUNT = 'same-account';
const SUPPLIER = 'supplier-computer';
const TASK = 'task-computer';
const PACKAGES = path.resolve(__dirname, '../../../../../../packages');
const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

let bundleRoot: string;
let workerFile: string;
let core: WebAssembly.Module;
let root: string;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  bundleRoot = temporaryRoot();
  workerFile = path.join(bundleRoot, 'node-worker.mjs');
  await build({
    entryPoints: [path.join(PACKAGES, 'agent-net/src/worker.ts')], outfile: workerFile, bundle: true,
    platform: 'node', target: 'node22', format: 'esm', external: ['bufferutil', 'utf-8-validate'], logLevel: 'silent',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  core = await WebAssembly.compile(await readFile(path.join(PACKAGES, 'agent-net-core/prebuilt/core.wasm')));
}, 60_000);
afterAll(() => { fs.rmSync(bundleRoot, { recursive: true, force: true }); });

beforeEach(() => { root = temporaryRoot(); installModelCatalog(); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  resetModelRequestState();
  fs.rmSync(root, { recursive: true, force: true });
});

type AgentNetConnection = RemoteConnection & {
  relayBytes(): Buffer;
  route(): ReturnType<ReturnType<typeof createAgentNetNode>['route']>;
  deviceLinkInvokes(): number;
  onAgentNet(): boolean;
};

async function connectAgentNet(host: RemoteHost, direct: boolean): Promise<AgentNetConnection> {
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
  cleanups.push(() => relay.close());

  const openWorker = AgentNetWorkerSocket.open.bind(AgentNetWorkerSocket);
  vi.spyOn(AgentNetWorkerSocket, 'open').mockImplementation(options => openWorker({
    ...options, udp: direct, lanDiscovery: false, bindAddress: '127.0.0.1',
  }));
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
      workerFile: () => workerFile, coreModule: async () => core, log: QUIET,
    });
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://agent-net.invalid', getToken: async () => 'agent-net-local-node',
      getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false,
        capabilities: ['agent-net-node-v2'] }),
      createWebSocket: async () => {
        const socket = await node.openSocket(ACCOUNT);
        if (!socket) throw new Error('AgentNet is not active');
        return socket;
      },
      transferCodec: desktopTransferCodec, logger: QUIET,
    });
    const links = new AgentNetSessionLinks({
      session: peer => node.session(peer), connectionEpoch: () => client.getConnectionEpoch(),
      connect: peer => node.connect(peer), agentNetPeer: peer => node.agentNetPeer(peer), selfDeviceId: () => deviceId,
      transferCodec: desktopTransferCodec, connectedAt: peer => node.connectedAt(peer),
      path: peer => node.route(peer).path, rttMs: peer => node.route(peer).rttMs, log: QUIET,
    });
    node.useSessions({ laneFor: agentNetSessionLane, handlers: peer => links.handlers(peer) });
    const routed = routeSessionPeers(client, links);
    const deviceLinkInvoke = vi.spyOn(client, 'invoke');
    cleanups.push(() => { client.stop(); node.close(); });
    client.start();
    return { node, client, links, routed, deviceLinkInvoke };
  };
  const supplier = join(SUPPLIER);
  const task = join(TASK);

  await writeDeviceLinkSetting('remoteControlEnabled', true);
  const unbind = dispatch.wireInboundDispatch(supplier.routed);
  dispatch.setRemoteAgentHandler(host as unknown as Parameters<typeof dispatch.setRemoteAgentHandler>[0]);
  cleanups.push(() => {
    dispatch.setRemoteAgentHandler(null);
    unbind();
    dispatch.__testing.reset();
  });

  await Promise.all([supplier.client.waitUntilOnline(10_000), task.client.waitUntilOnline(10_000)]);
  await vi.waitFor(() => expect(task.node.agentNetPeer(SUPPLIER)).toBe('online'), { timeout: 5_000 });
  expect(await task.node.connect(SUPPLIER)).toBe(true);
  await task.routed.openLink(SUPPLIER, { controllerName: TASK, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  if (direct) await vi.waitFor(() => expect(task.node.route(SUPPLIER).path).toBe('direct'), { timeout: 8_000 });

  const remote = remoteAgentInvoker(SUPPLIER, (deviceId, channel, args) =>
    task.routed.invoke(deviceId, { channel, args } as InvokePayload, 15_000));
  return {
    ...observeInvoke(request => remote([request])),
    relayBytes: () => Buffer.concat(wire),
    route: () => task.node.route(SUPPLIER),
    deviceLinkInvokes: () => task.deviceLinkInvoke.mock.calls.length,
    onAgentNet: () => task.links.ownsOutbound(SUPPLIER) && task.node.session(SUPPLIER) !== null,
    async close() {},
  };
}

describe('remote model request review over AgentNet', () => {
  it.each([['relay', false], ['direct', true]] as const)(
    'applies the task computer plugin once for two computers of one account on the %s path', { timeout: 60_000 }, async (route, direct) => {
      const large = randomBytes(150_000).toString('hex');
      const supplier = await createSupplier({ root, request: messages => ({
        messages: [...messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: large }],
      }) });
      cleanups.push(() => supplier.close());
      const connection = await connectAgentNet(supplier.host, direct);
      const session = createSession({ root, invoke: connection.invoke });
      const task = await session.start();
      cleanups.push(() => task.handle.close().catch(() => undefined));

      const beforeTurn = connection.relayBytes().length;
      await task.turn('question over AgentNet');

      expect(supplier.tasks[0]!.statuses).toEqual([200]);
      expect(supplier.upstream.requests).toHaveLength(1);
      expect(supplier.upstream.requests[0]!.body).toMatchObject({ system: 'changed on the task computer',
        messages: [{ content: 'question over AgentNet' }, { content: 'ok' }, { content: large }] });
      expect(session.screen).toHaveBeenCalledOnce();
      expect(session.screen.mock.calls[0]![1]).toMatchObject({ sessionId: session.sessionId, request: { system: 'task instructions' } });
      expect(supplier.screen).not.toHaveBeenCalled();
      const [item, ...others] = modelRequestItems(connection);
      expect(others).toEqual([]);

      expect(connection.onAgentNet()).toBe(true);
      expect(connection.route().path).toBe(route);
      expect(connection.deviceLinkInvokes()).toBe(0);
      const relayed = connection.relayBytes();
      const reviewed = Buffer.from(item!.request.body.data, 'base64').length;
      expect(reviewed).toBeGreaterThan(150_000);
      if (direct) expect(relayed.length - beforeTurn).toBeLessThan(reviewed);
      else expect(relayed.length - beforeTurn).toBeGreaterThan(reviewed);
      for (const text of ['question over AgentNet', 'task instructions', 'changed on the task computer', SUPPLIER_API_KEY,
        item!.request.requestId, item!.request.body.data.slice(0, 64)]) {
        expect(relayed.includes(text)).toBe(false);
      }
    });
});
