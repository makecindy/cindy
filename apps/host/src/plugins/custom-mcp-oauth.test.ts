import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createMcpAppsRuntime } from '../../../desktop/src/main/mcp-apps/runtimeCore.js';
import { createAppServerProxyFactory } from '../../../desktop/src/main/mcp-apps/serverProxy.js';
import { createCustomMcpRegistry } from '../../../desktop/src/main/mcp-integrations/custom-mcp-registry.js';
import { createHostCustomMcpOAuth, hostCustomMcpOAuthStorageKey } from './custom-mcp-oauth.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import type { CustomMcpConfig } from '../../../desktop/src/shared/customMcp.js';
import type { McpProvider } from '@cindy/maker-core';

const OWNER_ID = 'user-custom-mcp-oauth-test';

function createFakeOAuthMcpServer() {
  let activeAccessTokens = new Set<string>(['desktop-access-1']);
  let expectedRefreshToken = 'desktop-refresh-1';
  let tokenCounter = 1;
  let listMode: 'ok' | 'pagination' | 'invalid' | 'invalid-schema' | 'missing' | 'timeout' | 'unknown' | 'forbidden' | 'revoked' = 'ok';
  let rejectRefresh = false;
  let refreshGate: Promise<void> | null = null;
  let onTokenRequest: (() => void) | null = null;
  const authHeadersSeen: Array<string | null> = [];
  const refreshCalls: string[] = [];
  const toolCalls: Array<{ name: string; token: string | null }> = [];
  let origin = '';

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reqUrl = new URL(req.url ?? '/', origin || 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (reqUrl.pathname === '/.well-known/oauth-protected-resource') {
      res.end(JSON.stringify({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
      }));
      return;
    }

    if (reqUrl.pathname === '/.well-known/oauth-authorization-server') {
      res.end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      }));
      return;
    }

    if (reqUrl.pathname === '/register') {
      const parsed = JSON.parse(body || '{}') as { redirect_uris?: string[] };
      res.writeHead(201).end(JSON.stringify({
        client_id: 'fake-oauth-client',
        redirect_uris: parsed.redirect_uris ?? [],
        token_endpoint_auth_method: 'none',
      }));
      return;
    }

    if (reqUrl.pathname === '/token') {
      onTokenRequest?.();
      if (refreshGate) await refreshGate;
      const params = new URLSearchParams(body);
      const grantType = params.get('grant_type');
      if (grantType === 'refresh_token') {
        const supplied = params.get('refresh_token') ?? '';
        refreshCalls.push(supplied);
        if (rejectRefresh || supplied !== expectedRefreshToken) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        tokenCounter += 1;
        const nextAccess = `refreshed-access-${tokenCounter}`;
        const nextRefresh = `refreshed-refresh-${tokenCounter}`;
        activeAccessTokens = new Set([nextAccess]);
        expectedRefreshToken = nextRefresh;
        res.end(JSON.stringify({
          access_token: nextAccess,
          token_type: 'Bearer',
          refresh_token: nextRefresh,
          expires_in: 3600,
        }));
        return;
      }
      if (grantType === 'authorization_code') {
        tokenCounter += 1;
        const nextAccess = `authorized-access-${tokenCounter}`;
        const nextRefresh = `authorized-refresh-${tokenCounter}`;
        activeAccessTokens = new Set([nextAccess]);
        expectedRefreshToken = nextRefresh;
        res.end(JSON.stringify({
          access_token: nextAccess,
          token_type: 'Bearer',
          refresh_token: nextRefresh,
          expires_in: 3600,
        }));
        return;
      }
      res.writeHead(400).end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return;
    }

    if (reqUrl.pathname === '/mcp') {
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
      authHeadersSeen.push(authHeader);
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
      if (!bearer || !activeAccessTokens.has(bearer)) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        );
        res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body || '{}') as { id?: unknown; method?: string; params?: { name?: string } };
      if (message.id === undefined || message.id === null) {
        res.writeHead(202).end();
        return;
      }
      if (message.method === 'initialize') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-oauth-mcp', version: '1.0.0' },
          },
        }));
        return;
      }
      if (message.method === 'tools/list') {
        if (listMode === 'missing' || listMode === 'timeout' || listMode === 'unknown') {
          const code = { missing: -32601, timeout: -32001, unknown: -32080 }[listMode];
          res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code, message: 'private-message' } }));
          return;
        }
        if (listMode === 'forbidden' || listMode === 'revoked') {
          res.writeHead(listMode === 'forbidden' ? 403 : 401).end();
          return;
        }
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            ...(listMode === 'pagination' ? { nextCursor: 'same-cursor' } : {}),
            tools: listMode === 'invalid' ? 'private-server-data' : [{
              name: 'ping',
              description: 'Ping fake OAuth MCP',
              inputSchema: listMode === 'invalid-schema' ? null : { type: 'object', properties: {} },
            }],
          },
        }));
        return;
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name ?? '';
        toolCalls.push({ name, token: bearer });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: `pong:${bearer}` }],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
      return;
    }

    res.writeHead(404).end();
  });

  return {
    async start() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      return origin;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    get origin() {
      return origin;
    },
    setListMode(mode: typeof listMode) {
      listMode = mode;
    },
    authHeadersSeen,
    refreshCalls,
    toolCalls,
    setActiveAccessTokens(tokens: string[]) {
      activeAccessTokens = new Set(tokens);
    },
    setExpectedRefreshToken(token: string) {
      expectedRefreshToken = token;
    },
    setRejectRefresh(value: boolean) {
      rejectRefresh = value;
    },
    setRefreshGate(gate: Promise<void> | null, onHit?: () => void) {
      refreshGate = gate;
      onTokenRequest = onHit ?? null;
    },
  };
}

