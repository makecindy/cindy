import { afterEach, expect, it } from 'vitest';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPrivateNetwork, startAgentNetRelay, generateIdentity, createJoinRequest, approveJoin } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { AgentNetSocket } from '../socket.js';
import { AgentNetWorkerSocket } from '../workerSocket.js';
import { NativeTransport } from '../nativeTransport.js';
import { loadNodeNativeBinding, type NodeNativeBinding } from '../nodeNativeEngine.js';

const binding = process.env.CINDY_AGENT_NET_NODE_BINDING;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function until(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('UNTIL_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const transportOf = (socket: AgentNetSocket) => (socket as unknown as { transport: unknown }).transport;

async function network() {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-node-native-'));
  cleanups.push(async () => {
    if (path.dirname(path.resolve(directory)) !== path.resolve(tmpdir())
      || !path.basename(directory).startsWith('cindy-agent-net-node-native-')) throw new Error('UNSAFE_TEST_DIRECTORY');
    await rm(directory, { recursive: true, force: true });
  });
  const owner = generateIdentity('a-wasm');
  const { root, bootstrap } = createPrivateNetwork('node native fixture', owner);
  const relay = await startAgentNetRelay({ dataDir: directory, bootstrap, udpPort: 0 });
  cleanups.push(() => relay.close());
  const udpServer = '127.0.0.1:' + relay.udpAddress!.port, userId = bootstrap.ownerCertificate.subject;
  const hostApi = new AgentNetClient(relay.url, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const member = generateIdentity('b-native');
  const code = await hostApi.request<{ joinCode: string }>('POST', '/join-codes');
  const join = createJoinRequest(member, bootstrap.networkId, code.joinCode, 'Native computer', 'unit-public-pairing-fixture');
  await submitJoin(relay.url, join);
  const certificate = approveJoin(root, join, 'unit-public-pairing-fixture', bootstrap.ownerCertificate.subject);
  await hostApi.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate });
  const memberApi = new AgentNetClient(relay.url, member, certificate, bootstrap.rootPublicKey);
  return { owner, member, hostApi, memberApi, udpServer, userId };
}
const hello = (socket: Pick<AgentNetSocket, 'send' | 'deviceId'>) => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello',
  payload: { deviceName: socket.deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false } }));

async function serveSessions(wasm: AgentNetSocket, native: AgentNetSocket, results: { wasm: string; native: string }) {
  for (const [socket, large] of [[wasm, results.wasm], [native, results.native]] as const) {
    socket.useSessions({ laneFor: () => 'normal', handlers: (peer) => ({
      onOpen: (id) => { socket.session(peer)!.accept(id, { appVersion: socket.deviceId }); },
      onRequest: (request) => { socket.session(peer)!.respond(request.id, { ok: true, result: request.channel === 'test:large' ? large : request.args[0] }); },
    }) });
    hello(socket);
  }
}

for (const route of ['direct', 'relayed'] as const) {
  it.skipIf(!binding)(`runs sessions and large results both ways between a computer on the native engine and one on WASM (${route})`, async () => {
    const net = await network();
    const fallbacks: string[] = [];
    const wasm = await AgentNetSocket.open({ client: net.hostApi, userId: net.userId, lanDiscovery: false, udp: route === 'direct',
      stunServers: [net.udpServer], relayUdpServer: net.udpServer });
    cleanups.push(() => wasm.close());
    const udpTraffic = new BigUint64Array(2);
    const native = await AgentNetSocket.open({ client: net.memberApi, userId: net.userId, lanDiscovery: false,
      stunServers: [net.udpServer], relayUdpServer: net.udpServer, udpTraffic,
      native: { binding: binding!, onFallback: code => fallbacks.push(code) } });
    cleanups.push(() => native.close());
    expect(fallbacks).toEqual([]);
    const transport = transportOf(native);
    expect(transport).toBeInstanceOf(NativeTransport);
    const results = { wasm: 'wasm-computer-result-'.repeat(120_000), native: 'native-computer-result-'.repeat(110_000) };
    await serveSessions(wasm, native, results);
    await until(() => (transport as NativeTransport).relayOverUdp);
    await until(() => native.relayRoute()?.via === 'udp' && typeof native.relayRoute()?.rttMs === 'number');
    await until(() => native.supports(net.owner.deviceId) && wasm.supports(net.member.deviceId));
    expect(await native.connectSession(net.owner.deviceId)).toBe(true);
    await until(() => !!native.session(net.owner.deviceId) && !!wasm.session(net.member.deviceId));
    const session = native.session(net.owner.deviceId)!;
    await expect(session.open({ controllerName: 'native' }, 5_000)).resolves.toEqual({ appVersion: 'a-wasm' });
    await expect(session.request('test:echo', ['hello'], { timeoutMs: 5_000 })).resolves.toEqual({ ok: true, result: 'hello' });
    if (route === 'direct') await until(() => native.peerSnapshot(net.owner.deviceId)?.path === 'direct' && wasm.peerSnapshot(net.member.deviceId)?.path === 'direct');
    await expect(session.request('test:large', [], { timeoutMs: 20_000 })).resolves.toEqual({ ok: true, result: results.wasm });
    await expect(wasm.session(net.member.deviceId)!.request('test:large', [], { timeoutMs: 20_000 }))
      .resolves.toEqual({ ok: true, result: results.native });
    expect(native.peerSnapshot(net.owner.deviceId)?.path).toBe(route === 'direct' ? 'direct' : 'relay');
    await until(() => Number(udpTraffic[0]) > results.native.length && Number(udpTraffic[1]) > results.wasm.length);
  }, 60_000);
}

