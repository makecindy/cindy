import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  owner: {} as object | null,
  secrets: new Map<string, string>(),
  token: null as string | null,
  failRead: false,
  failWrite: false,
  log: { warn: vi.fn(), info: vi.fn() },
}));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
  },
  shell: { openExternal: vi.fn() },
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => state.owner,
}));
vi.mock('../../maker-host/custom-mcp-store.desktop.js', () => ({
  getCustomMcpServer: vi.fn(),
}));
vi.mock('../../plugin-oauth/identityStore.js', () => ({
  oauthSecureStorageAvailable: () => true,
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: () => state.token,
  customMcpOAuthStorage: (digest: string) => ({
    read: () => {
      if (state.failRead) throw new Error('safeStorage decryption failed');
      return state.secrets.get(digest) ?? '';
    },
    write: (value: string) => {
      if (state.failWrite) throw new Error('MCP_OAUTH_STORAGE_FAILED');
      if (value) state.secrets.set(digest, value);
      else state.secrets.delete(digest);
    },
  }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => state.log,
}));

import { AppConnection } from '../../mcp-apps/connection.js';
import { getCustomMcpServer } from '../../maker-host/custom-mcp-store.desktop.js';
import { McpToolSchemaError } from '../../../shared/customMcp.js';
import { authorizeMcp, desktopMcpOAuth, forgetMcpOAuth, setMcpOAuthReloginListener } from '../mcpOAuth.desktop.js';

afterEach(() => {
  setMcpOAuthReloginListener(undefined);
  state.owner = {};
  state.secrets.clear();
  state.failRead = false;
  state.failWrite = false;
  state.log.warn.mockClear();
  vi.restoreAllMocks();
});

it('keeps discovery schema failures distinct from authorization failures', async () => {
  const config = { id: 'tools', name: 'Tools', transport: 'http' as const, url: 'https://example.test/mcp', headers: {} };
  vi.mocked(getCustomMcpServer).mockResolvedValue(config);
  desktopMcpOAuth(config)!.write('fixture grant');
  const authorize = vi.spyOn(AppConnection.prototype, 'authorize').mockResolvedValue(undefined);
  const schemaError = new McpToolSchemaError();
  const tools = vi.spyOn(AppConnection.prototype, 'tools').mockRejectedValue(schemaError);

  await expect(authorizeMcp(config)).rejects.toBe(schemaError);
  expect(desktopMcpOAuth(config)?.state()).toBe('connected');
  expect(tools).toHaveBeenCalledOnce();
  expect(state.log.warn.mock.calls).toEqual([['tools/list MCP_TOOL_SCHEMA_INVALID']]);

  authorize.mockRejectedValueOnce(new Error('authorization challenge failed'));
  await expect(authorizeMcp(config)).rejects.toThrow('MCP_OAUTH_FAILED');
  expect(tools).toHaveBeenCalledOnce();
  expect(state.log.warn).toHaveBeenLastCalledWith('MCP_OAUTH_FAILED');
});

function grant(origin: string, tokens: { access_token?: string; refresh_token?: string } = {}) {
  return {
    client: { client_id: 'public' },
    tokens: {
      access_token: tokens.access_token ?? 'access-1',
      token_type: 'Bearer',
      refresh_token: tokens.refresh_token ?? 'renew-1',
      expires_in: 3600,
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
    expires: Date.now() + 3600_000,
  };
}

it.each(['rejected', 'rotated'])('notifies only after a tool call leaves OAuth needing login (%s refresh)', async outcome => {
  let refreshes = 0;
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/token') {
      refreshes++;
      if (outcome === 'rejected') return void res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
      return void res.end(JSON.stringify({ access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 }));
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const { method, id } = JSON.parse(body);
    if (id == null) return void res.writeHead(202).end();
    if (method === 'tools/call') {
      calls++;
      if (req.headers.authorization !== 'Bearer access-2') return void res.writeHead(401).end();
    }
    const result = method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
      : { content: [] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const config = { id: 'tools', name: 'Tools', transport: 'http' as const, url: origin + '/mcp', headers: {} };
  const oauth = desktopMcpOAuth(config)!;
  const connection = new AppConnection({ ...config, oauth });
  try {
    const changed = vi.fn(() => desktopMcpOAuth(config)!.state());
    setMcpOAuthReloginListener(changed);
    oauth.write(JSON.stringify(grant(origin)));
    const client = await connection.getClient();
    expect(changed).not.toHaveBeenCalled();
    const call = () => client.callTool({ name: 'assets', arguments: {} });
    const results = await Promise.allSettled([call(), call()]);
    expect(refreshes).toBe(1);
    if (outcome === 'rejected') {
      expect(calls).toBe(2);
      expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
      expect(changed).toHaveBeenCalledExactlyOnceWith();
      expect(changed).toHaveReturnedWith('needs_relogin');
    } else {
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(oauth.state()).toBe('connected');
      expect(changed).not.toHaveBeenCalled();
    }
  } finally {
    await connection.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each(['invalid-list', 'invalid-schema', 'owner-changed', 'login-denied'] as const)(
  'reports unavailable tools only for the current signed-in account (%s)', async mode => {
    const server = createServer(async (req, res) => {
      if (!req.headers.authorization) return void res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      if (req.method !== 'POST') return void res.writeHead(405).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const { method, id } = JSON.parse(body);
      if (id == null) return void res.writeHead(202).end();
      if (method === 'tools/list' && mode === 'owner-changed') state.owner = {};
      const result = method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
        : { tools: mode === 'invalid-list' ? 'private-server-data' : [{ name: 'private-server-data' }] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const config = { id: 'assets', name: 'Assets', transport: 'http' as const, url: origin + '/mcp', headers: {} };
    try {
      vi.mocked(getCustomMcpServer).mockResolvedValueOnce(config);
      const oauth = desktopMcpOAuth(config)!;
      oauth.login = vi.fn(async () => {
        if (mode === 'login-denied') throw new Error('private-login-error');
        oauth.write(JSON.stringify(grant(origin)));
      });
      state.log.warn.mockClear();
      if (mode === 'invalid-list') {
        await expect(authorizeMcp(config)).resolves.toBe('tools_unavailable');
        expect(oauth.state()).toBe('connected');
        expect(state.log.warn).toHaveBeenCalledExactlyOnceWith('MCP_TOOL_LIST_FAILED');
      } else if (mode === 'invalid-schema') {
        await expect(authorizeMcp(config)).rejects.toBeInstanceOf(McpToolSchemaError);
        expect(oauth.state()).toBe('connected');
        expect(state.log.warn).toHaveBeenCalledExactlyOnceWith('tools/list MCP_TOOL_SCHEMA_INVALID');
      } else {
        await expect(authorizeMcp(config)).rejects.toThrow('MCP_OAUTH_FAILED');
        expect(state.log.warn).toHaveBeenCalledExactlyOnceWith('MCP_OAUTH_FAILED');
      }
      expect(oauth.login).toHaveBeenCalledOnce();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it('does not notify for obsolete bindings, previous owners or failed writes', () => {
  const config = { id: 'assets', name: 'Assets', transport: 'http' as const, url: 'https://example.test/mcp', headers: {} };
  const changed = vi.fn();
  setMcpOAuthReloginListener(changed);
  const original = desktopMcpOAuth(config)!;
  original.write(JSON.stringify(grant('https://example.test')));
  const replacement = desktopMcpOAuth({ ...config, url: 'https://example.test/other' })!;
  expect(() => original.markRelogin()).toThrow('MCP_OAUTH_CHANGED');
  state.owner = {};
  expect(() => replacement.markRelogin()).toThrow('MCP_OAUTH_CHANGED');
  const current = desktopMcpOAuth(config)!;
  state.failWrite = true;
  expect(() => current.markRelogin()).toThrow('MCP_OAUTH_STORAGE_FAILED');
  expect(current.state()).toBe('connected');
  expect(changed).not.toHaveBeenCalled();
});

it('persists needs-relogin state after refresh rejection until reconnecting or disconnecting', async () => {
  const authSeen: Array<string | null> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/mcp') {
      authSeen.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : null);
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/token') {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const config = { id: 'assets', name: 'Assets', transport: 'http' as const, url: origin + '/mcp', headers: {} };
  try {
    const oauth = desktopMcpOAuth(config)!;
    expect(oauth.state()).toBe('available');
    oauth.write(JSON.stringify(grant(origin)));
    expect(oauth.state()).toBe('connected');
    expect(oauth.read()).not.toBe('');

    const response = await oauth.fetch(new URL(config.url), oauth, config.url);
    expect(response.status).toBe(401);
    expect(oauth.read()).toBe('');
    expect(oauth.state()).toBe('needs_relogin');
    const stored = [...state.secrets.values()][0]!;
    expect(stored).not.toContain('access-1');
    expect(stored).not.toContain('renew-1');
    expect(JSON.parse(stored)).toMatchObject({ needsRelogin: true });

    state.owner = {};
    const reopened = desktopMcpOAuth(config)!;
    expect(reopened.state()).toBe('needs_relogin');
    expect(reopened.read()).toBe('');

    reopened.write(JSON.stringify(grant(origin, { access_token: 'access-2', refresh_token: 'renew-2' })));
    expect(reopened.state()).toBe('connected');

    forgetMcpOAuth('assets');
    expect(state.secrets.size).toBe(0);
    const disconnected = desktopMcpOAuth(config)!;
    expect(disconnected.state()).toBe('available');
    expect(disconnected.read()).toBe('');
    await disconnected.fetch(new URL(config.url), disconnected, config.url);
    expect(authSeen).toEqual(['Bearer access-1', null]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('preserves grants across ordinary header edits and respects static authorization', () => {
  const config = { id: 'tenant', name: 'Tenant', transport: 'http' as const, url: 'https://example.test/mcp', headers: {} };
  const tenant = { ...config, headers: { 'X-Tenant': 'example' } };
  desktopMcpOAuth(config)!.write(JSON.stringify(grant('https://example.test')));
  forgetMcpOAuth(config.id, tenant);
  expect(desktopMcpOAuth(tenant)?.state()).toBe('connected');
  expect(desktopMcpOAuth({ ...config, headers: { AuThOrIzAtIoN: 'custom' } })).toBeUndefined();
  forgetMcpOAuth(config.id);
});

it('tolerates unreadable stored OAuth grants during rename and header repair edits while keeping explicit disconnect errors', () => {
  const config = { id: 'repair_me', name: 'Repair Me', transport: 'http' as const, url: 'https://example.test/mcp', headers: {} };
  const initial = desktopMcpOAuth(config)!;
  initial.write(JSON.stringify(grant('https://example.test')));
  const storedCountBefore = state.secrets.size;
  state.owner = {};
  state.failRead = true;

  expect(() => forgetMcpOAuth(config.id, { ...config, name: 'Renamed', headersUnreadable: true })).not.toThrow();
  expect(state.secrets.size).toBe(storedCountBefore);

  expect(() =>
    forgetMcpOAuth(config.id, { ...config, headers: { Authorization: 'Bearer invalid-repaired-token' } }),
  ).not.toThrow();
  expect(desktopMcpOAuth({ ...config, headers: { Authorization: 'Bearer invalid-repaired-token' } })).toBeUndefined();

  const repairedNonAuth = { ...config, headers: { 'X-Tenant': 'repaired' } };
  expect(() => forgetMcpOAuth(config.id, repairedNonAuth)).not.toThrow();
  const repairedOAuth = desktopMcpOAuth(repairedNonAuth)!;
  expect(repairedOAuth.state()).toBe('needs_relogin');
  expect(repairedOAuth.read()).toBe('');

  state.failWrite = true;
  expect(() => forgetMcpOAuth(config.id)).toThrow('MCP_OAUTH_STORAGE_FAILED');
  state.failWrite = false;
  expect(() => forgetMcpOAuth(config.id)).not.toThrow();
  expect(state.secrets.size).toBe(0);
});
