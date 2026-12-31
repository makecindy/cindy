import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DeviceLinkClient, parseProviderSharePeer, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY,
  providerShareHostPeer, type Envelope, type InvokePayload, type InvokeResultPayload, type LinkCloseReason,
} from '@cindy/device-link';

export async function until(done: () => boolean, label: string, limitMs = 20_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(2);
  }
}

export async function startShareRelay(t: Pick<TestContext, 'after'>, device: string) {
  const sockets = new Map<string, WebSocket>();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const deliver = (id: string, frame: object) => sockets.get(id)?.send(JSON.stringify(frame));

  function route(from: string, frame: Envelope) {
    const scope = frame.providerShare as { shareId: string } | undefined;
    const peer = parseProviderSharePeer(from);
    if (scope) deliver(providerShareHostPeer(scope.shareId, frame.dst!), { ...frame, providerShare: undefined, src: from });
    else if (peer) {
      deliver(frame.dst!, { ...frame, src: peer.deviceId,
        providerShare: { shareId: peer.shareId, target: { role: 'guest', memberId: 'member-1' }, source: { role: 'host' } } });
    } else deliver(frame.dst!, { ...frame, src: from });
  }

  server.on('connection', (socket, request) => {
    const authorization = request.headers.authorization ?? '';
    const id = /^Bearer synthetic-(.+)$/.exec(authorization)?.[1] ?? (authorization.startsWith('ProviderShareGuest ') ? device : undefined);
    if (!id) return socket.close(1008);
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw)) as Envelope;
      if (frame.kind === 'hello') {
        deliver(id, { v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] } });
      } else if (frame.kind === 'ping') deliver(id, { v: PROTOCOL_VERSION, kind: 'pong' });
      else if (frame.dst) route(id, frame);
    });
  });
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connected: (id: string) => sockets.has(id),
    drop: (id: string) => { sockets.get(id)?.terminate(); },
  };
}

export async function startSharePeer(t: Pick<TestContext, 'after'>, url: string, device: string, wirePeer: string, reply: (invoke: InvokePayload) => Promise<unknown>) {
  const opened: string[] = [];
  const peer = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => `synthetic-${wirePeer}`,
    getHello: () => ({ deviceName: wirePeer, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peer.onFrame(frame => {
    if (frame.kind === 'link-open') {
      opened.push(frame.id!);
      peer.sendLinkAccept(device, frame.id!, { appVersion: 'fixture', allowlistHash: 'fixture', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] });
    } else if (frame.kind === 'invoke') {
      void reply(frame.payload as InvokePayload).then(result => peer.sendInvokeResult(device, frame.id!, { ok: true, result } as InvokeResultPayload));
    }
  });
  t.after(() => peer.stop());
  peer.start();
  await until(() => peer.getStatus() === 'online', `${wirePeer} online`);
  return { opened, close: (reason: LinkCloseReason) => peer.closeLink(device, reason, 'inbound') };
}
