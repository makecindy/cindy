import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fork } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createPrivateNetwork, startAgentNetRelay, generateIdentity, createJoinRequest, approveJoin } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import {
  DeviceLinkClient, PROTOCOL_VERSION, buildRelayJoinLink, createRelayJoinIdentity, createRelayPairSecret,
  createRelaySigningKey, issueRelayDeviceCert, parseRelayJoinLink, submitRelayPairRequest, verifyRelayPairProof, waitForRelayApproval,
  type InvokePayload, type RelayFetch,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto as relayCrypto } from '@cindy/device-link/node-relay-crypto';
import { createDeviceCredential, initializeRelay, startRelayServer } from '@cindy/device-link-relay';
import { AgentNetWorkerSocket, type AgentNetAppSocket } from '../src/workerSocket.js';
import { AgentNetSocket } from '../src/socket.js';
import { LinkDirection, startShapedProxy, startUdpProxy, type LinkProfile } from './network.js';
import { resolveInvokePriority } from '../../device-link/src/invokePolicy.js';
import type { SessionLane } from '../src/session/lanes.js';
export type { LinkProfile } from './network.js';


export const PROFILES: Record<string, LinkProfile> = {
  unshaped: { name: 'unshaped', rateBytesPerSec: 1_000_000_000, oneWayDelayMs: 0, queueLimitBytes: 64 * 1024 * 1024 },
  real: { name: 'real', rateBytesPerSec: 1_000_000_000, oneWayDelayMs: 0, queueLimitBytes: 64 * 1024 * 1024 },
  fast: { name: 'fast', rateBytesPerSec: 1_000_000, oneWayDelayMs: 20, queueLimitBytes: 256 * 1024 },
  'fast-jitter': { name: 'fast-jitter', rateBytesPerSec: 1_000_000, oneWayDelayMs: 20, queueLimitBytes: 256 * 1024, jitterMs: 30 },
  slow: { name: 'slow', rateBytesPerSec: 250_000, oneWayDelayMs: 50, queueLimitBytes: 128 * 1024 },
  'very-slow': { name: 'very-slow', rateBytesPerSec: 64_000, oneWayDelayMs: 100, queueLimitBytes: 64 * 1024 },
  wide: { name: 'wide', rateBytesPerSec: 12_500_000, oneWayDelayMs: 8, queueLimitBytes: 500 * 1024 },
  far: { name: 'far', rateBytesPerSec: 6_250_000, oneWayDelayMs: 50, queueLimitBytes: 625 * 1024 },
};

export const TAP_CHANNEL = 'maker:input:stop';
export const BULK_CHANNEL = 'local-db:sessions:list';
export const BULK_BYTES = 1024 * 1024;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const TRACE = process.argv.includes('--log');
const traceStart = performance.now();
export function trace(role: string, level: string, message: unknown): void {
  if (!TRACE) return;
  console.error(`[${((performance.now() - traceStart) / 1000).toFixed(1)}s][${role}][${level}] ${String(message)}`);
}


export interface MeterView { readonly bytes: number; readonly udpBytes: number; readonly dropped: number }
export interface Meters { hostUp: MeterView; hostDown: MeterView; controllerUp: MeterView; controllerDown: MeterView }

interface BenchNetwork {
  meters: Meters;
  syncMeters(): Promise<void>;
  agentNetRelay(dataDir: string, bootstrap: Parameters<typeof startAgentNetRelay>[0]['bootstrap']): Promise<{ url: string; udpPort: number | null }>;
  v1Relay(dataDir: string, init: V1RelayInit): Promise<{ localUrl: string; port: number }>;
  proxyFor(relayPort: number): Promise<{ host: string; controller: string }>;
  udpProxyFor(relayUdpPort: number): Promise<{ host: string; controller: string }>;
}

type V1RelayInit = Omit<Parameters<typeof initializeRelay>[0], 'dataDir'>;

