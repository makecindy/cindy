import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/sqlite-core';

import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcFingerprint,
  hostIpcPath,
  HOST_IPC_FAMILIES,
} from '@cindy/maker-shared/host-ipc-registry';
import { BUILTIN_TEMPLATES, Scheduler } from '@cindy/maker-scheduler';
import { scheduleUnsupportedDetail } from '@cindy/maker-shared/schedule-errors';
import { createMainI18n } from '../../../desktop/src/main/i18n.ts';
import { createScheduleOperations, subscribeSchedulerEvents } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.ts';
import { captureScheduledOwnerGuard } from '../../../desktop/src/main/maker-ipc/scheduledSessionBootstrap.ts';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.ts';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { registerOfficialBoundTasks, registerScheduledOfficial } from '../../../desktop/src/main/hook-control/taskCards.ts';
import { saveGroupRunDelivery } from '../../../desktop/src/main/scheduler-host/cindyGroupDeliveryStore.ts';
import { deliveryFingerprint, readScheduleGrant, saveRunDelivery, writeScheduleGrant } from '../../../desktop/src/main/scheduler-host/feishuDeliveryStore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles, botSessionLinks, imBindings, sessions,
  messages,
  schedules,
  scheduleRuns,
  scheduleSessionLatestRuns,
} from '../../../desktop/src/main/localDb/schema.ts';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { makerScheduleIpcBindings } from './maker-schedule.ts';
import { runWithScheduleSignal } from '../agent/scheduler-call-context.ts';
import { createHostScheduler } from '../agent/scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from '../agent/working-directory.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const MAKER_SCHEDULE_IPC = HOST_IPC_FAMILIES['maker-schedule'];
const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch5a-test-token';
const OWNER = 'owner-batch5a';

function createTableFromSchema(sqlite, table) {
  const columns = Object.values(getTableColumns(table))
    .map(column => '"' + column.name + '" ' + column.getSQLType()).join(',');
  sqlite.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns + ')');
}

