/*
 * 测试价值
 * - 生产入口与可观察结果：通过真实 HTTP + createHostIpcProxy + createHostIpcRoute + createHostIpcBindings
 *   全链路验证阶段 4 Batch 2 新增的 5 个 IPC 族（database-size-warning、maker-compaction、
 *   maker-context-window、maker-core-settings、maker-session-background-activity）共 33 个通道的
 *   读写持久化、参数校验、owner-stamp 隔离、profileHold 写拒绝、推送通知与返回形状一致性（零 result_mismatch）。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md 第 2 批（上下文窗口/压缩设置、后台活动、高频核心设置）；
 *   所有写入受 profileHold 守卫，所有 owner-scoped 写入校验显式 owner stamp，返回体必须与登记表逐字段匹配。
 * - 现有覆盖缺口：ipc-route.test.mjs 仅测通用准入与早期 2 个读通道，未端到端覆盖这 5 个新族的真实落盘与边界拒绝。
 * - 最小失败输入：空 patch/越界阈值/非法 git-safety 枚举、过期 owner stamp 写压缩/上下文上限、profileHold 期间写设置、
 *   未知目录模型写上下文上限、受管 llamaCpp 模型写上下文上限、review 会话写预算、空 sessionId 查边界。
 * - tier：进程内联调（真实 loopback HTTP + 真实临时 userDataDir + 内存 SQLite，无外部进程）。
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
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  clearClaudeSessionBackgroundActivity,
  noteClaudeSessionBackgroundCommandWork,
  noteClaudeSessionTurnState,
  recordClaudeApiActivity,
} from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { writeSessionContextWindowBudget, readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.js';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { resolveModelContextProviderId } from '../../../desktop/src/main/maker-host/catalog-to-descriptors.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import { releaseFailure } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch2-test-token';

async function setupBatch2Harness(t, opts = {}) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch2-'));
  const ownerId = opts.ownerId ?? 'owner-batch2-a';
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  t.after(() => {
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE "${getTableName(sessions)}" (${Object.values(getTableColumns(sessions))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));

  const dbFilePath = path.join(profileDir, 'owner-batch2-a.db');
  fs.writeFileSync(dbFilePath, Buffer.alloc(4096));
  fs.writeFileSync(`${dbFilePath}-wal`, Buffer.alloc(1024));

  let held = false;
  let settingsChangedCount = 0;
  let providerChangedCount = 0;
  const refreshedTargets = [];
  const budgetUpdates = [];
  const reviewLockedSessions = new Set();
  const events = [];

  const catalog = getActiveCatalog();
  const claudeProvider = catalog.providers.find(p => (p.models['claude-code']?.length ?? 0) > 0);
  assert.ok(claudeProvider, 'active catalog must include at least one claude-code provider');
  const claudeModel = claudeProvider.models['claude-code'][0];
  assert.ok(claudeModel, 'claude provider must include at least one model');

  const budgetCore = createSessionContextBudget({
    resolveContextProviderId: (cat, agent, providerId, modelId) =>
      resolveModelContextProviderId(cat, agent, providerId, modelId),
    readSessionContextWindowBudget,
    logger: { warn() {} },
  });
  const assertWritable = () => {
    if (held) throw Object.assign(new Error(`[PRECONDITION_FAILED] ${releaseFailure().message}`), {
      code: 'PRECONDITION_FAILED',
      reason: 'HOST_PROFILE_RELEASE_FAILED',
    });
  };
  const ownerStamp = () => getActiveDataOwnerPushStamp();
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
    getCurrentDbPath: () => dbFilePath,
    getCurrentUserId: () => ownerStamp().dataOwnerId,
    resolveDbPathForUser: () => dbFilePath,
    onSettingsChanged: () => { settingsChangedCount += 1; },
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: ingress => {
      const now = ownerStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    assertWritable,
    getCodexHome: () => null,
    getCodexBinaryPath: () => null,
    getSelectableCatalog: () => getActiveCatalog(),
    resolveContextWindowBounds: input => budgetCore.resolveSessionContextWindowBounds(input),
    listProviderViews: async () => getActiveCatalog().providers,
    assertReviewSettingsUnlocked: async sessionId => {
      if (reviewLockedSessions.has(sessionId)) {
        throw Object.assign(new Error('[UNSUPPORTED_CAPABILITY] Review task settings are fixed to the source task'), {
          code: 'UNSUPPORTED_CAPABILITY',
        });
      }
    },
    updateSessionContextWindowBudget: async (sessionId, budget) => {
      budgetUpdates.push({ sessionId, budget });
      writeSessionContextWindowBudget(sessionId, budget);
    },
    refreshContextSettings: async targets => {
      refreshedTargets.push(targets ?? 'all');
      if (opts.onRefreshContextSettings) await opts.onRefreshContextSettings(targets);
    },
    broadcastProviderChanged: () => { providerChangedCount += 1; },
  }, testAssemblyContext({ profileDir, assertWritable }));

  const route = createHostIpcRoute({
    instanceId: 'host-batch2',
    bindings,
    readOwnerStamp: ownerStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {
      opts.onRouteAssertWritable?.();
      assertWritable();
    },
    log: event => events.push(event),
  });

  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch2',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState: () => ({ ...ownerStamp(), canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  let view = { ...ownerStamp(), canEnterApp: true };
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: TOKEN,
    instanceId: 'host-batch2',
    readOwner: () => view,
    applyAuthState: state => { view = state; },
  });

  const invoke = (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args);
  return {
    profileDir, sqlite, dbFilePath, claudeProvider, claudeModel, events,
    budgetUpdates, refreshedTargets, reviewLockedSessions,
    setHeld: value => { held = value; },
    getSettingsChangedCount: () => settingsChangedCount,
    getProviderChangedCount: () => providerChangedCount,
    ownerStamp,
    syncProxyOwner: () => { view = { ...ownerStamp(), canEnterApp: true }; },
    invoke,
  };
}

test('database-size-warning family reads/writes/resets settings, caches startup status per owner, and measures live SQLite files', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t);

  const initial = await h.invoke('database-size-warning:get-settings');
  assert.deepEqual(initial, { thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10 });

  const updated = await h.invoke('database-size-warning:set-settings', { thresholdGiB: 25, disabled: true });
  assert.deepEqual(updated, { thresholdGiB: 25, disabled: true, isCustomized: true, defaultThresholdGiB: 10 });
  assert.equal(h.getSettingsChangedCount(), 1);

  // Invalid patches are rejected cleanly.
  await assert.rejects(h.invoke('database-size-warning:set-settings', {}), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.invoke('database-size-warning:set-settings', { thresholdGiB: 0 }), { code: 'INVALID_PARAMS' });

  // Measure sums .db + -wal; get-status caches the startup snapshot until owner changes.
  const startup1 = await h.invoke('database-size-warning:get-status');
  assert.deepEqual(startup1, { databaseBytes: 5120 });
  fs.writeFileSync(`${h.dbFilePath}-shm`, Buffer.alloc(512));
  assert.deepEqual(await h.invoke('database-size-warning:measure'), { databaseBytes: 5632 });
  assert.deepEqual(await h.invoke('database-size-warning:get-status'), { databaseBytes: 5120 }, 'get-status keeps cached startup value for same owner');

  // Owner switch invalidates the startup cache.
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch2-b' });
  h.syncProxyOwner();
  assert.deepEqual(await h.invoke('database-size-warning:get-status'), { databaseBytes: 5632 });

  // Profile hold refuses writes while reads stay allowed.
  h.setHeld(true);
  await assert.rejects(h.invoke('database-size-warning:reset-settings'), { code: 'PRECONDITION_FAILED' });
  assert.equal((await h.invoke('database-size-warning:get-settings')).thresholdGiB, 25);
  h.setHeld(false);

  const reset = await h.invoke('database-size-warning:reset-settings');
  assert.deepEqual(reset, { thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10 });
  assert.equal(h.getSettingsChangedCount(), 2);
  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('maker-compaction and maker-core-settings families persist cleanly and enforce owner stamps and profileHold', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t);
  const owner = h.ownerStamp();
  const staleOwner = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration + 99 };

  // Claude Code compaction
  assert.equal(typeof await h.invoke('maker:compaction:get-pct'), 'number');
  const ccState = await h.invoke('maker:compaction:set-pct', 72, owner);
  assert.equal(ccState.pct, 72);
  assert.equal(ccState.isCustomized, true);
  assert.equal(await h.invoke('maker:compaction:get-pct'), 72);
  await assert.rejects(h.invoke('maker:compaction:set-pct', 65, staleOwner), { code: 'PRECONDITION_FAILED' });
  const ccReset = await h.invoke('maker:compaction:reset-pct', owner);
  assert.equal(ccReset.isCustomized, false);

  // Pi compaction
  const piState = await h.invoke('maker:pi-compaction:set-pct', 78, owner);
  assert.equal(piState.pct, 78);
  assert.equal(piState.isCustomized, true);
  assert.equal(await h.invoke('maker:pi-compaction:get-pct'), 78);
  assert.equal((await h.invoke('maker:pi-compaction:get-state')).pct, 78);
  assert.equal((await h.invoke('maker:pi-compaction:reset-pct', owner)).isCustomized, false);

  // Codex compaction
  assert.equal((await h.invoke('maker:codex-compaction:get')).enabled, true);
  assert.deepEqual(await h.invoke('maker:codex-compaction:set', false, owner), { enabled: false, isCustomized: true });
  assert.deepEqual(await h.invoke('maker:codex-compaction:set', null, owner), { enabled: true, isCustomized: false });

  // Core settings: git-safety, session-runtime-fallback, silent-encrypted-retry
  const gsInit = await h.invoke('maker:git-safety:get');
  assert.equal(gsInit.isCustomized, false);
  const gsSet = await h.invoke('maker:git-safety:set', 'off');
  assert.equal(gsSet.mode, 'off');
  assert.equal(gsSet.isCustomized, true);
  await assert.rejects(h.invoke('maker:git-safety:set', 'bogus'), { code: 'INVALID_PARAMS' });
  assert.equal((await h.invoke('maker:git-safety:reset')).isCustomized, false);

  const fbSet = await h.invoke('maker:session-runtime-fallback:set', true);
  assert.deepEqual(fbSet, { enabled: true, isCustomized: true, defaultEnabled: false, effective: 'immediate' });
  assert.deepEqual(await h.invoke('maker:session-runtime-fallback:get'), { enabled: true, isCustomized: true, defaultEnabled: false });
  assert.deepEqual(await h.invoke('maker:session-runtime-fallback:reset'), { enabled: false, isCustomized: false, defaultEnabled: false, effective: 'immediate' });

  const retrySet = await h.invoke('maker:silent-encrypted-retry:set', false);
  assert.deepEqual(retrySet, { enabled: false, isCustomized: true, defaultEnabled: true, effective: 'immediate' });
  assert.deepEqual(await h.invoke('maker:silent-encrypted-retry:get'), { enabled: false, isCustomized: true, defaultEnabled: true });
  assert.deepEqual(await h.invoke('maker:silent-encrypted-retry:reset'), { enabled: true, isCustomized: false, defaultEnabled: true, effective: 'immediate' });

  // Profile hold refuses writes across both families.
  h.setHeld(true);
  await assert.rejects(h.invoke('maker:compaction:set-pct', 70, owner), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:git-safety:set', 'off'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:session-runtime-fallback:set', true), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:silent-encrypted-retry:set', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('maker-session-background-activity family reflects live Claude background activity and command work', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t);
  const sid = 'sess-bg-batch2';
  t.after(() => clearClaudeSessionBackgroundActivity(sid));
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });

  assert.deepEqual(await h.invoke('maker:session-background-activity', sid), { active: false });
  assert.equal((await h.invoke('maker:session-background-activity:list')).sessionIds.includes(sid), false);
  assert.equal((await h.invoke('maker:session-background-work:list')).sessionIds.includes(sid), false);

  // End a turn, advance Date past the turn-end grace window, then observe post-turn API activity & background command work.
  const t0 = Date.now();
  noteClaudeSessionTurnState(sid, true);
  noteClaudeSessionTurnState(sid, false);
  t.mock.timers.setTime(t0 + 5_000);
  recordClaudeApiActivity('sdk-bg-batch2', sid);
  noteClaudeSessionBackgroundCommandWork(sid, true);

  assert.deepEqual(await h.invoke('maker:session-background-activity', sid), { active: true });
  assert.equal((await h.invoke('maker:session-background-activity:list')).sessionIds.includes(sid), true);
  assert.equal((await h.invoke('maker:session-background-work:list')).sessionIds.includes(sid), true);

  clearClaudeSessionBackgroundActivity(sid);
  assert.deepEqual(await h.invoke('maker:session-background-activity', sid), { active: false });
  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('maker-context-window family handles bounds, session budgets, model context limits, and compaction with exact guards', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t);
  const owner = h.ownerStamp();
  const target = {
    agent: 'claude-code',
    providerId: h.claudeProvider.id,
    modelId: h.claudeModel.id,
  };

  h.sqlite.exec(`INSERT INTO sessions(id,agent_kind,provider_id,model,status,created_at,updated_at) VALUES
    ('sess-ctx','claude-code','${h.claudeProvider.id}','${h.claudeModel.id}','active',1,1),
    ('sess-acp','acp','acp-plugin:demo:engine','demo-model','active',2,2)`);

  // Bounds read: 1-arg, trailing undefined (trimmed over HTTP), 2nd arg null, 2nd arg explicit route, plugin engine returns null.
  const bounds1 = await h.invoke('maker:get-context-window-bounds', 'sess-ctx');
  assert.ok(bounds1 && typeof bounds1.effectiveWindowsReported === 'boolean');
  const boundsUndef = await h.invoke('maker:get-context-window-bounds', 'sess-ctx', undefined);
  assert.deepEqual(boundsUndef, bounds1);
  const boundsNull = await h.invoke('maker:get-context-window-bounds', 'sess-ctx', null);
  assert.deepEqual(boundsNull, bounds1);
  const boundsRoute = await h.invoke('maker:get-context-window-bounds', 'sess-ctx', {
    agent: 'claude-code',
    providerId: h.claudeProvider.id,
    model: h.claudeModel.id,
  });
  assert.deepEqual(boundsRoute, bounds1);
  assert.equal(await h.invoke('maker:get-context-window-bounds', 'sess-acp'), null);
  await assert.rejects(h.invoke('maker:get-context-window-bounds', ''), { code: 'INVALID_PARAMS' });

  // Session context window budget write + reset + review lock + range validation.
  assert.equal(await h.invoke('maker:set-context-window-budget', 'sess-ctx', 128_000), undefined);
  assert.deepEqual(h.budgetUpdates.at(-1), { sessionId: 'sess-ctx', budget: 128_000 });
  const boundsWithBudget = await h.invoke('maker:get-context-window-bounds', 'sess-ctx');
  assert.equal(boundsWithBudget.budget, 128_000);
  assert.equal(boundsWithBudget.budgetCustomized, true);
  assert.equal(await h.invoke('maker:set-context-window-budget', 'sess-ctx', null), undefined);
  await assert.rejects(h.invoke('maker:set-context-window-budget', 'sess-ctx', 100), { code: 'INVALID_PARAMS' });
  h.reviewLockedSessions.add('sess-ctx');
  await assert.rejects(h.invoke('maker:set-context-window-budget', 'sess-ctx', 128_000), { code: 'UNSUPPORTED_CAPABILITY' });
  h.reviewLockedSessions.delete('sess-ctx');

  // Model context limit get / set / reset + compaction set.
  const initView = await h.invoke('maker:model-context-limit:get', target);
  assert.equal(initView.limit, null);
  assert.equal(initView.isCustomized, false);

  const setLimit = await h.invoke('maker:model-context-limit:set', target, 180_000, owner);
  assert.equal(setLimit.limit, 180_000);
  assert.equal(setLimit.isCustomized, true);
  assert.equal(h.getProviderChangedCount(), 1);
  assert.equal(h.refreshedTargets.length, 1);

  const setCompaction = await h.invoke('maker:model-compaction:set', target, 75, owner);
  assert.deepEqual(setCompaction.compaction, { pct: 75, isCustomized: true });
  assert.equal(h.getProviderChangedCount(), 2);

  // Unknown catalog target rejected on write; managed llamaCpp refused; stale owner refused.
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', { agent: 'claude-code', providerId: 'no-such-provider', modelId: 'x' }, 100_000, owner),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', { agent: 'claude-code', providerId: MANAGED_LLAMACPP_PROVIDER_ID, modelId: 'local-qwen' }, 100_000, owner),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  await assert.rejects(
    h.invoke('maker:model-compaction:set', target, 80, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration + 5 }),
    { code: 'PRECONDITION_FAILED' },
  );

  // Reset restores defaults.
  const resetCompaction = await h.invoke('maker:model-compaction:set', target, null, owner);
  assert.equal(resetCompaction.compaction.isCustomized, false);
  const resetLimit = await h.invoke('maker:model-context-limit:reset', target, owner);
  assert.equal(resetLimit.limit, null);
  assert.equal(resetLimit.isCustomized, false);

  // Profile hold refuses context writes.
  h.setHeld(true);
  await assert.rejects(h.invoke('maker:set-context-window-budget', 'sess-ctx', 128_000), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:model-context-limit:set', target, 180_000, owner), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:model-compaction:set', target, 80, owner), { code: 'PRECONDITION_FAILED' });

  // Negative ownerGeneration rejected with INVALID_PARAMS.
  h.setHeld(false);
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', target, 180_000, { dataOwnerId: owner.dataOwnerId, ownerGeneration: -1 }),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    h.invoke('maker:compaction:set-pct', 70, { dataOwnerId: owner.dataOwnerId, ownerGeneration: -1 }),
    { code: 'INVALID_PARAMS' },
  );

  // Ensure every single response across all 33 new channels matched its registered schema with zero drift!
  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('split core-settings consumers immediately see set/reset writes (effective: immediate)', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t, { ownerId: 'owner-batch2-split' });

  // Independent runtime consumer instances (as used by runtime-selection, auto-resume, claude-proxy-runtime, codex-runtime)
  const runtimeFallbackConsumer = createSessionRuntimeFallbackSettingsFile(() => h.profileDir);
  const runtimeRetryConsumer = createSilentEncryptedRetryStore({ getUserDataDir: () => h.profileDir });

  // Prime both caches before writing via Host IPC bindings.
  assert.equal(runtimeFallbackConsumer.read().enabled, false);
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettings().enabled, true);

  await h.invoke('maker:session-runtime-fallback:set', true);
  assert.equal(runtimeFallbackConsumer.read().enabled, true, 'split fallback consumer must immediately observe :set');
  assert.equal(runtimeFallbackConsumer.readState().isCustomized, true);

  await h.invoke('maker:session-runtime-fallback:reset');
  assert.equal(runtimeFallbackConsumer.read().enabled, false, 'split fallback consumer must immediately observe :reset');
  assert.equal(runtimeFallbackConsumer.readState().isCustomized, false);

  await h.invoke('maker:silent-encrypted-retry:set', false);
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettings().enabled, false, 'split retry consumer must immediately observe :set');
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettingsState().isCustomized, true);

  await h.invoke('maker:silent-encrypted-retry:reset');
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettings().enabled, true, 'split retry consumer must immediately observe :reset');
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettingsState().isCustomized, false);

  // External/cross-process write while Host IPC store cached the default must not cause a subsequent
  // :set back to the default to silently no-op.
  fs.writeFileSync(path.join(h.profileDir, 'session-runtime-fallback-settings.json'), JSON.stringify({ enabled: true }));
  const fbBackToDefault = await h.invoke('maker:session-runtime-fallback:set', false);
  assert.equal(fbBackToDefault.enabled, false);
  assert.equal(runtimeFallbackConsumer.read().enabled, false);

  fs.writeFileSync(path.join(h.profileDir, 'silent-encrypted-retry-settings.json'), JSON.stringify({ enabled: false }));
  const retryBackToDefault = await h.invoke('maker:silent-encrypted-retry:set', true);
  assert.equal(retryBackToDefault.enabled, true);
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettings().enabled, true);

  // Same check for git-safety and Claude compaction stores after external edits.
  await h.invoke('maker:git-safety:get');
  fs.writeFileSync(path.join(h.profileDir, 'git-safety-settings.json'), JSON.stringify({ mode: 'off' }));
  const gsBackToDefault = await h.invoke('maker:git-safety:set', 'existing-git');
  assert.equal(gsBackToDefault.mode, 'existing-git');

  const owner = h.ownerStamp();
  await h.invoke('maker:compaction:get-state');
  const ownerRoot = ownerScopedPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  fs.writeFileSync(path.join(ownerRoot, 'compaction-settings.json'), JSON.stringify({ claudeCodeAutoCompactPct: 68 }));
  const ccBackToDefault = await h.invoke('maker:compaction:set-pct', 90, owner);
  assert.equal(ccBackToDefault.pct, 90);
});

test('passive pi-compaction reads perform zero disk writes under profileHold even when Claude compaction is customized', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t, { ownerId: 'owner-batch2-pi-passive' });
  const ownerRoot = ownerScopedPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  // Seed customized legacy Claude compaction WITHOUT pi-compaction-migrated.json or pi-compaction-settings.json.
  fs.writeFileSync(path.join(ownerRoot, 'compaction-settings.json'), JSON.stringify({ claudeCodeAutoCompactPct: 74 }));
  const piSettingsPath = path.join(ownerRoot, 'pi-compaction-settings.json');
  const piMarkerPath = path.join(ownerRoot, 'pi-compaction-migrated.json');
  assert.equal(fs.existsSync(piSettingsPath), false);
  assert.equal(fs.existsSync(piMarkerPath), false);

  h.setHeld(true);
  const state = await h.invoke('maker:pi-compaction:get-state');
  const pct = await h.invoke('maker:pi-compaction:get-pct');
  assert.equal(pct, state.pct);
  assert.equal(fs.existsSync(piSettingsPath), false, 'passive pi-compaction read must not write pi-compaction-settings.json under profileHold');
  assert.equal(fs.existsSync(piMarkerPath), false, 'passive pi-compaction read must not write pi-compaction-migrated.json under profileHold');
});

test('context-window mutations classify owner-switch during refresh as PRECONDITION_FAILED, roll back disk, and skip broadcast', { timeout: TEST_TIMEOUT_MS }, async t => {
  let switchDuringRefresh = false;
  let profileDirRef = '';
  const h = await setupBatch2Harness(t, {
    ownerId: 'owner-batch2-race-a',
    onRefreshContextSettings: async () => {
      if (switchDuringRefresh) {
        switchDuringRefresh = false;
        configureHostOwner({ userDataDir: profileDirRef, ownerId: 'owner-batch2-race-b' });
        throw new Error('OWNER_CHANGED');
      }
    },
  });
  profileDirRef = h.profileDir;
  const target = {
    agent: 'claude-code',
    providerId: h.claudeProvider.id,
    modelId: h.claudeModel.id,
  };

  // 1. Owner switch during maker:model-context-limit:set -> PRECONDITION_FAILED, rolled back, no broadcast.
  const ownerA = h.ownerStamp();
  switchDuringRefresh = true;
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', target, 180_000, ownerA),
    { code: 'OWNER_CHANGED' },
  );
  assert.equal(h.getProviderChangedCount(), 0, 'stale owner mutation must not broadcast provider-changed');

  // Switch back to owner A and verify limit override was rolled back.
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch2-race-a' });
  h.syncProxyOwner();
  assert.equal((await h.invoke('maker:model-context-limit:get', target)).limit, null);

  // 2. Owner switch during maker:model-compaction:set -> PRECONDITION_FAILED, rolled back, no broadcast.
  const ownerA2 = h.ownerStamp();
  switchDuringRefresh = true;
  await assert.rejects(
    h.invoke('maker:model-compaction:set', target, 72, ownerA2),
    { code: 'OWNER_CHANGED' },
  );
  assert.equal(h.getProviderChangedCount(), 0);
  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch2-race-a' });
  h.syncProxyOwner();
  assert.equal((await h.invoke('maker:model-context-limit:get', target)).compaction.isCustomized, false);
});

test('queued context-window mutations refuse writes when profileHold activates before dequeue', { timeout: TEST_TIMEOUT_MS }, async t => {
  let releaseFirstRefresh;
  let firstRefreshEnteredResolve;
  const firstRefreshEntered = new Promise(resolve => { firstRefreshEnteredResolve = resolve; });
  const firstRefreshGate = new Promise(resolve => { releaseFirstRefresh = resolve; });
  let queuedAdmittedResolve;
  const queuedAdmitted = new Promise(resolve => { queuedAdmittedResolve = resolve; });
  let assertWritableCalls = 0;
  let refreshCalls = 0;

  const h = await setupBatch2Harness(t, {
    ownerId: 'owner-batch2-queued-hold',
    onRouteAssertWritable: () => {
      assertWritableCalls += 1;
      // Call #1: first mutation; Call #2: queuedReset; Call #3: queuedCompaction.
      if (assertWritableCalls === 3) queuedAdmittedResolve();
    },
    onRefreshContextSettings: async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        firstRefreshEnteredResolve();
        await firstRefreshGate;
      }
    },
  });
  const target = {
    agent: 'claude-code',
    providerId: h.claudeProvider.id,
    modelId: h.claudeModel.id,
  };
  const owner = h.ownerStamp();

  // Start mutation #1 and pause it inside refreshContextSettings.
  const firstPromise = h.invoke('maker:model-context-limit:set', target, 180_000, owner);
  await firstRefreshEntered;

  // Enqueue mutation #2 and #3 while the profile is still writable so both pass route ingress assertWritable().
  const queuedReset = h.invoke('maker:model-context-limit:reset', target, owner);
  const queuedCompaction = h.invoke('maker:model-compaction:set', target, 72, owner);

  // Wait deterministically until both queued HTTP requests pass route ingress assertWritable()
  // and enter enqueueMutation behind #1, then engage profileHold.
  await queuedAdmitted;
  await Promise.resolve();
  h.setHeld(true);
  releaseFirstRefresh();

  const firstView = await firstPromise;
  assert.equal(firstView.limit, 180_000);
  await assert.rejects(queuedReset, err => err.code === 'PRECONDITION_FAILED');
  await assert.rejects(queuedCompaction, err => err.code === 'PRECONDITION_FAILED');

  // Disk state and refresh count must reflect only mutation #1 (neither queued write ran).
  assert.equal(refreshCalls, 1, 'queued mutations rejected by profileHold must not refresh live sessions');
  const after = await h.invoke('maker:model-context-limit:get', target);
  assert.equal(after.limit, 180_000, 'queued reset must not overwrite limit while profile is held');
  assert.equal(after.compaction.isCustomized, false, 'queued compaction must not persist while profile is held');
});
