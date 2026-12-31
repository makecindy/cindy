import { createServer, type RequestOptions, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAnthropicCompatProxy } from './server.js';
import { closeTestConnections, fetchOverTestConnections as fetch, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import type { ProxyHandle } from './types.js';

const loopbackUpstream = vi.hoisted(() => ({ port: 0 }));

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const deliverToLoopbackUpstream = actual.request as (...args: unknown[]) => ReturnType<typeof actual.request>;
  return {
    ...actual,
    request: ((options: RequestOptions, ...rest: unknown[]) =>
      deliverToLoopbackUpstream({ ...options, hostname: '127.0.0.1', port: loopbackUpstream.port }, ...rest)
    ) as typeof actual.request,
  };
});

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  const deliverToLoopbackUpstream = http.request as (...args: unknown[]) => ReturnType<typeof http.request>;
  return {
    ...actual,
    request: ((options: RequestOptions, ...rest: unknown[]) =>
      deliverToLoopbackUpstream({ ...options, hostname: '127.0.0.1', port: loopbackUpstream.port }, ...rest)
    ) as typeof actual.request,
  };
});

describe('anthropic-compat-proxy upstream Host header', () => {
  let upstream: Server | null = null;
  let proxy: ProxyHandle | null = null;
  const receivedHosts: Array<string | undefined> = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      receivedHosts.push(req.headers.host);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    loopbackUpstream.port = await listenOnAvailableLoopbackPort(upstream);
  });

  afterEach(async () => {
    if (proxy) { await proxy.dispose(); proxy = null; }
    await closeTestConnections();
    receivedHosts.length = 0;
  });

  afterAll(async () => {
    const closing = upstream;
    upstream = null;
    if (closing) await new Promise<void>((resolve) => closing.close(() => resolve()));
  });

  it.each([
    { upstreamUrl: 'http://upstream.invalid:8080/v1', host: 'upstream.invalid:8080' },
    { upstreamUrl: 'https://upstream.invalid:8443/v1', host: 'upstream.invalid:8443' },
    { upstreamUrl: 'http://upstream.invalid/v1', host: 'upstream.invalid' },
    { upstreamUrl: 'https://upstream.invalid/v1', host: 'upstream.invalid' },
    { upstreamUrl: 'http://[2001:db8::1]:8080/v1', host: '[2001:db8::1]:8080' },
    { upstreamUrl: 'https://[2001:db8::1]/v1', host: '[2001:db8::1]' },
  ])('sends Host $host when forwarding directly to $upstreamUrl (#23520)', async ({ upstreamUrl, host }) => {
    proxy = await createAnthropicCompatProxy({ upstream: upstreamUrl, transformRequest: [] });

    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(receivedHosts).toEqual([host]);
  });
});
