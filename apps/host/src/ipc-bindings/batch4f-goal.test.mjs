import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { asc, eq } from 'drizzle-orm';
import {
  findHostIpcEntry, HOST_IPC_FAMILIES, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { CODEX_HISTORY_OVERSIZED_REASON, CONTEXT_OVERFLOW_REASON, UNSUPPORTED_REQUEST_OPTION_REASON } from '@cindy/maker-core';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { acquireSendToSessionLock, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { onUiSessionIntervention, publishUiSessionIntervention } from '../../../desktop/src/main/maker-ipc/uiContinuationSignal.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { SILENT_STOP_AUTO_RESUME_SETTINGS_FILE } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.ts';
import { SILENT_STOP_RESUME_PROMPT } from '../../../desktop/src/main/maker-ipc/silentStopAutoResume.ts';
import { markGoalTurnEndedDurable, markSessionTurnStartedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostGoalRuntime, startupResumeGoalPorts } from '../agent/goal-runtime.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostRuntimeSelection, hostRuntimeSelectionQueueHooks } from '../agent/runtime-selection.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const TASK = 'goal-fixture';
const OTHER_TASK = 'ordinary-task';
const INSTANCE = 'goal-host-fixture';
const TOKEN = 'fixture-token';
const logger = { info() {}, warn() {}, error() {} };
const deferred = () => Promise.withResolvers();

async function fixture(context, gitSnapshot, options) {
  const setupFinished = deferred();
  context.after(() => setupFinished.promise);
  const t = lifoCleanup(context);
  try {
    const result = await startFixture(t, gitSnapshot, options);
    context.signal.throwIfAborted();
    return result;
  } finally {
    setupFinished.resolve();
  }
}

async function startFixture(t, gitSnapshot, { silentStopEnabled = true, rollover, admission } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-goal-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app-data'));
  if (!silentStopEnabled) {
    writeFileSync(path.join(root, SILENT_STOP_AUTO_RESUME_SETTINGS_FILE), JSON.stringify({ enabled: false }));
  }
  let onRouteWait = () => {};
  setSessionRouteLockImplementation((id, run, stage, signal) => {
    onRouteWait(id);
    return withSendToSessionLock(id, run, stage, signal);
  });
  t.after(() => setSessionRouteLockImplementation(null));
  const layout = hostRuntimeLayout();
  async function database(ownerId) {
    const opened = await openOwnerDatabase({
      userDataDir: root, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
    t.after(() => client.dispose());
    client.drizzle.insert(sessions).values([TASK, OTHER_TASK].map(id => ({
      id, status: 'active', title: 'Fixture', agentKind: 'cc', model: 'fixture-model',
      providerId: 'xd', workingDir: root, workspaceKind: 'directory', createdAt: 1, updatedAt: 1,
    }))).run();
    const bytes = () => [opened.db.name, opened.db.name + '-wal'].map(file => readFileSync(file, { flag: 'r' }));
    return { client, bytes, sqlite: opened.db };
  }
  const a = await database('a');
  const b = await database('b');
  let stamp = { dataOwnerId: 'a', ownerGeneration: 1 };
  setCurrentDbClient(a.client, 'a');
  t.after(() => clearCurrentDbClient());

  const events = createEventHub();
  const pushes = [];
  const maker = createFakeMaker();
  const row = { id: TASK, status: 'active', agentKind: 'claude-code', workingDir: root, model: 'fixture-model', providerId: 'xd' };
  const live = await maker.createSession(row);
  const providerSend = live.send.bind(live);
  let receive = async () => undefined;
  let providerReceipt = async result => result;
  let rejectProvider = () => false;
  let settleHistory = async () => {};
  let afterMarkerStarted = async () => {};
  let onMarkerAttempt = () => {};
  let persistAssistant = () => {};
  let settle = outcome => outcome;
  let onAbort = () => {};
  const abort = live.abort.bind(live);
  live.send = async (message, options) => {
    if (rejectProvider(options)) return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    return providerReceipt(await providerSend(message, {
      ...options,
      beforeProviderStart: () => receive(options),
    }));
  };
  live.abort = async () => { onAbort(); await abort(); };
  const insertMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: events.publish });
  const queueOwner = getCurrentDbClientSnapshot();
  const pendingHandoff = { peek: async () => null, consume() {} };
  const queueHooks = hostRuntimeSelectionQueueHooks(() => selection, { isSessionRestarting: () => false });
  const queue = createInputQueue({
    ...queueHooks,
    getRecoveryRollover: rollover && (() => rollover),
    userDataDir: () => root,
    hasAssistantProgressAfter: async () => true,
    getGitSnapshot: () => gitSnapshot,
    getMaker: () => maker, getOwner: () => queueOwner, readSession: async id => ({ ...row, id }),
    admitLocalRoute: async () => {}, readAuthorizationHistory: async () => [], sent: () => {},
    hub: events, loadQueueSnapshot: async () => [], loadClearBoundary: async () => null,
    persistMessage: (id, body, options) => {
      if (body.role === 'assistant') persistAssistant();
      return insertMessage(id, body, options);
    },
    onSessionSettled: async id => settle(await queueHooks.onSessionSettled(id)),
    markStarted: async (id, assertAdmission) => {
      await markSessionTurnStartedDurable(id, assertAdmission);
      if (assertAdmission) await afterMarkerStarted();
    },
    markEnded: async (id, endedAt, assertAdmission) => {
      await settleHistory();
      if (assertAdmission) {
        try { return await markGoalTurnEndedDurable(id, endedAt, assertAdmission); }
        finally { onMarkerAttempt(); }
      }
      markSessionTurnEnded(id, endedAt);
      await drainSessionActiveTurnWrites(id);
    },
    beforeGoalStop: id => goal.beforeStop(id),
    goalInputIdle: id => goal.inputIdle(id),
    retireGoals: () => goal.retire(),
  });
  maker.getSessionMeta = async id => id === TASK ? { ...row, workDir: root } : null;
  const selection = createHostRuntimeSelection({
    getMaker: () => maker, getMakerIfReady: () => maker, inputQueue: queue,
    publish: events.publish, createDbMessage: insertMessage, pendingHandoff,
    listProviderViews: async () => [], resolveConfiguredContextWindow: () => null,
    codexProxyAuthInjectionState: () => null, log: { ...logger, debug() {} },
  });
  const goal = createHostGoalRuntime({
    admission, input: queue, getSession: maker.getSession, getOwner: getCurrentDbClientSnapshot,
    ownerStamp: () => stamp, isReady: () => true, logger, insertMessage,
    pendingHandoff,
    getDefaults: () => ({ maxTurns: 3, budgetTokens: null, noProgressLimit: 3 }),
    publish: (payload, ownerStamp) => {
      const event = { type: 'plugin_push', channel: 'maker:goal:status-changed', payload, ownerStamp };
      pushes.push(event);
      events.publish(event);
    },
  });
  t.after(() => queue.dispose());
  const logs = [];
  const assertWritable = () => { const hold = queue.profileHoldReason(); if (hold) throw holdError(hold); };
  const route = createHostIpcRoute({
    instanceId: INSTANCE, entries: HOST_IPC_FAMILIES['maker-goal'], readOwnerStamp: () => stamp,
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, testAssemblyContext({ goal, assertWritable }))['maker-goal'],
    assertWritable, log: item => logs.push(item),
  });
  const service = createHostService({ input: queue, profileHold: queue.profileHoldReason });
  const server = createHostServer({
    instanceId: INSTANCE, token: TOKEN, probe: () => ({}), isOwnerReady: () => true, ipcRoute: route,
    webAuth: createWebAuth(), events, service, getAuthState: () => ({ ...stamp, canEnterApp: true }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { authorization: 'Bearer ' + TOKEN, [HOST_INSTANCE_HEADER]: INSTANCE };
  async function post(url, body, extraHeaders = {}) {
    const reply = await fetch(base + url, {
      method: 'POST', headers: { ...headers, ...extraHeaders, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: reply.status, body: await reply.json() };
  }
  function invoke(name, args) {
    const channel = 'maker:goal:' + name;
    return post(hostIpcPath(channel), { owner: stamp, args }, {
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(findHostIpcEntry(channel)),
    });
  }
  return {
    a, b, live, maker, queue, pushes, logs, goal,
    set: (objective = 'Check fixture output', limits) => invoke('set', [{ sessionId: TASK, objective, ...(limits ? { limits } : {}) }]),
    read: () => invoke('get-status', [TASK]),
    stop: (id = TASK) => post('/api/input/stop', { sessionId: id }),
    resume: () => post('/api/input/resume', { sessionId: TASK }),
    connect: signal => fetch(base + '/events', { headers, signal }),
    gate(gate) { receive = gate; },
    gateReceipt(gate) { providerReceipt = gate; },
    rejectSend(reject) { rejectProvider = reject; },
    gateHistory(gate) { settleHistory = gate; },
    afterMarkerStarted(fn) { afterMarkerStarted = fn; },
    onMarkerAttempt(fn) { onMarkerAttempt = fn; },
    gateAssistant(gate) { persistAssistant = gate; },
    gateSettlement(gate) { settle = gate; },
    onRouteWait(fn) { onRouteWait = fn; },
    onAbort(fn) { onAbort = fn; },
    switchAccount() {
      queue.beginStop();
      stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
      setCurrentDbClient(b.client, 'b');
    },
  };
}

function terminal(live, status = 'continue', generation = live.generation) {
  const identity = { sessionInstanceId: live.instanceId, sessionTurnGeneration: generation,
    turnOrigin: live.getCurrentTurnOrigin(), turnScope: 'foreground' };
  live.emit({ type: 'text', data: { text: JSON.stringify({ goal_status: status, reason: 'fixture' }) }, ...identity });
  live.emit({ type: 'done', data: {}, ...identity });
}

async function readGoalPush(response) {
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) assert.fail('Goal event stream ended before the status push');
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const json = frame.split('\n').find(line => line.startsWith('data: '));
        if (json) {
          const event = JSON.parse(json.slice(6));
          if (event.channel === 'maker:goal:status-changed') return event;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

test('startup recovery follows the current owner and yields to active and usage-limited goals', async t => {
  const f = await fixture(t);
  const { goalOwnsProbe } = startupResumeGoalPorts(() => f.goal);
  const db = f.a.client.drizzle;
  db.insert(sessionGoals).values({
    sessionId: TASK, objective: 'Finish report', status: 'active', agentKind: 'claude-code', startedAt: 1, updatedAt: 1,
  }).run();
  assert.equal(await goalOwnsProbe(TASK), true);
  for (const [status, expected] of [['paused', false], ['usageLimited', true]]) {
    db.update(sessionGoals).set({ status }).where(eq(sessionGoals.sessionId, TASK)).run();
    assert.equal(await goalOwnsProbe(TASK), expected);
  }
  clearCurrentDbClient();
  assert.equal(await goalOwnsProbe(TASK), false);
});

test('cold status is observation, and an accepted goal continues after the window disconnects', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const { drizzle: db } = f.a.client;
  db.insert(sessionGoals).values({
    sessionId: TASK, objective: 'Dormant fixture', status: 'active', agentKind: 'claude-code', startedAt: 1, updatedAt: 1,
  }).run();
  const stream = new AbortController();
  const response = await f.connect(stream.signal);
  assert.equal(response.status, 200);
  assert.equal((await f.read()).body.result.objective, 'Dormant fixture');
  assert.equal(f.live.sent.length, 0);
  assert.equal(f.pushes.length, 0);
  const entered = deferred();
  const allow = deferred();
  f.gate(() => { entered.resolve(); return allow.promise; });
  const setting = f.set();
  await Promise.race([entered.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  assert.equal((await f.read()).body.result.objective, 'Dormant fixture');
  assert.equal(db.select().from(messages).all().length, 0);
  allow.resolve();
  assert.equal((await setting).status, 200);
  assert.equal((await f.read()).body.result.objective, 'Check fixture output');
  const push = await readGoalPush(response);
  assert.equal(push.payload.goal.status, 'active');
  assert.deepEqual(push.ownerStamp, { dataOwnerId: 'a', ownerGeneration: 1 });
  stream.abort();
  const next = deferred();
  const off = f.maker.onSent(() => next.resolve());
  terminal(f.live);
  await next.promise;
  off();
  assert.equal(f.live.sent.length, 2);
  assert.equal((await f.read()).body.result.turnsUsed, 1);
  assert.equal(f.logs.some(item => item.outcome === 'result_mismatch'), false);
  let stopped = false;
  f.onAbort(() => { stopped = true; terminal(f.live); });
  assert.equal((await f.stop()).status, 200);
  assert.equal(stopped, true);
  assert.equal((await f.read()).body.result?.status, 'paused');
  const marker = f.a.sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?').get(TASK);
  assert.ok(marker.last_turn_ended_at >= marker.active_turn_started_at);
  assert.equal(f.live.sent.length, 2);
});

test('a waiting Goal keeps its wait visible to status reads and wakes on new input', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  terminal(f.live, 'waiting');
  const waiting = await readGoalPush(response);
  assert.equal(waiting.payload.goal.status, 'active');
  assert.equal(typeof waiting.payload.goal.waitingSince, 'number');
  assert.equal(f.live.sent.length, 1);
  assert.equal((await f.read()).body.result.waitingSince, waiting.payload.goal.waitingSince);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.live.sent.length, 1);
  const next = deferred();
  const off = f.maker.onSent(() => next.resolve());
  t.after(off);
  publishUiSessionIntervention(TASK);
  await next.promise;
  assert.equal(f.live.sent.length, 2);
  assert.equal((await f.read()).body.result.waitingSince, null);
});

test('an accepted user input announces the intervention that ends a wait', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  terminal(f.live, 'waiting');
  assert.equal(typeof (await readGoalPush(response)).payload.goal.waitingSince, 'number');
  const seen = [];
  const off = onUiSessionIntervention(id => seen.push(id));
  t.after(off);
  await f.queue.enqueue(TASK, { clientId: 'waking-input', text: 'wake the goal' });
  assert.deepEqual(seen, [TASK]);
  assert.equal((await f.read()).body.result.waitingSince, null);
});

test('Goal waits for a Git baseline before each dispatch and discards a refused continuation', { timeout: 10_000 }, async t => {
  const events = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const cancelled = deferred();
  let attempts = 0;
  const f = await fixture(t, {
    onTurnStart(id) {
      assert.equal(id, TASK);
      const attempt = attempts++;
      events.push('start');
      entered[attempt].resolve();
      return gates[attempt].promise;
    },
    onTurnEnd(id) { assert.equal(id, TASK); events.push('end'); },
    onTurnAbort(id) { assert.equal(id, TASK); events.push('abort'); cancelled.resolve(); },
    onSessionClosed() {},
  });
  t.after(() => { for (const gate of gates) gate.resolve(); });
  f.rejectSend(() => { events.push('send'); return attempts > 1; });
  const setting = f.set();
  await Promise.race([entered[0].promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  assert.deepEqual(events, ['start']);
  gates[0].resolve();
  assert.equal((await setting).status, 200);
  terminal(f.live);
  await entered[1].promise;
  assert.deepEqual(events, ['start', 'send', 'end', 'start']);
  gates[1].resolve();
  await cancelled.promise;
  assert.deepEqual(events, ['start', 'send', 'end', 'start', 'send', 'abort']);
  assert.equal(f.live.sent.length, 1);
  assert.equal((await f.stop()).status, 200);
});

for (const continues of [true, false]) {
  test('Goal accounts for silent-stop only at logical completion (continues=' + continues + ')', { timeout: 10_000 }, async t => {
    const snapshots = [];
    const f = await fixture(t, {
      onTurnStart() { snapshots.push('start'); },
      onTurnEnd() { snapshots.push('end'); },
      onTurnAbort() { snapshots.push('abort'); },
      onSessionClosed() {},
    }, { silentStopEnabled: continues });
    f.queue.noteSilentStopUserSend(TASK);
    assert.equal((await f.set()).status, 200);
    const stream = new AbortController();
    t.after(() => stream.abort());
    const response = await f.connect(stream.signal);
    const next = deferred();
    t.after(f.maker.onSent(() => next.resolve()));
    const first = { sessionInstanceId: f.live.instanceId, sessionTurnGeneration: f.live.generation,
      turnOrigin: f.live.getCurrentTurnOrigin(), turnScope: 'foreground' };
    f.live.emit({ type: 'text', data: { text: continues ? 'partial' : '{"goal_status":"blocked","reason":"fixture"}' }, ...first });
    f.live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 7 }, ...first });
    f.live.emit({ type: 'done', data: { silentStop: true }, ...first });
    assert.deepEqual(snapshots, ['start']);
    assert.equal((await f.read()).body.result?.turnsUsed, 0);
    if (continues) {
      await next.promise;
      assert.equal(f.live.sent[1], SILENT_STOP_RESUME_PROMPT);
      const second = { ...first, sessionTurnGeneration: f.live.generation };
      f.live.emit({ type: 'text', data: { text: '{"goal_status":"blocked","reason":"fixture"}', isFinal: true }, ...second });
      f.live.emit({ type: 'text', data: { text: '{"goal_status":"blocked","reason":"stale"}', isFinal: true }, ...first });
      f.live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 11 }, ...second });
      f.live.emit({ type: 'done', data: {}, ...second });
    }
    const update = (await readGoalPush(response)).payload.goal;
    assert.equal(update?.status, 'blocked');
    assert.equal(update?.lastReason, 'fixture');
    assert.equal(update?.turnsUsed, 1);
    assert.equal(update?.tokensUsed, continues ? 18 : 7);
    assert.equal(f.live.sent.length, continues ? 2 : 1);
    assert.deepEqual(snapshots, ['start', 'end']);
  });
}

test('hold during the first dispatch leaves the Goal row and messages untouched', { timeout: 10_000 }, async t => {
  const snapshots = [];
  const f = await fixture(t, {
    onTurnStart() { snapshots.push('start'); },
    onTurnEnd() { snapshots.push('end'); },
    onTurnAbort() { snapshots.push('abort'); },
    onSessionClosed() {},
  });
  const entered = deferred();
  const allow = deferred();
  f.gate(() => { entered.resolve(); return allow.promise; });
  const setting = f.set();
  await Promise.race([entered.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  f.queue.holdForDesktop('fixture hold');
  const before = f.a.bytes();
  allow.resolve();
  const result = await setting;
  assert.equal(result.status, 409);
  assert.equal((await f.read()).body.result, null);
  assert.deepEqual(f.a.bytes(), before);
  assert.equal(f.live.sent.length, 0);
  assert.equal(f.a.client.drizzle.select().from(messages).all().length, 0);
  assert.deepEqual(f.pushes, []);
  assert.deepEqual(snapshots, ['start', 'abort']);
  terminal(f.live);
  assert.deepEqual(snapshots, ['start', 'abort']);
});

test('owner switch refuses a prepared Goal with 409 and leaves both owners without the Goal', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const entered = deferred();
  const allow = deferred();
  f.gate(() => { entered.resolve(); return allow.promise; });
  const setting = f.set();
  await Promise.race([entered.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  f.switchAccount();
  const beforeA = f.a.bytes();
  const beforeB = f.b.bytes();
  allow.resolve();
  const result = await setting;
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, 'owner_scope_changed');
  assert.deepEqual(f.a.bytes(), beforeA);
  assert.deepEqual(f.b.bytes(), beforeB);
  for (const { client } of [f.a, f.b]) {
    assert.equal(client.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get(), undefined);
  }
  assert.equal(f.live.sent.length, 0);
  assert.deepEqual(f.pushes, []);
});

test('a fast terminal before the acceptance receipt waits for both the Goal and history commits', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const started = deferred();
  const receipt = deferred();
  const finishing = deferred();
  const history = deferred();
  f.gateReceipt(result => { started.resolve(); return receipt.promise.then(() => result); });
  f.gateHistory(() => { finishing.resolve(); return history.promise; });
  const setting = f.set();
  await Promise.race([started.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  terminal(f.live, 'complete');
  await finishing.promise;
  assert.equal((await f.read()).body.result, null);
  assert.equal(f.pushes.length, 0);
  receipt.resolve();
  assert.equal((await setting).status, 200);
  assert.equal((await f.read()).body.result?.status, 'active');
  assert.equal(f.live.sent.length, 1);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  history.resolve();
  assert.equal((await readGoalPush(response)).payload.goal, null);
  assert.equal((await f.read()).body.result, null);
  assert.equal(f.live.sent.length, 1);
  const rows = f.a.client.drizzle.select().from(messages).where(eq(messages.sessionId, TASK))
    .orderBy(asc(messages.createdAt)).all();
  assert.equal(rows[0].role, 'user');
  assert.equal(rows[0].content, 'Check fixture output');
  assert.equal(rows[1].role, 'assistant');
  assert.ok(rows[0].createdAt < rows[1].createdAt);
});

for (const table of ['session_goals', 'messages']) {
  test('Goal stops the accepted turn if the first write fails in ' + table, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    f.a.sqlite.exec('CREATE TEMP TRIGGER fail_goal_start BEFORE INSERT ON ' + table +
      " BEGIN SELECT RAISE(FAIL, 'fixture EIO writing Goal'); END");
    let aborts = 0;
    f.onAbort(() => { aborts++; });
    assert.equal((await f.set()).status, 500);
    assert.equal(f.live.sent.length, 1);
    assert.equal(aborts, 1);
    assert.equal(f.live.isTurnRunning(), false);
    const goal = (await f.read()).body.result;
    if (table === 'session_goals') assert.equal(goal, null);
    else assert.equal(goal?.status, 'blocked');
    assert.deepEqual(f.a.client.drizzle.select().from(messages).all(), []);
  });
}

test('clearing the last interaction lock wakes a settled Goal continuation', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  await f.queue.setInteractionLock(TASK, 'fixture-interaction', true);
  const blocked = deferred();
  const inputBlocked = f.queue.goalInputBlocked;
  f.queue.goalInputBlocked = id => {
    const result = inputBlocked(id);
    if (result) blocked.resolve();
    return result;
  };
  terminal(f.live);
  assert.equal((await readGoalPush(response)).payload.goal?.turnsUsed, 1);
  await blocked.promise;
  await new Promise(resolve => setImmediate(resolve));
  f.queue.goalInputBlocked = inputBlocked;
  assert.equal(f.live.sent.length, 1);
  const next = deferred();
  t.after(f.maker.onSent(() => next.resolve()));
  await f.queue.setInteractionLock(TASK, 'fixture-interaction', false);
  await next.promise;
  assert.equal(f.live.sent.length, 2);
});

test('a hold queued from the insert builder cannot overtake the authorized synchronous Goal SQL', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const db = f.a.client.drizzle;
  const insert = db.insert.bind(db);
  const boundary = deferred();
  db.insert = table => {
    const builder = insert(table);
    if (table === sessionGoals) {
      queueMicrotask(() => {
        f.queue.holdForDesktop('fixture hold at Goal insert');
        const status = db.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get()?.status;
        boundary.resolve({ bytes: f.a.bytes(), status });
      });
    }
    return builder;
  };
  t.after(() => { db.insert = insert; });
  const setting = f.set();
  const atHold = await Promise.race([boundary.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
  await setting;
  assert.equal(atHold.status, 'active');
  assert.equal((await f.read()).body.result?.status, 'active');
  assert.deepEqual(f.a.bytes(), atHold.bytes);
  assert.deepEqual(f.pushes, []);
  assert.equal(db.select().from(messages).all().length, 0);
});

test('Goal waits for the task send lock and rechecks authority there', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const release = await acquireSendToSessionLock(TASK);
  const waiting = deferred();
  f.onRouteWait(id => { if (id === TASK) waiting.resolve(); });
  const setting = f.set();
  try {
    await Promise.race([waiting.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
    assert.equal(f.live.sent.length, 0);
    f.queue.holdForDesktop('fixture hold while waiting for the task lock');
  } finally {
    release();
  }
  assert.equal((await setting).status, 409);
  assert.equal((await f.read()).body.result, null);
  assert.equal(f.live.sent.length, 0);
  assert.deepEqual(f.pushes, []);
});


test('late terminal and completion text from before Stop cannot settle a new Goal', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const oldGeneration = f.live.generation;
  assert.equal((await f.stop()).status, 200);
  assert.equal((await f.set('Replacement objective')).status, 200);
  terminal(f.live, 'complete', oldGeneration);
  const next = deferred();
  t.after(f.maker.onSent(() => next.resolve()));
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  terminal(f.live);
  const push = await readGoalPush(response);
  assert.equal(push.payload.goal?.objective, 'Replacement objective');
  assert.equal(push.payload.goal?.turnsUsed, 1);
  await next.promise;
  assert.equal(f.live.sent.length, 3);
});

for (const failure of ['assistant history', 'SQL end marker', 'coordinator settlement']) {
  test('Goal waits for retry after failed ' + failure, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    assert.equal((await f.set()).status, 200);
    const settled = deferred();
    let fail = true;
    f.gateSettlement(outcome => {
      settled.resolve();
      return failure === 'coordinator settlement' && fail ? false : outcome;
    });
    if (failure === 'assistant history') {
      f.gateAssistant(() => { if (fail) throw new Error('fixture EIO writing assistant history'); });
    }
    if (failure === 'SQL end marker') {
      f.a.sqlite.exec(`
        CREATE TEMP TRIGGER fail_goal_marker BEFORE UPDATE OF last_turn_ended_at ON sessions
        BEGIN SELECT RAISE(FAIL, 'fixture EIO writing the turn end marker'); END
      `);
    }
    const pushesBefore = f.pushes.length;
    const continueGoal = failure === 'coordinator settlement';
    terminal(f.live, continueGoal ? 'continue' : 'complete');
    await settled.promise;
    const state = (await f.read()).body.result;
    assert.equal(state?.status, 'active');
    assert.equal(state.turnsUsed, 0);
    assert.equal(f.live.sent.length, 1);
    assert.equal(f.pushes.length, pushesBefore);
    if (continueGoal) {
      const stillPending = await f.resume();
      assert.equal(stillPending.status, 409);
      assert.equal((await f.read()).body.result?.turnsUsed, 0);
    }
    if (failure === 'SQL end marker') {
      assert.equal(f.a.sqlite.prepare('SELECT last_turn_ended_at FROM sessions WHERE id = ?')
        .get(TASK).last_turn_ended_at, null);
      f.a.sqlite.exec('DROP TRIGGER fail_goal_marker');
    }
    fail = false;
    const stream = new AbortController();
    t.after(() => stream.abort());
    const response = await f.connect(stream.signal);
    assert.equal((await f.resume()).status, 200);
    const update = (await readGoalPush(response)).payload.goal;
    if (continueGoal) assert.equal(update?.turnsUsed, 1);
    else assert.equal(update, null);
  });
}

test('a duplicate set during the continuation debounce leaves the accepted Goal running', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  terminal(f.live);
  assert.equal((await readGoalPush(response)).payload.goal?.turnsUsed, 1);
  const next = deferred();
  t.after(f.maker.onSent(() => next.resolve()));
  let replacing = true;
  let rejectedAttempts = 0;
  f.rejectSend(() => {
    if (!replacing) return false;
    rejectedAttempts++;
    return true;
  });
  const replacement = await f.set('Rejected replacement');
  replacing = false;
  assert.equal(replacement.status, 409);
  assert.equal(replacement.body.error.code, 'PRECONDITION_FAILED');
  assert.equal(rejectedAttempts, 0);
  await next.promise;
  assert.equal(f.live.sent.length, 2);
  assert.equal((await f.read()).body.result?.objective, 'Check fixture output');
});

test('busy and pre-dispatch refusal are typed preconditions', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.rejectSend(() => true);
  const refused = await f.set();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'PRECONDITION_FAILED');
  assert.equal((await f.read()).body.result, null);
  f.live.running = true;
  const busy = await f.set();
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error.code, 'PRECONDITION_FAILED');
  f.live.running = false;
});

