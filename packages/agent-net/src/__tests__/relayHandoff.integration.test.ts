import { afterEach, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { API, clusterOwner, createDelegation, createPrivateNetwork, createMemoryRelayCluster, generateIdentity, issueCertificate, publicBytes,
  startAgentNetRelay, verifyCertificate, verifyDelegation, type RelayHandle } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { PROTOCOL_VERSION } from '@cindy/device-link-protocol';
import { AgentNetWorkerSocket } from '../workerSocket.js';
import { AgentNetSocket } from '../portableSocket.js';
import type { TransportOptions } from '../types.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function beginStaggeredHandoff() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-handoff-'));
  cleanup.push(async () => {
    if (!path.resolve(dir).startsWith(path.join(tmpdir(), 'cindy-handoff-'))) throw new Error('UNSAFE_TEST_DIRECTORY');
    await rm(dir, { recursive: true, force: true });
  });
  const backend = createMemoryRelayCluster(), secret = randomBytes(32).toString('base64url');
  const networkId = 'account:handoff', subject = 'handoff';
  const root = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(root);
  const identities = [generateIdentity('first'), generateIdentity('second'), generateIdentity('third')];
  const certificates = identities.map(identity => issueCertificate(root, { networkId, subject, role: 'owner', identity }));
  const replicas: RelayHandle[] = [];
  cleanup.push(async () => { for (const replica of replicas.reverse()) await replica.close(); });
  const start = async (replicaId: string) => {
    const relay = await startAgentNetRelay({ mode: 'official', dataDir: path.join(dir, replicaId), mediaDir: path.join(dir, 'media'),
      cluster: { backend, secret, replicaId, drainMs: 0 }, udpPort: 0,
      enroll: async req => {
        const certificate = certificates[Number(req.headers['x-test-device'])];
        return { certificate, networkId, rootPublicKey, name: 'Test', deviceName: certificate.deviceId };
      } });
    replicas.push(relay);
    return relay;
  };
  const entry = await start('entry');
  for (const index of [0, 1, 2]) expect((await fetch(entry.url + API + '/enroll', {
    method: 'POST', headers: { 'x-test-device': String(index) }, body: '{}',
  })).status).toBe(200);
  let allowSecond!: () => void;
  const waitForSecond = new Promise<void>(resolve => { allowSecond = resolve; });
  const closed = vi.fn(), replaced = vi.fn();
  const open = async (index: number) => {
    const connections: WebSocket[] = [], packets: number[] = [], online: boolean[] = [];
    const client = new AgentNetClient(entry.url, identities[index], certificates[index], rootPublicKey, undefined, {
      async createWebSocket(url, options) {
        if (index === 1 && connections.length === 1) await waitForSecond;
        const ws = new WebSocket(url, options);
        connections.push(ws);
        return ws;
      },
    });
    let transport!: TransportOptions, relay!: NonNullable<TransportOptions['relay']>;
    const socket = await AgentNetSocket.openWithBindings({
      client, userId: subject, onRelayClosed: closed, onRelayReplaced: replaced,
      onDirectory(devices) { online.push(devices.find(view => view.certificate.deviceId === identities[1 - index].deviceId)?.online === true); },
      bindings: { verifyCertificate, verifyDelegation, async createTransport(options) {
        transport = options;
        relay = options.relay!;
        relay.uplink.onDatagram((_id, data) => packets.push(data[0]));
        return { id: identities[index].deviceId, dial: {}, async close() {}, async connect() { throw new Error('NO_DIRECT_PATH'); } };
      } },
    });
    cleanup.push(() => socket.close());
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: identities[index].deviceId, platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false,
    } }));
    return { client, socket, connections, online, packets, relay, transport, send: (n: number) => relay.uplink.send(identities[1 - index].deviceId, Uint8Array.of(n)) };
  };
  const first = await open(0), second = await open(1);
  cleanup.push(allowSecond);
  await vi.waitFor(() => expect([first.online.at(-1), second.online.at(-1)]).toEqual([true, true]));
  first.online.length = second.online.length = 0;
  const previousUdp = first.relay.udpCredentials!();
  expect(previousUdp).toBeTruthy();
  const exchange = async (seq: number) => {
    first.send(seq); second.send(seq);
    await vi.waitFor(() => expect([first.packets.at(-1), second.packets.at(-1)]).toEqual([seq, seq]));
    expect(first.socket.relayConnected() && second.socket.relayConnected()).toBe(true);
  };
  await exchange(1);
  const nextId = Array.from({ length: 128 }, (_, i) => 'next-' + i).find(id =>
    clusterOwner(networkId, [...backend.members(), { id, url: entry.url }])?.id === id)!;
  await start(nextId);
  await vi.waitFor(() => expect(first.relay.udpCredentials!()).toBeNull());
  expect(first.connections.map(ws => ws.readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
  expect(second.connections).toHaveLength(1);
  await exchange(2);
  return { first, second, allowSecond, exchange, previousUdp, closed, replaced, third: identities[2] };
}

it('drops a revoked direct peer while the candidate is pending without losing a migrated peer', async () => {
  const { first, second, third } = await beginStaggeredHandoff();
  const remoteId = Buffer.from(third.transportKey, 'base64url').toString('hex');
  const close = vi.fn();
  expect(second.transport.admit(remoteId)).toBe(true);
  second.transport.onIncoming({ remoteId, close, send() {}, onData() {}, onClose() {}, path: () => 'direct' });
  expect(second.socket.pathTo(third.deviceId)).toBe('direct');
  const retired = once(first.connections[0], 'close');
  first.connections[0].close();
  await retired;
  await first.client.request('DELETE', '/devices/' + third.deviceId);
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith({ drain: false }));
  expect(second.transport.admit(remoteId)).toBe(false);
  expect(second.socket.certificateFor(third.deviceId)).toBeUndefined();
  expect(second.connections).toHaveLength(1);
  expect(second.connections[0].readyState).toBe(WebSocket.OPEN);
  expect(second.online.at(-1)).toBe(true);
});

