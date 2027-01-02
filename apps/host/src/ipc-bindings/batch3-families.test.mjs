import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';

import { checkHostIpcValue, findHostIpcEntry, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { buildUserProvider } from '@cindy/model-providers';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { makerUsageIpcBindings } from './maker-usage.ts';
import { createHostDeferredCodexRestart } from '../agent/codex-deferred-restart.ts';
import { createProviderCatalog } from '../agent/providers.mjs';
import { createHostUsageService } from '../agent/usage-service.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { withPiGoogleAiUltra } from '../../../desktop/src/main/maker-host/pi-google-ai-ultra-catalog.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  accountUsageSnapshots,
  auxiliaryUsageReceipts,
  botProfiles,
  botSessionLinks,
  customProviders,
  dailyModelUsage,
  dailySessionUsage,
  dailySpend,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { localDayKey } from '../../../desktop/src/main/localDb/dailySpend.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  clearClaudeSessionRoutes,
  forgetClaudeSessionRoute,
  onClaudeSessionRouteChange,
  recordClaudeSessionRoute,
} from '../../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { createCustomProvider, getCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import {
  readProviderConnectionIcons,
  readProviderPresentation,
  setProviderConnectionIcon,
  setProviderPresentation,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import {
  readModelImageInputOverride,
  writeModelImageInputOverride,
} from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { applyHostModelFavorite } from '../agent/model-favorites.ts';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import {
  clearModelVisibilityMirror,
  getModelVisibilityMirrorSnapshot,
} from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { readProviderRunLocation } from '../../../desktop/src/main/maker-host/provider-run-location-store.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { resolveModelContextProviderId } from '../../../desktop/src/main/maker-host/catalog-to-descriptors.js';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.js';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { releaseFailure } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch3-test-token';

function createTableFromSchema(sqlite, table) {
  sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
}