function inProcessNetwork(profile: LinkProfile, cleanup: Array<() => Promise<unknown> | unknown>): BenchNetwork {
  const meters = {
    hostUp: new LinkDirection(profile), hostDown: new LinkDirection(profile),
    controllerUp: new LinkDirection(profile), controllerDown: new LinkDirection(profile),
  };
  return {
    meters,
    syncMeters: async () => undefined,
    async agentNetRelay(dataDir, bootstrap) {
      const relay = await startAgentNetRelay({ dataDir, bootstrap, udpPort: 0 });
      cleanup.push(() => relay.close());
      return { url: relay.url, udpPort: relay.udpAddress?.port ?? null };
    },
    async v1Relay(dataDir, init) {
      await initializeRelay({ ...init, dataDir });
      const relay = await startRelayServer({ dataDir, port: 0 });
      cleanup.push(() => relay.close());
      return { localUrl: relay.localUrl, port: Number(new URL(relay.localUrl).port) };
    },
    async proxyFor(relayPort) {
      const hostProxy = await startShapedProxy(relayPort, meters.hostUp, meters.hostDown);
      const controllerProxy = await startShapedProxy(relayPort, meters.controllerUp, meters.controllerDown);
      cleanup.push(() => hostProxy.close(), () => controllerProxy.close());
      return { host: `http://127.0.0.1:${hostProxy.port}`, controller: `http://127.0.0.1:${controllerProxy.port}` };
    },
    async udpProxyFor(relayUdpPort) {
      const hostProxy = await startUdpProxy(relayUdpPort, meters.hostUp, meters.hostDown);
      const controllerProxy = await startUdpProxy(relayUdpPort, meters.controllerUp, meters.controllerDown);
      cleanup.push(() => hostProxy.close(), () => controllerProxy.close());
      return { host: `127.0.0.1:${hostProxy.port}`, controller: `127.0.0.1:${controllerProxy.port}` };
    },
  };
}

interface NetworkChannel { send(message: unknown): void; onMessage(listener: (message: any) => void): void; close(): void }

function forkedChannel(): NetworkChannel {
  const child = fork(fileURLToPath(new URL('./network-process.ts', import.meta.url)), [], { execArgv: process.execArgv, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  return {
    send: (message) => child.send(message as never),
    onMessage: (listener) => child.on('message', listener),
    close: () => { if (child.exitCode === null) child.kill(); },
  };
}

async function remoteChannel(address: string): Promise<NetworkChannel> {
  const at = address.lastIndexOf(':');
  const socket = net.connect(Number(address.slice(at + 1)), address.slice(0, at));
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.setNoDelay(true);
  const listeners: Array<(message: any) => void> = [];
  let buffered = '';
  socket.on('data', (data) => {
    buffered += data.toString('utf8');
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      if (line) { const message = JSON.parse(line); for (const listener of listeners) listener(message); }
    }
  });
  socket.on('error', () => undefined);
  return { send: (message) => socket.write(JSON.stringify(message) + '\n'), onMessage: (listener) => listeners.push(listener), close: () => socket.destroy() };
}

async function processNetwork(profile: LinkProfile, cleanup: Array<() => Promise<unknown> | unknown>): Promise<BenchNetwork> {
  const remote = argument('--remote-network');
  const child = remote ? await remoteChannel(remote) : forkedChannel();
  const empty = () => ({ bytes: 0, udpBytes: 0, dropped: 0 });
  const meters: Meters = { hostUp: empty(), hostDown: empty(), controllerUp: empty(), controllerDown: empty() };
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 0;
  child.onMessage((message: { id?: number; ok?: boolean; result?: unknown; error?: string; meters?: Meters }) => {
    if (message.meters) { Object.assign(meters, message.meters); return; }
    const entry = message.id === undefined ? undefined : waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id!);
    if (message.ok) entry.resolve(message.result); else entry.reject(new Error(message.error));
  });
  const call = <T>(op: string, args: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
    child.send({ id, op, ...args });
  });
  cleanup.push(async () => {
    await Promise.race([call('close'), sleep(5_000)]).catch(() => undefined);
    child.close();
  });
  const direct = !!remote && process.argv.includes('--no-line');
  if (direct) console.warn('note: --no-line connects to the relay over plain http, so Agent-Net modes get no relay UDP: their datagrams go over the relay WebSocket (TCP).');
  await call('init', { profile, direct });
  return {
    meters,
    async syncMeters() { Object.assign(meters, await call<Meters>('meters')); },
    agentNetRelay: (dataDir, bootstrap) => call('agent-net-relay', { dataDir, bootstrap }),
    v1Relay: (dataDir, init) => call('v1-relay', { dataDir, init }),
    proxyFor: (relayPort) => call('tcp', { relayPort }),
    udpProxyFor: (relayUdpPort) => call('udp', { relayUdpPort }),
  };
}