function fingerprint(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) {
        hash.update(path.relative(dir, full));
        hash.update(fs.readFileSync(full));
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

async function createBatch5aHarness(t, runPrecheck) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5a-'));
  const sqlite = new Database(path.join(profileDir, 'scheduler.db'));
  for (const table of [sessions, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) createTableFromSchema(sqlite, table);
  const db = drizzle(sqlite);
  const dbClient = createDbClientForHandle({ db: sqlite, drizzle: db });

  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  setCurrentDbClient(dbClient, OWNER);
  t.after(() => {
    clearCurrentDbClient(dbClient);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const hub = createEventHub();
  const storage = new DrizzleScheduleStorage(() => db, () => {});
  const fires = [];
  const scheduler = new Scheduler({
    storage,
    runner: {
      async fire(schedule, ctx) {
        fires.push({ scheduleId: schedule.id, runId: ctx.runId });
        if (schedule.preRunHook && runPrecheck) return runPrecheck();
        return { sessionId: 'sess-' + schedule.id, resultText: 'done' };
      },
    },
    generateId: (() => {
      let next = 0;
      return () => 'id-' + (++next);
    })(),
    instanceId: 'scheduler-batch5a',
  });

  const publish = event => hub.publish({
    type: 'schedule_event',
    event,
    ownerStamp: getActiveDataOwnerPushStamp(),
  });
  subscribeSchedulerEvents(scheduler, publish);
  const operations = createScheduleOperations({
    withScheduler: async operation => operation({ scheduler, storage, broadcast: publish }),
    isRemoteInvoke: () => false,
    captureRequestGuard: captureScheduledOwnerGuard,
    hookPathDeps: {},
    broadcast: publish,
    warn: () => {},
  });

  let held = false;
  let boundaryPending = false;
  let routeOwner = getActiveDataOwnerPushStamp();
  let view = { ...routeOwner, canEnterApp: true };
  let ownerCurrentOverride = null;
  let refreshes = 0;
  let currentOperations = operations;
  const isOwnerCurrent = ingress => {
    if (ownerCurrentOverride !== null) return ownerCurrentOverride;
    return ingress.dataOwnerId === routeOwner.dataOwnerId
      && ingress.ownerGeneration === routeOwner.ownerGeneration;
  };
  const assertWritable = () => {
    if (held) {
      throw Object.assign(
        new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile'),
        { code: 'PRECONDITION_FAILED' },
      );
    }
  };
  const bindings = makerScheduleIpcBindings({
    assertWritable,
    isOwnerCurrent,
    isOwnerBoundaryPending: () => boundaryPending,
    getScheduleOperations: () => currentOperations,
  });
  const logs = [];
  const route = createHostIpcRoute({
    instanceId: 'host-batch5a',
    entries: MAKER_SCHEDULE_IPC,
    bindings,
    readOwnerStamp: () => routeOwner,
    isOwnerBoundaryPending: () => boundaryPending,
    assertWritable,
    log: event => logs.push(event),
  });

  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch5a',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    events: hub,
    getAuthState: () => ({ ...routeOwner, canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const proxyFetch = (url, init) => {
    if (new URL(String(url)).pathname === '/api/auth/state') {
      refreshes += 1;
      return Promise.resolve(new Response(JSON.stringify({ ...routeOwner, canEnterApp: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    }
    return fetch(url, init);
  };
  const proxy = createHostIpcProxy({
    baseUrl,
    token: TOKEN,
    instanceId: 'host-batch5a',
    fetch: proxyFetch,
    readOwner: () => view,
    applyAuthState: state => { view = state; },
  });

  return {
    profileDir,
    sqlite,
    scheduler,
    hub,
    fires,
    baseUrl,
    invoke: (channel, ...args) => proxy.invoke(findHostIpcEntry(channel, MAKER_SCHEDULE_IPC), args),
    invokeRaw: async (channel, args, owner = routeOwner) => {
      const entry = findHostIpcEntry(channel, MAKER_SCHEDULE_IPC);
      const response = await fetch(baseUrl + '/api/ipc/' + encodeURIComponent(entry.channel), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + TOKEN,
          [HOST_INSTANCE_HEADER]: 'host-batch5a',
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        },
        body: JSON.stringify({ args, owner }),
      });
      return { status: response.status, body: await response.json() };
    },
    setHeld: value => { held = value; },
    setBoundaryPending: value => { boundaryPending = value; },
    setOwnerCurrent: value => { ownerCurrentOverride = value ? null : false; },
    bumpOwner: () => {
      routeOwner = { ...routeOwner, ownerGeneration: routeOwner.ownerGeneration + 1 };
      view = { ...view, ...routeOwner };
    },
    wrapOperations: wrapper => { currentOperations = wrapper(operations); },
    getRefreshCount: () => refreshes,
    assertNoResultMismatch: () => {
      const mismatches = logs.filter(entry => entry.outcome === 'result_mismatch');
      assert.deepEqual(mismatches, [], 'Unexpected result_mismatch: ' + JSON.stringify(mismatches));
    },
  };
}

async function createProductionSchedulerHarness(t, groupPorts = {}, startDeps = {}) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5a-prod-'));
  const sqlite = new Database(path.join(profileDir, 'scheduler.db'));
  for (const table of [sessions, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) createTableFromSchema(sqlite, table);
  let holdOnSelect = false;
  let selectArmed = false;
  let abortOnSelect = null;
  let holdNow = false;
  let queueFlipAt = Number.POSITIVE_INFINITY;
  let holdOnWriteArmed = 0;
  const preparedSql = [];
  const publishedEvents = [];
  const eventWaiters = new Set();
  const observedSqlite = new Proxy(sqlite, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop !== 'prepare') return value.bind(target);
      return (...args) => {
        const sql = String(args[0]);
        preparedSql.push(sql);
        const keyword = sql.trimStart().toLowerCase();
        if (selectArmed && keyword.startsWith('select')) {
          selectArmed = false;
          holdOnSelect = true;
        }
        if (abortOnSelect && keyword.startsWith('select')) {
          const controller = abortOnSelect;
          abortOnSelect = null;
          controller.abort();
        }
        if (holdOnWriteArmed > 0 && /^(insert|update|delete)/.test(keyword)) {
          holdOnWriteArmed -= 1;
          if (holdOnWriteArmed === 0) holdNow = true;
        }
        return value.apply(target, args);
      };
    },
  });
  let selectGate = null;
  const baseClient = createDbClientForHandle({ db: observedSqlite, drizzle: drizzle(sqlite) });
  const gateSelect = realDrizzle => new Proxy(realDrizzle, {
    get(target, prop, receiver) {
      if (prop !== 'select') return Reflect.get(target, prop, receiver);
      return (...args) => {
        const query = target.select(...args);
        const fields = args[0];
        const isIdSnapshot = !!fields && typeof fields === 'object' && !Array.isArray(fields)
          && Object.keys(fields).length === 1 && Object.hasOwn(fields, 'id');
        return new Proxy(query, {
          get(target, key, receiver) {
            if (key === 'from') {
              return (...fromArgs) => {
                const built = Reflect.get(target, key, receiver).apply(target, fromArgs);
                const gate = selectGate;
                if (!isIdSnapshot || !gate || !gate.armed) return built;
                gate.armed = false;
                return {
                  then(resolve, reject) {
                    const executed = Promise.resolve(built).then(rows => {
                      gate.started();
                      return rows;
                    });
                    return gate.release.then(() => executed).then(resolve, reject);
                  },
                };
              };
            }
            const value = Reflect.get(target, key, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
    },
  });
  let gatedDrizzle = null;
  const dbClient = new Proxy(baseClient, {
    get(target, prop, receiver) {
      if (prop === 'drizzle') return gatedDrizzle ??= gateSelect(target.drizzle);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  setCurrentDbClient(dbClient, OWNER);
  let holdCalls = 0;
  let holdFrom = Number.POSITIVE_INFINITY;
  const unusable = () => { throw new Error('This fixture does not run an Agent'); };
  const workingDirectory = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [],
    listActiveSessions: () => [],
    isProfileHeld: () => holdNow || holdOnSelect,
    restoreManagedWorktree: async () => 'ready',
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });
  const runtime = createHostScheduler({
    ...groupPorts,
    readyWaitMs: 50,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    profileHold: () => {
      holdCalls += 1;
      const held = holdNow || holdOnSelect || holdCalls >= holdFrom;
      if (!held && holdCalls === queueFlipAt) {
        queueFlipAt = Number.POSITIVE_INFINITY;
        queueMicrotask(() => { holdNow = true; });
      }
      return held ? 'held-by-test' : null;
    },
    listProviders: async () => [],
    agents: () => [],
    bootstrapSession: unusable,
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish: unusable },
    schedulerQueue: () => ({ isSessionBusy: () => false, hasQueuedPrompt: () => false, enqueuePrompt: unusable }),
    logger: {},
    scriptBroker: {},
    publish: event => {
      publishedEvents.push(event);
      for (const notify of eventWaiters) notify(event);
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    createMessage: unusable,
    rewindPersistedUserMessageAfterClear: unusable,
    touchUserSendInDb: () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => {},
    agentHandoffPending: { peek: () => false, consume: () => {} },
    getManagedWorktreeReadinessForSession: async (_id, dir) => (fs.existsSync(dir) ? 'ready' : 'retry'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
  });
  await runtime.start({ maker: {}, getDb: () => dbClient.drizzle, ...startDeps });
  t.after(async () => {
    await runtime.stop();
    clearCurrentDbClient(dbClient);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  return {
    runtime,
    sqlite,
    profileDir,
    restart: async () => {
      await runtime.stop();
      await runtime.start({ maker: {}, getDb: () => dbClient.drizzle, ...startDeps });
    },
    clearDbSnapshot: () => clearCurrentDbClient(dbClient),
    reinstallDbSnapshot: () => setCurrentDbClient(dbClient, OWNER),
    flipHoldAtCall: n => {
      holdOnSelect = false; holdNow = false; selectArmed = false; holdCalls = 0; holdFrom = n;
    },
    armMicrotaskHoldAtCall: n => {
      holdOnSelect = false; holdNow = false; selectArmed = false;
      holdCalls = 0; holdFrom = Number.POSITIVE_INFINITY; queueFlipAt = n;
    },
    setHeld: value => {
      holdOnSelect = false; selectArmed = false; holdCalls = 0;
      holdFrom = Number.POSITIVE_INFINITY; holdNow = value;
    },
    preparedSql: () => [...preparedSql],
    clearPreparedSql: () => { preparedSql.length = 0; },
    events: () => [...publishedEvents],
    nextEvent: matches => new Promise(resolve => {
      const notify = event => {
        if (!matches(event)) return;
        eventWaiters.delete(notify);
        resolve(event);
      };
      eventWaiters.add(notify);
    }),
    clearEvents: () => { publishedEvents.length = 0; },
    armHoldOnNextSelect: () => { holdOnSelect = false; selectArmed = true; holdCalls = 0; holdFrom = Number.POSITIVE_INFINITY; },
    armHoldOnNextWrite: () => {
      holdOnSelect = false; holdNow = false; selectArmed = false;
      holdCalls = 0; holdFrom = Number.POSITIVE_INFINITY; holdOnWriteArmed = 1;
    },
    armHoldOnWriteNumber: n => {
      holdOnSelect = false; holdNow = false; selectArmed = false;
      holdCalls = 0; holdFrom = Number.POSITIVE_INFINITY; holdOnWriteArmed = n;
    },
    armAbortOnNextSelect: controller => { abortOnSelect = controller; },
    armOrphanSnapshotGate: () => {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      selectGate = { armed: true, started: started.resolve, release: release.promise };
      return { started: started.promise, release: release.resolve };
    },
    countSchedules: () => sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get().n,
  };
}

const CREATE_INPUT = {
  name: 'Nightly report',
  prompt: 'Summarize the changes',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'UTC',
  recurring: true,
  manual: true,
  agentKind: 'claude-code',
  workspaceKind: 'project',
  useWorktree: false,
  notify: { desktop: true, feishu: false },
};

test('Host window owns group delivery consent; remote or edited content requires confirmation', { timeout: TEST_TIMEOUT_MS }, async t => {
  const groupId = '20000000-0000-4000-8000-000000000100';
  const groupDelivery = { groupId, sender: 'assistant' };
  const local = { actorId: 'buddy-local', botId: 'local', actorKind: 'bot', status: 'active', isOwned: true, name: 'Local' };
  const remote = { ...local, actorId: 'buddy-remote', botId: 'remote', name: 'Remote' };
  let beforeLookup;
  const service = {
    canPostAsGroupBuddy: actorId => actorId === local.actorId,
    resolveGroupActorTarget: async input => {
      beforeLookup?.();
      return { ok: true, ...input, actorId: 'assistant-1', actorName: 'Cindy', groupName: 'Fixture Group' };
    },
  };
  const h = await createProductionSchedulerHarness(t, {
    getGroupChatService: () => service,
    listScheduleGroupRooms: async () => [
      { id: groupId, name: 'Fixture Group', supportsGroupAssistant: true, assistantEnabled: true, members: [local, remote] },
      { id: 'other', name: 'Other', supportsGroupAssistant: true, assistantEnabled: false, members: [remote] },
      { id: 'legacy-with-companion', name: 'Legacy group with a companion', members: [local] },
      { id: 'legacy-without-sender', name: 'Legacy group without a sender', members: [remote] },
    ],
  });
  const writes = h.runtime.localWriteOperations;
  const read = writes['maker:schedule:group-delivery'];
  const created = await writes['maker:schedule:create']({ ...CREATE_INPUT, groupDelivery });
  assert.equal((await read(created.id)).state, 'authorized');
  await writes['maker:schedule:update'](created.id, { prompt: 'Changed result' });
  const preview = await read(created.id);
  assert.equal(preview.state, 'confirm');
  beforeLookup = () => h.setHeld(true);
  await assert.rejects(() => read(created.id, preview.token), { code: 'PRECONDITION_FAILED' });
  beforeLookup = undefined;
  h.setHeld(false);
  assert.equal((await read(created.id)).state, 'confirm');
  assert.equal((await read(created.id, preview.token)).state, 'authorized');
  const remotePlan = await h.runtime.operations['maker:schedule:create']({
    ...CREATE_INPUT, groupDelivery, notify: { desktop: false, feishu: false },
  });
  assert.equal((await read(remotePlan.id)).state, 'confirm');
  const companions = [{ botId: local.botId, name: local.name }];
  assert.deepEqual(await h.runtime.localOperations['maker:schedule:group-delivery-targets'](), [
    { id: groupId, name: 'Fixture Group', assistantEnabled: true, eligibleBuddies: companions },
    { id: 'legacy-with-companion', name: 'Legacy group with a companion', assistantEnabled: false, eligibleBuddies: companions },
  ]);
});

test('maker-schedule: real scheduler and SQLite serve CRUD, runs and unread channels with zero result_mismatch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);

  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  assert.equal(created.name, 'Nightly report');
  assert.equal(created.status, 'active');
  assert.equal(created.notify.desktop, true);
  assert.equal(created.lifecycle, 'oneshot');

  const list = await h.invoke('maker:schedule:list', { status: 'active' });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.id);

  const fetched = await h.invoke('maker:schedule:get', created.id);
  assert.equal(fetched.id, created.id);

  const updated = await h.invoke('maker:schedule:update', created.id, { name: 'Morning report' });
  assert.equal(updated.name, 'Morning report');

  const groupDelivery = { groupId: '20000000-0000-4000-8000-000000000100', sender: 'assistant' };
  assert.deepEqual((await h.invoke('maker:schedule:update:v2', created.id, { groupDelivery })).groupDelivery, groupDelivery);
  const legacyGet = await h.invokeRaw('maker:schedule:get', [created.id]);
  assert.equal(legacyGet.status, 200);
  assert.equal(Object.hasOwn(legacyGet.body.result, 'groupDelivery'), false);
  assert.deepEqual((await h.invoke('maker:schedule:list:v2'))[0].groupDelivery, groupDelivery);
  assert.equal(Object.hasOwn(await h.invoke('maker:schedule:pause', created.id), 'groupDelivery'), false);
  await h.invoke('maker:schedule:resume', created.id);
  assert.deepEqual((await h.invoke('maker:schedule:get:v2', created.id)).groupDelivery, groupDelivery);
  await h.invoke('maker:schedule:update:v2', created.id, { groupDelivery: null });
  assert.equal((await h.invoke('maker:schedule:get:v2', created.id)).groupDelivery, undefined);

  const ran = await h.invoke('maker:schedule:run-now', created.id);
  assert.match(ran.runId, /^id-/);
  assert.equal(h.fires.length, 1);

  const runs = await h.invoke('maker:schedule:list-runs', created.id, 10);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success');
  assert.equal(runs[0].resultText, 'done');

  const sidebar = await h.invoke('maker:schedule:list-sidebar-index-runs');
  assert.ok(Array.isArray(sidebar.runs));
  assert.ok(Array.isArray(sidebar.inflightRunIds));
  assert.ok(Array.isArray(sidebar.inflightPolicies));

  const runtime = await h.invoke('maker:schedule:get-runtime-state');
  assert.equal(typeof runtime.schedulerInstanceId, 'string');
  assert.equal(typeof runtime.inFlight, 'number');
  assert.ok(Array.isArray(runtime.inFlightRuns));

  assert.equal(await h.invoke('maker:schedule:get-inflight-count', created.id), 0);

  const unreadBefore = await h.invoke('maker:schedule:get-unread-count');
  assert.ok(unreadBefore >= 0);
  await h.invoke('maker:schedule:mark-schedule-runs-read', created.id);
  assert.equal(await h.invoke('maker:schedule:get-unread-count'), 0);
  await h.invoke('maker:schedule:mark-run-read', runs[0].id);
  await h.invoke('maker:schedule:mark-all-runs-read');
  assert.equal(await h.invoke('maker:schedule:get-unread-count'), 0);

  const paused = await h.invoke('maker:schedule:pause', created.id);
  assert.equal(paused.status, 'paused');
  const resumed = await h.invoke('maker:schedule:resume', created.id);
  assert.equal(resumed.status, 'active');

  const second = await h.invoke('maker:schedule:run-now', created.id);
  await h.invoke('maker:schedule:delete-run', second.runId);
  assert.equal((await h.invoke('maker:schedule:list-runs', created.id)).length, 1);

  await h.invoke('maker:schedule:delete', created.id);
  assert.deepEqual(await h.invoke('maker:schedule:list'), []);

  const events = h.hub.getEventsSince(0).filter(event => event.type === 'schedule_event');
  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal(event.ownerStamp.dataOwnerId, OWNER);
    assert.equal(typeof event.ownerStamp.ownerGeneration, 'number');
  }
  assert.ok(events.some(event => event.event?.type === 'read'));
  h.assertNoResultMismatch();
});

test('maker-schedule: optional resident lifecycle fields round-trip through existing HTTP channels', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const config = { heartbeatIntervalMs: 2_000 };
  const created = await h.invoke('maker:schedule:create:v2', {
    ...CREATE_INPUT, prompt: '', executionMode: 'script', workingDir: h.profileDir,
    lifecycle: 'resident', residentConfig: config,
    scriptConfig: { command: 'fixture', capabilities: [] },
  });
  assert.equal(created.lifecycle, 'resident');
  assert.deepEqual(created.residentConfig, config);
  const fetched = await h.invoke('maker:schedule:get', created.id);
  assert.equal(fetched.lifecycle, 'resident');
  assert.deepEqual(fetched.residentConfig, config);
  const renamed = await h.invoke('maker:schedule:update', created.id, { name: 'Renamed resident' });
  assert.equal(renamed.lifecycle, 'resident');
  assert.deepEqual(renamed.residentConfig, config);
  const changed = await h.invoke('maker:schedule:update:v2', created.id, { lifecycle: 'oneshot', residentConfig: null });
  assert.equal(changed.lifecycle, 'oneshot');
  assert.equal(changed.residentConfig ?? null, null);
  h.assertNoResultMismatch();
});

test('maker-schedule: only the negotiated sidebar contract exposes blocked check details', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  const channel = 'maker:schedule:list-sidebar-index-runs';
  const precheckContext = { script: 'check.cjs', code: 'HTTP 404', failures: 3 };
  const hook = { status: 'failed', decision: 'block', exitCode: 1, precheckContext };
  h.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution, pre_run_hook_result) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('blocked', created.id, Date.now(), 'failed', 'unavailable', JSON.stringify(hook));

  const current = await h.invoke(channel);
  assert.equal(current.runs[0].preRunBlocked, true);
  assert.deepEqual(current.runs[0].precheckContext, precheckContext);
  const legacy = await h.invokeRaw(channel, []);
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn(legacy.body.result.runs[0], 'precheckContext'), false);
  assert.deepEqual(current, { ...legacy.body.result, runs: [{ ...legacy.body.result.runs[0], precheckContext }] });
  h.assertNoResultMismatch();
});

test('maker-schedule: runtime reads and pushes both preserve the existing wire shape during a precheck', { timeout: TEST_TIMEOUT_MS }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = await createBatch5aHarness(t, async () => {
    started.resolve();
    await release.promise;
    return { sessionId: '', skipped: true };
  });
  const schedule = await h.scheduler.create({ ...CREATE_INPUT, preRunHook: { command: 'gate' } });
  const otherSchedule = await h.scheduler.create(CREATE_INPUT);
  const running = h.scheduler.runNow(schedule.id);
  try {
    await Promise.race([started.promise, running.then(() => assert.fail('Run finished before reaching precheck'))]);
    const internal = h.scheduler.getRuntimeSnapshot();
    assert.equal(internal.prechecksInUse, 1);
    assert.equal(internal.inFlightRuns[0].phase, 'precheck');

    const channel = 'maker:schedule:get-runtime-state';
    const read = await h.invoke(channel);
    await h.scheduler.runNow(otherSchedule.id);
    const pushed = h.hub.getEventsSince(0).map(entry => entry.event)
      .findLast(event => event?.type === 'runtime-state' && event.snapshot.inFlightRuns[0]?.scheduleId === schedule.id);
    assert.ok(pushed);
    const { result } = findHostIpcEntry(channel, MAKER_SCHEDULE_IPC);
    for (const snapshot of [read, pushed.snapshot]) {
      assert.equal(checkHostIpcValue(result, snapshot), null);
      assert.equal(snapshot.inFlightRuns[0].phase, 'persisting');
      assert.equal(snapshot.slotsInUse, 0);
    }
    h.assertNoResultMismatch();
  } finally {
    release.resolve();
    await running;
  }
});

test('maker-schedule: profileHold keeps reads available and writes typed with zero disk/SQLite writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  const ran = await h.invoke('maker:schedule:run-now', created.id);
  const before = fingerprint(h.profileDir);
  const schedulesBefore = h.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get().n;
  const runsBefore = h.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get().n;

  h.setHeld(true);

  assert.equal((await h.invoke('maker:schedule:list')).length, 1);
  assert.equal((await h.invoke('maker:schedule:get', created.id)).id, created.id);
  assert.equal((await h.invoke('maker:schedule:list-runs', created.id)).length, 1);
  await h.invoke('maker:schedule:list-sidebar-index-runs');
  await h.invoke('maker:schedule:get-runtime-state');
  await h.invoke('maker:schedule:get-inflight-count', created.id);
  await h.invoke('maker:schedule:get-unread-count');
  assert.equal(fingerprint(h.profileDir), before, 'held reads must not touch the profile tree');

  const writes = [
    ['maker:schedule:create', [CREATE_INPUT]],
    ['maker:schedule:update', [created.id, { name: 'blocked' }]],
    ['maker:schedule:pause', [created.id]],
    ['maker:schedule:resume', [created.id]],
    ['maker:schedule:run-now', [created.id]],
    ['maker:schedule:mark-run-read', [ran.runId]],
    ['maker:schedule:mark-schedule-runs-read', [created.id]],
    ['maker:schedule:mark-all-runs-read', []],
    ['maker:schedule:delete-run', [ran.runId]],
    ['maker:schedule:delete', [created.id]],
  ];
  for (const [channel, args] of writes) {
    await assert.rejects(
      () => h.invoke(channel, ...args),
      error => error.code === 'PRECONDITION_FAILED',
      channel,
    );
  }
  assert.equal(fingerprint(h.profileDir), before, 'held writes must not touch the profile tree');
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, schedulesBefore);
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get().n, runsBefore);

  h.setHeld(false);
  assert.equal((await h.invoke('maker:schedule:update', created.id, { name: 'after hold' })).name, 'after hold');
  h.assertNoResultMismatch();
});

test('maker-schedule: owner switch and account boundary return stable typed errors', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);

  h.setOwnerCurrent(false);
  await assert.rejects(() => h.invoke('maker:schedule:list'), error => error.code === 'PRECONDITION_FAILED');
  h.setOwnerCurrent(true);
  h.setBoundaryPending(true);
  await assert.rejects(() => h.invoke('maker:schedule:list'), error => error.code === 'OWNER_CHANGED');
  await assert.rejects(
    () => h.invoke('maker:schedule:update', created.id, { name: 'blocked' }),
    error => error.code === 'OWNER_CHANGED',
  );
  h.setBoundaryPending(false);

  const stale = await h.invokeRaw('maker:schedule:list', [], { dataOwnerId: 'someone-else', ownerGeneration: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'owner_scope_changed');

  assert.equal((await h.invoke('maker:schedule:get', created.id)).id, created.id);
  h.assertNoResultMismatch();
});

test('maker-schedule: Host-owned schedule modules stay Electron-free', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const seen = new Set();
  const queue = ['ipc-bindings/maker-schedule.ts', 'agent/scheduler.ts'];
  const electron = [];
  while (queue.length) {
    const rel = queue.shift();
    const full = path.join(root, rel);
    if (seen.has(full) || !fs.existsSync(full)) continue;
    seen.add(full);
    const code = fs.readFileSync(full, 'utf8');
    const importsElectron = code.includes("from 'electron'") || code.includes('from "electron"')
      || code.includes("require('electron')") || code.includes('require("electron")');
    if (importsElectron) {
      electron.push(rel);
      continue;
    }
    for (const line of code.split(String.fromCharCode(10))) {
      for (const quote of ["'", '"']) {
        const marker = 'from ' + quote;
        const at = line.indexOf(marker);
        if (at < 0) continue;
        const start = at + marker.length;
        const end = line.indexOf(quote, start);
        if (end < 0) continue;
        const spec = line.slice(start, end);
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(full), spec);
        const asTs = target.endsWith('.js') ? target.slice(0, -3) + '.ts' : target;
        const candidates = [target + '.ts', asTs, path.join(target, 'index.ts'), path.join(asTs, 'index.ts'), target];
        const found = candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        if (found && found.startsWith(root)) queue.push(path.relative(root, found));
      }
    }
  }
  assert.deepEqual(electron, []);
  assert.ok(seen.size > 20, 'expected a real graph, walked ' + seen.size + ' files');
});

