import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ upstream: '' }));
vi.mock('../runtime-configs', () => ({ claudeUpstreamEndpoint: () => state.upstream }));

describe('the desktop Claude proxy built from the shared core', () => {
  const requests: Array<{ url?: string; key?: string | string[]; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      requests.push({ url: req.url, key: req.headers['x-api-key'], body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const savedProxyEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      savedProxyEnv[key] = process.env[key];
      delete process.env[key];
    }
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    state.upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [key, value] of Object.entries(savedProxyEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('resolves a loopback launch endpoint, forwards locally, and retains metadata snapshots after dispose', async () => {
    const proxy = await import('../anthropic-compat-proxy-host.js');
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    expect(proxy.getClaudeEndpoint()).toBe(state.upstream);
    const endpoint = new URL(await proxy.resolveClaudeAgentEndpoint());
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(true);
    expect(endpoint.hostname).toBe('127.0.0.1');
    expect(endpoint.origin).not.toBe(new URL(state.upstream).origin);

    const response = await fetch(new URL('/v1/messages', endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'fake-gateway-key', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    expect((await response.json() as { id: string }).id).toBe('msg_fixture');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: '/v1/messages', key: 'fake-gateway-key' });
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ model: 'claude-sonnet-4-5' });

    await proxy.disposeAnthropicCompatProxy();
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    expect(proxy.getClaudeEndpoint()).toBe(state.upstream);
  }, 60_000);
});
