import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION } from '@cindy/device-link';

/** The Host's classic test relay: synthetic Bearer identity, with src stamped by transport. */
export async function startClassicDeviceLinkRelay({ devices, onHello = () => {}, duplicateInvoke = () => false, dropFrame = () => false, notifyDisconnect = () => false } = {}) {
  const sockets = new Map();
  const platforms = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, request) => {
    const match = /^Bearer synthetic-([a-z-]+)$/.exec(request.headers.authorization ?? '');
    const id = match?.[1];
    if (!id || !devices.includes(id)) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (dropFrame(id, frame)) return;
      if (frame.kind === 'hello') {
        onHello(id, frame.payload);
        platforms.set(id, frame.payload.platform);
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [],
        } }));
        for (const [peer, target] of sockets) for (const [deviceId, platform] of platforms) {
          if (peer !== deviceId && target.readyState === WebSocket.OPEN)
            target.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: {
              deviceId, platform, online: true, remoteControlEnabled: true,
            } }));
        }
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        // Never trust frame.src: a controller may put another device there.
        const stamped = JSON.stringify({ ...frame, src: id });
        sockets.get(frame.dst).send(stamped);
        if (frame.kind === 'invoke' && duplicateInvoke()) sockets.get(frame.dst).send(stamped);
      }
    });
    socket.once('close', () => {
      if (sockets.get(id) !== socket) return;
      sockets.delete(id);
      if (!notifyDisconnect(socket)) return;
      for (const target of sockets.values()) {
        if (target.readyState === WebSocket.OPEN) target.send(JSON.stringify({
          v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: id, online: false },
        }));
      }
    });
  });
  await once(wss, 'listening');
  return {
    sockets, wss, url: `ws://127.0.0.1:${wss.address().port}`,
    async close() {
      for (const socket of wss.clients) socket.terminate();
      await new Promise(resolve => wss.close(resolve));
    },
  };
}