async function setupBatch3Harness(t, opts = {}) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch3-'));
  const ownerId = opts.ownerId ?? 'owner-batch3-a';
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  fs.mkdirSync(path.join(profileDir, 'codex-home'), { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'codex-home', 'auth.json'),
    JSON.stringify({ account: { email: 'dash@example.com' }, tokens: { access_token: 'synthetic', account_id: 'acct-12345678' } }));
  t.after(() => {
    clearModelVisibilityMirror();
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  for (const table of [
    sessions,
    botProfiles,
    botSessionLinks,
    dailySpend,
    dailyModelUsage,
    dailySessionUsage,
    accountUsageSnapshots,
    auxiliaryUsageReceipts,
    customProviders,
  ]) {
    createTableFromSchema(sqlite, table);
  }
  const db = drizzle(sqlite);
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));

  let held = false;
  let gatewayKey = opts.gatewayKey ?? null;
  let providerChangedCount = 0;
  let modelFavoritesChangedCount = 0;
  let referencePricingChangedCount = 0;
  let customProvidersRefreshedCount = 0;
  let codexRestartDeferredNext = false;
  const codexRestartCalls = [];
  const availabilityMutations = [];
  const remoteAccessMap = new Map();
  const refreshedTargets = [];
  const events = [];
  const emittedUsagePushes = [];

  const catalog = getActiveCatalog();
  const nonXdProvider = catalog.providers.find(
    p => p.id !== 'xd' && !p.organizationId && ((p.models['claude-code']?.length ?? 0) > 0 || (p.models.codex?.length ?? 0) > 0),
  );
  assert.ok(nonXdProvider, 'active catalog must include a non-xd built-in provider');
  const sampleAgent = (nonXdProvider.models['claude-code']?.length ?? 0) > 0 ? 'claude-code' : 'codex';
  const sampleModel = nonXdProvider.models[sampleAgent][0];
  assert.ok(sampleModel, 'non-xd provider must include at least one model');

  const orgProvider = {
    ...nonXdProvider,
    id: 'org-managed-provider',
    name: 'Org Provider',
    organizationId: 'org-1',
    source: 'organization',
  };
  const extraProviders = [
    ...(opts.includeOrgProvider ? [orgProvider] : []),
    ...(opts.extraProviders ?? []),
  ];
  const allProviders = () => [...getActiveCatalog().providers, ...extraProviders];

  const assertWritable = () => {
    if (held) {
      throw Object.assign(new Error(`[PRECONDITION_FAILED] ${releaseFailure().message}`), {
        code: 'PRECONDITION_FAILED',
        reason: 'HOST_PROFILE_RELEASE_FAILED',
      });
    }
  };
  const ownerStamp = () => getActiveDataOwnerPushStamp();
  const isOwnerCurrent = ingress => {
    const now = ownerStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };

  const claudeAccountQuota = {
    spend: 12.5,
    maxBudget: 100,
    currency: 'USD',
    budgetResetAt: '2026-12-31T00:00:00.000Z',
    todaySpend: 2.5,
    dailyLimitEnabled: false,
    fetchedAt: 1_700_000_100_000,
  };
  const claudeSubSnapshot = {
    fiveHour: { utilization: 25, resetsAt: 1_900_000_000, updatedAt: 1_700_000_200_000 },
    sevenDay: { utilization: 40, resetsAt: 1_900_500_000, updatedAt: 1_700_000_200_000 },
    scoped: [{ modelDisplayName: 'Sonnet', utilization: 15, resetsAt: 1_900_500_000, updatedAt: 1_700_000_200_000 }],
    updatedAt: 1_700_000_200_000,
  };
  const xaiSubSnapshot = {
    planLabel: 'SuperGrok',
    creditUsagePercent: 18,
    resetsAt: 1_900_000_000,
    productUsage: [{ product: 'grok', usagePercent: 18 }],
    updatedAt: 1_700_000_300_000,
  };
  let codexLiveRateLimitsCalls = 0;
  const codexResetCalls = [];
  const codexRateLimitSnapshot = {
    rateLimits: {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 30, windowMinutes: 300, resetsAt: 1_900_000_000 },
      secondary: { usedPercent: 15, windowMinutes: 10_080, resetsAt: 1_900_500_000 },
      credits: { hasCredits: true, unlimited: false, balance: '10' },
      planType: 'plus',
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        primary: { usedPercent: 30, windowMinutes: 300, resetsAt: 1_900_000_000 },
        secondary: { usedPercent: 15, windowMinutes: 10_080, resetsAt: 1_900_500_000 },
        credits: { hasCredits: true, unlimited: false, balance: '10' },
        planType: 'plus',
      },
    },
    rateLimitResetCredits: {
      availableCount: 1,
      credits: [{
        id: 'credit-1',
        status: 'available',
        resetType: 'codexRateLimits',
        grantedAt: 1_800_000_000,
        expiresAt: 1_950_000_000,
        title: 'Weekly reset',
        description: null,
      }],
    },
  };

  const usageService = createHostUsageService({
    current: () => true,
    assertCurrent: () => {},
    refuseWhileHeld: assertWritable,
    isProfileHeld: () => held,
    emitScoped: (channel, payload) => { emittedUsagePushes.push({ channel, payload }); },
    usage: {
      readApiKey: () => gatewayKey,
      readClaudeAccountUsageSnapshot: () => claudeAccountQuota,
      readClaudeAccountQuotaClear: () => null,
      triggerClaudeAccountUsageRefresh: async () => {},
      readClaudeSubscriptionUsageSnapshot: async (_providerId, readOpts) =>
        (held && readOpts?.fresh ? null : claudeSubSnapshot),
      readXaiSubscriptionUsageSnapshot: async (_providerId, readOpts) =>
        (held && readOpts?.fresh ? null : xaiSubSnapshot),
      codexRateLimits: {
        readRateLimits: async () => {
          codexLiveRateLimitsCalls += 1;
          return codexRateLimitSnapshot;
        },
        consumeResetCredit: async (params, providerId) => {
          codexResetCalls.push({ params, providerId });
          return {
            outcome: 'reset',
            rateLimits: codexRateLimitSnapshot.rateLimits,
            rateLimitsByLimitId: codexRateLimitSnapshot.rateLimitsByLimitId,
          };
        },
        readAccountIdentity: async () => ({ email: 'dash@example.com', accountId: 'acct-12345678' }),
        isOpenAiSubscriptionProviderId: id => id === 'openai',
      },
      readGatewayModelPricing: async () => ({}),
      readReferenceModelPricing: () => ({}),
      isModelPricingRefreshInFlight: () => false,
      getUsageCatalog: () => getActiveCatalog(),
      readSelfDeviceId: () => 'host-device-batch3',
    },
  });

  const budgetCore = createSessionContextBudget({
    resolveContextProviderId: (cat, agent, providerId, modelId) =>
      resolveModelContextProviderId(cat, agent, providerId, modelId),
    readSessionContextWindowBudget,
    logger: { warn() {} },
  });

  const bindings = createHostIpcBindings({
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
    getLiveSession: () => undefined,
    getContextLiveSession: () => undefined,
    getUserDataDir: () => profileDir,
    getCurrentDbPath: () => path.join(profileDir, 'batch3.db'),
    getCurrentUserId: () => ownerStamp().dataOwnerId,
    resolveDbPathForUser: () => path.join(profileDir, 'batch3.db'),
    onSettingsChanged: () => {},
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent,
    assertWritable,
    getCodexHome: () => null,
    getCodexBinaryPath: () => null,
    getSelectableCatalog: () => withPiGoogleAiUltra({ ...getActiveCatalog(), providers: allProviders() }),
    resolveContextWindowBounds: input => budgetCore.resolveSessionContextWindowBounds(input),
    listProviderViews: async () => allProviders(),
    assertReviewSettingsUnlocked: async () => {},
    updateSessionContextWindowBudget: async () => {},
    refreshContextSettings: async targets => {
      refreshedTargets.push(targets ?? 'all');
    },
    broadcastProviderChanged: () => { providerChangedCount += 1; },
    listProviderIds: () => allProviders().map(p => p.id),
    withAvailabilityPolicyMutation: async (providerId, run) => {
      availabilityMutations.push(providerId);
      if (opts.onAvailabilityPolicyMutation) {
        return await opts.onAvailabilityPolicyMutation(providerId, run);
      }
      return await run();
    },
    setRemoteProviderInvocationEnabled: async (providerId, enabled) => {
      if (opts.onSetRemoteProviderInvocationEnabled) {
        return await opts.onSetRemoteProviderInvocationEnabled(providerId, enabled);
      }
      remoteAccessMap.set(providerId, enabled);
    },
    refreshCustomProviders: async () => {
      customProvidersRefreshedCount += 1;
      if (opts.onRefreshCustomProviders) await opts.onRefreshCustomProviders();
    },
    hasCodexRuntime: () => true,
    applyCodexSpawnConfigChangeWithRestart: async (persist, stillValid) => {
      if (opts.onBeforeCodexRestartPersist) await opts.onBeforeCodexRestartPersist();
      const result = await persist();
      codexRestartCalls.push({ stillValid: stillValid ? stillValid() : true, deferred: codexRestartDeferredNext });
      return { ...result, codexRestartDeferred: codexRestartDeferredNext };
    },
    broadcastModelFavoritesChanged: () => { modelFavoritesChangedCount += 1; },
    broadcastReferenceModelPricingChanged: () => { referencePricingChangedCount += 1; },
    getUsageService: () => usageService,
    isProfileHeld: () => held,
  }, testAssemblyContext({ profileDir, assertWritable }));

  const ipcRoute = createHostIpcRoute({
    instanceId: 'batch3-test',
    bindings,
    readOwnerStamp: ownerStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable,
    log: event => events.push(event),
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'batch3-test',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute,
    getAuthState: () => ({ ...ownerStamp(), canEnterApp: true }),
    profileHold: () => (held ? releaseFailure() : null),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  let view = { ...ownerStamp(), canEnterApp: true };
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${port}`,
    token: TOKEN,
    instanceId: 'batch3-test',
    readOwner: () => view,
    applyAuthState: state => { view = state; },
  });
  const invoke = (channel, ...args) => {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `channel ${channel} must be registered`);
    return proxy.invoke(entry, args);
  };

  return {
    profileDir,
    baseUrl: `http://127.0.0.1:${port}`,
    db,
    invoke,
    ownerStamp,
    nonXdProvider,
    sampleAgent,
    sampleModel,
    orgProvider,
    events,
    emittedUsagePushes,
    refreshedTargets,
    availabilityMutations,
    remoteAccessMap,
    codexRestartCalls,
    codexResetCalls,
    getCodexLiveRateLimitsCalls: () => codexLiveRateLimitsCalls,
    setHeld(next) { held = next; },
    setGatewayKey(next) { gatewayKey = next; },
    setCodexRestartDeferred(next) { codexRestartDeferredNext = next; },
    getCounts: () => ({
      providerChangedCount,
      modelFavoritesChangedCount,
      referencePricingChangedCount,
      customProvidersRefreshedCount,
    }),
    assertNoResultMismatch() {
      const mismatches = events.filter(event => event.outcome === 'result_mismatch');
      assert.deepEqual(mismatches, [], `expected zero result_mismatch events, got: ${JSON.stringify(mismatches)}`);
    },
  };
}

test('maker-model-favorites: get, apply (add/update/remove/CAS conflict), broadcast, and profileHold refusal', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);

  const empty = await h.invoke('maker:model-favorites:get');
  assert.deepEqual(empty, []);

  const favAgent = h.sampleAgent === 'claude-code' ? 'cc' : h.sampleAgent;
  const favItem = { providerId: h.nonXdProvider.id, agent: favAgent, modelId: h.sampleModel.id };
  const added = await h.invoke('maker:model-favorites:apply', {
    kind: 'add',
    item: favItem,
  });
  assert.equal(added.length, 1);
  assert.equal(added[0].providerId, h.nonXdProvider.id);
  assert.equal(h.getCounts().modelFavoritesChangedCount, 1);

  const updated = await h.invoke('maker:model-favorites:apply', {
    kind: 'update',
    expected: added[0],
    item: { ...favItem, effort: 'high' },
  });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].effort, 'high');
  assert.equal(h.getCounts().modelFavoritesChangedCount, 2);

  await assert.rejects(
    h.invoke('maker:model-favorites:apply', {
      kind: 'remove',
      expected: added[0],
    }),
    err => err.code === 'CONFLICT' || err.code === 'PRECONDITION_FAILED',
  );

  const removed = await h.invoke('maker:model-favorites:apply', {
    kind: 'remove',
    expected: updated[0],
  });
  assert.deepEqual(removed, []);
  assert.equal(h.getCounts().modelFavoritesChangedCount, 3);

  h.setHeld(true);
  const readWhileHeld = await h.invoke('maker:model-favorites:get');
  assert.deepEqual(readWhileHeld, []);
  await assert.rejects(
    h.invoke('maker:model-favorites:apply', { kind: 'add', item: favItem }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.assertNoResultMismatch();
});

