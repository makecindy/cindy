import dns from 'node:dns';
import { createServer as createHttpServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAnthropicCompatProxy } from './server.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import { startSocks5Stub } from './test-socks5-stub.js';
import type { ProxyHandle } from './types.js';

describe('anthropic-compat-proxy outbound proxy wiring', () => {
  let proxy: ProxyHandle | null = null;
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    if (proxy) { await proxy.dispose(); proxy = null; }
    await closeTestConnections();
    while (cleanups.length) await cleanups.pop()!();
  });

  it('forwards http upstreams via absolute-form request to the outbound proxy', async () => {
    const seen: Array<{ url: string; host?: string; proxyAuth?: string; rawHeaders: string[] }> = [];
    const miniProxy = createHttpServer((req, res) => {
      seen.push({
        url: req.url ?? '',
        host: req.headers.host,
        proxyAuth: req.headers['proxy-authorization'] as string | undefined,
        rawHeaders: [...req.rawHeaders],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via: 'outbound-proxy' }));
    });
    const miniProxyPort = await listenOnAvailableLoopbackPort(miniProxy);
    cleanups.push(() => new Promise<void>((r) => miniProxy.close(() => r())));

    proxy = await createAnthropicCompatProxy({
      upstream: 'http://upstream.invalid:8080/v1',
      transformRequest: [],
      routingTransform: () => ({
        headerOverride: { 'Proxy-Authorization': 'Basic c3Bvb2ZlZDpzcG9vZmVk' },
      }),
      resolveOutboundProxy: () => `http://user:secret@127.0.0.1:${miniProxyPort}`,
    });

    const res = await fetch(`${proxy.url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ via: 'outbound-proxy' });

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://upstream.invalid:8080/v1/messages');
    expect(seen[0].host).toBe('upstream.invalid:8080');
    const expectedProxyAuth = `Basic ${Buffer.from('user:secret').toString('base64')}`;
    expect(seen[0].proxyAuth).toBe(expectedProxyAuth);
    const wireProxyAuth: string[] = [];
    for (let i = 0; i < seen[0].rawHeaders.length; i += 2) {
      if (seen[0].rawHeaders[i]!.toLowerCase() === 'proxy-authorization') {
        wireProxyAuth.push(`${seen[0].rawHeaders[i]}:${seen[0].rawHeaders[i + 1]}`);
      }
    }
    expect(wireProxyAuth).toEqual([`proxy-authorization:${expectedProxyAuth}`]);
  });

  it('routes https upstreams through a CONNECT tunnel to the outbound proxy', async () => {
    const connects: string[] = [];
    const miniProxy = createHttpServer();
    miniProxy.on('connect', (req, clientSocket) => {
      connects.push(req.url ?? '');
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    const miniProxyPort = await listenOnAvailableLoopbackPort(miniProxy);
    cleanups.push(() => new Promise<void>((r) => miniProxy.close(() => r())));

    proxy = await createAnthropicCompatProxy({
      upstream: 'https://upstream.invalid',
      transformRequest: [],
      resolveOutboundProxy: () => `http://127.0.0.1:${miniProxyPort}`,
    });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { message: string } };
    expect(body.error.message).toContain('upstream unreachable');
    expect(body.error.message).toContain('CONNECT');
    expect(connects).toEqual(['upstream.invalid:443']);
  });

  it('classifies a closed loopback HTTP CONNECT proxy port as upstream_loopback_refused (#4100)', async () => {
    const placeholder = createHttpServer();
    const closedPort = await listenOnAvailableLoopbackPort(placeholder);
    await new Promise<void>((r) => placeholder.close(() => r()));

    proxy = await createAnthropicCompatProxy({
      upstream: 'https://upstream.invalid',
      transformRequest: [],
      resolveOutboundProxy: () => `http://127.0.0.1:${closedPort}`,
    });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { code?: string; message: string } };
    expect(body.error.code).toBe('upstream_loopback_refused');
    expect(body.error.message).toContain(`outbound proxy at 127.0.0.1:${closedPort}`);
    expect(body.error.message).toContain('nothing is listening');
  });

  it('classifies a closed loopback SOCKS5 proxy port as upstream_loopback_refused (#4100)', async () => {
    const placeholder = createHttpServer();
    const closedPort = await listenOnAvailableLoopbackPort(placeholder);
    await new Promise<void>((r) => placeholder.close(() => r()));

    proxy = await createAnthropicCompatProxy({
      upstream: 'http://upstream.invalid:8080/v1',
      transformRequest: [],
      resolveOutboundProxy: () => `socks5://127.0.0.1:${closedPort}`,
    });

    const res = await fetch(`${proxy.url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { code?: string; message: string } };
    expect(body.error.code).toBe('upstream_loopback_refused');
    expect(body.error.message).toContain(`outbound proxy at 127.0.0.1:${closedPort}`);
  });

  it('tunnels upstreams through SOCKS5 and hands the domain to the proxy unresolved', async () => {
    const seen: Array<{ url: string; host?: string }> = [];
    const upstream = createHttpServer((req, res) => {
      seen.push({ url: req.url ?? '', host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via: 'socks5' }));
    });
    const upstreamPort = await listenOnAvailableLoopbackPort(upstream);
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const stub = await startSocks5Stub({ tunnelToPort: upstreamPort });
    cleanups.push(() => stub.close());

    proxy = await createAnthropicCompatProxy({
      upstream: 'http://upstream.invalid:8080/v1',
      transformRequest: [],
      resolveOutboundProxy: () => `socks5://127.0.0.1:${stub.port}`,
    });

    const res = await fetch(`${proxy.url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ via: 'socks5' });

    expect(stub.requests).toEqual([{ atyp: 0x03, host: 'upstream.invalid', port: 8080 }]);
    expect(seen).toEqual([{ url: '/v1/messages', host: 'upstream.invalid:8080' }]);
  });

  it('encodes IPv6 literal upstreams as ATYP=0x04 through the whole forward path', async () => {
    const stub = await startSocks5Stub({ replyCode: 0x05 });
    cleanups.push(() => stub.close());

    proxy = await createAnthropicCompatProxy({
      upstream: 'http://[2001:db8::1]:8080',
      transformRequest: [],
      resolveOutboundProxy: () => `socks5://127.0.0.1:${stub.port}`,
    });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(502);
    expect(stub.requests).toEqual([{ atyp: 0x04, host: '2001:db8:0:0:0:0:0:1', port: 8080 }]);
  });

  it('never consults the resolver for loopback upstreams', async () => {
    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });
    const upstreamPort = await listenOnAvailableLoopbackPort(upstream);
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));

    const resolver = vi.fn(() => 'http://127.0.0.1:1');
    proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      resolveOutboundProxy: resolver,
    });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('falls back to direct connection when the resolver throws or returns unsupported urls', async () => {
    const realLookup = dns.lookup;
    vi.spyOn(dns, 'lookup').mockImplementation(((hostname: string, options: unknown, callback?: unknown) => {
      const cb = (typeof options === 'function' ? options : callback) as (err: NodeJS.ErrnoException | null) => void;
      if (!hostname.endsWith('.invalid')) {
        return (realLookup as (...args: unknown[]) => unknown)(hostname, options, callback);
      }
      const err: NodeJS.ErrnoException = Object.assign(
        new Error(`getaddrinfo ENOTFOUND ${hostname}`),
        { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname },
      );
      queueMicrotask(() => cb(err));
    }) as typeof dns.lookup);
    cleanups.push(() => { vi.restoreAllMocks(); });

    const warns: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: 'http://upstream.invalid:8080',
      transformRequest: [],
      resolveOutboundProxy: () => { throw new Error('resolver boom'); },
      logger: { warn: (msg) => { warns.push(msg); } },
    });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res.status).toBe(502);
    expect((await res.json() as { error: { message: string } }).error.message).toContain('upstream unreachable');
    expect(warns.some((m) => m.includes('outbound proxy resolver threw'))).toBe(true);

    await proxy.dispose();
    await closeTestConnections();

    const warns2: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: 'http://upstream.invalid:8080',
      transformRequest: [],
      resolveOutboundProxy: () => 'socks4://127.0.0.1:1080',
      logger: { warn: (msg) => { warns2.push(msg); } },
    });
    const res2 = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(res2.status).toBe(502);
    expect((await res2.json() as { error: { message: string } }).error.message).toContain('upstream unreachable');
    expect(warns2.some((m) => m.includes('unsupported outbound proxy url'))).toBe(true);
  });
});
