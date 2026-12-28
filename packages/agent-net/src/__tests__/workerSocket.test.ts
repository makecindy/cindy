import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { Delegation } from '@cindy/agent-net-protocol';
import { AgentNetWorkerSocket, workerClient } from '../workerSocket.js';

const fakeWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'ws-event' && m.event === 'open') parentPort.postMessage({ type: 'relay-connected', id: m.id });
  if (m.type !== 'init') return;
  parentPort.postMessage({ type: 'ready' });
  parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
});
`));

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

it('sends static routes without the local hasRoute callback when opening a worker', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
import assert from 'node:assert/strict';
parentPort.once('message', ({ options }) => {
  assert.deepEqual(options.routes, ['100.64.0.0/10']);
  assert.equal('hasRoute' in options, false);
  parentPort.postMessage({ type: 'ready' });
});
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const options = { workerFile, client, userId: 'unit-user', routes: ['100.64.0.0/10'], hasRoute: () => true };
  // @ts-expect-error Only in-process sockets accept hasRoute, but untyped callers can still pass it.
  const socket = await AgentNetWorkerSocket.open(options);
  socket.terminate();
});

it('discards a still-CONNECTING network socket without an uncaught error when closed mid-open (#10270)', async () => {
  const held: net.Socket[] = [];
  const server = net.createServer((socket) => { held.push(socket); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => { for (const socket of held) socket.destroy(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

  let release!: (ws: WebSocket) => void;
  let opened!: Promise<AgentNetWorkerSocket>;
  const requested = new Promise<void>((resolve) => {
    const client = {
      base, path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
      identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
      transport: {
        ownerPinnedHttp: false,
        createWebSocket: () => { resolve(); return new Promise<WebSocket>((done) => { release = done; }); },
      },
    } as unknown as AgentNetClient;
    opened = AgentNetWorkerSocket.open({ workerFile: fakeWorker, client } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  });
  const socket = await opened;
  await requested;

  socket.terminate();
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
  cleanup.push(() => ws.terminate());
  release(ws);

  await new Promise<void>((resolve) => { ws.on('close', () => resolve()); });
  expect(ws.readyState).toBe(WebSocket.CLOSED);
});

async function openAgainstRelay(options: { autoPong: boolean; keepalive?: { intervalMs: number; timeoutMs: number }; networkChangeProbeMs?: number; relayStuckMs?: number; workerFile?: URL;
  onAccepted?: (server: WebSocket) => void; grant?: Pick<Delegation, 'id' | 'expiresAt'>; onRelayClosed?: Parameters<typeof AgentNetWorkerSocket.open>[0]['onRelayClosed'] }) {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: options.autoPong });
  await once(relay, 'listening');
  if (options.onAccepted) relay.once('connection', options.onAccepted);
  const accepted = once(relay, 'connection') as Promise<[WebSocket]>;
  const base = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
  const client = {
    base, path: (value: string) => value, delegation: options.grant, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: (url: string, opts: WebSocket.ClientOptions) => new WebSocket(url, opts) },
  } as unknown as AgentNetClient;
  const warnings: string[] = [];
  const infos: string[] = [];
  const socket = await AgentNetWorkerSocket.open({
    workerFile: options.workerFile ?? fakeWorker, client, userId: 'unit-user', onRelayClosed: options.onRelayClosed,
    log: { info: (line: string) => { infos.push(line); }, warn: (line: string) => { warnings.push(line); } },
    uplinkKeepalive: options.keepalive ?? { intervalMs: 10, timeoutMs: 50 },
    ...(options.networkChangeProbeMs ? { networkChangeProbeMs: options.networkChangeProbeMs } : {}),
    ...(options.relayStuckMs ? { relayStuckMs: options.relayStuckMs } : {}),
  } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  cleanup.push(() => { socket.terminate(); for (const peer of relay.clients) peer.terminate(); relay.close(); });
  const [server] = await accepted;
  return { server, warnings, infos, socket, relay, client };
}

it.each(['access unavailable', 'PRIVATE_TOKEN user@example.test'])('reports only a fixed relay close category (%s)', async reason => {
  const { server, infos, socket } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 10_000, timeoutMs: 10_000 } });
  const closed = once(socket, 'relay-closed');
  server.close(4410, reason);
  const category = reason === 'access unavailable' ? reason : 'other';
  expect(await closed).toEqual([4410, category]);
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toEqual({ closeCode: 4410, localReason: null, serverReason: null, onlineForMs: expect.any(Number), agoMs: expect.any(Number) }));
  expect(infos).toContain(`agent-net relay connection closed code=4410 reason=${category}`);
  expect(JSON.stringify(infos)).not.toContain('PRIVATE_TOKEN');
});

it.each([
  [1012, 'network moved', 'network moved'],
  [1012, 'replica leaving', 'replica leaving'],
  [1012, 'service restart', 'service restart'],
  [1001, 'heartbeat timeout', 'heartbeat timeout'],
  [1012, 'PRIVATE_TOKEN user@example.test', null],
])('reports a relay-side drop with a fixed server reason: %d %s', async (code, reason, serverReason) => {
  const { server, socket } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 10_000, timeoutMs: 10_000 } });
  server.close(code, reason);
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toEqual({ closeCode: code, localReason: null, serverReason, onlineForMs: expect.any(Number), agoMs: expect.any(Number) }));
});

it('keeps an abrupt remote disconnect apart from drops this device started', async () => {
  const { server, socket } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 10_000, timeoutMs: 10_000 } });
  server.terminate();
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 1006, localReason: null, serverReason: null }));
});

const redialWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let url;
const open = id => parentPort.postMessage({ type: 'ws-open', id, url, headers: {} });
parentPort.on('message', (m) => {
  if (m.type === 'init') { url = m.client.base.replace(/^http/, 'ws') + '/ws'; parentPort.postMessage({ type: 'ready' }); open(1); }
  if (m.type === 'ws-event' && m.id === 1 && m.event === 'open') parentPort.postMessage({ type: 'relay-connected', id: 1 });
  if (m.type === 'ws-event' && m.id === 1 && m.event === 'close') open(2);
  if (m.type === 'frame') parentPort.postMessage(JSON.parse(m.frame));
});
`));

it('keeps the last drop when a redial is upgraded but never finishes its handshake', async () => {
  const { server, socket, relay } = await openAgainstRelay({ autoPong: true, workerFile: redialWorker, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 } });
  await vi.waitFor(() => expect(socket.relayEstablished()).toBe(true));
  const redialed = once(relay, 'connection') as Promise<[WebSocket]>;
  server.close(4409, 'replaced');
  const [candidate] = await redialed;
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(socket.relayEstablished()).toBe(false);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null });
  const closed = once(candidate, 'close');
  socket.send(JSON.stringify({ type: 'ws-close', id: 2 }));
  await closed;
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(false));
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null });
  socket.send(JSON.stringify({ type: 'relay-connected', id: 2 }));
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject({ closeCode: null, localReason: 'local-restart' }));
});

