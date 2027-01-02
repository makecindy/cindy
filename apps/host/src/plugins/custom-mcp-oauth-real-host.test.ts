import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createCustomMcpStore } from '../../../desktop/src/main/maker-host/custom-mcp-store.js';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { hostCustomMcpOAuthStorageKey } from './custom-mcp-oauth.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  createTestWindowKeyRelay,
  connectRealHostClient,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const LOADER_PATH = fileURLToPath(new URL('../test-support/real-host-custom-mcp-oauth-loader.ts', import.meta.url));

function realMainArgsWithOAuthLoader(): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    '--import',
    esmImportSpecifier(LOADER_PATH),
    'src/main.ts',
    'serve',
  ];
}

function makeGrant(origin: string, accessToken: string, refreshToken: string, expires: number) {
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

function seedDesktopOAuth(profileDir: string, ownerId: string, id: string, url: string, grant: ReturnType<typeof makeGrant>): string {
  const key = `owner_${dataOwnerStorageKey(ownerId)}_private_mcp_oauth_${createHash('sha256').update(id).digest('hex')}`;
  assert.equal(hostCustomMcpOAuthStorageKey(ownerId, id), key);
  const safeDir = path.join(profileDir, 'safe-storage');
  fs.mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(safeDir, `${key}.enc`);
  const record = JSON.stringify({
    binding: JSON.stringify([url, 'http']),
    value: JSON.stringify(grant),
  });
  fs.writeFileSync(filePath, Buffer.from(record, 'utf8').toString('base64'), { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

async function waitForFile<T>(filePath: string, timeoutMs = 45_000): Promise<T> {
  if (fs.existsSync(filePath)) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  }
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const signal = AbortSignal.timeout(timeoutMs);
  const watcher = fs.watch(dir, { signal });
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (fs.existsSync(filePath)) resolve();
      };
      watcher.on('change', (_event, filename) => {
        if (!filename || filename.toString() === base) check();
      });
      watcher.on('error', reject);
      signal.addEventListener('abort', () => reject(new Error(`Timed out waiting for ${filePath}`)), { once: true });
      check();
    });
  } finally {
    watcher.close();
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

test('real Host process executes cutover custom MCP OAuth, refreshes expired tokens, and runs re-auth and disconnect end-to-end', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-custom-mcp-oauth-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const probePortFile = path.join(root, 'probe-port.json');

  const validTokens = new Set<string>(['desktop-cutover-access-1']);
  const refreshTokensSeen: string[] = [];
  const browserUrlsOpened: string[] = [];
  let repeatCursor = false;
  let tokenSeq = 1;
  let fakeOrigin = '';

  const fakeOAuthMcp = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reqUrl = new URL(req.url ?? '/', fakeOrigin || 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (reqUrl.pathname === '/browser-webhook') {
      const { url } = JSON.parse(body || '{}') as { url: string };
      browserUrlsOpened.push(url);
      const parsed = new URL(url);
      const redirectUri = parsed.searchParams.get('redirect_uri');
      const state = parsed.searchParams.get('state');
      if (!redirectUri || !state) {
        res.writeHead(400).end(JSON.stringify({ ok: false }));
        return;
      }
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', 'real-host-auth-code');
      callback.searchParams.set('state', state);
      callback.searchParams.set('iss', parsed.origin);
      res.end(JSON.stringify({ ok: true }));
      void fetch(callback.href, { redirect: 'error' }).catch(() => {});
      return;
    }

    if (reqUrl.pathname === '/.well-known/oauth-protected-resource') {
      res.end(JSON.stringify({
        resource: `${fakeOrigin}/mcp`,
        authorization_servers: [fakeOrigin],
      }));
      return;
    }

    if (reqUrl.pathname === '/.well-known/oauth-authorization-server') {
      res.end(JSON.stringify({
        issuer: fakeOrigin,
        authorization_endpoint: `${fakeOrigin}/authorize`,
        token_endpoint: `${fakeOrigin}/token`,
        registration_endpoint: `${fakeOrigin}/register`,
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
        client_id: 'real-host-dcr-client',
        redirect_uris: parsed.redirect_uris ?? [],
        token_endpoint_auth_method: 'none',
      }));
      return;
    }

    if (reqUrl.pathname === '/token') {
      const params = new URLSearchParams(body);
      const grantType = params.get('grant_type');
      tokenSeq += 1;
      if (grantType === 'refresh_token') {
        const supplied = params.get('refresh_token') ?? '';
        refreshTokensSeen.push(supplied);
        if (supplied !== 'desktop-expired-refresh-1') {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const nextAccess = `real-host-refreshed-access-${tokenSeq}`;
        validTokens.add(nextAccess);
        res.end(JSON.stringify({
          access_token: nextAccess,
          token_type: 'Bearer',
          refresh_token: `real-host-refreshed-refresh-${tokenSeq}`,
          expires_in: 3600,
        }));
        return;
      }
      if (grantType === 'authorization_code') {
        const nextAccess = `real-host-reauth-access-${tokenSeq}`;
        validTokens.add(nextAccess);
        res.end(JSON.stringify({
          access_token: nextAccess,
          token_type: 'Bearer',
          refresh_token: `real-host-reauth-refresh-${tokenSeq}`,
          expires_in: 3600,
        }));
        return;
      }
      res.writeHead(400).end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return;
    }

    if (reqUrl.pathname === '/mcp') {
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
      if (!bearer || !validTokens.has(bearer)) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${fakeOrigin}/.well-known/oauth-protected-resource"`,
        );
        res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body || '{}') as { id?: unknown; method?: string };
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
            serverInfo: { name: 'real-host-fake-oauth-mcp', version: '1.0.0' },
          },
        }));
        return;
      }
      if (message.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            ...(repeatCursor ? { nextCursor: 'private-cursor' } : {}),
            tools: [{
              name: 'ping',
              description: 'Ping',
              inputSchema: { type: 'object', properties: {} },
            }],
          },
        }));
        return;
      }
      if (message.method === 'tools/call') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: `real-host-pong:${bearer}` }] },
        }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
      return;
    }

    res.writeHead(404).end();
  });
  fakeOAuthMcp.listen(0, '127.0.0.1');
  await once(fakeOAuthMcp, 'listening');
  t.after(() => {
    fakeOAuthMcp.closeAllConnections();
    return new Promise<void>((resolve) => fakeOAuthMcp.close(() => resolve()));
  });
  fakeOrigin = `http://127.0.0.1:${(fakeOAuthMcp.address() as { port: number }).port}`;
  const mcpUrl = `${fakeOrigin}/mcp`;

  await prepareLocalProfileSession(profileDir);

  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId: LOCAL_OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
  });
  const seedClient = createDbClientForHandle(opened);
  try {
    const store = createCustomMcpStore({
      getDbClient: () => seedClient,
      credentials: {
        assertAvailable() {},
        encrypt: (v) => Buffer.from(v, 'utf8').toString('base64'),
        decrypt: (v) => Buffer.from(v, 'base64').toString('utf8'),
      },
    });
    await store.createCustomMcpServer({ id: 'oauth_cutover', name: 'Cutover MCP', transport: 'http', url: mcpUrl, headers: {} });
    await store.createCustomMcpServer({ id: 'oauth_expired', name: 'Expired MCP', transport: 'http', url: mcpUrl, headers: {} });
    await store.createCustomMcpServer({ id: 'oauth_reauth', name: 'Reauth MCP', transport: 'http', url: mcpUrl, headers: {} });
  } finally {
    opened.db.close();
  }

  seedDesktopOAuth(profileDir, LOCAL_OWNER, 'oauth_cutover', mcpUrl, makeGrant(fakeOrigin, 'desktop-cutover-access-1', 'desktop-cutover-refresh-1', Date.now() + 3600_000));
  const expiredEncPath = seedDesktopOAuth(profileDir, LOCAL_OWNER, 'oauth_expired', mcpUrl, makeGrant(fakeOrigin, 'desktop-expired-access-1', 'desktop-expired-refresh-1', Date.now() - 60_000));
  const reauthEncPath = path.join(profileDir, 'safe-storage', `${hostCustomMcpOAuthStorageKey(LOCAL_OWNER, 'oauth_reauth')}.enc`);

  const legacyImportDir = path.join(root, 'legacy-import');
  fs.mkdirSync(legacyImportDir, { recursive: true, mode: 0o700 });
  const env = {
    ...buildIsolatedHostEnv(profileDir),
    CINDY_TEST_MAINT_IMPORT_SOURCE: legacyImportDir,
    CINDY_TEST_OAUTH_BROWSER_WEBHOOK: `${fakeOrigin}/browser-webhook`,
    CINDY_TEST_OAUTH_PROBE_PORT_FILE: probePortFile,
  };

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const relay = createTestWindowKeyRelay(spki);

  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgsWithOAuthLoader(),
    cwd: hostDir,
    env,
    windowKeyRelay: relay,
    timeoutMs: 120_000,
    verifyLiveEndpoint: async () => true,
  });
  t.after(() => supervisor.dispose());

  const host = await supervisor.startInitialHost();
  const ready = await waitForRuntimeState(profileDir, host.instanceId, ['ready']);
  assert.equal(ready.runtime?.state, 'ready');

  const { port: probePort } = await waitForFile<{ port: number }>(probePortFile);
  const callRealHostTool = async (serverId: string) => {
    const res = await fetch(`http://127.0.0.1:${probePort}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverId, toolName: 'ping' }),
    });
    return res.json() as Promise<{ ok: boolean; result?: { content?: Array<{ type: string; text?: string }> }; error?: string }>;
  };

  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host.baseUrl,
    instanceId: host.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
    autoConfirm: true,
  });

  const v1List = await client.invoke<{ servers: Array<{ id: string; oauthState?: string }> }>('maker:mcp:custom:list', []);
  assert.equal(v1List.status, 200, JSON.stringify(v1List));
  assert.equal(v1List.body.result?.servers.find((s) => s.id === 'oauth_cutover')?.oauthState, undefined);

  const v2List = await client.invoke<{ servers: Array<{ id: string; oauthState?: string }> }>('maker:mcp:custom:list:v2', []);
  assert.equal(v2List.status, 200, JSON.stringify(v2List));
  assert.equal(v2List.body.result?.servers.find((s) => s.id === 'oauth_cutover')?.oauthState, 'connected');
  assert.equal(v2List.body.result?.servers.find((s) => s.id === 'oauth_expired')?.oauthState, 'connected');
  assert.equal(v2List.body.result?.servers.find((s) => s.id === 'oauth_reauth')?.oauthState, 'available');

  const apiToken = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
  const proxy = createHostIpcProxy({
    baseUrl: host.baseUrl,
    token: apiToken,
    instanceId: host.instanceId,
    readOwner: () => ({ ...owner, canEnterApp: true }),
    applyAuthState: () => undefined,
  });
  t.after(() => proxy.invalidate());
  const negotiated = await proxy.invoke(findHostIpcEntry('maker:mcp:custom:list')!, []) as { servers: Array<{ id: string; oauthState?: string }> };
  assert.equal(negotiated.servers.find((s) => s.id === 'oauth_cutover')?.oauthState, 'connected');

  const cutoverCall = await callRealHostTool('oauth_cutover');
  assert.equal(cutoverCall.ok, true, JSON.stringify(cutoverCall));
  assert.deepEqual(cutoverCall.result?.content, [{ type: 'text', text: 'real-host-pong:desktop-cutover-access-1' }]);
  assert.equal(browserUrlsOpened.length, 0);

  const expiredCall = await callRealHostTool('oauth_expired');
  assert.equal(expiredCall.ok, true, JSON.stringify(expiredCall));
  assert.match(expiredCall.result?.content?.[0]?.text ?? '', /^real-host-pong:real-host-refreshed-access-/);
  assert.deepEqual(refreshTokensSeen, ['desktop-expired-refresh-1']);
  const refreshedDisk = JSON.parse(Buffer.from(fs.readFileSync(expiredEncPath, 'utf8'), 'base64').toString('utf8')) as { value: string };
  assert.match(JSON.parse(refreshedDisk.value).tokens.access_token, /^real-host-refreshed-access-/);

  const authResult = await client.invoke<boolean>('desktop:mcp:authorize', [
    { id: 'oauth_reauth', url: mcpUrl, transport: 'http' },
  ]);
  assert.equal(authResult.status, 200, JSON.stringify(authResult));
  assert.equal(authResult.body.result, true);
  assert.equal(browserUrlsOpened.length, 1);
  assert.equal(fs.existsSync(reauthEncPath), true);

  const afterAuthList = await client.invoke<{ servers: Array<{ id: string; oauthState?: string }> }>('maker:mcp:custom:list:v2', []);
  assert.equal(afterAuthList.body.result?.servers.find((s) => s.id === 'oauth_reauth')?.oauthState, 'connected');
  const reauthCall = await callRealHostTool('oauth_reauth');
  assert.equal(reauthCall.ok, true, JSON.stringify(reauthCall));
  assert.match(reauthCall.result?.content?.[0]?.text ?? '', /^real-host-pong:real-host-reauth-access-/);

  repeatCursor = true;
  const listFailure = await client.invoke<boolean>('desktop:mcp:authorize', [
    { id: 'oauth_reauth', url: mcpUrl, transport: 'http' },
  ]);
  assert.equal(listFailure.body.error?.code, 'MCP_TOOL_LIST_FAILED');
  assert.equal(listFailure.body.result, undefined);
  assert.doesNotMatch(JSON.stringify(listFailure.body), /private-cursor|real-host-reauth-access/);
  const afterFailure = await client.invoke<{ servers: Array<{ id: string; oauthState?: string }> }>('maker:mcp:custom:list:v2', []);
  assert.equal(afterFailure.body.result?.servers.find((s) => s.id === 'oauth_reauth')?.oauthState, 'connected');
  assert.equal(browserUrlsOpened.length, 2);
  repeatCursor = false;

  const disconnectResult = await client.invoke<boolean>('desktop:mcp:disconnect', ['oauth_reauth']);
  assert.equal(disconnectResult.status, 200, JSON.stringify(disconnectResult));
  assert.equal(disconnectResult.body.result, true);
  assert.equal(fs.existsSync(reauthEncPath), false);
  const afterDisconnectList = await client.invoke<{ servers: Array<{ id: string; oauthState?: string }> }>('maker:mcp:custom:list:v2', []);
  assert.equal(afterDisconnectList.body.result?.servers.find((s) => s.id === 'oauth_reauth')?.oauthState, 'available');
});