function desktopGrant(origin: string, accessToken: string, refreshToken: string, expires: number) {
  return {
    client: { client_id: 'desktop-client' },
    tokens: {
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expires_in: 3600,
    },
    metadata: {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    },
    resource: `${origin}/mcp`,
    expires,
  };
}

async function createDiskCredentials(profileDir: string) {
  const codec = {
    encrypt: (plaintext: string) => Buffer.from(plaintext, 'utf8').toString('base64'),
    decrypt: (ciphertext: string) => Buffer.from(ciphertext, 'base64').toString('utf8'),
  };
  return createCredentialStore({ userDataDir: profileDir, codec });
}

function seedDesktopOAuthFile(
  profileDir: string,
  ownerId: string,
  config: CustomMcpConfig,
  grant: ReturnType<typeof desktopGrant>,
): string {
  const expectedKey = `owner_${dataOwnerStorageKey(ownerId)}_private_mcp_oauth_${createHash('sha256').update(config.id).digest('hex')}`;
  assert.equal(hostCustomMcpOAuthStorageKey(ownerId, config.id), expectedKey);
  const safeDir = path.join(profileDir, 'safe-storage');
  fs.mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(safeDir, `${expectedKey}.enc`);
  const payload = JSON.stringify({
    binding: JSON.stringify([config.url, config.transport]),
    value: JSON.stringify(grant),
  });
  fs.writeFileSync(filePath, Buffer.from(payload, 'utf8').toString('base64'), { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

async function completeLoopbackAuthorize(targetUrl: string): Promise<void> {
  const parsed = new URL(targetUrl);
  const redirectUri = parsed.searchParams.get('redirect_uri');
  const state = parsed.searchParams.get('state');
  assert.ok(redirectUri && state);
  const callback = new URL(redirectUri);
  callback.searchParams.set('code', 'fake-auth-code');
  callback.searchParams.set('state', state);
  callback.searchParams.set('iss', parsed.origin);
  const reply = await fetch(callback.href, { redirect: 'error' });
  assert.equal(reply.status, 200);
}

test('Desktop-seeded OAuth works immediately on Host cutover and auto-refreshes when expired', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-cutover-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const fakeServer = createFakeOAuthMcpServer();
  const origin = await fakeServer.start();
  t.after(() => fakeServer.close());

  const config: CustomMcpConfig = {
    id: 'mytools',
    name: 'My Tools',
    transport: 'http',
    url: `${origin}/mcp`,
    headers: {},
  };
  let nowMs = 1_700_000_000_000;
  const encPath = seedDesktopOAuthFile(
    profileDir,
    OWNER_ID,
    config,
    desktopGrant(origin, 'desktop-access-1', 'desktop-refresh-1', nowMs + 60_000),
  );
  const credentials = await createDiskCredentials(profileDir);

  let current = true;
  let openedUrls = 0;
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials,
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    openExternal: async () => { openedUrls += 1; },
    isCurrent: () => current,
    assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); },
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
    now: () => nowMs,
  });
  t.after(() => hostOAuth.close());

  assert.equal(hostOAuth.oauthState(config), 'connected');

  const apps = createMcpAppsRuntime();
  const ownerToken = {};
  apps.setMcpAppsHost({
    captureOwner: () => ownerToken,
    assertOwner: (o: object) => { if (o !== ownerToken) throw new Error('OWNER_CHANGED'); },
    registerConnection: () => 'conn-1',
    releaseConnection: async () => {},
    serverRevision: () => 'rev-1',
    reset: async () => {},
  } as never);
  const registry = createCustomMcpRegistry({
    ...apps,
    listCustomMcpServers: async () => [config],
    oauth: hostOAuth.oauthFor,
    readCustomMcpToken: () => null,
    createAppServerProxy: createAppServerProxyFactory(apps),
  });
  const providers: McpProvider[] = [];
  registry.registerCustomMcpArrays(providers);
  const oauth = hostOAuth.oauthFor(config);
  assert.ok(oauth);
  const proxyServer = createAppServerProxyFactory(apps)(
    () => ({ id: config.id, name: config.name, url: config.url, transport: config.transport, oauth }),
    { agentKind: 'claude-code' } as never,
  );
  apps.registerAppServer(config.id, () => ({ id: config.id, name: config.name, url: config.url, transport: config.transport, oauth }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await proxyServer.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await proxyServer.close();
  });

  const firstCall = await client.callTool({ name: 'ping', arguments: {} });
  assert.deepEqual(firstCall.content, [{ type: 'text', text: 'pong:desktop-access-1' }]);
  assert.equal(openedUrls, 0);
  assert.equal(fakeServer.refreshCalls.length, 0);

  nowMs += 120_000;
  const secondCall = await client.callTool({ name: 'ping', arguments: {} });
  assert.deepEqual(secondCall.content, [{ type: 'text', text: 'pong:refreshed-access-2' }]);
  assert.equal(fakeServer.refreshCalls.length, 1);
  assert.equal(fakeServer.refreshCalls[0], 'desktop-refresh-1');

  const persisted = JSON.parse(Buffer.from(fs.readFileSync(encPath, 'utf8'), 'base64').toString('utf8')) as {
    binding: string;
    value: string;
  };
  assert.equal(persisted.binding, JSON.stringify([config.url, config.transport]));
  assert.equal(JSON.parse(persisted.value).tokens.access_token, 'refreshed-access-2');
});

