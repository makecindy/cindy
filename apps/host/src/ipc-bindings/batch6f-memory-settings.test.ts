/*
 * 测试价值：通过生产窗口代理、Host 回环 HTTP 和锁内 JSON 提交验证客户端移交。
 * 最小输入为两个合成账号、真实临时设置/SQLite 与旧关闭标记。原测试未覆盖
 * 旧标记未决、损坏文件及实际提交前的 owner、DB、hold 竞争。tier: 无窗口联调。
 */
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';

import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { registerDesktopMemoryBootstrap } from '../../../desktop/src/main/maker-host/memory-settings-bootstrap.js';
import { getMemorySettingsStore, LEGACY_MAKER_MIGRATION_KEY } from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import * as rendererMemory from '../../../desktop/src/renderer/lib/memorySettingsStore.js';
import { setDataOwnerGeneration } from '../../../desktop/src/renderer/contexts/dataOwnerGeneration.js';
import type { AppPreferenceControlBridge } from '../../../desktop/src/shared/appPreferenceControl.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { AppServerHost } from '../../../../packages/maker-core/src/agents/codex/app-server/host.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import {
  forgetNotedChannelSessionsForTest,
  isNativeSessionCleanOfAccountIndex,
  noteSharedChannelSession,
  sharedSessionCarriesAccountIndex,
} from '../../../desktop/src/main/im/shared/channelSessionLanes.js';
import { USER_MEMORY_SCOPE_KEY } from '@cindy/maker-core';
import { createHostAgentGraph, createHostMakerLifecycleHooks } from '../agent/runtime.js';
import { createHostMcpRuntime } from '../agent/mcp-runtime.js';
import { createHostMemoryManager, refreshHostMakerMemorySettings } from '../agent/memory.js';
import { holdError } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { makerMemorySettingsIpcBindings, type MakerMemorySettingsDeps } from './maker-memory-settings.js';

const OWNER = 'memory-fixture-a';
const OTHER = 'memory-fixture-b';
const GET = 'maker:memory:get-settings';
const STATE = 'maker:memory:get-settings-state';
const MIGRATE = 'maker:memory:preserve-legacy-maker-disabled';
const SET = 'maker:memory:set';
const RESET = 'maker:memory:reset-settings';
const MAKER = 'maker:maker-memory:set-enabled';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-memory-settings-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureAppDataDir(path.join(profileDir, 'app-data'));
  const db = new Database(':memory:');
  const database = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const switchOwner = (id: string) => {
    configureHostOwner({ userDataDir: profileDir, ownerId: id });
    setCurrentDbClient(database, id);
  };
  switchOwner(OWNER);
  t.after(() => { clearCurrentDbClient(database); db.close(); configureHostOwner({ userDataDir: profileDir, ownerId: null }); });

  const ownerRoot = ownerScopedPath(profileDir, OWNER);
  fs.mkdirSync(ownerRoot, { recursive: true });
  const settingsFile = path.join(ownerRoot, 'memory-settings.json');
  const manager = createHostMemoryManager({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => manager.dispose());
  let held = false;
  let generation = 0;
  let runtimeReady = true;
  let codexApply: (() => Promise<void>) | null = null;
  const calls: Array<[string, boolean]> = [];
  const changed = t.mock.fn();
  const runtime: NonNullable<ReturnType<MakerMemorySettingsDeps['memorySettings']['getRuntime']>> = {
    manager,
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex', 'pi'],
      async setAgentMemory(agent, enabled) { calls.push([agent, enabled]); return { effective: 'next-session' }; },
    },
    codex: {
      async setMemory(enabled) { calls.push(['codex', enabled]); return { effective: 'next-session' }; },
      schedule: (_reason, apply) => { codexApply = apply; },
      isPending: () => !!codexApply,
      async flushBeforeLocalCodexSessionStart() {
        const apply = codexApply;
        codexApply = null;
        await apply?.();
        return !!apply;
      },
    },
  };
  const memorySettings = {
    profileDir, getRuntime: () => runtimeReady ? runtime : null,
    onChanged: changed,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => generation,
    assertWritable: () => { if (held) throw holdError('Fixture hold'); },
  };
  const entries = HOST_IPC_FAMILIES['maker-memory-settings'];
  const instanceId = 'memory-settings-fixture';
  const token = 'synthetic-token';
  const outcomes: string[] = [];
  const route = createHostIpcRoute({ instanceId, entries, ...memorySettings,
    bindings: makerMemorySettingsIpcBindings({ memorySettings }), log: event => outcomes.push(event.outcome) });
  const server = createHostServer({ instanceId, token, probe: () => ({}), ipcRoute: route, isOwnerReady: () => true,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    events: createEventHub(), webAuth: createWebAuth() });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {} });
  async function invoke(channel: string, ...args: unknown[]) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry);
    const response = await fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-cindy-host-instance': instanceId, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
      body: JSON.stringify({ owner: getActiveDataOwnerPushStamp(), args }),
    });
    return { status: response.status, body: await response.json() };
  }
  const fingerprint = () => fs.readdirSync(profileDir, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(profileDir, file);
    return [file, fs.statSync(absolute).isFile() ? fs.readFileSync(absolute) : null];
  });
  return { profileDir, ownerRoot, settingsFile, manager, proxy, invoke, switchOwner, fingerprint, calls, runtime, entries, outcomes, changed,
    setHeld: (next: boolean) => { held = next; generation++; },
    isHeld: () => held, holdGeneration: () => generation,
    replaceDb: () => setCurrentDbClient(database, OWNER),
    setRuntimeReady: (next: boolean) => { runtimeReady = next; },
    totalChanges: () => db.prepare('SELECT total_changes()').pluck().get() };
}

