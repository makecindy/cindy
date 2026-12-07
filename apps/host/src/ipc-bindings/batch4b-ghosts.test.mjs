/*
 * 测试价值
 * - 生产入口与可观察结果：createHostIpcRoute + createHostIpcBindings（ghosts 族 18 条）+
 *   createHostGhostsIpcService + createHostService（/api/ghosts/mirrors、/api/ghosts/composer-list）；
 *   验证零 Electron 持久化读写、profileHold 期间纯读零落盘与写口 fail-closed、errand-prefs:set
 *   await 期间切号/进入 hold 零写入、未读 seenAt 条件清除、session-focused 去重与换号重置，以及
 *   所有 18 条通道返回零 result_mismatch。
 * - Bug／规则依据：Cindy Host 阶段 4 Batch 4B（ghosts:* 运行时核心与 6 条 S:mirror 同步镜像）与
 *   共存方案 A（profileHold 写隔离）。
 * - 现有覆盖缺口：新增 ghosts 通用 IPC 族与 /api/ghosts/mirrors / /api/ghosts/composer-list。
 * - 最小失败输入：profileHold 期间调 readMirrorsSnapshot 触发旧钉档迁移落盘；await validateTaskConfig
 *   期间切号或置 held 仍写入 ghost-errand-prefs.json；非可信调用方访问 /api/ghosts/mirrors；
 *   过旧 seenAt 误清最新未读；已存远程模型仅改权限被当成新的远程选择拒绝，或改模型/换电脑
 *   沿用旧位置仍写入。
 * - tier：unit（真实临时 profile 目录、真实持久化文件、内存插件运行时桩，无窗口无钥匙串）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import test from 'node:test';
import { setImmediate as flushFocus } from 'node:timers/promises';

import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  findHostIpcEntry,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';

import {
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import {
  markGhostUnread,
  readGhostUnread,
} from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.ts';
import {
  markGhostRecommendationInstalled,
  readGhostRecommendationEntries,
} from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostsIpcService } from '../plugins/ghosts-ipc-service.ts';
import { assertSavedRemotePluginTaskRouteUnchanged } from '../agent/plugin-task-route.ts';
import { createHostService } from '../service.mjs';
import { createHostServer } from '../server.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import { createPluginUiPromptPreferences, deferPluginUiPrompt } from '../../../desktop/src/main/cindy-brain/pluginUiPreferences.ts';
import { publishedRouteModelsForGhost } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.ts';
import { ghostsIpcBindings } from './ghosts.ts';

function makeGhost(overrides = {}) {
  return {
    dir: overrides.dir ?? '/tmp/unused-ghost',
    enabled: overrides.enabled ?? true,
    namespace: overrides.namespace ?? null,
    approval: overrides.approval ?? { state: 'approved', revision: 1, sha256: 'a'.repeat(64) },
    uiCapabilityApproved: overrides.uiCapabilityApproved ?? false,
    approvedControlPoints: overrides.approvedControlPoints ?? ['will-start-task'],
    approvedFileOpenerExtensions: overrides.approvedFileOpenerExtensions ?? ['.pdf'],
    ...(overrides.approvedFileOpenerView !== undefined
      ? { approvedFileOpenerView: overrides.approvedFileOpenerView }
      : {}),
    manifest: {
      schemaVersion: 3,
      id: overrides.id ?? 'helper',
      name: overrides.name ?? 'Helper Plugin',
      version: overrides.version ?? '1.2.3',
      entry: 'main.js',
      slots: ['tool', 'badge'],
      badge: true,
      toolUi: true,
      subscribe: { hooks: ['will-start-task', 'will-start-turn'] },
      models: { types: ['route'] },
      routineEvents: { events: [{ type: 'issue.created', name: 'Issue Created', fields: ['id'] }] },
      tools: [{ name: 'ping', description: 'Ping tool' }],
      ...(overrides.manifest ?? {}),
    },
  };
}

function createFixture(t, options = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch4b-host-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const pluginDir = path.join(profileDir, 'installed-helper');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'README.md'), '# Helper Readme\n');

  const builtinDir = path.join(profileDir, 'builtin-ghosts');
  fs.mkdirSync(path.join(builtinDir, 'official'), { recursive: true });
  fs.mkdirSync(path.join(builtinDir, 'xd'), { recursive: true });

  let ownerId = 'owner-a';
  configureHostOwner({ userDataDir: profileDir, ownerId });

  let held = false;
  const assertWritable = () => {
    if (held) throw holdError('Profile is held');
  };
  let deliveryGen = 0;
  let runtimeCurrent = true;
  let browserActivated = 0;
  let browserActivateImpl = async (_id, assertAdmission) => {
    assertAdmission?.();
    browserActivated += 1;
    return true;
  };
  let reloadCalls = 0;
  const pushes = [];
  const emittedChanges = [];
  const connectionCounts = [];
  let connectionListCalls = 0;
  const publishedEvents = [];

  const ghost = makeGhost({
    dir: pluginDir,
    ...(options.approvedFileOpenerView !== undefined
      ? { approvedFileOpenerView: options.approvedFileOpenerView }
      : {}),
    manifest: {
      readme: { en: 'README.md' },
      tools: [{ name: 'ping', description: 'Ping tool' }],
      mcpApps: {
        ui: {
          resources: [{ uri: 'ui://helper/main', file: 'ui.html' }],
          tools: { ping: { resourceUri: 'ui://helper/main' } },
        },
      },
      ...(options.manifest ?? {}),
    },
  });

  const promptRoster = options.promptIds?.map(id => ({ ...ghost, manifest: { ...ghost.manifest, id } })) ?? [ghost];
  const runtime = {
    current: () => runtimeCurrent,
    assertCurrent: () => {
      if (!runtimeCurrent) throw new Error('PLUGIN_OWNER_CHANGED');
    },
    assertPluginAvailable: () => {
      if (!runtimeCurrent) throw new Error('PLUGIN_OWNER_CHANGED');
      assertWritable();
    },
    pluginPauseFailure: () => (held ? { ok: false, errorCode: 'PRECONDITION_FAILED' } : null),
    ownerId,
    profileDir,
    root: (...parts) => ownerScopedUserDataPath(...parts),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en', uiLocale: 'en' } }),
    manager: { list: () => [ghost], listReadOnly: () => [ghost] },
    availableGhosts: () => (runtimeCurrent ? [ghost] : []),
    availableGhostsReadOnly: () => (runtimeCurrent ? promptRoster : []),
    isAvailableForSession: (id) => runtimeCurrent && id === 'helper',
    isAvailableForSessionReadOnly: (id) => runtimeCurrent && id === 'helper',
    getGhost: (id) => (runtimeCurrent && id === 'helper' ? ghost : null),
    getGhostReadOnly: (id) => (runtimeCurrent && id === 'helper' ? ghost : null),
    readOnlyGhostLookup: () => (id) => (runtimeCurrent && id === 'helper' ? ghost : null),
    readOnlyRoster: () => ({ lookup: (id) => (runtimeCurrent && id === 'helper' ? ghost : null), readFacts: run => run() }),
    readPublishedModels: options.readPublishedModels ?? (() => ({
      models: [
        {
          id: 'smart-router',
          name: 'Smart Router',
          description: 'Picks the best model',
          target: { type: 'route' },
        },
      ],
    })),
    kv: { readStrict: () => ({ api_mode: 'live' }) },
    secret: { ghostSecretSaved: () => true },
    authorization: {
      changes: { emit: (id, change) => emittedChanges.push({ id, change }) },
      oauth: {
        listAccounts: () => [],
        clientConfigured: () => true,
      },
      // setup-status reads OAuth through the read-only view (cross-check 4B-5 P1).
      oauthReadOnly: () => ({
        listAccounts: () => [],
        clientConfigured: () => true,
      }),
      connections: {
        // Setup readiness must stay on metadata: list() would decrypt token tails
        // (and write a missing tail back) even while the profile is held.
        count: (id, key) => {
          connectionCounts.push({ id, key });
          return 2;
        },
        list: () => {
          connectionListCalls += 1;
          throw new Error('setup-status must not list connections');
        },
      },
    },
    browserExtensions: {
      activate: (id, assertAdmission) => browserActivateImpl(id, assertAdmission),
    },
    captureManagementMutation: () => {
      if (!runtimeCurrent) throw new Error('PLUGIN_OWNER_CHANGED');
      assertWritable();
      const capturedGen = deliveryGen;
      return () => {
        if (!runtimeCurrent) throw new Error('PLUGIN_OWNER_CHANGED');
        assertWritable();
        if (deliveryGen !== capturedGen) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin management authorization expired');
        }
      };
    },
    taskPlugins: {
      isGhostEligibleSession: async (sessionId) => ({
        outcome: 'eligible',
        workdir: `/work/${sessionId}`,
      }),
      getGhostSubscriptionGateway: () => ({
        preparePublish: async (group) => {
          await options.prepareSessionPublish?.();
          return (name, payload) => publishedEvents.push({ group, name, payload });
        },
      }),
    },
    captureMutationOwner: () => ({ mode: 'signed-in', dataOwnerId: ownerId, generation: getActiveDataOwnerPushStamp().ownerGeneration }),
    acquireMutationLease: (expected) => {
      assertWritable();
      const active = getActiveDataOwnerPushStamp();
      if (expected.dataOwnerId !== active.dataOwnerId || expected.generation !== active.ownerGeneration) {
        throw new Error('PLUGIN_OWNER_CHANGED');
      }
      return () => {};
    },
    reload: async () => {
      assertWritable();
      reloadCalls += 1;
      return { state: 'running' };
    },
  };

  let validateTaskConfigImpl = options.validateTaskConfig ?? (async () => {});

  const service = createHostGhostsIpcService({
    getPlugins: () => runtime,
    getOwnerId: () => ownerId,
    getProvisionIdentity: () => ({ userId: ownerId, email: `${ownerId}@example.com` }),
    getBuiltinGhostsDir: () => builtinDir,
    getProfileDir: () => profileDir,
    getAuxiliaryModelLabel: () => 'Aux Mini',
    assertWritable,
    isOwnerCurrent: (ingress) => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    isOwnerBoundaryPending: () => false,
    validateTaskConfig: (cfg, previous) => validateTaskConfigImpl(cfg, previous),
    publishPush: (channel, payload, ownerStamp) => pushes.push({ channel, payload, ownerStamp }),
  });
  t.after(() => service.dispose());

  const routeLogs = [];
  const route = createHostIpcRoute({
    instanceId: 'host-4b',
    entries: HOST_IPC_FAMILIES.ghosts,
    bindings: ghostsIpcBindings({ getGhostsIpcService: () => service }),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: (event) => routeLogs.push(event),
  });

  const invoke = async (channel, args = [], signal) => {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `entry ${channel} must exist`);
    return route.handle({
      channel,
      caller: 'local-api:test',
      headers: {
        [HOST_INSTANCE_HEADER]: 'host-4b',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      },
      body: { args, owner: getActiveDataOwnerPushStamp() },
      signal,
    });
  };

  const hostService = createHostService({
    profileHold: () => (held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP: test hold' : null),
    ghostMirrors: () => service.readMirrorsSnapshot(),
    ghostComposerList: (workingDir) => service.listComposerGhosts(workingDir),
  });

  return {
    profileDir,
    ghost,
    service,
    route,
    routeLogs,
    invoke,
    hostService,
    pushes,
    emittedChanges,
    publishedEvents,
    setHeld: (next) => {
      if (next && !held) deliveryGen += 1;
      held = next;
    },
    setBrowserActivate: (fn) => { browserActivateImpl = fn; },
    setRuntimeCurrent: (next) => { runtimeCurrent = next; },
    setValidateTaskConfig: (fn) => { validateTaskConfigImpl = fn; },
    switchOwner: (nextOwner) => {
      ownerId = nextOwner;
      configureHostOwner({ userDataDir: profileDir, ownerId: nextOwner });
      service.onOwnerChanged();
    },
    counts: () => ({ browserActivated, reloadCalls }),
    connectionCounts: () => connectionCounts,
    connectionListCalls: () => connectionListCalls,
  };
}

test('ghosts IPC family handles reads and writes with zero result_mismatch and emits expected pushes', async (t) => {
  const fx = createFixture(t);

  // Seed recommendation install priority & unread entry on disk.
  markGhostRecommendationInstalled('helper');
  markGhostUnread('helper', 'Unread summary', 500);

  // Read endpoints
  const prompts = await fx.invoke('ghosts:ui-prompts');
  assert.equal(prompts.status, 200);
  assert.deepEqual(prompts.body.result, [{ id: 'helper', name: 'Helper Plugin', version: '1.2.3' }]);

  const picker = await fx.invoke('ghosts:models:list');
  assert.equal(picker.status, 200);
  assert.equal(picker.body.result.length, 1);
  assert.equal(picker.body.result[0].id, 'smart-router');

  const cps = await fx.invoke('ghosts:control-points:get', ['helper']);
  assert.equal(cps.status, 200);
  assert.deepEqual(cps.body.result.map((c) => c.id), ['will-start-task', 'will-start-turn']);

  const candidates = await fx.invoke('ghosts:control-points:candidates', ['will-start-task']);
  assert.equal(candidates.status, 200);
  assert.deepEqual(candidates.body.result, [{ pluginId: 'helper', name: 'Helper Plugin' }]);

  const sources = await fx.invoke('ghosts:event-sources');
  assert.equal(sources.status, 200);
  assert.equal(sources.body.result[0].plugin, 'helper');

  const readme = await fx.invoke('ghosts:readme', ['helper', 'en']);
  assert.equal(readme.status, 200);
  assert.equal(readme.body.result.markdown, '# Helper Readme\n');

  const setup = await fx.invoke('ghosts:setup-status', ['helper']);
  assert.equal(setup.status, 200);
  assert.equal(setup.body.result.ready, true);

  const openerBefore = await fx.invoke('ghosts:file-opener:get', ['helper']);
  assert.equal(openerBefore.status, 200);
  assert.deepEqual(openerBefore.body.result, { declared: true, enabled: true });

  // Write endpoints
  const openerOff = await fx.invoke('ghosts:file-opener:set', ['helper', false]);
  assert.equal(openerOff.status, 200);
  assert.deepEqual(openerOff.body.result, { declared: true, enabled: false });

  const marked = await fx.invoke('ghosts:mark-used', ['helper']);
  assert.equal(marked.status, 200);
  assert.deepEqual(marked.body.result, { ids: ['helper'] });
  assert.equal(readGhostRecommendationEntries()[0].installedAt, undefined);
  assert.ok(fx.pushes.some((p) => p.channel === 'ghosts:recent-usage-changed'));
  assert.ok(fx.pushes.some((p) => p.channel === 'ghosts:recommendations-changed'));

  // Stale seenAt must NOT clear newer unread or emit badge push.
  const staleClear = await fx.invoke('ghosts:clear-unread', ['helper', 400]);
  assert.equal(staleClear.status, 200);
  assert.equal(readGhostUnread('helper')?.at, 500);
  assert.equal(fx.pushes.some((p) => p.channel === 'ghosts:badge'), false);

  // Current seenAt clears unread and emits badge push.
  const clearOk = await fx.invoke('ghosts:clear-unread', ['helper', 500]);
  assert.equal(clearOk.status, 200);
  assert.equal(readGhostUnread('helper'), null);
  assert.ok(fx.pushes.some((p) => p.channel === 'ghosts:badge' && p.payload.unread === false));

  // Workdir prefs write + read
  const wdSet = await fx.invoke('ghosts:workdir-prefs:set', ['/tmp/demo/', 'helper', true]);
  assert.equal(wdSet.status, 200);
  assert.deepEqual(wdSet.body.result, { disabled: ['helper'] });
  assert.ok(fx.pushes.some((p) => p.channel === 'ghosts:workdir-prefs-changed' && p.payload.workdirKey === '/tmp/demo'));
  assert.equal(fx.emittedChanges.length, 1);

  const wdGet = await fx.invoke('ghosts:workdir-prefs', ['/tmp/demo']);
  assert.equal(wdGet.status, 200);
  assert.deepEqual(wdGet.body.result, { disabled: ['helper'], workdirKey: '/tmp/demo' });

  // Errand prefs write
  const errandSet = await fx.invoke('ghosts:errand-prefs:set', ['helper', { permissionMode: 'auto' }]);
  assert.equal(errandSet.status, 200);
  assert.deepEqual(errandSet.body.result, { config: { permissionMode: 'auto' } });
  assert.ok(fx.pushes.some((p) => p.channel === 'ghosts:errand-prefs-changed'));
  assert.ok(fx.pushes.length > 0);
  for (const push of fx.pushes) assert.deepEqual(push.ownerStamp, getActiveDataOwnerPushStamp());

  // Activate browser & reload
  const browserRes = await fx.invoke('ghosts:activate-browser', ['helper']);
  assert.equal(browserRes.status, 200);
  assert.deepEqual(browserRes.body.result, { ok: true });
  const reloadRes = await fx.invoke('ghosts:reload', ['helper']);
  assert.equal(reloadRes.status, 200);
  assert.deepEqual(reloadRes.body.result, { state: 'running' });
  assert.deepEqual(fx.counts(), { browserActivated: 1, reloadCalls: 1 });

  // Zero result_mismatch logs across every single invocation.
  assert.deepEqual(
    fx.routeLogs.filter((entry) => entry.outcome === 'result_mismatch'),
    [],
  );
});

async function openPromptClients(t, options) {
  const fx = createFixture(t, options);
  const token = 'fixture-local-token';
  const instanceId = 'host-4b';
  const server = createHostServer({ token, instanceId, probe: () => ({}),
    ipcRoute: fx.route, isOwnerReady: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const owner = getActiveDataOwnerPushStamp();
  const prefFile = () => ownerScopedPath(fx.profileDir, owner.dataOwnerId, 'plugin-ui-prompts.json');
  assert.equal(prefFile(), ownerScopedUserDataPath('plugin-ui-prompts.json'));
  const entry = findHostIpcEntry('ghosts:ui-prompts');
  const open = (preferences = createPluginUiPromptPreferences(prefFile)) => {
    const proxy = createHostIpcProxy({
      baseUrl, token, instanceId, readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
    });
    const doc = { id: crypto.randomUUID(), abort: new AbortController() };
    const document = { id: doc.id, signal: doc.abort.signal };
    t.after(() => doc.abort.abort());
    return {
      close: () => doc.abort.abort(),
      preferences,
      async read() { return preferences.filterDeferred(await proxy.invoke(entry, [], document)); },
    };
  };
  return { fx, token, instanceId, baseUrl, owner, prefFile, entry, open };
}

// Unit with real HTTP and disk. Closing a caller document must not reset Desktop's
// in-memory preference view. A separate process view starts with no deferrals.
test('prompt deferral survives same-process HTTP reconnect and clears in a new Desktop process', async t => {
  const { fx, token, instanceId, baseUrl, owner, prefFile, entry, open } = await openPromptClients(t);
  const expected = [{ id: 'helper', name: 'Helper Plugin', version: '1.2.3' }];
  const first = open();
  const second = open();
  assert.deepEqual(await first.read(), expected);
  assert.deepEqual(await second.read(), expected);
  assert.equal(findHostIpcEntry('ghosts:defer-ui-prompt'), undefined);

  // The Host remains an independent reader, even if another in-process
  // presentation consumed this prompt. Local views filter by exact version.
  deferPluginUiPrompt('helper', '1.2.3');
  first.preferences.defer('helper', '1.2.2');
  assert.deepEqual(await first.read(), expected);
  first.preferences.defer('helper', '1.2.3');
  assert.deepEqual(await first.read(), []);
  assert.deepEqual(await second.read(), expected);
  assert.equal(fs.existsSync(prefFile()), false);
  first.close();
  const reconnected = open(first.preferences);
  assert.deepEqual(await reconnected.read(), []);
  const reopened = open();
  assert.deepEqual(await reopened.read(), expected);

  // Write from the owning client after warming the Host's settings cache.
  await second.preferences.decline('helper', '1.2.3');
  const saved = fs.readFileSync(prefFile());
  assert.deepEqual(await reopened.read(), []);
  const restarted = open();
  fx.setHeld(true);
  assert.deepEqual(await restarted.read(), []);
  assert.deepEqual(fs.readFileSync(prefFile()), saved);

  fx.switchOwner('owner-b');
  const stale = await fetch(baseUrl + hostIpcPath(entry.channel), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
      [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: JSON.stringify({ owner, args: [] }),
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'owner_scope_changed');
  assert.deepEqual(fs.readFileSync(prefFile()), saved);
});

// Unit with real HTTP and disk. Each Desktop writer has its own cache, while the
// list refresh reads the Host's cache. A's second write must merge B's refusal.
test('sequential refusals from two Desktop clients preserve all three versions', async t => {
  const { prefFile, open } = await openPromptClients(t, { promptIds: ['one', 'two', 'three'] });
  const a = open();
  const b = open();
  const ids = async client => (await client.read()).map(prompt => prompt.id);
  assert.deepEqual((await ids(a)).sort(), ['one', 'three', 'two']);
  await a.preferences.decline('one', '1.2.3');
  assert.deepEqual((await ids(b)).sort(), ['three', 'two']);
  await b.preferences.decline('two', '1.2.3');
  assert.deepEqual(await ids(a), ['three']);
  await a.preferences.decline('three', '1.2.3');
  assert.deepEqual(JSON.parse(fs.readFileSync(prefFile(), 'utf8')), { one: '1.2.3', two: '1.2.3', three: '1.2.3' });
  assert.deepEqual(await ids(b), []);
});

// Unit with real HTTP and disk. Both requests start with the same cached file
// while the real settings lock is held. They must serialize their disk merges.
test('overlapping Desktop refusals wait for the settings lock and preserve both decisions', async t => {
  const { prefFile, open } = await openPromptClients(t, { promptIds: ['one', 'two', 'three'] });
  const a = open();
  const b = open();
  await a.preferences.decline('one', '1.2.3');
  assert.equal(a.preferences.isDeclined('one', '1.2.3'), true);
  assert.equal(b.preferences.isDeclined('one', '1.2.3'), true);
  assert.equal((await b.read()).length, 2);

  let writes;
  await withCrossProcessLock(prefFile() + '.lock', { label: 'fixture' }, async lock => {
    assert.equal(lock.held, true);
    const aStarted = Promise.withResolvers();
    const bStarted = Promise.withResolvers();
    writes = Promise.all([
      a.preferences.decline('two', '1.2.3', aStarted.resolve),
      b.preferences.decline('three', '1.2.3', bStarted.resolve),
    ]);
    await Promise.all([aStarted.promise, bStarted.promise]);
    assert.deepEqual(JSON.parse(fs.readFileSync(prefFile(), 'utf8')), { one: '1.2.3' });
  });
  await writes;
  assert.deepEqual(JSON.parse(fs.readFileSync(prefFile(), 'utf8')), { one: '1.2.3', two: '1.2.3', three: '1.2.3' });
  assert.deepEqual(await a.read(), []);
});

function seedPromptRefusals(file, count) {
  const records = Object.fromEntries(Array.from({ length: count }, (_, index) =>
    [`plugin-${String(index).padStart(4, '0')}`, '1.2.3']));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(records, null, 2));
  return records;
}

// Unit with real HTTP and disk. The first commit crosses the default inspection
// limit. The second must reread and merge the larger file inside the lock.
test('prompt refusals can commit twice across the 64 KiB boundary', async t => {
  const { prefFile, open } = await openPromptClients(t, { promptIds: ['plugin-0000', 'one', 'two'] });
  const history = seedPromptRefusals(prefFile(), 2520);
  const defaultLimit = 64 * 1024;
  assert.ok(fs.statSync(prefFile()).size < defaultLimit);
  const writer = open();
  const reader = open();
  assert.deepEqual((await reader.read()).map(prompt => prompt.id), ['one', 'two']);

  await writer.preferences.decline('one', '1.2.3');
  assert.ok(fs.statSync(prefFile()).size > defaultLimit);
  await writer.preferences.decline('two', '1.2.3');
  assert.deepEqual(JSON.parse(fs.readFileSync(prefFile(), 'utf8')), { ...history, one: '1.2.3', two: '1.2.3' });
  assert.deepEqual(await reader.read(), []);
});

// Unit with real HTTP and disk. A larger legacy file remains visible to both
// readers, survives a normal commit, and keeps its bytes if the write exceeds its budget.
test('prompt refusals preserve and extend a legacy file above the default byte limit', async t => {
  const { prefFile, open } = await openPromptClients(t, { promptIds: ['plugin-7999', 'one'] });
  const history = seedPromptRefusals(prefFile(), 8000);
  assert.ok(fs.statSync(prefFile()).size > 64 * 1024);
  const writer = open();
  const reader = open();
  assert.equal(writer.preferences.isDeclined('plugin-7999', '1.2.3'), true);
  assert.deepEqual((await reader.read()).map(prompt => prompt.id), ['one']);

  await writer.preferences.decline('one', '1.2.3');
  const saved = fs.readFileSync(prefFile());
  assert.deepEqual(JSON.parse(saved.toString('utf8')), { ...history, one: '1.2.3' });
  await assert.rejects(writer.preferences.decline('oversized', 'x'.repeat(64 * 1024)), /byte limit/);
  assert.deepEqual(fs.readFileSync(prefFile()), saved);
  assert.deepEqual(await reader.read(), []);
});

test('Host picker projection and the desktop route guard read the same owner model publication', async t => {
  let hostStore;
  const fx = createFixture(t, { readPublishedModels: id => hostStore.read(id) });
  const ownerDir = ownerScopedPath(fx.profileDir, getActiveDataOwnerPushStamp().dataOwnerId, 'ghost-published-models');
  const log = { info() {}, warn() {} };
  hostStore = createGhostKvStore({ getRootDir: () => ownerDir, log });
  const windowStore = createGhostKvStore({ getRootDir: () => ownerScopedUserDataPath('ghost-published-models'), log });
  assert.equal(ownerDir, ownerScopedUserDataPath('ghost-published-models'));
  windowStore.write('helper', { models: [{ id: 'owner-model', name: 'Owner model', target: { type: 'route' } }] });
  const reply = await fx.invoke('ghosts:models:list');
  assert.equal(reply.status, 200);
  const published = publishedRouteModelsForGhost(fx.ghost, id => windowStore.read(id));
  assert.deepEqual(published.map(model => model.id), ['owner-model']);
  assert.deepEqual(reply.body.result.map(model => model.id), published.map(model => model.id));
});

test('mirrors and composer-list enforce trustedNativeClient and perform zero disk writes while profile-held', async (t) => {
  const fx = createFixture(t);

  // Place legacy oneshot pins in ghost-cindy-prefs.json that readPluginTaskConfig() would migrate on write-capable paths.
  const legacyFile = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacyRaw = JSON.stringify({ overrides: { helper: 'cat:openai:codex:gpt-5' } });
  fs.writeFileSync(legacyFile, legacyRaw);
  const errandFile = ownerScopedUserDataPath('ghost-errand-prefs.json');

  // Untrusted caller is refused.
  await assert.rejects(
    fx.hostService('/api/ghosts/mirrors', {}, { caller: 'web:cookie', trustedNativeClient: false }),
    (err) => err?.code === 'PERMISSION_DENIED',
  );
  await assert.rejects(
    fx.hostService('/api/ghosts/composer-list', {}, { caller: 'web:cookie', trustedNativeClient: false }),
    (err) => err?.code === 'PERMISSION_DENIED',
  );

  // Enter profileHold: reads succeed AND never migrate or touch shared files on disk.
  fx.setHeld(true);
  const mirrorsRes = await fx.hostService('/api/ghosts/mirrors', {}, { caller: 'local-api:t', trustedNativeClient: true });
  assert.equal(mirrorsRes.status, 200);
  assert.equal(mirrorsRes.body.errandPrefs.auxiliaryModelLabel, 'Aux Mini');
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyRaw, 'held mirror read must not migrate legacy pins');
  assert.equal(fs.existsSync(errandFile), false, 'held mirror read must not create ghost-errand-prefs.json');

  const composerRes = await fx.hostService(
    '/api/ghosts/composer-list',
    { workingDir: '/tmp/work' },
    { caller: 'local-api:t', trustedNativeClient: true },
  );
  assert.equal(composerRes.status, 200);
  assert.equal(composerRes.body[0].manifest.id, 'helper');

  // Every write channel fails closed while held without writing disk.
  for (const [channel, args] of [
    ['ghosts:mark-used', ['helper']],
    ['ghosts:clear-unread', ['helper']],
    ['ghosts:workdir-prefs:set', ['/tmp/demo', 'helper', true]],
    ['ghosts:errand-prefs:set', ['helper', { permissionMode: 'auto' }]],
    ['ghosts:file-opener:set', ['helper', false]],
    ['ghosts:activate-browser', ['helper']],
    ['ghosts:reload', ['helper']],
    ['ghosts:session-focused', ['sess-1']],
  ]) {
    const res = await fx.invoke(channel, args);
    assert.equal(res.body.ok, false, `${channel} must fail while held`);
    assert.equal(res.body.error.code, 'PRECONDITION_FAILED', `${channel} error code while held`);
  }
  assert.equal(fs.existsSync(errandFile), false);
});

test('errand-prefs:set aborts with zero disk write if profileHold or owner switch happens during async validation', async (t) => {
  const fx = createFixture(t);
  const errandFile = ownerScopedUserDataPath('ghost-errand-prefs.json');

  // Case 1: profileHold activates mid-validation.
  let releaseHoldValidation;
  let markHoldEntered;
  const holdEntered = new Promise((resolve) => {
    markHoldEntered = resolve;
  });
  fx.setValidateTaskConfig(
    () => new Promise((resolve) => {
      releaseHoldValidation = resolve;
      markHoldEntered();
    }),
  );
  const pendingHold = fx.invoke('ghosts:errand-prefs:set', ['helper', { agentKind: 'codex', model: 'gpt-5', providerId: 'openai' }]);
  await holdEntered;
  fx.setHeld(true);
  releaseHoldValidation();
  const holdResult = await pendingHold;
  assert.equal(holdResult.body.ok, false);
  assert.equal(holdResult.body.error.code, 'PRECONDITION_FAILED');
  assert.equal(fs.existsSync(errandFile), false);

  fx.setHeld(false);
  // A different account and a new generation of the same account both invalidate the request.
  for (const nextOwner of ['owner-a', 'owner-b']) {
    let releaseSwitchValidation;
    let markSwitchEntered;
    const switchEntered = new Promise((resolve) => {
      markSwitchEntered = resolve;
    });
    fx.setValidateTaskConfig(
      () => new Promise((resolve) => {
        releaseSwitchValidation = resolve;
        markSwitchEntered();
      }),
    );
    const pendingSwitch = fx.invoke('ghosts:errand-prefs:set', ['helper', { agentKind: 'codex', model: 'gpt-5', providerId: 'openai' }]);
    await switchEntered;
    fx.switchOwner(nextOwner);
    releaseSwitchValidation();
    const switchResult = await pendingSwitch;
    assert.equal(switchResult.status, 409);
    assert.equal(switchResult.body.error.code, 'owner_scope_changed');
    assert.equal(fs.existsSync(errandFile), false);
    assert.equal(fs.existsSync(ownerScopedUserDataPath('ghost-errand-prefs.json')), false);
    assert.deepEqual(fx.pushes, []);
  }
});

test('ghosts:card:report-height validates params and ghosts:session-focused forwards focus transitions', async (t) => {
  const fx = createFixture(t);

  // Invalid blank callId or non-number height is rejected with INVALID_PARAMS.
  const badCallId = await fx.invoke('ghosts:card:report-height', ['', 240]);
  assert.equal(badCallId.body.ok, false);
  assert.equal(badCallId.body.error.code, 'INVALID_PARAMS');
  const badHeight = await fx.invoke('ghosts:card:report-height', ['call-1', '240']);
  assert.equal(badHeight.body.ok, false);
  assert.equal(badHeight.body.error.code, 'INVALID_PARAMS');

  // Valid height report succeeds (missing DB row is swallowed per Desktop contract).
  const okHeight = await fx.invoke('ghosts:card:report-height', ['call-1', 240]);
  assert.equal(okHeight.status, 200);
  assert.deepEqual(okHeight.body.result, { ok: true });

  // Session focus accepts string or null and does not emit result_mismatch.
  const focusRes = await fx.invoke('ghosts:session-focused', ['sess-focus-1']);
  assert.equal(focusRes.status, 200);
  const clearFocusRes = await fx.invoke('ghosts:session-focused', [null]);
  assert.equal(clearFocusRes.status, 200);

  // Held profile refuses card:report-height cleanly.
  fx.setHeld(true);
  const heldHeight = await fx.invoke('ghosts:card:report-height', ['call-1', 240]);
  assert.equal(heldHeight.body.ok, false);
  assert.equal(heldHeight.body.error.code, 'PRECONDITION_FAILED');

  assert.deepEqual(
    fx.routeLogs.filter((entry) => entry.outcome === 'result_mismatch'),
    [],
  );
});

function installFocusSessionReader(t) {
  const client = {
    drizzle: {
      select: () => ({ from: () => ({ where: () => ({ limit: () => [{ orcaRole: null }] }) }) }),
    },
  };
  setCurrentDbClient(client, 'owner-a');
  t.after(() => clearCurrentDbClient(client));
}

test('session focus can retry discovery for the same session without double dispatch', async (t) => {
  let discoveries = 0;
  const fx = createFixture(t, {
    prepareSessionPublish: () => {
      discoveries += 1;
      if (discoveries === 1) throw new Error('temporary discovery failure');
    },
  });
  installFocusSessionReader(t);

  assert.equal((await fx.invoke('ghosts:session-focused', ['session-a'])).status, 200);
  await flushFocus();
  assert.equal(discoveries, 1);
  assert.deepEqual(fx.publishedEvents, []);

  assert.equal((await fx.invoke('ghosts:session-focused', ['session-a'])).status, 200);
  await flushFocus();
  assert.equal((await fx.invoke('ghosts:session-focused', ['session-a'])).status, 200);
  await flushFocus();
  assert.equal(discoveries, 2);
  assert.deepEqual(fx.publishedEvents, [
    { group: 'session', name: 'did-session-switched', payload: { sessionId: 'session-a', workdir: '/work/session-a' } },
  ]);
});

test('session focus queued before a profile hold cannot publish after resume', async (t) => {
  const discovery = Promise.withResolvers();
  let discoveries = 0;
  const fx = createFixture(t, {
    prepareSessionPublish: () => {
      discoveries += 1;
      return discoveries === 1 ? discovery.promise : undefined;
    },
  });
  installFocusSessionReader(t);

  assert.equal((await fx.invoke('ghosts:session-focused', ['session-a'])).status, 200);
  await flushFocus();
  assert.equal(discoveries, 1);
  fx.setHeld(true);
  const held = await fx.invoke('ghosts:session-focused', ['session-b']);
  assert.equal(held.body.error.code, 'PRECONDITION_FAILED');
  fx.setHeld(false);
  discovery.resolve();
  await flushFocus();
  assert.deepEqual(fx.publishedEvents, []);

  assert.equal((await fx.invoke('ghosts:session-focused', ['session-a'])).status, 200);
  await flushFocus();
  assert.deepEqual(fx.publishedEvents, [
    { group: 'session', name: 'did-session-switched', payload: { sessionId: 'session-a', workdir: '/work/session-a' } },
  ]);
});

test('setup-status counts connection metadata only and never reads token tails', async (t) => {
  // 生产入口:createHostIpcRoute + ghosts 族 IPC + createHostGhostsIpcService。
  // 清单声明了一条连接;判定只需"配了几条"。旧实现走 connections.list().length,
  // 在 held 状态下会为缺尾码的旧记录解密主凭证并回写保管库。
  const fx = createFixture(t, {
    manifest: {
      network: {
        hosts: ['gitlab.example.com'],
        connections: [{ key: 'gitlab', label: 'GitLab' }],
      },
    },
  });
  fx.setHeld(true);
  const res = await fx.invoke('ghosts:setup-status', ['helper']);
  assert.equal(res.status, 200);
  assert.deepEqual(fx.connectionCounts(), [{ id: 'helper', key: 'gitlab' }]);
  assert.equal(fx.connectionListCalls(), 0, 'setup-status must not list connections');
  assert.equal(res.body.result.ready, true);
  assert.deepEqual(
    fx.routeLogs.filter((entry) => entry.outcome === 'result_mismatch'),
    [],
  );
});

// Host runs plugin tasks on this computer, so it cannot revalidate a new remote catalog.
// The saved route itself stays editable: only the computer and complete model choice are fixed.
const savedRemoteModel = {
  agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high', fastMode: false,
  agentDeviceId: 'device-b',
};
const readStoredErrandConfig = () => Object.values(
  JSON.parse(fs.readFileSync(ownerScopedUserDataPath('ghost-errand-prefs.json'), 'utf8')).errand,
)[0];

test('errand-prefs:set keeps a saved remote model when only other preferences change', async (t) => {
  const fx = createFixture(t);
  // Seed the saved route through the same write path (the fixture validator accepts it).
  assert.equal((await fx.invoke('ghosts:errand-prefs:set', ['helper', savedRemoteModel])).status, 200);
  assert.equal(readStoredErrandConfig().agentDeviceId, 'device-b');

  fx.setValidateTaskConfig((config, previous) => {
    if (config.agentDeviceId) assertSavedRemotePluginTaskRouteUnchanged(previous, config);
  });
  const updated = await fx.invoke('ghosts:errand-prefs:set', [
    'helper', { ...savedRemoteModel, permissionMode: 'auto' },
  ]);
  assert.equal(updated.body.ok, true);
  assert.deepEqual(updated.body.result.config, { ...savedRemoteModel, permissionMode: 'auto' });
  assert.deepEqual(readStoredErrandConfig(), { ...savedRemoteModel, permissionMode: 'auto' });
});

test('errand-prefs:set refuses a new or changed remote choice without dropping its location', async (t) => {
  const fx = createFixture(t);
  assert.equal((await fx.invoke('ghosts:errand-prefs:set', ['helper', savedRemoteModel])).status, 200);
  fx.setValidateTaskConfig((config, previous) => {
    if (config.agentDeviceId) assertSavedRemotePluginTaskRouteUnchanged(previous, config);
  });

  for (const changed of [
    { ...savedRemoteModel, model: 'gpt-5-mini' },
    { ...savedRemoteModel, effort: 'low' },
    { ...savedRemoteModel, agentDeviceId: 'device-c' },
  ]) {
    const result = await fx.invoke('ghosts:errand-prefs:set', ['helper', changed]);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.error.code, 'INVALID_PARAMS');
    assert.match(result.body.error.message, /远程运行位置校验暂不可用/);
    assert.deepEqual(readStoredErrandConfig(), savedRemoteModel, 'a refused remote change must not rewrite the saved route');
  }

  // A remote choice on a plugin with nothing saved yet is rejected the same way.
  fx.setValidateTaskConfig(async () => {});
  const cleared = await fx.invoke('ghosts:errand-prefs:set', ['helper', null]);
  assert.equal(cleared.body.ok, true);
  fx.setValidateTaskConfig((config, previous) => {
    if (config.agentDeviceId) assertSavedRemotePluginTaskRouteUnchanged(previous, config);
  });
  const freshRemote = await fx.invoke('ghosts:errand-prefs:set', ['helper', savedRemoteModel]);
  assert.equal(freshRemote.body.ok, false);
  assert.equal(freshRemote.body.error.code, 'INVALID_PARAMS');
});

test('activate-browser stays refused across a full same-account hold->resume cycle', async (t) => {
  const fx = createFixture(t);
  let releaseActivate;
  let markEntered;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  let published = 0;
  fx.setBrowserActivate(async (_id, assertAdmission) => {
    markEntered();
    await new Promise((resolve) => { releaseActivate = resolve; });
    assertAdmission?.();
    published += 1;
    return true;
  });

  const pending = fx.invoke('ghosts:activate-browser', ['helper']);
  await entered;
  // Same account pauses and resumes completely before the stale request continues.
  fx.setHeld(true);
  fx.setHeld(false);
  releaseActivate();
  const res = await pending;
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'PRECONDITION_FAILED');
  assert.equal(published, 0);
});

// A disconnected renderer may get no HTTP reply, but the production route must
// still settle as ABORTED and leave the owner's preferences and pushes untouched.
test('errand write cancellation during validation leaves no settings file or push', async t => {
  const fx = createFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fx.setValidateTaskConfig(async () => { entered.resolve(); await release.promise; });
  const abort = new AbortController();
  const pending = fx.invoke('ghosts:errand-prefs:set', ['helper', { agentKind: 'codex', model: 'gpt-5', providerId: 'openai' }], abort.signal);
  await entered.promise;
  abort.abort();
  release.resolve();
  const reply = await pending;
  assert.equal(reply.status, 499);
  assert.equal(reply.body.error.code, 'ABORTED');
  assert.equal(fs.existsSync(ownerScopedUserDataPath('ghost-errand-prefs.json')), false);
  assert.deepEqual(fx.pushes, []);
});

// Actual SQLite (including the trigger) detects any deferred statement that
// runs past the request boundary. The fixture invokes the production IPC route.
test('card height SQL executes with its original owner and profile admission', async t => {
  for (const change of ['hold', 'owner', 'database']) {
    const fx = createFixture(t);
    const sqlite = new Database(':memory:');
    const orm = drizzle(sqlite);
    const client = createDbClientForHandle({ db: sqlite, drizzle: orm });
    setCurrentDbClient(client, 'owner-a');
    try {
      let moved = 0;
      sqlite.exec("CREATE TABLE ghost_cards(call_id TEXT PRIMARY KEY, height INTEGER); INSERT INTO ghost_cards VALUES('known',160); CREATE TABLE audit(moved INTEGER);");
      sqlite.function('boundary_moved', () => moved);
      sqlite.exec('CREATE TRIGGER trace BEFORE UPDATE ON ghost_cards BEGIN INSERT INTO audit VALUES(boundary_moved()); END');
      if (change === 'database') {
        // Reinstalling even the same client changes the authoritative DB epoch.
        const original = client.drizzle;
        Object.defineProperty(client, 'drizzle', {
          get() {
            setCurrentDbClient(client, 'owner-a');
            return original;
          },
        });
      }
      const pending = fx.invoke('ghosts:card:report-height', ['known', 241]);
      moved = 1;
      if (change === 'hold') fx.setHeld(true);
      if (change === 'owner') fx.switchOwner('owner-b');
      const reply = await pending;
      if (change === 'database') {
        assert.equal(reply.status, 409);
        assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
        assert.equal(sqlite.prepare('SELECT height FROM ghost_cards').pluck().get(), 160);
        assert.deepEqual(sqlite.prepare('SELECT moved FROM audit').pluck().all(), []);
      } else {
        assert.equal(reply.status, change === 'owner' ? 409 : 200);
        if (change === 'owner') assert.equal(reply.body.error.code, 'owner_scope_changed');
        assert.equal(sqlite.prepare('SELECT height FROM ghost_cards').pluck().get(), 241);
        assert.deepEqual(sqlite.prepare('SELECT moved FROM audit').pluck().all(), [0]);
      }
    } finally {
      clearCurrentDbClient(client);
      sqlite.close();
    }
  }
});

test('ghosts:file-opener:resolve-preview validates local files, honors user toggle, and excludes cache roots', async (t) => {
  const fx = createFixture(t, {
    approvedFileOpenerView: 'viewer',
    manifest: {
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
      fileOpener: { extensions: ['.pdf'], view: 'viewer' },
      mcpApps: {
        ui: { resources: [{ uri: 'ui://helper/viewer', file: 'viewer.html' }], tools: {} },
        host: { views: [{ id: 'viewer', title: 'PDF Viewer', resourceUri: 'ui://helper/viewer', scope: 'task' }] },
      },
    },
  });
  const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-file-opener-doc-'));
  t.after(() => fs.rmSync(docDir, { recursive: true, force: true }));
  const localPdf = path.join(docDir, 'report.pdf');
  fs.writeFileSync(localPdf, '%PDF-1.4\n');
  const realLocalPdf = fs.realpathSync(localPdf);

  // 1. Authorized local file with task session returns resolved realpath + owner stamp + candidate.
  const ok = await fx.invoke('ghosts:file-opener:resolve-preview', [localPdf, { hasSessionId: true }]);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result.filePath, realLocalPdf);
  assert.deepEqual(ok.body.result.ownerStamp, getActiveDataOwnerPushStamp());
  assert.equal(ok.body.result.candidates.length, 1);
  assert.equal(ok.body.result.candidates[0].instanceId, 'helper');
  assert.equal(ok.body.result.candidates[0].viewId, 'viewer');
  assert.equal(ok.body.result.candidates[0].scope, 'task');

  // 2. Without a reachable task session, task-scoped view returns null.
  const noSession = await fx.invoke('ghosts:file-opener:resolve-preview', [localPdf, { hasSessionId: false }]);
  assert.equal(noSession.status, 200);
  assert.equal(noSession.body.result, null);

  // 3. Managed remote-file-cache copies are rejected.
  const cacheDir = path.join(fx.profileDir, 'remote-file-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachedPdf = path.join(cacheDir, 'remote.pdf');
  fs.writeFileSync(cachedPdf, '%PDF-1.4\n');
  const cachedRes = await fx.invoke('ghosts:file-opener:resolve-preview', [cachedPdf, { hasSessionId: true }]);
  assert.equal(cachedRes.status, 200);
  assert.equal(cachedRes.body.result, null);

  // 4. Toggling off fileOpener immediately broadcasts revocation and causes resolve-preview to return null.
  const off = await fx.invoke('ghosts:file-opener:set', ['helper', false]);
  assert.equal(off.status, 200);
  assert.ok(
    fx.pushes.some(
      (p) =>
        p.channel === 'ghosts:file-opener-changed' &&
        p.payload.instanceId === 'helper' &&
        p.payload.enabled === false &&
        typeof p.payload.revision === 'number' &&
        p.payload.revision > 0,
    ),
  );
  const afterOff = await fx.invoke('ghosts:file-opener:resolve-preview', [localPdf, { hasSessionId: true }]);
  assert.equal(afterOff.status, 200);
  assert.equal(afterOff.body.result, null);
});