test('refresh failure marks needs_relogin, re-auth recovers end-to-end, and forget/static precedence work', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-reauth-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const fakeServer = createFakeOAuthMcpServer();
  const origin = await fakeServer.start();
  t.after(() => fakeServer.close());

  const config: CustomMcpConfig = {
    id: 'reauth_tools',
    name: 'Reauth Tools',
    transport: 'http',
    url: `${origin}/mcp`,
    headers: {},
  };
  const encPath = seedDesktopOAuthFile(
    profileDir,
    OWNER_ID,
    config,
    desktopGrant(origin, 'revoked-access', 'revoked-refresh', Date.now() - 10_000),
  );
  fakeServer.setRejectRefresh(true);
  const credentials = await createDiskCredentials(profileDir);

  let reloginEvents = 0;
  let staticToken: string | null = null;
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials,
    readCustomMcpToken: () => staticToken,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    openExternal: async (url) => {
      void completeLoopbackAuthorize(url);
    },
    isCurrent: () => true,
    assertCurrent: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
    onRelogin: () => { reloginEvents += 1; },
  });
  t.after(() => hostOAuth.close());

  const oauth = hostOAuth.oauthFor(config)!;
  await assert.rejects(() => oauth.fetch(new URL(config.url), oauth, config.url), /MCP_OAUTH_REQUIRED/);
  assert.equal(hostOAuth.oauthState(config), 'needs_relogin');
  assert.equal(reloginEvents, 1);
  const reloginDisk = JSON.parse(Buffer.from(fs.readFileSync(encPath, 'utf8'), 'base64').toString('utf8')) as Record<string, unknown>;
  assert.equal(reloginDisk.needsRelogin, true);
  assert.equal('value' in reloginDisk, false);

  fakeServer.setRejectRefresh(false);
  await hostOAuth.authorizeMcp({ id: config.id, url: config.url, transport: config.transport });
  assert.equal(hostOAuth.oauthState(config), 'connected');
  const recovered = JSON.parse(Buffer.from(fs.readFileSync(encPath, 'utf8'), 'base64').toString('utf8')) as { value: string };
  assert.match(JSON.parse(recovered.value).tokens.access_token, /^authorized-access-/);

  for (const mode of ['pagination', 'invalid', 'missing', 'timeout'] as const) {
    fakeServer.setListMode(mode);
    assert.equal(await hostOAuth.authorizeMcp(config), 'tools_unavailable');
    assert.equal(hostOAuth.oauthState(config), 'connected');
    assert.equal(reloginEvents, 1);
  }
  fakeServer.setListMode('invalid-schema');
  await assert.rejects(hostOAuth.authorizeMcp(config), { message: 'MCP_TOOL_SCHEMA_INVALID' });
  assert.equal(hostOAuth.oauthState(config), 'connected');
  assert.equal(reloginEvents, 1);
  for (const mode of ['forbidden', 'unknown'] as const) {
    fakeServer.setListMode(mode);
    await assert.rejects(hostOAuth.authorizeMcp(config), /MCP_OAUTH_FAILED/);
  }
  fakeServer.setListMode('revoked');
  fakeServer.setRejectRefresh(true);
  await assert.rejects(hostOAuth.authorizeMcp(config), /MCP_OAUTH_FAILED/);
  assert.equal(hostOAuth.oauthState(config), 'needs_relogin');
  fakeServer.setRejectRefresh(false);
  fakeServer.setListMode('ok');
  assert.equal(await hostOAuth.authorizeMcp(config), undefined);

  hostOAuth.forgetMcpOAuth(config.id, { ...config, headers: { 'X-Tenant': 'acme' } });
  assert.equal(hostOAuth.oauthState(config), 'connected');

  assert.equal(hostOAuth.oauthFor({ ...config, headers: { Authorization: 'Bearer static' } }), undefined);
  staticToken = 'static-secret';
  assert.equal(hostOAuth.oauthFor(config), undefined);
  staticToken = null;

  hostOAuth.forgetMcpOAuth(config.id, { ...config, url: `${origin}/mcp-v2` });
  assert.equal(fs.existsSync(encPath), false);
  assert.equal(hostOAuth.oauthState(config), 'available');
});