test('stopping an ordinary task does not read Goal storage while another task has an accepted Goal', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const task = await f.maker.createSession({ id: OTHER_TASK, agentKind: 'claude-code' });
  await task.send('ordinary input');
  const db = f.a.client.drizzle;
  const select = db.select.bind(db);
  db.select = (...args) => {
    const builder = select(...args);
    const from = builder.from.bind(builder);
    builder.from = table => {
      if (table === sessionGoals) throw new Error('fixture EIO reading Goal storage');
      return from(table);
    };
    return builder;
  };
  t.after(() => { db.select = select; });
  assert.equal((await f.stop(OTHER_TASK)).status, 200);
  assert.equal(task.aborted, 1);
  assert.equal(f.live.isTurnRunning(), true);
});


test('an unsettled Goal keeps its turn marker when IM attempts a direct turn under the send lock', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.set()).status, 200);
  const marker = f.a.sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?');
  const settled = deferred();
  f.gateSettlement(outcome => { settled.resolve(); return outcome; });
  f.a.sqlite.exec(`
    CREATE TEMP TRIGGER fail_goal_marker BEFORE UPDATE OF last_turn_ended_at ON sessions
    BEGIN SELECT RAISE(FAIL, 'fixture EIO writing the turn end marker'); END
  `);
  terminal(f.live, 'complete');
  await settled.promise;
  assert.equal(marker.get(TASK).last_turn_ended_at, null);
  const before = marker.get(TASK);
  const failedResume = await f.resume();
  assert.ok(failedResume.status >= 400);
  assert.deepEqual(marker.get(TASK), before);
  f.a.sqlite.exec('DROP TRIGGER fail_goal_marker');
  const sendIm = () => withSendToSessionLock(TASK, async () => {
    await f.queue.beginImTurnUnderSendLock(TASK);
    return f.live.send('ordinary IM input', { origin: { kind: 'user', surface: 'im' } });
  });
  await assert.rejects(sendIm, /PRECONDITION_FAILED.*Goal/);
  assert.deepEqual(marker.get(TASK), before);
  assert.equal(f.live.sent.length, 1);

  const stream = new AbortController();
  t.after(() => stream.abort());
  const response = await f.connect(stream.signal);
  assert.equal((await f.resume()).status, 200);
  assert.equal((await readGoalPush(response)).payload.goal, null);
  assert.ok(marker.get(TASK).last_turn_ended_at >= before.active_turn_started_at);
  assert.equal((await sendIm()).accepted, true);
  assert.equal(f.live.sent.length, 2);
});

