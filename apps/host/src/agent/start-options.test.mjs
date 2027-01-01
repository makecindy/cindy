import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelContext } from './model-context.ts';
import { createHostStartOptions } from './start-options.ts';
import { storedSessionOptions } from './input-queue.mjs';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { getSessionFastMode, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.ts';
import { setThinkingEnabledInMemory } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.ts';
import { captureUsagePricing } from '../../../desktop/src/main/maker-host/model-usage-pricing.ts';
import { writeSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.ts';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.ts';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.ts';
import { getActiveCatalog, setCustomProviders } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { writeModelContextLimit } from '../../../desktop/src/main/maker-host/model-context-limit-store.ts';
import { saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.ts';
import {
  isSubscriptionAccountPoolProvider,
  placeSubscriptionAccount,
} from '../../../desktop/src/main/subscription-accounts/placement.ts';
import {
  resolveRemoteContextWindow,
  resolveRouteContextWindowBounds,
} from '../../../desktop/src/shared/sessionContextWindow.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { prepareDeviceShareBinding } from '../../../desktop/src/main/device-link/deviceShareBindingCore.ts';
import { closeDeviceShareSession, prepareDeviceShareSession } from '../../../desktop/src/main/device-link/deviceShareSessionCore.ts';
import { LOCAL_AGENT_CLIENT } from '@cindy/maker-core';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostProviderConfig } from './provider-config.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../../../desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

function temporaryProfile(t, prefix = 'cindy-host-start-options-') {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function setup(t, ownerId, ensureProviderCatalog, refreshModels) {
  const profile = temporaryProfile(t);
  configureHostOwner({ userDataDir: profile, ownerId });
  const modelContext = createHostModelContext({ readGatewayKey: () => null, hasCodexOAuthLogin: () => false,
    codexAccountState: () => ({ authenticated: false }) });
  const policies = [];
  const fastPolicies = {
    createSubscriptionFastPolicy: (sessionId, resolveProvider) => {
      const policy = { sessionId, resolveProvider };
      policies.push(policy);
      return policy;
    },
  };
  const warnings = [];
  const start = createHostStartOptions({ modelContext, fastPolicies, ensureProviderCatalog, refreshModels,
    logger: { warn: (message) => warnings.push(message) } });
  return { start, modelContext, policies, warnings };
}

test('only a local Codex start runs the pending Codex runtime restart, once per start', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { modelContext } = setup(t, 'owner-restart');
  const restarts = [];
  let failure = null;
  const start = createHostStartOptions({ modelContext, logger: { warn() {} },
    beforeLocalCodexSessionStart: async () => { restarts.push('restart'); if (failure) throw failure; } });
  await start.onBeforeStart({ agentKind: 'codex' });
  assert.deepEqual(restarts, ['restart']);
  await start.onBeforeStart({ agentKind: 'codex' });
  assert.equal(restarts.length, 2, 'each start runs it once');
  await start.onBeforeStart({ agentKind: 'codex', remoteHostId: 'remote-1' });
  await start.onBeforeStart({ agentKind: 'claude-code' });
  await start.onBeforeStart({ agentKind: 'pi' });
  assert.equal(restarts.length, 2, 'remote Codex, Claude and Pi starts do not');
  failure = new Error('restart failed');
  await assert.rejects(start.onBeforeStart({ agentKind: 'codex' }), /restart failed/);
});

test('shared starts preserve remote context without projecting placeholder Skills or reloading them', async t => {
  const { modelContext } = setup(t, 'shared-start');
  const profile = ownerScopedPath();
  configureAppDataDir(temporaryProfile(t));
  const restarts = [];
  const reloads = [];
  const start = createHostStartOptions({ modelContext, logger: { warn() {} },
    beforeLocalCodexSessionStart: async () => restarts.push('restart'),
    reloadCodexSkills: async dir => reloads.push(dir) });
  const seed = dir => {
    const source = path.join(dir, '.agents', 'skills', 'fixture');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'local');
  };
  for (const agentKind of ['cc', 'pi', 'codex']) {
    const id = randomUUID();
    const remote = { workingDir: '/repo/src', projectRoot: '/repo' };
    const { localDir: workingDir } = prepareDeviceShareBinding(profile,
      { ...remote, op: 'prepare', clientId: id, shareId: 'share', useWorktree: false, permissionMode: 'ask' },
      { ...remote, workspaceId: 'a'.repeat(64), platform: 'linux' });
    seed(workingDir);
    const opts = storedSessionOptions({ agentKind, workingDir, model: 'fixture', sdkSessionId: 'resume' });
    await start.prepareStartOptions(id, opts);
    assert.equal(fs.existsSync(path.join(workingDir, '.claude')), false);
    const documents = [{ source: 'AGENTS.md', text: 'remote' }];
    await prepareDeviceShareSession(id, opts, { profile, getSession: () => undefined,
      invoke: async () => ({ documents, canRequestWrite: false, isGitRepo: true }) });
    try {
      await start.onBeforeStart({ agentKind: opts.agentKind, workingDir });
      assert.equal(fs.existsSync(path.join(workingDir, '.claude')), false);
      const hosted = opts.deviceHosted ?? opts[LOCAL_AGENT_CLIENT].sharedWorkspace;
      assert.equal(hosted.workingDir, remote.workingDir);
      assert.deepEqual(JSON.parse(hosted.projectContext), { projectRoot: remote.projectRoot, documents });
      if (agentKind === 'codex') assert.equal(opts[LOCAL_AGENT_CLIENT].storageDirectory, path.join(workingDir, '.cindy-device-share'));
    } finally {
      closeDeviceShareSession(opts);
    }
  }
  assert.deepEqual(reloads, []);
  assert.deepEqual(restarts, ['restart']);
  const local = path.join(profile, 'repo', 'device-share-workspaces', 'src');
  seed(local);
  await start.onBeforeStart({ agentKind: 'codex', workingDir: local, remoteHostId: 'ssh' });
  assert.equal(fs.existsSync(path.join(local, '.claude')), false);
  await start.onBeforeStart({ agentKind: 'codex', workingDir: local });
  assert.equal(fs.readFileSync(path.join(local, '.claude', 'skills', 'fixture', 'SKILL.md'), 'utf8'), 'local');
  assert.deepEqual(reloads, [local]);
});

test('a Codex start freezes its provider, gets the Fast policy and a price-tier reader', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, policies } = setup(t, 'start-options-codex');
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model', fastMode: true };
  await start.prepareStartOptions('codex-task', opts);
  assert.equal(getSessionProvider('codex-task'), 'openai');
  assert.equal(policies.length, 1);
  assert.equal(opts.fastModePolicy, policies[0]);
  assert.equal(policies[0].resolveProvider(), 'openai');
  assert.equal(getSessionFastMode('codex-task'), true);
  assert.equal(typeof opts.resolveUsagePriceVariant, 'function');
  assert.equal(opts.getPriceVariant, undefined);
  captureUsagePricing('codex-task', 'priority', 'thread-1')({ type: 'response.completed',
    response: { model: 'gpt-5.4', usage: { input_tokens: 10, output_tokens: 2 } } });
  assert.deepEqual(opts.resolveUsagePriceVariant({ threadId: 'thread-1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }),
    { priceVariant: 'priority', model: 'gpt-5.4' });
  start.onClose('codex-task');
  captureUsagePricing('codex-task', 'priority', 'thread-1')({ type: 'response.completed',
    response: { model: 'gpt-5.4', usage: { input_tokens: 10, output_tokens: 2 } } });
  assert.equal(opts.resolveUsagePriceVariant({ threadId: 'thread-1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }), undefined);
});

test('a Pi start follows the session Fast axis for its price tier and restores the remembered thinking switch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-pi');
  setThinkingEnabledInMemory('pi', 'fixture-provider', 'fixture-model', false);
  const opts = { agentKind: 'pi', providerId: 'fixture-provider', model: 'fixture-model', fastMode: true };
  await start.prepareStartOptions('pi-task', opts);
  assert.equal(opts.thinkingEnabled, false);
  assert.equal(opts.getPriceVariant(), 'priority');
  setSessionFastMode('pi-task', false);
  assert.equal(opts.getPriceVariant(), 'standard');

  const explicit = { agentKind: 'pi', providerId: 'fixture-provider', model: 'fixture-model', thinkingEnabled: true };
  await start.prepareStartOptions('pi-task-2', explicit);
  assert.equal(explicit.thinkingEnabled, true);
});

test('the saved task budget is settled against the catalog with the Host route resolver', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, modelContext } = setup(t, 'start-options-budget');
  const catalog = getActiveCatalog();
  const route = catalog.providers.flatMap(provider => (provider.models['claude-code'] ?? [])
    .filter(model => provider.routing['claude-code']?.disabled !== true && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 100_000)
    .map(model => ({ providerId: provider.id, model })))[0];
  assert.ok(route, 'the catalog routes a Claude model with a large window');
  writeSessionContextWindowBudget('budget-task', 60_000);
  const opts = { agentKind: 'claude-code', providerId: route.providerId, model: route.model.id };
  await start.prepareStartOptions('budget-task', opts);
  const expected = createSessionContextBudget({
    resolveContextProviderId: modelContext.resolveContextProviderId, readSessionContextWindowBudget, logger: { warn() {} },
  }).resolveConfiguredContextWindow(catalog, 'claude-code', route.providerId, route.model.id, 60_000);
  assert.equal(opts.contextWindowBudget, expected ?? undefined);

  const plain = { agentKind: 'claude-code', providerId: route.providerId, model: route.model.id, contextWindowBudget: undefined };
  await start.prepareStartOptions('no-budget-task', plain);
  assert.equal(Object.hasOwn(plain, 'contextWindowBudget'), false);
});

