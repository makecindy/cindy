import { subscribe } from 'node:diagnostics_channel';
import type { Server } from 'node:net';

const MANAGED_BROWSER_PORTS = { first: 18_800, last: 18_819 };

const servers = new Set<Server>();
const workerPorts = new Set<number>();

subscribe('tracing:net.server.listen:asyncEnd', (message) => {
  const server = (message as { server?: Server }).server;
  if (!server || servers.has(server)) return;
  servers.add(server);
  server.once('close', () => servers.delete(server));
});

export function noteOwnLoopbackPort(port: number): () => void {
  workerPorts.add(port);
  return () => { workerPorts.delete(port); };
}

export function isOwnLoopbackPort(port: number): boolean {
  if (port >= MANAGED_BROWSER_PORTS.first && port <= MANAGED_BROWSER_PORTS.last) return true;
  if (workerPorts.has(port)) return true;
  for (const server of servers) {
    const address = server.address();
    if (address && typeof address === 'object' && address.port === port) return true;
  }
  return false;
}
