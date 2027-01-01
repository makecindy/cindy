import { createOutboundTransport } from '../../desktop/src/main/maker-host/outbound-fetch.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { isLoopbackHostname, parseOutboundProxyUrl,
  Socks5HttpAgent, Socks5HttpsAgent, TunnelingHttpsAgent } from '@cindy/anthropic-compat-proxy';
import { resolveHostOutboundProxy as resolveRawHostOutboundProxy } from './outbound-proxy.ts';
import { ensureHostSystemCa, wrapHostOutboundTransport } from './tls-system-ca.ts';

export function resolveHostOutboundProxy(url) {
  ensureHostSystemCa();
  return resolveRawHostOutboundProxy(url);
}

export async function createHostWebSocketAgent(url) {
  ensureHostSystemCa();
  const upstream = new URL(url);
  upstream.protocol = upstream.protocol === 'wss:' ? 'https:' : upstream.protocol === 'ws:' ? 'http:' : upstream.protocol;
  if (isLoopbackHostname(upstream.hostname)) return undefined;
  const raw = await resolveHostOutboundProxy(upstream.href);
  if (!raw) return undefined;
  const proxy = parseOutboundProxyUrl(raw);
  if (!proxy) throw new Error('Unsupported Host proxy configuration');
  if (proxy.kind === 'socks5') return upstream.protocol === 'https:' ? new Socks5HttpsAgent(proxy) : new Socks5HttpAgent(proxy);
  if (upstream.protocol !== 'https:') throw new Error('HTTP proxy requires a secure relay endpoint');
  return new TunnelingHttpsAgent(proxy);
}

export const hostOutbound = wrapHostOutboundTransport(createOutboundTransport(resolveHostOutboundProxy, createLogger('host-outbound')));
