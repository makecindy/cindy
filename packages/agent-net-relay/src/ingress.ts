import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { clientAddressOf, plainAddress, trustedProxies } from './clientAddress.js';

export interface LoopbackIngressOptions {
  /** Preserve external X-Forwarded-Proto/Host/For headers from trusted reverse proxies (e.g. OpenResty/Nginx). */
  trustProxy?: boolean;
  trustedProxy?: (address: string) => boolean;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function forwardedProto(req: IncomingMessage): 'http' | 'https' | undefined {
  const first = headerValue(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
  if (first === 'https' || first === 'wss') return 'https';
  if (first === 'http' || first === 'ws') return 'http';
  return undefined;
}

export function createLoopbackIngress(
  base: string,
  matchesPath: (path: string) => boolean = () => true,
  protocol: 'http' | 'https' = 'http',
  options?: LoopbackIngressOptions,
) {
  const target = new URL(base);
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(target.hostname)
    || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('AGENT_NET_INGRESS_REQUIRES_LOOPBACK');
  }
  const trusted = options?.trustProxy ? (options.trustedProxy ?? trustedProxies()) : null;
  const sockets = new Set<Duplex>();
  const requests = new Set<ReturnType<typeof request>>();
  const matches = (req: IncomingMessage) => matchesPath(req.url ?? '');
  const forward = (req: IncomingMessage) => {
    const peer = plainAddress(req.socket.remoteAddress ?? '');
    const fromTrustedProxy = trusted !== null && trusted(peer);
    const forwardedFor = fromTrustedProxy
      ? clientAddressOf(req.socket.remoteAddress, req.headers['x-forwarded-for'], trusted)
      : (req.socket.remoteAddress ?? '');
    const forwardedHost = fromTrustedProxy
      ? (headerValue(req.headers['x-forwarded-host'])?.split(',')[0]?.trim() || req.headers.host || '')
      : (req.headers.host ?? '');
    const outgoing = request({ hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port,
      path: req.url, method: req.method, headers: { ...req.headers,
        'x-forwarded-for': forwardedFor,
        'x-forwarded-proto': fromTrustedProxy ? (forwardedProto(req) ?? protocol) : protocol,
        'x-forwarded-host': forwardedHost } });
    requests.add(outgoing); outgoing.once('close', () => requests.delete(outgoing));
    return outgoing;
  };
  return {
    http(req: IncomingMessage, res: ServerResponse): boolean {
      if (!matches(req)) return false;
      const outgoing = forward(req);
      outgoing.on('response', (response) => {
        response.on('error', () => res.destroy());
        res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res);
      });
      outgoing.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('aborted', () => outgoing.destroy()); req.on('error', () => outgoing.destroy());
      res.on('close', () => { if (!res.writableFinished) outgoing.destroy(); });
      req.pipe(outgoing); return true;
    },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      if (!matches(req)) return false;
      const outgoing = forward(req);
      sockets.add(socket); socket.once('close', () => { sockets.delete(socket); outgoing.destroy(); });
      socket.on('error', () => outgoing.destroy()); outgoing.on('error', () => socket.destroy());
      outgoing.on('response', (response) => {
        socket.end('HTTP/1.1 ' + (response.statusCode ?? 502) + ' Upgrade Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); response.resume();
      });
      outgoing.on('upgrade', (response, backend, buffered) => {
        sockets.add(backend); backend.once('close', () => sockets.delete(backend));
        if (socket.destroyed) { backend.destroy(); return; }
        backend.on('error', () => socket.destroy()); socket.on('error', () => backend.destroy());
        backend.once('close', () => socket.destroy());
        let handshake = 'HTTP/1.1 101 Switching Protocols\r\n';
        for (let i = 0; i < response.rawHeaders.length; i += 2) handshake += response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n';
        socket.write(handshake + '\r\n');
        if (buffered.length) socket.write(buffered); if (head.length) backend.write(head);
        socket.pipe(backend); backend.pipe(socket);
      });
      outgoing.end(); return true;
    },
    close() { for (const pending of requests) pending.destroy(); for (const socket of sockets) socket.destroy(); },
  };
}