test('desktop profile hold and account switch immediately abort in-flight login and refresh with zero writes', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-stop-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const fakeServer = createFakeOAuthMcpServer();
  const origin = await fakeServer.start();
  t.after(() => fakeServer.close());

  const config: CustomMcpConfig = {
    id: 'stop_tools',
    name: 'Stop Tools',
    transport: 'http',
    url: `${origin}/mcp`,
    headers: {},
  };
  const credentials = await createDiskCredentials(profileDir);
  const encPath = path.join(profileDir, 'safe-storage', `${hostCustomMcpOAuthStorageKey(OWNER_ID, config.id)}.enc`);

  let held = false;
  let holdGeneration = 0;
  let current = true;
  const holdListeners = new Set<() => void>();
  const triggerHold = (nextHeld: boolean) => {
    held = nextHeld;
    holdGeneration += 1;
    for (const listener of holdListeners) listener();
  };

  let openedUrl: string | null = null;
  let resolveOpened!: () => void;
  let openedPromise = new Promise<void>((resolve) => { resolveOpened = resolve; });
  let autoCompleteLogin = false;

  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials,
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    openExternal: async (url) => {
      openedUrl = url;
      resolveOpened();
      if (autoCompleteLogin) {
        void completeLoopbackAuthorize(url);
      }
    },
    isCurrent: () => current,
    assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); },
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGeneration,
    assertWritable: () => { if (held) throw new Error('PROFILE_HELD'); },
    onProfileHold: (listener) => {
      holdListeners.add(listener);
      return () => holdListeners.delete(listener);
    },
  });
  t.after(() => hostOAuth.close());

  const loginWhileHeld = hostOAuth.authorizeMcp({ id: config.id, url: config.url, transport: config.transport });
  loginWhileHeld.catch(() => {});
  await openedPromise;
  assert.ok(openedUrl);
  const loopbackRedirect = new URL(openedUrl).searchParams.get('redirect_uri')!;
  triggerHold(true);
  await assert.rejects(() => loginWhileHeld, /MCP_OAUTH_STOPPED/);
  assert.equal(fs.existsSync(encPath), false);
  await assert.rejects(() => fetch(loopbackRedirect));

  assert.equal(hostOAuth.oauthState(config), 'available');
  await assert.rejects(() => hostOAuth.authorizeMcp({ id: config.id, url: config.url, transport: config.transport }), /MCP_OAUTH_STOPPED|PROFILE_HELD/);
  assert.throws(() => hostOAuth.forgetMcpOAuth(config.id), /MCP_OAUTH_STOPPED|PROFILE_HELD/);

  triggerHold(false);
  autoCompleteLogin = true;
  openedPromise = new Promise<void>((resolve) => { resolveOpened = resolve; });
  await hostOAuth.authorizeMcp({ id: config.id, url: config.url, transport: config.transport });
  assert.equal(hostOAuth.oauthState(config), 'connected');
  assert.equal(fs.existsSync(encPath), true);

  const expiredGrant = desktopGrant(origin, 'expired-for-hold', 'refresh-for-hold', Date.now() - 60_000);
  fakeServer.setExpectedRefreshToken('refresh-for-hold');
  seedDesktopOAuthFile(profileDir, OWNER_ID, config, expiredGrant);
  const beforeHoldBytes = fs.readFileSync(encPath, 'utf8');

  let releaseRefresh!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let resolveTokenHit!: () => void;
  const tokenHit = new Promise<void>((resolve) => { resolveTokenHit = resolve; });
  fakeServer.setRefreshGate(gate, () => resolveTokenHit());

  const oauth = hostOAuth.oauthFor(config)!;
  const refreshPromise = oauth.fetch(new URL(config.url), oauth, config.url);
  refreshPromise.catch(() => {});
  await tokenHit;
  triggerHold(true);
  releaseRefresh();
  await assert.rejects(() => refreshPromise);
  assert.equal(fs.readFileSync(encPath, 'utf8'), beforeHoldBytes);
  assert.equal(hostOAuth.oauthState(config), 'connected');

  triggerHold(false);
  fakeServer.setRefreshGate(null);
  let commitChecks = 0;
  const racingCredentials = {
    read: (key: string) => credentials.read(key),
    write: (key: string, value: string, assertCommit?: () => void) => {
      credentials.write(key, value, () => {
        commitChecks += 1;
        if (commitChecks === 2) {
          triggerHold(true);
        }
        assertCommit?.();
      });
    },
    remove: (key: string, assertCommit?: () => void) => credentials.remove(key, assertCommit),
  };
  const racingOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials: racingCredentials,
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    openExternal: async () => {},
    isCurrent: () => current,
    assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); },
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGeneration,
    assertWritable: () => { if (held) throw new Error('PROFILE_HELD'); },
    onProfileHold: (listener) => {
      holdListeners.add(listener);
      return () => holdListeners.delete(listener);
    },
  });
  t.after(() => racingOAuth.close());

  const racingPort = racingOAuth.oauthFor(config)!;
  await assert.rejects(() => racingPort.fetch(new URL(config.url), racingPort, config.url), /MCP_OAUTH_STOPPED|PROFILE_HELD/);
  assert.equal(fs.readFileSync(encPath, 'utf8'), beforeHoldBytes);
  const leftoverTmps = fs.readdirSync(path.join(profileDir, 'safe-storage')).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftoverTmps, []);

  triggerHold(false);
  autoCompleteLogin = false;
  hostOAuth.forgetMcpOAuth(config.id);
  openedUrl = null;
  openedPromise = new Promise<void>((resolve) => { resolveOpened = resolve; });
  const loginDuringSwitch = hostOAuth.authorizeMcp({ id: config.id, url: config.url, transport: config.transport });
  loginDuringSwitch.catch(() => {});
  await openedPromise;
  const switchLoopback = new URL(openedUrl!).searchParams.get('redirect_uri')!;
  current = false;
  hostOAuth.close();
  await assert.rejects(() => loginDuringSwitch, /MCP_OAUTH_CHANGED/);
  assert.equal(fs.existsSync(encPath), false);
  await assert.rejects(() => fetch(switchLoopback));
});

