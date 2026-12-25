import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { authorizedFetch, login } from '../oauth.js';
import { AppConnection } from '../connection.js';

it.each([
  { status: 500, error: 'server_error' },
  { status: 429, error: 'too_many_requests' },
])('keeps the stored grant when refreshing fails temporarily with HTTP $status $error and retries on the next request', async ({ status, error }) => {
  let origin = '';
  let refreshFailed = false;
  let refreshCalls = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (value: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/metadata') return json({ resource: origin + '/mcp', authorization_servers: [origin] });
    if (req.url === '/.well-known/oauth-authorization-server') return json({
      issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
      registration_endpoint: origin + '/register', response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    });
    if (req.url === '/register') return json({ ...JSON.parse(body), client_id: 'public' });
    if (req.url === '/token') {
      const params = new URLSearchParams(body);
      if (params.get('grant_type') === 'refresh_token') {
        refreshCalls++;
        if (refreshFailed) {
          res.statusCode = status;
          return json({ error });
        }
        return json({ access_token: 'renewed', token_type: 'Bearer', refresh_token: 'renew', expires_in: 3600 });
      }
      return json({ access_token: 'access', token_type: 'Bearer', refresh_token: 'renew', expires_in: 3600 });
    }
    if (req.headers.authorization !== 'Bearer access' && req.headers.authorization !== 'Bearer renewed') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer resource_metadata="' + origin + '/metadata"' }).end();
      return;
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const { method, id } = JSON.parse(body);
    if (id == null) return void res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'assets', inputSchema: { type: 'object' } }] } : { content: [] };
    json({ jsonrpc: '2.0', id, result });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  let now = Date.now();
  let saved = '';
  let opens = 0;
  const oauth = {
    login, fetch: authorizedFetch,
    read: () => saved, write: (value: string) => { saved = value; }, now: () => now,
    open: async (url: URL) => {
      opens++;
      const params = url.searchParams;
      const callback = params.get('redirect_uri')!;
      expect((await fetch(callback + '?state=' + params.get('state') + '&code=valid')).ok).toBe(true);
    },
  };
  const connection = new AppConnection({ id: 'assets', transport: 'http', url: origin + '/mcp', oauth });
  try {
    await connection.authorize();
    expect(opens).toBe(1);
    now += 3601_000;
    refreshFailed = true;
    await expect(connection.tools()).rejects.toThrow();
    expect(refreshCalls).toBe(1);
    expect(saved).not.toBe('');
    refreshFailed = false;
    expect((await connection.tools())[0]?.name).toBe('assets');
    expect(opens).toBe(1);
  } finally {
    await connection.close();
    server.closeAllConnections();
    server.close();
  }
});
