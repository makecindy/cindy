import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { authorizedFetch, login } from '../oauth.js';
import { AppConnection } from '../connection.js';

const documentUrl = new URL('../../../../../../deploy/oauth/mcp-client.json', import.meta.url);
const clientDocument = JSON.parse(readFileSync(documentUrl, 'utf8'));

it.each([
  { transport: 'http', cimd: false, registration: true },
  { transport: 'sse', cimd: false, registration: true },
  { transport: 'http', cimd: true, registration: false },
  { transport: 'http', cimd: true, registration: true },
  { transport: 'http', cimd: false, registration: false },
] as const)('handles $transport OAuth with CIMD=$cimd and registration=$registration', async ({ transport, cimd, registration }) => {
  const clientId = cimd ? clientDocument.client_id : 'public';
  let registrations = 0;
  let origin = '', saved = '', opens = 0, challenge = '', refreshes = 0;
  let mismatch = true, requireTenant = false;
  let stream: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (value: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/metadata') return json({ resource: origin + (mismatch ? '/other' : '/mcp'), authorization_servers: [origin] });
    if (req.url === '/.well-known/oauth-authorization-server') return json({
      issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
      registration_endpoint: registration ? origin + '/register' : undefined,
      client_id_metadata_document_supported: cimd, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
    if (req.url === '/register') {
      registrations++;
      return json({ ...JSON.parse(body), client_id: 'public' });
    }
    if (req.url === '/token') {
      const params = new URLSearchParams(body);
      if (params.get('client_id') !== clientId) return void res.writeHead(400).end();
      const refresh = params.get('refresh_token') === 'renew';
      if (params.get('resource') !== origin + '/mcp' || (refresh ? ++refreshes > 1 :
        params.get('code') !== 'valid' || createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== challenge)) {
        res.statusCode = 400;
        return json({ error: 'invalid_grant' });
      }
      return json({ access_token: 'access', token_type: 'Bearer', refresh_token: 'renew', expires_in: 3600 });
    }
    if (req.url === '/mcp' && requireTenant && req.headers['x-tenant'] !== 'example') return void res.writeHead(403).end();
    if (req.headers.authorization !== 'Bearer access') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer resource_metadata="' + origin + '/metadata"' }).end();
      return;
    }
    if (req.method === 'GET' && transport === 'sse') {
      stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const { method, id } = JSON.parse(body);
    if (id == null) return void res.writeHead(202).end();
    const tool = { name: 'assets', inputSchema: { type: 'object' }, ...(transport === 'http' ? {
      outputSchema: { type: 'object', properties: { asset: true } },
    } : {}) };
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
      : method === 'tools/list' ? { tools: [tool, { name: 'ordinary', inputSchema: { type: 'object' } }] }
        : { content: [], ...(transport === 'http' ? { structuredContent: { asset: ['example'] } } : {}) };
    const reply = { jsonrpc: '2.0', id, result };
    if (!stream) return json(reply);
    stream.write('event: message\ndata: ' + JSON.stringify(reply) + '\n\n');
    res.writeHead(202).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  let now = Date.now();
  const config = { id: 'assets', transport, url: origin + '/mcp' };
  const oauth = {
    login, fetch: authorizedFetch,
    read: () => saved, write: (value: string) => { saved = value; }, now: () => now,
    open: async (url: URL) => {
      opens++;
      const params = url.searchParams;
      expect(params.get('client_id')).toBe(clientId);
      expect(params.get('resource')).toBe(config.url);
      expect(params.get('code_challenge_method')).toBe('S256');
      challenge = params.get('code_challenge')!;
      const callback = params.get('redirect_uri')!;
      if (cimd) {
        const redirect = new URL(callback);
        redirect.port = '';
        expect(clientDocument.redirect_uris).toContain(redirect.href);
        expect(clientDocument.token_endpoint_auth_method).toBe('none');
      }
      expect((await fetch(callback + '?state=wrong&code=bad')).status).toBe(400);
      expect((await fetch(callback + '/other?state=' + params.get('state') + '&code=bad')).status).toBe(400);
      expect((await fetch(callback + '?state=' + params.get('state') + '&code=valid')).ok).toBe(true);
    },
  };
  const connection = new AppConnection({ ...config, oauth });
  try {
    await expect(connection.getClient()).rejects.toThrow();
    await expect(connection.authorize()).rejects.toThrow('MCP_OAUTH_INVALID');
    expect(opens).toBe(0);
    expect(saved).toBe('');
    mismatch = false;
    if (!cimd && !registration) {
      await expect(connection.authorize()).rejects.toThrow('MCP_OAUTH_INVALID');
      expect(registrations).toBe(0);
      expect(opens).toBe(0);
      expect(saved).toBe('');
      return;
    }
    await connection.authorize();
    expect(registrations).toBe(cimd ? 0 : 1);
    const client = await connection.getClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['assets', 'ordinary']);
    if (transport === 'http') expect(tools[0]?.outputSchema?.properties).toEqual({ asset: {} });
    now += 3601_000;
    const result = await client.callTool({ name: 'assets' });
    expect(result.content).toEqual([]);
    if (transport === 'http') expect(result.structuredContent).toEqual({ asset: ['example'] });
    expect(refreshes).toBe(1);
    now += 3601_000;
    await expect(client.listTools()).rejects.toThrow();
    expect(saved).toBe('');
    expect(opens).toBe(1);
    await connection.close();
    const retry = new AppConnection({ ...config, oauth });
    try { await retry.authorize(); expect(opens).toBe(2); } finally { await retry.close(); }
    now += 3601_000;
    const direct = new AppConnection({ ...config, oauth });
    try {
      await direct.authorize();
      expect(refreshes).toBe(3);
      expect(opens).toBe(3);
      expect((await (await direct.getClient()).listTools()).tools[0]?.name).toBe('assets');
    } finally {
      await direct.close();
    }
    const switchAccount = new AppConnection({ ...config, oauth });
    try {
      await switchAccount.authorize();
      expect(opens).toBe(4);
    } finally {
      await switchAccount.close();
    }
    requireTenant = true;
    const tenant = new AppConnection({ ...config, headers: { 'X-Tenant': 'example' }, oauth });
    try {
      await tenant.authorize();
      expect(opens).toBe(5);
      expect((await (await tenant.getClient()).listTools()).tools[0]?.name).toBe('assets');
    } finally {
      await tenant.close();
    }
  } finally {
    await connection.close();
    server.closeAllConnections();
    server.close();
  }
});

it('preserves Accept: text/event-stream and custom headers during SSE OAuth authorization and connection', async () => {
  let origin = '';
  let saved = '';
  let challenge = '';
  let stream: ServerResponse | undefined;
  const seenAccepts: Array<string | undefined> = [];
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
      if (params.get('resource') !== origin + '/mcp' ||
          createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== challenge) {
        res.statusCode = 400;
        return json({ error: 'invalid_grant' });
      }
      return json({ access_token: 'access', token_type: 'Bearer', refresh_token: 'renew', expires_in: 3600 });
    }
    if (req.method === 'GET') {
      seenAccepts.push(req.headers.accept);
      if (!(req.headers.accept ?? '').includes('text/event-stream')) {
        res.writeHead(406).end('Not Acceptable');
        return;
      }
    }
    if (req.headers['x-tenant'] !== 'example') return void res.writeHead(403).end();
    if (req.headers.authorization !== 'Bearer access') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer resource_metadata="' + origin + '/metadata"' }).end();
      return;
    }
    if (req.method === 'GET') {
      stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const { method, id } = JSON.parse(body);
    if (id == null) return void res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'list_models', inputSchema: { type: 'object' } }] }
      : { content: [] };
    const reply = { jsonrpc: '2.0', id, result };
    if (!stream) return json(reply);
    stream.write('event: message\ndata: ' + JSON.stringify(reply) + '\n\n');
    res.writeHead(202).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const oauth = {
    login, fetch: authorizedFetch,
    read: () => saved, write: (value: string) => { saved = value; }, now: () => Date.now(),
    open: async (url: URL) => {
      challenge = url.searchParams.get('code_challenge')!;
      const callback = url.searchParams.get('redirect_uri')!;
      expect((await fetch(callback + '?state=' + url.searchParams.get('state') + '&code=valid')).ok).toBe(true);
    },
  };
  const connection = new AppConnection({
    id: 'sse_strict', transport: 'sse', url: origin + '/mcp', headers: { 'X-Tenant': 'example' }, oauth,
  });
  try {
    await connection.authorize();
    expect((await connection.tools()).map(tool => tool.name)).toEqual(['list_models']);
    expect(seenAccepts.length).toBeGreaterThanOrEqual(2);
    expect(seenAccepts.every(accept => accept?.includes('text/event-stream'))).toBe(true);
  } finally {
    await connection.close();
    server.closeAllConnections();
    server.close();
  }
});