async function openWithUplinks() {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') parentPort.postMessage({ type: 'ready' });
  if (m.type === 'frame') parentPort.postMessage(JSON.parse(m.frame));
});
`));
  const uplinks: Array<EventEmitter & { readyState: number }> = [];
  let opened = 0;
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => {
      const uplink = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN as number, bufferedAmount: 0,
        ping: vi.fn(), send: vi.fn(), terminate: vi.fn(), close: vi.fn() });
      uplinks.push(uplink); setImmediate(() => { uplink.emit('open'); opened++; }); return uplink as unknown as WebSocket;
    } },
  } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 } });
  cleanup.push(() => socket.terminate());
  const post = (value: unknown) => socket.send(JSON.stringify(value));
  const dial = async (id: number) => {
    const next = opened + 1;
    post({ type: 'ws-open', id, url: 'ws://relay.invalid/ws', headers: {} });
    await vi.waitFor(() => expect(opened).toBe(next));
  };
  const close = (index: number, code: number) => {
    uplinks[index].readyState = WebSocket.CLOSED;
    uplinks[index].emit('close', code, Buffer.alloc(0));
  };
  const confirm = async (id: number) => {
    post({ type: 'relay-connected', id });
    const seen = once(socket, 'message');
    post({ type: 'frame-in', frame: '{}' });
    await seen;
  };
  return { socket, post, dial, close, confirm };
}

it('does not let a renewed connection closing late replace the drop of its successor', async () => {
  const { socket, post, dial, close, confirm } = await openWithUplinks();
  await dial(1);
  await confirm(1);
  post({ type: 'ws-close', id: 1, code: 1000 });
  await vi.waitFor(() => expect(socket.relayEstablished()).toBe(false));
  await dial(2);
  await confirm(2);
  await confirm(1);
  expect(socket.relayEstablished()).toBe(true);
  close(1, 4409);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null });
  close(0, 1000);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null });
});

it('keeps the drop of a connection confirmed after it and a later unconfirmed dial closed', async () => {
  const { socket, dial, close, confirm } = await openWithUplinks();
  await dial(1);
  await dial(2);
  close(0, 4409);
  close(1, 1006);
  expect(socket.lastRelayDrop()).toBeNull();
  await confirm(1);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 4409, localReason: null });
});

it('keeps a drop that happened before the worker became ready', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message.type === 'init') parentPort.postMessage({ type: 'ws-open', id: 1, url: message.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  if (message.type === 'ws-event' && message.event === 'open') {
    parentPort.postMessage({ type: 'relay-connected', id: 1 });
    parentPort.postMessage({ type: 'ws-send', id: 1, data: 'opened' });
  }
  if (message.type === 'ws-event' && message.event === 'close') parentPort.postMessage({ type: 'ready' });
});
`));
  const { socket } = await openAgainstRelay({ autoPong: true, workerFile, onAccepted: server => {
    server.once('message', () => server.close(1012, 'network moved'));
  }, keepalive: { intervalMs: 10_000, timeoutMs: 10_000 } });
  expect(socket.relayConnected()).toBe(false);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: 1012, localReason: null, serverReason: 'network moved' });
});

it('reports an initial relay refusal through the callback before the worker becomes ready', async () => {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  cleanup.push(() => { for (const peer of relay.clients) peer.terminate(); relay.close(); });
  await once(relay, 'listening');
  relay.once('connection', server => server.close(4410, 'access unavailable'));
  const base = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
  const client = { base, path: (value: string) => value, identity: { deviceId: 'unit-device' }, transport: {
    createWebSocket: (url: string, options: WebSocket.ClientOptions) => new WebSocket(url, options),
  } } as unknown as AgentNetClient;
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message.type === 'init') parentPort.postMessage({ type: 'ws-open', id: 1, url: message.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  if (message.type === 'ws-event' && message.event === 'close') parentPort.postMessage({ type: 'failed', code: 'AGENT_NET_CLOSED_' + message.value });
});
`));
  const onRelayClosed = vi.fn();
  const opened = AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', onRelayClosed });
  await expect(opened).rejects.toThrow('AGENT_NET_CLOSED_4410');
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4410, 'access unavailable', undefined, undefined);
});

it.each(['AGENT_NET_HANDSHAKE_TIMEOUT', 'AGENT_NET_UPGRADE_401', 'AGENT_NET_UPGRADE_503'])(
  'preserves the worker open failure without a relay close (%s)', async code => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.once('message', () => parentPort.postMessage({ type: 'failed', code: ${JSON.stringify(code)} }));
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const onRelayClosed = vi.fn();
  await expect(AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', onRelayClosed })).rejects.toThrow(code);
  expect(onRelayClosed).not.toHaveBeenCalled();
});

it.each([false, true])('keeps local renewal closes out and correlates candidate refusals (after timeout=%s)', async late => {
  const old = { id: 'same-grant', expiresAt: 1000 }, next = { ...old, expiresAt: 2000 };
  const onRelayClosed = vi.fn();
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let initial, renewal;
const open = (id, value) => parentPort.postMessage({ type: 'ws-open', id, url: value.base.replace(/^http/, 'ws') + '/ws', headers: {}, grant: value.delegation });
parentPort.on('message', message => {
  if (message.type === 'init') { initial = message.client; parentPort.postMessage({ type: 'ready' }); open(1, initial); }
  if (message.type === 'renew') { renewal = message; parentPort.postMessage({ type: 'ws-close', id: 1 }); if (!${late}) open(2, renewal.client); }
  if (message.type === 'network-changed' && ${late} && renewal) open(2, renewal.client);
  if (message.type === 'ws-event' && message.id === 2 && message.event === 'close') parentPort.postMessage({ type: 'renewed', id: renewal.id, code: 'AGENT_NET_CLOSED_' + message.value });
});
`));
  const f = await openAgainstRelay({ autoPong: true, workerFile, grant: old, onRelayClosed,
    keepalive: { intervalMs: 60_000, timeoutMs: 60_000 } });
  try {
    if (late) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const oldClosed = once(f.server, 'close'), connected = once(f.relay, 'connection');
    const renewal = f.socket.replaceClient({ ...f.client, delegation: next } as unknown as AgentNetClient);
    const rejected = expect(renewal).rejects.toThrow(late ? 'AGENT_NET_RENEW_TIMEOUT' : 'AGENT_NET_CLOSED_4410');
    await oldClosed;
    expect(onRelayClosed).not.toHaveBeenCalled();
    if (late) { await vi.advanceTimersByTimeAsync(15_000); await rejected; f.socket.networkChanged(); }
    const [candidate] = await connected as [WebSocket];
    const closed = once(f.socket, 'relay-closed');
    candidate.close(4410, 'access unavailable');
    await closed;
    if (!late) await rejected;
    expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4410, 'access unavailable', undefined, next);
    expect(f.infos.filter(line => line.includes('connection closed'))).toEqual(['agent-net relay connection closed code=4410 reason=access unavailable']);
  } finally { vi.useRealTimers(); }
});

it('drops a relay connection whose pings are never answered, so the worker reconnects it (2026-11-13)', async () => {
  const { server, warnings, socket } = await openAgainstRelay({ autoPong: false });
  await new Promise<void>((resolve) => { server.on('close', () => resolve()); });
  expect(warnings).toEqual([expect.stringMatching(/^agent-net relay connection is not answering \(no pong for \d+ms, \d+ bytes waiting to be sent\); reconnecting$/)]);
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject({ closeCode: null, localReason: 'heartbeat-lost' }));
});