for (const reason of [CONTEXT_OVERFLOW_REASON, CODEX_HISTORY_OVERSIZED_REASON, UNSUPPORTED_REQUEST_OPTION_REASON]) {
  test('a Goal error never replays an ordinary input: ' + reason, { timeout: 10_000 }, async t => {
    const claims = [];
    const f = await fixture(t, undefined, { rollover: {
      claim(...args) { claims.push(args); return 'claimed'; },
      async tryRecover() { return true; },
    } });
    assert.equal((await f.set()).status, 200);
    const stream = new AbortController();
    t.after(() => stream.abort());
    const response = await f.connect(stream.signal);
    const identity = { sessionInstanceId: f.live.instanceId, sessionTurnGeneration: f.live.generation,
      turnOrigin: f.live.getCurrentTurnOrigin(), turnScope: 'foreground' };
    f.live.emit({ type: 'error', data: { message: 'Fixture recoverable error', reason, isTerminal: true }, ...identity });
    f.live.emit({ type: 'done', data: {}, ...identity });
    const update = (await readGoalPush(response)).payload.goal;
    assert.equal(update.status, 'blocked');
    assert.deepEqual(claims, []);
    assert.equal(f.live.sent.length, 1);
    assert.equal(f.a.client.drizzle.select().from(messages).all().filter(row => row.role === 'error').length, 1);
  });
}

