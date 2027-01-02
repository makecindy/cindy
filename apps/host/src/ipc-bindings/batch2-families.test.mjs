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
import { projectSessionContextWindow, resolveSessionContextWindowBudget } from '../../../desktop/src/main/maker-ipc/sessionContextWindowControl.js';
import { createSessionControlService } from '../../../desktop/src/main/maker-ipc/sessionControlService.ts';
import { readHostSessionContextWindowRoute } from './maker-context-window.ts';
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
    ...(opts.readRemoteContextWindowCatalog ? { readRemoteContextWindowCatalog: opts.readRemoteContextWindowCatalog } : {}),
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

  await assert.rejects(h.invoke('database-size-warning:set-settings', {}), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.invoke('database-size-warning:set-settings', { thresholdGiB: 0 }), { code: 'INVALID_PARAMS' });

  const startup1 = await h.invoke('database-size-warning:get-status');
  assert.deepEqual(startup1, { databaseBytes: 5120 });
  fs.writeFileSync(`${h.dbFilePath}-shm`, Buffer.alloc(512));
  assert.deepEqual(await h.invoke('database-size-warning:measure'), { databaseBytes: 5632 });
  assert.deepEqual(await h.invoke('database-size-warning:get-status'), { databaseBytes: 5120 }, 'get-status keeps cached startup value for same owner');

  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch2-b' });
  h.syncProxyOwner();
  assert.deepEqual(await h.invoke('database-size-warning:get-status'), { databaseBytes: 5632 });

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

  assert.equal(typeof await h.invoke('maker:compaction:get-pct'), 'number');
  const ccState = await h.invoke('maker:compaction:set-pct', 72, owner);
  assert.equal(ccState.pct, 72);
  assert.equal(ccState.isCustomized, true);
  assert.equal(await h.invoke('maker:compaction:get-pct'), 72);
  await assert.rejects(h.invoke('maker:compaction:set-pct', 65, staleOwner), { code: 'PRECONDITION_FAILED' });
  const ccReset = await h.invoke('maker:compaction:reset-pct', owner);
  assert.equal(ccReset.isCustomized, false);

  const piState = await h.invoke('maker:pi-compaction:set-pct', 78, owner);
  assert.equal(piState.pct, 78);
  assert.equal(piState.isCustomized, true);
  assert.equal(await h.invoke('maker:pi-compaction:get-pct'), 78);
  assert.equal((await h.invoke('maker:pi-compaction:get-state')).pct, 78);
  assert.equal((await h.invoke('maker:pi-compaction:reset-pct', owner)).isCustomized, false);

  assert.equal((await h.invoke('maker:codex-compaction:get')).enabled, true);
  assert.deepEqual(await h.invoke('maker:codex-compaction:set', false, owner), { enabled: false, isCustomized: true });
  assert.deepEqual(await h.invoke('maker:codex-compaction:set', null, owner), { enabled: true, isCustomized: false });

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

  assert.deepEqual(await h.invoke('maker:media-download-sources:get'), { hosts: [] });
  assert.deepEqual(await h.invoke('maker:media-download-sources:add', 'https://img.example.com/a.png'), { hosts: ['img.example.com'] });
  await assert.rejects(h.invoke('maker:media-download-sources:add', '127.0.0.1'), { code: 'INVALID_PARAMS' });
  assert.deepEqual(await h.invoke('maker:media-download-sources:remove', 'img.example.com'), { hosts: [] });

  const retrySet = await h.invoke('maker:silent-encrypted-retry:set', false);
  assert.deepEqual(retrySet, { enabled: false, isCustomized: true, defaultEnabled: true, effective: 'immediate' });
  assert.deepEqual(await h.invoke('maker:silent-encrypted-retry:get'), { enabled: false, isCustomized: true, defaultEnabled: true });
  assert.deepEqual(await h.invoke('maker:silent-encrypted-retry:reset'), { enabled: true, isCustomized: false, defaultEnabled: true, effective: 'immediate' });

  h.setHeld(true);
  await assert.rejects(h.invoke('maker:compaction:set-pct', 70, owner), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:git-safety:set', 'off'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:session-runtime-fallback:set', true), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:media-download-sources:add', 'img.example.com'), { code: 'PRECONDITION_FAILED' });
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

  const resetCompaction = await h.invoke('maker:model-compaction:set', target, null, owner);
  assert.equal(resetCompaction.compaction.isCustomized, false);
  const resetLimit = await h.invoke('maker:model-context-limit:reset', target, owner);
  assert.equal(resetLimit.limit, null);
  assert.equal(resetLimit.isCustomized, false);

  h.setHeld(true);
  await assert.rejects(h.invoke('maker:set-context-window-budget', 'sess-ctx', 128_000), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:model-context-limit:set', target, 180_000, owner), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:model-compaction:set', target, 80, owner), { code: 'PRECONDITION_FAILED' });

  h.setHeld(false);
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', target, 180_000, { dataOwnerId: owner.dataOwnerId, ownerGeneration: -1 }),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    h.invoke('maker:compaction:set-pct', 70, { dataOwnerId: owner.dataOwnerId, ownerGeneration: -1 }),
    { code: 'INVALID_PARAMS' },
  );

  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('maker-context-window resolves remote/share sessions from execution device catalog and fails closed', { timeout: TEST_TIMEOUT_MS }, async t => {
  const remoteCalls = [];
  let remoteMode = 'ok';
  const remoteCatalog = {
    views: [
      {
        id: 'remote-only-provider',
        name: 'Remote Only',
        agents: ['claude-code'],
        connected: true,
        routing: { 'claude-code': {} },
        models: {
          'claude-code': [
            {
              id: 'claude-remote-1m',
              name: 'Claude Remote 1M',
              contextWindow: 400_000,
              contextWindowMax: 1_000_000,
              contextWindowVerified: true,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ],
  };
  const readCatalog = async deviceId => {
    remoteCalls.push(deviceId);
    if (remoteMode === 'throw') throw new Error('offline');
    if (remoteMode === 'empty') return { views: [] };
    if (remoteMode === 'same-name-high') {
      return {
        views: [
          {
            ...h.claudeProvider,
            models: {
              ...h.claudeProvider.models,
              'claude-code': [
                {
                  ...h.claudeModel,
                  contextWindow: 400_000,
                  contextWindowMax: 1_000_000,
                  contextWindowVerified: true,
                },
              ],
            },
          },
        ],
      };
    }
    return remoteCatalog;
  };
  const h = await setupBatch2Harness(t, {
    readRemoteContextWindowCatalog: readCatalog,
  });

  const owner = h.ownerStamp();
  await h.invoke(
    'maker:model-context-limit:set',
    { agent: 'claude-code', providerId: h.claudeProvider.id, modelId: h.claudeModel.id },
    180_000,
    owner,
  );
  await h.invoke(
    'maker:model-compaction:set',
    { agent: 'claude-code', providerId: 'remote-only-provider', modelId: 'claude-remote-1m', agentDeviceId: 'share:sh-1' },
    80,
    owner,
  );
  await h.invoke(
    'maker:model-compaction:set',
    { agent: 'claude-code', providerId: h.claudeProvider.id, modelId: h.claudeModel.id },
    70,
    owner,
  );

  h.sqlite.exec(`INSERT INTO sessions(id,agent_kind,provider_id,model,agent_device_id,remote_host_id,status,created_at,updated_at) VALUES
    ('sess-remote','claude-code','remote-only-provider','claude-remote-1m','dev-remote-1',NULL,'active',1,1),
    ('sess-share','claude-code','remote-only-provider','claude-remote-1m','share:sh-1',NULL,'active',2,2),
    ('sess-same-name','claude-code','${h.claudeProvider.id}','${h.claudeModel.id}','dev-remote-2',NULL,'active',3,3),
    ('sess-ssh','claude-code','${h.claudeProvider.id}','${h.claudeModel.id}','dev-ssh-1','host-ssh-1','active',4,4),
    ('sess-local','claude-code','${h.claudeProvider.id}','${h.claudeModel.id}',NULL,NULL,'active',5,5)`);

  const resolveBounds = input => {
    const budgetCore = createSessionContextBudget({
      resolveContextProviderId: resolveModelContextProviderId,
      readSessionContextWindowBudget,
      logger: { warn() {} },
    });
    return budgetCore.resolveSessionContextWindowBounds(input);
  };
  const remotePort = { readCatalog };

  for (const [sid, deviceId] of [['sess-remote', 'dev-remote-1'], ['sess-share', 'share:sh-1']]) {
    const ipcBounds = await h.invoke('maker:get-context-window-bounds', sid);
    assert.deepEqual(ipcBounds, {
      providerId: 'remote-only-provider',
      defaultWindow: 400_000,
      maxWindow: 1_000_000,
      modelLimit: null,
      budget: null,
      budgetCustomized: false,
      defaultEffectiveWindow: null,
      maxEffectiveWindow: null,
      effectiveWindowsReported: false,
    });
    assert.equal(remoteCalls.at(-1), deviceId);

    const route = await readHostSessionContextWindowRoute(sid, null, resolveBounds, remotePort);
    assert.ok(route);
    assert.equal(route.settledElsewhere, true);
    assert.equal(route.compactionPercent, sid === 'sess-share' ? 80 : null);
    const view = projectSessionContextWindow(route);
    assert.equal(view.available, true);
    assert.equal(view.defaultWindow, 400_000);
    assert.equal(view.maxWindow, 1_000_000);
    assert.deepEqual(view.options.map(o => o.tokens), [400_000, 700_000, 1_000_000]);
    assert.equal(view.compactionPercent, sid === 'sess-share' ? 80 : null);
    assert.deepEqual(resolveSessionContextWindowBudget(view, 'max'), { ok: true, budget: 1_000_000 });
  }

  await h.invoke('maker:set-context-window-budget', 'sess-remote', 1_000_000);
  const savedRemoteBounds = await h.invoke('maker:get-context-window-bounds', 'sess-remote');
  assert.equal(savedRemoteBounds.budget, 1_000_000);
  assert.equal(savedRemoteBounds.budgetCustomized, true);

  remoteMode = 'same-name-high';
  const sameNameBounds = await h.invoke('maker:get-context-window-bounds', 'sess-same-name');
  assert.equal(sameNameBounds.defaultWindow, 400_000);
  assert.equal(sameNameBounds.maxWindow, 1_000_000);
  assert.equal(sameNameBounds.modelLimit, null);
  assert.equal(sameNameBounds.effectiveWindowsReported, false);

  for (const mode of ['throw', 'empty']) {
    remoteMode = mode;
    assert.equal(await h.invoke('maker:get-context-window-bounds', 'sess-same-name'), null);
    const route = await readHostSessionContextWindowRoute('sess-same-name', null, resolveBounds, remotePort);
    assert.ok(route);
    assert.equal(route.settledElsewhere, true);
    assert.equal(route.bounds, null);
    const view = projectSessionContextWindow({ ...route, compactionPercent: null, runtimeWindow: 640_000 });
    assert.equal(view.available, false);
    assert.equal(view.currentWindow, 640_000);
    assert.equal(view.defaultWindow, null);
    assert.equal(view.maxWindow, null);
    assert.deepEqual(view.options, []);
    assert.equal(resolveSessionContextWindowBudget(view, 'max').ok, false);
  }

  await h.invoke('maker:set-context-window-budget', 'sess-same-name', 700_000);
  remoteMode = 'throw';
  const storedRoute = await readHostSessionContextWindowRoute('sess-same-name', null, resolveBounds, remotePort);
  assert.ok(storedRoute);
  assert.equal(storedRoute.bounds, null);
  assert.equal(storedRoute.storedBudget, 700_000);
  assert.equal(storedRoute.storedBudgetCustomized, true);
  const storedView = projectSessionContextWindow({ ...storedRoute, runtimeWindow: 640_000 });
  assert.equal(storedView.available, false);
  assert.equal(storedView.budget, 700_000);
  assert.equal(storedView.customized, true);
  assert.equal(storedView.currentWindow, 640_000);
  const hostSvc = createSessionControlService({
    sessionExists: async id => id === 'sess-same-name',
    isPluginEngineTask: async () => false,
    getLiveSession: () => null,
    readSessionContextWindow: id => readHostSessionContextWindowRoute(id, null, resolveBounds, remotePort),
    commitSessionContextWindowBudget: async ({ sessionId, budget, beforeMutation }) => {
      await beforeMutation();
      await h.invoke('maker:set-context-window-budget', sessionId, budget);
    },
  });
  const resetResult = await hostSvc.setSessionContextWindow({ targetSessionId: 'sess-same-name', window: 'default' });
  assert.equal(resetResult.ok, true);
  assert.equal(resetResult.changed, true);
  assert.equal(resetResult.contextWindow.budget, null);
  assert.equal(resetResult.contextWindow.customized, false);
  assert.equal(readSessionContextWindowBudget('sess-same-name'), null);

  const noRemoteRoute = await readHostSessionContextWindowRoute('sess-same-name', null, resolveBounds);
  assert.ok(noRemoteRoute);
  assert.equal(noRemoteRoute.settledElsewhere, true);
  assert.equal(noRemoteRoute.bounds, null);

  const callsBeforeLocal = remoteCalls.length;
  const localBounds = await h.invoke('maker:get-context-window-bounds', 'sess-local');
  const sshBounds = await h.invoke('maker:get-context-window-bounds', 'sess-ssh');
  assert.equal(localBounds.modelLimit, 180_000);
  assert.equal(sshBounds.modelLimit, 180_000);
  assert.equal(localBounds.effectiveWindowsReported, true);
  assert.equal(sshBounds.effectiveWindowsReported, true);
  assert.equal((await readHostSessionContextWindowRoute('sess-local', null, resolveBounds, remotePort))?.compactionPercent, 70);
  assert.equal((await readHostSessionContextWindowRoute('sess-ssh', null, resolveBounds, remotePort))?.compactionPercent, 70);
  assert.equal(remoteCalls.length, callsBeforeLocal);

  const explicitBounds = await h.invoke('maker:get-context-window-bounds', 'sess-same-name', {
    agent: 'claude-code',
    providerId: h.claudeProvider.id,
    model: h.claudeModel.id,
  });
  assert.equal(explicitBounds.modelLimit, 180_000);
  assert.equal(remoteCalls.length, callsBeforeLocal);
  assert.equal(h.events.some(e => e.outcome === 'result_mismatch'), false);
});

test('split core-settings consumers immediately see set/reset writes (effective: immediate)', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupBatch2Harness(t, { ownerId: 'owner-batch2-split' });

  const runtimeFallbackConsumer = createSessionRuntimeFallbackSettingsFile(() => h.profileDir);
  const runtimeRetryConsumer = createSilentEncryptedRetryStore({ getUserDataDir: () => h.profileDir });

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

  fs.writeFileSync(path.join(h.profileDir, 'session-runtime-fallback-settings.json'), JSON.stringify({ enabled: true }));
  const fbBackToDefault = await h.invoke('maker:session-runtime-fallback:set', false);
  assert.equal(fbBackToDefault.enabled, false);
  assert.equal(runtimeFallbackConsumer.read().enabled, false);

  fs.writeFileSync(path.join(h.profileDir, 'silent-encrypted-retry-settings.json'), JSON.stringify({ enabled: false }));
  const retryBackToDefault = await h.invoke('maker:silent-encrypted-retry:set', true);
  assert.equal(retryBackToDefault.enabled, true);
  assert.equal(runtimeRetryConsumer.readSilentEncryptedRetrySettings().enabled, true);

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

test('context-window mutations report an owner change during refresh, roll back disk, and skip broadcast', { timeout: TEST_TIMEOUT_MS }, async t => {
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

  const ownerA = h.ownerStamp();
  switchDuringRefresh = true;
  await assert.rejects(
    h.invoke('maker:model-context-limit:set', target, 180_000, ownerA),
    { code: 'OWNER_CHANGED' },
  );
  assert.equal(h.getProviderChangedCount(), 0, 'stale owner mutation must not broadcast provider-changed');

  configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch2-race-a' });
  h.syncProxyOwner();
  assert.equal((await h.invoke('maker:model-context-limit:get', target)).limit, null);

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

  const firstPromise = h.invoke('maker:model-context-limit:set', target, 180_000, owner);
  await firstRefreshEntered;

  const queuedReset = h.invoke('maker:model-context-limit:reset', target, owner);
  const queuedCompaction = h.invoke('maker:model-compaction:set', target, 72, owner);

  await queuedAdmitted;
  await Promise.resolve();
  const queuedRejections = Promise.all([
    assert.rejects(queuedReset, err => err.code === 'PRECONDITION_FAILED'),
    assert.rejects(queuedCompaction, err => err.code === 'PRECONDITION_FAILED'),
  ]);
  h.setHeld(true);
  releaseFirstRefresh();

  const [firstView] = await Promise.all([firstPromise, queuedRejections]);
  assert.equal(firstView.limit, 180_000);

  assert.equal(refreshCalls, 1, 'queued mutations rejected by profileHold must not refresh live sessions');
  const after = await h.invoke('maker:model-context-limit:get', target);
  assert.equal(after.limit, 180_000, 'queued reset must not overwrite limit while profile is held');
  assert.equal(after.compaction.isCustomized, false, 'queued compaction must not persist while profile is held');
});