test('maker-runtime-routes: api-key present and claude-session-route get', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);

  assert.deepEqual(await h.invoke('maker:api-key:present'), { present: false });
  h.setGatewayKey('sk-live-test');
  assert.deepEqual(await h.invoke('maker:api-key:present'), { present: true });

  const sessionId = 'sess-route-batch3';
  const routeEvents = [];
  const offRoute = onClaudeSessionRouteChange((id, route) => routeEvents.push({ id, route }));
  t.after(() => {
    offRoute();
    forgetClaudeSessionRoute(sessionId);
  });
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), null);

  recordClaudeSessionRoute(sessionId, 'gateway');
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), 'gateway');

  clearClaudeSessionRoutes();
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), null);
  recordClaudeSessionRoute(sessionId, 'subscription');
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), 'subscription');
  assert.deepEqual(routeEvents, [
    { id: sessionId, route: 'gateway' },
    { id: sessionId, route: 'subscription' },
  ]);

  forgetClaudeSessionRoute(sessionId);
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), null);
  assert.equal(await h.invoke('maker:claude-session-route:get', ''), null);

  await assert.rejects(
    h.invoke('maker:claude-session-route:get', 'x'.repeat(257)),
    err => err.code === 'INVALID_PARAMS',
  );
  h.assertNoResultMismatch();
});

test('maker-model-settings: reasoning changes require a current owner and an eligible custom model', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = { id: 'local', name: 'Local', efforts: [], userModelConfig: { id: 'local', name: 'Local' } };
  const provider = { id: 'custom-local', name: 'Custom', source: 'user', models: { codex: [model] }, auth: { method: 'none' } };
  const h = await setupBatch3Harness(t, { extraProviders: [provider] });
  const target = { providerId: provider.id, agent: 'codex', modelId: 'local' };
  const stamp = h.ownerStamp();
  const channel = 'maker:model-reasoning:set';
  await assert.rejects(h.invoke(channel, target, 'low-high', { ...stamp, ownerGeneration: stamp.ownerGeneration + 1 }));
  await assert.rejects(h.invoke(channel, { ...target, modelId: 'missing' }, 'low-high', stamp));
  assert.deepEqual(await h.invoke(channel, target, 'low-high', stamp), { ok: true });
  assert.deepEqual(await h.invoke(channel, target, null, stamp), { ok: true });
});

test('maker-model-settings: model-disable, image-input, price-override, visibility, order, presentation, remote-access, run-location, and mid-queue profileHold abort', { timeout: TEST_TIMEOUT_MS }, async t => {
  let holdGateCount = 0;
  let releaseFirst;
  let firstEntered;
  let secondEntered;
  const firstEnteredPromise = new Promise(resolve => { firstEntered = resolve; });
  const secondEnteredPromise = new Promise(resolve => { secondEntered = resolve; });
  const firstReleasePromise = new Promise(resolve => { releaseFirst = resolve; });

  const h = await setupBatch3Harness(t, {
    includeOrgProvider: true,
    onAvailabilityPolicyMutation: async (_providerId, run) => {
      if (holdGateCount === 1) {
        holdGateCount = 2;
        firstEntered();
        await firstReleasePromise;
      } else if (holdGateCount === 2) {
        holdGateCount = 0;
        secondEntered();
      }
      return await run();
    },
  });

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'model',
    providerId: h.nonXdProvider.id,
    modelIds: [h.sampleModel.id],
    disabled: true,
  }), { ok: true });
  assert.ok(h.availabilityMutations.includes(h.nonXdProvider.id));
  assert.equal(readModelDisableOverrides().disabledModels?.[`${h.nonXdProvider.id}:${h.sampleModel.id}`], true);

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: true,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], true);

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider-hidden',
    providerId: h.nonXdProvider.id,
    hidden: true,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().hiddenProviders?.[h.nonXdProvider.id], true);

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'reset',
    providerId: h.nonXdProvider.id,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], undefined);
  assert.equal(readModelDisableOverrides().disabledModels?.[`${h.nonXdProvider.id}:${h.sampleModel.id}`], undefined);
  assert.equal(readModelDisableOverrides().hiddenProviders?.[h.nonXdProvider.id], true);
  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider-hidden',
    providerId: h.nonXdProvider.id,
    hidden: false,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().hiddenProviders?.[h.nonXdProvider.id], undefined);

  holdGateCount = 1;
  const firstCall = h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: true,
  });
  await firstEnteredPromise;
  const secondCall = h.invoke('maker:model-disable:set', {
    kind: 'model',
    providerId: h.nonXdProvider.id,
    modelIds: [h.sampleModel.id],
    disabled: true,
  });
  await secondEnteredPromise;
  h.setHeld(true);
  releaseFirst();
  const [r1, r2] = await Promise.allSettled([firstCall, secondCall]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r1.reason?.code, 'PRECONDITION_FAILED');
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.reason?.code, 'PRECONDITION_FAILED');
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], undefined);
  assert.equal(readModelDisableOverrides().disabledModels?.[`${h.nonXdProvider.id}:${h.sampleModel.id}`], undefined);
  h.setHeld(false);

  const target = { providerId: h.nonXdProvider.id, agent: h.sampleAgent, modelId: h.sampleModel.id };
  const imgInitial = await h.invoke('maker:model-image-input:get', target);
  assert.deepEqual(imgInitial, { value: null, mixed: false });

  const stamp = h.ownerStamp();
  const imgSet = await h.invoke('maker:model-image-input:set', target, true, stamp);
  assert.deepEqual(imgSet, { value: true, mixed: false });
  assert.deepEqual(await h.invoke('maker:model-image-input:get', target), { value: true, mixed: false });

  await assert.rejects(
    h.invoke('maker:model-image-input:set', target, false, {
      dataOwnerId: 'stale-owner',
      ownerGeneration: stamp.ownerGeneration,
    }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  await assert.rejects(
    h.invoke('maker:model-image-input:set', {
      providerId: h.orgProvider.id,
      agent: h.sampleAgent,
      modelId: h.sampleModel.id,
    }, true, stamp),
    err => err.code === 'INVALID_PARAMS' || err.code === 'PERMISSION_DENIED',
  );
  assert.deepEqual(await h.invoke('maker:model-image-input:set', target, null, stamp), { value: null, mixed: false });

  const emptyPrice = await h.invoke('maker:model-price-override:get', target);
  assert.equal(emptyPrice.editable, true);
  assert.equal(emptyPrice.override, null);

  const beforeRefCount = h.getCounts().referencePricingChangedCount;
  const priceSet = await h.invoke('maker:model-price-override:set', target, {
    currency: 'USD',
    inputPerMtok: 3,
    outputPerMtok: 15,
  });
  assert.equal(priceSet.override?.inputPerMtok, 3);
  assert.equal(priceSet.override?.outputPerMtok, 15);
  assert.equal(h.getCounts().referencePricingChangedCount, beforeRefCount + 1);

  await assert.rejects(
    h.invoke('maker:model-price-override:set', {
      providerId: 'xd',
      agent: h.sampleAgent,
      modelId: h.sampleModel.id,
    }, { currency: 'USD', inputPerMtok: 1, outputPerMtok: 2 }),
    err => err.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    h.invoke('maker:model-price-override:set', target, { currency: 'CNY', inputPerMtok: 1, outputPerMtok: 2 }),
    err => err.code === 'INVALID_PARAMS',
  );
  const priceReset = await h.invoke('maker:model-price-override:reset', target);
  assert.equal(priceReset.override, null);

  const visKey = `${h.nonXdProvider.id}::${h.sampleModel.id}`;
  assert.equal(await h.invoke('maker:model-visibility:sync', stamp.dataOwnerId, stamp.ownerGeneration, { [visKey]: false }), undefined);
  assert.equal(getModelVisibilityMirrorSnapshot([], true)[visKey], false);
  assert.equal(
    await h.invoke('maker:model-visibility:sync', 'other-owner', 999, { [visKey]: true }),
    undefined,
  );
  assert.equal(getModelVisibilityMirrorSnapshot([], true)[visKey], false);

  assert.deepEqual(await h.invoke('maker:provider:order:set', {
    dataOwnerId: stamp.dataOwnerId,
    ownerGeneration: stamp.ownerGeneration,
    providerIds: ['xd', 'google-ai-ultra', h.nonXdProvider.id],
  }), { ok: true });
  assert.deepEqual(readProviderOrder().slice(0, 2), ['xd', 'google-ai-ultra']);
  assert.ok(readProviderOrder().includes(h.nonXdProvider.id));

  assert.equal(await h.invoke('maker:provider:presentation:set', {
    providerId: h.nonXdProvider.id,
    action: 'rename',
    name: 'Custom Builtin Name',
    dataOwnerId: stamp.dataOwnerId,
    ownerGeneration: stamp.ownerGeneration,
  }), undefined);
  assert.equal(readProviderPresentation(h.nonXdProvider.id).name, 'Custom Builtin Name');
  await assert.rejects(
    h.invoke('maker:provider:presentation:set', {
      providerId: h.orgProvider.id,
      action: 'rename',
      name: 'Blocked',
      dataOwnerId: stamp.dataOwnerId,
      ownerGeneration: stamp.ownerGeneration,
    }),
    err => err.code === 'PERMISSION_DENIED' || err.code === 'INVALID_PARAMS',
  );

  assert.deepEqual(await h.invoke('maker:provider:remote-access:set', {
    providerId: h.nonXdProvider.id,
    enabled: false,
  }), { ok: true, enabled: false });
  assert.equal(h.remoteAccessMap.get(h.nonXdProvider.id), false);

  assert.deepEqual(await h.invoke('maker:provider:run-location:set', {
    providerId: h.nonXdProvider.id,
    location: 'remote-mac-1',
  }), { ok: true });
  assert.equal(readProviderRunLocation(h.nonXdProvider.id), 'remote-mac-1');
  assert.deepEqual(await h.invoke('maker:provider:run-location:set', {
    providerId: h.nonXdProvider.id,
    location: null,
  }), { ok: true });
  assert.equal(readProviderRunLocation(h.nonXdProvider.id), undefined);

  h.assertNoResultMismatch();
});

