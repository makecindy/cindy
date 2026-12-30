import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { createPrivateNetwork, generateIdentity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient } from '@cindy/device-link';
import { Endpoint } from '@cindy/agent-net-core/node';
import { expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AgentNetSocket, type AgentNetSocketOptions } from '../socket.js';

async function fixture(options: Partial<AgentNetSocketOptions> = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const identity = generateIdentity('guest-test');
  const { bootstrap } = createPrivateNetwork('test', identity);
  const streams: WebSocket[] = [];
  server.on('connection', peer => peer.send(JSON.stringify({
    type: 'hello', protocolVersion: 2, deviceId: identity.deviceId, devices: [], delegations: [],
  })));
  const client = new AgentNetClient(base, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
    createWebSocket(url, init) {
      const ws = new WebSocket(url, init);
      streams.push(ws);
      return ws;
    },
  });
  const module = await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/prebuilt/core.wasm', import.meta.url)));
  const open = () => AgentNetSocket.open({ scoped: true, udp: false, lanDiscovery: false, userId: 'test',
    bindAddress: '127.0.0.1', stunServers: [], client, module, ...options });
  const socket = await open();
  const link = new DeviceLinkClient({
    getToken: async () => 'test', getWsUrl: () => base.replace('http:', 'ws:'),
    getHello: () => ({ deviceName: 'test', platform: 'test', appVersion: '0', busy: false, remoteControlEnabled: false }),
    createWebSocket: async () => socket,
  });
  link.start();
  await link.waitUntilOnline(3000);
  return { socket, link, client, streams, server, async dispose() {
    link.stop();
    for (const ws of streams) ws.terminate();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

it('waits for the late handshake and each physical relay close, including the replaced stream', async () => {
  const f = await fixture();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const connect = f.client.transport.createWebSocket!;
  const original = f.streams[0]!;
  original.pause();
  f.client.transport.createWebSocket = async (...args) => { await pending; return connect(...args); };
  try {
    f.socket.replaceRelayConnection();
    await expect(f.link.stopAndConfirmDisconnected(25)).rejects.toThrow('DISCONNECT_TIMEOUT');
    const confirmed = f.link.stopAndConfirmDisconnected();
    const start = performance.now();
    await delay(Number(process.env.CINDY_TEST_DISCONNECT_DELAY_MS) || 1);
    process.stdout.write('relay close delay ms=' + (performance.now() - start).toFixed(3) + '\n');
    original.resume();
    await once(original, 'close');
    expect(await Promise.race([confirmed.then(() => 'closed'), turn('waiting')])).toBe('waiting');
    release();
    await confirmed;
    expect(f.streams.map(ws => ws.readyState)).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]);
  } finally { release(); original.resume(); await f.dispose(); }
});

it('rejects a fallback terminate exception even when the physical close later succeeds', async () => {
  const f = await fixture();
  const ws = f.streams[0]!;
  ws.pause();
  const physical = once(ws, 'close');
  const fault = vi.spyOn(ws, 'terminate').mockImplementationOnce(() => {
    ws.resume();
    throw new Error('terminate failed');
  });
  try {
    await expect(f.link.stopAndConfirmDisconnected(5000)).rejects.toThrow('DISCONNECT_UNVERIFIED');
    const [code] = await physical;
    expect(code).toBe(1000);
    expect(fault).toHaveBeenCalledOnce();
  } finally { fault.mockRestore(); ws.resume(); await f.dispose(); }
});

it('keeps normal close synchronous and refuses a failed endpoint close', async () => {
  const f = await fixture();
  const original = Endpoint.prototype.close;
  const fault = vi.spyOn(Endpoint.prototype, 'close').mockImplementationOnce(async function (this: Endpoint) {
    await original.call(this);
    throw new Error('endpoint close failed');
  });
  try {
    expect(f.socket.close()).toBeUndefined();
    await expect(f.link.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    expect(fault).toHaveBeenCalledOnce();
  } finally { fault.mockRestore(); await f.dispose(); }
});

it.each([{ udp: true }, { lanDiscovery: true }, { scoped: false }])('refuses an unverified transport %j', async options => {
  const f = await fixture(options);
  try { await expect(f.link.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED'); }
  finally { await f.dispose(); }
});

it('rejects a replacement client without an authenticated uplink receipt', async () => {
  const f = await fixture();
  try {
    const replacement = Object.create(f.client) as AgentNetClient;
    replacement.connect = () => f.client.connect();
    await f.socket.replaceClient(replacement);
    await expect(f.link.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
  } finally { await f.dispose(); }
});

it('retains a synchronous WebSocket close exception across a successful terminate', async () => {
  const f = await fixture();
  const ws = f.streams[0]!;
  const physical = once(ws, 'close');
  const fault = vi.spyOn(ws, 'close').mockImplementationOnce(() => { throw new Error('close failed'); });
  try {
    await expect(f.link.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
    await physical;
    expect(fault).toHaveBeenCalledOnce();
  } finally { fault.mockRestore(); await f.dispose(); }
});

it('confirms physical closure when shutdown cancels a handoff before its hello', async () => {
  const f = await fixture();
  try {
    const [old] = f.server.clients;
    f.server.removeAllListeners('connection');
    const opening = once(f.server, 'connection');
    old.send('{"type":"goaway","graceMs":3000}');
    await opening;
    expect(f.streams).toHaveLength(2);
    await f.link.stopAndConfirmDisconnected();
    expect(f.streams.map(ws => ws.readyState)).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]);
  } finally { await f.dispose(); }
});
