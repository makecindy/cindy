import { createConnection, createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createIM } from '../createIM.js';

it('awaits transport close and confirms retirement only after a successful retry', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  const client = createConnection((server.address() as AddressInfo).port, '127.0.0.1');
  const [peer] = await accepted;
  const disconnected = once(peer, 'close');
  let disconnectedSeen = false;
  let fail = true;
  const im = createIM([{ init: async () => {}, registerIpc() {}, async dispose() {
    if (fail) throw Error('connection held');
  } }, { init: async () => {}, registerIpc() {}, async dispose() {
    client.destroy();
    await disconnected;
    disconnectedSeen = true;
  } }]);
  try {
    await im.dispose();
    expect(disconnectedSeen).toBe(true);
    await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    fail = false;
    await expect(im.dispose(true)).resolves.toBeUndefined();
  } finally {
    client.destroy();
    peer.destroy();
    server.close();
    await once(server, 'close');
  }
});