test('Host is the sole window writer and seals the owner opt-out before allowing enable or reset', async t => {
  const f = await fixture(t);
  let before = f.fingerprint();
  assert.equal(f.manager.isEnabled(), false);
  assert.deepEqual((await f.invoke(GET)).body.result, { maker: false, claudeCode: true, codex: true, pi: false, legacyMigrationPending: true });
  for (const [channel, args] of [[MAKER, [true]], [RESET, []]] as const) {
    const response = await f.invoke(channel, ...args);
    assert.equal(response.status, 409, 'unresolved legacy opt-out allowed enable or reset');
    assert.equal(response.body.error.code, 'PRECONDITION_FAILED');
  }
  assert.equal((await f.invoke(MIGRATE, false)).status, 400);
  assert.equal((await f.invoke(MIGRATE, false, OTHER)).status, 409);
  assert.deepEqual(f.fingerprint(), before);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    removeHandler(channel: string) { handlers.delete(channel); },
    handle(channel: string, handler: (...args: never[]) => unknown) {
      assert.equal(handlers.has(channel), false, 'a native handler would double-register the proxy');
      handlers.set(channel, handler as (...args: unknown[]) => unknown);
    },
  };
  registerHostIpcProxies({
    ipcMain, proxy: f.proxy, entries: f.entries,
    admit: {
      'trusted-app-renderer'() {},
      'trusted-main-shell-renderer'() { assert.fail('Memory settings must not require the main shell'); },
    },
  });
  registerDesktopMemoryBootstrap(ipcMain, { hostClientMode: true, getMakerIfReady: () => null });
  const sender = new EventEmitter();
  const windowInvoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args);
  assert.equal((await windowInvoke(MIGRATE, false, OWNER) as { maker: boolean }).maker, false);
  let raw = JSON.parse(fs.readFileSync(f.settingsFile, 'utf8'));
  assert.deepEqual(raw, { maker: false, [LEGACY_MAKER_MIGRATION_KEY]: path.basename(f.ownerRoot) });
  before = f.fingerprint();
  await windowInvoke(MIGRATE, true, OWNER);
  assert.deepEqual(f.fingerprint(), before);
  assert.equal((await f.invoke(STATE)).body.result.customizedKeys.includes(LEGACY_MAKER_MIGRATION_KEY), false);

  await windowInvoke(MAKER, true);
  assert.equal(f.manager.isEnabled(), true);
  assert.deepEqual(f.calls, [['claude-code', false], ['codex', false]]);
  await windowInvoke(SET, 'pi', false);
  assert.equal((await f.invoke(GET)).body.result.pi, false);
  await windowInvoke(RESET);
  raw = JSON.parse(fs.readFileSync(f.settingsFile, 'utf8'));
  assert.deepEqual(raw, { [LEGACY_MAKER_MIGRATION_KEY]: path.basename(f.ownerRoot) });
  assert.equal((await f.invoke(GET)).body.result.maker, true);
  assert.equal(f.outcomes.includes('result_mismatch'), false);
  assert.equal(f.totalChanges(), 0);
});