async function settleUntil(predicate, tries = 50) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('maker-schedule: the production scheduler lists built-in templates under hold and refuses after stop', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  production.setHeld(true);
  production.clearPreparedSql();
  const list = production.runtime.localOperations['maker:schedule:list-templates'];
  assert.deepEqual(await list(), BUILTIN_TEMPLATES);
  assert.deepEqual(production.preparedSql(), []);
  await production.runtime.stop();
  await assert.rejects(list(), /Host scheduler is not ready/);
});

test('Feishu status refuses an authorized HTTP reply after only its local grant generation changes', async t => {
  const production = await createProductionSchedulerHarness(t);
  const task = 'delivery-task';
  for (const table of [botProfiles, botSessionLinks, imBindings]) createTableFromSchema(production.sqlite, table);
  production.sqlite.prepare('INSERT INTO sessions (id, status, agent_kind, working_dir) VALUES (?, ?, ?, ?)')
    .run(task, 'active', 'claude-code', production.profileDir);
  const plan = await createGuardSchedule(production, { targetSessionId: task });
  const route = { channel: 'official', scopeId: 'app', respondent: 'owner', bindingId: 'binding', conversation: 'conversation', group: false };
  registerOfficialBoundTasks(id => id === task);
  registerScheduledOfficial(() => ({ route, bindingGeneration: 1, assertCurrent() {} }));
  const saved = await production.runtime.localOperations['maker:schedule:get'](plan.id);
  const fingerprint = deliveryFingerprint(saved, route, 1);
  const renew = () => writeScheduleGrant(plan.id, fingerprint, () => {}, task);
  const channel = 'maker:schedule:feishu-delivery';
  const entry = findHostIpcEntry(channel);
  const owner = { ...getActiveDataOwnerPushStamp(), canEnterApp: true };
  const ipc = createHostIpcRoute({
    instanceId: 'delivery', entries: MAKER_SCHEDULE_IPC, readOwnerStamp: () => owner, assertWritable: () => assert.fail('unexpected write'),
    bindings: makerScheduleIpcBindings({ isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false,
      getScheduleOperations: () => production.runtime.localOperations, assertWritable: () => assert.fail('unexpected write') }),
  });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let paused = false;
  const server = createHostServer({ token: TOKEN, instanceId: 'delivery', isOwnerReady: () => true,
    probe: () => ({ runtime: { state: 'ready' } }), ipcRoute: { ...ipc, async handle(request) {
      const reply = await ipc.handle(request);
      if (paused) { entered.resolve(reply.body); await release.promise; }
      return reply;
    } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const invoke = () => fetch('http://127.0.0.1:' + server.address().port + hostIpcPath(channel), {
    method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json',
      [HOST_INSTANCE_HEADER]: 'delivery', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: JSON.stringify({ args: [plan.id], owner }),
  });
  let pending;
  try {
    assert.deepEqual(await (await invoke()).json(), { ok: true, result: null });
    await renew();
    paused = true;
    pending = invoke();
    assert.deepEqual(await Promise.race([entered.promise, pending.then(() => assert.fail('writeout bypassed latch'))]),
      { ok: true, result: { state: 'authorized' } });
    const before = readScheduleGrant(plan.id);
    await renew();
    assert.notEqual(readScheduleGrant(plan.id).generation, before.generation);
    release.resolve();
    assert.equal((await pending).status, 409);
  } finally {
    release.resolve();
    await Promise.allSettled([pending]);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('maker-schedule: a saved automation with desktop alerts keeps its schedule, runs once per due time and keeps that choice', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const script = path.join(production.profileDir, 'complete.mjs');
  fs.writeFileSync(script, `console.log('{"protocol":"cindy-script/1","type":"complete","resultText":"done"}');`);
  const due = Math.floor(Date.now() / 60_000) * 60_000;
  const dueAt = new Date(due);
  const saved = await createGuardSchedule(production, { name: 'Saved on Desktop', prompt: '', manual: false,
    cronExpr: `${dueAt.getUTCMinutes()} ${dueAt.getUTCHours()} * * *`, executionMode: 'script', scriptConfig: { command: `"${process.execPath}" "${script}"`, capabilities: [] } });
  await production.runtime.stop();
  production.sqlite.prepare('UPDATE schedules SET next_fire_at = ?, notify_desktop = 1 WHERE id = ?').run(due, saved.id);
  const runs = () => production.sqlite.prepare('SELECT status FROM schedule_runs WHERE schedule_id = ?').all(saved.id).map(run => run.status);
  const settled = () => production.nextEvent(event => ['completed', 'failed'].includes(event.type) && event.scheduleId === saved.id);
  const onTime = settled();
  await production.restart();
  await onTime;
  assert.deepEqual(runs(), ['success']);
  await production.restart();
  const manual = settled();
  await production.runtime.localWriteOperations['maker:schedule:run-now'](saved.id);
  await manual;
  assert.deepEqual(runs(), ['success', 'success']);
  await production.runtime.localWriteOperations['maker:schedule:update'](saved.id, { name: 'Renamed' });
  const row = production.sqlite.prepare('SELECT name, notify_desktop, next_fire_at FROM schedules WHERE id = ?').get(saved.id);
  assert.deepEqual([row.name, row.notify_desktop, row.next_fire_at > Date.now()], ['Renamed', 1, true]);
  await assert.rejects(production.runtime.operations['maker:schedule:create']({ ...CREATE_INPUT, workingDir: production.profileDir }),
    /SCHEDULE_UNSUPPORTED:desktop-notifications/);
});

async function runSavedWhenDue(t, cases, ports, startDeps) {
  const production = await createProductionSchedulerHarness(t, ports, startDeps);
  const script = path.join(production.profileDir, 'complete.mjs');
  fs.writeFileSync(script, `console.log('{"protocol":"cindy-script/1","type":"complete","resultText":"done"}');`);
  const due = Math.floor(Date.now() / 60_000) * 60_000, at = new Date(due);
  const saved = {};
  for (const name of Object.keys(cases)) {
    saved[name] = (await createGuardSchedule(production, { name, prompt: '', manual: false, executionMode: 'script',
      cronExpr: `${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, scriptConfig: { command: `"${process.execPath}" "${script}"`, capabilities: [] } })).id;
  }
  await production.runtime.stop();
  for (const [name, columns] of Object.entries(cases)) {
    const values = { ...columns, next_fire_at: due };
    production.sqlite.prepare(`UPDATE schedules SET ${Object.keys(values).map(key => key + ' = ?').join(', ')} WHERE id = ?`)
      .run(...Object.values(values), saved[name]);
  }
  const settled = Promise.all(Object.values(saved).map(id => production.nextEvent(event =>
    ['completed', 'failed', 'skipped'].includes(event.type) && event.scheduleId === id)));
  await production.restart();
  await settled;
  await production.restart();
  const runs = () => Object.fromEntries(Object.entries(saved).map(([name, id]) => [name, production.sqlite
    .prepare('SELECT status, error_msg AS error, result_text AS result FROM schedule_runs WHERE schedule_id = ?').all(id)
    .map(run => [run.status, run.error ?? run.result])]));
  return { production, saved, runs };
}

test('maker-schedule: saved automations whose chat message or event trigger Host lacks still run once when due', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { production, saved, runs } = await runSavedWhenDue(t, {
    feishu: { notify_feishu: 1 }, wecom: { notify_wecom_group: 1 },
    webhook: { webhook_trigger: JSON.stringify({ endpointId: 'endpoint', events: ['issues'] }) },
    'pr checked by its hook': { pr_trigger: JSON.stringify({ url: 'https://github.com/fixture/repo/pull/1', change: 'any' }),
      pre_run_hook_command: `"${process.execPath}" -e "process.exit(0)"` },
  });
  assert.deepEqual(runs(), Object.fromEntries(Object.keys(saved).map(name => [name, [['success', 'done']]])));
  const kept = production.sqlite.prepare('SELECT notify_feishu, notify_wecom_group FROM schedules WHERE id IN (?, ?) ORDER BY notify_feishu').all(saved.feishu, saved.wecom);
  assert.deepEqual(kept, [{ notify_feishu: 0, notify_wecom_group: 1 }, { notify_feishu: 1, notify_wecom_group: 0 }]);
});

test('maker-schedule: a finished automation tells Feishu and WeCom once, and a failed message leaves the run finished with the reason', { timeout: TEST_TIMEOUT_MS }, async t => {
  const sent = [];
  const { production, saved, runs } = await runSavedWhenDue(t, {
    both: { notify_feishu: 1, notify_wecom_group: 1 }, refused: { notify_wecom_group: 1 }, quiet: {},
  }, { notifications: () => ({
    feishu: () => ({ ownerOpenId: () => 'ou_owner', async sendToOwner(_owner, markdown) { sent.push('feishu ' + markdown); }, sendForSession: assert.fail }),
    async publishWecom(markdown) {
      sent.push('wecom ' + markdown);
      if (markdown.includes('refused')) throw new Error('WECOM_GROUP_SEND_FAILED:93000');
    },
  }) });
  assert.deepEqual(runs(), Object.fromEntries(Object.keys(saved).map(name => [name, [['success', 'done']]])));
  assert.deepEqual(sent.map(text => text.split('\n')[0]).sort(), ['feishu ✅ **both**', 'wecom ✅ **both**', 'wecom ✅ **refused**']);
  assert.equal(sent.every(text => text.includes('done')), true);
  const history = async name => (await production.runtime.localOperations['maker:schedule:list-runs'](saved[name], 5)).map(run => [run.status, run.resultText]);
  assert.deepEqual(await history('both'), [['success', 'done']]);
  const [[status, text]] = await history('refused');
  assert.equal(status, 'success');
  assert.match(text, /93000[\s\S]*done$/);
});

test('maker-schedule: an automation that follows a pull request checks it when due, and says so when it cannot be read', { timeout: TEST_TIMEOUT_MS }, async t => {
  const url = number => `https://github.com/fixture/repo/pull/${number}`;
  const read = [];
  const { saved, runs } = await runSavedWhenDue(t, {
    ci: { pr_trigger: JSON.stringify({ url: url(1), change: 'ci' }) },
    any: { pr_trigger: JSON.stringify({ url: url(2), change: 'any' }) },
    unreadable: { pr_trigger: JSON.stringify({ url: url(3), change: 'review' }) },
  }, {}, { async refreshSchedulePr(target, schedule) {
    read.push([target, schedule.id]);
    if (target === url(3)) throw new Error('PR_VERIFICATION_FAILED');
    return null;
  } });
  assert.deepEqual(read.sort(), [[url(1), saved.ci], [url(2), saved.any], [url(3), saved.unreadable]]);
  assert.deepEqual(runs(), { ci: [['skipped', null]], any: [['skipped', null]], unreadable: [['failed', 'PR_VERIFICATION_FAILED']] });
});

test('maker-schedule: events from before the Host opened leave one skipped run with the reason', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { t: text } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const production = await createProductionSchedulerHarness(t);
  const saved = await createGuardSchedule(production, { webhookTrigger: {} });
  await production.runtime.skipWebhookBacklog(saved.id);
  await production.runtime.skipWebhookBacklog(saved.id);
  const [run, ...others] = await production.runtime.localOperations['maker:schedule:list-runs'](saved.id, 5);
  assert.deepEqual(others, []);
  assert.deepEqual([run.status, run.triggerSource, run.resultText], ['skipped', 'webhook', text('scheduler.webhook.skippedBacklog')]);
  assert.deepEqual(production.events().filter(event => event.type === 'skipped').map(event => event.scheduleId), [saved.id]);
});

test('maker-schedule: an automation Host cannot run leaves one failed run with the reason, and running it by hand says the same', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { t: text } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const reasons = {
    'another device': [{ agent_device_id: 'other-device', model: 'model' }, 'scheduleRemoteAgentLocationUnsupported'],
    'a plugin engine': [{ agent_kind: 'acp' }, 'schedulePluginEngineUnsupported'],
    'a dispatching script': [{ script_config: JSON.stringify({ command: 'node', capabilities: ['sessions.dispatch'] }) }, 'scheduleScriptCapabilityUnsupported'],
    'a plugin account': [{ primary_host_key: 'account' }, 'schedulePluginAccountUnsupported'],
  };
  const { production, saved, runs } = await runSavedWhenDue(t, Object.fromEntries(Object.entries(reasons).map(([name, [columns]]) => [name, columns])));
  const expected = Object.fromEntries(Object.entries(reasons).map(([name, [, key]]) => [name, [['failed', text('logic.errors.' + key)]]]));
  assert.deepEqual(runs(), expected);
  for (const [name, id] of Object.entries(saved)) {
    await assert.rejects(production.runtime.localWriteOperations['maker:schedule:run-now'](id), error =>
      error.code === 'INVALID_PARAMS' && scheduleUnsupportedDetail(error.message.replace('[INVALID_PARAMS] ', '')) === expected[name][0][1], name);
  }
  assert.deepEqual(runs(), expected);
});

test('maker-schedule: an automation asks its check plugin only once that plugin is ready, and never runs unchecked', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { t: text } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const notReady = text('logic.errors.schedulePluginNotReady');
  const plugin = (id, onFailure) => ({ pre_run_plugin_id: id, pre_run_plugin_on_failure: onFailure });
  const asked = {}, polls = {};
  const answers = { skip: { action: 'skip', ghostId: 'skip', ghostName: 'Check', reason: 'nothing new' },
    block: { action: 'block', ghostId: 'block', ghostName: 'Check', reason: 'not today' } };
  const check = waitMs => ({ pluginCheck: {
    waitMs, pollMs: 10, resolve: id => id,
    readiness(id) {
      polls[id] = (polls[id] ?? 0) + 1;
      if (id === 'never' || (id === 'late' && polls[id] < 3)) return null;
      return { isCurrent: () => id !== 'interrupted' || asked[id] > 1 };
    },
    async screen(_point, _data, target) {
      asked[target.pluginId] = (asked[target.pluginId] ?? 0) + 1;
      return answers[target.pluginId] ?? { action: 'allow' };
    },
  } });
  const ready = await runSavedWhenDue(t, {
    passes: plugin('pass', 'block'), skipped: plugin('skip', 'allow'), blocked: plugin('block', 'allow'),
    'starts late': plugin('late', 'block'), 'interrupted once': plugin('interrupted', 'allow'),
  }, check(TEST_TIMEOUT_MS));
  assert.deepEqual(ready.runs(), {
    passes: [['success', 'done']],
    skipped: [['skipped', 'Stopped by plugin "Check": nothing new']],
    blocked: [['failed', 'Stopped by plugin "Check": not today']],
    'starts late': [['success', 'done']], 'interrupted once': [['success', 'done']],
  });
  const missing = await runSavedWhenDue(t, {
    'never ready': plugin('never', 'allow'), 'never ready, set to skip': plugin('never', 'skip'),
  }, check(300));
  assert.deepEqual(missing.runs(), { 'never ready': [['failed', notReady]], 'never ready, set to skip': [['skipped', notReady]] });
  assert.deepEqual(asked, { pass: 1, skip: 1, block: 1, late: 1, interrupted: 2 });
  assert.equal(polls.late, 3);
});

test('maker-schedule: production localWriteOperations stops a delete that crosses a profileHold', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const created = await production.runtime.localWriteOperations['maker:schedule:create']({
    name: 'Guard me', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: production.profileDir,
    useWorktree: false, notify: { desktop: false, feishu: false },
  });
  assert.equal(production.countSchedules(), 1);
  production.flipHoldAtCall(2);
  await assert.rejects(
    () => production.runtime.localWriteOperations['maker:schedule:delete'](created.id),
    error => error.code === 'PRECONDITION_FAILED',
  );
  assert.equal(production.countSchedules(), 1, 'no schedule write may cross the hold');
});

test('maker-schedule: a delete that commits while the hold flips leaves the Feishu grant to the orphan sweep', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const keep = await createGuardSchedule(production, { name: 'Keep me' });
  const doomed = await createGuardSchedule(production, { name: 'Delete me' });
  const fingerprint = 'a'.repeat(64);
  await writeScheduleGrant(keep.id, fingerprint, () => {});
  await writeScheduleGrant(doomed.id, fingerprint, () => {});
  const grantFile = ownerScopedUserDataPath('scheduled-feishu-grants.json');
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint);

  production.sqlite.function('flip_hold_after_delete', () => { production.setHeld(true); });
  production.sqlite.exec('CREATE TRIGGER flip_hold AFTER DELETE ON schedules BEGIN SELECT flip_hold_after_delete(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](doomed.id);

  assert.equal(production.countSchedules(), 1);
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint, 'the hold must stop the grant cleanup');
  assert.equal(readScheduleGrant(keep.id)?.fingerprint, fingerprint, 'a live plan keeps its grant');
  assert.ok(fs.existsSync(grantFile));

  production.sqlite.exec('DROP TRIGGER flip_hold');
  production.setHeld(false);
  await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'Kept' });
  assert.equal(readScheduleGrant(doomed.id), undefined, 'the orphan grant is swept');
  assert.equal(readScheduleGrant(keep.id)?.fingerprint, fingerprint, 'the live grant is kept');
});