it('keeps both directions live while one device is delayed between relay owners', async () => {
  const { first, second, allowSecond, exchange, previousUdp, closed, replaced } = await beginStaggeredHandoff();
  allowSecond();
  await vi.waitFor(() => expect(second.connections[1]?.readyState).toBe(WebSocket.OPEN));
  await exchange(3);
  await vi.waitFor(() => expect([first.connections[0].readyState, second.connections[0].readyState])
    .toEqual([WebSocket.CLOSED, WebSocket.CLOSED]), { timeout: 4_000 });
  await exchange(4);
  for (const side of [first, second]) {
    expect(side.packets).toEqual([1, 2, 3, 4]);
    expect(side.online.length).toBeGreaterThan(0);
    expect(side.online.every(Boolean)).toBe(true);
    expect(side.connections).toHaveLength(2);
  }
  expect(first.relay.udpCredentials!()).toBeTruthy();
  expect(first.relay.udpCredentials!()?.session).not.toEqual(previousUdp?.session);
  expect(closed).not.toHaveBeenCalled();
  expect(replaced).not.toHaveBeenCalled();
});

it.each(['current', 'retiring', 'expired'] as const)('reports provider guest refusal once in the real worker from %s relay', async source => {
  const owner = generateIdentity('owner'), guest = generateIdentity('guest');
  const { bootstrap } = createPrivateNetwork('Scoped handoff', owner);
  const delegation = createDelegation(owner, bootstrap.ownerCertificate, { guest, kind: 'provider-share', resourceId: 'share',
    scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 } });
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  cleanup.push(async () => {
    for (const ws of relay.clients) ws.terminate();
    await new Promise<void>(resolve => relay.close(() => resolve()));
  });
  const peers: WebSocket[] = [], requests: unknown[] = [];
  relay.on('connection', (ws, req) => {
    peers.push(ws);
    requests.push([req.url, req.headers['x-agent-net-relay-goaway'], req.headers['x-agent-net-relay-handoff']]);
    ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, deviceId: 'guest:' + delegation.id,
      devices: [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: true, capabilities: [] }],
      delegations: [delegation] }));
  });
  const client = new AgentNetClient('http://127.0.0.1:' + (relay.address() as AddressInfo).port, guest, bootstrap.ownerCertificate,
    bootstrap.rootPublicKey, delegation);
  const onRelayClosed = vi.fn(), onRelayReplaced = vi.fn(), onDirectory = vi.fn();
  const socket = await AgentNetWorkerSocket.open({ workerFile: new URL('../../dist/node-worker.mjs', import.meta.url),
    client, userId: 'guest-account', scoped: true, udp: false, lanDiscovery: false, onRelayClosed, onRelayReplaced, onDirectory,
    module: await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/prebuilt/core.wasm', import.meta.url))) });
  cleanup.push(() => socket.terminate());
  socket.setDuplicateIdentityCooldown(true);
  onDirectory.mockClear();
  peers[0].send('{"type":"goaway","graceMs":3000}');
  await vi.waitFor(() => expect(onDirectory).toHaveBeenCalled());
  expect(requests).toEqual([[API + '/guest/ws', '1', undefined], [API + '/guest/ws', '1', '1']]);
  if (source === 'current') {
    const retired = once(peers[0], 'close');
    peers[0].close(4409, 'replaced');
    await retired;
    expect(socket.relayConnected()).toBe(true);
  }
  const code = source === 'expired' ? 4408 : 4410;
  const reason = source === 'expired' ? 'access unavailable' : 'access revoked';
  const closed = once(socket, 'close');
  peers[source === 'current' ? 1 : 0].close(code, reason);
  await closed;
  await vi.waitFor(() => expect(peers.map(ws => ws.readyState)).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]));
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(code, reason, undefined, { id: delegation.id, expiresAt: delegation.expiresAt });
  expect(onRelayReplaced).not.toHaveBeenCalled();
  expect(peers).toHaveLength(2);
});