test('maker-subagent-model-settings: passive zero-disk-write under profileHold + immediate and deferred Codex restart', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);

  const settingsPath = ownerScopedPath('subagent-model-settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const dirtyPayload = JSON.stringify({
    claudeCode: null,
    codexSmartSubagentRouting: false,
    __retired_orphan_key__: 'legacy',
  });
  fs.writeFileSync(settingsPath, dirtyPayload, 'utf8');

  h.setHeld(true);
  const heldView = await h.invoke('maker:subagent-model-settings:get');
  assert.equal(heldView.codexSmartSubagentRouting, false);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), dirtyPayload, 'profileHold GET must never rewrite disk');
  await assert.rejects(
    h.invoke('maker:subagent-model-settings:reset'),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.setHeld(false);

  h.setCodexRestartDeferred(false);
  const setImmediate = await h.invoke('maker:subagent-model-settings:set', {
    codexSmartSubagentRouting: true,
  });
  assert.equal(setImmediate.codexSmartSubagentRouting, true);
  assert.equal(setImmediate.codexRestartDeferred, false);
  assert.equal(h.codexRestartCalls.length, 1);

  h.setCodexRestartDeferred(true);
  const resetDeferred = await h.invoke('maker:subagent-model-settings:reset');
  assert.equal(resetDeferred.isCustomized, false);
  assert.equal(resetDeferred.codexRestartDeferred, true);
  assert.equal(h.codexRestartCalls.length, 2);
  assert.equal(h.codexRestartCalls[1].deferred, true);

  h.assertNoResultMismatch();
});