/*
 * 测试价值：经生产 Host HTTP 通道与真实设置文件，验证已显式落盘 `maker` 的云账号
 * 在迁移标记缺失时也按文件值读取并可开启，而不是被盖成关闭。
 * Bug 依据：#16186 —— 迁移本身（preserveLegacyMakerMemoryDisabled 与 migrate 分支）
 * 都不改写已存在的显式 maker，但待迁移期间读取却把它压成 false 并拒绝开启。
 * 现有覆盖缺口：原用例只覆盖「文件里没有 maker」的默认值情形。
 * 最小失败输入：临时 owner 目录里预写 {"maker": true}，无 legacyMakerMigrationOwner。
 * tier: 无窗口联调（真实回环 HTTP、真实锁内提交）。实测耗时：见 PR 附条。
 */
test('an explicit saved maker value is honored and openable before the migration receipt exists', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.settingsFile, JSON.stringify({ maker: true }));
  const read = (await f.invoke(GET)).body.result;
  assert.equal(read.maker, true, 'explicit maker:true was masked as off while migration is pending');
  assert.equal(read.legacyMigrationPending, true);

  const enabled = await f.invoke(MAKER, true);
  assert.equal(enabled.status, 200, 'shutting off the only recovery path by refusing to open');
  assert.equal((await f.invoke(GET)).body.result.maker, true);
  // The real release/boot path re-projects the saved value onto the live manager.
  refreshHostMakerMemorySettings(f.manager, f.profileDir, OWNER);
  assert.equal(f.manager.isEnabled(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsFile, 'utf8')), { maker: true });
});

test('early migration is reflected by the same owner runtime when its graph becomes ready', async t => {
  const f = await fixture(t);
  assert.equal(f.manager.isEnabled(), false);
  f.setRuntimeReady(false);
  assert.equal((await f.invoke(MIGRATE, null, OWNER)).body.result.maker, true);
  refreshHostMakerMemorySettings(f.manager, f.profileDir, OWNER);
  assert.equal(f.manager.isEnabled(), true);
});

test('both inspect reads stay zero-write during hold and report a malformed file intact', async t => {
  const f = await fixture(t);
  f.setHeld(true);
  const before = f.fingerprint();
  assert.equal((await f.invoke(GET)).status, 200);
  assert.equal((await f.invoke(STATE)).status, 200);
  for (const [channel, args] of [[MAKER, [false]], [SET, ['pi', false]], [MIGRATE, [false, OWNER]], [RESET, []]] as const) {
    assert.equal((await f.invoke(channel, ...args)).status, 409);
  }
  assert.deepEqual(f.fingerprint(), before);
  fs.writeFileSync(f.settingsFile, '{ malformed');
  const corrupt = f.fingerprint();
  for (const channel of [GET, STATE]) {
    const response = await f.invoke(channel);
    assert.equal(response.status, 500);
    assert.equal(response.body.error.message, 'Memory settings could not be read');
  }
  assert.deepEqual(f.fingerprint(), corrupt);
  f.setHeld(false);
  assert.equal((await f.invoke(MIGRATE, false, OWNER)).status, 500);
  assert.deepEqual(f.fingerprint(), corrupt);
  assert.deepEqual(f.calls, []);
  assert.equal(f.totalChanges(), 0);
});

for (const invalidate of ['owner', 'database', 'hold'] as const) {
  test(`Host rechecks ${invalidate} after calculating the update, at the JSON commit edge`, async t => {
    const f = await fixture(t);
    const before = f.fingerprint();
    const store = getMemorySettingsStore(f.ownerRoot);
    const commit = store.commitAtomic;
    t.mock.method(store, 'commitAtomic', ((change, options) => commit((state, raw) => {
      assert.equal(typeof change, 'function');
      if (typeof change !== 'function') throw new Error('Expected guarded update calculation');
      const next = change(state, raw);
      if (invalidate === 'owner') f.switchOwner(OTHER);
      else if (invalidate === 'database') f.replaceDb();
      else { f.setHeld(true); f.setHeld(false); }
      return next;
    }, options)) satisfies typeof commit);
    const response = await f.invoke(MIGRATE, false, OWNER);
    assert.deepEqual(f.fingerprint(), before, 'invalidated commit wrote settings');
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, invalidate === 'owner' ? 'owner_scope_changed'
      : invalidate === 'database' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED');
    assert.equal(f.totalChanges(), 0);
    assert.deepEqual(f.calls, []);
  });
}


