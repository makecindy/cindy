import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION } from '@cindy/device-link';

import { restoreDeviceLinkRegistration } from './device-link-registration.mjs';

test('says hello once with the fresh sign-in token and reports whether Device Link took it back', async (t) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const seen = [];
  let refuse = false;
  server.on('connection', (socket, request) => {
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw));
      seen.push({ authorization: request.headers.authorization, path: request.url, frame });
      if (refuse) socket.close(4410, 'device removed; sign in again to register');
      else socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { deviceId: 'host', userId: 'u' } }));
    });
  });
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const createWebSocket = async (url, headers) => new WebSocket(url, { headers });

  assert.equal(await restoreDeviceLinkRegistration({ apiBaseUrl, token: 'fresh-sign-in', version: '1.2.3', createWebSocket }), 'registered');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, 'Bearer fresh-sign-in');
  assert.equal(seen[0].path, '/api/device-link/ws');
  assert.equal(seen[0].frame.kind, 'hello');
  assert.equal(seen[0].frame.payload.appVersion, '1.2.3');
  assert.equal(seen[0].frame.payload.remoteControlEnabled, false);

  refuse = true;
  assert.equal(await restoreDeviceLinkRegistration({ apiBaseUrl, token: 'refreshed', version: '1.2.3', createWebSocket }), 'removed');
});