test('maker-usage: all 10 usage channels over real SQLite + held read-only + truthful codex-reset-auto-use', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);
  const today = localDayKey(new Date());

  await h.db.insert(sessions).values({
    id: 'sess-usage-1',
    title: 'Batch 3 Usage Task',
    agentKind: 'cc',
    model: 'claude-sonnet-4-5',
    providerId: 'xd',
    workingDir: h.profileDir,
    status: 'active',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
  });
  await h.db.insert(dailySpend).values({
    day: today,
    costUsd: 2.5,
    costAmount: 2.5,
    costCurrency: 'USD',
    costIsApproximate: false,
    updatedAt: Date.now(),
  });
  await h.db.insert(dailyModelUsage).values({
    day: today,
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-5',
    costUsd: 2.5,
    costAmount: 2.5,
    costCurrency: 'USD',
    costIsApproximate: false,
    inputTokens: 1200,
    outputTokens: 600,
    cacheReadTokens: 300,
    cacheCreateTokens: 100,
    updatedAt: Date.now(),
  });
  await h.db.insert(dailySessionUsage).values({
    day: today,
    sessionId: 'sess-usage-1',
    tokens: 2200,
    updatedAt: Date.now(),
  });

  const claudeToday = await h.invoke('maker:usage:today', 'claude-code');
  assert.equal(claudeToday.day, today);
  const codexToday = await h.invoke('maker:usage:today', 'codex');
  assert.equal(codexToday.day, today);
  await assert.rejects(
    h.invoke('maker:usage:today', 'unknown-agent'),
    err => err.code === 'INVALID_PARAMS',
  );

  const claudeAcct = await h.invoke('maker:usage:account', 'claude-code');
  assert.equal(claudeAcct?.maxBudget, 100);
  const codexAcct = await h.invoke('maker:usage:account', 'codex');
  assert.equal(codexAcct, null);

  const claudeSub = await h.invoke('maker:usage:claude-subscription');
  assert.equal(claudeSub?.fiveHour?.utilization, 25);
  assert.equal('updatedAt' in (claudeSub?.fiveHour ?? {}), false);
  assert.equal('updatedAt' in (claudeSub?.sevenDay ?? {}), false);
  assert.equal('updatedAt' in (claudeSub?.scoped?.[0] ?? {}), false);
  const xaiSub = await h.invoke('maker:usage:xai-subscription');
  assert.equal(xaiSub?.planLabel, 'SuperGrok');

  const rateLimits = await h.invoke('maker:usage:codex-rate-limits');
  assert.equal(rateLimits.rateLimits.primary?.usedPercent, 30);
  assert.equal(h.getCodexLiveRateLimitsCalls(), 1);

  h.setHeld(true);
  const heldRateLimits = await h.invoke('maker:usage:codex-rate-limits');
  assert.equal(h.getCodexLiveRateLimitsCalls(), 1, 'profileHold codex-rate-limits must not call live Codex read');
  assert.equal(heldRateLimits.rateLimits.primary?.usedPercent, 30);

  const offerKey = rateLimits.resetOffer?.idempotencyKey;
  assert.ok(offerKey, 'codex-rate-limits must mint a resetOffer idempotencyKey when reset credits are available');
  await assert.rejects(
    h.invoke('maker:usage:codex-rate-limit-reset', offerKey),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.setHeld(false);
  const resetResult = await h.invoke('maker:usage:codex-rate-limit-reset', offerKey);
  assert.equal(resetResult.outcome, 'reset');
  assert.equal(h.codexResetCalls.length, 1);
  await assert.rejects(
    h.invoke('maker:usage:codex-rate-limit-reset', 'not-a-uuid'),
    err => err.code === 'INVALID_PARAMS',
  );

  await assert.rejects(
    h.invoke('maker:usage:codex-reset-auto-use', { enabled: true }, 'acct:default'),
    err => err.code === 'UNSUPPORTED_CAPABILITY',
  );
  await assert.rejects(
    h.invoke('maker:usage:codex-reset-auto-use', { unknownField: true }, 'acct:default'),
    err => err.code === 'INVALID_PARAMS',
  );
  h.setHeld(true);
  await assert.rejects(
    h.invoke('maker:usage:codex-reset-auto-use', { enabled: true }, 'acct:default'),
    err => err.code === 'PRECONDITION_FAILED',
  );
  h.setHeld(false);

  const deviceRows = await h.invoke('maker:usage:device-rows', { sinceDay: today });
  assert.equal(deviceRows.format, 'usage-device-rows-v1');
  assert.equal(deviceRows.todayKey, today);
  assert.equal(typeof deviceRows.rowsGz, 'string');
  const deviceRowsNull = await h.invoke('maker:usage:device-rows', null);
  assert.equal(deviceRowsNull.format, 'usage-device-rows-v1');
  assert.equal(deviceRowsNull.sinceDay, null);
  const deviceRowsNullSince = await h.invoke('maker:usage:device-rows', { sinceDay: null });
  assert.equal(deviceRowsNullSince.format, 'usage-device-rows-v1');
  assert.equal(deviceRowsNullSince.sinceDay, null);

  const history = await h.invoke('maker:usage:history', { days: 7, includeTasks: true });
  assert.equal(history.todayKey, today);
  assert.ok(Array.isArray(history.days));
  assert.ok(history.totals.todayTokens >= 1800);
  assert.equal(history.providersByYear, undefined);
  const annual = await h.invoke('maker:usage:history', { days: 'all', modelDays: 'all' });
  assert.deepEqual(annual.providersByYear, { [today.slice(0, 4)]: { count: 0, partial: true } });

  const capacity = await h.invoke('maker:usage:subscription-capacity', {
    providerId: 'openai',
    sessionId: 'sess-usage-1',
  });
  assert.ok(Array.isArray(capacity));

  h.assertNoResultMismatch();
});

test('Host usage history preserves cache metadata on the extended contract', async () => {
  const row = { model: 'acp-model', cacheUsageUnavailable: true, cacheRateBasis: { read: 4, prompt: 8 } };
  const history = { models: [row], modelDaily: [{ ...row, day: '2026-01-01' }] };
  const bindings = makerUsageIpcBindings({
    getUsageService: () => ({ readUsageHistory: async () => history }),
  });
  assert.deepEqual(await bindings['maker:usage:history']([]), {
    models: [{ model: 'acp-model' }],
    modelDaily: [{ model: 'acp-model', day: '2026-01-01' }],
  });
  assert.deepEqual(await bindings['maker:usage:history:v2']([]), {
    models: [{ model: 'acp-model', cacheUsageUnavailable: true, cacheRateBasis: { read: 4, prompt: 8 } }],
    modelDaily: [{ model: 'acp-model', day: '2026-01-01', cacheUsageUnavailable: true, cacheRateBasis: { read: 4, prompt: 8 } }],
  });
});

test('Host capacity IPC returns the original result shape even when estimates include weighted tokens', () => {
  const estimate = {
    poolKey: 'weekly', windowMinutes: 10_080, status: 'ready', fullUsd: null, fullTokens: 2000,
    remainingUsd: null, remainingTokens: 1000, remainingPercent: 50,
    currentWindowUsd: 0, currentWindowTokens: 500, cacheReadRatio: null,
    sampleCount: 4, observedDeltaPercent: 50, requiredDeltaPercent: 10, updatedAtMs: 1,
  };
  const channel = 'maker:usage:subscription-capacity';
  const bindings = makerUsageIpcBindings({
    getUsageService: () => ({ readSubscriptionCapacity: () => [{ ...estimate, fullWeightedTokens: 1600, remainingWeightedTokens: 800 }] }),
  });
  const result = bindings[channel]([{}]);
  assert.deepEqual(result, [estimate]);
  assert.equal(checkHostIpcValue(findHostIpcEntry(channel).result, result), null);
});

test('createHostDeferredCodexRestart handles immediate restart and busy-deferred settlement', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  let busy = false;
  let retiredCount = 0;
  let finalizedCount = 0;
  let afterFinalizeCount = 0;
  const closedSessions = [];
  const wokenSessions = [];
  const activeSessions = [{
    id: 'codex-sess-1',
    agentKind: 'codex',
    remoteHostId: null,
    isTurnRunning: () => busy,
    listBackgroundTasks: () => [],
  }];
  const deferred = createHostDeferredCodexRestart({
    maker: {
      listActiveSessions: () => activeSessions,
      closeSession: async id => { closedSessions.push(id); },
    },
    codex: {
      beginLocalHostCredentialChange: async () => ({
        assertIdle() {},
        retireActiveHost: async () => { retiredCount += 1; },
        finalize: async () => { finalizedCount += 1; },
        release() {},
      }),
      disposeLocalHostForCredentialChange: async () => { finalizedCount += 1; },
    },
    isCurrent: () => true,
    isSessionInTurn: () => busy,
    wakeSession: (id, reason) => { wokenSessions.push({ id, reason }); },
    onAfterFinalize: () => { afterFinalizeCount += 1; },
  });
  t.after(() => deferred.service.clear());

  const immediate = await deferred.applyCodexSpawnConfigChangeWithRestart(async () => ({ persisted: 1 }));
  assert.equal(immediate.persisted, 1);
  assert.equal(immediate.codexRestartDeferred, false);
  assert.deepEqual(closedSessions, ['codex-sess-1']);
  assert.equal(retiredCount, 1);
  assert.equal(finalizedCount, 1);
  assert.equal(afterFinalizeCount, 1);

  busy = true;
  const delayed = await deferred.applyCodexSpawnConfigChangeWithRestart(async () => ({ persisted: 2 }));
  assert.equal(delayed.persisted, 2);
  assert.equal(delayed.codexRestartDeferred, true);
  assert.equal(finalizedCount, 1);

  busy = false;
  await deferred.service.flushBeforeLocalCodexSessionStart();
  assert.equal(finalizedCount, 2);
  assert.equal(afterFinalizeCount, 2);
  assert.ok(wokenSessions.some(item => item.id === 'codex-sess-1'));
});