it.skipIf(!binding)('switches a live peer between direct and relay from either side, a computer on the native engine with one on WASM', async () => {
  const net = await network();
  const wasm = await AgentNetSocket.open({ client: net.hostApi, userId: net.userId, lanDiscovery: false,
    stunServers: [net.udpServer], relayUdpServer: net.udpServer });
  cleanups.push(() => wasm.close());
  const native = await AgentNetSocket.open({ client: net.memberApi, userId: net.userId, lanDiscovery: false,
    stunServers: [net.udpServer], relayUdpServer: net.udpServer, native: { binding: binding! } });
  cleanups.push(() => native.close());
  expect(transportOf(native)).toBeInstanceOf(NativeTransport);
  await serveSessions(wasm, native, { wasm: 'w', native: 'n' });
  await until(() => native.supports(net.owner.deviceId) && wasm.supports(net.member.deviceId));
  expect(await native.connectSession(net.owner.deviceId)).toBe(true);
  await until(() => !!native.session(net.owner.deviceId));
  const echo = async (text: string) => expect(await native.session(net.owner.deviceId)!.request('test:echo', [text], { timeoutMs: 5_000 }))
    .toEqual({ ok: true, result: text });
  await native.session(net.owner.deviceId)!.open({ controllerName: 'native' }, 5_000);
  const paths = () => [native.peerSnapshot(net.owner.deviceId)?.path, wasm.peerSnapshot(net.member.deviceId)?.path];
  await until(() => paths().every(path => path === 'direct'));
  for (const [side, other] of [[native, wasm], [wasm, native]] as const) {
    const peer = side === native ? net.owner.deviceId : net.member.deviceId;
    side.setPeerPathPreference(peer, 'relay');
    await until(() => paths().every(path => path === 'relay'));
    await echo(`relayed by ${side === native ? 'native' : 'wasm'}`);
    const snapshot = side.peerSnapshot(peer);
    expect(snapshot).toMatchObject({ path: 'relay', pathPreference: 'relay' });
    await until(() => typeof side.peerSnapshot(peer)?.directRttMs === 'number' && typeof side.peerSnapshot(peer)?.relayRttMs === 'number');
    side.setPeerPathPreference(peer, 'direct');
    await until(() => paths().every(path => path === 'direct'));
    await echo(`direct again by ${side === native ? 'native' : 'wasm'}`);
    side.setPeerPathPreference(peer, 'auto');
    void other;
  }
}, 60_000);

it.skipIf(!binding)('keeps a computer on WASM when the native engine comes up with another identity', async () => {
  const net = await network();
  const fallbacks: string[] = [];
  const real = loadNodeNativeBinding(binding!), other = generateIdentity('b-native');
  const raw = (key: import('node:crypto').KeyObject) => key.export({ format: 'jwk' }).d!;
  const swapped: NodeNativeBinding = { ...real, create: (options, wakePort) => real.create(JSON.stringify({ ...JSON.parse(options),
    keys: { transport: raw(other.transportPrivateKey), signing: raw(other.signingPrivateKey) } }), wakePort) };
  const socket = await AgentNetSocket.open({ client: net.memberApi, userId: net.userId, lanDiscovery: false,
    native: { binding: swapped, onFallback: code => fallbacks.push(code) } });
  cleanups.push(() => socket.close());
  expect(fallbacks).toEqual(['AGENT_NET_NATIVE_IDENTITY_MISMATCH']);
  expect(transportOf(socket)).not.toBeInstanceOf(NativeTransport);
}, 30_000);