function memoryGraph(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  return createHostAgentGraph({
    userDataDir: f.profileDir, gateway: null, binaryPath: path.join(f.profileDir, 'fixture-claude'),
    codexBinaryPath: path.join(f.profileDir, 'fixture-codex'),
    isProfileHeld: f.isHeld, profileHoldGeneration: f.holdGeneration,
    mcpRuntime, mcpProviders: [], storage: {} as NonNullable<Parameters<typeof createHostAgentGraph>[0]['storage']>,
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [], readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {} },
    } as unknown as Parameters<typeof createHostAgentGraph>[0]['providerConfig'],
  });
}

test('live engine policy reads native false after hold interrupted application of the HTTP commit', async t => {
  const f = await fixture(t);
  await f.invoke(MIGRATE, false, OWNER);
  const graph = memoryGraph(t, f);
  assert.equal((await graph.agent!.getMemoryStatus()).enabled, true);
  const rename = fs.promises.rename.bind(fs.promises);
  let heldAtRelease = false;
  t.mock.method(fs.promises, 'rename', async (...[from, to]: Parameters<typeof rename>) => {
    await rename(from, to);
    if (from === f.settingsFile + '.lock' && String(to).includes('.release-')) {
      heldAtRelease = true;
      f.setHeld(true);
    }
  });
  assert.equal((await f.invoke(SET, 'claude-code', false)).status, 200);
  assert.equal(heldAtRelease, true);
  f.setHeld(false);
  assert.equal((await f.invoke(SET, 'codex', false)).status, 200);
  assert.equal(heldAtRelease, true);
  assert.deepEqual(f.calls, []);
  f.setHeld(false);
  // This is the same memory override the existing Claude instance uses to build the next Query.
  assert.equal((await graph.agent!.getMemoryStatus()).enabled, false);
  const refreshed = t.mock.method(graph.codex!, 'setMemory');
  await graph.refreshNativeMemoryAfterHold();
  assert.equal(refreshed.mock.callCount(), 1);
  assert.equal(refreshed.mock.calls[0].arguments[0], false);
  assert.equal(refreshed.mock.calls[0].arguments[1]?.changedHostsOnly, true);
});

test('Codex hold recovery fences dispatch after initialization and deduplicates a fresh release', async t => {
  const f = await fixture(t);
  assert.equal((await f.invoke(MIGRATE, false, OWNER)).status, 200);
  const graph = memoryGraph(t, f);
  type Initialized = Awaited<ReturnType<AppServerHost['ensureStarted']>>;
  let started = Promise.withResolvers<Initialized>();
  const host = new AppServerHost({
    logger: createMakerLogger('memory-fixture-codex'),
    clientInfo: { name: 'fixture', version: '0.0.0' },
    createTransport: () => { throw new Error('Unexpected native process'); },
  });
  t.mock.method(host, 'ensureStarted', () => started.promise);
  const sent: Array<{ held: boolean; memories: boolean }> = [];
  const replaceClient = (onMemoryRequest?: () => Promise<void>) => {
    Object.assign(host, { client: {
      async request(method: string, params: { enablement: { memories: boolean } }) {
        if (method === 'config/read') return {};
        assert.equal(method, 'experimentalFeature/enablement/set');
        sent.push({ held: f.isHeld(), memories: params.enablement.memories });
        await onMemoryRequest?.();
        return {};
      },
    } });
  };
  replaceClient();
  const codex = graph.codex!;
  const fields = codex as unknown as { hosts: Map<string, AppServerHost> };
  fields.hosts.set('local', host);
  for (const releaseAgain of [false, true]) {
    const refusal = assert.rejects(graph.refreshNativeMemoryAfterHold(), /Profile ownership changed/);
    f.setHeld(true);
    if (releaseAgain) f.setHeld(false);
    started.resolve({} as Initialized);
    await refusal;
    assert.deepEqual(sent, []);
    f.setHeld(false);
    started = Promise.withResolvers<Initialized>();
  }

  assert.equal((await f.invoke(SET, 'codex', false)).status, 200);
  started.resolve({} as Initialized);
  await graph.refreshNativeMemoryAfterHold();
  await graph.refreshNativeMemoryAfterHold();
  assert.deepEqual(sent, [{ held: false, memories: false }]);

  // Reusing the host with a different writer must reapply even an unchanged value.
  assert.equal((await f.invoke(SET, 'codex', false)).status, 200);
  const dispatched = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  replaceClient(() => {
    dispatched.resolve();
    return acknowledge.promise;
  });
  const inFlight = graph.refreshNativeMemoryAfterHold();
  await Promise.race([dispatched.promise, inFlight]);
  assert.equal(sent.length, 2);

  // The previous writer's acknowledgement cannot mark the new writer as updated.
  replaceClient();
  await host.request('config/read', {});
  acknowledge.resolve();
  await inFlight;
  await graph.refreshNativeMemoryAfterHold();
  await graph.refreshNativeMemoryAfterHold();
  assert.deepEqual(sent, Array(3).fill({ held: false, memories: false }));

  assert.equal((await f.invoke(SET, 'codex', true)).status, 200);
  started = Promise.withResolvers<Initialized>();
  const switched = assert.rejects(graph.refreshNativeMemoryAfterHold(), /Codex runtime account changed/);
  f.switchOwner(OTHER);
  f.switchOwner(OWNER);
  started.resolve({} as Initialized);
  await switched;
  assert.equal(sent.length, 3);
});