test('createProviderCatalog projects persisted order, visibility overrides, disabled and hidden maps when supplied', { timeout: TEST_TIMEOUT_MS }, async () => {
  const listProviders = createProviderCatalog({
    readProviders: async () => [{ id: 'xd', models: {} }, { id: 'openai', models: {} }],
    fetchModels: async () => [],
    applyModels: () => {},
    readModels: () => [],
    readProviderOrder: () => ['xd', 'openai'],
    readModelVisibilityOverrides: () => ({ 'openai::gpt-5': false }),
    readDisabledProviders: () => ({ openai: true }),
    readHiddenProviders: () => ({ openai: true }),
  });
  const snapshot = await listProviders({ ownerId: 'owner-1', gateway: null });
  assert.deepEqual(snapshot.providerOrder, ['xd', 'openai']);
  assert.deepEqual(snapshot.modelVisibilityOverrides, { 'openai::gpt-5': false });
  assert.deepEqual(snapshot.disabledProviders, { openai: true });
  assert.deepEqual(snapshot.hiddenProviders, { openai: true });
});

test('review regressions: real availabilityPolicy mid-lock profileHold, remote-access IpcError, remoteDeviceId UNSUPPORTED_CAPABILITY, and favorites mid-queue hold', { timeout: TEST_TIMEOUT_MS }, async t => {
  const revokedShares = [];
  let realPolicy;
  let realRemoteAccess;
  let remoteAccessQueued;
  const remoteAccessQueuedPromise = new Promise(resolve => { remoteAccessQueued = resolve; });
  const h = await setupBatch3Harness(t, {
    onAvailabilityPolicyMutation: (providerId, run) => realPolicy.withAvailabilityPolicyMutation(providerId, run),
    onSetRemoteProviderInvocationEnabled: (providerId, enabled) => {
      remoteAccessQueued?.();
      remoteAccessQueued = null;
      return realRemoteAccess.setRemoteProviderInvocationEnabled(providerId, enabled);
    },
  });
  const assertWritable = () => {
    if (h._held) {
      throw Object.assign(new Error(`[PRECONDITION_FAILED] ${releaseFailure().message}`), {
        code: 'PRECONDITION_FAILED',
      });
    }
  };
  const origSetHeld = h.setHeld;
  h._held = false;
  h.setHeld = next => {
    h._held = next;
    origSetHeld(next);
  };
  realPolicy = createAvailabilityPolicy(
    async shareId => { revokedShares.push(shareId); },
    { assertWritable },
  );
  realRemoteAccess = createRemoteProviderAccessStore({
    withAvailabilityPolicyMutation: (providerId, work) =>
      realPolicy.withAvailabilityPolicyMutation(providerId, work),
  });
  await realPolicy.rememberAvailabilityShare('share-1', h.nonXdProvider.id);

  let lockAcquired;
  let releaseLock;
  const lockAcquiredPromise = new Promise(resolve => { lockAcquired = resolve; });
  const releaseLockPromise = new Promise(resolve => { releaseLock = resolve; });
  const lockHolder = realPolicy.withAvailabilityPolicyLock(async () => {
    lockAcquired();
    await releaseLockPromise;
  });
  await lockAcquiredPromise;

  const pendingRemoteAccess = h.invoke('maker:provider:remote-access:set', {
    providerId: h.nonXdProvider.id,
    enabled: false,
  });
  await remoteAccessQueuedPromise;
  h.setHeld(true);
  releaseLock();
  await lockHolder;
  await assert.rejects(pendingRemoteAccess, err => err.code === 'PRECONDITION_FAILED');
  assert.deepEqual(revokedShares, [], 'mid-lock profileHold must abort BEFORE revoking cloud shares');
  h.setHeld(false);

  for (const input of [
    { kind: 'provider', providerId: h.nonXdProvider.id, disabled: true, remoteDeviceId: 'peer-mac' },
    { kind: 'provider', providerId: h.nonXdProvider.id, disabled: false, remoteDeviceId: 'peer-mac' },
    { kind: 'provider-hidden', providerId: h.nonXdProvider.id, hidden: true, remoteDeviceId: 'peer-mac' },
    { kind: 'provider-hidden', providerId: h.nonXdProvider.id, hidden: false, remoteDeviceId: 'peer-mac' },
  ]) {
    await assert.rejects(
      h.invoke('maker:model-disable:set', input),
      err => err.code === 'UNSUPPORTED_CAPABILITY',
    );
  }

  const favAgent = h.sampleAgent === 'claude-code' ? 'cc' : h.sampleAgent;
  let holdFav = false;
  const favAssertWritable = () => {
    if (holdFav) {
      throw Object.assign(new Error('[PRECONDITION_FAILED] Profile held'), { code: 'PRECONDITION_FAILED' });
    }
  };
  const fav1 = applyHostModelFavorite(
    { kind: 'add', item: { providerId: h.nonXdProvider.id, agent: favAgent, modelId: h.sampleModel.id } },
    () => { holdFav = true; },
  );
  const fav2 = applyHostModelFavorite(
    { kind: 'add', item: { providerId: h.nonXdProvider.id, agent: favAgent, modelId: `${h.sampleModel.id}-2` } },
    favAssertWritable,
  );
  const res1 = await fav1;
  assert.equal(res1.length, 1);
  await assert.rejects(fav2, err => err.code === 'PRECONDITION_FAILED');
  assert.equal((await h.invoke('maker:model-favorites:get')).length, 1);

  h.assertNoResultMismatch();
});

test('review regressions: custom provider presentation rename survives post-commit refresh failure and preserves broadcasts', { timeout: TEST_TIMEOUT_MS }, async t => {
  let failRefresh = true;
  const customProviderId = 'batch3-custom';
  const customProviderView = {
    id: customProviderId,
    name: 'Original Custom',
    source: 'user',
    connected: true,
    models: {},
    auth: { method: 'api-key' },
  };
  const h = await setupBatch3Harness(t, {
    extraProviders: [customProviderView],
    onRefreshCustomProviders: async () => {
      if (failRefresh) throw new Error('transient catalog reload error');
    },
  });
  await createCustomProvider({
    id: 'batch3-custom',
    name: 'Original Custom',
    runtimes: {
      'claude-code': {
        enabled: true,
        baseUrl: 'https://example.invalid/v1',
        models: [],
      },
    },
  });
  const stamp = h.ownerStamp();
  const beforeBroadcasts = h.getCounts().providerChangedCount;

  assert.equal(await h.invoke('maker:provider:presentation:set', {
    providerId: customProviderId,
    action: 'rename',
    name: '  Renamed Custom  ',
    dataOwnerId: stamp.dataOwnerId,
    ownerGeneration: stamp.ownerGeneration,
  }), undefined);
  const saved = await getCustomProvider('batch3-custom');
  assert.equal(saved?.name, 'Renamed Custom');
  assert.equal(h.getCounts().providerChangedCount, beforeBroadcasts + 1);
  failRefresh = false;
  h.assertNoResultMismatch();
});