test('maker-schedule: an unreadable grant ledger during the orphan sweep keeps the cleanup pending', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const keep = await createGuardSchedule(production, { name: 'Keep me' });
  const doomed = await createGuardSchedule(production, { name: 'Delete me' });
  const fingerprint = 'b'.repeat(64);
  await writeScheduleGrant(keep.id, fingerprint, () => {});
  await writeScheduleGrant(doomed.id, fingerprint, () => {});
  const grantFile = ownerScopedUserDataPath('scheduled-feishu-grants.json');

  production.sqlite.function('flip_hold_after_delete_2', () => { production.setHeld(true); });
  production.sqlite.exec('CREATE TRIGGER flip_hold_2 AFTER DELETE ON schedules BEGIN SELECT flip_hold_after_delete_2(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](doomed.id);
  production.sqlite.exec('DROP TRIGGER flip_hold_2');
  production.setHeld(false);
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint);

  fs.chmodSync(grantFile, 0o000);
  await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'after-eacces' });
  fs.chmodSync(grantFile, 0o600);
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint, 'an unreadable ledger is not an empty ledger');

  for (let i = 0; i < 4; i += 1) {
    await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'recovered-' + i });
  }
  assert.equal(readScheduleGrant(doomed.id), undefined, 'the orphan grant is eventually swept');
  assert.equal(readScheduleGrant(keep.id)?.fingerprint, fingerprint, 'the live grant is kept');
});