export type SocketMode = 'worker' | 'portable' | 'v1' | 'udp-relay' | 'session' | 'worker-session';

interface DeviceConnection {
  getWsUrl(): string;
  getToken(): Promise<string>;
  authorizationScheme?: 'CindyRelay';
  open(url: string, headers: Record<string, string>): Promise<AgentNetAppSocket>;
}

async function startAgentNetNetwork(directory: string, network: BenchNetwork, module: WebAssembly.Module, mode: Exclude<SocketMode, 'v1'>) {
  const owner = generateIdentity('a-host');
  const { root, bootstrap } = createPrivateNetwork('bench network', owner);
  const relay = await network.agentNetRelay(directory, bootstrap);
  const base = await network.proxyFor(Number(new URL(relay.url).port));
  const transport = argument('--remote-network') ? { ownerPinnedHttp: true } : {};
  const a = new AgentNetClient(base.host, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, transport);
  const member = generateIdentity('b-controller');
  const code = await a.request<{ joinCode: string }>('POST', '/join-codes');
  const join = createJoinRequest(member, bootstrap.networkId, code.joinCode, 'Controller', 'bench-only-pairing-secret');
  await submitJoin(base.controller, join, transport);
  const certificate = approveJoin(root, join, 'bench-only-pairing-secret', bootstrap.ownerCertificate.subject);
  await a.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate });
  const b = new AgentNetClient(base.controller, member, certificate, bootstrap.rootPublicKey, undefined, transport);
  const workerFile = new URL('../dist/node-worker.mjs', import.meta.url);
  const udpServers = mode === 'udp-relay' || mode === 'session' || mode === 'worker-session' ? await network.udpProxyFor(relay.udpPort!) : null;
  const connect = (api: AgentNetClient, role: 'host' | 'controller'): DeviceConnection => ({
    getWsUrl: () => 'ws://local-node.invalid',
    getToken: async () => 'local-node-marker',
    open: async () => {
      const log = { info: (message: string) => trace(role, 'agent-net', message), warn: (message: string) => trace(role, 'agent-net warn', message) };
      const transport = udpServers
        ? { udp: true, publicCandidatesOnly: true, relayUdpServer: udpServers[role], stunServers: [udpServers[role]] }
        : { udp: false };
      const native = argument('--native');
      const options = { client: api, userId: bootstrap.ownerCertificate.subject, module,
        ...(native ? { native: { binding: native, onFallback: (code: string) => { throw new Error('AGENT_NET_NATIVE_FALLBACK_' + code); } } }
          : { bindAddress: argument('--remote-network') ? '0.0.0.0' : '127.0.0.1' }),
        lanDiscovery: false, ...transport };
      return mode === 'portable' || mode === 'session' ? AgentNetSocket.open(options) : AgentNetWorkerSocket.open({ ...options, workerFile, log });
    },
  });
  return { host: connect(a, 'host'), controller: connect(b, 'controller') };
}