test('review regressions: concurrent subagent-model-settings set + reset serialize cleanly and both trigger Codex restart', { timeout: TEST_TIMEOUT_MS }, async t => {
  let pauseFirstPersist = true;
  let firstPersistEntered;
  let releaseFirstPersist;
  const firstPersistEnteredPromise = new Promise(resolve => { firstPersistEntered = resolve; });
  const releaseFirstPersistPromise = new Promise(resolve => { releaseFirstPersist = resolve; });

  const h = await setupBatch3Harness(t, {
    onBeforeCodexRestartPersist: async () => {
      if (pauseFirstPersist) {
        pauseFirstPersist = false;
        firstPersistEntered();
        await releaseFirstPersistPromise;
      }
    },
  });

  const setCall = h.invoke('maker:subagent-model-settings:set', { codexSmartSubagentRouting: true });
  await firstPersistEnteredPromise;
  const resetCall = h.invoke('maker:subagent-model-settings:reset');
  releaseFirstPersist();

  const setRes = await setCall;
  const resetRes = await resetCall;
  assert.equal(setRes.codexSmartSubagentRouting, true);
  assert.equal(resetRes.codexSmartSubagentRouting, false);
  assert.equal(h.codexRestartCalls.length, 2);
  h.assertNoResultMismatch();
});

test('review regressions: createHostDeferredCodexRestart aborts on stale owner (isCurrent=false) and releases guard on prepareCodexMcp error', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  let current = true;
  let finalizedCount = 0;
  let releasedCount = 0;
  let afterFinalizeCount = 0;
  let failMcp = false;
  let onMcpStart;
  let releaseMcp;

  const makeDeferred = () => createHostDeferredCodexRestart({
    maker: {
      listActiveSessions: () => [],
      closeSession: async () => {},
    },
    codex: {
      beginLocalHostCredentialChange: async () => ({
        assertIdle() {},
        retireActiveHost: async () => {},
        finalize: async () => { finalizedCount += 1; },
        release: () => { releasedCount += 1; },
      }),
      disposeLocalHostForCredentialChange: async () => { finalizedCount += 1; },
    },
    isCurrent: () => current,
    isSessionInTurn: () => false,
    wakeSession: () => {},
    prepareCodexMcp: async () => {
      if (onMcpStart) {
        const notify = onMcpStart;
        onMcpStart = null;
        notify();
        await releaseMcp;
      }
      if (failMcp) throw new Error('mcp bridge failed');
    },
    onAfterFinalize: () => { afterFinalizeCount += 1; },
  });

  const d1 = makeDeferred();
  t.after(() => d1.service.clear());
  let mcpEntered;
  const mcpEnteredPromise = new Promise(resolve => { mcpEntered = resolve; });
  let finishMcp;
  releaseMcp = new Promise(resolve => { finishMcp = resolve; });
  onMcpStart = mcpEntered;

  const call1 = d1.applyCodexSpawnConfigChangeWithRestart(async () => ({ ok: 1 }));
  await mcpEnteredPromise;
  current = false;
  finishMcp();
  await call1;
  assert.equal(finalizedCount, 0, 'stale owner must never call guard.finalize()');
  assert.equal(afterFinalizeCount, 0, 'stale owner must never call onAfterFinalize()');
  assert.equal(releasedCount, 1, 'stale owner must release held guard');

  current = true;
  failMcp = true;
  const d2 = makeDeferred();
  t.after(() => d2.service.clear());
  const failedFinalize = await d2.applyCodexSpawnConfigChangeWithRestart(async () => ({ ok: 2 }));
  assert.equal(failedFinalize.ok, 2);
  assert.equal(failedFinalize.codexRestartDeferred, false);
  assert.equal(releasedCount, 2);
  assert.equal(finalizedCount, 0);

  failMcp = false;
  const recovered = await d2.applyCodexSpawnConfigChangeWithRestart(async () => ({ ok: 3 }));
  assert.equal(recovered.ok, 3);
  assert.equal(recovered.codexRestartDeferred, false);
  assert.equal(finalizedCount, 1);
  assert.equal(afterFinalizeCount, 1);
});

test('review regressions: model-disable enable/reset bypass standby availability revocation and resist slow disable races', { timeout: TEST_TIMEOUT_MS }, async t => {
  let failAvailability = false;
  let blockAvailability = false;
  let enteredAvailability;
  let releaseAvailability;
  const enteredPromise = new Promise(resolve => { enteredAvailability = resolve; });
  const releasePromise = new Promise(resolve => { releaseAvailability = resolve; });
  const h = await setupBatch3Harness(t, {
    onAvailabilityPolicyMutation: async (_providerId, run) => {
      if (failAvailability) throw new Error('Shared standby registrations could not be read');
      if (blockAvailability) {
        blockAvailability = false;
        enteredAvailability();
        await releasePromise;
      }
      return await run();
    },
  });

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: true,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], true);

  failAvailability = true;
  const beforeMutations = h.availabilityMutations.length;
  await assert.rejects(
    h.invoke('maker:model-disable:set', {
      kind: 'model',
      providerId: h.nonXdProvider.id,
      modelIds: [h.sampleModel.id],
      disabled: true,
    }),
    err => err.code === 'INTERNAL',
  );
  assert.equal(h.availabilityMutations.length, beforeMutations + 1);

  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: false,
  }), { ok: true });
  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'model',
    providerId: h.nonXdProvider.id,
    modelIds: [h.sampleModel.id],
    disabled: false,
  }), { ok: true });
  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'reset',
    providerId: h.nonXdProvider.id,
  }), { ok: true });
  assert.equal(h.availabilityMutations.length, beforeMutations + 1);
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], undefined);

  failAvailability = false;
  blockAvailability = true;
  const slowDisable = h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: true,
  });
  await enteredPromise;
  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: false,
  }), { ok: true });
  releaseAvailability();
  assert.deepEqual(await slowDisable, { ok: true });
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], undefined);
  h.assertNoResultMismatch();
});