test('a start after the account changed is refused with the desktop marker', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-owner-a');
  configureHostOwner({ userDataDir: temporaryProfile(t, 'cindy-host-start-options-b-'), ownerId: 'start-options-owner-b' });
  await assert.rejects(
    start.prepareStartOptions('stale-task', { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY' && /^ACCOUNT_PROVIDER_NOT_READY: /.test(error.message),
  );
  assert.equal(getSessionProvider('stale-task'), null);
});

test('a start waits for the account provider catalog before it freezes the provider', { timeout: TEST_TIMEOUT_MS }, async t => {
  const order = [];
  const { start } = setup(t, 'start-options-catalog', async () => { order.push('catalog'); });
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await start.prepareStartOptions('catalog-task', opts);
  order.push(getSessionProvider('catalog-task'));
  assert.deepEqual(order, ['catalog', 'openai']);
});

test('a start whose catalog refresh fails, or whose owner changes during it, is refused with the desktop marker', { timeout: TEST_TIMEOUT_MS }, async t => {
  const failing = setup(t, 'start-options-catalog-fail', async () => { throw new Error('PROVIDER_OWNER_CHANGED'); });
  await assert.rejects(failing.start.prepareStartOptions('fail-task', { agentKind: 'codex', providerId: 'openai', model: 'm' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY');
  assert.equal(getSessionProvider('fail-task'), null);

  const switching = setup(t, 'start-options-catalog-switch', async () => {
    configureHostOwner({ userDataDir: temporaryProfile(t, 'cindy-host-start-options-c-'), ownerId: 'start-options-other-owner' });
  });
  await assert.rejects(switching.start.prepareStartOptions('switch-task', { agentKind: 'codex', providerId: 'openai', model: 'm' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY');
  assert.equal(getSessionProvider('switch-task'), null);
});

test('a start refreshes the model lists after the catalog wait and passes the disabled plugins', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const order = [];
  const { start } = setup(t, 'start-options-plugins', async () => { order.push('catalog'); }, () => { order.push('models'); });
  const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-start-options-work-'));
  t.after(() => fs.rmSync(workingDir, { recursive: true, force: true }));
  const opts = { agentKind: 'claude-code', providerId: 'xd', model: 'fixture-model', workingDir, vendorOptions: { kept: true } };
  await start.prepareStartOptions('plugins-task', opts);
  assert.deepEqual(order, ['catalog', 'models']);
  assert.equal(opts.vendorOptions.kept, true);
  assert.deepEqual(opts.vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY], []);
});

test('a task restored with Fast saved on its row starts on the priority price tier', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-restore-fast');
  const opts = storedSessionOptions({ agentKind: 'pi', model: 'fixture-model', providerId: 'fixture-provider', fastMode: true });
  assert.equal(opts.fastMode, true);
  await start.prepareStartOptions('restored-pi-task', opts);
  assert.equal(opts.getPriceVariant(), 'priority');
});

test('a plugin engine (acp) start freezes its provider, keeps workdir prep, and skips built-in catalog/fast/budget/pricing hooks', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { start, policies } = setup(t, 'start-options-acp');
  const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-start-options-acp-work-'));
  t.after(() => fs.rmSync(workingDir, { recursive: true, force: true }));
  writeSessionContextWindowBudget('acp-task', 60_000);
  const opts = {
    agentKind: 'acp',
    providerId: 'acp-plugin:_ns__local__demo:engine',
    model: 'default',
    workingDir,
    contextWindowBudget: 60_000,
    vendorOptions: { existing: true },
  };
  await start.prepareStartOptions('acp-task', opts);
  assert.equal(getSessionProvider('acp-task'), 'acp-plugin:_ns__local__demo:engine');
  assert.equal(policies.length, 0, 'acp does not attach a built-in subscription Fast policy');
  assert.equal(opts.fastModePolicy, undefined);
  assert.equal(Object.hasOwn(opts, 'contextWindowBudget'), false, 'acp drops Cindy working-context budget');
  assert.equal(opts.resolveUsagePriceVariant, undefined);
  assert.equal(opts.getPriceVariant, undefined);
  assert.equal(opts.vendorOptions.existing, true);
  assert.deepEqual(opts.vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY], []);
});

test('authoritative API-key pool roots and merged aliases stay capped at declared windows while standalone custom providers honor modelLimit overrides', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.realpathSync(temporaryProfile(t));
  const ownerId = 'start-options-api-key-pool-window';
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  setCurrentDbClient(dbClient, ownerId);
  t.after(async () => {
    clearCurrentDbClient(dbClient);
    await dbClient.dispose().catch(() => undefined);
  });
  const modelContext = createHostModelContext({
    readGatewayKey: () => null,
    hasCodexOAuthLogin: () => false,
    codexAccountState: () => ({ authenticated: false }),
  });
  const start = createHostStartOptions({ modelContext, logger: { warn() {} } });

  await saveApiKeyPoolMembers(
    'pool-root-key',
    [{ connectionId: 'pool-root-key' }, { connectionId: 'merged-member-key' }],
    () => {},
  );
  await saveApiKeyPoolMembers(
    'mixed-pool-root',
    [{ connectionId: 'mixed-pool-root' }],
    () => {},
  );
  await saveApiKeyPoolMembers(
    'standalone-api-key',
    [{ connectionId: 'standalone-api-key' }],
    () => {},
  );

  assert.equal(isSubscriptionAccountPoolProvider('pool-root-key'), false);
  assert.equal(isSubscriptionAccountPoolProvider('merged-member-key'), true);
  assert.equal(isSubscriptionAccountPoolProvider('mixed-pool-root'), false);
  assert.equal(isSubscriptionAccountPoolProvider('standalone-api-key'), false);

  await updatePool('openai', () => defaultPool());
  await placeSubscriptionAccount('openai', ['default'], 'mixed-pool-root', () => {});

  assert.equal(isSubscriptionAccountPoolProvider('pool-root-key'), true);
  assert.equal(isSubscriptionAccountPoolProvider('merged-member-key'), true);
  assert.equal(isSubscriptionAccountPoolProvider('mixed-pool-root'), true);
  assert.equal(isSubscriptionAccountPoolProvider('standalone-api-key'), false);
  assert.equal(isSubscriptionAccountPoolProvider('basalt-custom'), false);

  const modelId = 'Qwen3.8-FN-NVFP4-DQ6_K';
  const providerIds = ['pool-root-key', 'merged-member-key', 'mixed-pool-root', 'standalone-api-key', 'basalt-custom'];
  for (const id of providerIds) {
    await createCustomProvider({
      id,
      name: id,
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:8080/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: modelId, name: modelId, contextWindow: 262_144 }],
        },
      },
    });
    writeModelContextLimit('pi', id, modelId, 524_288);
  }
  t.after(() => setCustomProviders([]));

  const credentials = await createCredentialStore({
    userDataDir: profile,
    codec: {
      encrypt: value => Buffer.from(value).toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString(),
    },
  });
  const providerConfig = createHostProviderConfig({
    profileDir: profile,
    ownerId,
    credentials,
    openExternal: async () => { throw new Error('unused'); },
    getClaudeBinary: () => null,
  });
  t.after(async () => { await providerConfig.close().catch(() => undefined); });

  const views = await providerConfig.publicViewsReadOnly();
  const catalog = getActiveCatalog();

  assert.equal(views.find(view => view.id === 'pool-root-key')?.subscriptionAccountPool, 'openai');
  assert.equal(views.find(view => view.id === 'mixed-pool-root')?.subscriptionAccountPool, 'openai');
  assert.equal(views.find(view => view.id === 'merged-member-key')?.subscriptionPoolAlias, true);
  assert.equal(views.find(view => view.id === 'standalone-api-key')?.subscriptionAccountPool, undefined);
  assert.equal(views.find(view => view.id === 'basalt-custom')?.subscriptionAccountPool, undefined);

  for (const id of ['pool-root-key', 'merged-member-key', 'mixed-pool-root']) {
    assert.equal(start.resolveConfiguredContextWindow(catalog, 'pi', id, modelId), 262_144);
    assert.equal(start.resolveConfiguredContextWindow(catalog, 'pi', id, modelId, 400_000), 262_144);
    assert.deepEqual(
      {
        defaultEffectiveWindow: start.resolveSessionContextWindowBounds({ catalog, agent: 'pi', providerId: id, modelId }).defaultEffectiveWindow,
        maxEffectiveWindow: start.resolveSessionContextWindowBounds({ catalog, agent: 'pi', providerId: id, modelId }).maxEffectiveWindow,
      },
      { defaultEffectiveWindow: 262_144, maxEffectiveWindow: 262_144 },
    );
    assert.equal(
      resolveRemoteContextWindow({ catalog: { providers: views }, agent: 'pi', providerId: id, modelId, isProviderShare: false }),
      262_144,
    );
    assert.deepEqual(
      resolveRouteContextWindowBounds({ providers: views }, 'pi', id, modelId, 'remote'),
      { providerId: id, defaultWindow: 262_144, maxWindow: 262_144 },
    );
  }

  for (const id of ['standalone-api-key', 'basalt-custom']) {
    assert.equal(start.resolveConfiguredContextWindow(catalog, 'pi', id, modelId), 524_288);
    assert.equal(start.resolveConfiguredContextWindow(catalog, 'pi', id, modelId, 300_000), 300_000);
    assert.deepEqual(
      {
        defaultEffectiveWindow: start.resolveSessionContextWindowBounds({ catalog, agent: 'pi', providerId: id, modelId }).defaultEffectiveWindow,
        maxEffectiveWindow: start.resolveSessionContextWindowBounds({ catalog, agent: 'pi', providerId: id, modelId }).maxEffectiveWindow,
      },
      { defaultEffectiveWindow: 524_288, maxEffectiveWindow: 524_288 },
    );
    assert.equal(
      resolveRemoteContextWindow({ catalog: { providers: views }, agent: 'pi', providerId: id, modelId, isProviderShare: false }),
      524_288,
    );
    assert.deepEqual(
      resolveRouteContextWindowBounds({ providers: views }, 'pi', id, modelId, 'remote'),
      { providerId: id, defaultWindow: 524_288, maxWindow: 524_288 },
    );
  }
});