it('keeps a computer on WASM, and reachable, when the native module does not load', async () => {
  const net = await network();
  const fallbacks: string[] = [];
  const wasm = await AgentNetSocket.open({ client: net.hostApi, userId: net.userId, lanDiscovery: false, udp: false });
  cleanups.push(() => wasm.close());
  const socket = await AgentNetSocket.open({ client: net.memberApi, userId: net.userId, lanDiscovery: false, udp: false,
    native: { binding: path.join(tmpdir(), 'cindy-agent-net-missing', 'agent-net.node'), onFallback: code => fallbacks.push(code) } });
  cleanups.push(() => socket.close());
  expect(fallbacks).toEqual(['AGENT_NET_NATIVE_FAILED']);
  expect(transportOf(socket)).not.toBeInstanceOf(NativeTransport);
  await serveSessions(wasm, socket, { wasm: 'w', native: 'n' });
  await until(() => socket.supports(net.owner.deviceId));
  expect(await socket.connectSession(net.owner.deviceId)).toBe(true);
  await until(() => !!socket.session(net.owner.deviceId));
  await expect(socket.session(net.owner.deviceId)!.open({ controllerName: 'fallback' }, 5_000)).resolves.toEqual({ appVersion: 'a-wasm' });
  await expect(socket.session(net.owner.deviceId)!.request('test:echo', ['ok'], { timeoutMs: 5_000 })).resolves.toEqual({ ok: true, result: 'ok' });
}, 30_000);

for (const loads of [true, false]) {
  it.skipIf(loads && !binding)(`runs the Agent-Net worker on the ${loads ? 'native engine' : 'WASM core when the module does not load'} and reports it`, async () => {
    const net = await network();
    const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url)));
    const wasm = await AgentNetSocket.open({ client: net.hostApi, userId: net.userId, lanDiscovery: false, udp: false });
    cleanups.push(() => wasm.close());
    const fallbacks: string[] = [], logged: string[] = [];
    const worker = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
      client: net.memberApi, userId: net.userId, module, lanDiscovery: false,
      log: { info: line => logged.push(line), warn: line => logged.push(line) },
      native: { binding: loads ? binding! : path.join(tmpdir(), 'cindy-agent-net-missing', 'agent-net.node'), onFallback: code => fallbacks.push(code) } });
    cleanups.push(() => worker.close());
    expect(worker.engineInUse()).toBe(loads ? 'native' : 'wasm');
    expect(fallbacks).toEqual(loads ? [] : ['AGENT_NET_NATIVE_FAILED']);
    expect(logged.some(line => line.includes(loads ? 'runs on the native engine' : 'native engine unavailable (AGENT_NET_NATIVE_FAILED)'))).toBe(true);
    wasm.useSessions({ laneFor: () => 'normal', handlers: (peer) => ({
      onOpen: (id) => { wasm.session(peer)!.accept(id, { appVersion: 'a-wasm' }); },
      onRequest: (request) => { wasm.session(peer)!.respond(request.id, { ok: true, result: request.args[0] }); },
    }) });
    worker.useSessions({ laneFor: () => 'normal', handlers: () => ({}) });
    hello(wasm);
    hello(worker);
    await until(() => worker.supports(net.owner.deviceId));
    expect(await worker.connectSession(net.owner.deviceId)).toBe(true);
    await until(() => !!worker.session(net.owner.deviceId));
    await expect(worker.session(net.owner.deviceId)!.open({ controllerName: 'worker' }, 5_000)).resolves.toEqual({ appVersion: 'a-wasm' });
    await expect(worker.session(net.owner.deviceId)!.request('test:echo', ['through the worker'], { timeoutMs: 5_000 }))
      .resolves.toEqual({ ok: true, result: 'through the worker' });
  }, 30_000);
}

it.skipIf(!binding)('keeps the native module loaded after the only worker that loaded it ends', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-pin-'));
  cleanups.push(async () => {
    if (path.dirname(path.resolve(directory)) !== path.resolve(tmpdir())
      || !path.basename(directory).startsWith('cindy-agent-net-pin-')) throw new Error('UNSAFE_TEST_DIRECTORY');
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  });
  const copy = path.join(directory, 'agent-net.node');
  await copyFile(binding!, copy);
  const loaded = () => (process.report.getReport() as { sharedObjects: string[] }).sharedObjects
    .some(file => file.includes(path.basename(directory)));
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    const native = require(workerData);
    native.destroy(native.create(JSON.stringify({ seed: Buffer.alloc(32, 9).toString('base64url'), context: 'pin', deviceId: 'pin' }), 9));
    parentPort.postMessage('created');`, { eval: true, workerData: copy });
  await new Promise(resolve => worker.once('message', resolve));
  expect(loaded()).toBe(true);
  await worker.terminate();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(loaded()).toBe(true);
}, 30_000);