it('logs only a local relay close reason received from the worker', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (message) => {
  if (message.type !== 'init') return;
  parentPort.postMessage({ type: 'ready' });
  setImmediate(() => {
    parentPort.postMessage({ type: 'relay-closed', code: 1008, serverReason: 'LOCAL_REFUSED_FRAME' });
    parentPort.postMessage({ type: 'relay-closed', code: 1008, serverReason: 'invalid control', localReason: 'LOCAL_REFUSED_FRAME' });
  });
});
`));
  const warnings: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user',
    log: { info: () => undefined, warn: (line) => { warnings.push(line); } } });
  cleanup.push(() => socket.terminate());
  await vi.waitFor(() => expect(warnings).toEqual([
    'agent-net relay connection was ended by this device (LOCAL_REFUSED_FRAME); reconnecting',
  ]));
});

it('tells a worker whose relay reconnect is stuck to start over (2026-11-25)', async () => {
  const stuckWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let url, id = 0;
parentPort.on('message', (m) => {
  if (m.type === 'init') { url = m.client.base.replace(/^http/, 'ws') + '/ws'; parentPort.postMessage({ type: 'ready' }); }
  if (m.type === 'init' || m.type === 'relay-restart') parentPort.postMessage({ type: 'ws-open', id: ++id, url, headers: {} });
});
`));
  const { server, socket, warnings, relay } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    relayStuckMs: 100, workerFile: stuckWorker });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  // real-wait: only time past relayStuckMs (100 ms) on a real open connection shows the watchdog stays quiet; Main's timers run in real time here.
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(warnings).toEqual([]);
  const reconnected = once(relay, 'connection');
  const droppedAt = performance.now();
  server.close();
  await reconnected;
  expect(performance.now() - droppedAt).toBeGreaterThanOrEqual(100);
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(warnings).toEqual([expect.stringMatching(/^agent-net relay connection is down and no reconnect was attempted for \d+s; restarting it$/)]);
});

it('reports whether its relay connection is open, and when that changes', async () => {
  const { server, socket } = await openAgainstRelay({ autoPong: true, networkChangeProbeMs: 50, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 } });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  await vi.waitFor(() => expect(socket.relayRttMs()).toEqual(expect.any(Number)));
  const ping = once(server, 'ping');
  socket.relayStalled();
  await ping;
  await new Promise(resolve => setTimeout(resolve, 75));
  expect(socket.relayConnected()).toBe(true);
  const changes: boolean[] = [];
  socket.on('relay', (up: boolean) => { changes.push(up); });
  server.close();
  await vi.waitFor(() => expect(changes).toEqual([false]));
  expect(socket.relayConnected()).toBe(false);
  expect(socket.relayRttMs()).toBeNull();
});

const relayRouteWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
    parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  }
  if (m.type === 'frame') {
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
    parentPort.postMessage({ type: 'status', queued: 0, known: [], peers: [], relayRoute: JSON.parse(m.frame) });
  }
});
`));

it('reports whether relayed datagrams go over the relay UDP port or the WebSocket, with that path\'s round trip (2026-11-18)', async () => {
  const { server, socket, infos } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 }, workerFile: relayRouteWorker });
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'websocket', rttMs: expect.any(Number) }));
  const changes: string[] = [];
  socket.on('relay-route', (via: string) => { changes.push(via); });
  socket.send(JSON.stringify({ via: 'udp', rttMs: 7 }));
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'udp', rttMs: 7 }));
  socket.send(JSON.stringify({ via: 'udp', rttMs: 9 }));
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'udp', rttMs: 9 }));
  socket.send(JSON.stringify({ via: 'websocket', rttMs: null }));
  await vi.waitFor(() => expect(socket.relayRoute()?.via).toBe('websocket'));
  expect(socket.relayRoute()!.rttMs).toBe(socket.relayRttMs());
  expect(changes).toEqual(['udp', 'websocket']);
  expect(infos.filter((line) => line.startsWith('agent-net relayed datagrams'))).toEqual([
    'agent-net relayed datagrams now go over the relay UDP port',
    'agent-net relayed datagrams now go over the relay WebSocket',
  ]);
  server.close();
  await vi.waitFor(() => expect(socket.relayRoute()).toBeNull());
});

it('reports a LAN handshake while the cached directory marks the peer offline', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (message) => {
  if (message.type !== 'init') return;
  const deviceId = 'lan-peer';
  parentPort.postMessage({ type: 'directory', directory: [{ certificate: { deviceId } }], cached: true });
  parentPort.postMessage({ type: 'status', queued: 0, known: [deviceId],
    peers: [[deviceId, { available: false, path: null, rttMs: null, dialing: true }]] });
  parentPort.postMessage({ type: 'ready' });
});
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user' });
  cleanup.push(() => socket.terminate());
  expect(socket.peerRoutes()).toEqual([{ deviceId: 'lan-peer', path: 'connecting', rttMs: null }]);
});

it('passes the peer relay leg from the worker status to peerRoutes and announces the change', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
const deviceId = 'relayed-peer';
const status = (extra) => parentPort.postMessage({ type: 'status', queued: 0, known: [deviceId],
  peers: [[deviceId, { available: true, path: 'relay', rttMs: 220, dialing: false, ...extra }]] });
parentPort.on('message', (message) => {
  if (message.type === 'frame') { status(JSON.parse(message.frame)); return; }
  if (message.type !== 'init') return;
  parentPort.postMessage({ type: 'directory', directory: [{ certificate: { deviceId } }], cached: true });
  status({});
  parentPort.postMessage({ type: 'ready' });
});
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user' });
  cleanup.push(() => socket.terminate());
  let changed = 0;
  socket.on('peer-routes-changed', () => { changed++; });
  expect(socket.peerRoutes()).toEqual([{ deviceId: 'relayed-peer', path: 'relay', rttMs: 220 }]);
  socket.send(JSON.stringify({ peerRelayVia: 'udp' }));
  await vi.waitFor(() => expect(socket.peerRoutes()).toEqual([{ deviceId: 'relayed-peer', path: 'relay', rttMs: 220, peerRelayVia: 'udp' }]));
  expect(changed).toBe(1);
});

it.each(['networkChanged', 'relayStalled'] as const)('probes a silent relay after %s before the keepalive would', async trigger => {
  const { server, warnings, socket } = await openAgainstRelay({ autoPong: false, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 }, networkChangeProbeMs: 30 });
  const closed = new Promise<void>((resolve) => { server.on('close', () => resolve()); });
  await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  socket[trigger]();
  socket[trigger]();
  await closed;
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject({ closeCode: null, localReason: 'network-probe', serverReason: null }));
  expect(warnings).toEqual([expect.stringContaining('relay connection did not answer')]);
});

const datagramWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'ws-event' && m.event === 'open') parentPort.postMessage({ type: 'relay-connected', id: m.id });
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
    parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  }
  if (m.type === 'frame') {
    const { tag, count, size } = JSON.parse(m.frame);
    for (let i = 0; i < count; i++) { const data = new Uint8Array(size); data[0] = tag; parentPort.postMessage({ type: 'ws-send', id: 1, data }); }
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
  }
});
`));

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

