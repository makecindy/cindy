import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostModelAccess } from './model-access.ts';
import { createHostCodexRuntime } from './codex-runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostAgentGraph } from './runtime.ts';
import { CODEX_PROXY_TOKEN_HEADER } from './codex-proxy-inbound.ts';
import { getHostOutboundPathSnapshotFor } from '../outbound-proxy.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const GATEWAY_KEY = 'synthetic-gateway-key';
const GATEWAY = 'https://gateway.example.test';
const PROXY_USER = 'proxy-user-fixture';
const PROXY_PASS = 'proxy-pass-fixture';

test('a Codex thread whose backend is unreachable reports the outbound path its request took', { timeout: 120_000 }, async t => {
  t = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-outbound-fact-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const savedEnv = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]; Object.assign(process.env, savedEnv); });
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  const fixtureHome = process.env.HOME;
  t.mock.method(os, 'homedir', () => fixtureHome);
  await fs.mkdir(process.env.HOME);
  for (const key of ['XDT_OFFICIAL_SHARED_PROFILE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY', 'ANTHROPIC_API_KEY',
    'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'no_proxy']) delete process.env[key];

  const connects = [];
  const proxy = createServer((_req, res) => res.writeHead(502).end());
  proxy.on('connect', (req, socket) => { connects.push(req.url); socket.destroy(); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); return new Promise(resolve => proxy.close(resolve)); });
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${proxy.address().port}`;
  process.env.NO_PROXY = '127.0.0.1,localhost';

  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const ownerId = 'outbound-fact-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(database); await database.dispose(); });
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)) });
  let modelAccess;
  const config = createHostProviderConfig({ profileDir: profile, ownerId, credentials, getCodexBinary: () => null,
    gatewayConnected: () => Boolean(modelAccess?.gateway.credential), openExternal: async () => { throw new Error('Unexpected browser request'); } });
  t.after(() => config.close());
  modelAccess = createHostModelAccess({ ownerId, region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), request: async () => ({ endpoint: GATEWAY, apiKey: GATEWAY_KEY }),
    onKeyChanged: () => {}, publish: () => {}, isProfileHeld: () => false, profileHoldGeneration: () => 0 });
  await modelAccess.start();
  t.after(() => modelAccess.close());
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: config.remoteBridgeToken });
  t.after(() => mcp.close());
  const runtime = createHostCodexRuntime({ profileDir: profile, binaryPath: path.join(root, 'no-codex-binary'), config, modelAccess, mcp,
    availabilityPolicy: createAvailabilityPolicy(async () => { throw new Error('Unexpected share mutation'); }), publish: () => {} });
  t.after(() => runtime.close());
  const harnessRoot = path.join(root, 'harnesses');
  const ripgrepDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  await fs.mkdir(ripgrepDir, { recursive: true });
  await fs.writeFile(path.join(ripgrepDir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const graph = createHostAgentGraph({ userDataDir: profile, providerConfig: config, mcpRuntime: mcp, codexRuntime: runtime, storage: {},
    gateway: null, mcpProviders: [], harnessRoot,
    binaryPath: path.join(root, 'claude'), codexBinaryPath: path.join(root, 'codex'), piBinaryPath: path.join(root, 'pi') });
  const getOutboundPathFact = graph.codex.deps.getOutboundPathFact;

  const spawn = await runtime.deps.prepareCodexExtraSpawnConfig([], { credentialMode: 'gateway-key', codexHome: path.join(profile, 'codex-home') });
  const args = spawn.extraArgs;
  const mainProxy = args.map(arg => /^model_providers\.cindy_gateway\.base_url="([^"]*)"$/.exec(arg)?.[1]).find(Boolean);
  assert.ok(mainProxy, 'the main proxy is in the spawn config');
  const threadId = 'thread-unreachable-gateway';
  const res = await fetch(`${mainProxy.replace(/\/$/, '')}/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${GATEWAY_KEY}`, 'thread-id': threadId,
      [CODEX_PROXY_TOKEN_HEADER]: runtime.inboundToken() },
    body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: true }) });
  await res.text();
  assert.ok(res.status >= 500, `the gateway is unreachable (${res.status})`);
  assert.deepEqual([...new Set(connects)], ['gateway.example.test:443'], 'the request went to the proxy the environment names');

  const fact = getOutboundPathFact({ threadId });
  assert.ok(fact, 'a fact for the thread whose request failed');
  const { at, ...rest } = fact;
  assert.equal(typeof at, 'number');
  assert.deepEqual(rest, { source: 'env', kind: 'proxy', proxy: proxyUrl, upstream: GATEWAY });
  for (const [what, value] of [['fact', fact], ['snapshot', getHostOutboundPathSnapshotFor([GATEWAY])]]) {
    const text = JSON.stringify(value);
    assert.ok(value && !text.includes(PROXY_USER) && !text.includes(PROXY_PASS) && !text.includes('@'), `${what} without credentials: ${text}`);
  }
  assert.equal(getOutboundPathFact({ threadId: 'thread-never-sent' }), null);
  assert.equal(getOutboundPathFact({}), null);
});
