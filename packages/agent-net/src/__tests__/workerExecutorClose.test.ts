import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import { AgentNetWorkerSocket } from '../workerSocket.js';

const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message.type === 'init') parentPort.postMessage({ type: 'ready' });
  if (message.type === 'close') parentPort.postMessage({ type: 'closed', code: 1000 });
});
`));

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([false, true])('waits for the original worker termination result (reject=%s)', async reject => {
  const client = { base: 'http://127.0.0.1', path: (v: string) => v, identity: { deviceId: 'worker' },
    certificate: { subject: 'unit' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit' } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  const release = gate(), entered = gate(), bound = gate();
  const terminate = Worker.prototype.terminate;
  let worker: Worker | undefined;
  const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(async function (this: Worker) {
    worker = this;
    entered.resolve();
    await release.promise;
    if (reject) throw new Error('termination failed');
    return terminate.call(this);
  });
  const link = new DeviceLinkClient({ getToken: async () => 'unit', getWsUrl: () => 'ws://127.0.0.1',
    getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '0', busy: false, remoteControlEnabled: false }),
    createWebSocket: async () => { bound.resolve(); return socket; } });
  try {
    link.start();
    await bound.promise;
    await turn();
    const localClosed = once(socket, 'close');
    const timeout = expect(link.stopAndConfirmDisconnected(40)).rejects.toThrow('DISCONNECT_TIMEOUT');
    await entered.promise;
    await localClosed;
    await timeout;
    expect(worker?.threadId).toBeGreaterThan(0);
    const result = link.stopAndConfirmDisconnected();
    const begin = performance.now();
    expect(await Promise.race([result.then(() => 'closed'), delay(Number(process.env.CINDY_TEST_DISCONNECT_DELAY_MS) || 1, 'waiting')])).toBe('waiting');
    process.stdout.write('worker termination delay ms=' + (performance.now() - begin).toFixed(3) + '\n');
    release.resolve();
    if (reject) await expect(result).rejects.toThrow('DISCONNECT_UNVERIFIED');
    else { await result; expect(worker?.threadId).toBe(-1); }
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    spy.mockRestore();
    link.stop();
    if (worker && worker.threadId !== -1) await terminate.call(worker);
  }
});

it('waits for a late relay factory and its original socket close after thread exit', async () => {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  const url = 'ws://127.0.0.1:' + (relay.address() as AddressInfo).port;
  const requested = gate(), release = gate(), lost = gate();
  let ws: WebSocket | undefined;
  let terminate: (() => void) | undefined;
  const client = { base: url.replace('ws:', 'http:'), path: (v: string) => v, identity: { deviceId: 'worker' },
    certificate: { subject: 'unit' }, transport: { async createWebSocket() {
      requested.resolve();
      await release.promise;
      ws = new WebSocket(url);
      await once(ws, 'open');
      terminate = ws.terminate.bind(ws);
      ws.terminate = () => { lost.resolve(); };
      return ws;
    } } } as unknown as AgentNetClient;
  const opener = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', m => {
      if (m.type === 'close') parentPort.postMessage({ type: 'closed', code: 1000 });
      if (m.type !== 'init') return;
      parentPort.postMessage({ type: 'ready' });
      parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace('http:', 'ws:') + '/ws', headers: {} });
    });
  `));
  const socket = await AgentNetWorkerSocket.open({ workerFile: opener, client, userId: 'unit' } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  const exited = gate();
  const original = Worker.prototype.terminate;
  const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(async function (this: Worker) {
    const code = await original.call(this);
    exited.resolve();
    return code;
  });
  try {
    await requested.promise;
    socket.close();
    await exited.promise;
    const result = socket.executorClosed.then(() => 'closed');
    expect(await Promise.race([result, turn('waiting')])).toBe('waiting');
    release.resolve();
    await lost.promise;
    expect(await Promise.race([result, turn('waiting')])).toBe('waiting');
    terminate!();
    expect(await result).toBe('closed');
  } finally {
    spy.mockRestore();
    release.resolve();
    terminate?.();
    for (const peer of relay.clients) peer.terminate();
    await new Promise<void>(done => relay.close(() => done()));
  }
});

it('waits for an in-flight parent controlRequest fetch before resolving executorClosed', async () => {
  const requested = gate(), release = gate();
  const client = {
    base: 'http://127.0.0.1',
    path: (v: string) => v,
    identity: { deviceId: 'worker' },
    certificate: { subject: 'unit' },
    transport: {
      async fetch() {
        requested.resolve();
        await release.promise;
        return new Response('{}', { status: 200 });
      },
    },
  } as unknown as AgentNetClient;
  const requester = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', m => {
      if (m.type === 'close') parentPort.postMessage({ type: 'closed', code: 1000 });
      if (m.type !== 'init') return;
      parentPort.postMessage({ type: 'ready' });
      parentPort.postMessage({ type: 'http-request', id: 1, method: 'GET', url: m.client.base + '/api/agent-net/info', headers: {} });
    });
  `));
  const socket = await AgentNetWorkerSocket.open({ workerFile: requester, client, userId: 'unit' } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  const exited = gate();
  const original = Worker.prototype.terminate;
  const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(async function (this: Worker) {
    const code = await original.call(this);
    exited.resolve();
    return code;
  });
  try {
    await requested.promise;
    socket.close();
    await exited.promise;
    const result = socket.executorClosed.then(() => 'closed');
    expect(await Promise.race([result, turn('waiting')])).toBe('waiting');
    release.resolve();
    expect(await result).toBe('closed');
  } finally {
    spy.mockRestore();
    release.resolve();
  }
});