it('stops queueing datagrams behind a relay connection that no longer moves, and resumes once it does (2026-11-13)', async () => {
  const tags = new Map<number, number>();
  const pending: Array<() => void> = [];
  let paused = false;
  const uplink = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send(data: Uint8Array, _options: unknown, done: () => void) {
      const packet = Buffer.from(data);
      this.bufferedAmount += packet.length;
      const flush = () => {
        this.bufferedAmount -= packet.length;
        tags.set(packet[0], (tags.get(packet[0]) ?? 0) + 1);
        done();
      };
      if (paused) pending.push(flush); else flush();
    },
    terminate() { this.readyState = WebSocket.CLOSED; uplink.emit('close', 1006); },
  });
  const connected = once(uplink, 'open');
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { setImmediate(() => uplink.emit('open')); return uplink; } },
  } as unknown as AgentNetClient;
  const warnings: string[] = [];
  const infos: string[] = [];
  const socket = await AgentNetWorkerSocket.open({
    workerFile: datagramWorker, client, userId: 'unit-user', uplinkMaxQueueDelayMs: 30,
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    log: { info: (line: string) => { infos.push(line); }, warn: (line: string) => { warnings.push(line); } },
  } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  cleanup.push(() => socket.terminate());
  await connected;
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());
  const emit = async (tag: number, count: number, size: number) => {
    socket.send(JSON.stringify({ tag, count, size }));
    while (socket.bufferedAmount > 0) await tick();
  };

  for (let i = 0; i < 3; i++) { await emit(0, 4, 1024); now += 25; }
  paused = true;
  await emit(1, 1, 64 * 1024);
  expect(pending).toHaveLength(1);
  expect(uplink.bufferedAmount).toBe(64 * 1024);
  expect(uplink.bufferedAmount).toBeLessThan(512 * 1024);
  now += 31;
  await emit(2, 8, 1024);
  expect(pending).toHaveLength(1);
  expect(uplink.bufferedAmount).toBe(64 * 1024);
  paused = false;
  for (const flush of pending.splice(0)) flush();
  await emit(3, 1, 1024);

  expect(tags.get(0)).toBe(12);
  expect(tags.get(1)).toBe(1);
  expect(tags.has(2)).toBe(false);
  expect(tags.get(3)).toBe(1);
  expect(warnings).toEqual(['agent-net relay send queue has not moved for 31ms (65536 bytes waiting); dropping new datagrams until it does, the transport resends them']);
  expect(infos.filter(line => line.includes('send queue moving again'))).toEqual([
    'agent-net relay send queue moving again; dropped 8 datagrams (8 KiB, 0 bytes still waiting)',
  ]);
});

it('keeps a relay connection that answers pings past the silence budget', async () => {
  const { server, warnings } = await openAgainstRelay({ autoPong: true });
  await new Promise<void>((resolve) => { let pings = 0; server.on('ping', () => { if (++pings === 8) resolve(); }); });
  expect(server.readyState).toBe(WebSocket.OPEN);
  expect(warnings).toEqual([]);
});

it('logs when a connected peer moves between the relay and a direct path (2026-11-21)', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') { parentPort.postMessage({ type: 'ready' }); return; }
  if (m.type !== 'frame') return;
  for (const message of JSON.parse(m.frame)) parentPort.postMessage(message);
  parentPort.postMessage({ type: 'ack', bytes: m.bytes });
});
`));
  const infos: string[] = [];
  const rebounds: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', pathMoveLogIntervalMs: 40,
    onUdpRebound: (reason) => { rebounds.push(reason); },
    log: { info: (line: string) => { infos.push(line); }, warn: () => undefined } });
  cleanup.push(() => socket.terminate());
  const status = (path: 'direct' | 'relay' | null, other: 'relay' | null = null) => ({ type: 'status', queued: 0, known: ['peer-a', 'peer-b'], peers: [
    ['peer-a', { available: path !== null, path, rttMs: 1, dialing: false }], ['peer-b', { available: other !== null, path: other, rttMs: null, dialing: false }]] });
  const post = async (...messages: unknown[]) => { socket.send(JSON.stringify(messages)); while (socket.bufferedAmount > 0) await new Promise((resolve) => setImmediate(resolve)); };
  const lines = () => infos.filter((line) => line.startsWith('agent-net peer'));

  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());

  await post(status(null));
  await post({ type: 'path', id: 'peer-a', path: 'relay' }, status('relay'));
  expect(lines()).toEqual(['agent-net peer peer-a connected via relay']);
  await post(status('direct'));
  expect(lines()).toEqual(['agent-net peer peer-a connected via relay', 'agent-net peer peer-a moved from relay to direct']);
  now += 39;
  await post(status('relay'), status('direct'), status('relay'));
  expect(lines()).toHaveLength(2);
  now += 1;
  await post(status('relay'));
  expect(lines().slice(2)).toEqual(['agent-net peer peer-a moved from direct to relay (3 moves seen in the last 0s)']);
  now += 39;
  await post(status('direct'), status('relay'));
  expect(lines()).toHaveLength(3);
  now += 1;
  await post(status('relay'), status('relay'));
  expect(lines().slice(3)).toEqual(['agent-net peer peer-a back on relay (2 moves seen in the last 0s)']);
  now += 1;
  await post(status('direct'));
  await post({ type: 'path', id: 'peer-a', path: null }, status(null));
  expect(lines().slice(4)).toEqual(['agent-net peer peer-a disconnected (1 move seen since the last path log)']);
  await post({ type: 'udp-rebound', reason: 'udp-blackhole' }, { type: 'udp-rebound', reason: 'bogus' });
  expect(infos).toContain('agent-net rebound UDP socket (reason=udp-blackhole)');
  expect(infos).toContain('agent-net rebound UDP socket (reason=unknown)');
  expect(rebounds).toEqual(['udp-blackhole']);
});

it('logs each computer dial with its reason and limit, and never sends the dial callbacks to the worker', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
import assert from 'node:assert/strict';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    assert.equal('onPeerDial' in m.options, false);
    assert.equal('onPeerDialSlow' in m.options, false);
    parentPort.postMessage({ type: 'ready' });
    return;
  }
  if (m.type !== 'frame') return;
  for (const message of JSON.parse(m.frame)) parentPort.postMessage(message);
  parentPort.postMessage({ type: 'ack', bytes: m.bytes });
});
`));
  const infos: string[] = [], warnings: string[] = [], attempts: Array<number | null> = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user',
    onPeerDial: (_id, report) => { attempts.push(report.attempt); }, onPeerDialSlow: () => undefined,
    log: { info: (line: string) => { infos.push(line); }, warn: (line: string) => { warnings.push(line); } } });
  cleanup.push(() => socket.terminate());
  const failed = { outcome: 'failed', route: 'relay', attempt: 1, reason: 'NATIVE_CONNECT_TIMEOUT', elapsedMs: 20_004, timeoutMs: 20_000,
    timeoutBasis: 'relay-rtt', rttMs: 5_000, lanTried: true, listedOnline: true, relayConnected: true };
  const dial = (report: object) => ({ type: 'peer-dial', id: 'peer-a', report });
  socket.send(JSON.stringify([
    dial(failed), ...[6, 10, 11].map((attempt) => dial({ ...failed, attempt })),
    dial({ ...failed, outcome: 'connected', attempt: null, reason: null, elapsedMs: 900, timeoutBasis: 'default', rttMs: null, lanTried: false }),
  ]));
  while (socket.bufferedAmount > 0) await new Promise((resolve) => setImmediate(resolve));

  expect(attempts).toEqual([1, 6, 10, 11, null]);
  const relayDial = 'reason=NATIVE_CONNECT_TIMEOUT waited=20004ms limit=20000ms basis=relay-rtt rtt=5000ms route=relay lan=failed listed=online relay=up';
  expect(warnings).toEqual([1, 10].map((attempt) => `agent-net dial peer=peer-a outcome=failed attempt=${attempt} ${relayDial}`));
  expect(infos.filter((line) => line.startsWith('agent-net dial'))).toEqual([
    'agent-net dial peer=peer-a outcome=connected waited=900ms limit=20000ms basis=default rtt=unknown route=relay listed=online relay=up',
  ]);
});