test('maker-schedule: delete registers grant cleanup when the DB snapshot changes at commit', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const keep = await createGuardSchedule(production, { name: 'Keep me' });
  const doomed = await createGuardSchedule(production, { name: 'Delete me' });
  const fingerprint = 'e'.repeat(64);
  await writeScheduleGrant(keep.id, fingerprint, () => {});
  await writeScheduleGrant(doomed.id, fingerprint, () => {});

  production.sqlite.function('clear_db_snapshot_after_delete', production.clearDbSnapshot);
  production.sqlite.exec('CREATE TRIGGER clear_db_snapshot AFTER DELETE ON schedules BEGIN SELECT clear_db_snapshot_after_delete(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](doomed.id);
  production.sqlite.exec('DROP TRIGGER clear_db_snapshot');
  assert.equal(production.countSchedules(), 1);
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint);

  production.reinstallDbSnapshot();
  await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'Recovered' });
  assert.equal(readScheduleGrant(doomed.id), undefined);
  assert.equal(readScheduleGrant(keep.id)?.fingerprint, fingerprint);
});

test('maker-schedule: an unreadable grant lookup during delete still registers the cleanup', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const keep = await createGuardSchedule(production, { name: 'Keep me' });
  const doomed = await createGuardSchedule(production, { name: 'Delete me' });
  const fingerprint = 'c'.repeat(64);
  await writeScheduleGrant(keep.id, fingerprint, () => {});
  await writeScheduleGrant(doomed.id, fingerprint, () => {});
  const grantFile = ownerScopedUserDataPath('scheduled-feishu-grants.json');

  production.sqlite.function('break_grant_read_after_delete', () => { fs.chmodSync(grantFile, 0o000); });
  production.sqlite.exec('CREATE TRIGGER break_grant_after_delete AFTER DELETE ON schedules BEGIN SELECT break_grant_read_after_delete(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](doomed.id);
  production.sqlite.exec('DROP TRIGGER break_grant_after_delete');
  assert.equal(production.countSchedules(), 1);
  fs.chmodSync(grantFile, 0o600);
  assert.equal(readScheduleGrant(doomed.id)?.fingerprint, fingerprint, 'the fail-closed delete keeps the grant');

  for (let i = 0; i < 4; i += 1) {
    await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'recovered-' + i });
  }
  assert.equal(readScheduleGrant(doomed.id), undefined, 'the registered sweep removes the orphan');
  assert.equal(readScheduleGrant(keep.id)?.fingerprint, fingerprint, 'the live grant is kept');
});

