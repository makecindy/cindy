import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { authorizedFetch, login, type McpOAuth } from '../oauth.js';

type Grant = {
  client: { client_id: string };
  tokens: {
    access_token: string;
    token_type: string;
    refresh_token: string;
    expires_in: number;
  };
  metadata: {
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
    response_types_supported: string[];
    code_challenge_methods_supported: string[];
    token_endpoint_auth_methods_supported: string[];
  };
  resource: string;
  expires: number;
};

function grant(origin: string, tokens: Partial<Grant['tokens']> = {}, expires = Date.now() + 3600_000): Grant {
  return {
    client: { client_id: 'public' },
    tokens: {
      access_token: 'access-1',
      token_type: 'Bearer',
      refresh_token: 'renew-1',
      expires_in: 3600,
      ...tokens,
    },
    metadata: {
      issuer: origin,
      authorization_endpoint: origin + '/authorize',
      token_endpoint: origin + '/token',
      registration_endpoint: origin + '/register',
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    },
    resource: origin + '/mcp',
    expires,
  };
}

function makePorts(initialGrant: Grant) {
  let value = JSON.stringify(initialGrant);
  let relogin = false;
  const writes: string[] = [];
  let markCalls = 0;
  const port = {
    login,
    fetch: authorizedFetch,
    now: () => Date.now(),
    read: () => (relogin ? '' : value),
    write: (next: string) => {
      value = next;
      relogin = false;
      writes.push(next);
    },
    open: async () => {},
    markRelogin: () => {
      value = '';
      relogin = true;
      markCalls += 1;
    },
  } satisfies McpOAuth;
  return {
    port,
    writes,
    get relogin() {
      return relogin;
    },
    get markCalls() {
      return markCalls;
    },
  };
}

async function startServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    await handler(req, body, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  return {
    origin,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

it('refreshes once for concurrent 401 responses and saves the rotated refresh token', async () => {
  let unauthorized = 0;
  let refreshCalls = 0;
  const tokenRequests: URLSearchParams[] = [];
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  const server = await startServer(async (req, body, res) => {
    if (req.url === '/mcp') {
      if (req.headers.authorization === 'Bearer access-2') {
        res.end('ok');
        return;
      }
      unauthorized += 1;
      res.writeHead(401).end();
      if (unauthorized >= 2) releaseRefresh();
      return;
    }
    if (req.url === '/token') {
      refreshCalls += 1;
      tokenRequests.push(new URLSearchParams(body));
      await refreshGate;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        access_token: 'access-2',
        token_type: 'Bearer',
        refresh_token: 'renew-2',
        expires_in: 3600,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  const ports = makePorts(grant(server.origin));
  try {
    const responses = await Promise.all([
      authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp'),
      authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp'),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(unauthorized).toBe(2);
    expect(refreshCalls).toBe(1);
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.get('grant_type')).toBe('refresh_token');
    expect(tokenRequests[0]?.get('refresh_token')).toBe('renew-1');
    expect(tokenRequests[0]?.get('resource')).toBe(server.origin + '/mcp');
    expect(ports.writes).toHaveLength(1);
    expect(JSON.parse(ports.writes[0]!).tokens).toMatchObject({
      access_token: 'access-2',
      refresh_token: 'renew-2',
    });
  } finally {
    await server.close();
  }
});

it('clears rejected credentials, marks relogin, and does not retry forever after a 401', async () => {
  let refreshCalls = 0;
  const authSeen: Array<string | null> = [];
  const server = await startServer(async (req, _body, res) => {
    if (req.url === '/mcp') {
      authSeen.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : null);
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/token') {
      refreshCalls += 1;
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    res.writeHead(404).end();
  });
  const ports = makePorts(grant(server.origin));
  try {
    const first = await authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp');
    expect(first.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(ports.markCalls).toBe(1);
    expect(ports.relogin).toBe(true);
    expect(ports.port.read()).toBe('');

    const second = await authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp');
    expect(second.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(authSeen).toEqual(['Bearer access-1', null]);
  } finally {
    await server.close();
  }
});

it('marks relogin when a refreshed token is rejected again', async () => {
  let refreshCalls = 0;
  const authSeen: Array<string | null> = [];
  const server = await startServer(async (req, _body, res) => {
    if (req.url === '/mcp') {
      authSeen.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : null);
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/token') {
      refreshCalls += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        access_token: 'access-2',
        token_type: 'Bearer',
        refresh_token: 'renew-2',
        expires_in: 3600,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  const ports = makePorts(grant(server.origin));
  try {
    const response = await authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp');
    expect(response.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(authSeen).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(ports.markCalls).toBe(1);
    expect(ports.relogin).toBe(true);
    expect(ports.port.read()).toBe('');
  } finally {
    await server.close();
  }
});

it('marks relogin when refreshing an expired grant is rejected', async () => {
  let refreshCalls = 0;
  const server = await startServer(async (req, _body, res) => {
    if (req.url === '/token') {
      refreshCalls += 1;
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    res.writeHead(200).end('unexpected');
  });
  const ports = makePorts(grant(server.origin, {}, Date.now() - 1000));
  try {
    await expect(
      authorizedFetch(new URL(server.origin + '/mcp'), ports.port, server.origin + '/mcp'),
    ).rejects.toThrow('MCP_OAUTH_REQUIRED');
    expect(refreshCalls).toBe(1);
    expect(ports.markCalls).toBe(1);
    expect(ports.relogin).toBe(true);
    expect(ports.port.read()).toBe('');
  } finally {
    await server.close();
  }
});