for (const endWriteFails of [false, true]) {
  test('replacing a runtime after Goal started settles the undispatched marker, endWriteFails=' + endWriteFails, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const marker = f.a.sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?');
    if (endWriteFails) {
      f.a.sqlite.exec(
        "CREATE TEMP TRIGGER fail_goal_end BEFORE UPDATE OF last_turn_ended_at ON sessions BEGIN SELECT RAISE(FAIL, 'fixture EIO'); END",
      );
    }
    let replacement;
    f.afterMarkerStarted(async () => {
      replacement = await f.maker.createSession(f.live.options);
    });
    assert.equal((await f.set()).status, 500);
    assert.equal(f.live.sent.length + replacement.sent.length, 0);
    const beginIm = () => withSendToSessionLock(TASK, () => f.queue.beginImTurnUnderSendLock(TASK));
    const started = marker.get(TASK);
    assert.ok(started.active_turn_started_at > 0);
    if (endWriteFails) {
      assert.equal(started.last_turn_ended_at, null);
      await assert.rejects(beginIm, /PRECONDITION_FAILED.*Goal/);
      assert.deepEqual(marker.get(TASK), started);
      f.a.sqlite.exec('DROP TRIGGER fail_goal_end');
      assert.equal((await f.resume()).status, 200);
    }
    assert.ok(marker.get(TASK).last_turn_ended_at >= started.active_turn_started_at);
    await beginIm();
  });
}