it('forwards bindPort, setStunServers, and worker log lines across the worker boundary', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'init-port:' + m.options.bindPort });
    parentPort.postMessage({ type: 'ready' });
  }
  if (m.type === 'set-stun-servers') {
    parentPort.postMessage({ type: 'log', level: 'warn', message: 'stuns:' + m.servers.join(',') });
  }
});
`));
  const infos: string[] = [];
  const warnings: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({
    workerFile, client, userId: 'unit-user', bindPort: 41641,
    log: { info: (line) => { infos.push(line); }, warn: (line) => { warnings.push(line); } },
  });
  cleanup.push(() => socket.terminate());
  socket.setStunServers(['agent-net-stun.cindy.com.cn:3479', 'agent-net-stun.cindy.app:3479']);
  await vi.waitFor(() => expect(warnings).toEqual(['stuns:agent-net-stun.cindy.com.cn:3479,agent-net-stun.cindy.app:3479']));
  expect(infos).toEqual(['init-port:41641']);
});

it('closes OPEN relay websockets gracefully on coded ws-close and host terminate, while preserving immediate terminate for uncoded ws-close', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ws-open', id: 1, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ws-open', id: 2, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ws-open', id: 3, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ready' });
  }
  if (m.type === 'frame') {
    const cmd = JSON.parse(m.frame);
    parentPort.postMessage(cmd);
  }
});
`));
  const sockets: Array<EventEmitter & { readyState: number; bufferedAmount: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }> = [];
  const makeStub = () => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      close: vi.fn((code?: number) => {
        ws.readyState = WebSocket.CLOSING;
        setImmediate(() => { ws.readyState = WebSocket.CLOSED; ws.emit('close', code ?? 1000, Buffer.from('client_close')); });
      }),
      terminate: vi.fn(() => { ws.readyState = WebSocket.CLOSED; ws.emit('close', 1006, Buffer.alloc(0)); }),
      send: vi.fn(),
    });
    sockets.push(ws);
    setImmediate(() => ws.emit('open'));
    return ws;
  };
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => makeStub() as unknown as WebSocket },
  } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({
    workerFile, client, userId: 'unit-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => socket.terminate());
  await vi.waitFor(() => expect(sockets).toHaveLength(3));

  socket.send(JSON.stringify({ type: 'ws-close', id: 1, code: 1000, reason: 'client_close' }));
  await vi.waitFor(() => expect(sockets[0].close).toHaveBeenCalledWith(1000, 'client_close'));
  expect(sockets[0].terminate).not.toHaveBeenCalled();

  socket.send(JSON.stringify({ type: 'ws-close', id: 2 }));
  await vi.waitFor(() => expect(sockets[1].terminate).toHaveBeenCalledTimes(1));
  expect(sockets[1].close).not.toHaveBeenCalled();

  socket.terminate();
  expect(sockets[2].close).toHaveBeenCalledWith(1000, 'client_close');
  expect(sockets[2].terminate).not.toHaveBeenCalled();
});