test('PR #15677 regressions: usage history honors peer device scopes, caches reads, and marks read errors stale', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);
  const today = localDayKey();
  let spendReads = 0;
  let failReads = false;

  const peerRows = new Map([
    ['peer-mac', {
      spendDays: [{
        day: today,
        monies: [{ amount: 7.5, currency: 'USD', approximate: false, kind: 'actual-cost' }],
      }],
      modelRows: [{
        day: today,
        agentKind: 'claude-code',
        model: 'claude-opus-4-6',
        money: { amount: 7.5, currency: 'USD', approximate: false, kind: 'actual-cost' },
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      }],
      sessionRows: [],
      tasks: [],
    }],
  ]);
  const peerSnapshot = {
    version: 3,
    selfDeviceId: 'self-host',
    devices: [
      { deviceId: 'self-host', name: 'Host', platform: 'darwin', isSelf: true, syncedAt: null, status: 'ok' },
      { deviceId: 'peer-mac', name: 'Peer Mac', platform: 'darwin', isSelf: false, syncedAt: Date.now(), status: 'ok' },
    ],
    peerRows,
  };
  const peerUsageSync = {
    snapshot: async () => peerSnapshot,
    sync: async () => {},
    isSyncing: () => false,
    version: () => peerSnapshot.version,
  };

  const svc = createHostUsageService({
    current: () => true,
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    isProfileHeld: () => false,
    emitScoped: () => {},
    usage: {
      readSelfDeviceId: () => 'self-host',
      getPeerUsageSync: () => peerUsageSync,
      getUserId: () => 'user-batch3',
      readAllSpendDays: async () => {
        spendReads += 1;
        if (failReads) throw new Error('sqlite unavailable');
        return [{
          day: today,
          monies: [{ amount: 2.5, currency: 'USD', approximate: false, kind: 'actual-cost' }],
        }];
      },
      readModelUsageSince: async () => (failReads ? Promise.reject(new Error('sqlite unavailable')) : []),
      readSessionUsageSince: async () => (failReads ? Promise.reject(new Error('sqlite unavailable')) : { rows: [], tasks: [] }),
      readUsageTaskMeta: async () => [],
    },
  });

  const allFirst = await svc.readUsageHistory({ days: 30, modelDays: 30, device: 'all' });
  assert.equal(allFirst.stale, false);
  assert.equal(allFirst.totals.today.amount, 10);
  assert.equal(allFirst.devices?.length, 2);
  assert.equal(spendReads, 1);

  const allCached = await svc.readUsageHistory({ days: 30, modelDays: 30, device: 'all' });
  assert.equal(allCached.stale, false);
  assert.equal(allCached.totals.today.amount, 10);
  assert.equal(spendReads, 1, 'cached read must not re-scan SQLite');

  const peerOnly = await svc.readUsageHistory({ days: 30, modelDays: 30, device: 'peer-mac' });
  assert.equal(peerOnly.stale, false);
  assert.equal(peerOnly.totals.today.amount, 7.5);
  const unknownPeer = await svc.readUsageHistory({ days: 30, modelDays: 30, device: 'unknown-peer' });
  assert.equal(unknownPeer.totals.today.amount, 0);

  failReads = true;
  const errored = await svc.readUsageHistory({ days: 30, modelDays: 30, device: 'local', forceRefresh: true });
  assert.equal(errored.stale, true, 'failed read must return stale: true so client retries');
  h.assertNoResultMismatch();
});

test('PR #15677 regressions: presentation, icon, and image-input stores enforce assertWritable inside file lock', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch3Harness(t);
  const heldError = () => Object.assign(new Error('[PRECONDITION_FAILED] Profile held'), { code: 'PRECONDITION_FAILED' });

  await assert.rejects(
    setProviderPresentation('openai', { name: 'Should Not Write' }, { assertWritable: () => { throw heldError(); } }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(readProviderPresentation('openai').name, undefined);

  await assert.rejects(
    setProviderConnectionIcon('batch3-custom', 'sparkles', { assertWritable: () => { throw heldError(); } }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(readProviderConnectionIcons()['batch3-custom'], undefined);

  const target = { providerId: h.nonXdProvider.id, agent: h.sampleAgent, modelId: h.sampleModel.id };
  await assert.rejects(
    writeModelImageInputOverride([target], true, async () => {}, { assertWritable: () => { throw heldError(); } }),
    err => err.code === 'PRECONDITION_FAILED',
  );
  assert.equal(readModelImageInputOverride(target), null);
  h.assertNoResultMismatch();
});

test('PR #15677 regressions: clearDeferredRestart wakes both pre-prepare and late-gated Codex sessions', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const woken = [];
  const activeSessions = [{ id: 'pre-prepare-codex', agentKind: 'codex' }];
  const deferred = createHostDeferredCodexRestart({
    maker: {
      listActiveSessions: () => [...activeSessions],
      closeSession: async (id) => {
        const idx = activeSessions.findIndex(s => s.id === id);
        if (idx >= 0) activeSessions.splice(idx, 1);
      },
    },
    codex: {
      beginLocalHostCredentialChange: async () => ({
        assertIdle() {},
        retireActiveHost: async () => {},
        finalize: async () => {},
        release: () => {},
      }),
      disposeLocalHostForCredentialChange: async () => {},
    },
    isCurrent: () => true,
    isSessionInTurn: () => false,
    wakeSession: (sessionId, reason) => { woken.push({ sessionId, reason }); },
  });
  t.after(() => deferred.service.clear());

  deferred.service.schedule('earlier-change');
  await deferred.applyCodexSpawnConfigChangeWithRestart(async () => {
    activeSessions.push({ id: 'late-codex-session', agentKind: 'codex' });
    return { saved: true };
  });

  assert.deepEqual(woken, [
    { sessionId: 'pre-prepare-codex', reason: 'deferred-codex-restart-superseded' },
    { sessionId: 'late-codex-session', reason: 'deferred-codex-restart-superseded' },
  ]);
});

test('legacy v1 maker:model-price-override:set preserves existing timeOfUse when currency matches', { timeout: TEST_TIMEOUT_MS }, async t => {
  const providerId = 'deepseek-direct-test';
  const deepseekProvider = buildUserProvider({
    id: providerId,
    name: 'DeepSeek Direct Test',
    runtimes: {
      pi: {
        baseUrl: 'https://api.deepseek.com/v1',
        wireProtocol: 'openai-chat',
        catalogPresetId: 'deepseek',
        models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
      },
    },
  });
  const h = await setupBatch3Harness(t, {
    extraProviders: [{ ...deepseekProvider, connected: true }],
  });
  const target = { providerId, agent: 'pi', modelId: 'deepseek-v4-pro' };
  const tou = {
    schedule: 'deepseek-official',
    offPeak: {
      inputPerMtok: 0.5,
      outputPerMtok: 1.5,
      cacheReadPerMtok: 0.05,
      cacheCreatePerMtok: null,
    },
  };
  const v2Set = await h.invoke('maker:model-price-override:set:v2', target, {
    currency: 'USD',
    inputPerMtok: 2,
    outputPerMtok: 6,
    timeOfUse: tou,
  });
  assert.deepEqual(v2Set.override?.timeOfUse, tou);

  const v1Entry = findHostIpcEntry('maker:model-price-override:set');
  assert.ok(v1Entry);
  const v1Res = await fetch(`${h.baseUrl}/api/ipc/${encodeURIComponent('maker:model-price-override:set')}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'x-cindy-host-instance': 'batch3-test',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(v1Entry),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      args: [target, { currency: 'USD', inputPerMtok: 2.5, outputPerMtok: 7 }],
      owner: h.ownerStamp(),
    }),
  });
  assert.equal(v1Res.status, 200);
  const v1Set = (await v1Res.json()).result;
  assert.equal(v1Set.override?.inputPerMtok, 2.5);
  assert.equal(v1Set.override?.outputPerMtok, 7);
  assert.equal(v1Set.override?.timeOfUse, undefined);

  const afterV1 = await h.invoke('maker:model-price-override:get:v2', target);
  assert.equal(afterV1.override?.inputPerMtok, 2.5);
  assert.equal(afterV1.override?.outputPerMtok, 7);
  assert.deepEqual(afterV1.override?.timeOfUse, tou);
});