test('a late foreground terminal cannot end a Goal before reservation', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const marker = f.a.sqlite.prepare('SELECT last_turn_ended_at FROM sessions WHERE id = ?');
  f.afterMarkerStarted(() => {
    f.live.emit({ type: 'done', data: {}, sessionInstanceId: f.live.instanceId,
      sessionTurnGeneration: f.live.generation, turnScope: 'foreground' });
  });
  assert.equal((await f.set()).status, 200);
  assert.equal(marker.get(TASK).last_turn_ended_at, null);
  assert.equal(f.live.sent.length, 1);
  assert.equal((await f.stop()).status, 200);
  assert.ok(marker.get(TASK).last_turn_ended_at > 0);
});

for (const refusal of ['before reserve', 'after reserve', 'throw after reserve']) {
  test('an undispatched Goal keeps its failed marker until Resume: ' + refusal, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    f.a.sqlite.exec(
      "CREATE TEMP TRIGGER fail_goal_end BEFORE UPDATE OF last_turn_ended_at ON sessions BEGIN SELECT RAISE(FAIL, 'fixture EIO'); END",
    );
    const marker = f.a.sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?');
    f.rejectSend(options => {
      if (refusal !== 'before reserve') options.onTurnReserved(f.live.generation + 1);
      if (refusal === 'throw after reserve') throw new Error('fixture provider throw');
      return true;
    });
    await f.set();
    const before = marker.get(TASK);
    assert.ok(before.active_turn_started_at > 0);
    assert.equal(before.last_turn_ended_at, null);
    const beginIm = () => withSendToSessionLock(TASK, () => f.queue.beginImTurnUnderSendLock(TASK));
    await assert.rejects(beginIm, /PRECONDITION_FAILED.*Goal/);
    assert.deepEqual(marker.get(TASK), before);
    assert.equal(f.live.sent.length, 0);

    f.a.sqlite.exec('DROP TRIGGER fail_goal_end');
    assert.equal((await f.resume()).status, 200);
    assert.ok(marker.get(TASK).last_turn_ended_at >= before.active_turn_started_at);
    await beginIm();
  });
}