test('maker-schedule: an older sweep cannot clear a cleanup debt registered while it waited', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const keep = await createGuardSchedule(production, { name: 'Keep me' });
  const first = await createGuardSchedule(production, { name: 'First deleted' });
  const second = await createGuardSchedule(production, { name: 'Second deleted' });
  const fingerprint = 'd'.repeat(64);
  await writeScheduleGrant(first.id, fingerprint, () => {});
  await writeScheduleGrant(second.id, fingerprint, () => {});
  const grantFile = ownerScopedUserDataPath('scheduled-feishu-grants.json');

  production.sqlite.function('flip_hold_after_delete_g', () => { production.setHeld(true); });
  production.sqlite.exec('CREATE TRIGGER flip_hold_g AFTER DELETE ON schedules BEGIN SELECT flip_hold_after_delete_g(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](first.id);
  production.sqlite.exec('DROP TRIGGER flip_hold_g');
  production.setHeld(false);
  assert.equal(readScheduleGrant(first.id)?.fingerprint, fingerprint);

  const gate = production.armOrphanSnapshotGate();
  const paused = production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'paused' });
  await gate.started;

  production.sqlite.function('break_grant_read_g', () => fs.chmodSync(grantFile, 0o000));
  production.sqlite.exec('CREATE TRIGGER break_grant_g AFTER DELETE ON schedules BEGIN SELECT break_grant_read_g(); END');
  await production.runtime.localWriteOperations['maker:schedule:delete'](second.id);
  production.sqlite.exec('DROP TRIGGER break_grant_g');
  fs.chmodSync(grantFile, 0o600);
  assert.equal(readScheduleGrant(second.id)?.fingerprint, fingerprint, 'the second cleanup is registered');

  gate.release();
  await paused;
  for (let i = 0; i < 4; i += 1) {
    await production.runtime.localWriteOperations['maker:schedule:update'](keep.id, { name: 'recovered-' + i });
  }
  assert.equal(production.countSchedules(), 1);
  assert.equal(readScheduleGrant(first.id), undefined, 'the first orphan is cleaned');
  assert.equal(readScheduleGrant(second.id), undefined, 'the newer debt survives the older sweep');
});

test('maker-schedule: list-runs carries the optional Feishu confirmation flag without a result_mismatch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  await h.invoke('maker:schedule:run-now', created.id);
  h.wrapOperations(base => ({
    ...base,
    'maker:schedule:list-runs': async (...args) => (await base['maker:schedule:list-runs'](...args))
      .map(row => ({ ...row, feishuNeedsConfirmation: true, groupNeedsConfirmation: true })),
  }));
  const runs = await h.invoke('maker:schedule:list-runs', created.id, 10);
  assert.equal(runs[0].feishuNeedsConfirmation, true);
  assert.equal(runs[0].groupNeedsConfirmation, true);
  const legacy = await h.invokeRaw('maker:schedule:list-runs', [created.id, 10]);
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn(legacy.body.result[0], 'groupNeedsConfirmation'), false);
  h.assertNoResultMismatch();
});

test('maker-schedule: production Feishu storage reports CONFIRM as true and sent as false', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const created = await createGuardSchedule(production);
  const insertRun = production.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution) VALUES (?, ?, ?, ?, ?)',
  );
  insertRun.run('run-confirm', created.id, Date.now(), 'success', 'unavailable');
  insertRun.run('run-sent', created.id, Date.now() + 1, 'success', 'unavailable');
  await saveRunDelivery('run-confirm', { text: 'CONFIRM', card: 'CONFIRM' }, () => {});
  await saveRunDelivery('run-sent', { text: 'sent', card: 'sent' }, () => {});

  await saveGroupRunDelivery('run-confirm', { text: 'CONFIRM' }, () => {});
  await saveGroupRunDelivery('run-sent', { text: 'sent' }, () => {});
  const runs = await production.runtime.localWriteOperations['maker:schedule:list-runs'](created.id, 10);
  const byId = new Map(runs.map(run => [run.id, run]));
  assert.equal(byId.get('run-confirm').feishuNeedsConfirmation, true);
  assert.equal(byId.get('run-sent').feishuNeedsConfirmation, false);
  assert.equal(byId.get('run-confirm').groupNeedsConfirmation, true);
  assert.equal(byId.get('run-confirm').status, 'success');
  assert.equal(byId.get('run-sent').groupNeedsConfirmation, false);
});

test('maker-schedule: explicit undefined and null clear nullable fields over real HTTP', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', { ...CREATE_INPUT, intervalMs: 600000, effort: 'high' });
  assert.equal(created.intervalMs, 600000);

  const viaUndefined = await h.invoke('maker:schedule:update', created.id, { intervalMs: undefined });
  assert.equal(viaUndefined.intervalMs, undefined);

  await h.invoke('maker:schedule:update', created.id, { intervalMs: 600000, effort: 'high' });
  const viaNull = await h.invoke('maker:schedule:update', created.id, { intervalMs: null, effort: null });
  assert.equal(viaNull.intervalMs, undefined);
  assert.equal(viaNull.effort, undefined);

  await h.invoke('maker:schedule:update', created.id, { intervalMs: 600000 });
  const kept = await h.invoke('maker:schedule:update', created.id, {});
  assert.equal(kept.intervalMs, 600000);
  h.assertNoResultMismatch();
});

test('maker-schedule: get of a missing id returns null without a result_mismatch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  assert.equal(await h.invoke('maker:schedule:get', 'missing-schedule'), null);
  h.assertNoResultMismatch();
});

test('maker-schedule: an account switch during a write returns owner_scope_changed and is not replayed', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  let calls = 0;
  h.wrapOperations(base => ({
    ...base,
    'maker:schedule:update': async (...args) => {
      calls += 1;
      const result = await base['maker:schedule:update'](...args);
      h.bumpOwner();
      return result;
    },
  }));
  await assert.rejects(
    () => h.invoke('maker:schedule:update', created.id, { name: 'switched' }),
    error => error.code === 'OWNER_CHANGED',
  );
  await settleUntil(() => h.getRefreshCount() > 0);
  assert.equal(calls, 1, 'a write must never be replayed after an owner switch');
  assert.equal(h.getRefreshCount(), 1, 'the desktop proxy refreshes the Host auth state once');
});

test('maker-schedule: an account switch during a read also returns owner_scope_changed and refreshes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  await h.invoke('maker:schedule:create', CREATE_INPUT);
  h.wrapOperations(base => ({
    ...base,
    'maker:schedule:list': async (...args) => {
      const result = await base['maker:schedule:list'](...args);
      h.bumpOwner();
      return result;
    },
  }));
  await assert.rejects(
    () => h.invoke('maker:schedule:list'),
    error => error.code === 'OWNER_CHANGED',
  );
  await settleUntil(() => h.getRefreshCount() > 0);
  assert.equal(h.getRefreshCount(), 1);
});

test('maker-schedule: a hold that lands during the pre-write SELECT still keeps deleteRun and markRunRead from writing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const created = await production.runtime.localWriteOperations['maker:schedule:create']({
    name: 'Guard the run', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: production.profileDir,
    useWorktree: false, notify: { desktop: false, feishu: false },
  });
  production.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution) VALUES (?, ?, ?, ?, ?)',
  ).run('run-guard', created.id, Date.now(), 'failed', 'unavailable');
  const runRow = () => production.sqlite.prepare(
    'SELECT status, read_at AS readAt FROM schedule_runs WHERE id = ?',
  ).get('run-guard');

  production.armHoldOnNextSelect();
  await assert.rejects(
    () => production.runtime.localWriteOperations['maker:schedule:mark-run-read']('run-guard'),
    error => error.code === 'PRECONDITION_FAILED',
  );
  assert.deepEqual(runRow(), { status: 'failed', readAt: null }, 'markRunRead must not write after the hold landed');

  production.armHoldOnNextSelect();
  await assert.rejects(
    () => production.runtime.localWriteOperations['maker:schedule:delete-run']('run-guard'),
    error => error.code === 'PRECONDITION_FAILED',
  );
  assert.deepEqual(runRow(), { status: 'failed', readAt: null }, 'deleteRun must not delete after the hold landed');
});

test('maker-schedule: run-now keeps finishing its background run after the client disconnects', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;
  const created = await operations['maker:schedule:create']({
    name: 'Background run', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: production.profileDir,
    useWorktree: false, notify: { desktop: false, feishu: false },
  });
  const runStatuses = () => production.sqlite.prepare(
    'SELECT status FROM schedule_runs WHERE schedule_id = ? ORDER BY fired_at, id',
  ).all(created.id).map(row => row.status);

  const early = new AbortController();
  early.abort();
  await assert.rejects(
    () => runWithScheduleSignal(early.signal, () => operations['maker:schedule:run-now'](created.id)),
    error => error.message === 'Request aborted',
  );
  assert.deepEqual(runStatuses(), []);

  const scheduler = production.runtime.mcp.getScheduler();
  let entered;
  const fireEntered = new Promise(resolve => { entered = resolve; });
  let release;
  const fireGate = new Promise(resolve => { release = resolve; });
  scheduler.runner = {
    async fire() {
      entered();
      await fireGate;
      return { sessionId: '', resultText: 'done' };
    },
  };

  const controller = new AbortController();
  const pending = runWithScheduleSignal(controller.signal, () => operations['maker:schedule:run-now'](created.id));
  await fireEntered;
  controller.abort();
  release();
  const result = await pending;
  assert.equal(typeof result.runId, 'string');
  assert.deepEqual(runStatuses(), ['success'], 'the terminal status must still land after the disconnect');
});

test('maker-schedule: an automation left on a task a desktop moved away never runs on the Host', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;
  production.sqlite.prepare("INSERT INTO sessions (id, status, agent_kind, working_dir) VALUES ('moved-task', 'active', 'claude-code', ?)")
    .run(production.profileDir);
  const created = await operations['maker:schedule:create']({
    name: 'Left behind', prompt: 'Keep going', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: production.profileDir,
    targetSessionId: 'moved-task', useWorktree: false, notify: { desktop: false, feishu: false },
  });
  const moveId = crypto.randomUUID();
  atomicWriteFileSync(path.join(ownerScopedUserDataPath('task-copies'), 'records', 'moved-task.json'), JSON.stringify({
    kind: 'outgoing', id: moveId, sessionId: 'moved-task', targetDeviceId: 'other-computer',
    targetSessionId: moveId, stage: 'complete', move: true, workingDir: production.profileDir,
  }));
  await operations['maker:schedule:run-now'](created.id);
  const runs = production.sqlite.prepare('SELECT status, result_text AS resultText FROM schedule_runs WHERE schedule_id = ?')
    .all(created.id);
  assert.deepEqual(runs.map(run => run.status), ['skipped']);
  assert.match(runs[0].resultText, /^TASK_MOVED: .*other-computer::/);
});