it.each([
  ['a worker restart', 'worker', { closeCode: null, localReason: 'local-restart' }],
  ['an unanswered probe followed by a worker restart', 'probe', { closeCode: null, localReason: 'network-probe' }],
  ['a relay close followed by a worker restart', 'relay', { closeCode: 4409, localReason: null }],
] as const)('keeps the first cause of a drop: %s', async (_name, first, expected) => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ws-open', id: 1, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ready' });
  }
  if (m.type === 'ws-event' && m.event === 'open') parentPort.postMessage({ type: 'relay-connected', id: m.id });
  if (m.type === 'frame') parentPort.postMessage(JSON.parse(m.frame));
});
`));
  const uplink = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number, bufferedAmount: 0, ping: vi.fn(), send: vi.fn(),
    terminate: vi.fn(() => { uplink.readyState = WebSocket.CLOSING; }),
  });
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { setImmediate(() => uplink.emit('open')); return uplink as unknown as WebSocket; } },
  } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({
    workerFile, client, userId: 'unit-user', networkChangeProbeMs: 10,
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => socket.terminate());
  await vi.waitFor(() => expect(socket.relayEstablished()).toBe(true));
  if (first === 'probe') {
    socket.networkChanged();
    await vi.waitFor(() => expect(uplink.terminate).toHaveBeenCalledTimes(1));
  }
  if (first === 'relay') uplink.readyState = WebSocket.CLOSING;
  socket.send(JSON.stringify({ type: 'ws-close', id: 1 }));
  await vi.waitFor(() => expect(uplink.terminate).toHaveBeenCalledTimes(first === 'probe' ? 2 : 1));
  uplink.emit('close', first === 'relay' ? 4409 : 1006, Buffer.alloc(0));
  await vi.waitFor(() => expect(socket.lastRelayDrop()).toMatchObject(expected));
});

it('reports itself as closing from the close request on, before its relay connection is counted down', async () => {
  const { socket } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 } });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(socket.closing()).toBe(false);
  const closed = once(socket, 'close');
  socket.close();
  expect(socket.relayConnected()).toBe(true);
  expect(socket.closing()).toBe(true);
  socket.terminate();
  await closed;
  expect(socket.closing()).toBe(true);
});

it('caches and freezes verified delegations in scopedPeerTarget across guest and host branches while enforcing expiry, clock rollback, replaceClient, and revocation', async () => {
  const { createDelegation, generateIdentity, issueCertificate, signature } = await import('@cindy/agent-net-relay');
  const { delegationPayload } = await import('@cindy/agent-net-protocol');
  const { providerShareGuestPeer, providerShareHostPeer } = await import('@cindy/device-link');

  const now = Date.now();
  const root = generateIdentity('root-ws');
  const host = generateIdentity('host-ws');
  const exec = generateIdentity('exec-ws');
  const guest = generateIdentity('guest-ws');
  const hostCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:ws-test', subject: 'ws-user', identity: host, role: 'owner', now, lifetimeMs: 600_000,
  });
  const execCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:ws-test', subject: 'ws-user', identity: exec, role: 'member', now, lifetimeMs: 600_000,
  });
  const buildDelegation = (generation: string, execExpiresAt: number, delExpiresAt: number, id?: string) => {
    const base = createDelegation(host, hostCert, {
      ...(id ? { id } : {}),
      kind: 'provider-share', resourceId: 'share-ws', guest,
      scope: { memberId: 'member-ws', guestSubject: 'guest-sub', memberVersion: 1 },
      now, lifetimeMs: delExpiresAt - now,
    });
    const unsigned = { ...base, executors: [{ generation, certificate: execCert, expiresAt: execExpiresAt }] };
    return { ...unsigned, signature: signature(host.signingPrivateKey, delegationPayload(unsigned)) };
  };
  const initial = buildDelegation('gen-1', now + 60_000, now + 120_000);
  const rotated = buildDelegation('gen-2', now + 60_000, now + 120_000, initial.id);
  const renewed = buildDelegation('gen-3', now + 90_000, now + 180_000);
  const tampered = { ...initial, resourceId: 'share-tampered' };

  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (m) => {
      if (m.type === 'init') {
        parentPort.postMessage({ type: 'ready' });
        return;
      }
      if (m.type === 'renew') {
        parentPort.postMessage({ type: 'renewed', id: m.id });
        return;
      }
      if (m.type === 'frame') {
        const cmd = JSON.parse(m.frame);
        if (cmd.type === 'push-delegations') {
          parentPort.postMessage({ type: 'delegations', delegations: cmd.delegations });
        }
      }
    });
  `));
  const guestClient = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: initial, rootPublicKey: root.signingKey,
    identity: guest, certificate: hostCert,
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;
  const guestSocket = await AgentNetWorkerSocket.open({
    workerFile, client: guestClient, userId: 'ws-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => guestSocket.terminate());

  const hostPeer = providerShareHostPeer('share-ws', host.deviceId);
  const execPeer = providerShareHostPeer('share-ws', exec.deviceId);
  const unrelatedPeer = providerShareHostPeer('share-other', host.deviceId);

  const pushDelegations = async (sock: AgentNetWorkerSocket, delegations: unknown[]) => {
    const arrived = once(sock, 'delegations');
    sock.send(JSON.stringify({ type: 'push-delegations', delegations }));
    await arrived;
  };

  await pushDelegations(guestSocket, [tampered, initial]);
  const hit1 = guestSocket.scopedPeerTarget(execPeer);
  const hit2 = guestSocket.scopedPeerTarget(execPeer);
  expect(hit1?.relayId).toBe(exec.deviceId);
  expect(hit1?.delegation).toBe(hit2?.delegation);
  expect(Object.isFrozen(hit1!.delegation)).toBe(true);
  expect(Object.isFrozen(hit1!.delegation.executors![0])).toBe(true);
  expect(() => { (hit1!.delegation as { resourceId: string }).resourceId = 'forged'; }).toThrow(TypeError);
  expect(guestSocket.scopedPeerTarget(unrelatedPeer)).toBeNull();

  const dateNowSpy = vi.spyOn(Date, 'now');
  try {
    dateNowSpy.mockReturnValue(initial.issuedAt - 30_001);
    expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();

    dateNowSpy.mockReturnValue(now + 60_000);
    expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
    expect(guestSocket.scopedPeerTarget(hostPeer)?.relayId).toBe(host.deviceId);

    dateNowSpy.mockReturnValue(now + 120_000);
    expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();
  } finally {
    dateNowSpy.mockRestore();
  }

  await pushDelegations(guestSocket, [rotated]);
  expect(guestSocket.scopedPeerTarget(execPeer)?.delegation.executors?.[0]?.generation).toBe('gen-2');

  await guestSocket.replaceClient({ ...guestClient, delegation: renewed } as unknown as AgentNetClient);
  expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
  await pushDelegations(guestSocket, [renewed]);
  expect(guestSocket.scopedPeerTarget(execPeer)?.delegation.executors?.[0]?.generation).toBe('gen-3');

  await pushDelegations(guestSocket, []);
  expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
  expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();

  const hostClient = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: root.signingKey,
    identity: host, certificate: hostCert,
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;
  const hostSocket = await AgentNetWorkerSocket.open({
    workerFile, client: hostClient, userId: 'ws-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => hostSocket.terminate());

  const guestPeer = providerShareGuestPeer('share-ws', 'member-ws', guest.deviceId);
  await pushDelegations(hostSocket, [initial]);
  const hostHit = hostSocket.scopedPeerTarget(guestPeer);
  expect(hostHit?.relayId).toBe('guest:' + initial.id);
  expect(Object.isFrozen(hostHit!.delegation)).toBe(true);

  const hostNowSpy = vi.spyOn(Date, 'now');
  try {
    hostNowSpy.mockReturnValue(initial.issuedAt - 30_001);
    expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
    hostNowSpy.mockReturnValue(initial.expiresAt);
    expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
  } finally {
    hostNowSpy.mockRestore();
  }
  await pushDelegations(hostSocket, []);
  expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
});

it('forwards SharedArrayBuffer wireGuard across AgentNetWorkerSocket worker boundary and observes main-thread atomic revocation', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    const isAuthorized = (guard) => {
      if (!guard?.epochs) return true;
      for (const check of guard.epochs) {
        if (Atomics.load(new Int32Array(check.buffer), 0) !== check.expected) return false;
      }
      return true;
    };
    parentPort.on('message', (message) => {
      if (message?.type === 'init') {
        parentPort.postMessage({ type: 'ready' });
        return;
      }
      if (message?.type === 'frame') {
        setTimeout(() => {
          let emitted = message.frame;
          if (message.wireGuard && !isAuthorized(message.wireGuard)) {
            emitted = message.wireGuard.replacement;
          }
          parentPort.postMessage({ type: 'ack', bytes: message.bytes });
          if (emitted !== null) {
            parentPort.postMessage({ type: 'frame-in', frame: emitted });
          }
        }, 15);
        return;
      }
      if (message?.type === 'close') {
        parentPort.postMessage({ type: 'closed', code: message.code ?? 1000 });
      }
    });
  `));

  const client = {
    base: 'http://relay.invalid',
    path: (value: string) => value,
    delegation: undefined,
    rootPublicKey: 'root',
    identity: { deviceId: 'host-ws' },
    certificate: { subject: 'u1' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;

  const socket = await AgentNetWorkerSocket.open({
    workerFile,
    client,
    userId: 'u1',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => socket.terminate());

  const received: string[] = [];
  socket.on('message', (raw: { toString(): string }) => {
    received.push(raw.toString());
  });

  const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
  const expected = Atomics.load(wireEpoch, 0);
  const replacementFrame = JSON.stringify({ v: 1, kind: 'invoke-result', id: 'r1', payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED]' } } });

  socket.sendGuarded(
    JSON.stringify({ v: 1, kind: 'invoke-result', id: 'r1', payload: { ok: true, result: { data: 'WORKER_SECRET' } } }),
    {
      isAuthorized: () => Atomics.load(wireEpoch, 0) === expected,
      epochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected }],
      replacement: replacementFrame,
    },
  );
  socket.sendGuarded(
    JSON.stringify({ v: 1, kind: 'push', payload: { channel: 'device-link:remote-terminal:event:v1', payload: { data: 'WORKER_PUSH_SECRET' } } }),
    {
      isAuthorized: () => Atomics.load(wireEpoch, 0) === expected,
      epochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected }],
      replacement: null,
    },
  );
  socket.send(
    JSON.stringify({ v: 1, kind: 'push', payload: { channel: 'device-link:remote-terminal:event:v1', payload: { event: { type: 'closed', reason: 'disabled' } } } }),
  );

  Atomics.add(wireEpoch, 0, 1);

  await vi.waitFor(() => {
    expect(received).toHaveLength(2);
    expect(socket.bufferedAmount).toBe(0);
  });
  const combined = received.join('\n');
  expect(combined).not.toContain('WORKER_SECRET');
  expect(combined).not.toContain('WORKER_PUSH_SECRET');
  expect(received[0]).toBe(replacementFrame);
  expect(received[1]).toContain('"reason":"disabled"');
});

it.each([
  { code: 'PROOF_INVALID', expectedClose: 1006 },
  { code: 'CERTIFICATE_INVALID', expectedClose: 1006 },
  { code: 'DEVICE_UNKNOWN', expectedClose: 1006 },
  { code: 'PAYLOAD_TOO_LARGE', expectedClose: 1006 },
  { code: 'DEVICE_REVOKED', expectedClose: 4410 },
  { code: 'AGENT_NET_CLOSED_4410', expectedClose: 4410 },
] as const)(
  'disposes post-ready worker failed($code) with close code $expectedClose',
  async ({ code, expectedClose }) => {
    const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message?.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
  } else if (message?.type === 'frame') {
    parentPort.postMessage({ type: 'failed', code: ${JSON.stringify(code)} });
  }
});
`));
    const client = {
      base: 'http://relay.invalid',
      path: (value: string) => value,
      delegation: undefined,
      rootPublicKey: 'root',
      identity: { deviceId: 'host-ws' },
      certificate: { subject: 'u1' },
      transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
    } as unknown as AgentNetClient;

    const socket = await AgentNetWorkerSocket.open({
      workerFile,
      client,
      userId: 'u1',
      uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    });
    cleanup.push(() => socket.terminate());

    const closed = new Promise<number>((resolve) => socket.once('close', (closeCode: number) => resolve(closeCode)));
    socket.send(JSON.stringify({ v: 1, kind: 'ping' }));
    expect(await closed).toBe(expectedClose);
  },
);

