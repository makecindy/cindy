import http from 'node:http';
import type { Duplex } from 'node:stream';
import type { TunnelSocket } from './tunnelSocket.js';

const FREE_SOCKET_MS = 4_000;
const MAX_POOLED_SOCKETS = 6;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const LOOPBACK_NAME = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/;

export interface WebProxyRoute {
  remoteOrigin: string;
  localOrigin: string;
  gatewayCookie: string;
  isolatedCookies: boolean;
}

export interface WebProxyEvents {
  failed(error: unknown, req: http.IncomingMessage, res: http.ServerResponse): void;
  movedAway(req: http.IncomingMessage, res: http.ServerResponse): void;
}

class TunnelAgent extends http.Agent {
  private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>();

  constructor(private readonly connect: () => TunnelSocket) {
    super({ keepAlive: true, maxSockets: MAX_POOLED_SOCKETS });
  }

  override createConnection(): Duplex {
    return this.connect();
  }

  override keepSocketAlive(socket: Duplex): boolean {
    const timer = setTimeout(() => socket.destroy(), FREE_SOCKET_MS);
    timer.unref?.();
    this.idle.set(socket, timer);
    return true;
  }

  override reuseSocket(socket: Duplex, request: http.ClientRequest): void {
    clearTimeout(this.idle.get(socket));
    super.reuseSocket(socket, request);
  }
}

export function createWebProxy(connect: () => TunnelSocket, route: () => WebProxyRoute, events: WebProxyEvents) {
  const agent = new TunnelAgent(connect);
  const fallbackCookieNames = new Map<string, string>();

  function cookieHeader(value: string): string {
    const { gatewayCookie, isolatedCookies } = route();
    const pairs: string[] = [];
    for (const part of value.split(';')) {
      const pair = part.trim();
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      if (name === gatewayCookie) continue;
      if (isolatedCookies) pairs.push(pair);
      else {
        const original = fallbackCookieNames.get(name);
        if (original) pairs.push(original + pair.slice(separator));
      }
    }
    return pairs.join('; ');
  }

  function toRemote(value: string): string {
    const { localOrigin, remoteOrigin } = route();
    return value === localOrigin || value.startsWith(`${localOrigin}/`) ? remoteOrigin + value.slice(localOrigin.length) : value;
  }

  function requestHeaders(req: http.IncomingMessage): string[] {
    const headers: string[] = ['Host', new URL(route().remoteOrigin).host];
    const named = new Set((req.headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
    const cookies: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const key = name.toLowerCase();
      const value = req.rawHeaders[i + 1]!;
      if (key === 'host' || HOP_BY_HOP.has(key) || named.has(key)) continue;
      if (key === 'cookie') cookies.push(cookieHeader(value));
      else headers.push(name, key === 'origin' || key === 'referer' ? toRemote(value) : value);
    }
    const cookie = cookies.filter(Boolean).join('; ');
    if (cookie) headers.push('Cookie', cookie);
    return headers;
  }

  function siteCookie(value: string): string | null {
    const { gatewayCookie, isolatedCookies } = route();
    const parts = value.split(';').filter((part, index) => index === 0 || !/^\s*domain\s*=/i.test(part));
    if (!isolatedCookies) {
      const pair = parts[0]!;
      const separator = pair.indexOf('=');
      if (separator <= 0) return null;
      const name = pair.slice(0, separator).trim();
      if (!name || name === gatewayCookie) return null;
      const scoped = `${name}__${gatewayCookie}`;
      fallbackCookieNames.set(scoped, name);
      parts[0] = scoped + pair.slice(separator);
    }
    return parts.join(';');
  }

  function location(value: string, requestUrl: string): string | null {
    const { localOrigin, remoteOrigin } = route();
    const target = URL.parse(value, new URL(requestUrl, remoteOrigin));
    if (!target) return value;
    const remote = new URL(remoteOrigin);
    const sameServer = target.protocol === remote.protocol && target.port === remote.port
      && (target.hostname === 'localhost' || target.hostname === '127.0.0.1');
    if (sameServer) return localOrigin + target.pathname + target.search + target.hash;
    return LOOPBACK_NAME.test(target.hostname) ? null : value;
  }

  function responseHeaders(res: http.IncomingMessage, requestUrl: string): string[] | null {
    const headers: string[] = [];
    const named = new Set((res.headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
    for (let i = 0; i < res.rawHeaders.length; i += 2) {
      const name = res.rawHeaders[i]!;
      const key = name.toLowerCase();
      const value = res.rawHeaders[i + 1]!;
      if (HOP_BY_HOP.has(key) || named.has(key) || key === 'strict-transport-security') continue;
      if (key === 'location') {
        const moved = location(value, requestUrl);
        if (moved === null) return null;
        headers.push(name, moved);
      } else if (key === 'set-cookie') {
        const cookie = siteCookie(value);
        if (cookie !== null) headers.push(name, cookie);
      } else headers.push(name, value);
    }
    return headers;
  }

  function forward(req: http.IncomingMessage, res: http.ServerResponse, retried = false): void {
    const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
    const headers = requestHeaders(req);
    if (req.headers['transfer-encoding'] !== undefined) headers.push('Transfer-Encoding', 'chunked');
    const upstream = http.request({ agent, method: req.method, path: req.url, headers, setHost: false });
    const abandon = () => upstream.destroy();
    res.once('close', abandon);
    upstream.once('response', (reply) => {
      const replyHeaders = responseHeaders(reply, req.url ?? '/');
      if (!replyHeaders) {
        reply.destroy();
        events.movedAway(req, res);
        return;
      }
      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, replyHeaders);
      res.flushHeaders();
      reply.on('error', () => res.destroy());
      reply.on('aborted', () => res.destroy());
      reply.pipe(res);
    });
    upstream.once('error', (error) => {
      res.off('close', abandon);
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!retried && !hasBody && upstream.reusedSocket && (req.method === 'GET' || req.method === 'HEAD')) {
        forward(req, res, true);
        return;
      }
      events.failed(error, req, res);
    });
    if (hasBody) req.pipe(upstream);
    else upstream.end();
  }

  function rawHead(reply: http.IncomingMessage, headers: string[]): string {
    const lines = [`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage ?? ''}`];
    for (let i = 0; i < headers.length; i += 2) lines.push(`${headers[i]}: ${headers[i + 1]}`);
    return `${lines.join('\r\n')}\r\n\r\n`;
  }

  function upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const tunnel = connect();
    const drop = () => {
      tunnel.destroy();
      socket.destroy();
    };
    socket.on('error', drop);
    socket.on('close', drop);
    tunnel.on('error', drop);
    tunnel.on('close', drop);
    const upstream = http.request({
      createConnection: () => tunnel, method: req.method, path: req.url, setHost: false,
      headers: [...requestHeaders(req), 'Connection', 'Upgrade', 'Upgrade', req.headers.upgrade ?? 'websocket'],
    });
    upstream.once('error', drop);
    upstream.once('response', (reply) => {
      reply.resume();
      socket.end(rawHead(reply, ['Connection', 'close', 'Content-Length', '0']));
    });
    upstream.once('upgrade', (reply, remote, remoteHead) => {
      const headers = responseHeaders(reply, req.url ?? '/') ?? [];
      socket.write(rawHead(reply, [...headers, 'Connection', 'Upgrade', 'Upgrade', reply.headers.upgrade ?? 'websocket']));
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    });
    upstream.end();
  }

  return { forward, upgrade, close: () => agent.destroy() };
}