test('a native Codex failure cannot undo the committed receipt or suppress its notification', async t => {
  const f = await fixture(t);
  assert.equal((await f.invoke(MIGRATE, false, OWNER)).status, 200);
  f.changed.mock.resetCalls();
  const rejectApply: typeof f.runtime.codex.setMemory = async (_enabled, options) => {
    options?.beforeDispatch?.();
    throw new Error('Synthetic rejection from the live Codex app-server');
  };
  const apply = t.mock.method(f.runtime.codex, 'setMemory', rejectApply);
  const receipt = await f.invoke(SET, 'codex', false);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.result.effective, 'next-session');
  assert.equal(receipt.body.result.customizedKeys.includes('codex'), true);
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(f.changed.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(f.settingsFile, 'utf8')).codex, false);
  assert.equal((await f.invoke(GET)).body.result.codex, false);
});

test('a committed Codex toggle cannot dispatch after a profile hold cycle during app-server initialization', async t => {
  const f = await fixture(t);
  await f.invoke(MIGRATE, false, OWNER);
  const graph = memoryGraph(t, f);
  const initializing = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<Awaited<ReturnType<AppServerHost['ensureStarted']>>>();
  const host = new AppServerHost({
    logger: createMakerLogger('memory-toggle-fixture'),
    clientInfo: { name: 'fixture', version: '0.0.0' },
    createTransport: () => { throw new Error('Unexpected native process'); },
  });
  t.mock.method(host, 'ensureStarted', () => { initializing.resolve(); return ready.promise; });
  const sent: boolean[] = [];
  Object.assign(host, { client: { async request(method: string, params: { enablement: { memories: boolean } }) {
    assert.equal(method, 'experimentalFeature/enablement/set');
    sent.push(params.enablement.memories);
    if (sent.length === 1) throw new Error('Transient memory RPC failure');
    return {};
  } } });
  const codex = graph.codex!;
  (codex as unknown as { hosts: Map<string, AppServerHost> }).hosts.set('local', host);
  f.runtime.codex.setMemory = codex.setMemory.bind(codex);

  const toggle = f.invoke(SET, 'codex', false);
  await initializing.promise;
  f.setHeld(true);
  f.setHeld(false);
  ready.resolve({} as Awaited<typeof ready.promise>);
  const committed = await toggle;
  assert.equal(committed.status, 200);
  assert.equal(committed.body.result.effective, 'next-session');
  assert.equal((await f.invoke(GET)).body.result.codex, false);
  assert.deepEqual(sent, []);

  await graph.refreshNativeMemoryAfterHold();
  await graph.refreshNativeMemoryAfterHold();
  assert.deepEqual(sent, [false, false]);
});

// A persistent AppServerHost can replace its transport while a memory RPC is in flight.
function memoryWriterReplacement(t: TestContext, graph: ReturnType<typeof memoryGraph>) {
  const host = new AppServerHost({
    logger: createMakerLogger('memory-writer-fixture'),
    clientInfo: { name: 'fixture', version: '0.0.0' },
    createTransport: () => { throw new Error('Unexpected native process'); },
  });
  t.mock.method(host, 'ensureStarted', async () => ({} as Awaited<ReturnType<AppServerHost['ensureStarted']>>));
  const codex = graph.codex!;
  const fields = codex as unknown as { hosts: Map<string, AppServerHost> };
  fields.hosts.set('local', host);
  const dispatched = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  t.after(() => acknowledge.resolve());
  const writes: Array<{ writer: string; enabled: boolean }> = [];
  function replaceWriter(writer: 'A' | 'B') {
    let enabled = false;
    Object.assign(host, { client: {
      async request(method: string, params: { enablement: { memories: boolean } }) {
        if (method === 'config/read') return { config: { features: { memories: enabled } } };
        assert.equal(method, 'experimentalFeature/enablement/set');
        enabled = params.enablement.memories;
        writes.push({ writer, enabled });
        if (writer === 'A') {
          dispatched.resolve();
          await acknowledge.promise;
        }
        return {};
      },
    } });
  }
  replaceWriter('A');
  return { host, dispatched, acknowledge, writes, replaceWriter };
}