it.each(['DEVICE_REVOKED', 'PROOF_INVALID', 'CERTIFICATE_INVALID', 'DEVICE_UNKNOWN'] as const)(
  'preserves structured error code %s when worker open fails',
  async (code) => {
    const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.once('message', () => parentPort.postMessage({ type: 'failed', code: ${JSON.stringify(code)} }));
`));
    const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
    await expect(AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user' })).rejects.toMatchObject({
      message: code,
      code,
    });
  },
);

it('delivers AGENT_NET_UPGRADE_401 to replaceClient before close, forwards upgrade relay-closed to onRelayClosed, and isolates stale old-grant WS close codes', async () => {
  const { createDelegation, generateIdentity, issueCertificate } = await import('@cindy/agent-net-relay');
  const root = generateIdentity('root-ren');
  const host = generateIdentity('host-ren');
  const guest = generateIdentity('guest-ren');
  const cert = issueCertificate(root.signingPrivateKey, { networkId: 'account:ren', subject: 'ren-user', identity: host, role: 'owner' });
  const g1 = createDelegation(host, cert, { kind: 'shared-task', resourceId: 'task-ren', guest, scope: { memberId: 'm1', guestSubject: 'sub', memberVersion: 1 }, lifetimeMs: 300_000 });
  const g2 = createDelegation(host, cert, { kind: 'shared-task', resourceId: 'task-ren', guest, scope: { memberId: 'm1', guestSubject: 'sub', memberVersion: 1 }, lifetimeMs: 600_000 });

  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let pendingMode = null;
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ws-open', id: 1, url: 'ws://relay.invalid/ws', headers: {}, grant: { id: m.client.delegation.id, expiresAt: m.client.delegation.expiresAt } });
    parentPort.postMessage({ type: 'ready' });
    return;
  }
  if (m.type === 'frame') {
    const cmd = JSON.parse(m.frame);
    if (cmd.type === 'set-mode') pendingMode = cmd.mode;
    if (cmd.type === 'emit-relay-closed') {
      parentPort.postMessage({ type: 'relay-closed', code: 4401, localReason: 'AGENT_NET_UPGRADE_401', grant: cmd.grant });
    }
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
    return;
  }
  if (m.type === 'renew') {
    const g = m.client.delegation;
    parentPort.postMessage({ type: 'ws-open', id: 2, url: 'ws://relay.invalid/ws', headers: {}, grant: { id: g.id, expiresAt: g.expiresAt } });
    return;
  }
  if (m.type === 'ws-event' && m.id === 2 && m.event === 'unexpected-response' && pendingMode === 'upgrade-401-dispose') {
    parentPort.postMessage({ type: 'closed', code: 1006 });
    return;
  }
  if (m.type === 'ws-event' && m.id === 2 && m.event === 'close' && pendingMode === 'stale-g1-does-not-taint') {
    parentPort.postMessage({ type: 'closed', code: 1006 });
  }
});
`));
  const sockets = new Map<number, EventEmitter & { readyState: number; bufferedAmount: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }>();
  let nextWsId = 0;
  const makeStub = () => {
    const id = ++nextWsId;
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      close: vi.fn(),
      terminate: vi.fn(),
      send: vi.fn(),
    });
    sockets.set(id, ws);
    if (id === 1) setImmediate(() => ws.emit('open'));
    return ws;
  };
  const relayClosedCalls: Array<{ code: number; localReason?: string; grant?: { id: string; expiresAt: number } }> = [];
  const baseClient = {
    base: 'http://relay.invalid', path: (value: string) => value, rootPublicKey: root.signingKey,
    identity: guest, certificate: cert,
    transport: { ownerPinnedHttp: false, createWebSocket: () => makeStub() as unknown as WebSocket },
  };
  const s1 = await AgentNetWorkerSocket.open({
    workerFile,
    client: { ...baseClient, delegation: g1 } as unknown as AgentNetClient,
    userId: 'sub',
    onRelayClosed: (code, _serverReason, localReason, grant) => { relayClosedCalls.push({ code, localReason, grant }); },
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => s1.terminate());
  await vi.waitFor(() => expect(sockets.has(1)).toBe(true));

  s1.send(JSON.stringify({ type: 'emit-relay-closed', grant: { id: g1.id, expiresAt: g1.expiresAt } }));
  await vi.waitFor(() => expect(relayClosedCalls).toContainEqual({
    code: 4401, localReason: 'AGENT_NET_UPGRADE_401', grant: { id: g1.id, expiresAt: g1.expiresAt },
  }));

  s1.send(JSON.stringify({ type: 'set-mode', mode: 'upgrade-401-dispose' }));
  while (s1.bufferedAmount > 0) await new Promise(resolve => setImmediate(resolve));
  const order: string[] = [];
  s1.once('close', () => order.push('socket-close'));
  const replacing1 = s1.replaceClient({ ...baseClient, delegation: g2 } as unknown as AgentNetClient).catch((err: Error) => {
    order.push('renew-reject:' + err.message);
    return err;
  });
  await vi.waitFor(() => expect(sockets.has(2)).toBe(true));
  sockets.get(2)!.emit('unexpected-response', {}, { statusCode: 401, resume() {} });
  const err1 = await replacing1;
  expect(err1).toBeInstanceOf(Error);
  expect((err1 as Error).message).toBe('AGENT_NET_UPGRADE_401');
  await vi.waitFor(() => expect(order).toEqual(['renew-reject:AGENT_NET_UPGRADE_401', 'socket-close']));

  sockets.clear();
  nextWsId = 0;
  const s2 = await AgentNetWorkerSocket.open({
    workerFile,
    client: { ...baseClient, delegation: g1 } as unknown as AgentNetClient,
    userId: 'sub',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => s2.terminate());
  await vi.waitFor(() => expect(sockets.has(1)).toBe(true));
  s2.send(JSON.stringify({ type: 'set-mode', mode: 'stale-g1-does-not-taint' }));
  while (s2.bufferedAmount > 0) await new Promise(resolve => setImmediate(resolve));
  const replacing2 = s2.replaceClient({ ...baseClient, delegation: g2 } as unknown as AgentNetClient);
  await vi.waitFor(() => expect(sockets.has(2)).toBe(true));
  sockets.get(1)!.emit('close', 4401, Buffer.from('access revoked'));
  sockets.get(2)!.emit('close', 1006, Buffer.alloc(0));
  await expect(replacing2).rejects.toThrow('AGENT_NET_SOCKET_CLOSED');
});

