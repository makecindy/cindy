/*
 * 测试价值
 * - 生产入口与可观察结果：通过真实 HTTP + createHostIpcProxy + createHostIpcRoute + createHostIpcBindings
 *   全链路验证阶段 4 Batch 3 新增的 4 个 IPC 族（maker-model-favorites、maker-model-settings、
 *   maker-runtime-routes、maker-usage）共 28 个通道的读写持久化、参数校验、owner-stamp 隔离、
 *   profileHold 写拒绝（含 passive 读零落盘与队列中段中止）、Codex 软重启延迟路径、广播推送与返回形状一致性（零 result_mismatch）。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md 第 3 批（供应商/模型配置、收藏、会话路由与用量统计）；
 *   所有写入受 profileHold 守卫，所有 owner-scoped 写入校验显式 owner stamp，maker:subagent-model-settings:get
 *   在 profileHold 下不得改写磁盘，maker:usage:codex-reset-auto-use 必须诚实报 UNSUPPORTED_CAPABILITY。
 * - 现有覆盖缺口：ipc-route.test.mjs 仅测通用准入与桩表，未端到端覆盖这 28 个新通道的真实落盘、SQLite 查询与并发/hold 边界。
 * - 最小失败输入：CAS expected 冲突、未知 providerId/modelId、xd 价格覆写、USD 账本写 CNY 覆写、受管 org provider 改写、
 *   profileHold 期间写设置或对含脏键的 subagent-model-settings.json 做 get、过期 owner stamp 写 image-input/visibility、
 *   非法 sessionId 查 claude-session-route、非法 agentKind/UUID、codex-reset-auto-use 诚实拒答。
 * - tier：进程内联调（真实 loopback HTTP + 真实临时 userDataDir + 内存 SQLite，无外部进程、无 setTimeout）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { createHostDeferredCodexRestart } from '../agent/codex-deferred-restart.ts';
import { createProviderCatalog } from '../agent/providers.mjs';
import { createHostUsageService } from '../agent/usage-service.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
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
  forgetClaudeSessionRoute,
  recordClaudeSessionRoute,
} from '../../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import {
  clearModelVisibilityMirror,
  getModelVisibilityMirrorSnapshot,
} from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { readProviderPresentation } from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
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
  const extraProviders = opts.includeOrgProvider ? [orgProvider] : [];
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
    fiveHour: { utilization: 25, resetsAt: 1_900_000_000 },
    sevenDay: { utilization: 40, resetsAt: 1_900_500_000 },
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
    getSelectableCatalog: () => ({ ...getActiveCatalog(), providers: allProviders() }),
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
      remoteAccessMap.set(providerId, enabled);
    },
    refreshCustomProviders: async () => { customProvidersRefreshedCount += 1; },
    hasCodexRuntime: () => true,
    applyCodexSpawnConfigChangeWithRestart: async (persist, stillValid) => {
      const result = await persist();
      codexRestartCalls.push({ stillValid: stillValid ? stillValid() : true, deferred: codexRestartDeferredNext });
      return { ...result, codexRestartDeferred: codexRestartDeferredNext };
    },
    broadcastModelFavoritesChanged: () => { modelFavoritesChangedCount += 1; },
    broadcastReferenceModelPricingChanged: () => { referencePricingChangedCount += 1; },
    getUsageService: () => usageService,
    isProfileHeld: () => held,
  });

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

  // Stale CAS expected item must fail with CONFLICT / PRECONDITION_FAILED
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
  t.after(() => forgetClaudeSessionRoute(sessionId));
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), null);

  recordClaudeSessionRoute(sessionId, 'gateway');
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), 'gateway');

  forgetClaudeSessionRoute(sessionId);
  assert.equal(await h.invoke('maker:claude-session-route:get', sessionId), null);
  assert.equal(await h.invoke('maker:claude-session-route:get', ''), null);

  await assert.rejects(
    h.invoke('maker:claude-session-route:get', 'x'.repeat(257)),
    err => err.code === 'INVALID_PARAMS',
  );
  h.assertNoResultMismatch();
});

test('maker-model-settings: model-disable, image-input, price-override, visibility, order, presentation, remote-access, run-location, and mid-queue profileHold abort', { timeout: TEST_TIMEOUT_MS }, async t => {
  // Deterministic Promise gate to pause inside withAvailabilityPolicyMutation so a second
  // queued write can observe profileHold turning on before it touches disk.
  let holdGateFirst = false;
  let releaseFirst;
  let firstEntered;
  const firstEnteredPromise = new Promise(resolve => { firstEntered = resolve; });
  const firstReleasePromise = new Promise(resolve => { releaseFirst = resolve; });

  const h = await setupBatch3Harness(t, {
    includeOrgProvider: true,
    onAvailabilityPolicyMutation: async (_providerId, run) => {
      if (holdGateFirst) {
        holdGateFirst = false;
        firstEntered();
        await firstReleasePromise;
      }
      return await run();
    },
  });

  // 1. model-disable:set (model / provider / provider-hidden / reset)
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
  // Reset restores admission only and intentionally preserves hiddenProviders display preference.
  assert.equal(readModelDisableOverrides().hiddenProviders?.[h.nonXdProvider.id], true);
  assert.deepEqual(await h.invoke('maker:model-disable:set', {
    kind: 'provider-hidden',
    providerId: h.nonXdProvider.id,
    hidden: false,
  }), { ok: true });
  assert.equal(readModelDisableOverrides().hiddenProviders?.[h.nonXdProvider.id], undefined);

  // Mid-queue profileHold abort test (deterministic, zero setTimeout)
  holdGateFirst = true;
  const firstCall = h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: true,
  });
  await firstEnteredPromise;
  const secondCall = h.invoke('maker:model-disable:set', {
    kind: 'provider',
    providerId: h.nonXdProvider.id,
    disabled: false,
  });
  h.setHeld(true);
  releaseFirst();
  await assert.rejects(firstCall, err => err.code === 'PRECONDITION_FAILED');
  await assert.rejects(secondCall, err => err.code === 'PRECONDITION_FAILED');
  assert.equal(readModelDisableOverrides().disabledProviders?.[h.nonXdProvider.id], undefined);
  h.setHeld(false);

  // 2. model-image-input:get & :set + owner stamp check + org refusal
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

  // 3. model-price-override:get / :set / :reset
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

  // 4. model-visibility:sync (current owner accepted, stale owner ignored)
  const visKey = `${h.nonXdProvider.id}::${h.sampleModel.id}`;
  assert.equal(await h.invoke('maker:model-visibility:sync', stamp.dataOwnerId, stamp.ownerGeneration, { [visKey]: false }), undefined);
  assert.equal(getModelVisibilityMirrorSnapshot([], true)[visKey], false);
  assert.equal(
    await h.invoke('maker:model-visibility:sync', 'other-owner', 999, { [visKey]: true }),
    undefined,
  );
  assert.equal(getModelVisibilityMirrorSnapshot([], true)[visKey], false);

  // 5. provider:order:set / presentation:set / remote-access:set / run-location:set
  assert.deepEqual(await h.invoke('maker:provider:order:set', {
    dataOwnerId: stamp.dataOwnerId,
    ownerGeneration: stamp.ownerGeneration,
    providerIds: ['xd', h.nonXdProvider.id],
  }), { ok: true });
  assert.equal(readProviderOrder()[0], 'xd');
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

  // Seed a dirty file on disk with retired/orphan keys that active read() would normally prune/rewrite.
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

  // Toggle codexSmartSubagentRouting (false -> true, differs from default) — immediate restart path
  h.setCodexRestartDeferred(false);
  const setImmediate = await h.invoke('maker:subagent-model-settings:set', {
    codexSmartSubagentRouting: true,
  });
  assert.equal(setImmediate.codexSmartSubagentRouting, true);
  assert.equal(setImmediate.codexRestartDeferred, false);
  assert.equal(h.codexRestartCalls.length, 1);

  // Reset (true -> default false) triggers Codex spawn-config restart again — deferred path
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

  // Seed real SQLite usage tables.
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

  // 1. maker:usage:today
  const claudeToday = await h.invoke('maker:usage:today', 'claude-code');
  assert.equal(claudeToday.day, today);
  const codexToday = await h.invoke('maker:usage:today', 'codex');
  assert.equal(codexToday.day, today);
  await assert.rejects(
    h.invoke('maker:usage:today', 'unknown-agent'),
    err => err.code === 'INVALID_PARAMS',
  );

  // 2. maker:usage:account
  const claudeAcct = await h.invoke('maker:usage:account', 'claude-code');
  assert.equal(claudeAcct?.maxBudget, 100);
  const codexAcct = await h.invoke('maker:usage:account', 'codex');
  assert.equal(codexAcct, null);

  // 3. maker:usage:claude-subscription & maker:usage:xai-subscription
  const claudeSub = await h.invoke('maker:usage:claude-subscription');
  assert.equal(claudeSub?.fiveHour?.utilization, 25);
  const xaiSub = await h.invoke('maker:usage:xai-subscription');
  assert.equal(xaiSub?.planLabel, 'SuperGrok');

  // 4. maker:usage:codex-rate-limits (live read, then held cached read-only)
  const rateLimits = await h.invoke('maker:usage:codex-rate-limits');
  assert.equal(rateLimits.rateLimits.primary?.usedPercent, 30);
  assert.equal(h.getCodexLiveRateLimitsCalls(), 1);

  h.setHeld(true);
  const heldRateLimits = await h.invoke('maker:usage:codex-rate-limits');
  assert.equal(h.getCodexLiveRateLimitsCalls(), 1, 'profileHold codex-rate-limits must not call live Codex read');
  assert.equal(heldRateLimits.rateLimits.primary?.usedPercent, 30);

  // 5. maker:usage:codex-rate-limit-reset (refused while held, redeems live minted offer when released)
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

  // 6. maker:usage:codex-reset-auto-use (truthful UNSUPPORTED_CAPABILITY, INVALID_PARAMS, held PRECONDITION_FAILED)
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

  // 7. maker:usage:device-rows
  const deviceRows = await h.invoke('maker:usage:device-rows', { sinceDay: today });
  assert.equal(deviceRows.format, 'usage-device-rows-v1');
  assert.equal(deviceRows.todayKey, today);
  assert.equal(typeof deviceRows.rowsGz, 'string');

  // 8. maker:usage:history
  const history = await h.invoke('maker:usage:history', { days: 7, includeTasks: true });
  assert.equal(history.todayKey, today);
  assert.ok(Array.isArray(history.days));
  assert.ok(history.totals.todayTokens >= 1800);

  // 9. maker:usage:subscription-capacity
  const capacity = await h.invoke('maker:usage:subscription-capacity', {
    providerId: 'openai',
    sessionId: 'sess-usage-1',
  });
  assert.ok(Array.isArray(capacity));

  h.assertNoResultMismatch();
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

  // Idle -> immediate soft-close + finalize
  const immediate = await deferred.applyCodexSpawnConfigChangeWithRestart(async () => ({ persisted: 1 }));
  assert.equal(immediate.persisted, 1);
  assert.equal(immediate.codexRestartDeferred, false);
  assert.deepEqual(closedSessions, ['codex-sess-1']);
  assert.equal(retiredCount, 1);
  assert.equal(finalizedCount, 1);
  assert.equal(afterFinalizeCount, 1);

  // Busy -> persists immediately, defers soft-restart until session settles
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