test('a window memory write across a writer replacement is reapplied once on release', async t => {
  const f = await fixture(t);
  assert.equal((await f.invoke(MIGRATE, false, OWNER)).status, 200);
  assert.equal((await f.invoke(SET, 'codex', false)).status, 200);
  const graph = memoryGraph(t, f);
  const { host, dispatched, acknowledge, writes, replaceWriter } = memoryWriterReplacement(t, graph);
  f.runtime.maker = graph.maker;
  f.runtime.codex.setMemory = graph.codex!.setMemory.bind(graph.codex);

  const commit = f.invoke(SET, 'codex', true);
  await Promise.race([dispatched.promise, commit]);
  assert.deepEqual(writes, [{ writer: 'A', enabled: true }]);
  replaceWriter('B');
  assert.equal(host.writerCandidate, null);
  await host.request('config/read', {});
  host.subscribeThread('fixture-live', {});
  acknowledge.resolve();
  assert.equal((await commit).status, 200);
  assert.equal((await f.invoke(GET)).body.result.codex, true);
  const statusBeforeRecovery = graph.codex!.readAppliedMemoryStatus();

  f.setHeld(true);
  f.setHeld(false);
  await graph.refreshNativeMemoryAfterHold();
  await graph.refreshNativeMemoryAfterHold();
  assert.deepEqual(writes, [{ writer: 'A', enabled: true }, { writer: 'B', enabled: true }]);
  assert.equal(statusBeforeRecovery, null);
  assert.deepEqual(graph.codex!.readAppliedMemoryStatus(), { enabled: true, source: 'host-runtime' });
});

test('Codex utility memory refresh reapplies the same value after an unconfirmed writer change', async t => {
  const f = await fixture(t);
  const graph = memoryGraph(t, f);
  await graph.maker.setAgentMemory('codex', true);
  const { host, dispatched, acknowledge, writes, replaceWriter } = memoryWriterReplacement(t, graph);

  const firstRead = graph.maker.getAgentMemoryStatus('codex');
  await Promise.race([dispatched.promise, firstRead]);
  assert.deepEqual(writes, [{ writer: 'A', enabled: true }]);
  replaceWriter('B');
  await host.request('config/read', {});
  host.subscribeThread('fixture-live', {});
  acknowledge.resolve();
  assert.equal((await firstRead).enabled, false);
  const statusBeforeRetry = graph.codex!.readAppliedMemoryStatus();

  assert.equal((await graph.maker.getAgentMemoryStatus('codex')).enabled, true);
  assert.equal((await graph.maker.getAgentMemoryStatus('codex')).enabled, true);
  assert.deepEqual(writes, [{ writer: 'A', enabled: true }, { writer: 'B', enabled: true }]);
  assert.equal(statusBeforeRetry, null);
  assert.deepEqual(graph.codex!.readAppliedMemoryStatus(), { enabled: true, source: 'host-runtime' });
});

test('a normal local task uses the Host setting even when its window mirror was disabled', async t => {
  const f = await fixture(t);
  assert.equal((await f.invoke(MIGRATE, true, OWNER)).status, 200);
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    { makerMemory: f.manager, readSessionForRun: undefined },
  );
  for (const [flags, expected] of [
    [{ makerMemoryEnabled: false }, true],
    [{ makerMemoryEnabled: false, reviewMode: true }, false],
    [{ makerMemoryEnabled: false, makerMemorySwitchOwned: true }, false],
    [{ makerMemoryEnabled: false, remoteHostId: 'other-host' }, false],
  ] as const) {
    const opts = { ...flags };
    await hooks.prepareStartOptions!('normal-task', opts as Parameters<NonNullable<typeof hooks.prepareStartOptions>>[1]);
    assert.equal(opts.makerMemoryEnabled, expected);
  }
});