it('forwards clockOffsetMs to worker and propagates Date headers from WS 401 and /api/agent-net/info control requests', async () => {
  const serverDate = 'Wed, 23 Dec 2026 09:00:00 GMT';
  const syncedDates: string[] = [];
  let wsObservedDate: string | undefined;
  let infoObservedDate: string | undefined;
  let initClockOffset: number | undefined;
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (message) => {
  if (message.type === 'init') {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'offset:' + String(message.client.clockOffsetMs) });
    parentPort.postMessage({ type: 'ready' });
    parentPort.postMessage({ type: 'ws-open', id: 1, url: message.client.base.replace(/^http/, 'ws') + '/api/agent-net/ws', headers: {} });
    parentPort.postMessage({ type: 'http-request', id: 2, method: 'GET', url: message.client.base + '/api/agent-net/info', headers: {} });
  } else if (message.type === 'ws-event' && message.event === 'unexpected-response') {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'ws-date:' + String(message.date ?? '') });
  } else if (message.type === 'http-result' && message.id === 2) {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'info-date:' + String(message.date ?? '') });
  }
});
`));
  const client = {
    base: 'https://worker-clock.example.test',
    path: (value: string) => '/api/agent-net' + value,
    delegation: undefined,
    rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' },
    certificate: { subject: 'unit-user' },
    clockOffsetMs: () => -135_000,
    syncClockOffsetFromDate: (rawDate: string | null | undefined) => {
      if (rawDate) syncedDates.push(rawDate);
      return true;
    },
    transport: {
      ownerPinnedHttp: false,
      fetch: vi.fn(async () => new Response(JSON.stringify({ protocolVersion: 2 }), { status: 200, headers: { date: serverDate } })),
      createWebSocket: () => {
        const ws = Object.assign(new EventEmitter(), {
          readyState: WebSocket.CONNECTING,
          bufferedAmount: 0,
          send() {},
          close() {},
          terminate() {},
        });
        ws.on('newListener', (event) => {
          if (event !== 'unexpected-response') return;
          queueMicrotask(() => ws.emit('unexpected-response', {}, { statusCode: 401, headers: { date: serverDate }, resume() {} }));
        });
        return ws as unknown as WebSocket;
      },
    },
  } as unknown as AgentNetClient;

  expect(workerClient(client).clockOffsetMs).toBe(-135_000);
  const socket = await AgentNetWorkerSocket.open({
    workerFile,
    client,
    userId: 'unit-user',
    log: {
      info(line) {
        if (line.startsWith('offset:')) initClockOffset = Number(line.slice('offset:'.length));
        if (line.startsWith('ws-date:')) wsObservedDate = line.slice('ws-date:'.length);
        if (line.startsWith('info-date:')) infoObservedDate = line.slice('info-date:'.length);
      },
      warn() {},
    },
  });
  cleanup.push(() => socket.terminate());

  await vi.waitFor(() => {
    expect(initClockOffset).toBe(-135_000);
    expect(wsObservedDate).toBe(serverDate);
    expect(infoObservedDate).toBe(serverDate);
  });
  expect(syncedDates).toEqual([serverDate, serverDate]);
});

it('probes and terminates a wedged relay send queue after the bounded stall timeout instead of hanging', async () => {
  let terminated = false;
  let pings = 0;
  const pending: Array<() => void> = [];
  const uplink = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    ping() { pings += 1; },
    send(data: Uint8Array, _options: unknown, done: () => void) {
      const packet = Buffer.from(data);
      this.bufferedAmount += packet.length;
      pending.push(() => {
        this.bufferedAmount -= packet.length;
        done();
      });
    },
    terminate() {
      terminated = true;
      this.readyState = WebSocket.CLOSED;
      uplink.emit('close', 1006, Buffer.alloc(0));
    },
  });
  const connected = once(uplink, 'open');
  const client = {
    base: 'http://relay.invalid',
    path: (value: string) => value,
    delegation: undefined,
    rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' },
    certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { setImmediate(() => uplink.emit('open')); return uplink; } },
  } as unknown as AgentNetClient;
  const warnings: string[] = [];
  const socket = await AgentNetWorkerSocket.open({
    workerFile: datagramWorker,
    client,
    userId: 'unit-user',
    uplinkMaxQueueDelayMs: 20,
    uplinkStallReconnectMs: 80,
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    log: { info: () => undefined, warn: (line: string) => { warnings.push(line); } },
  } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  cleanup.push(() => socket.terminate());
  await connected;

  let now = 5_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());

  socket.send(JSON.stringify({ tag: 1, count: 1, size: 16 * 1024 }));
  while (socket.bufferedAmount > 0) await tick();
  expect(pending).toHaveLength(1);
  now += 25;
  socket.send(JSON.stringify({ tag: 2, count: 2, size: 1024 }));
  while (socket.bufferedAmount > 0) await tick();
  expect(pings).toBeGreaterThan(0);
  pending.splice(0).forEach(flush => flush());

  socket.send(JSON.stringify({ tag: 3, count: 1, size: 16 * 1024 }));
  while (socket.bufferedAmount > 0) await tick();
  now += 25;
  socket.send(JSON.stringify({ tag: 4, count: 2, size: 1024 }));
  while (socket.bufferedAmount > 0) await tick();

  await vi.waitFor(() => {
    expect(terminated).toBe(true);
  }, { timeout: 2_000 });
  expect(warnings.some((line) => line.includes('remained stalled for 80ms'))).toBe(true);
  expect(socket.lastRelayDrop()).toMatchObject({ closeCode: null, localReason: 'send-queue-stalled', serverReason: null });
  expect(warnings.filter(line => line.includes('send queue has not moved'))).toHaveLength(1);
});

it.each([['peer recovery', 'peer recovery'], ['PRIVATE text', ''], [undefined, '']])(
  'passes only the known recovery reason out of the worker: %s', async (reason, expected) => {
    const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message.type === 'init') parentPort.postMessage({ type: 'ready' });
  if (message.type === 'frame') parentPort.postMessage({ type: 'closed', code: 1006, reason: ${JSON.stringify(reason)} });
});
`));
    const client = { base: 'http://127.0.0.1', path: (value: string) => value, identity: { deviceId: 'worker' },
      certificate: { subject: 'unit' }, transport: {} };
    const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit' } as unknown as Parameters<typeof AgentNetWorkerSocket.open>[0]);
    const closed = once(socket, 'close');
    socket.send('{}');
    expect(await closed).toEqual([1006, expected]);
  },
);
