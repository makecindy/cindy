import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createDelegation, createPrivateNetwork, generateIdentity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { AgentNetWorkerSocket } from '../workerSocket.js';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

async function openGuest() {
  const host = generateIdentity('host'), guest = generateIdentity('guest');
  const { bootstrap } = createPrivateNetwork('Worker handover', host);
  const delegation = createDelegation(host, bootstrap.ownerCertificate, { guest, kind: 'provider-share', resourceId: 'share' });
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  const connections: WebSocket[] = [];
  relay.on('connection', ws => { connections.push(ws); });
  const connection = async (index: number) => {
    await vi.waitFor(() => expect(connections.length).toBeGreaterThan(index), { timeout: 5_000 });
    return connections[index]!;
  };
  const hello = (ws: WebSocket) => ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, deviceId: guest.deviceId, devices: [], delegations: [] }));
  const client = new AgentNetClient(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`, guest,
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, delegation);
  const onRelayClosed = vi.fn(), closed = vi.fn(), infos: string[] = [];
  const opening = AgentNetWorkerSocket.open({
    workerFile: new URL('../../dist/node-worker.mjs', import.meta.url), client, userId: 'guest-user', udp: false, scoped: true, onRelayClosed,
    module: await WebAssembly.compile(await readFile(new URL('../../../agent-net-core/dist/core.wasm', import.meta.url))),
    log: { info: line => { infos.push(line); }, warn: () => undefined },
  });
  const first = await connection(0);
  hello(first);
  const socket = await opening;
  cleanup.push(() => { socket.terminate(); for (const ws of relay.clients) ws.terminate(); relay.close(); });
  socket.on('close', closed);
  const physicalCloses = (code: number) => infos.filter(line => line.includes(`code=${code} `)).length;
  const switchTo = async (ws: WebSocket) => { const switched = once(socket, 'directory'); hello(ws); await switched; };
  return { first, connection, switchTo, onRelayClosed, closed, physicalCloses, grant: { id: delegation.id, expiresAt: delegation.expiresAt } };
}

it('keeps a refused replacement connection out of relay close reports while the current one still works', async () => {
  const { first, connection, switchTo, onRelayClosed, closed, physicalCloses, grant } = await openGuest();
  first.send(JSON.stringify({ type: 'reconnect' }));
  (await connection(1)).close(4403, 'access revoked');
  const third = await connection(2);
  expect(physicalCloses(4403)).toBe(1);
  expect(first.readyState).toBe(WebSocket.OPEN);
  for (const callback of [onRelayClosed, closed]) expect(callback).not.toHaveBeenCalled();
  const drained = once(first, 'close');
  await switchTo(third);
  await drained;
  expect(third.readyState).toBe(WebSocket.OPEN);
  expect(onRelayClosed).not.toHaveBeenCalled();
  third.close(4403, 'access revoked');
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4403, 'access revoked', undefined, grant);
});

it('reports one relay close when both connections lose access during a handover', async () => {
  const { first, connection, onRelayClosed, closed, physicalCloses, grant } = await openGuest();
  first.send(JSON.stringify({ type: 'reconnect' }));
  const second = await connection(1);
  first.close(4403, 'access revoked');
  second.close(4403, 'access revoked');
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(physicalCloses(4403)).toBeGreaterThan(0);
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4403, 'access revoked', undefined, grant);
});

it('reports access lost on the previous connection while it is still draining', async () => {
  const { first, connection, switchTo, onRelayClosed, closed, grant } = await openGuest();
  first.send(JSON.stringify({ type: 'reconnect' }));
  const second = await connection(1);
  await switchTo(second);
  expect(first.readyState).toBe(WebSocket.OPEN);
  first.close(4408, 'credential expired');
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4408, 'credential expired', undefined, grant);
});

it('still reports the current connection closing before its replacement is ready', async () => {
  const { first, connection, switchTo, onRelayClosed, closed, grant } = await openGuest();
  first.send(JSON.stringify({ type: 'reconnect' }));
  const second = await connection(1);
  first.close(1012, 'service restart');
  await vi.waitFor(() => expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(1012, 'service restart', undefined, grant));
  await switchTo(second);
  second.close(4410, 'access unavailable');
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(onRelayClosed.mock.calls).toEqual([[1012, 'service restart', undefined, grant], [4410, 'access unavailable', undefined, grant]]);
});