test('Authorization wrapper and a background request share one refresh of the same expired grant', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-shared-refresh-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const fakeServer = createFakeOAuthMcpServer();
  const origin = await fakeServer.start();
  t.after(() => fakeServer.close());

  const config: CustomMcpConfig = {
    id: 'sharedrefresh',
    name: 'Shared Refresh',
    transport: 'http',
    url: `${origin}/mcp`,
    headers: {},
  };
  const nowMs = 1_700_000_000_000;
  seedDesktopOAuthFile(
    profileDir,
    OWNER_ID,
    config,
    desktopGrant(origin, 'desktop-access-1', 'desktop-refresh-1', nowMs - 60_000),
  );
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials: await createDiskCredentials(profileDir),
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    isCurrent: () => true,
    assertCurrent: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
    now: () => nowMs,
  });
  t.after(() => hostOAuth.close());

  const background = hostOAuth.oauthFor(config)!;
  const authorizing = { ...background, refreshKey: background };
  let releaseRefresh!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let resolveTokenHit!: () => void;
  const tokenHit = new Promise<void>((resolve) => { resolveTokenHit = resolve; });
  fakeServer.setRefreshGate(gate, () => resolveTokenHit());

  const backgroundRequest = background.fetch(new URL(config.url), background, config.url);
  await tokenHit;
  const authorizingRequest = authorizing.fetch(new URL(config.url), authorizing, config.url);
  releaseRefresh();
  const responses = await Promise.all([backgroundRequest, authorizingRequest]);

  assert.deepEqual(fakeServer.refreshCalls, ['desktop-refresh-1']);
  assert.ok(responses.every((response) => response.status !== 401));
  assert.equal(hostOAuth.oauthState(config), 'connected');
});