test('maker-schedule: create accepts a new local task whose own modelAgentDeviceId key is undefined', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const payload = { ...CREATE_INPUT, modelAgentDeviceId: undefined };
  assert.ok(Object.hasOwn(payload, 'modelAgentDeviceId'));
  const created = await h.invoke('maker:schedule:create', payload);
  assert.equal(created.name, CREATE_INPUT.name);
  const fetched = await h.invoke('maker:schedule:get', created.id);
  assert.equal(fetched.id, created.id);
  assert.equal(fetched.modelAgentDeviceId, undefined);
  assert.equal(
    h.sqlite.prepare('SELECT model_agent_device_id AS v FROM schedules WHERE id = ?').get(created.id).v,
    null,
  );
  h.assertNoResultMismatch();
});

test('maker-schedule: production local create saves the Desktop form default this Host can run', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const created = await production.runtime.localWriteOperations['maker:schedule:create']({
    name: 'Desktop form default', prompt: 'Test only', executionMode: 'agent', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai', expireAt: null, recurring: true, manual: false,
    agentKind: 'claude-code', workspaceKind: 'dialogue', useWorktree: false, persistentSession: false,
    silentWhenIdle: false, preRunPlugin: null, webhookTrigger: null,
    notify: { desktop: true, feishu: false, wecomGroup: false },
  });
  assert.equal(created.notify.desktop, false);
  assert.equal(production.countSchedules(), 1);
});

test('maker-schedule: the Host saves plugin, webhook, GitHub and pull request triggers', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const create = production.runtime.localWriteOperations['maker:schedule:create'];
  const update = production.runtime.localWriteOperations['maker:schedule:update'];
  const base = {
    name: 'Plugin routine', prompt: 'Test only', executionMode: 'agent', kind: 'cron', cronExpr: '0 9 * * *',
    timezone: 'UTC', expireAt: null, recurring: true, manual: true, agentKind: 'claude-code', workspaceKind: 'dialogue',
    useWorktree: false, persistentSession: false, silentWhenIdle: false, preRunPlugin: null,
    notify: { desktop: false, feishu: false, wecomGroup: false },
  };
  const source = { preset: 'plugin', sources: [{ plugin: 'public/tickets', events: ['ticket.created'] }] };
  const created = await create({ ...base, webhookTrigger: { source, maxRuns: 3 } });
  assert.deepEqual(created.webhookTrigger.source, source);
  const capped = await update(created.id, { webhookTrigger: { maxRuns: 5 } });
  assert.equal(capped.webhookTrigger.maxRuns, 5);
  assert.deepEqual(capped.webhookTrigger.source, source);
  const webhook = await create({ ...base, name: 'Generic webhook', webhookTrigger: {} });
  assert.ok(webhook.webhookTrigger.endpointId);
  const app = { preset: 'github-app', repositories: ['acme/app'] };
  assert.deepEqual((await update(created.id, { webhookTrigger: { source: app } })).webhookTrigger.source, app);
  const prTrigger = { url: 'https://github.com/acme/app/pull/1', change: 'review' };
  assert.deepEqual((await create({ ...base, name: 'PR follow-up', manual: false, prTrigger })).prTrigger, prTrigger);
  assert.equal(production.countSchedules(), 3);
  assert.equal(production.runtime.capabilities().supportsSchedulePluginEventTrigger, true);
  assert.equal(production.runtime.capabilities().supportsScheduleWebhookMaxRuns, true);
  let started = 0;
  production.runtime.onStarted(() => { started += 1; });
  await production.restart();
  assert.equal(started, 1);
});

test('maker-schedule: update restores opted-in clears and keeps prTrigger three-state', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createBatch5aHarness(t);
  const created = await h.invoke('maker:schedule:create', CREATE_INPUT);
  const storedColumn = column => h.sqlite
    .prepare('SELECT ' + column + ' AS v FROM schedules WHERE id = ?').get(created.id).v;
  let seenPatch;
  h.wrapOperations(base => ({
    ...base,
    'maker:schedule:update': async (id, patch, expected) => {
      seenPatch = patch;
      return base['maker:schedule:update'](id, patch, expected);
    },
  }));

  const renamed = await h.invoke('maker:schedule:update', created.id, {
    name: 'renamed',
    targetSessionId: undefined,
    fastMode: undefined,
  });
  assert.equal(renamed.name, 'renamed');
  for (const key of ['targetSessionId', 'fastMode']) {
    assert.ok(Object.hasOwn(seenPatch, key), key + ' must keep its own key');
    assert.equal(seenPatch[key], undefined, key + ' must arrive as undefined, not null');
  }

  h.sqlite.prepare('UPDATE schedules SET target_session_id = ? WHERE id = ?').run('sess-previous', created.id);
  const cleared = await h.invoke('maker:schedule:update', created.id, { targetSessionId: null });
  assert.equal(cleared.targetSessionId, undefined);
  assert.equal(storedColumn('target_session_id'), null);

  const rule = { url: 'https://github.com/o/r/pull/7', change: 'any' };
  h.sqlite.prepare('UPDATE schedules SET pr_trigger = ? WHERE id = ?').run(JSON.stringify(rule), created.id);
  const kept = await h.invoke('maker:schedule:update', created.id, { name: 'kept rule', prTrigger: undefined });
  assert.deepEqual(kept.prTrigger, rule);
  assert.equal(storedColumn('pr_trigger'), JSON.stringify(rule),
    'a form without a PR rule must not overwrite the stored one');
  const disabled = await h.invoke('maker:schedule:update', created.id, { prTrigger: null });
  assert.equal(disabled.prTrigger, null);
  assert.equal(storedColumn('pr_trigger'), 'null', 'an explicit null stays an explicit disabled rule');
  h.assertNoResultMismatch();
});

async function startControllableRun(production, outcome) {
  const scheduler = production.runtime.mcp.getScheduler();
  let entered;
  const fireEntered = new Promise(resolve => { entered = resolve; });
  let release;
  const fireGate = new Promise(resolve => { release = resolve; });
  let fires = 0;
  scheduler.runner = {
    async fire() {
      fires += 1;
      entered();
      await fireGate;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
  return { scheduler, fireEntered, release, fireCount: () => fires };
}

function createGuardSchedule(production, overrides = {}) {
  return production.runtime.localWriteOperations['maker:schedule:create']({
    name: 'Held run', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: production.profileDir,
    useWorktree: false, notify: { desktop: false, feishu: false },
    ...overrides,
  });
}

async function finishUnderHold(production, controller, pending, fireEntered, release) {
  await fireEntered;
  controller.abort();
  production.setHeld(true);
  release();
  await assert.rejects(pending, error => error.code === 'PRECONDITION_FAILED');
}

test('maker-schedule: a hold that lands in the thenable microtask gap still blocks deleteRun and markRunRead', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const created = await createGuardSchedule(production);
  production.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution) VALUES (?, ?, ?, ?, ?)',
  ).run('run-gap', created.id, Date.now(), 'failed', 'unavailable');
  const runRow = () => production.sqlite.prepare(
    'SELECT status, read_at AS readAt FROM schedule_runs WHERE id = ?',
  ).get('run-gap');

  for (const channel of ['maker:schedule:mark-run-read', 'maker:schedule:delete-run']) {
    production.armMicrotaskHoldAtCall(2);
    production.clearPreparedSql();
    await assert.rejects(
      () => production.runtime.localWriteOperations[channel]('run-gap'),
      error => error.code === 'PRECONDITION_FAILED',
      channel,
    );
    const writes = production.preparedSql()
      .filter(sql => /^[ \t\r\n]*(delete|update)\b/i.test(sql));
    assert.deepEqual(writes, [], channel + ' must not prepare a write after the hold landed');
    assert.deepEqual(runRow(), { status: 'failed', readAt: null }, channel);
    production.setHeld(false);
  }
});

const GUARDED_CREATE_INPUT = {
  name: 'Guarded run', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
  recurring: true, manual: true, agentKind: 'claude-code',
  useWorktree: false, notify: { desktop: false, feishu: false },
};

function runStatuses(production, scheduleId) {
  return production.sqlite.prepare(
    'SELECT status FROM schedule_runs WHERE schedule_id = ? ORDER BY fired_at, id',
  ).all(scheduleId).map(row => row.status);
}

async function startHeldRun(production, operations) {
  const created = await operations['maker:schedule:create']({
    ...GUARDED_CREATE_INPUT, workingDir: production.profileDir,
  });
  let aborts = 0;
  let enteredResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  let releaseResolve;
  const releaseGate = new Promise(resolve => { releaseResolve = resolve; });
  production.runtime.mcp.getScheduler().runner = {
    fire(_schedule, ctx) {
      return new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({ sessionId: '', resultText: 'done' });
        };
        ctx.signal.addEventListener('abort', () => { aborts += 1; finish(); }, { once: true });
        enteredResolve();
        void releaseGate.then(finish);
      });
    },
  };
  const running = operations['maker:schedule:run-now'](created.id);
  await entered;
  return { created, running, aborts: () => aborts, release: () => releaseResolve() };
}

test('maker-schedule: a pause or delete withdrawn before admission stops no accepted run', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;

  for (const channel of ['maker:schedule:pause', 'maker:schedule:delete']) {
    const run = await startHeldRun(production, operations);
    const controller = new AbortController();
    production.armAbortOnNextSelect(controller);
    await assert.rejects(
      () => runWithScheduleSignal(controller.signal, () => operations[channel](run.created.id)),
      error => error.message === 'Request aborted',
      channel,
    );
    assert.equal(run.aborts(), 0, channel + ' must not stop a run after its request was withdrawn');
    assert.deepEqual(runStatuses(production, run.created.id), ['running'],
      channel + ' leaves the accepted run untouched');
    assert.equal(
      production.sqlite.prepare('SELECT status FROM schedules WHERE id = ?').get(run.created.id).status,
      'active',
      channel + ' leaves the schedule active',
    );
    run.release();
    await run.running;
    assert.deepEqual(runStatuses(production, run.created.id), ['success']);
  }
});

