import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostModelAccess } from './model-access.ts';
import { createHostCodexRuntime } from './codex-runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { withParentReasoningEffort } from '../../../desktop/src/main/maker-host/codex-smart-subagent-routing.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

test('the Host registers smart subagent routes with the parent reasoning effort, as on the desktop', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-codex-routes-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const savedEnv = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]; Object.assign(process.env, savedEnv); });
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  const fixtureHome = process.env.HOME;
  t.mock.method(os, 'homedir', () => fixtureHome);
  await fs.mkdir(process.env.HOME);
  for (const key of ['XDT_OFFICIAL_SHARED_PROFILE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[key];
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const ownerId = 'codex-routes-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(database); await database.dispose(); });
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 5)) });
  let modelAccess;
  const config = createHostProviderConfig({ profileDir: profile, ownerId, credentials, getCodexBinary: () => null,
    gatewayConnected: () => Boolean(modelAccess?.gateway.credential), openExternal: async () => { throw new Error('Unexpected browser request'); } });
  t.after(() => config.close());
  modelAccess = createHostModelAccess({ ownerId, region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), request: async () => ({ endpoint: 'http://127.0.0.1:9', apiKey: 'synthetic-gateway-key' }),
    onKeyChanged: () => {}, publish: () => {}, isProfileHeld: () => false, profileHoldGeneration: () => 0 });
  await modelAccess.start();
  t.after(() => modelAccess.close());
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: config.remoteBridgeToken });
  t.after(() => mcp.close());
  const runtime = createHostCodexRuntime({ profileDir: profile, binaryPath: path.join(root, 'no-codex-binary'), config, modelAccess, mcp,
    availabilityPolicy: createAvailabilityPolicy(async () => { throw new Error('Unexpected share mutation'); }), publish: () => {} });
  t.after(() => runtime.close());

  const registered = [];
  runtime.proxy.registerComposed = (...args) => { registered.push(args); };
  const routes = [{ providerId: 'smart-provider', catalogModel: 'smart/model-cheap' }];
  const subagentRoute = { providerId: 'route-provider', catalogModel: 'route-model' };
  const desktop = ({ subagentRoute, smartSubagentRoutes, reasoningEffort }) => ({
    ...(subagentRoute ? { subagentRoute } : {}),
    ...(smartSubagentRoutes
      ? { smartSubagentRoutes: withParentReasoningEffort(smartSubagentRoutes, reasoningEffort !== undefined ? reasoningEffort : null) }
      : {}),
  });
  const cases = [
    { smartSubagentRoutes: routes, reasoningEffort: 'xhigh' },
    { smartSubagentRoutes: routes },
    { smartSubagentRoutes: routes, reasoningEffort: '' },
    { smartSubagentRoutes: routes, subagentRoute, reasoningEffort: 'low' },
    { subagentRoute },
    {},
  ];
  for (const [index, extra] of cases.entries()) {
    runtime.deps.registerCodexSystemPromptForThread({ sessionId: `session-${index}`, threadId: `thread-${index}`, text: 'PRODUCT_PROMPT', ...extra });
    assert.deepEqual(registered.at(-1), [`session-${index}`, `thread-${index}`, 'PRODUCT_PROMPT', desktop(extra)], `case ${index}`);
  }
  assert.deepEqual(registered[0][3].smartSubagentRoutes, [{ ...routes[0], reasoningEffort: 'xhigh' }]);
  assert.equal(registered[1][3].smartSubagentRoutes.some(route => 'reasoningEffort' in route), false, 'no effort is stamped when none was selected');
  assert.equal(registered[2][3].smartSubagentRoutes.some(route => 'reasoningEffort' in route), false, 'an empty choice is not replaced by a default');

  // #9197: without this registration a hosted Auto task's Guardian review (`codex-auto-review`) is refused by the proxy.
  const reviewers = [];
  runtime.proxy.registerReviewerRouteContext = (...args) => { reviewers.push(args); return true; };
  runtime.deps.registerCodexReviewerRouteContext({ sessionId: 'session-review', threadId: 'thread-review', model: 'gpt-review' });
  assert.deepEqual(reviewers, [['session-review', 'thread-review', 'gpt-review']], 'the Host registers the Guardian reviewer model, as on the desktop');
});
