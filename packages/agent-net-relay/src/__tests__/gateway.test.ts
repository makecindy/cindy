/**
 * #16400: plain-HTTP relay gateway behind a trusted reverse proxy (e.g. 1Panel OpenResty)
 * must preserve X-Forwarded-Proto/Host and resolve the verified client IP from X-Forwarded-For,
 * while default (untrusted) mode keeps overwriting forwarded headers to prevent spoofing.
 * unit: loopback HTTP servers on ephemeral ports; no files or external network.
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startRelayGateway } from '../gateway.js';

const closers: Array<() => Promise<void>> = [];

async function startEchoServer() {
  const seen: Array<{ url: string; headers: IncomingMessage['headers'] }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}`, seen };
}

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
});

describe('startRelayGateway proxy header handling', () => {
  it('preserves X-Forwarded-Proto/Host and resolves verified client IP when trustProxy is true', async () => {
    const legacy = await startEchoServer();
    const agentNet = await startEchoServer();
    const gateway = await startRelayGateway({
      host: '127.0.0.1',
      port: 0,
      legacyUrl: legacy.url,
      agentNetUrl: agentNet.url,
      trustProxy: true,
      trustedProxies: ['172.18.0.0/16'],
    });
    closers.push(() => gateway.close());

    const resAgent = await fetch(`http://127.0.0.1:${gateway.port}/api/agent-net/info`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'relay.example.com',
        'x-forwarded-for': '198.51.100.9, 203.0.113.42, 172.18.0.2',
      },
    });
    expect(resAgent.status).toBe(200);
    const agentBody = (await resAgent.json()) as { headers: Record<string, string> };
    expect(agentBody.headers['x-forwarded-proto']).toBe('https');
    expect(agentBody.headers['x-forwarded-host']).toBe('relay.example.com');
    // Walks right past trusted 172.18.0.2 and stops at first untrusted hop (ignores spoofed 198.51.100.9).
    expect(agentBody.headers['x-forwarded-for']).toBe('203.0.113.42');

    const resLegacy = await fetch(`http://127.0.0.1:${gateway.port}/api/device-link/relay/info`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'relay.example.com',
        'x-forwarded-for': '203.0.113.7',
      },
    });
    expect(resLegacy.status).toBe(200);
    const legacyBody = (await resLegacy.json()) as { headers: Record<string, string> };
    expect(legacyBody.headers['x-forwarded-proto']).toBe('https');
    expect(legacyBody.headers['x-forwarded-for']).toBe('203.0.113.7');
  });

  it('overwrites forwarded headers by default when trustProxy is omitted', async () => {
    const legacy = await startEchoServer();
    const agentNet = await startEchoServer();
    const gateway = await startRelayGateway({
      host: '127.0.0.1',
      port: 0,
      legacyUrl: legacy.url,
      agentNetUrl: agentNet.url,
    });
    closers.push(() => gateway.close());

    const res = await fetch(`http://127.0.0.1:${gateway.port}/api/agent-net/info`, {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.99',
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { headers: Record<string, string> };
    expect(body.headers['x-forwarded-proto']).toBe('http');
    expect(body.headers['x-forwarded-for']).toBe('127.0.0.1');
  });
});