for (const boundary of ['fast terminal and objective write failure', 'user Stop']) {
  test('the Goal end marker stays protected after ' + boundary, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const marker = f.a.sqlite.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?');
    f.a.sqlite.exec(`
      CREATE TEMP TRIGGER fail_goal_end BEFORE UPDATE OF last_turn_ended_at ON sessions
      BEGIN SELECT RAISE(FAIL, 'fixture EIO writing the turn end marker'); END
    `);
    const settled = deferred();
    f.gateSettlement(outcome => { settled.resolve(); return outcome; });
    if (boundary === 'user Stop') {
      assert.equal((await f.set()).status, 200);
      f.onAbort(() => terminal(f.live));
      assert.equal((await f.stop()).status, 200);
      assert.equal((await f.read()).body.result?.status, 'paused');
    } else {
      const received = deferred();
      const receipt = deferred();
      f.gateReceipt(result => { received.resolve(); return receipt.promise.then(() => result); });
      f.a.sqlite.exec(`
        CREATE TEMP TRIGGER fail_goal_objective BEFORE INSERT ON messages WHEN NEW.role = 'user'
        BEGIN SELECT RAISE(FAIL, 'fixture EIO writing Goal objective'); END
      `);
      const setting = f.set();
      await Promise.race([received.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
      terminal(f.live);
      await settled.promise;
      receipt.resolve();
      assert.equal((await setting).status, 500);
      assert.equal((await f.read()).body.result?.status, 'blocked');
    }
    await settled.promise;
    const before = marker.get(TASK);
    assert.equal(before.last_turn_ended_at, null);
    const sendIm = () => withSendToSessionLock(TASK, async () => {
      await f.queue.beginImTurnUnderSendLock(TASK);
      return f.live.send('ordinary IM input', { origin: { kind: 'user', surface: 'im' } });
    });
    await assert.rejects(sendIm, /PRECONDITION_FAILED.*Goal/);
    assert.deepEqual(marker.get(TASK), before);
    assert.equal(f.live.sent.length, 1);
    f.a.sqlite.exec('DROP TRIGGER fail_goal_end');
    assert.equal((await f.resume()).status, 200);
    assert.ok(marker.get(TASK).last_turn_ended_at >= before.active_turn_started_at);
    assert.equal((await sendIm()).accepted, true);
    assert.equal(f.live.sent.length, 2);
  });
}

for (const boundary of ['while the ended writer waits', 'inside the ended UPDATE builder']) {
  test('owner drain revokes a Goal end marker ' + boundary, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    assert.equal((await f.set()).status, 200);
    const marker = f.a.sqlite.prepare('SELECT last_turn_ended_at FROM sessions WHERE id = ?');
    assert.equal(marker.get(TASK).last_turn_ended_at, null);
    const pushes = f.pushes.length;
    const reached = deferred();
    const attempted = deferred();
    f.onMarkerAttempt(attempted.resolve);
    if (boundary === 'while the ended writer waits') {
      const release = deferred();
      t.after(release.resolve);
      f.gateHistory(() => { reached.resolve(); return release.promise; });
      terminal(f.live);
      await reached.promise;
      f.queue.beginStop();
      release.resolve();
    } else {
      const db = f.a.client.drizzle;
      const update = db.update.bind(db);
      db.update = table => {
        const builder = update(table);
        if (table === sessions) {
          const set = builder.set.bind(builder);
          builder.set = values => {
            if (Object.hasOwn(values, 'lastTurnEndedAt')) {
              f.queue.beginStop();
              reached.resolve();
            }
            return set(values);
          };
        }
        return builder;
      };
      t.after(() => { db.update = update; });
      terminal(f.live);
      await reached.promise;
    }
    await attempted.promise;
    assert.equal(marker.get(TASK).last_turn_ended_at, null);
    assert.equal((await f.read()).body.result?.turnsUsed, 0);
    assert.equal(f.pushes.length, pushes);
  });
}

