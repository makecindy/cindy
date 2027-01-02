import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostMcpHarnessRefresher } from './maker-mcp.ts';
import { makerPluginsIpcBindings } from './maker-plugins.ts';
import { createHostDeferredCodexRestart } from '../agent/codex-deferred-restart.ts';
import { createHostMcpDuplicateChoices } from '../agent/mcp-duplicate-choices.ts';
import { createHostPiPackages } from '../agent/pi-packages.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import {
  withCrossProcessLock,
  withSecurityBoundaryLock,
} from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles,
  botProfileVersions,
  botSessionLinks,
  customMcpServers,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createCustomMcpStore } from '../../../desktop/src/main/maker-host/custom-mcp-store.ts';
import { issuePiPackageMutationGrant } from '../../../desktop/src/main/maker-host/pi-package-mutation-grant.ts';
import { createPluginRegistry, resetPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.ts';
import {
  acceptSessionRuntimeMutation,
  clearSessionRuntimeControlState,
  settlePendingSessionRuntimeMutation,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { createBotModelRouteReconciler } from '../../../desktop/src/main/maker-ipc/botModelRouteReconciler.ts';
import { createBotRouteAppliedStore } from '../../../desktop/src/main/maker-ipc/botRouteAppliedStore.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { openManagedBrowserForLogin } from '../../../desktop/src/main/mcp-integrations/browser.ts';
import { ExternalChromeBackend } from '../../../desktop/src/main/mcp-integrations/browser-backend/external-chrome-backend.ts';
import {
  createBrowserProfileLifecycleQueue,
  wrapRuntimeWithProfileLifecycleQueue,
} from '../../../desktop/src/main/mcp-integrations/browser-real-profile/runtime-stop.ts';
import { BrowserOpenForLoginError } from '../../../desktop/src/shared/browserBackend.ts';
import { GhostSetupInteractionBridge } from '../../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch4a-test-token';

function createTableFromSchema(sqlite, table) {
  sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
}

async function createBatch4aHarness(t, overrides = {}) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4a-'));
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botProfiles, botProfileVersions, botSessionLinks, customMcpServers]) {
    createTableFromSchema(sqlite, table);
  }
  const dbClient = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });

  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-batch4a' });
  resetPluginRegistry();
  setCurrentDbClient(dbClient, 'owner-batch4a');
  t.after(() => {
    clearCurrentDbClient(dbClient);
    resetPluginRegistry();
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  let held = false;
  const events = [];
  const mcpBroadcasts = [];
  let harnessRefreshCount = 0;
  let piInvalidatedCount = 0;
  let providerRefreshCount = 0;
  const customMcpRemovals = [];
  let forgetOAuthHook;

  const assertWritable = () => {
    if (held) {
      throw Object.assign(
        new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile'),
        { code: 'PRECONDITION_FAILED' },
      );
    }
  };

  const customStore = createCustomMcpStore({
    getDbClient: () => dbClient,
    credentials: {
      assertAvailable: () => {},
      encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    },
    canUpgradeLegacyHeaders: () => !held,
    assertWritable,
  });

  const builtinNames = ['cindy', 'cindy_browser', 'cindy_memory'];
  const customMcpPort = {
    getBuiltinMcpServerNames: () => builtinNames,
    listRegistrableCustomMcpServers: async () => customStore.listCustomMcpServers(),
    listRuntimeGenerations: () => customStore.listCustomMcpRuntimeGenerations(),
    listCustomMcpServers: () => customStore.listCustomMcpServers(),
    customMcpServerExists: id => customStore.customMcpServerExists(id),
    createCustomMcpServer: cfg => customStore.createCustomMcpServer(cfg),
    updateCustomMcpServer: (id, cfg) => customStore.updateCustomMcpServer(id, cfg),
    deleteCustomMcpServer: id => customStore.deleteCustomMcpServer(id),
    noteRemovedCustomMcp: (id, registryEpoch) => { customMcpRemovals.push([id, registryEpoch]); },
    customMcpRegistryEpoch: () => 7,
    refreshCustomMcpProviders: async () => { providerRefreshCount += 1; },
    readCustomMcpToken: () => null,
    forgetMcpOAuth: (id, next) => forgetOAuthHook?.(id, next),
  };

  const mcpDuplicates = createHostMcpDuplicateChoices(customMcpPort, { assertWritable });
  const setupBridge = new GhostSetupInteractionBridge({ broadcast: () => {} });

  const baseDeps = {
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
    getLiveSession: () => undefined,
    getContextLiveSession: () => undefined,
    getUserDataDir: () => profileDir,
    getCurrentDbPath: () => null,
    getCurrentUserId: () => 'owner-batch4a',
    resolveDbPathForUser: () => '',
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: ingress => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    assertWritable,
    getCodexHome: () => null,
    getCodexBinaryPath: () => null,
    getSelectableCatalog: () => ({ providers: [], modelRegistry: {} }),
    resolveContextWindowBounds: () => ({
      providerId: null, defaultWindow: null, maxWindow: null, modelLimit: null,
      budget: null, budgetCustomized: false, defaultEffectiveWindow: null,
      maxEffectiveWindow: null, effectiveWindowsReported: true,
    }),
    listProviderViews: async () => [],
    listProviderIds: () => [],
    withAvailabilityPolicyMutation: async (_id, run) => run(),
    setRemoteProviderInvocationEnabled: async () => {},
    refreshCustomProviders: async () => {},
    hasCodexRuntime: () => false,
    assertReviewSettingsUnlocked: async () => {},
    updateSessionContextWindowBudget: async () => {},
    refreshContextSettings: async () => {},
    broadcastProviderChanged: () => {},
    broadcastModelFavoritesChanged: () => {},
    broadcastReferenceModelPricingChanged: () => {},
    getUsageService: () => null,
    getBrowserRuntime: () => ({
      getBrowserAvailability: async () => ({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      }),
      openBrowserForLogin: async () => {},
    }),
    getCustomMcp: () => customMcpPort,
    getMcpDuplicates: () => mcpDuplicates,
    getMcpProviders: () => [],
    broadcastMcpChanged: stamp => { mcpBroadcasts.push(stamp); },
    refreshMcpHarnesses: async () => { harnessRefreshCount += 1; },
    getPiPackages: () => ({
      store: {
        listPiPackages: async () => ({ available: true, packages: [] }),
        mutatePiPackage: async () => ({ available: true, packages: [], changed: false }),
        piPackageMutationMayHaveChangedState: () => false,
      },
      getMaker: () => null,
    }),
    isBotToolsetAvailable: () => true,
    invalidatePiEnvironment: () => { piInvalidatedCount += 1; },
    refreshCodexMcpEnvironment: async () => ({ codexMcpRefreshed: true }),
    getGhostSetupInteractionBridge: () => setupBridge,
    ...overrides,
  };

  const route = createHostIpcRoute({
    instanceId: 'host-batch4a',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings(baseDeps, testAssemblyContext({ profileDir, assertWritable })),
  });

  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch4a',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: TOKEN,
    instanceId: 'host-batch4a',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });

  const invoke = (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args);

  return {
    profileDir,
    sqlite,
    dbClient,
    setupBridge,
    customStore,
    invoke,
    events,
    mcpBroadcasts,
    customMcpRemovals,
    setHeld: value => { held = value; },
    setForgetOAuthHook: hook => { forgetOAuthHook = hook; },
    counts: () => ({ harnessRefreshCount, piInvalidatedCount, providerRefreshCount }),
    assertNoResultMismatch: () => {
      const mismatches = events.filter(e => e.outcome === 'result_mismatch');
      assert.deepEqual(mismatches, [], `Unexpected result_mismatch events: ${JSON.stringify(mismatches)}`);
    },
  };
}

