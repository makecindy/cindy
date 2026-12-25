import { lookup } from 'node:dns/promises';
import { onQuit } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { createWebGateways, type WebGatewayPorts, type WebGateways } from './webGateway.js';

async function resolvesToLoopback(hostname: string): Promise<boolean> {
  const addresses = await lookup(hostname, { all: true });
  return addresses.some(({ address }) => address === '127.0.0.1')
    && addresses.every(({ address }) => address === '127.0.0.1' || address === '::1');
}

export function createDesktopWebGateways(ports: Omit<WebGatewayPorts, 'log' | 'resolvesToLoopback'>): WebGateways {
  const gateways = createWebGateways({ ...ports, resolvesToLoopback, log: createLogger('web-page') });
  onQuit('remote-web-pages', () => gateways.closeAll());
  return gateways;
}