test('goal controls bind the original writer through pause, edit, recovery and clear', async t => {
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  const f = await fixture(t, undefined, { admission: { profile: 'test', current: () => lease } });
  const stamp = { dataOwnerId: 'a', ownerGeneration: 1 };
  assert.equal((await f.set()).status, 200);
  const original = f.goal.controls(stamp);
  await original.pause(TASK);
  assert.equal((await f.read()).body.result.status, 'paused');
  await original.update({ sessionId: TASK, patch: { objective: 'Updated under original lease' } });
  lease = makeLease();
  await assert.rejects(original.clear(TASK), /admission changed/);
  assert.equal((await f.read()).body.result.objective, 'Updated under original lease');
  const next = f.goal.controls(stamp);
  await next.resume(TASK);
  await next.clear(TASK);
  assert.equal((await f.read()).body.result, null);
  lease = null;
  for (const action of [
    () => next.clear(TASK), () => next.pause(TASK), () => next.resume(TASK),
    () => next.update({ sessionId: TASK, patch: { objective: 'retired' } }),
  ]) await assert.rejects(action, /admission changed/);
  assert.throws(() => f.goal.controls(stamp), /admission changed/);
});

for (const [kind, limits, raisedLimits] of [
  ['turn', { maxTurns: 1, budgetTokens: null, noProgressLimit: 3 }, { maxTurns: 2, budgetTokens: null, noProgressLimit: 3 }],
  ['token', { maxTurns: null, budgetTokens: 100, noProgressLimit: 3 }, { maxTurns: null, budgetTokens: 300, noProgressLimit: 3 }],
]) {
  test(`setting a ${kind}-limited goal again preserves usage and stays budgetLimited until limits rise`, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    assert.equal((await f.set('Initial objective', limits)).status, 200);
    const stream = new AbortController();
    t.after(() => stream.abort());
    const response = await f.connect(stream.signal);
    const identity = { sessionInstanceId: f.live.instanceId, sessionTurnGeneration: f.live.generation,
      turnOrigin: f.live.getCurrentTurnOrigin(), turnScope: 'foreground' };
    f.live.emit({ type: 'text', data: { text: JSON.stringify({ goal_status: 'continue', reason: 'step 1' }) }, ...identity });
    f.live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 120 }, ...identity });
    f.live.emit({ type: 'done', data: {}, ...identity });
    const limited = (await readGoalPush(response)).payload.goal;
    assert.equal(limited.status, 'budgetLimited');
    assert.equal(limited.turnsUsed, 1);
    assert.equal(limited.tokensUsed, 120);
    const startedAt = limited.startedAt;
    assert.equal(f.live.sent.length, 1);

    assert.equal((await f.set('Revised objective', {
      maxTurns: null, budgetTokens: null, noProgressLimit: 3,
    })).status, 200);
    const afterReSet = (await f.read()).body.result;
    assert.equal(afterReSet.objective, 'Revised objective');
    assert.equal(afterReSet.status, 'budgetLimited');
    assert.equal(afterReSet.turnsUsed, 1);
    assert.equal(afterReSet.tokensUsed, 120);
    assert.equal(afterReSet.startedAt, startedAt);
    assert.equal(afterReSet.maxTurns, limits.maxTurns);
    assert.equal(afterReSet.budgetTokens, limits.budgetTokens);
    assert.equal(f.live.sent.length, 1);

    assert.equal((await f.set('Expanded objective', raisedLimits)).status, 200);
    const afterRaise = (await f.read()).body.result;
    assert.equal(afterRaise.objective, 'Expanded objective');
    assert.equal(afterRaise.status, 'active');
    assert.equal(afterRaise.turnsUsed, 1);
    assert.equal(afterRaise.tokensUsed, 120);
    assert.equal(afterRaise.startedAt, startedAt);
    assert.equal(afterRaise.maxTurns, raisedLimits.maxTurns);
    assert.equal(afterRaise.budgetTokens, raisedLimits.budgetTokens);
    assert.equal(f.live.sent.length, 2);
  });
}

