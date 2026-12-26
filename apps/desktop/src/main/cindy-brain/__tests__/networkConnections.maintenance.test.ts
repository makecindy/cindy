import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { HostNetworkConnections } from '../networkConnections.js';

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function loopbackServer(holdUpgrade = false) {
  const pendingUpgrades: Array<(result: boolean) => void> = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, ...(holdUpgrade ? { verifyClient: (_info, done) => { pendingUpgrades.push(done); } } : {}) });
  servers.push(server);
  await once(server, 'listening');
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, pendingUpgrades };
}

describe('HostNetworkConnections maintenance activity', () => {
  it('counts a real WebSocket only while connecting, and an established idle socket does not block maintenance', async () => {
    const connections = new HostNetworkConnections(4);
    const { url, pendingUpgrades } = await loopbackServer(true);
    const opening = connections.openWebSocket('plugin-a', { url, headers: {}, assertCurrent() {} });
    await expect.poll(() => pendingUpgrades.length).toBe(1);
    expect(connections.activeExchangeCount()).toBe(1);
    pendingUpgrades[0]!(true);
    const id = await opening;
    expect(connections.count('plugin-a')).toBe(1);
    expect(connections.activeExchangeCount()).toBe(0);
    await connections.handle('plugin-a', { op: 'close', connectionId: id });
    await connections.disposeAll();
    expect(connections.activeExchangeCount()).toBe(0);
  });
});