test('Host startup hook registers account-index state so attaching a running task to a group triggers protective restart', async t => {
  const f = await fixture(t);
  t.after(() => forgetNotedChannelSessionsForTest());
  forgetNotedChannelSessionsForTest();
  assert.equal((await f.invoke(MIGRATE, true, OWNER)).status, 200);
  const workdir = path.join(f.profileDir, 'host-shared-proj');
  fs.mkdirSync(workdir, { recursive: true });
  await f.manager.write(USER_MEMORY_SCOPE_KEY, {
    type: 'user', name: 'private-pref', title: 'Private pref', description: 'owner secret', body: 'secret body',
  });
  await f.manager.write(workdir, {
    type: 'project', name: 'repo-note', title: 'Repo note', description: 'shared repo info', body: 'repo body',
  });
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    { makerMemory: f.manager, readSessionForRun: undefined },
  );

  // 1. Task starts privately on Host: startup hook records that this running task carries the account index.
  const privateOpts: { workingDir: string; makerMemoryIndexSnapshot?: string } = { workingDir: workdir };
  await hooks.prepareStartOptions!('host-task-1', privateOpts as unknown as Parameters<NonNullable<typeof hooks.prepareStartOptions>>[1]);
  assert.equal(privateOpts.makerMemoryIndexSnapshot, undefined);
  assert.equal(sharedSessionCarriesAccountIndex('host-task-1'), false);

  // 2. Task is attached to a shared group conversation: sharedSessionCarriesAccountIndex now triggers restart.
  noteSharedChannelSession('host-task-1');
  assert.equal(sharedSessionCarriesAccountIndex('host-task-1'), true);
  assert.equal(isNativeSessionCleanOfAccountIndex('host-task-1'), false);

  // 3. Restarting fresh in the shared conversation withholds account memory and clears the carry flag.
  const sharedOpts: { workingDir: string; makerMemoryIndexSnapshot?: string } = { workingDir: workdir };
  await hooks.prepareStartOptions!('host-task-1', sharedOpts as unknown as Parameters<NonNullable<typeof hooks.prepareStartOptions>>[1]);
  assert.equal(typeof sharedOpts.makerMemoryIndexSnapshot, 'string');
  assert.match(sharedOpts.makerMemoryIndexSnapshot as string, /project_repo-note\.md/);
  assert.doesNotMatch(sharedOpts.makerMemoryIndexSnapshot as string, /private-pref/);
  assert.equal(sharedSessionCarriesAccountIndex('host-task-1'), false);
  assert.equal(isNativeSessionCleanOfAccountIndex('host-task-1'), true);
});

test('the reopened queue sees both standalone Maker Memory changes before release completes', async t => {
  const f = await fixture(t);
  assert.equal((await f.invoke(MIGRATE, true, OWNER)).status, 200);
  assert.equal(f.manager.isEnabled(), true);
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    { makerMemory: f.manager, readSessionForRun: undefined },
  );
  let projectionAtReopen: boolean | undefined;
  const queue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    beforeProfileReopen: () => refreshHostMakerMemorySettings(f.manager, f.profileDir, OWNER),
    deferredTurnSettlements: () => {
      projectionAtReopen = f.manager.isEnabled();
      return [];
    },
  });
  t.after(() => queue.dispose());
  for (const enabled of [false, true]) {
    queue.holdForDesktop('Fixture hold');
    await getMemorySettingsStore(f.ownerRoot).commitAtomic(() => ({ set: { maker: enabled } }));
    assert.equal(f.manager.isEnabled(), !enabled);
    projectionAtReopen = undefined;
    const interrupted = queue.releaseDesktopHold();
    queue.holdForDesktop('New fixture hold');
    assert.equal(await interrupted, false);
    assert.equal(f.manager.isEnabled(), !enabled);
    assert.equal(projectionAtReopen, undefined);
    assert.equal(await queue.releaseDesktopHold(), true);
    assert.equal(projectionAtReopen, enabled);
    const opts = { makerMemoryEnabled: !enabled };
    await hooks.prepareStartOptions!('normal-task', opts as Parameters<NonNullable<typeof hooks.prepareStartOptions>>[1]);
    assert.equal(opts.makerMemoryEnabled, enabled);
  }
});