for (const status of ['paused', 'blocked']) {
  test(`setting a ${status} goal again preserves accumulated turns and tokens`, { timeout: 10_000 }, async t => {
    const lease = { profile: 'test', assertCurrent() {} };
    const f = await fixture(t, undefined, { admission: { profile: 'test', current: () => lease } });
    assert.equal((await f.set('Initial objective', { maxTurns: 5, budgetTokens: 500, noProgressLimit: 3 })).status, 200);
    const stream = new AbortController();
    t.after(() => stream.abort());
    const response = await f.connect(stream.signal);
    const identity = { sessionInstanceId: f.live.instanceId, sessionTurnGeneration: f.live.generation,
      turnOrigin: f.live.getCurrentTurnOrigin(), turnScope: 'foreground' };
    f.live.emit({ type: 'text', data: { text: JSON.stringify({ goal_status: status === 'blocked' ? 'blocked' : 'continue', reason: 'step 1' }) }, ...identity });
    f.live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 80 }, ...identity });
    f.live.emit({ type: 'done', data: {}, ...identity });
    const afterTurn = (await readGoalPush(response)).payload.goal;
    assert.equal(afterTurn.turnsUsed, 1);
    assert.equal(afterTurn.tokensUsed, 80);
    const startedAt = afterTurn.startedAt;
    if (status === 'paused') {
      const controls = f.goal.controls({ dataOwnerId: 'a', ownerGeneration: 1 });
      await controls.pause(TASK);
    }
    assert.equal((await f.read()).body.result.status, status);

    if (status === 'paused') {
      assert.equal((await f.set('Revised paused objective', {
        maxTurns: null, budgetTokens: 1000, noProgressLimit: 3,
      })).status, 200);
      const edited = (await f.read()).body.result;
      assert.equal(edited.objective, 'Revised paused objective');
      assert.equal(edited.status, 'paused');
      assert.equal(edited.maxTurns, 5);
      assert.equal(edited.budgetTokens, 1000);
      assert.equal(edited.turnsUsed, 1);
      assert.equal(edited.tokensUsed, 80);
      assert.equal(edited.startedAt, startedAt);
      assert.equal(f.live.sent.length, 1);
    }

    assert.equal((await f.set('Continued objective')).status, 200);
    const resumed = (await f.read()).body.result;
    assert.equal(resumed.objective, 'Continued objective');
    assert.equal(resumed.status, 'active');
    assert.equal(resumed.turnsUsed, 1);
    assert.equal(resumed.tokensUsed, 80);
    assert.equal(resumed.startedAt, startedAt);
    assert.equal(resumed.maxTurns, 5);
    assert.equal(resumed.budgetTokens, status === 'paused' ? 1000 : 500);
  });
}

for (const mode of ['completed', 'cleared', 'seeded-complete']) {
  test(`setting a new goal after ${mode} starts usage from zero`, { timeout: 10_000 }, async t => {
    const lease = { profile: 'test', assertCurrent() {} };
    const f = await fixture(t, undefined, { admission: { profile: 'test', current: () => lease } });
    if (mode === 'seeded-complete') {
      f.a.client.drizzle.insert(sessionGoals).values({
        sessionId: TASK, objective: 'Finished objective', status: 'complete', agentKind: 'claude-code',
        maxTurns: 3, budgetTokens: 200, noProgressLimit: 2, turnsUsed: 3, tokensUsed: 180, startedAt: 10, updatedAt: 20,
      }).run();
    } else {
      assert.equal((await f.set('First objective', { maxTurns: 3, budgetTokens: 200, noProgressLimit: 2 })).status, 200);
      const stream = new AbortController();
      t.after(() => stream.abort());
      const response = await f.connect(stream.signal);
      const identity = { sessionInstanceId: f.live.instanceId, sessionTurnGeneration: f.live.generation,
        turnOrigin: f.live.getCurrentTurnOrigin(), turnScope: 'foreground' };
      f.live.emit({ type: 'text', data: { text: JSON.stringify({ goal_status: mode === 'completed' ? 'complete' : 'continue', reason: 'done' }) }, ...identity });
      f.live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 90 }, ...identity });
      f.live.emit({ type: 'done', data: {}, ...identity });
      await readGoalPush(response);
      if (mode === 'cleared') {
        const controls = f.goal.controls({ dataOwnerId: 'a', ownerGeneration: 1 });
        await controls.clear(TASK);
      }
      assert.equal((await f.read()).body.result, null);
    }

    assert.equal((await f.set('Fresh objective')).status, 200);
    const fresh = (await f.read()).body.result;
    assert.equal(fresh.objective, 'Fresh objective');
    assert.equal(fresh.status, 'active');
    assert.equal(fresh.turnsUsed, 0);
    assert.equal(fresh.tokensUsed, 0);
    assert.equal(fresh.maxTurns, 3);
    assert.equal(fresh.budgetTokens, null);
    assert.equal(fresh.noProgressLimit, 3);
  });
}

for (const change of ['cleared', 'completed', 'owner-switch']) {
  test(`re-setting a paused goal does not write stale usage back after concurrent ${change}`, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    f.a.client.drizzle.insert(sessionGoals).values({
      sessionId: TASK, objective: 'Old objective', status: 'paused', agentKind: 'claude-code',
      maxTurns: 5, budgetTokens: 500, noProgressLimit: 3, turnsUsed: 2, tokensUsed: 150, startedAt: 10, updatedAt: 20,
    }).run();
    const entered = deferred();
    const allow = deferred();
    f.gate(() => { entered.resolve(); return allow.promise; });
    const setting = f.set('Revised objective');
    await Promise.race([entered.promise, setting.then(reply => assert.fail(JSON.stringify(reply)))]);
    if (change === 'cleared') {
      f.a.client.drizzle.delete(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).run();
    } else if (change === 'completed') {
      f.a.client.drizzle.update(sessionGoals).set({ status: 'complete' }).where(eq(sessionGoals.sessionId, TASK)).run();
    } else {
      f.switchAccount();
    }
    allow.resolve();
    const reply = await setting;
    assert.equal(reply.status, 409);
    if (change === 'cleared') {
      assert.equal(f.a.client.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get(), undefined);
    } else if (change === 'completed') {
      assert.equal(f.a.client.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get()?.status, 'complete');
    } else {
      assert.equal(f.b.client.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get(), undefined);
      assert.equal(f.a.client.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get()?.objective, 'Old objective');
    }
  });
}

test('re-setting a budget-limited goal does not resurrect a concurrently cleared row', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const db = f.a.client.drizzle;
  db.insert(sessionGoals).values({
    sessionId: TASK, objective: 'Limited objective', status: 'budgetLimited', agentKind: 'claude-code',
    maxTurns: 1, budgetTokens: null, noProgressLimit: 3, turnsUsed: 1, tokensUsed: 120, startedAt: 10, updatedAt: 20,
  }).run();
  const update = db.update.bind(db);
  let deleted = false;
  db.update = table => {
    if (table === sessionGoals && !deleted) {
      deleted = true;
      db.delete(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).run();
    }
    return update(table);
  };
  t.after(() => { db.update = update; });
  const reply = await f.set('Revised objective');
  assert.equal(reply.status, 409);
  assert.equal(db.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get(), undefined);
  assert.equal(f.live.sent.length, 0);
});