test('A cancelled authorization does not fail or discard the refresh a background request shares', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-cancelled-refresh-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const fakeServer = createFakeOAuthMcpServer();
  const origin = await fakeServer.start();
  t.after(() => fakeServer.close());

  const config: CustomMcpConfig = {
    id: 'cancelledrefresh',
    name: 'Shared Refresh',
    transport: 'http',
    url: `${origin}/mcp`,
    headers: {},
  };
  const nowMs = 1_700_000_000_000;
  seedDesktopOAuthFile(
    profileDir,
    OWNER_ID,
    config,
    desktopGrant(origin, 'desktop-access-1', 'desktop-refresh-1', nowMs - 60_000),
  );
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials: await createDiskCredentials(profileDir),
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === config.id ? config : null),
    isCurrent: () => true,
    assertCurrent: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
    now: () => nowMs,
  });
  t.after(() => hostOAuth.close());

  const background = hostOAuth.oauthFor(config)!;
  const authorizeCancel = new AbortController();
  const authorizing = { ...background, refreshKey: background, signal: () => authorizeCancel.signal };
  let releaseRefresh!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let resolveTokenHit!: () => void;
  const tokenHit = new Promise<void>((resolve) => { resolveTokenHit = resolve; });
  fakeServer.setRefreshGate(gate, () => resolveTokenHit());

  const backgroundRequest = background.fetch(new URL(config.url), background, config.url);
  await tokenHit;
  const authorizingRequest = authorizing.fetch(new URL(config.url), authorizing, config.url);
  authorizingRequest.catch(() => {});
  authorizeCancel.abort(new Error('MCP_OAUTH_STOPPED'));
  await assert.rejects(() => authorizingRequest, /MCP_OAUTH_STOPPED/);
  releaseRefresh();
  const response = await backgroundRequest;

  assert.deepEqual(fakeServer.refreshCalls, ['desktop-refresh-1']);
  assert.notEqual(response.status, 401);
  assert.equal(hostOAuth.oauthState(config), 'connected');
  assert.match(background.read(), /refreshed-refresh-/);
});