async function startV1Network(directory: string, network: BenchNetwork) {
  const owner = createDeviceCredential();
  const ownerKey = createRelaySigningKey(relayCrypto);
  const relayId = randomUUID();
  const relay = await network.v1Relay(directory, {
    name: 'Bench relay', ownerUserId: 'bench-account', ownerDeviceId: 'a-host', ownerDeviceName: 'a-host',
    ownerCredentialHash: owner.credentialHash, relayId, ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(relayCrypto, ownerKey.seed, { relayId, deviceId: 'a-host', publicKey: ownerKey.publicKey, role: 'owner', issuedAt: Date.now() }),
  });
  const direct = relay.localUrl;
  const admin = async (method: string, pathname: string, body?: unknown) => {
    const response = await fetch(direct + pathname, { method, headers: { authorization: `CindyRelay ${owner.credential}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new Error(`V1_RELAY_ADMIN_FAILED ${method} ${pathname} ${response.status}`);
    return response.json() as Promise<Record<string, any>>;
  };
  const { code } = await admin('POST', '/api/device-link/relay/admin/join-codes');
  const pairSecret = createRelayPairSecret(relayCrypto);
  const link = parseRelayJoinLink(buildRelayJoinLink({ baseUrl: direct, code, ownerPublicKey: ownerKey.publicKey, pairSecret, app: 'cindy' }))!;
  const relayFetch: RelayFetch = (url, init) => fetch(url, init);
  const identity = createRelayJoinIdentity(relayCrypto, link, relayId, 'b-controller');
  const request = await submitRelayPairRequest(relayFetch, link, { deviceId: 'b-controller', deviceName: 'b-controller', platform: 'test',
    appVersion: 'bench', accountUserId: 'bench-account', publicKey: identity.publicKey, proof: identity.proof });
  const approval = waitForRelayApproval(relayFetch, link, request, { deadlineMs: 30_000 });
  const { requests } = await admin('GET', '/api/device-link/relay/admin/pair-requests');
  const pending = (requests as Array<Record<string, string>>).find((entry) => entry.requestId === request.requestId)!;
  if (!verifyRelayPairProof(relayCrypto, pairSecret, { relayId, deviceId: 'b-controller', publicKey: pending.publicKey, proof: pending.proof })) {
    throw new Error('V1_RELAY_PAIRING_PROOF_MISMATCH');
  }
  await admin('POST', `/api/device-link/relay/admin/pair-requests/${request.requestId}/approve`, {
    cert: issueRelayDeviceCert(relayCrypto, ownerKey.seed, { relayId, deviceId: 'b-controller', publicKey: pending.publicKey, role: 'member', issuedAt: Date.now() }),
  });
  const admitted = await approval;
  const base = await network.proxyFor(relay.port);
  const connect = (proxyBase: string, credential: string): DeviceConnection => ({
    getWsUrl: () => proxyBase.replace(/^http/, 'ws') + '/api/device-link/ws',
    getToken: async () => credential,
    authorizationScheme: 'CindyRelay',
    open: async (url, headers) => new WebSocket(url, { headers }) as unknown as AgentNetAppSocket,
  });
  return { host: connect(base.host, owner.credential), controller: connect(base.controller, admitted.credential) };
}

let runtimeNoted = false;

export async function setup(profile: LinkProfile, module: WebAssembly.Module, mode: SocketMode = 'worker') {
  if (!runtimeNoted && !process.versions.electron) {
    runtimeNoted = true;
    console.error('note: not running under Electron. CPU per MiB and speed on unlimited lines differ from the product; '
      + 'run with ELECTRON_RUN_AS_NODE=1 pnpm exec electron --import tsx <script> (see harness.ts).');
  }
  const cleanup: Array<() => Promise<unknown> | unknown> = [];
  const prefix = path.join(tmpdir(), 'cindy-agent-net-bench-');
  const directory = await mkdtemp(prefix);
  cleanup.push(async () => {
    if (!path.resolve(directory).startsWith(prefix)) throw new Error('UNSAFE_BENCH_DIRECTORY');
    await rm(directory, { recursive: true, force: true });
  });
  if (process.argv.includes('--in-process-network') && argument('--remote-network')) throw new Error('--in-process-network and --remote-network exclude each other');
  const network = process.argv.includes('--in-process-network') ? inProcessNetwork(profile, cleanup) : await processNetwork(profile, cleanup);
  const meters = network.meters;
  const devices = mode === 'v1'
    ? await startV1Network(directory, network)
    : await startAgentNetNetwork(directory, network, module, mode);

  if (mode === 'session' || mode === 'worker-session') return sessionFixture(devices, network, cleanup);
  const diagnostics = { warnings: 0, headRetries: 0 };
  const sockets = new Map<string, AgentNetAppSocket>();
  const make = (device: DeviceConnection, role: string, remoteControlEnabled: boolean) => {
    const client = new DeviceLinkClient({
      getWsUrl: device.getWsUrl,
      getToken: device.getToken,
      ...(device.authorizationScheme ? { authorizationScheme: device.authorizationScheme } : {}),
      ...(mode !== 'v1' ? { reliablePeerTransport: () => true } : {}),
      getHello: () => ({ deviceName: role === 'host' ? 'a-host' : 'b-controller', platform: 'test', appVersion: 'bench', remoteControlEnabled, busy: false }),
      createWebSocket: async (url, headers) => {
        const socket = await device.open(url, headers);
        sockets.set(role, socket);
        return socket;
      },
      logger: {
        debug: (message: unknown) => {
          if (String(message).startsWith('reliable head retry')) diagnostics.headRetries++;
          trace(role, 'debug', message);
        },
        info: (message: unknown) => trace(role, 'info', message),
        warn: (message: unknown) => { diagnostics.warnings++; trace(role, 'warn', message); },
        error: (message: unknown) => { diagnostics.warnings++; trace(role, 'error', message); },
      },
    });
    cleanup.push(() => client.stop());
    client.start();
    return client;
  };
  const host = make(devices.host, 'host', true);
  const controller = make(devices.controller, 'controller', false);
  await Promise.all([host.waitUntilOnline(10_000), controller.waitUntilOnline(10_000)]);

  const bulkPayload = randomBytes(Math.ceil((BULK_BYTES * 3) / 4)).toString('base64').slice(0, BULK_BYTES);
  const hostReceivedAt = new Map<string, number>();
  host.onFrame((env) => {
    if (!env.src || !env.id) return;
    if (env.kind === 'link-open') { host.sendLinkAccept(env.src, env.id, { appVersion: 'bench', allowlistHash: 'bench' }); return; }
    if (env.kind !== 'invoke') return;
    const { channel, args } = env.payload as InvokePayload;
    if (channel === TAP_CHANNEL) {
      hostReceivedAt.set(String(args[0]), performance.now());
      host.sendInvokeResult(env.src, env.id, { ok: true, result: args[0] });
    } else if (channel === BULK_CHANNEL) {
      const size = typeof args[1] === 'number' ? args[1] : BULK_BYTES;
      host.sendInvokeResult(env.src, env.id, { ok: true, result: args[0] === 'up' ? 'stored' : bulkPayload.slice(0, size) });
    }
  });
  const openPayload = { controllerName: 'bench', protocolVersion: PROTOCOL_VERSION, appVersion: 'bench' };
  await controller.openLink('a-host', openPayload);
  let reopening: Promise<void> | null = null;
  const ensureLink = async () => {
    if (!controller.needsLinkRecovery('a-host')) return;
    reopening ??= controller.openLink('a-host', openPayload).then(() => undefined).finally(() => { reopening = null; });
    await reopening;
  };
  return {
    host, controller, meters, diagnostics, hostReceivedAt, bulkPayload,
    syncMeters: () => network.syncMeters(),
    async request(payload: InvokePayload, timeoutMs: number | undefined, options?: { background?: boolean }) {
      await ensureLink();
      return controller.invoke('a-host', payload, timeoutMs, options?.background ? { background: true } : undefined);
    },
    socket(role: 'host' | 'controller'): AgentNetAppSocket {
      const value = sockets.get(role);
      if (!value) throw new Error('BENCH_SOCKET_MISSING ' + role);
      return value;
    },
    async close() { for (const dispose of cleanup.splice(0).reverse()) { try { await dispose(); } catch { } } },
  };
}

export type Fixture = Awaited<ReturnType<typeof setup>>;

async function sessionFixture(devices: { host: DeviceConnection; controller: DeviceConnection }, network: BenchNetwork,
  cleanup: Array<() => Promise<unknown> | unknown>) {
  const laneFor = (channel: string, background?: boolean): SessionLane => {
    const priority = resolveInvokePriority(channel, background);
    return priority === 'interactive' ? 'control' : priority === 'background' ? 'background' : 'normal';
  };
  const host = await devices.host.open('', {}) as unknown as AgentNetSocket;
  const controller = await devices.controller.open('', {}) as unknown as AgentNetSocket;
  cleanup.push(() => host.close(), () => controller.close());
  const bulkPayload = randomBytes(Math.ceil((BULK_BYTES * 3) / 4)).toString('base64').slice(0, BULK_BYTES);
  const hostReceivedAt = new Map<string, number>();
  host.useSessions({ laneFor, handlers: () => ({
    onOpen: (id) => { host.session('b-controller')?.accept(id, { appVersion: 'bench', allowlistHash: 'bench' }); },
    onRequest: (request) => {
      const session = host.session('b-controller');
      if (!session) return;
      if (request.channel === TAP_CHANNEL) {
        hostReceivedAt.set(String(request.args[0]), performance.now());
        session.respond(request.id, { ok: true, result: request.args[0] });
      } else if (request.channel === BULK_CHANNEL) {
        const size = typeof request.args[1] === 'number' ? request.args[1] : BULK_BYTES;
        session.respond(request.id, { ok: true, result: request.args[0] === 'up' ? 'stored' : bulkPayload.slice(0, size) });
      }
    },
  }) });
  controller.useSessions({ laneFor, handlers: () => ({}) });
  for (const [socket, name] of [[host, 'a-host'], [controller, 'b-controller']] as const) {
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: { deviceName: name, platform: 'test', appVersion: 'bench', remoteControlEnabled: name === 'a-host', busy: false } }));
  }
  const deadline = performance.now() + 10_000;
  while (!controller.knowsPeer('a-host') && performance.now() < deadline) await sleep(20);
  if (typeof controller.dial === 'function') await controller.dial('a-host');
  else controller.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: 'a-host', payload: { channel: 'bench:connect', payload: null } }));
  while ((!controller.session('a-host') || !host.session('b-controller')) && performance.now() < deadline) await sleep(20);
  const session = controller.session('a-host');
  if (!session) throw new Error('BENCH_SESSION_NOT_ESTABLISHED');
  await session.open({ controllerName: 'bench', appVersion: 'bench' }, 10_000);
  return {
    host: null as unknown as DeviceLinkClient, controller: null as unknown as DeviceLinkClient,
    meters: network.meters, diagnostics: { warnings: 0, headRetries: 0 }, hostReceivedAt, bulkPayload,
    syncMeters: () => network.syncMeters(),
    async request(payload: InvokePayload, timeoutMs: number | undefined, options?: { background?: boolean }) {
      const current = controller.session('a-host');
      if (!current) return { ok: false as const, error: { code: 'DEVICE_OFFLINE', message: 'no session' } };
      return current.request(payload.channel, payload.args ?? [], { timeoutMs, ...(options?.background ? { background: true } : {}) });
    },
    socket(role: 'host' | 'controller'): AgentNetAppSocket { return (role === 'host' ? host : controller) as unknown as AgentNetAppSocket; },
    async close() { for (const dispose of cleanup.splice(0).reverse()) { try { await dispose(); } catch { } } },
  };
}