function memoryWindow(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, initial: boolean) {
  const key = 'memorySettings.makerEnabled.' + OWNER;
  const data = new Map([[key, String(initial)]]);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    rendererMemory.setMemorySettingsOwner(null);
    setDataOwnerGeneration(null, 0);
  });
  let listener: Parameters<AppPreferenceControlBridge['onSettingsChanged']>[0] | undefined;
  const migration = new EventEmitter();
  const result = async (channel: string, ...args: unknown[]) => {
    const response = await f.invoke(channel, ...args);
    if (response.status !== 200) throw new Error(response.body.error.code);
    return response.body.result;
  };
  type Snapshot = Awaited<ReturnType<Window['electronAPI']['maker']['memoryGetSettings']>>;
  let getSettings: () => Promise<Snapshot> = () => result(GET);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
      if (key === 'memorySettings.makerLegacyMigrationV1') migration.emit('migrated');
    },
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {
    maker: {
      memoryGetSettings: () => getSettings(),
      memoryPreserveLegacyMakerDisabled: (value: unknown, owner: unknown) => result(MIGRATE, value, owner),
    },
    appPreferenceControl: { onSettingsChanged: (callback: typeof listener) => {
      listener = callback;
      return () => { listener = undefined; };
    } },
  } } });
  const stamp = getActiveDataOwnerPushStamp();
  setDataOwnerGeneration(OWNER, stamp.ownerGeneration);
  rendererMemory.setMemorySettingsOwner(OWNER);
  const dispose = rendererMemory.observeMemorySettingsChanges();
  t.after(() => dispose?.());
  return { data, key, migration, result, replaceRead: (read: typeof getSettings) => { getSettings = read; },
    notify: () => { assert.ok(listener); listener({ section: 'memory', ownerStamp: stamp }); } };
}

test('the same renderer resumes pending opt-out migration on a Host settings notification after hold', async t => {
  const f = await fixture(t);
  const window = memoryWindow(t, f, false);
  f.setHeld(true);
  const before = f.fingerprint();
  await rendererMemory.bootstrapMemorySettingsFromMain();
  assert.deepEqual(f.fingerprint(), before);
  assert.equal((await f.invoke(STATE)).body.result.legacyMigrationPending, true);
  assert.equal(window.data.get(window.key), 'false');
  f.setHeld(false);
  const completed = once(window.migration, 'migrated', { signal: AbortSignal.timeout(5_000) });
  window.notify();
  await completed;
  const state = await f.invoke(GET);
  assert.equal(state.body.result.legacyMigrationPending, false);
  assert.equal(state.body.result.maker, false);
  assert.equal(rendererMemory.getMakerMemoryEnabled(), false);
  assert.equal((await f.invoke(RESET)).status, 200);
});

test('two settings notifications apply Host snapshots in order and discard an older reply', async t => {
  const f = await fixture(t);
  const window = memoryWindow(t, f, true);
  await window.result(MIGRATE, true, OWNER);
  for (const reverse of [false, true]) {
    const older = Promise.withResolvers<Awaited<ReturnType<typeof window.result>>>();
    const newer = Promise.withResolvers<Awaited<ReturnType<typeof window.result>>>();
    await window.result(MAKER, false);
    const off = await window.result(GET);
    window.replaceRead(() => older.promise);
    window.notify();
    await window.result(MAKER, true);
    const on = await window.result(GET);
    window.replaceRead(() => newer.promise);
    window.notify();
    const replies = reverse ? [[newer, on], [older, off]] as const : [[older, off], [newer, on]] as const;
    for (const [reply, snapshot] of replies) {
      reply.resolve(snapshot);
      await Promise.resolve();
    }
    assert.equal(rendererMemory.getMakerMemoryEnabled(), true, reverse ? 'out-of-order replies' : 'ordered replies');
    assert.equal(window.data.get(window.key), 'true');
  }
});

test('a pending local write keeps its choice and rereads notifications after the HTTP receipt', async t => {
  const f = await fixture(t);
  const window = memoryWindow(t, f, true);
  await window.result(MIGRATE, true, OWNER);
  const oldSnapshot = await window.result(GET);
  const older = Promise.withResolvers<typeof oldSnapshot>();
  window.replaceRead(() => older.promise);
  window.notify();

  const releaseWrite = Promise.withResolvers<void>();
  const write = rendererMemory.writeMakerMemorySettings(async () => {
    await releaseWrite.promise;
    return window.result(MAKER, false);
  }, () => false, false);
  older.resolve(oldSnapshot);
  await Promise.resolve();
  let reads = 0;
  const read = Promise.withResolvers<void>();
  window.replaceRead(async () => {
    reads++;
    const result = await window.result(GET);
    assert.equal(result.maker, false);
    read.resolve();
    return result;
  });
  window.notify();
  assert.equal(reads, 0);
  assert.equal(rendererMemory.getMakerMemoryEnabled(), false);
  assert.equal(window.data.get(window.key), 'false');
  assert.equal((await window.result(GET)).maker, true);
  releaseWrite.resolve();
  await write;
  await read.promise;
  assert.equal(reads, 1);
  assert.equal(rendererMemory.getMakerMemoryEnabled(), false);
});
