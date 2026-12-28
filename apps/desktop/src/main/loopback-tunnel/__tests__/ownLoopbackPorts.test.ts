import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { isOwnLoopbackPort, noteOwnLoopbackPort } from '../ownLoopbackPorts.js';

it('knows the ports this process listens on until they close', async () => {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  expect(isOwnLoopbackPort(port)).toBe(true);
  server.close();
  await once(server, 'close');
  expect(isOwnLoopbackPort(port)).toBe(false);
});

it('covers worker ports and the managed browser control ports', () => {
  const forget = noteOwnLoopbackPort(4321);
  expect(isOwnLoopbackPort(4321)).toBe(true);
  forget();
  expect(isOwnLoopbackPort(4321)).toBe(false);
  expect([18_799, 18_800, 18_819, 18_820].map(isOwnLoopbackPort)).toEqual([false, true, true, false]);
});