test('maker-browser: status probe, open-for-login typed error, and profileHold write guard', { timeout: TEST_TIMEOUT_MS }, async t => {
  let openMode = 'ok';
  const h = await createBatch4aHarness(t, {
    getBrowserRuntime: () => ({
      getBrowserAvailability: async () => ({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/usr/bin/google-chrome',
        snapPackaged: false,
      }),
      openBrowserForLogin: async () => {
        if (openMode === 'typed') throw new BrowserOpenForLoginError('NO_CHROMIUM');
      },
    }),
  });

  const status = await h.invoke('maker:browser:status');
  assert.deepEqual(status, {
    detected: true,
    browserKind: 'chrome',
    executablePath: '/usr/bin/google-chrome',
    snapPackaged: false,
  });

  assert.deepEqual(await h.invoke('maker:browser:open-for-login'), { launched: true });

  openMode = 'typed';
  await assert.rejects(
    () => h.invoke('maker:browser:open-for-login'),
    err => err.code === 'NO_CHROMIUM',
  );

  openMode = 'ok';
  h.setHeld(true);
  await assert.rejects(
    () => h.invoke('maker:browser:open-for-login'),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal((await h.invoke('maker:browser:status')).detected, true);
  h.assertNoResultMismatch();
});

test('maker-mcp: custom CRUD, reserved names, bot context preview, and zero SQLite write on held legacy read', { timeout: TEST_TIMEOUT_MS }, async t => {
  let providers = [];
  const h = await createBatch4aHarness(t, {
    getMcpProviders: () => providers,
    refreshMcpHarnesses: async () => {
      throw new Error('simulated codex busy');
    },
  });

  await h.dbClient.drizzle.insert(customMcpServers).values({
    id: 'legacy_srv',
    name: 'Legacy',
    transport: 'http',
    url: 'https://legacy.example.com/mcp',
    headers: JSON.stringify({ 'X-Legacy': 'plain' }),
    sortOrder: 0,
    createdAt: 100,
    updatedAt: 100,
  });

  h.setHeld(true);
  const heldList = await h.invoke('maker:mcp:custom:list');
  assert.equal(heldList.servers.length, 1);
  assert.deepEqual(heldList.servers[0].headers, { 'X-Legacy': 'plain' });
  const rawAfterHeld = await h.dbClient.drizzle
    .select({ headers: customMcpServers.headers })
    .from(customMcpServers)
    .where(eq(customMcpServers.id, 'legacy_srv'))
    .get();
  assert.equal(rawAfterHeld.headers, JSON.stringify({ 'X-Legacy': 'plain' }));

  await assert.rejects(
    () => h.invoke('maker:mcp:custom:create', {
      id: 'srv1', name: 'Srv1', transport: 'http', url: 'https://example.com/mcp', headers: {},
    }),
    err => err.code === 'PRECONDITION_FAILED',
  );

  h.setHeld(false);
  await assert.rejects(
    () => h.invoke('maker:mcp:custom:create', {
      id: 'cindy', name: 'Reserved', transport: 'http', url: 'https://example.com/mcp', headers: {},
    }),
    err => err.code === 'INVALID_PARAMS',
  );

  assert.deepEqual(
    await h.invoke('maker:mcp:custom:create', {
      id: 'srv1',
      name: 'Server 1',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { 'X-Env': 'test' },
    }),
    { ok: true },
  );
  assert.equal(h.counts().providerRefreshCount, 1);
  assert.equal(h.mcpBroadcasts.length, 1);
  assert.deepEqual(h.mcpBroadcasts[0], getActiveDataOwnerPushStamp());

  await assert.rejects(
    () => h.invoke('maker:mcp:custom:create', {
      id: 'srv1', name: 'Dup', transport: 'http', url: 'https://example.com/mcp', headers: {},
    }),
    err => err.code === 'ALREADY_EXISTS',
  );

  await assert.rejects(
    () => h.invoke('maker:mcp:custom:update', {
      id: 'missing', name: 'Missing', transport: 'http', url: 'https://example.com/mcp', headers: {},
    }),
    err => err.code === 'NOT_FOUND',
  );
  assert.deepEqual(
    await h.invoke('maker:mcp:custom:update', {
      id: 'srv1', name: 'Server 1 Updated', transport: 'sse', url: 'https://example.com/sse', headers: {},
    }),
    { ok: true },
  );

  providers = [{ name: 'srv1', isEnabled: () => true }];
  await assert.rejects(
    () => h.invoke('maker:mcp:custom:list', { agentKind: 'claude-code', botSessionId: 'missing-bot' }),
    err => err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => h.invoke('maker:mcp:custom:list', {
      agentKind: 'claude-code',
      modelChain: [{ harness: 'claude', model: 'opus', providerId: null, effort: 'high', fastMode: false }],
    }),
    err => err.code === 'INVALID_PARAMS',
  );

  await h.dbClient.drizzle.insert(sessions).values({
    id: 'bot-sess-1',
    source: 'bot',
    status: 'active',
    agentKind: 'codex',
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfiles).values({
    id: 'bot-1',
    displayName: 'Test Bot',
    status: 'active',
    currentVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfileVersions).values({
    id: 'bot-v1',
    botId: 'bot-1',
    version: 1,
    capabilitiesJson: JSON.stringify({
      modelChain: [{ harness: 'codex', model: 'gpt-5', providerId: null, effort: 'high', fastMode: false }],
    }),
    createdAt: 1,
  });
  await h.dbClient.drizzle.insert(botSessionLinks).values({
    id: 'link-1',
    botId: 'bot-1',
    sessionId: 'bot-sess-1',
    role: 'canonical',
    createdAt: 1,
  });

  const codexPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'claude-code',
    botSessionId: 'bot-sess-1',
  });
  assert.equal(codexPreview.agentKind, 'codex');
  assert.equal(codexPreview.servers.find(s => s.id === 'srv1')?.available, false);

  assert.deepEqual(await h.invoke('maker:mcp:custom:refresh'), { ok: true });
  assert.deepEqual(await h.invoke('maker:mcp:custom:delete', 'srv1'), { ok: true });
  assert.deepEqual(h.customMcpRemovals, [['srv1', 7]]);
  const afterDelete = await h.invoke('maker:mcp:custom:list');
  assert.equal(afterDelete.servers.some(s => s.id === 'srv1'), false);

  await assert.rejects(
    () => h.invoke('maker:mcp:duplicates:choose', { id: 'not-a-sha256', choice: 'cindy' }),
    err => err.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    () => h.invoke('maker:mcp:duplicates:choose', { id: 'a'.repeat(64), choice: 'cindy' }),
    err => err.code === 'NOT_FOUND',
  );
  const dupList = await h.invoke('maker:mcp:duplicates:list');
  assert.equal(typeof dupList.complete, 'boolean');
  assert.ok(Array.isArray(dupList.connections));
  h.assertNoResultMismatch();
});

test('maker-pi-packages: list, mutate validation, partial runtime convergence, and profileHold guard', { timeout: TEST_TIMEOUT_MS }, async t => {
  const pkgView = {
    source: 'npm:pi-demo@1.0.0',
    name: 'pi-demo',
    version: '1.0.0',
    enabled: true,
    resources: [{ kind: 'skill', name: 'demo', compatibility: 'supported' }],
  };
  let mutateCalls = 0;
  const fakeMaker = {
    listActiveSessions: () => [
      {
        id: 'pi-busy-1',
        agentKind: 'pi',
        remoteHostId: undefined,
        isTurnRunning: () => false,
        close: async () => { throw new Error('close failed'); },
        requestRetireAfterTurn: async () => {},
      },
    ],
    closeSession: async () => { throw new Error('close failed'); },
  };

  const h = await createBatch4aHarness(t, {
    getPiPackages: () => ({
      store: {
        listPiPackages: async () => ({ available: true, packages: [pkgView] }),
        mutatePiPackage: async (request, _grant, hooks) => {
          mutateCalls += 1;
          await hooks?.onRuntimeInvalidationPublished?.('commit');
          return {
            available: true,
            packages: [pkgView],
            changed: true,
            nativeCommandSucceeded: true,
            affectedPackage: pkgView,
          };
        },
        piPackageMutationMayHaveChangedState: () => false,
      },
      getMaker: () => fakeMaker,
    }),
  });

  const listed = await h.invoke('maker:pi-packages:list');
  assert.equal(listed.available, true);
  assert.equal(listed.packages.length, 1);

  await assert.rejects(
    () => h.invoke('maker:pi-packages:mutate', {
      action: 'set-enabled',
      source: 'npm:pi-demo@1.0.0',
      mutationTarget: 'bad-target',
      enabled: false,
    }),
    err => err.code === 'INVALID_PARAMS',
  );
  assert.equal(mutateCalls, 0);

  const mutated = await h.invoke('maker:pi-packages:mutate', {
    action: 'remove',
    source: 'npm:pi-demo@1.0.0',
  });
  assert.equal(mutated.changed, true);
  assert.equal(mutated.runtimeConvergence, 'partial');
  assert.equal(mutateCalls, 1);

  h.setHeld(true);
  await assert.rejects(
    () => h.invoke('maker:pi-packages:mutate', {
      action: 'update',
      source: 'npm:pi-demo@1.0.0',
    }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.assertNoResultMismatch();
});

test('maker-plugins: list, get-state, global/project policy persistence, Codex MCP refresh, and inline setup submit', { timeout: TEST_TIMEOUT_MS }, async t => {
  const codexRefreshReasons = [];
  let codexBusy = false;
  const h = await createBatch4aHarness(t, {
    isBotToolsetAvailable: ({ toolsetId }) => toolsetId === 'feishu_bot',
    refreshCodexMcpEnvironment: async reason => {
      codexRefreshReasons.push(reason);
      return { codexMcpRefreshed: !codexBusy };
    },
  });

  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-proj-'));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

  const allWithBot = await h.invoke('maker:plugins:list', null, true, {
    botId: 'bot-1',
    agentKind: 'claude-code',
    remoteHostId: null,
  });
  assert.ok(Array.isArray(allWithBot) && allWithBot.length > 0);
  const feishuItem = allWithBot.find(item => item.id === 'feishu_bot');
  assert.ok(feishuItem);
  assert.equal(feishuItem.available, true);

  const collabState = await h.invoke('maker:plugins:get-state', 'collab', projectDir, 'project');
  assert.equal(collabState.collabWorkspaceKind, 'project');

  await assert.rejects(
    () => h.invoke('maker:plugins:set-enabled', 'memory', false),
    err => err.code === 'PERMISSION_DENIED',
  );
  await assert.rejects(
    () => h.invoke('maker:plugins:set-project-enabled', projectDir, 'memory', false),
    err => err.code === 'PERMISSION_DENIED',
  );

  assert.deepEqual(await h.invoke('maker:plugins:set-enabled', 'feishu_bot', false), { codexMcpRefreshed: true });
  assert.equal(h.counts().piInvalidatedCount, 0);
  assert.equal(codexRefreshReasons.length, 0);
  assert.equal((await h.invoke('maker:plugins:get-state', 'feishu_bot')).effectiveEnabled, false);
  assert.deepEqual(await h.invoke('maker:plugins:clear-enabled', 'feishu_bot'), { codexMcpRefreshed: true });
  assert.equal((await h.invoke('maker:plugins:get-state', 'feishu_bot')).userOverride, null);

  codexBusy = true;
  assert.deepEqual(await h.invoke('maker:plugins:set-enabled', 'browser', false), { codexMcpRefreshed: false });
  assert.equal(h.counts().piInvalidatedCount, 1);
  assert.equal(codexRefreshReasons.length, 1);
  codexBusy = false;
  assert.deepEqual(await h.invoke('maker:plugins:clear-enabled', 'browser'), { codexMcpRefreshed: true });
  assert.equal(h.counts().piInvalidatedCount, 2);

  assert.equal(await h.invoke('maker:plugins:set-project-enabled', projectDir, 'feishu_bot', false), undefined);
  assert.deepEqual(
    (await h.invoke('maker:plugins:get-state', 'feishu_bot', projectDir)).projectOverride,
    { enabled: false, workingDir: projectDir },
  );
  assert.equal(await h.invoke('maker:plugins:clear-project-enabled', projectDir, 'feishu_bot'), undefined);
  assert.equal((await h.invoke('maker:plugins:get-state', 'feishu_bot', projectDir)).projectOverride, null);
  assert.equal(h.counts().piInvalidatedCount, 2);

  assert.equal(await h.invoke('maker:plugins:set-project-enabled', projectDir, 'computer', false), undefined);
  assert.equal(await h.invoke('maker:plugins:clear-project-enabled', projectDir, 'computer'), undefined);
  assert.equal(h.counts().piInvalidatedCount, 4);
  assert.equal(codexRefreshReasons.length, 4);

  const receivedSubmits = [];
  h.setupBridge.open(
    'sess-setup-1',
    {
      kind: 'plugin_setup',
      requestId: 'req-inline-1',
      revision: 2,
      ghost: { id: 'demo-ghost', name: 'Demo Ghost' },
      steps: [],
    },
    () => {},
    submit => { receivedSubmits.push(submit); },
  );
  assert.equal(
    await h.invoke('maker:plugin-setup:submit-inline', {
      requestId: 'req-inline-1',
      actionId: 'secret:api_key',
      expectedRevision: 2,
      value: '  tok-123  ',
    }),
    undefined,
  );
  assert.deepEqual(receivedSubmits, [{ actionId: 'secret:api_key', expectedRevision: 2, value: 'tok-123' }]);

  await assert.rejects(
    () => h.invoke('maker:plugin-setup:submit-inline', {
      requestId: 'unknown-req',
      actionId: 'secret:api_key',
      expectedRevision: 1,
      value: 'tok',
    }),
    err => err.code === 'INVALID_PARAMS',
  );

  h.setHeld(true);
  await assert.rejects(
    () => h.invoke('maker:plugins:set-enabled', 'feishu_bot', false),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.assertNoResultMismatch();
});

test('createHostDeferredCodexRestart.refreshMcpEnvironment refreshes when idle and defers when busy', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  let busy = false;
  let shutdowns = 0;
  let prepares = 0;
  let finalized = 0;
  let retired = 0;

  const deferred = createHostDeferredCodexRestart({
    maker: {
      listActiveSessions: () => (busy ? [{
        id: 'codex-1',
        agentKind: 'codex',
        remoteHostId: undefined,
        isTurnRunning: () => true,
        listBackgroundTasks: () => [],
      }] : []),
      closeSession: async () => {},
    },
    codex: {
      beginLocalHostCredentialChange: async (_reason, opts) => {
        if (busy) throw opts.busyError();
        return {
          assertIdle: () => {},
          retireActiveHost: async () => { retired += 1; },
          finalize: async () => { finalized += 1; },
          release: () => {},
        };
      },
      disposeLocalHostForCredentialChange: async () => {},
    },
    isCurrent: () => true,
    isSessionInTurn: id => busy && id === 'codex-1',
    wakeSession: () => {},
    prepareCodexMcp: async () => { prepares += 1; },
    shutdownCodexEnvironment: async () => { shutdowns += 1; },
  });
  t.after(() => deferred.service.clear());

  assert.deepEqual(await deferred.refreshMcpEnvironment('mcp updated'), { codexMcpRefreshed: true });
  assert.deepEqual([retired, shutdowns, prepares, finalized], [1, 1, 1, 1]);

  busy = true;
  assert.deepEqual(await deferred.refreshMcpEnvironment('mcp updated while busy'), { codexMcpRefreshed: false });
  assert.equal(shutdowns, 1);
  assert.equal(deferred.service.isPending(), true);
});

test('mid-flight profileHold aborts inside duplicate lock without disk write and preserves PRECONDITION_FAILED on Pi mutate', { timeout: TEST_TIMEOUT_MS }, async t => {
  let held = false;
  let listCalls = 0;
  let throwHoldInsideMutate = false;
  const fakeClaudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-claude-'));
  const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = fakeClaudeDir;
  t.after(() => {
    if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    fs.rmSync(fakeClaudeDir, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(fakeClaudeDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        claude_native_srv: { type: 'http', url: 'https://dup.example.com/mcp' },
      },
    }),
  );

  const h = await createBatch4aHarness(t, {
    getPiPackages: () => ({
      store: {
        listPiPackages: async () => ({ available: true, packages: [] }),
        mutatePiPackage: async () => {
          if (throwHoldInsideMutate) {
            throw Object.assign(
              new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: mid-flight hold'),
              { code: 'PRECONDITION_FAILED' },
            );
          }
          return { available: true, packages: [], changed: false };
        },
        piPackageMutationMayHaveChangedState: () => false,
      },
      getMaker: () => null,
    }),
  });

  await h.invoke('maker:mcp:custom:create', {
    id: 'shared_srv',
    name: 'Shared Server',
    transport: 'http',
    url: 'https://dup.example.com/mcp',
    headers: {},
  });
  const dupReport = await h.invoke('maker:mcp:duplicates:list');
  assert.equal(dupReport.complete, true);
  assert.equal(dupReport.connections.length, 1);
  const dupId = dupReport.connections[0].id;

  const untouchedOwnerDir = path.join(h.profileDir, 'owners', 'owner-batch4a-untouched');
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch4a-untouched' });
  const dupPreferences = createHostMcpDuplicateChoices(
    {
      getBuiltinMcpServerNames: () => ['cindy'],
      listRegistrableCustomMcpServers: async () => {
        listCalls += 1;
        const rows = await h.customStore.listCustomMcpServers();
        if (listCalls === 1) held = true;
        return rows;
      },
      readCustomMcpToken: () => null,
    },
    {
      assertWritable: () => {
        if (held) {
          throw Object.assign(
            new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: locked hold'),
            { code: 'PRECONDITION_FAILED' },
          );
        }
      },
    },
  );
  await assert.rejects(
    () => dupPreferences.saveMcpDuplicateChoice(dupId, 'cindy'),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(fs.existsSync(untouchedOwnerDir), false, 'held duplicate save must not create owner dir');
  assert.equal(
    fs.existsSync(path.join(untouchedOwnerDir, 'mcp-duplicate-preferences.json.lock')),
    false,
    'held duplicate save must not create lock file',
  );
  assert.equal(
    fs.existsSync(path.join(untouchedOwnerDir, 'mcp-duplicate-preferences.json')),
    false,
  );
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch4a' });

  const heldLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-lock-'));
  t.after(() => fs.rmSync(heldLockDir, { recursive: true, force: true }));
  const heldLockPath = path.join(heldLockDir, 'prefs.json.lock');
  fs.writeFileSync(heldLockPath, JSON.stringify({ pid: 999999, nonce: 'stale-owner' }), 'utf8');
  const lockStatBefore = fs.statSync(heldLockPath, { bigint: true });
  await assert.rejects(
    () => withCrossProcessLock(
      heldLockPath,
      {
        label: 'held-lock-test',
        beforeAttempt: () => {
          throw Object.assign(new Error('[PRECONDITION_FAILED] held'), { code: 'PRECONDITION_FAILED' });
        },
      },
      async () => 'should-not-run',
    ),
    err => err.code === 'PRECONDITION_FAILED',
  );
  const lockStatAfter = fs.statSync(heldLockPath, { bigint: true });
  assert.equal(lockStatAfter.ino, lockStatBefore.ino);
  assert.equal(fs.readFileSync(heldLockPath, 'utf8'), JSON.stringify({ pid: 999999, nonce: 'stale-owner' }));

  assert.deepEqual(await h.invoke('maker:mcp:duplicates:choose', { id: dupId, choice: 'cindy' }), { ok: true });
  const afterChoose = await h.invoke('maker:mcp:duplicates:list');
  assert.equal(afterChoose.connections[0].choice, 'cindy');

  throwHoldInsideMutate = true;
  await assert.rejects(
    () => h.invoke('maker:pi-packages:mutate', {
      action: 'update',
      source: 'npm:pi-demo@1.0.0',
    }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.assertNoResultMismatch();
});

test('P1-1: real Pi package store skips mkdir/spawn on held read, blocks mid-flight mutate before spawn, and tracks active mutations', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-real-pi-'));
  const userDataDir = path.join(workDir, 'profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const fakePkgDir = path.join(workDir, 'installed-pkg');
  fs.mkdirSync(fakePkgDir, { recursive: true });
  fs.writeFileSync(path.join(fakePkgDir, 'package.json'), JSON.stringify({ name: 'pi-demo', version: '1.0.0' }));
  const spawnLogPath = path.join(workDir, 'spawns.jsonl');
  const listRanMarker = path.join(workDir, 'list-ran');
  const gatePortFile = path.join(workDir, 'gate-port');
  const fakePiPath = path.join(workDir, 'fake-pi.mjs');
  fs.writeFileSync(
    fakePiPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
const args = [path.basename(process.argv[1]), ...process.argv.slice(2)];
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(args) + '\\n');
if (args[0] === 'list') {
  fs.writeFileSync(${JSON.stringify(listRanMarker)}, '1');
  process.stdout.write(${JSON.stringify(['User packages:', '  npm:pi-demo@1.0.0', '    ' + fakePkgDir, ''].join(String.fromCharCode(10)))});
  process.exit(0);
}
if (args[0] === 'update' && fs.existsSync(${JSON.stringify(gatePortFile)})) {
  const port = Number(fs.readFileSync(${JSON.stringify(gatePortFile)}, 'utf8').trim());
  const sock = net.connect(port, '127.0.0.1');
  sock.on('close', () => process.exit(0));
  sock.on('error', () => process.exit(0));
  await new Promise(() => {});
} else {
  process.exit(0);
}
`,
    { mode: 0o755 },
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  let held = true;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [originalNodeOptions, `--import=${pathToFileURL(fakePiPath).href}`].filter(Boolean).join(' ');
  t.after(() => {
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalNodeOptions;
  });
  let flipHoldAfterList = false;
  const piAssertWritable = () => {
    if (flipHoldAfterList && fs.existsSync(listRanMarker)) {
      held = true;
    }
    if (held) {
      throw Object.assign(
        new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: pi held'),
        { code: 'PRECONDITION_FAILED' },
      );
    }
  };
  const piPackages = createHostPiPackages({
    userDataDir,
    piBinaryPath: process.execPath,
    assertWritable: piAssertWritable,
    isProfileHeld: () => held,
  });
  t.after(() => piPackages.close());

  const h = await createBatch4aHarness(t, {
    getPiPackages: () => piPackages,
  });

  const heldList = await h.invoke('maker:pi-packages:list');
  assert.deepEqual(heldList, { available: false, packages: [] });
  assert.equal(fs.existsSync(path.join(userDataDir, 'pi-package-home')), false);
  assert.equal(fs.existsSync(spawnLogPath), false);

  held = false;
  flipHoldAfterList = true;
  const opaqueTarget = `cindy-pi-package:${crypto.createHash('sha256').update('npm:pi-demo@1.0.0').digest('hex')}`;
  await assert.rejects(
    () => h.invoke('maker:pi-packages:mutate', {
      action: 'update',
      source: 'npm:pi-demo@1.0.0',
      mutationTarget: opaqueTarget,
    }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  const spawnsAfterAbort = fs.readFileSync(spawnLogPath, 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(spawnsAfterAbort.some(argv => argv[0] === 'update'), false, 'held mutate must not spawn native update');
  assert.equal(fs.existsSync(path.join(userDataDir, 'pi-package-home', 'cindy-package-state.json')), false);
  assert.equal(piPackages.store.hasActiveMutation(), false);

  held = false;
  flipHoldAfterList = false;
  let releaseChild;
  let childConnected;
  const childConnectedPromise = new Promise(resolve => { childConnected = resolve; });
  const gateServer = net.createServer(socket => {
    childConnected();
    releaseChild = () => socket.end();
  });
  await new Promise(resolve => gateServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => gateServer.close(resolve)));
  fs.writeFileSync(gatePortFile, String(gateServer.address().port), 'utf8');

  const mutatePromise = h.invoke('maker:pi-packages:mutate', {
    action: 'update',
    source: 'npm:pi-demo@1.0.0',
  });
  await childConnectedPromise;
  assert.equal(piPackages.store.hasActiveMutation(), true);
  let idleResolved = false;
  const idlePromise = piPackages.store.whenMutationsIdle().then(() => { idleResolved = true; });
  await Promise.resolve();
  assert.equal(idleResolved, false);
  const closing = piPackages.close();
  releaseChild();
  const mutateResult = await mutatePromise;
  assert.equal(mutateResult.changed, true);
  await idlePromise;
  await closing;
  assert.match(fs.readFileSync(path.join(userDataDir, 'pi-package-home', 'cindy-package-runtime-change-token'), 'utf8'), /^runtime:/);
  assert.equal(idleResolved, true);
  assert.equal(piPackages.store.hasActiveMutation(), false);
  h.assertNoResultMismatch();
});

test('P1-3: concurrent maker:plugins project & global saves preserve every update', { timeout: TEST_TIMEOUT_MS }, async t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-concurrent-proj-'));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const h = await createBatch4aHarness(t);

  await Promise.all([
    h.invoke('maker:plugins:set-project-enabled', projectDir, 'ssh', false),
    h.invoke('maker:plugins:set-project-enabled', projectDir, 'docs', false),
    h.invoke('maker:plugins:set-project-enabled', projectDir, 'feishu_bot', false),
  ]);
  assert.equal((await h.invoke('maker:plugins:get-state', 'ssh', projectDir)).projectOverride?.enabled, false);
  assert.equal((await h.invoke('maker:plugins:get-state', 'docs', projectDir)).projectOverride?.enabled, false);
  assert.equal((await h.invoke('maker:plugins:get-state', 'feishu_bot', projectDir)).projectOverride?.enabled, false);

  await Promise.all([
    h.invoke('maker:plugins:set-enabled', 'ssh', false),
    h.invoke('maker:plugins:set-enabled', 'docs', false),
  ]);
  assert.equal((await h.invoke('maker:plugins:get-state', 'ssh')).userOverride?.enabled, false);
  assert.equal((await h.invoke('maker:plugins:get-state', 'docs')).userOverride?.enabled, false);
  h.assertNoResultMismatch();
});

test('queued plugin writes cannot commit after their ingress owner retires', async () => {
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let currentOwner = owner;
  let writes = 0;
  const commit = async ({ assertWritable }) => {
    currentOwner = { ...owner, ownerGeneration: 3 };
    assertWritable();
    writes += 1;
    return true;
  };
  const bindings = makerPluginsIpcBindings({
    assertWritable: () => {},
    isOwnerCurrent: ingress => ingress === currentOwner,
    getPluginRegistry: () => ({
      setEnabled: (_id, _enabled, options) => commit(options),
      clearEnabled: (_id, options) => commit(options),
      setProjectEnabled: (_id, _dir, _enabled, options) => commit(options),
      clearProjectEnabled: (_id, _dir, options) => commit(options),
    }),
  });
  for (const [channel, args] of [
    ['maker:plugins:set-enabled', ['docs', false]],
    ['maker:plugins:clear-enabled', ['docs']],
    ['maker:plugins:set-project-enabled', ['/project', 'docs', false]],
    ['maker:plugins:clear-project-enabled', ['/project', 'docs']],
  ]) {
    currentOwner = owner;
    await assert.rejects(() => bindings[channel](args, { owner }), { code: 'OWNER_CHANGED' });
  }
  assert.equal(writes, 0);
});

test('P1-4: maker:browser:open-for-login blocks Chrome start when profileHold or owner switch occurs during status probe', { timeout: TEST_TIMEOUT_MS }, async t => {
  let resolveStatus;
  let startCalls = 0;
  let statusStarted;
  const statusStartedPromise = new Promise(resolve => { statusStarted = resolve; });
  const fakeExternalBackend = {
    async call(request) {
      if (request.action === 'status') {
        statusStarted();
        return new Promise(resolve => { resolveStatus = resolve; });
      }
      if (request.action === 'start') {
        startCalls += 1;
        return { ok: true, data: { running: true } };
      }
      return { ok: true, data: {} };
    },
  };

  const h = await createBatch4aHarness(t, {
    getBrowserRuntime: () => ({
      getBrowserAvailability: async () => ({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/usr/bin/google-chrome',
      }),
      openBrowserForLogin: options => openManagedBrowserForLogin(fakeExternalBackend, options),
    }),
  });

  const pendingOpen = h.invoke('maker:browser:open-for-login');
  await statusStartedPromise;
  h.setHeld(true);
  resolveStatus({ ok: true, data: { running: false } });
  await assert.rejects(
    () => pendingOpen,
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(startCalls, 0, 'start must not be called when profileHold activates during status probe');
  h.assertNoResultMismatch();
});

test('P1-5: Bot MCP preview follows fallback, pending switch, model-group dryRun and settled local ACP', { timeout: TEST_TIMEOUT_MS }, async t => {
  let activeSelection = {
    chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'xd', effort: 'high', fastMode: false }],
    followsCindyDefault: false,
  };
  let pendingIntent = undefined;
  let groupCommitCalls = 0;
  let groupPick = null;

  const h = await createBatch4aHarness(t, {
    getMcpProviders: () => [{ name: 'sse_only', isEnabled: () => true }],
    readEffectiveBotModelSelection: async () => activeSelection,
    getPendingSwitchIntent: () => pendingIntent,
    pickModelGroupRoute: async (_groupId, opts) => {
      assert.equal(opts.dryRun, true, 'preview must always pass dryRun: true');
      return groupPick ? { route: groupPick, commit: () => { groupCommitCalls += 1; } } : null;
    },
    appliedRouteStore: {
      get: async () => undefined,
      set: async () => {},
    },
  });
  t.after(() => clearSessionRuntimeControlState('bot-preview-1'));

  await h.invoke('maker:mcp:custom:create', {
    id: 'sse_only',
    name: 'SSE Server',
    transport: 'sse',
    url: 'https://sse.example.com/events',
    headers: {},
  });

  await h.dbClient.drizzle.insert(sessions).values({
    id: 'bot-preview-1',
    source: 'bot',
    status: 'active',
    agentKind: 'cc',
    model: 'sonnet',
    providerId: 'xd',
    effort: 'high',
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfiles).values({
    id: 'bot-preview-profile',
    displayName: 'Preview Bot',
    status: 'active',
    currentVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfileVersions).values({
    id: 'bot-preview-v1',
    botId: 'bot-preview-profile',
    version: 1,
    capabilitiesJson: JSON.stringify({ modelChain: activeSelection.chain }),
    createdAt: 1,
  });
  await h.dbClient.drizzle.insert(botSessionLinks).values({
    id: 'bot-preview-link',
    botId: 'bot-preview-profile',
    sessionId: 'bot-preview-1',
    role: 'canonical',
    createdAt: 1,
  });

  acceptSessionRuntimeMutation({
    sessionId: 'bot-preview-1',
    source: 'fallback',
    deferred: false,
    profile: {
      agentKind: 'claude-code',
      model: 'sonnet',
      providerId: 'xd',
      effort: 'high',
      fastMode: false,
    },
  });
  const fallbackPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-preview-1',
  });
  assert.equal(fallbackPreview.agentKind, 'claude-code');
  assert.equal(fallbackPreview.servers.find(s => s.id === 'sse_only')?.available, true);

  pendingIntent = {
    targetAgentKind: 'pi',
    model: 'glm',
    providerId: 'xd',
    effort: 'medium',
    fastMode: false,
  };
  const pendingPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-preview-1',
  });
  assert.equal(pendingPreview.agentKind, 'pi');
  pendingIntent = undefined;
  clearSessionRuntimeControlState('bot-preview-1');

  activeSelection = {
    chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'xd', effort: 'high', fastMode: false, modelGroup: 'grp-1' }],
    followsCindyDefault: false,
  };
  groupPick = { agentKind: 'cc', model: 'opus', providerId: 'xd', effort: 'high' };
  const groupPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-preview-1',
  });
  assert.equal(groupPreview.agentKind, 'claude-code');
  assert.equal(groupPreview.servers.find(s => s.id === 'sse_only')?.available, true);
  assert.equal(groupCommitCalls, 0);

  activeSelection = { chain: [], followsCindyDefault: true };
  await assert.rejects(
    () => h.invoke('maker:mcp:custom:list', {
      agentKind: 'acp',
      botSessionId: 'bot-preview-1',
    }),
    err => err.code === 'NOT_FOUND',
  );
  const sessionId = 'bot-preview-1';
  const list = () => h.invoke('maker:mcp:custom:list', { agentKind: 'codex', botSessionId: sessionId });
  const profile = { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:example:engine', effort: null, fastMode: false };
  activeSelection = { chain: [{ harness: 'pi', model: 'glm', providerId: 'xd', effort: '', fastMode: false }], followsCindyDefault: true };
  const generation = acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile, deferred: true });
  assert.equal((await list()).engineKind, 'acp');
  await h.dbClient.drizzle.update(sessions).set(profile).where(eq(sessions.id, sessionId));
  assert.equal(settlePendingSessionRuntimeMutation(sessionId, generation), true);
  activeSelection = { chain: [], followsCindyDefault: true };
  const first = await list();
  assert.equal(first.agentKind, 'pi');
  assert.equal(first.engineKind, 'acp');
  assert.deepEqual(await list(), first);
  pendingIntent = { targetAgentKind: 'codex', model: 'gpt-5', providerId: 'xd' };
  assert.equal((await list()).agentKind, 'codex');
  pendingIntent = undefined;
  await h.dbClient.drizzle.update(sessions).set({ agentDeviceId: 'other-computer' }).where(eq(sessions.id, sessionId));
  await assert.rejects(list, err => err.code === 'NOT_FOUND');
  await h.dbClient.drizzle.update(sessions).set({ agentDeviceId: null }).where(eq(sessions.id, sessionId));
  await h.dbClient.drizzle.update(botSessionLinks).set({ archivedAt: 2 }).where(eq(botSessionLinks.sessionId, sessionId));
  await assert.rejects(list, err => err.code === 'NOT_FOUND');
  h.assertNoResultMismatch();
});

test('P2-6: Account A MCP harness refresh never invalidates Account B Pi runtime after owner switch', { timeout: TEST_TIMEOUT_MS }, async t => {
  let resolveCodexA;
  let codexStarted;
  const codexStartedPromise = new Promise(resolve => { codexStarted = resolve; });
  let accountAInvalidated = 0;
  let accountBInvalidated = 0;
  const runtimeA = { invalidatePiEnvironment: () => { accountAInvalidated += 1; } };
  const runtimeB = { invalidatePiEnvironment: () => { accountBInvalidated += 1; } };
  let activeMcpRuntime = runtimeA;

  const isOwnerCurrent = ingress => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };
  const refreshMcpHarnesses = createHostMcpHarnessRefresher({
    getCodexRefresher: () => async () => {
      codexStarted();
      await new Promise(resolve => { resolveCodexA = resolve; });
    },
    getMcpRuntime: () => activeMcpRuntime,
    isOwnerCurrent,
  });

  const h = await createBatch4aHarness(t, {
    isOwnerCurrent,
    refreshMcpHarnesses,
  });

  const pendingRefresh = h.invoke('maker:mcp:custom:refresh');
  await codexStartedPromise;

  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch4a-b' });
  activeMcpRuntime = runtimeB;

  resolveCodexA();
  await assert.rejects(() => pendingRefresh, err => err.code === 'OWNER_CHANGED');
  assert.equal(accountBInvalidated, 0, 'Account A refresh must never invalidate Account B Pi runtime');
  assert.equal(accountAInvalidated, 0, 'Stale Account A runtime must not be invalidated after owner switch');
  h.assertNoResultMismatch();
});

test('P2-6b: Host MCP harness refresh triggers live session MCP hot-mount sync only for the current owner', { timeout: TEST_TIMEOUT_MS }, async t => {
  const syncedReasons = [];
  const runtime = { invalidatePiEnvironment: () => {} };
  const isOwnerCurrent = ingress => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };
  const refreshMcpHarnesses = createHostMcpHarnessRefresher({
    getCodexRefresher: () => async () => {},
    getMcpRuntime: () => runtime,
    syncLiveSessionsMcp: async reason => { syncedReasons.push(reason); },
    isOwnerCurrent,
  });

  const h = await createBatch4aHarness(t, {
    isOwnerCurrent,
    refreshMcpHarnesses,
  });

  await h.invoke('maker:mcp:custom:refresh');
  assert.deepEqual(syncedReasons, ['custom-mcp']);
  h.assertNoResultMismatch();
});

test('custom MCP OAuth cleanup racing a profile hold maps to a stable error and still refreshes providers after an update', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch4aHarness(t);
  const server = { id: 'srv1', name: 'Server 1', transport: 'http', url: 'https://example.com/mcp', headers: {} };
  await h.invoke('maker:mcp:custom:create', server);
  const refreshesBefore = h.counts().providerRefreshCount;
  h.setForgetOAuthHook(() => { throw new Error('MCP_OAUTH_STOPPED'); });

  await assert.rejects(
    () => h.invoke('maker:mcp:custom:update', { ...server, name: 'Renamed', url: 'https://example.com/other' }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(h.counts().providerRefreshCount, refreshesBefore + 1);
  const updated = (await h.invoke('maker:mcp:custom:list')).servers.find(entry => entry.id === 'srv1');
  assert.equal(updated?.url, 'https://example.com/other');

  await assert.rejects(() => h.invoke('desktop:mcp:disconnect', 'srv1'), err => err.code === 'PRECONDITION_FAILED');
  await assert.rejects(() => h.invoke('maker:mcp:custom:delete', 'srv1'), err => err.code === 'PRECONDITION_FAILED');
  assert.ok((await h.invoke('maker:mcp:custom:list')).servers.some(entry => entry.id === 'srv1'));

  h.setForgetOAuthHook(() => { h.setHeld(true); throw new Error('MCP_OAUTH_STOPPED'); });
  await assert.rejects(() => h.invoke('desktop:mcp:disconnect', 'srv1'), err => err.code === 'PRECONDITION_FAILED' && /HOST_PROFILE_IN_USE_BY_DESKTOP/.test(String(err.message)));
  h.assertNoResultMismatch();
});

test('P2-7: legacy valid custom MCP config with >64 headers and long URL edits cleanly via Host IPC', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch4aHarness(t);
  const headers = Object.fromEntries(
    Array.from({ length: 65 }, (_, i) => [`X-Legacy-Header-${String(i + 1).padStart(2, '0')}`, `val-${i + 1}`]),
  );
  const longUrl = `https://legacy.example.com/mcp?q=${'a'.repeat(4200)}`;
  await h.customStore.createCustomMcpServer({
    id: 'legacy_many_headers',
    name: 'Legacy 65 Headers',
    transport: 'http',
    url: longUrl,
    headers,
  });

  const listed = await h.invoke('maker:mcp:custom:list');
  const existing = listed.servers.find(s => s.id === 'legacy_many_headers');
  assert.ok(existing);
  assert.equal(Object.keys(existing.headers).length, 65);

  assert.deepEqual(
    await h.invoke('maker:mcp:custom:update', {
      ...existing,
      name: 'Legacy 65 Headers Renamed',
    }),
    { ok: true },
  );
  const updated = (await h.invoke('maker:mcp:custom:list')).servers.find(s => s.id === 'legacy_many_headers');
  assert.equal(updated?.name, 'Legacy 65 Headers Renamed');
  assert.equal(updated?.url, longUrl);
  assert.equal(Object.keys(updated?.headers ?? {}).length, 65);
  h.assertNoResultMismatch();
});

test('Round-2 P1-1: Pi mutation waiting on peer lock is cancelled on store.close() and never runs after peer releases', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-pi-close-'));
  const userDataDir = path.join(workDir, 'profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const spawnLogPath = path.join(workDir, 'spawns.jsonl');
  const fakePiPath = path.join(workDir, 'fake-pi.mjs');
  fs.writeFileSync(
    fakePiPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`,
    { mode: 0o755 },
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const piPackages = createHostPiPackages({
    userDataDir,
    piBinaryPath: fakePiPath,
  });

  const lockPath = path.join(userDataDir, 'pi-package-home.mutation.lock');
  let peerEntered;
  const peerEnteredPromise = new Promise(resolve => { peerEntered = resolve; });
  let releasePeer;
  const peerReleasePromise = new Promise(resolve => { releasePeer = resolve; });
  const peerLock = withSecurityBoundaryLock(
    lockPath,
    { label: 'peer-pi-lock', waitMs: 5_000 },
    async status => {
      assert.equal(status.held, true);
      peerEntered();
      await peerReleasePromise;
    },
  );
  await peerEnteredPromise;

  const updateReq = { action: 'update', source: 'npm:pi-demo@1.0.0' };
  const pendingMutation = piPackages.store.mutatePiPackage(
    updateReq,
    issuePiPackageMutationGrant(updateReq),
  );
  assert.equal(piPackages.store.hasActiveMutation(), true);

  const closePromise = piPackages.close();
  await assert.rejects(() => pendingMutation, err => err.code === 'OWNER_CHANGED');
  await closePromise;
  assert.equal(piPackages.store.hasActiveMutation(), false);

  releasePeer();
  await peerLock;
  assert.equal(fs.existsSync(spawnLogPath), false, 'cancelled Pi waiter must never spawn after peer releases lock');
  await assert.rejects(
    () => piPackages.store.mutatePiPackage(updateReq, issuePiPackageMutationGrant(updateReq)),
    err => err.code === 'OWNER_CHANGED',
  );
});

test('Round-2 P1-2: withCrossProcessLock rechecks guard inside quarantineAdvisoryLock after acquiring reclaim gate and re-inspecting', { timeout: TEST_TIMEOUT_MS }, async t => {
  const heldLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4a-quarantine-'));
  t.after(() => fs.rmSync(heldLockDir, { recursive: true, force: true }));
  const lockPath = path.join(heldLockDir, 'prefs.json.lock');
  const stalePayload = JSON.stringify({ pid: 999999, nonce: 'dead-owner' });
  fs.writeFileSync(lockPath, stalePayload, 'utf8');
  const staleDate = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, staleDate, staleDate);
  const statBefore = fs.statSync(lockPath, { bigint: true });

  const gateDir = `${lockPath}.reclaim.d`;
  let checksWithOwnGate = 0;
  await assert.rejects(
    () => withCrossProcessLock(
      lockPath,
      {
        label: 'quarantine-mid-check',
        waitMs: 1_000,
        beforeAttempt: () => {
          if (
            fs.existsSync(gateDir)
            && fs.readdirSync(gateDir).some(entry => entry.startsWith('gate-') && entry.endsWith('.json'))
          ) {
            checksWithOwnGate += 1;
            if (checksWithOwnGate >= 3) {
              throw Object.assign(new Error('[PRECONDITION_FAILED] held mid-quarantine'), { code: 'PRECONDITION_FAILED' });
            }
          }
        },
      },
      async () => 'should-not-run',
    ),
    err => err.code === 'PRECONDITION_FAILED',
  );

  assert.equal(checksWithOwnGate, 3);
  const statAfter = fs.statSync(lockPath, { bigint: true });
  assert.equal(statAfter.ino, statBefore.ino, 'stale lock must not be renamed or removed when held flips during quarantine');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), stalePayload);
  assert.deepEqual(
    fs.readdirSync(heldLockDir),
    ['prefs.json.lock'],
    'reclaim gate must be released cleanly in finally without leaving residue',
  );
});

test('Round-2 P1-4: real ExternalChromeBackend blocks native start when profileHold or owner switch occurs during inner startInRoute status probe', { timeout: TEST_TIMEOUT_MS }, async t => {
  let nativeStatusCalls = 0;
  let nativeStartCalls = 0;
  let createRuntimeCalls = 0;
  let innerStatusStarted;
  let resolveInnerStatus;
  let resetInnerWait = () => {
    innerStatusStarted = undefined;
    resolveInnerStatus = undefined;
    return new Promise(resolve => { innerStatusStarted = resolve; });
  };
  let innerStatusStartedPromise = resetInnerWait();

  const makeNativeRuntime = () => ({
    async call(request) {
      if (request.action === 'status') {
        nativeStatusCalls += 1;
        if (nativeStatusCalls % 2 === 0) {
          innerStatusStarted?.();
          return new Promise(resolve => { resolveInnerStatus = resolve; });
        }
        return { ok: true, status: 200, data: { running: false } };
      }
      if (request.action === 'start') {
        nativeStartCalls += 1;
        return { ok: true, status: 200, data: { running: true } };
      }
      if (request.action === 'stop') {
        return { ok: true, status: 200, data: { stopped: true } };
      }
      return { ok: true, status: 200, data: {} };
    },
  });

  const externalChromeBackend = new ExternalChromeBackend(
    makeNativeRuntime(),
    { warn: () => {} },
    {
      createRuntime: () => {
        createRuntimeCalls += 1;
        return makeNativeRuntime();
      },
      cdpHttpUrl: 'http://127.0.0.1:18800',
      managedUserDataDir: '/tmp/cindy-test-managed-chrome',
      isBrowserGone: async () => true,
    },
  );
  const queue = createBrowserProfileLifecycleQueue();
  const externalBackend = wrapRuntimeWithProfileLifecycleQueue(externalChromeBackend, queue);

  const h = await createBatch4aHarness(t, {
    getBrowserRuntime: () => ({
      getBrowserAvailability: async () => ({
        detected: true,
        browserKind: 'chrome',
        executablePath: '/usr/bin/google-chrome',
      }),
      openBrowserForLogin: options => openManagedBrowserForLogin(externalBackend, options),
    }),
  });

  const openHeld = h.invoke('maker:browser:open-for-login');
  await innerStatusStartedPromise;
  h.setHeld(true);
  resolveInnerStatus({ ok: true, status: 200, data: { running: false } });
  await assert.rejects(() => openHeld, err => err.code === 'PRECONDITION_FAILED');
  assert.equal(nativeStatusCalls, 2);
  assert.equal(nativeStartCalls, 0, 'native start must not run after held flips during inner status');
  assert.equal(createRuntimeCalls, 0, 'createRuntime must not run after held flips during inner status');

  h.setHeld(false);
  innerStatusStartedPromise = resetInnerWait();
  const openOwnerSwitch = h.invoke('maker:browser:open-for-login');
  await innerStatusStartedPromise;
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch4a-switched' });
  resolveInnerStatus({ ok: true, status: 200, data: { running: false } });
  await assert.rejects(() => openOwnerSwitch, err => err.code === 'OWNER_CHANGED');
  assert.equal(nativeStatusCalls, 4);
  assert.equal(nativeStartCalls, 0, 'native start must not run after owner switch during inner status');
  assert.equal(createRuntimeCalls, 0);
  h.assertNoResultMismatch();
});

test('Round-2 P1-5: existing Bot MCP preview reader refreshes bot-route-applied.v1.json after an independent writer commits', { timeout: TEST_TIMEOUT_MS }, async t => {
  const configuredChain = [{ harness: 'codex', model: 'gpt-5', providerId: 'xd', effort: 'high', fastMode: false }];
  const h = await createBatch4aHarness(t, {
    getMcpProviders: () => [{ name: 'sse_applied', isEnabled: () => true }],
    readEffectiveBotModelSelection: async () => ({ chain: configuredChain, followsCindyDefault: false }),
  });

  await h.invoke('maker:mcp:custom:create', {
    id: 'sse_applied',
    name: 'SSE Applied',
    transport: 'sse',
    url: 'https://sse-applied.example.com/events',
    headers: {},
  });

  await h.dbClient.drizzle.insert(sessions).values({
    id: 'bot-applied-1',
    source: 'bot',
    status: 'active',
    agentKind: 'cc',
    model: 'sonnet',
    providerId: 'xd',
    effort: 'high',
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfiles).values({
    id: 'bot-applied-profile',
    displayName: 'Applied Bot',
    status: 'active',
    currentVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  });
  await h.dbClient.drizzle.insert(botProfileVersions).values({
    id: 'bot-applied-v1',
    botId: 'bot-applied-profile',
    version: 1,
    capabilitiesJson: JSON.stringify({ modelChain: configuredChain }),
    createdAt: 1,
  });
  await h.dbClient.drizzle.insert(botSessionLinks).values({
    id: 'bot-applied-link',
    botId: 'bot-applied-profile',
    sessionId: 'bot-applied-1',
    role: 'canonical',
    createdAt: 1,
  });

  const firstPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-applied-1',
  });
  assert.equal(firstPreview.agentKind, 'codex');
  assert.equal(firstPreview.servers.find(s => s.id === 'sse_applied')?.available, false);

  const independentAppliedStore = createBotRouteAppliedStore(() => ownerScopedUserDataPath());
  const independentReconciler = createBotModelRouteReconciler({
    ownerEpoch: () => 'writer-epoch',
    applied: independentAppliedStore,
    apply: async () => undefined,
    read: async () => ({
      chain: configuredChain,
      followsCindyDefault: false,
      hasRuntimeOverride: false,
      current: {
        agentKind: 'claude-code',
        model: 'sonnet',
        providerId: 'xd',
        effort: 'high',
        fastMode: false,
      },
    }),
  });
  await independentReconciler.acceptTaskChoice('bot-applied-1');

  const secondPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-applied-1',
  });
  assert.equal(secondPreview.agentKind, 'claude-code');
  assert.equal(secondPreview.servers.find(s => s.id === 'sse_applied')?.available, true);

  await independentAppliedStore.set('bot-applied-1', '["different-config"]');
  const thirdPreview = await h.invoke('maker:mcp:custom:list', {
    agentKind: 'codex',
    botSessionId: 'bot-applied-1',
  });
  assert.equal(thirdPreview.agentKind, 'codex');
  assert.equal(thirdPreview.servers.find(s => s.id === 'sse_applied')?.available, false);
  h.assertNoResultMismatch();
});

test('maker-mcp: Host IPC wire schemas and result fields allow headersUnreadable on list and ciphertext-preserving update', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch4aHarness(t);
  const brokenCiphertext = 'safe-storage:v1:corrupted-payload';
  await h.dbClient.drizzle.insert(customMcpServers).values([
    {
      id: 'healthy_srv',
      name: 'Healthy',
      transport: 'http',
      url: 'https://healthy.example.invalid/mcp',
      headers: '{}',
      sortOrder: 0,
      createdAt: 100,
      updatedAt: 100,
    },
    {
      id: 'broken_srv',
      name: 'Broken',
      transport: 'http',
      url: 'https://broken.example.invalid/mcp',
      headers: brokenCiphertext,
      sortOrder: 1,
      createdAt: 101,
      updatedAt: 101,
    },
  ]);

  const listed = await h.invoke('maker:mcp:custom:list');
  assert.deepEqual(
    listed.servers.map(server => ({ id: server.id, headersUnreadable: server.headersUnreadable ?? false })),
    [
      { id: 'healthy_srv', headersUnreadable: false },
      { id: 'broken_srv', headersUnreadable: true },
    ],
  );

  assert.deepEqual(
    await h.invoke('maker:mcp:custom:update', {
      id: 'broken_srv',
      name: 'Broken Renamed',
      transport: 'http',
      url: 'https://broken.example.invalid/mcp',
      headersUnreadable: true,
    }),
    { ok: true },
  );

  const storedAfterRename = await h.dbClient.drizzle
    .select({ name: customMcpServers.name, headers: customMcpServers.headers })
    .from(customMcpServers)
    .where(eq(customMcpServers.id, 'broken_srv'))
    .get();
  assert.equal(storedAfterRename.name, 'Broken Renamed');
  assert.equal(storedAfterRename.headers, brokenCiphertext);
  h.assertNoResultMismatch();
});