test('maker-schedule: a busy database leaves pause and delete without stopping runs', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;
  production.sqlite.pragma('busy_timeout = 0');
  const blocker = new Database(path.join(production.profileDir, 'scheduler.db'));
  try {
    blocker.pragma('busy_timeout = 0');
    for (const channel of ['maker:schedule:pause', 'maker:schedule:delete']) {
      const run = await startHeldRun(production, operations);
      blocker.exec('BEGIN IMMEDIATE');
      try {
        await assert.rejects(() => operations[channel](run.created.id), channel);
      } finally {
        blocker.exec('ROLLBACK');
      }
      assert.equal(run.aborts(), 0, channel + ' must not stop a run before its decision is durable');
      assert.deepEqual(runStatuses(production, run.created.id), ['running'], channel);
      assert.equal(
        production.sqlite.prepare('SELECT status FROM schedules WHERE id = ?').get(run.created.id).status,
        'active',
        channel + ' leaves the plan unchanged',
      );
      run.release();
      await run.running;
      assert.deepEqual(runStatuses(production, run.created.id), ['success']);
    }
  } finally {
    blocker.close();
  }
});

test('maker-schedule: a hold that lands after a write prepares changes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;

  for (const channel of ['maker:schedule:pause', 'maker:schedule:delete']) {
    const run = await startHeldRun(production, operations);
    const schedulesBefore = production.countSchedules();
    production.armHoldOnNextWrite();
    await assert.rejects(
      () => operations[channel](run.created.id),
      error => error.code === 'PRECONDITION_FAILED',
      channel,
    );
    assert.equal(run.aborts(), 0, channel + ' must not stop a run it never decided to stop');
    assert.deepEqual(runStatuses(production, run.created.id), ['running'], channel);
    assert.equal(
      production.sqlite.prepare('SELECT status FROM schedules WHERE id = ?').get(run.created.id).status,
      'active',
      channel + ' writes nothing',
    );
    assert.equal(production.countSchedules(), schedulesBefore, channel + ' keeps every row');
    production.setHeld(false);
    production.clearPreparedSql();
    run.release();
    await run.running;
    assert.deepEqual(runStatuses(production, run.created.id), ['success']);
  }
});

test('maker-schedule: a delete that cannot remove the row leaves the plan paused', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;
  const run = await startHeldRun(production, operations);
  production.armHoldOnWriteNumber(2);
  await assert.rejects(
    () => operations['maker:schedule:delete'](run.created.id),
    error => error.code === 'PRECONDITION_FAILED',
  );
  assert.equal(run.aborts(), 1, 'the durable pause decision stops the captured run');
  await run.running;
  assert.deepEqual(runStatuses(production, run.created.id), ['aborted']);
  assert.equal(production.countSchedules(), 1, 'the row stays for a retry');
  assert.equal(
    production.sqlite.prepare('SELECT status FROM schedules WHERE id = ?').get(run.created.id).status,
    'paused',
  );
  production.setHeld(false);
  await operations['maker:schedule:delete'](run.created.id);
  assert.equal(production.countSchedules(), 0);
});
test('maker-schedule: an admitted pause or delete settles the decision and the cancelled run together', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;

  const paused = await startHeldRun(production, operations);
  const pausedSchedule = await operations['maker:schedule:pause'](paused.created.id);
  assert.equal(pausedSchedule.status, 'paused');
  assert.equal(paused.aborts(), 1, 'the admitted pause stops the accepted run');
  assert.deepEqual(runStatuses(production, paused.created.id), ['aborted']);
  await paused.running;

  const deleted = await startHeldRun(production, operations);
  await operations['maker:schedule:delete'](deleted.created.id);
  assert.equal(deleted.aborts(), 1, 'the admitted delete stops the accepted run');
  await deleted.running;
  assert.equal(production.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules WHERE id = ?').get(deleted.created.id).n, 0);
});

test('maker-schedule: delete never clears unread history before its decision is committed', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const operations = production.runtime.localWriteOperations;
  const created = await operations['maker:schedule:create']({
    ...GUARDED_CREATE_INPUT, workingDir: production.profileDir,
  });
  production.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution) VALUES (?, ?, ?, ?, ?)',
  ).run('run-unread', created.id, Date.now(), 'failed', 'unavailable');

  production.clearPreparedSql();
  production.clearEvents();
  await operations['maker:schedule:delete'](created.id);
  const unreadWrites = production.preparedSql().filter(sql =>
    /^[ \t\r\n]*update\b/i.test(sql) && /read_at/i.test(sql));
  assert.deepEqual(unreadWrites, [], 'delete must not write read_at before the schedule is gone');
  assert.equal(production.countSchedules(), 0);
  assert.ok(
    production.events().some(event => event.type === 'read' && event.scheduleId === created.id),
    'a committed delete notifies the unread badge refresh',
  );
  const cascadesWithSchedule = getTableConfig(scheduleRuns).foreignKeys.some(foreignKey =>
    foreignKey.onDelete === 'cascade'
    && foreignKey.reference().columns.some(column => column.name === 'schedule_id'));
  assert.equal(cascadesWithSchedule, true, 'schedule_runs must cascade with its schedule');

  const refused = await operations['maker:schedule:create']({
    ...GUARDED_CREATE_INPUT, name: 'Refused delete', workingDir: production.profileDir,
  });
  production.sqlite.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, fired_at, status, cost_attribution) VALUES (?, ?, ?, ?, ?)',
  ).run('run-unread-refused', refused.id, Date.now(), 'failed', 'unavailable');
  const unread = () => production.sqlite.prepare(
    'SELECT read_at AS readAt FROM schedule_runs WHERE id = ?',
  ).get('run-unread-refused');

  production.armHoldOnNextSelect();
  await assert.rejects(
    () => operations['maker:schedule:delete'](refused.id),
    error => error.code === 'PRECONDITION_FAILED',
  );
  assert.deepEqual(unread(), { readAt: null }, 'a refused delete must not clear the unread badge');
  assert.equal(production.countSchedules(), 1);
  production.setHeld(false);
});

test('maker-schedule: remote run-now returns runId on durable acceptance while execution continues in background', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const localOps = production.runtime.localWriteOperations;
  const remoteOps = production.runtime.operations;
  const created = await localOps['maker:schedule:create']({
    ...GUARDED_CREATE_INPUT, workingDir: production.profileDir, manual: true,
  });

  const scheduler = production.runtime.mcp.getScheduler();
  const fireEntered = Promise.withResolvers();
  const releaseFire = Promise.withResolvers();
  const completed = Promise.withResolvers();
  scheduler.once('completed', event => completed.resolve(event));
  scheduler.runner = {
    async fire() {
      fireEntered.resolve();
      await releaseFire.promise;
      return { sessionId: '', resultText: 'remote-done' };
    },
  };

  await assert.rejects(
    () => remoteOps['maker:schedule:run-now']('missing-schedule'),
    error => error.code === 'NOT_FOUND',
  );

  const accepted = await remoteOps['maker:schedule:run-now'](created.id);
  assert.equal(typeof accepted.runId, 'string');
  assert.deepEqual(runStatuses(production, created.id), ['running']);
  assert.equal(await remoteOps['maker:schedule:get-inflight-count'](created.id), 1);

  await fireEntered.promise;
  releaseFire.resolve();
  const finished = await completed.promise;
  assert.equal(finished.runId, accepted.runId);
  assert.deepEqual(runStatuses(production, created.id), ['success']);
  assert.equal(await remoteOps['maker:schedule:get-inflight-count'](created.id), 0);
});

test('maker-schedule: a usage.read script is saved, updated and run on the Host while Desktop-only capabilities stay refused', { timeout: TEST_TIMEOUT_MS }, async t => {
  const production = await createProductionSchedulerHarness(t);
  const create = production.runtime.localWriteOperations['maker:schedule:create'];
  const update = production.runtime.localWriteOperations['maker:schedule:update'];
  const base = {
    name: 'Usage digest', prompt: '', executionMode: 'script', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    expireAt: null, recurring: true, manual: true, agentKind: 'claude-code', workspaceKind: 'project',
    workingDir: production.profileDir, useWorktree: false,
    persistentSession: false, silentWhenIdle: false, preRunPlugin: null, webhookTrigger: null,
    notify: { desktop: false, feishu: false, wecomGroup: false },
  };
  const script = capabilities => ({ scriptConfig: { command: 'node --version', capabilities } });
  for (const capabilities of [['settings.read'], ['sessions.dispatch'], ['usage.read', 'settings.read'], ['github.read', 'sessions.dispatch']]) {
    await assert.rejects(create({ ...base, name: capabilities.join('+'), ...script(capabilities) }), /SCHEDULE_UNSUPPORTED:script-capability/);
  }
  assert.equal(production.countSchedules(), 0);
  const created = await create({ ...base, ...script(['usage.read', 'github.read']) });
  assert.deepEqual(created.scriptConfig.capabilities, ['usage.read', 'github.read']);
  const plain = await create({ ...base, name: 'Plain script', ...script([]) });
  const widened = await update(plain.id, script(['usage.read']));
  assert.deepEqual(widened.scriptConfig.capabilities, ['usage.read']);
  await assert.rejects(update(plain.id, script(['usage.read', 'settings.read'])), /SCHEDULE_UNSUPPORTED:script-capability/);
  const stored = production.sqlite.prepare('SELECT script_config AS config FROM schedules WHERE id = ?').get(plain.id);
  assert.deepEqual(JSON.parse(stored.config).capabilities, ['usage.read']);
  await production.runtime.localWriteOperations['maker:schedule:run-now'](created.id);
  const runs = production.sqlite.prepare('SELECT status, result_text AS resultText FROM schedule_runs WHERE schedule_id = ?').all(created.id);
  assert.equal(runs.length, 1);
  assert.doesNotMatch(String(runs[0].resultText), /Desktop-only|UNSUPPORTED/);
});
