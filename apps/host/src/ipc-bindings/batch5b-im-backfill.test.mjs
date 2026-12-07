/*
 * 测试价值
 * - 生产入口：createHostImDefaultSettingsPrepare（Host 设置写通道的真实回填）+ 真实设置文件 +
 *   真实临时 SQLite 中的旧 Telegram 任务；写通道走 botImSettingsIpcBindings 的真实 handler。
 * - 规则：PR #5155 —— 保存新渠道默认前必须先给旧默认任务补「跟随记录」，失败必须挡住保存。
 * - 覆盖缺口：bindings harness 用 stub prepare 覆盖了阻断路径，但没有跑真实 SQLite 回填。
 * - 最小失败输入：旧任务 imDefaultRoute 为空 + 保存新默认；表不可读时同一次保存必须失败且
 *   设置文件保持原样。tier：进程内联调，无 Electron、无网络。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createImDefaultSettingsStore } from '../../../desktop/src/main/im/defaultSettingsStoreCore.ts';
import { bindImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.ts';
import { createHostImDefaultSettingsPrepare, botImSettingsIpcBindings } from './bot-im-settings.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';

const TEST_TIMEOUT_MS = 120_000;
const OWNER = 'owner-batch5b-backfill';
const OLD_ROUTE = { agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high' };

function createTableSql() {
  const config = getTableConfig(sessions);
  const columns = config.columns.map((column) => {
    const parts = ['"' + column.name + '"', column.getSQLType()];
    if (column.primary) parts.push('PRIMARY KEY');
    if (column.notNull) parts.push('NOT NULL');
    return parts.join(' ');
  });
  return 'CREATE TABLE "' + config.name + '" (' + columns.join(', ') + ')';
}

function runtimePortsDeps(readDefaults, listProviders) {
  const unavailable = () => { throw new Error('not used by this fixture'); };
  return {
    maker: unavailable,
    createSession: unavailable,
    listProviders: listProviders ?? (async () => []),
    prepareModelVisibility: async () => () => undefined,
    readDefaults,
    sessionControl: new Proxy({}, { get: () => unavailable }),
    persistUserMessage: unavailable,
    enqueueDurableWrite: (_id, _label, write) => write(),
    redactToolInputForUntrustedBoundary: value => value,
    resolveImageUrl: url => url,
    materializeTaskImageText: async () => undefined,
    getTaskDefaults: () => undefined,
    resolveLenientSessionRoute: unavailable,
    resolveNewTaskDefaultModelRoute: unavailable,
    listPluginEngineViews: () => [],
    readRemoteProviderViews: async () => [],
    readRemoteProviderRoute: async () => null,
    readRemotePluginEngines: async () => [],
    resolveDeviceName: () => null,
    readGatewayKey: () => null,
    interruptedTurnsResume: () => false,
    pendingHandoff: { peek: () => undefined, consume() {} },
    translate: key => key,
    sessionCreated: () => {},
    sessionPatched: () => {},
  };
}

test('a real Host save backfills the legacy Telegram row, and a failed backfill blocks the save', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-backfill-'));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  const db = drizzle(raw);
  const client = { drizzle: db };
  setCurrentDbClient(client, OWNER);
  const settingsFile = path.join(ownerScopedUserDataPath(), 'im-default-settings.json');
  const store = createImDefaultSettingsStore(() => settingsFile);
  const unbind = bindImRuntimePorts(runtimePortsDeps(channel => store.readImDefaultSettings(channel)));
  t.after(() => {
    unbind();
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    raw.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  store.writeImDefaultSettingsPatch({ ...OLD_ROUTE }, 'telegram');
  assert.equal(store.readImDefaultSettings('telegram').agents.codex.model, 'gpt-5.5');

  await db.insert(sessions).values({
    id: 'telegram-old', title: 'telegram-old', status: 'active', agentKind: 'codex',
    model: OLD_ROUTE.model, providerId: OLD_ROUTE.providerId, effort: OLD_ROUTE.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });

  const prepare = createHostImDefaultSettingsPrepare({
    readOrchestratorConfig: () => ({ agentKind: 'codex', defaultModel: 'gpt-5.5', defaultPermissionMode: 'auto', effortOverrides: {} }),
    getDbClient: () => client,
    log: { warn() {} },
  });
  const bindings = botImSettingsIpcBindings({
    getBotModelChain: () => { throw new Error('not used by this fixture'); },
    getImProjectionPorts: async () => ({ providers: null }),
    prepareImDefaultSettingsChange: prepare,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
  });
  const ctx = { caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal };
  const save = patch => bindings['maker:im-default-settings:set']([patch, 'telegram'], ctx);

  const saved = await save({ agents: { codex: { model: 'gpt-5.6-sol', providerId: 'openai', effort: 'high' } } });
  assert.equal(saved.agents.codex.model, 'gpt-5.6-sol');
  const [backfilled] = await db.select().from(sessions).where(eq(sessions.id, 'telegram-old'));
  assert.ok(backfilled.imDefaultRoute, 'the legacy task received its follow record');
  assert.match(backfilled.imDefaultRoute, /gpt-5\.5/);

  // The settings file as the successful save left it.
  const before = fs.readFileSync(settingsFile, 'utf8');
  await db.insert(sessions).values({
    id: 'telegram-legacy-2', title: 'telegram-legacy-2', status: 'active', agentKind: 'codex',
    model: 'gpt-5.6-sol', providerId: 'openai', effort: 'high', fastMode: false,
    permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });
  raw.exec('DROP TABLE sessions');

  await assert.rejects(
    save({ agents: { codex: { model: 'gpt-5.5', providerId: 'openai', effort: 'high' } } }),
    { code: 'INTERNAL', message: /渠道默认未保存/ },
  );
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), before, 'a failed backfill wrote no settings');
});

test('a hold that starts while the backfill waits for the catalog leaves the legacy row untouched', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-backfill-hold-'));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  const db = drizzle(raw);
  const client = { drizzle: db };
  setCurrentDbClient(client, OWNER);
  const settingsFile = path.join(ownerScopedUserDataPath(), 'im-default-settings.json');
  const store = createImDefaultSettingsStore(() => settingsFile);
  let releaseCatalog;
  let catalogRequested;
  const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
  const catalogStarted = new Promise(resolve => { catalogRequested = resolve; });
  const unbind = bindImRuntimePorts(runtimePortsDeps(
    channel => store.readImDefaultSettings(channel),
    async () => { catalogRequested(); await catalogGate; return []; },
  ));
  let held = false;
  let holdGeneration = 0;
  t.after(() => {
    unbind();
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    raw.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  store.writeImDefaultSettingsPatch({ ...OLD_ROUTE }, 'telegram');
  await db.insert(sessions).values({
    id: 'telegram-hold', title: 'telegram-hold', status: 'active', agentKind: 'codex',
    model: OLD_ROUTE.model, providerId: OLD_ROUTE.providerId, effort: OLD_ROUTE.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });
  const settingsBefore = fs.readFileSync(settingsFile, 'utf8');

  const prepare = createHostImDefaultSettingsPrepare({
    readOrchestratorConfig: () => ({ agentKind: 'codex', defaultModel: 'gpt-5.5', defaultPermissionMode: 'auto', effortOverrides: {} }),
    getDbClient: () => client,
    log: { warn() {} },
  });
  const bindings = botImSettingsIpcBindings({
    getBotModelChain: () => { throw new Error('not used by this fixture'); },
    getImProjectionPorts: async () => ({ providers: null }),
    prepareImDefaultSettingsChange: prepare,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => { if (held) throw holdError('desktop-handover'); },
    profileHoldGeneration: () => holdGeneration,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
  });
  const ctx = { caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal };

  const pending = bindings['maker:im-default-settings:set'](
    [{ agents: { codex: { model: 'gpt-5.6-sol', providerId: 'openai', effort: 'high' } } }, 'telegram'],
    ctx,
  );
  // The backfill has read the old row and is waiting for the provider catalog.
  await catalogStarted;
  held = true;
  holdGeneration += 1;
  releaseCatalog();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });

  const [row] = await db.select().from(sessions).where(eq(sessions.id, 'telegram-hold'));
  assert.equal(row.imDefaultRoute, null, 'the held save wrote no follow record');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsBefore, 'the held save wrote no settings');
});

test('a database handle swap during the backfill aborts before the UPDATE and leaves the legacy row untouched', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-backfill-dbswap-'));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  const db = drizzle(raw);
  const client = { drizzle: db };
  // Same owner, different handle: a logout -> login or storage rebuild replaces the client object.
  const replacement = { drizzle: db };
  setCurrentDbClient(client, OWNER);
  const settingsFile = path.join(ownerScopedUserDataPath(), 'im-default-settings.json');
  const store = createImDefaultSettingsStore(() => settingsFile);
  let releaseCatalog;
  let catalogRequested;
  const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
  const catalogStarted = new Promise(resolve => { catalogRequested = resolve; });
  const unbind = bindImRuntimePorts(runtimePortsDeps(
    channel => store.readImDefaultSettings(channel),
    async () => { catalogRequested(); await catalogGate; return []; },
  ));
  let swapped = false;
  t.after(() => {
    unbind();
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    raw.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  store.writeImDefaultSettingsPatch({ ...OLD_ROUTE }, 'telegram');
  await db.insert(sessions).values({
    id: 'telegram-dbswap', title: 'telegram-dbswap', status: 'active', agentKind: 'codex',
    model: OLD_ROUTE.model, providerId: OLD_ROUTE.providerId, effort: OLD_ROUTE.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });
  const settingsBefore = fs.readFileSync(settingsFile, 'utf8');

  const prepare = createHostImDefaultSettingsPrepare({
    readOrchestratorConfig: () => ({ agentKind: 'codex', defaultModel: 'gpt-5.5', defaultPermissionMode: 'auto', effortOverrides: {} }),
    getDbClient: () => (swapped ? replacement : client),
    log: { warn() {} },
  });
  const bindings = botImSettingsIpcBindings({
    getBotModelChain: () => { throw new Error('not used by this fixture'); },
    getImProjectionPorts: async () => ({ providers: null }),
    prepareImDefaultSettingsChange: prepare,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
  });
  const ctx = { caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal };

  const pending = bindings['maker:im-default-settings:set'](
    [{ agents: { codex: { model: 'gpt-5.6-sol', providerId: 'openai', effort: 'high' } } }, 'telegram'],
    ctx,
  );
  // The backfill has read the old row through the captured client and waits for the catalog.
  await catalogStarted;
  swapped = true;
  releaseCatalog();
  await assert.rejects(pending, { code: 'INTERNAL', message: /渠道默认未保存/ });

  const [row] = await db.select().from(sessions).where(eq(sessions.id, 'telegram-dbswap'));
  assert.equal(row.imDefaultRoute, null, 'the swapped handle wrote no follow record');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsBefore, 'the swapped handle wrote no settings');
});

test('a database handle swap while the save waits on the settings lock refuses the save', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-backfill-lock-'));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const rawA = new Database(':memory:');
  rawA.exec(createTableSql());
  const rawB = new Database(':memory:');
  rawB.exec(createTableSql());
  const dbA = drizzle(rawA);
  const dbB = drizzle(rawB);
  const clientA = { drizzle: dbA };
  const clientB = { drizzle: dbB };
  setCurrentDbClient(clientA, OWNER);
  // The same owner, a different handle: a logout -> login or storage rebuild in the window.
  let currentClient = clientA;
  const settingsFile = path.join(ownerScopedUserDataPath(), 'im-default-settings.json');
  const store = createImDefaultSettingsStore(() => settingsFile);
  const unbind = bindImRuntimePorts(runtimePortsDeps(channel => store.readImDefaultSettings(channel)));
  const { promise: holderGate, resolve: releaseLock } = Promise.withResolvers();
  let holder;
  let pending;
  t.after(async () => {
    // The holder's async release edits the lock directory even if the save has already refused.
    releaseLock();
    await Promise.allSettled([holder, pending]);
    unbind();
    clearCurrentDbClient(currentClient);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    rawA.close();
    rawB.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  store.writeImDefaultSettingsPatch({ ...OLD_ROUTE }, 'telegram');
  await dbA.insert(sessions).values({
    id: 'telegram-lock-a', title: 'telegram-lock-a', status: 'active', agentKind: 'codex',
    model: OLD_ROUTE.model, providerId: OLD_ROUTE.providerId, effort: OLD_ROUTE.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });
  await dbB.insert(sessions).values({
    id: 'telegram-lock-b', title: 'telegram-lock-b', status: 'active', agentKind: 'codex',
    model: OLD_ROUTE.model, providerId: OLD_ROUTE.providerId, effort: OLD_ROUTE.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  });
  const settingsBefore = fs.readFileSync(settingsFile, 'utf8');

  // Hold the real settings-file lock: the save completes A's backfill, then waits here.
  const lockPath = settingsFile + '.lock';
  const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers();
  holder = withCrossProcessLock(lockPath, { label: 'batch5b-settings-lock-holder', waitMs: 15_000 }, async status => {
    assert.equal(status.held, true, 'the fixture acquired the settings lock');
    signalLockHeld();
    await holderGate;
  });
  await Promise.race([lockHeld, holder]);

  // Observe a real failed exclusive open so the DB swap happens inside lock acquisition.
  const { promise: lockContended, resolve: signalLockContended } = Promise.withResolvers();
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    try {
      return await open(file, flags, ...args);
    } catch (error) {
      if (file === lockPath && flags === 'wx' && error.code === 'EEXIST') signalLockContended();
      throw error;
    }
  });

  const prepare = createHostImDefaultSettingsPrepare({
    readOrchestratorConfig: () => ({ agentKind: 'codex', defaultModel: 'gpt-5.5', defaultPermissionMode: 'auto', effortOverrides: {} }),
    getDbClient: () => currentClient,
    log: { warn() {} },
  });
  const bindings = botImSettingsIpcBindings({
    getBotModelChain: () => { throw new Error('not used by this fixture'); },
    getImProjectionPorts: async () => ({ providers: null }),
    prepareImDefaultSettingsChange: prepare,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
  });
  const ctx = { caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal };
  pending = bindings['maker:im-default-settings:set'](
    [{ agents: { codex: { model: 'gpt-5.6-sol', providerId: 'openai', effort: 'high' } } }, 'telegram'],
    ctx,
  );

  await Promise.race([
    lockContended,
    pending.then(() => assert.fail('the save finished without waiting for the settings lock')),
  ]);
  const [rowA] = await dbA.select().from(sessions).where(eq(sessions.id, 'telegram-lock-a'));
  assert.ok(rowA?.imDefaultRoute, 'A backfilled its legacy row before the lock');

  currentClient = clientB;
  setCurrentDbClient(clientB, OWNER);
  releaseLock();
  await Promise.all([holder, assert.rejects(pending, /database changed while the settings save waited/)]);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsBefore, 'the refused save wrote no settings');
  const [rowB] = await dbB.select().from(sessions).where(eq(sessions.id, 'telegram-lock-b'));
  assert.equal(rowB.imDefaultRoute, null, 'B was not silently skipped: the save was refused for a retry');
});
