import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  owner: {} as object | null,
  secrets: new Map<string, string>(),
  token: null as string | null,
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
    read: () => state.secrets.get(digest) ?? '',
    write: (value: string) => {
      if (value) state.secrets.set(digest, value);
      else state.secrets.delete(digest);
    },
  }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => state.log,
}));

import { desktopMcpOAuth, forgetMcpOAuth, setMcpOAuthChangedListener } from '../mcpOAuth.desktop.js';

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

    const notifiedStates: string[] = [];
    setMcpOAuthChangedListener(() => notifiedStates.push(oauth.state()));
    const response = await oauth.fetch(new URL(config.url), oauth, config.url);
    expect(response.status).toBe(401);
    expect(oauth.read()).toBe('');
    expect(oauth.state()).toBe('needs_relogin');
    expect(notifiedStates).toEqual(['needs_relogin']);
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