test('a single corrupt OAuth .enc file degrades to available without breaking other MCP servers or forgetMcpOAuth', async (context) => {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-oauth-corrupt-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const healthy: CustomMcpConfig = {
    id: 'healthy_mcp',
    name: 'Healthy MCP',
    transport: 'http',
    url: 'https://healthy.example.test/mcp',
    headers: {},
  };
  const corrupt: CustomMcpConfig = {
    id: 'corrupt_mcp',
    name: 'Corrupt MCP',
    transport: 'http',
    url: 'https://corrupt.example.test/mcp',
    headers: {},
  };
  const healthyKey = hostCustomMcpOAuthStorageKey(OWNER_ID, healthy.id);
  const corruptKey = hostCustomMcpOAuthStorageKey(OWNER_ID, corrupt.id);
  const baseStore = await createDiskCredentials(profileDir);
  seedDesktopOAuthFile(
    profileDir,
    OWNER_ID,
    healthy,
    desktopGrant('https://healthy.example.test', 'healthy-token', 'healthy-refresh', Date.now() + 3600_000),
  );
  const credentials = {
    ...baseStore,
    read(key: string) {
      if (key === corruptKey) throw new Error('SAFE_STORAGE_DECRYPT_FAILED:raw-ciphertext-secret');
      return baseStore.read(key);
    },
  };
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    credentials,
    readCustomMcpToken: () => null,
    getCustomMcpServer: async (id) => (id === healthy.id ? healthy : id === corrupt.id ? corrupt : null),
    isCurrent: () => true,
    assertCurrent: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
  });
  t.after(() => hostOAuth.close());

  assert.equal(hostOAuth.oauthState(corrupt), 'available');
  assert.equal(hostOAuth.oauthState(healthy), 'connected');
  assert.equal(baseStore.read(healthyKey) !== null, true);
  assert.doesNotThrow(() => hostOAuth.forgetMcpOAuth(corrupt.id, { ...corrupt, url: 'https://corrupt-new.example.test/mcp' }));
});

test('a persistently corrupt OAuth record logs once until it recovers', async (context) => {
  const t = lifoCleanup(context);
  const config: CustomMcpConfig = {
    id: 'flaky_mcp',
    name: 'Flaky MCP',
    transport: 'http',
    url: 'https://flaky.example.test/mcp',
    headers: {},
  };
  const key = hostCustomMcpOAuthStorageKey(OWNER_ID, config.id);
  let corrupt = true;
  let reports = 0;
  const hostOAuth = createHostCustomMcpOAuth({
    ownerId: OWNER_ID,
    reportCorruptRecord: () => { reports += 1; },
    credentials: {
      read(requested: string) {
        if (requested === key && corrupt) throw new Error('SAFE_STORAGE_DECRYPT_FAILED');
        return null;
      },
      write: () => {},
      remove: () => {},
    },
    readCustomMcpToken: () => null,
    getCustomMcpServer: async () => config,
    isCurrent: () => true,
    assertCurrent: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
    assertWritable: () => {},
  });
  t.after(() => hostOAuth.close());

  for (let i = 0; i < 5; i += 1) hostOAuth.oauthState(config);
  assert.equal(reports, 1);
  corrupt = false;
  hostOAuth.oauthState(config);
  corrupt = true;
  hostOAuth.oauthState(config);
  hostOAuth.oauthState(config);
  assert.equal(reports, 2);
});
