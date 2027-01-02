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

type MovedTokenEndpoint = {
  newEndpointError?: { status: number; error: string };
  advertiseMoved: boolean;
  equivalentSpelling?: (origin: string) => string;
};

async function startMovedTokenEndpointServer({ newEndpointError, advertiseMoved, equivalentSpelling }: MovedTokenEndpoint) {
  let origin = '';
  let tokenPath = '/token-old';
  let oldEndpointBroken = false;
  let spellTokenEndpointEquivalently = false;
  const refreshCalls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (value: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/metadata') return json({ resource: origin + '/mcp', authorization_servers: [origin] });
    if (req.url === '/.well-known/oauth-authorization-server') return json({
      issuer: origin, authorization_endpoint: origin + '/authorize',
      token_endpoint: spellTokenEndpointEquivalently && equivalentSpelling ? equivalentSpelling(origin) : origin + tokenPath,
      registration_endpoint: origin + '/register', response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    });
    if (req.url === '/register') return json({ ...JSON.parse(body), client_id: 'public' });
    if (req.url === '/token-old' || req.url === '/token-new') {
      const params = new URLSearchParams(body);
      if (params.get('grant_type') === 'refresh_token') {
        refreshCalls.push(req.url);
        if (req.url === '/token-old' && oldEndpointBroken) {
          res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html>not found</html>');
          return;
        }
        if (req.url === '/token-new' && newEndpointError) {
          res.statusCode = newEndpointError.status;
          return json({ error: newEndpointError.error });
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
  const oauth = {
    login, fetch: authorizedFetch,
    read: () => saved, write: (value: string) => { saved = value; }, now: () => now,
    open: async (url: URL) => {
      const params = url.searchParams;
      expect((await fetch(params.get('redirect_uri')! + '?state=' + params.get('state') + '&code=valid')).ok).toBe(true);
    },
  };
  const connection = new AppConnection({ id: 'assets', transport: 'http', url: origin + '/mcp', oauth });
  return {
    connection, refreshCalls, saved: () => saved,
    async expireAfterProviderMovedTokenEndpoint() {
      now += 3601_000;
      oldEndpointBroken = true;
      spellTokenEndpointEquivalently = true;
      if (advertiseMoved) tokenPath = '/token-new';
    },
    async close() {
      await connection.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

it('rediscovers the authorization server metadata once and renews on the moved token endpoint', async () => {
  const fixture = await startMovedTokenEndpointServer({ advertiseMoved: true });
  try {
    await fixture.connection.authorize();
    await fixture.expireAfterProviderMovedTokenEndpoint();
    expect((await fixture.connection.tools())[0]?.name).toBe('assets');
    expect(fixture.refreshCalls).toEqual(['/token-old', '/token-new']);
    expect(JSON.parse(fixture.saved()).metadata.token_endpoint).toMatch(/\/token-new$/);
  } finally {
    await fixture.close();
  }
});

it('keeps treating the failure as temporary and retries only once when rediscovery finds the same token endpoint', async () => {
  const fixture = await startMovedTokenEndpointServer({ advertiseMoved: false });
  try {
    await fixture.connection.authorize();
    const before = fixture.saved();
    await fixture.expireAfterProviderMovedTokenEndpoint();
    await expect(fixture.connection.tools()).rejects.toThrow();
    expect(fixture.refreshCalls).toEqual(['/token-old']);
    expect(fixture.saved()).toBe(before);
  } finally {
    await fixture.close();
  }
});

it.each([
  { spelling: 'a shorthand IPv4 host', equivalentSpelling: (origin: string) => origin.replace('127.0.0.1', '127.1') + '/token-old' },
  { spelling: 'dot segments in the path', equivalentSpelling: (origin: string) => origin + '/./token-old' },
])('does not retry when rediscovery only changes the spelling of the token endpoint with $spelling', async ({ equivalentSpelling }) => {
  const fixture = await startMovedTokenEndpointServer({ advertiseMoved: false, equivalentSpelling });
  try {
    await fixture.connection.authorize();
    const before = fixture.saved();
    await fixture.expireAfterProviderMovedTokenEndpoint();
    await expect(fixture.connection.tools()).rejects.toThrow();
    expect(fixture.refreshCalls).toEqual(['/token-old']);
    expect(fixture.saved()).toBe(before);
  } finally {
    await fixture.close();
  }
});

it('clears the grant when the rediscovered token endpoint rejects the refresh token', async () => {
  const fixture = await startMovedTokenEndpointServer({
    advertiseMoved: true, newEndpointError: { status: 400, error: 'invalid_grant' },
  });
  try {
    await fixture.connection.authorize();
    await fixture.expireAfterProviderMovedTokenEndpoint();
    await expect(fixture.connection.tools()).rejects.toThrow();
    expect(fixture.refreshCalls).toEqual(['/token-old', '/token-new']);
    expect(fixture.saved()).toBe('');
  } finally {
    await fixture.close();
  }
});
