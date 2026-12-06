/*
 * 测试价值
 * - 生产入口与可观察结果：真实 loopback HTTP + createHostIpcProxy + createHostIpcRoute +
 *   createHostIpcBindings + 真实 owner 目录文件，覆盖 Batch 5B 的 8 条通道：伙伴模型链 3 条、
 *   伙伴读状态 2 条（含 changed 推送）、IM 默认设置 3 条。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md Batch 5B；写通道受 profileHold 守卫，
 *   回填跨 await 后切号必须拒绝保存，读通道在 profileHold 下零磁盘写入；推送带 Host 权威 owner stamp。
 * - 现有覆盖缺口：ipc-route.test.mjs 只测通用准入；Batch 4A 未覆盖这些设置文件与回填语义。
 * - 最小失败输入：held 期间 model-chain set / im set / read-state update；回填失败；回填期间切号；
 *   读状态 ownerId 不匹配；边界挂起；旧版 bot-read-state.json。
 * - tier：进程内联调（真实 loopback HTTP + 真实临时目录，无外部进程、无真实 Electron/钥匙串）。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { dataOwnerStorageKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.ts';
import {
  clearModelVisibilityMirror,
  setModelVisibilityMirror,
} from '../../../desktop/src/main/maker-host/model-visibility-mirror.ts';
import { readHostModelVisibility } from './model-visibility.ts';
import { readImProjectionProviders } from './im-projection-providers.ts';
import { createProviderCatalog } from '../agent/providers.mjs';
import { createHostUsagePricing } from '../agent/usage-pricing.ts';
import { createImDefaultSettingsStore } from '../../../desktop/src/main/im/defaultSettingsStoreCore.ts';
import { applyBotReadStateUpdateAt, loadBotReadStateAt } from '../../../desktop/src/main/maker-ipc/botReadStateStoreCore.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch5b-test-token';
const OWNER = 'owner-batch5b';

const OWNER_ROOT = () => ownerScopedUserDataPath();
const IM_FILE = () => path.join(OWNER_ROOT(), 'im-default-settings.json');
const READ_STATE_FILE = () => path.join(OWNER_ROOT(), 'bot-read-state.json');
const MODEL_CHAIN_FILE = () => path.join(OWNER_ROOT(), 'bot-model-chain-settings.json');

/** Every file under the profile with size/mtime/hash, to prove a read wrote nothing. */
function treeFingerprint(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (stat.isDirectory()) walk(file);
      else out.push(`${path.relative(root, file)}:${stat.size}:${stat.mtimeMs}:${
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function createHarness(t, overrides = {}) {
  t = lifoCleanup(t);
  const profileDir = overrides.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));

  let held = false;
  let holdGeneration = 0;
  let boundaryPending = false;
  const broadcasts = [];
  const prepareCalls = [];
  let prepareImpl = async () => {};

  const {
    providers = [],
    modelVisibilityOverride = () => undefined,
    ...depsOverrides
  } = overrides;
  const modelChain = createBotModelChainStore({
    legacyUserDataDir: () => profileDir,
    readProviders: async () => providers,
    availableAgents: () => new Set(['cc', 'codex', 'pi']),
    modelVisibilityOverride,
    log: { info() {}, warn() {} },
  });

  const deps = {
    getBotModelChain: () => modelChain,
    getImProjectionPorts: async () => ({ providers, visibilityOverride: modelVisibilityOverride }),
    prepareImDefaultSettingsChange: async channel => {
      prepareCalls.push(channel);
      await prepareImpl(channel);
    },
    isOwnerCurrent: owner => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === owner.dataOwnerId && now.ownerGeneration === owner.ownerGeneration;
    },
    isOwnerBoundaryPending: () => boundaryPending,
    assertWritable: () => { if (held) throw holdError('desktop-handover'); },
    profileHoldGeneration: () => holdGeneration,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: (payload, ownerStamp) => broadcasts.push({ payload, ownerStamp }),
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
    ...depsOverrides,
  };

  const events = [];
  const route = createHostIpcRoute({
    instanceId: 'host-batch5b',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => boundaryPending,
    assertWritable: deps.assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings(deps, testAssemblyContext({ profileDir, assertWritable: deps.assertWritable })),
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch5b',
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
    instanceId: 'host-batch5b',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });

  return {
    profileDir,
    deps,
    invoke: (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args),
    setHeld: value => { held = value; },
    bumpHoldGeneration: () => { holdGeneration += 1; },
    setBoundaryPending: value => { boundaryPending = value; },
    setPrepare: impl => { prepareImpl = impl; },
    prepareCalls,
    broadcasts,
    events,
    assertNoResultMismatch: () => {
      assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []);
    },
  };
}

const ROUTE = { harness: 'claude', model: 'claude-sonnet-4-5', providerId: null, effort: 'high', fastMode: false };

const PROVIDER = {
  id: 'openai', source: 'builtin', connected: true, agents: ['codex'],
  auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'ChatGPT' },
  routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
  models: { codex: ['gpt-6.1-sol', 'enabled-model'].map(id => ({
    id, mode: 'chat', status: 'active', efforts: ['medium', 'high'], defaultEffort: 'high',
  })) },
};

test('model chain, read state and IM defaults persist real owner files through the Host route', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);

  assert.deepEqual(await h.invoke('local-db:bots:model-chain-settings-get'), { modelChain: [], isCustomized: false });
  const setChain = await h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [ROUTE] });
  assert.deepEqual(setChain, { modelChain: [ROUTE], isCustomized: true });
  assert.deepEqual(readJson(MODEL_CHAIN_FILE()), { modelChain: [ROUTE] });
  assert.deepEqual(await h.invoke('local-db:bots:model-chain-settings-reset'), { modelChain: [], isCustomized: false });
  assert.equal(fs.existsSync(MODEL_CHAIN_FILE()), false);

  const defaults = await h.invoke('maker:im-default-settings:get');
  assert.equal(defaults.agentKind, 'claude-code');
  assert.equal(defaults.permissionMode, 'auto');
  assert.equal(defaults.automaticModel, true);
  assert.equal(defaults.isCustomized, false);
  assert.deepEqual(defaults.customizedKeys, []);
  assert.equal(defaults.defaults.agents.codex.effort, 'high');

  // A permission-only save does not need the blocking route backfill (PR #5155 P2).
  const permission = await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' });
  assert.equal(permission.permissionMode, 'plan');
  assert.equal(permission.isCustomized, true);
  assert.deepEqual(permission.customizedKeys, ['permissionMode']);
  assert.deepEqual(h.prepareCalls, []);
  assert.equal(readJson(IM_FILE()).global.permissionMode, 'plan');

  // A route change on one channel backfills exactly that channel, then saves.
  const routePatch = { agents: { codex: { model: 'gpt-5.6-sol', providerId: null, effort: 'high' } } };
  const slack = await h.invoke('maker:im-default-settings:set', routePatch, 'slack');
  assert.equal(slack.agents.codex.model, 'gpt-5.6-sol');
  assert.deepEqual(h.prepareCalls, ['slack']);
  assert.equal(readJson(IM_FILE()).channels.slack.agents.codex.model, 'gpt-5.6-sol');
  // Saving the same route again is not a route change; no second backfill.
  await h.invoke('maker:im-default-settings:set', routePatch, 'slack');
  assert.deepEqual(h.prepareCalls, ['slack']);

  // Clearing an optional route field travels as JSON and stays inside the contract.
  const cleared = await h.invoke('maker:im-default-settings:set', { modelGroup: null }, 'slack');
  assert.equal('modelGroup' in cleared, false);
  assert.deepEqual(await h.invoke('maker:im-default-settings:reset', 'slack'), {
    ...defaults, isCustomized: false, customizedKeys: [], permissionMode: 'auto',
  });
  assert.deepEqual(h.prepareCalls, ['slack', 'slack']);

  // A plugin-engine slot keeps the empty effort: '' means "use the engine default".
  const pluginEngine = await h.invoke('maker:im-default-settings:set',
    { agents: { acp: { providerId: 'acp-plugin:test:claude', model: 'plugin-engine-x', effort: '' } } }, 'dingtalk');
  assert.equal(pluginEngine.agents.acp.effort, '');
  assert.equal(pluginEngine.agents.acp.model, 'plugin-engine-x');
  assert.deepEqual(h.prepareCalls, ['slack', 'slack', 'dingtalk']);

  // A literal null channel means global, as on the desktop; it must not reach the store as null.
  assert.equal((await h.invoke('maker:im-default-settings:get', null)).permissionMode, 'plan');
  assert.equal((await h.invoke('maker:im-default-settings:set', { permissionMode: 'acceptEdits' }, null))
    .permissionMode, 'acceptEdits');
  assert.equal((await h.invoke('maker:im-default-settings:reset', null)).permissionMode, 'auto');
  assert.deepEqual(h.prepareCalls, ['slack', 'slack', 'dingtalk']);

  assert.deepEqual(await h.invoke('local-db:bots:read-state:get'), {
    ownerId: OWNER, positions: {}, acknowledgedPositions: {},
  });
  // A window that has not caught up with the account writes nothing.
  assert.deepEqual(await h.invoke('local-db:bots:read-state:update', { ownerId: 'someone-else', mark: { 'bot-1': 5 } }),
    { ownerId: OWNER, positions: {}, acknowledgedPositions: {} });
  assert.equal(fs.existsSync(READ_STATE_FILE()), false);
  assert.deepEqual(h.broadcasts, []);

  const marked = await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, mark: { 'bot-1': 100 } });
  assert.deepEqual(marked, { ownerId: OWNER, positions: { 'bot-1': 100 }, acknowledgedPositions: { 'bot-1': 100 } });
  const seeded = await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, seed: { 'bot-2': 50 } });
  assert.deepEqual(seeded, {
    ownerId: OWNER,
    positions: { 'bot-1': 100, 'bot-2': 50 },
    acknowledgedPositions: { 'bot-1': 100 },
  });
  assert.deepEqual(readJson(READ_STATE_FILE()), {
    positions: { 'bot-1': 100, 'bot-2': 50 },
    acknowledgedPositions: { 'bot-1': 100 },
  });
  assert.equal(h.broadcasts.length, 2);
  // A repeat mark, a seed of an existing key and a prune that removes nothing change no file
  // content, so they must not wake every window.
  await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, mark: { 'bot-1': 100 } });
  await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, seed: { 'bot-1': 999 } });
  await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, prune: { botIds: ['bot-1', 'bot-2'], groupIds: [] } });
  assert.equal(h.broadcasts.length, 2);
  // A prune that removes a companion is a real change and still reaches the windows.
  await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, prune: { botIds: ['bot-1'] } });
  assert.equal(h.broadcasts.length, 3);
  assert.deepEqual(h.broadcasts.at(-1).payload.positions, { 'bot-1': 100 });
  assert.deepEqual(h.broadcasts.at(-1).ownerStamp, getActiveDataOwnerPushStamp());
  assert.equal(h.broadcasts.at(-1).payload.ownerId, OWNER);
  h.assertNoResultMismatch();
});

test('a legacy read-state file is read as the acknowledged floor without being rewritten', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  fs.mkdirSync(OWNER_ROOT(), { recursive: true });
  fs.writeFileSync(READ_STATE_FILE(), JSON.stringify({ positions: { 'bot-old': 10 } }, null, '\t'));
  const before = treeFingerprint(h.profileDir);
  assert.deepEqual(await h.invoke('local-db:bots:read-state:get'), {
    ownerId: OWNER, positions: { 'bot-old': 10 }, acknowledgedPositions: { 'bot-old': 10 },
  });
  assert.deepEqual(treeFingerprint(h.profileDir), before);
});

test('profile hold makes every read work and every write refuse without touching the profile', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  h.setHeld(true);
  const before = treeFingerprint(h.profileDir);

  assert.deepEqual(await h.invoke('local-db:bots:model-chain-settings-get'), { modelChain: [], isCustomized: false });
  assert.equal((await h.invoke('maker:im-default-settings:get')).agentKind, 'claude-code');
  assert.deepEqual(await h.invoke('local-db:bots:read-state:get'), {
    ownerId: OWNER, positions: {}, acknowledgedPositions: {},
  });
  assert.deepEqual(treeFingerprint(h.profileDir), before);

  await assert.rejects(h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [ROUTE] }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, mark: { 'bot-1': 5 } }),
    { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(treeFingerprint(h.profileDir), before);
  assert.deepEqual(h.broadcasts, []);
});

test('a failed backfill blocks the save; a later retry saves, and a switch mid-backfill writes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const routePatch = { agents: { codex: { model: 'gpt-5.6-sol', providerId: null, effort: 'high' } } };

  h.setPrepare(async () => { throw new Error('provider catalog unavailable'); });
  await assert.rejects(h.invoke('maker:im-default-settings:set', routePatch, 'discord'),
    { code: 'INTERNAL', message: /渠道默认未保存/ });
  assert.equal(fs.existsSync(IM_FILE()), false);

  h.setPrepare(async () => {});
  const saved = await h.invoke('maker:im-default-settings:set', routePatch, 'discord');
  assert.equal(saved.agents.codex.model, 'gpt-5.6-sol');

  // The backfill runs across awaits; an account switch under it must refuse the save and surface
  // as an owner change (the desktop proxy refreshes the owner), not as an internal failure.
  const beforeFile = IM_FILE();
  const before = readJson(beforeFile);
  h.setPrepare(async () => { configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch5b-b' }); });
  await assert.rejects(h.invoke('maker:im-default-settings:set',
    { agents: { codex: { model: 'gpt-5.5', providerId: null, effort: 'high' } } }, 'telegram'),
  { code: 'OWNER_CHANGED' });
  assert.deepEqual(readJson(beforeFile), before);
  assert.equal(fs.existsSync(path.join(OWNER_ROOT(), 'im-default-settings.json')), false);
  // The route's egress check is what the proxy maps to OWNER_CHANGED + refreshOwner.
  assert.ok(h.events.some(event => event.outcome === 'owner_scope_changed'));
  h.assertNoResultMismatch();
});

test('an account boundary in flight answers owner_scope_changed for reads and writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  h.setBoundaryPending(true);
  await assert.rejects(h.invoke('local-db:bots:read-state:get'), { code: 'OWNER_CHANGED' });
  await assert.rejects(h.invoke('local-db:bots:model-chain-settings-get'), { code: 'OWNER_CHANGED' });
  h.setBoundaryPending(false);
  assert.deepEqual(await h.invoke('local-db:bots:read-state:get'), {
    ownerId: OWNER, positions: {}, acknowledgedPositions: {},
  });
});

test('the model visibility mirror filters the bot chain and IM automatic defaults, and an unready mirror is not an error', { timeout: TEST_TIMEOUT_MS }, async t => {
  clearModelVisibilityMirror();
  const h = await createHarness(t, { providers: [PROVIDER], modelVisibilityOverride: readHostModelVisibility });
  try {
    // No window has pushed this account's preferences yet: the catalog default is used, no error.
    assert.equal((await h.invoke('local-db:bots:model-chain-settings-get')).modelChain[0].model, 'gpt-6.1-sol');
    assert.equal((await h.invoke('maker:im-default-settings:get')).agents.codex.model, 'gpt-6.1-sol');

    // Once the mirror is ready, hiding the first model moves both projections to the next one.
    setModelVisibilityMirror({ 'codex:openai:gpt-6.1-sol': false, 'codex:openai:enabled-model': true });
    assert.equal((await h.invoke('local-db:bots:model-chain-settings-get')).modelChain[0].model, 'enabled-model');
    assert.equal((await h.invoke('maker:im-default-settings:get')).agents.codex.model, 'enabled-model');
    h.assertNoResultMismatch();
  } finally {
    clearModelVisibilityMirror();
  }
});

test('an account switch under a desktop hold answers both GETs without writing the price snapshot', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-pricing-'));
  const usagePricing = createHostUsagePricing({
    profileDir,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
  });
  let held = false;
  let owner = { dataOwnerId: 'pricing-owner-a', generation: 1 };
  const pricingCalls = [];
  const catalog = createProviderCatalog({
    readProviders: async () => [],
    applyModels: () => {},
    readModels: () => [],
    fetchModels: async () => [],
    readOwner: () => ({ ...owner, pending: false }),
    applyPricedModels: (models, ownerId, options) => {
      pricingCalls.push({ ownerId, count: models.length, options });
      usagePricing.replaceGatewayModelPricing(models, ownerId, options);
    },
    isProfileHeld: () => held,
  });
  const readProviders = async () => (await catalog({ gateway: null, ownerId: owner.dataOwnerId })).providers;
  const modelChain = createBotModelChainStore({
    legacyUserDataDir: () => profileDir,
    readProviders,
    availableAgents: () => new Set(['cc', 'codex', 'pi']),
    modelVisibilityOverride: () => undefined,
    log: { info() {}, warn() {} },
  });

  const h = await createHarness(t, {
    profileDir,
    getBotModelChain: () => modelChain,
    getImProjectionPorts: async () => ({ providers: await readProviders(), visibilityOverride: () => undefined }),
  });

  // A reads the catalog; no gateway round runs, so nothing is priced yet.
  await readProviders();
  const before = treeFingerprint(profileDir);

  // The window switches to B while a desktop owns the profile: both settings GETs still answer,
  // the previous account's list/prices are dropped from memory, and neither the price snapshot
  // nor the ledger-currency file may be created by a read.
  owner = { dataOwnerId: 'pricing-owner-b', generation: 2 };
  held = true;
  h.setHeld(true);
  assert.equal((await h.invoke('maker:im-default-settings:get')).agentKind, 'claude-code');
  assert.deepEqual(await h.invoke('local-db:bots:model-chain-settings-get'), { modelChain: [], isCustomized: false });
  // real-wait: 让任何被错误排队的异步快照写入先落地，再比对资料树指纹
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(treeFingerprint(profileDir), before);
  assert.equal(fs.existsSync(path.join(profileDir, 'cache', 'model-pricing.json')), false);
  assert.deepEqual(pricingCalls.at(-1), { ownerId: 'pricing-owner-b', count: 0, options: { persist: false } });
  h.assertNoResultMismatch();
});

test('a queued model-chain write that crossed a whole hold cycle is refused and keeps the desktop value', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [ROUTE] });
  const external = { harness: 'codex', model: 'desktop-choice', providerId: 'openai', effort: 'high', fastMode: false };
  const lockPath = MODEL_CHAIN_FILE() + '.lock';
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: 'held-by-test' }), 'utf8');
  try {
    const pending = h.invoke('local-db:bots:model-chain-settings-set', {
      modelChain: [{ harness: 'pi', model: 'queued-choice', providerId: null, effort: 'high', fastMode: false }],
    });
    // real-wait: 等排队中的写进入 40ms 一次的文件锁重试，再模拟桌面接管
    await new Promise(resolve => setTimeout(resolve, 80));
    // The desktop takes the profile, writes its own value, then hands it back.
    h.setHeld(true);
    h.bumpHoldGeneration();
    fs.writeFileSync(MODEL_CHAIN_FILE(), JSON.stringify({ modelChain: [external] }, null, 2), 'utf8');
    h.setHeld(false);
    h.bumpHoldGeneration();
    fs.rmSync(lockPath, { force: true });
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
  assert.deepEqual(readJson(MODEL_CHAIN_FILE()).modelChain, [external]);
  h.assertNoResultMismatch();
});

test('a desktop Slack write during the blocking backfill survives the queued Discord save', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  let release;
  let prepareStarted;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { prepareStarted = resolve; });
  h.setPrepare(async () => { prepareStarted(); await gate; });
  const desktopStore = createImDefaultSettingsStore(() => IM_FILE());
  const pending = h.invoke('maker:im-default-settings:set',
    { agents: { codex: { model: 'gpt-5.6-sol', providerId: null, effort: 'high' } } }, 'discord');
  await started;
  // The desktop saves Slack while the Host waits on the backfill for Discord.
  desktopStore.writeImDefaultSettingsPatch(
    { agents: { pi: { model: 'external-pi', providerId: null, effort: 'high' } } }, 'slack',
  );
  release();
  const saved = await pending;
  assert.equal(saved.agents.codex.model, 'gpt-5.6-sol');
  const document = readJson(IM_FILE());
  assert.equal(document.channels.slack.agents.pi.model, 'external-pi');
  assert.equal(document.channels.discord.agents.codex.model, 'gpt-5.6-sol');
  h.assertNoResultMismatch();
});

test('an unreadable read ledger refuses the update without overwriting it or broadcasting', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  fs.mkdirSync(OWNER_ROOT(), { recursive: true });
  fs.writeFileSync(READ_STATE_FILE(), JSON.stringify({ positions: { old: 100 } }, null, '\t'), 'utf8');
  const before = fs.readFileSync(READ_STATE_FILE());
  const original = fs.readFileSync;
  let failing = true;
  fs.readFileSync = function (file, ...rest) {
    if (failing && String(file) === READ_STATE_FILE()) {
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    }
    return original.call(this, file, ...rest);
  };
  try {
    await assert.rejects(
      h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, mark: { 'bot-1': 5 } }),
      { code: 'INTERNAL' },
    );
  } finally {
    fs.readFileSync = original;
  }
  assert.deepEqual(fs.readFileSync(READ_STATE_FILE()), before);
  assert.deepEqual(h.broadcasts, []);
  h.assertNoResultMismatch();
});

test('partner routes, legacy IM patch fields, over-long prune lists and stored long models stay in contract', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);

  // normalizeBotModelChain accepts a bare model and a null group from older peers.
  const bare = await h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [{ model: 'claude-sonnet-4-5' }] });
  assert.deepEqual(bare.modelChain[0], {
    harness: 'claude', model: 'claude-sonnet-4-5', providerId: null, effort: '', fastMode: false,
  });
  const grouped = await h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [{ model: 'model-2', modelGroup: null }] });
  assert.equal(grouped.modelChain[0].model, 'model-2');
  await assert.rejects(h.invoke('local-db:bots:model-chain-settings-set', { modelChain: [] }), { code: 'INVALID_PARAMS' });

  // The old flat IM patch still carries a remote agentDeviceId with the route fields.
  const legacy = await h.invoke('maker:im-default-settings:set', {
    agentKind: 'codex', agentDeviceId: 'share:alice', providerId: 'openai', model: 'gpt-6.1-sol', effort: 'high',
  }, 'telegram');
  assert.equal(legacy.agents.codex.agentDeviceId, 'share:alice');
  assert.equal(legacy.agents.codex.model, 'gpt-6.1-sol');

  // Prune lists are trimmed by the ledger (first 5,000 ids, non-empty, at most 160 chars), not
  // rejected by the schema whole.
  const ids = Array.from({ length: 5001 }, (_, index) => 'bot-' + index);
  const pruned = await h.invoke('local-db:bots:read-state:update', {
    ownerId: OWNER, prune: { botIds: [...ids, 'x'.repeat(200)] },
  });
  assert.equal(pruned.ownerId, OWNER);
  assert.equal(h.broadcasts.length, 0);

  // A 513-character model already in the stored document reads back without a contract mismatch.
  const longModel = 'm'.repeat(513);
  fs.mkdirSync(OWNER_ROOT(), { recursive: true });
  fs.writeFileSync(IM_FILE(), JSON.stringify({
    schemaVersion: 3,
    channels: {
      slack: { agents: { codex: { providerId: 'openai', model: longModel, effort: 'high' } } },
    },
  }, null, 2), 'utf8');
  assert.equal((await h.invoke('maker:im-default-settings:get', 'slack')).agents.codex.model, longModel);
  h.assertNoResultMismatch();
});

test('claimed legacy IM defaults are readable during hold and survive the first permission save', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const legacy = path.join(h.profileDir, 'im-default-settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ agentKind: 'codex', model: 'old-route', permissionMode: 'ask' }));
  fs.writeFileSync(path.join(h.profileDir, '.owner-namespace-claim-v1.json'), JSON.stringify({
    version: 1, ownerKey: dataOwnerStorageKey(OWNER), complete: true,
  }));

  h.setHeld(true);
  const before = treeFingerprint(h.profileDir);
  const settings = await h.invoke('maker:im-default-settings:get', 'telegram');
  assert.equal(settings.agents.codex.model, 'old-route');
  assert.equal(settings.permissionMode, 'ask');
  await assert.rejects(h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:im-default-settings:reset', 'telegram'), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(treeFingerprint(h.profileDir), before);

  h.setHeld(false);
  const saved = await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram');
  assert.equal(saved.permissionMode, 'plan');
  assert.equal(saved.agents.codex.model, 'old-route');
  assert.equal(h.prepareCalls.length, 0);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(IM_FILE()), true);
  assert.equal((await h.invoke('maker:im-default-settings:get', 'slack')).permissionMode, 'ask');
});

test('reset does not revive a claimed legacy document when the last scoped override is removed', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const legacy = path.join(h.profileDir, 'im-default-settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ agentKind: 'codex', model: 'old-route', permissionMode: 'ask' }));
  fs.writeFileSync(path.join(h.profileDir, '.owner-namespace-claim-v1.json'), JSON.stringify({
    version: 1, ownerKey: dataOwnerStorageKey(OWNER), complete: true,
  }));
  fs.mkdirSync(OWNER_ROOT(), { recursive: true });
  fs.writeFileSync(IM_FILE(), JSON.stringify({ schemaVersion: 3, channels: { telegram: { permissionMode: 'plan' } } }));

  const before = treeFingerprint(h.profileDir);
  assert.equal((await h.invoke('maker:im-default-settings:get', 'telegram')).permissionMode, 'plan');
  assert.deepEqual(treeFingerprint(h.profileDir), before);

  const reset = await h.invoke('maker:im-default-settings:reset', 'telegram');
  assert.equal(reset.isCustomized, false);
  assert.equal(fs.existsSync(IM_FILE()), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal((await h.invoke('maker:im-default-settings:get', 'slack')).isCustomized, false);
});

test('legacy IM migration never replaces a scoped file created during publication', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const legacy = path.join(h.profileDir, 'im-default-settings.json');
  fs.writeFileSync(legacy, JSON.stringify({ agentKind: 'codex', model: 'old-route', permissionMode: 'ask' }));
  fs.writeFileSync(path.join(h.profileDir, '.owner-namespace-claim-v1.json'), JSON.stringify({
    version: 1, ownerKey: dataOwnerStorageKey(OWNER), complete: true,
  }));

  const file = IM_FILE();
  const concurrent = { schemaVersion: 3, channels: { slack: { permissionMode: 'ask' } } };
  const link = fs.linkSync;
  const rename = fs.renameSync;
  const stagingPaths = [];
  let publishedConcurrently = false;
  function createConcurrentSettings(destination) {
    if (!publishedConcurrently && destination === file) {
      fs.writeFileSync(file, JSON.stringify(concurrent), { flag: 'wx' });
      publishedConcurrently = true;
    }
  }
  const linkMock = t.mock.method(fs, 'linkSync', (source, destination) => {
    if (destination === file) {
      stagingPaths.push(source);
      if (stagingPaths.length === 1) throw Object.assign(new Error('test publication error'), { code: 'EIO' });
    }
    createConcurrentSettings(destination);
    return link(source, destination);
  });
  const renameMock = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (source === legacy) createConcurrentSettings(destination);
    return rename(source, destination);
  });
  try {
    await assert.rejects(h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram'), { code: 'INTERNAL' });
    assert.equal(fs.existsSync(legacy), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal((await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram')).permissionMode, 'plan');
  } finally {
    renameMock.mock.restore();
    linkMock.mock.restore();
  }
  assert.equal(publishedConcurrently, true);
  assert.equal(new Set(stagingPaths).size, 2);
  for (const staged of stagingPaths) {
    assert.equal(path.dirname(staged), path.dirname(file));
    assert.ok(staged.startsWith(file + '.'));
    assert.match(staged.slice(file.length + 1), /^[0-9a-f-]{36}\.tmp$/);
    assert.equal(fs.existsSync(staged), false);
  }
  assert.deepEqual(readJson(file).channels, { ...concurrent.channels, telegram: { permissionMode: 'plan' } });
  assert.equal(fs.existsSync(legacy), false);
});

test('pending attribution refuses IM settings while a foreign claim stays isolated', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const legacy = path.join(h.profileDir, 'im-default-settings.json');
  const claim = path.join(h.profileDir, '.owner-namespace-claim-v1.json');
  const legacyBody = JSON.stringify({ agentKind: 'codex', model: 'private-old-route', permissionMode: 'ask' });
  fs.writeFileSync(legacy, legacyBody);
  fs.writeFileSync(claim, JSON.stringify({ version: 1, ownerKey: dataOwnerStorageKey(OWNER), complete: false }));

  const before = treeFingerprint(h.profileDir);
  await assert.rejects(h.invoke('maker:im-default-settings:get', 'telegram'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('maker:im-default-settings:reset', 'telegram'), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(treeFingerprint(h.profileDir), before);

  fs.writeFileSync(claim, JSON.stringify({ version: 1, ownerKey: dataOwnerStorageKey(OWNER), complete: true }));
  fs.writeFileSync(path.join(h.profileDir, 'im-legacy-owner.json'), JSON.stringify({ ownerKey: dataOwnerStorageKey('other-owner') }));
  const saved = await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram');
  assert.equal(saved.permissionMode, 'plan');
  assert.notEqual(saved.agents.codex.model, 'private-old-route');
  assert.equal(fs.readFileSync(legacy, 'utf8'), legacyBody);
});

test('a provider catalog failure projects the saved defaults instead of failing the settings call', { timeout: TEST_TIMEOUT_MS }, async t => {
  const warnings = [];
  assert.equal(await readImProjectionProviders({
    listProviders: async () => { throw new Error('catalog offline'); },
    warn: (message, meta) => warnings.push({ message, meta }),
  }), null);
  assert.equal(warnings.length, 1);

  const h = await createHarness(t, { getImProjectionPorts: async () => ({ providers: null }) });
  const saved = await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' });
  assert.equal(saved.permissionMode, 'plan');
  const read = await h.invoke('maker:im-default-settings:get');
  assert.equal(read.permissionMode, 'plan');
  h.assertNoResultMismatch();
});

test('a seed plus a prune at the 2,000-entry bound keeps every live companion and writes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  fs.mkdirSync(OWNER_ROOT(), { recursive: true });
  const positions = {};
  const acknowledgedPositions = {};
  for (let i = 0; i < 2000; i += 1) {
    positions['bot-' + i] = 10_000 - i;
    acknowledgedPositions['bot-' + i] = 10_000 - i;
  }
  fs.writeFileSync(READ_STATE_FILE(), JSON.stringify({ positions, acknowledgedPositions }, null, '\t'), 'utf8');
  const before = fs.statSync(READ_STATE_FILE(), { bigint: true });
  const bytes = fs.readFileSync(READ_STATE_FILE(), 'utf8');

  // A newer seeded group would be the 2,001st entry, but the same report prunes it away again.
  const next = await h.invoke('local-db:bots:read-state:update', {
    ownerId: OWNER, seed: { 'group:gone': 99_999 }, prune: { groupIds: [] },
  });
  assert.equal(Object.keys(next.positions).length, 2000);
  assert.ok(Object.hasOwn(next.positions, 'bot-0'));
  assert.equal(Object.hasOwn(next.positions, 'group:gone'), false);
  const after = fs.statSync(READ_STATE_FILE(), { bigint: true });
  assert.equal(after.ino, before.ino, 'the ledger kept the same inode');
  assert.equal(fs.readFileSync(READ_STATE_FILE(), 'utf8'), bytes, 'no partial eviction was written');
  assert.deepEqual(h.broadcasts, []);
  h.assertNoResultMismatch();
});

test('a permission-only save does not backfill after another writer changed the same channel route', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  // A route read caches the old Telegram default in the Host's store instance.
  assert.equal((await h.invoke('maker:im-default-settings:get', 'telegram')).agents.codex.model, '');
  // Another instance changes the same channel's model on disk.
  const other = createImDefaultSettingsStore(() => IM_FILE());
  other.writeImDefaultSettingsPatch(
    { agents: { codex: { model: 'external-model', providerId: 'openai', effort: 'high' } } }, 'telegram',
  );
  // The old sessions table is the trap: a wrongly triggered backfill fails the save.
  h.setPrepare(async () => { throw new Error('sessions table unreadable'); });

  const saved = await h.invoke('maker:im-default-settings:set', { permissionMode: 'plan' }, 'telegram');
  assert.equal(saved.permissionMode, 'plan');
  assert.equal(saved.agents.codex.model, 'external-model', 'the external route change survived');
  assert.deepEqual(h.prepareCalls, [], 'a permission-only save never ran the backfill');
  assert.equal(readJson(IM_FILE()).channels.telegram.agents.codex.model, 'external-model');
  h.assertNoResultMismatch();
});

test('a prune list whose 5,001st entry is null still deletes by the valid prefix', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await h.invoke('local-db:bots:read-state:update', { ownerId: OWNER, mark: { old: 100 } });
  const ids = Array.from({ length: 5000 }, (_, index) => 'bot-' + index);
  const body = { ownerId: OWNER, prune: { botIds: [...ids, null] } };

  const next = await h.invoke('local-db:bots:read-state:update', body);
  assert.equal(Object.hasOwn(next.positions, 'old'), false);
  assert.equal(h.broadcasts.length, 2);

  // The desktop core applies the same rule (first 5,000, non-strings dropped) to the same body.
  const desktopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-read-ledger-parity-'));
  t.after(() => fs.rmSync(desktopDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(desktopDir, 'bot-read-state.json'),
    JSON.stringify({ positions: { old: 100 }, acknowledgedPositions: { old: 100 } }, null, '\t'), 'utf8');
  assert.deepEqual(applyBotReadStateUpdateAt(desktopDir, body), ['old']);
  assert.deepEqual(loadBotReadStateAt(desktopDir), {});
  h.assertNoResultMismatch();
});

test('the Host binding and its desktop cores load with no Electron import', { timeout: TEST_TIMEOUT_MS }, () => {
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-imports-'));
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    path.join(hostDir, 'scripts/check-e2e-imports.mjs'), '--load', 'batch5b',
    '../src/ipc-bindings/bot-im-settings.ts',
    '../../desktop/src/main/im/defaultSettingsPrepareCore.ts',
    '../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts',
  ], {
    cwd: hostDir,
    env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home },
    encoding: 'utf8',
    timeout: TEST_TIMEOUT_MS,
  });
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(result.status, 0, `${result.stderr ?? ''}${result.stdout ?? ''}`);
});
