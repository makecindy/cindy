import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  botSessionLinks, messages, scheduleRuns, schedules, scheduleSessionLatestRuns, sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostScheduler } from './scheduler.ts';
import { hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';

const OWNER = 'owner-host-auto-resume';
const TASK = 'scheduled-resume-task';
const INTERRUPTION = { message: 'Upstream overloaded', reason: 'upstream-overload', isTerminal: true };
const STARTUP_FAILURE = 'connect ECONNREFUSED 127.0.0.1:9';

async function settle() {
  for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve));
}

async function settleUntil(done: () => unknown, what: string, timeoutMs = 15_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await done()) return;
    await settle();
  }
  assert.fail(`timed out waiting for ${what}`);
}

interface RunOptions { standalone?: boolean; startupFailures?: number }

async function scheduledRun(t: test.TestContext, { standalone = false, startupFailures }: RunOptions = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-auto-resume-'));
  const sqlite = new Database(path.join(dir, 'scheduler.db'));
  for (const table of [sessions, botSessionLinks, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) {
    const columns = Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(', ')})`);
  }
  const addTask = (id: string) => sqlite.prepare(`INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source,
    permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, 'Nightly', 'codex', 'gpt-6-astra', ?, 'project',
    'active', 'desktop', 'ask', 0, 1, 1)`).run(id, dir);
  addTask(TASK);
  configureUserDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: OWNER });
  const db = drizzle(sqlite);
  setCurrentDbClient({ sqlite, drizzle: db } as never, OWNER);

  const maker = Object.assign(createFakeMaker(), {
    isSessionAlive: (id: string) => maker.getSession(id) !== null,
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  });
  let starts = 0;
  let duringStart: { at: number; act: () => Promise<unknown> } | undefined;
  if (startupFailures !== undefined) {
    const createSession = maker.createSession.bind(maker);
    maker.createSession = async (opts: Parameters<typeof createSession>[0]) => {
      starts += 1;
      const failing = starts > 1 && starts <= startupFailures + 1;
      if (duringStart?.at === starts) await duringStart.act();
      if (failing) throw new Error(STARTUP_FAILURE);
      return createSession(opts);
    };
  }
  const owner = { id: OWNER };
  const row = { id: TASK, source: 'desktop', status: 'active', agentKind: 'codex', model: 'gpt-6-astra', providerId: null,
    workingDir: dir, permissionMode: 'ask', planModeEnabled: false };
  const createQueue = () => createInputQueue({
    getMaker: () => maker,
    getOwner: () => owner,
    hub: { publish() {} },
    sent() {},
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => ({ ...row, id }),
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    hasAssistantProgressAfter: async () => true,
    admitLocalRoute: async () => {},
    ...(startupFailures === undefined ? {} : {
      readModelGroupAutoSwitchMode: async () => 'enabled' as const,
      maybeApplySessionRuntimeFallback: async () => ({ session: null, outcome: 'switched' as const }),
    }),
  });
  const createScheduler = (queue: ReturnType<typeof createQueue>) => createHostScheduler({
    profileHold: queue.profileHoldReason,
    profileHoldGeneration: queue.profileHoldGeneration,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => queue.workingDirectoryRecovery()),
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async (opts: { id: string; permissionMode?: string }) => {
      if (opts.id !== TASK) addTask(opts.id);
      row.permissionMode = opts.permissionMode ?? row.permissionMode;
      return maker.createSession(opts);
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false,
      hasPendingInput: () => false, publish: () => {} },
    schedulerQueue: () => queue.schedulerQueue(),
    modelGroupStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
    resolveBoundModelGroup: async () => ({ kind: 'missing' }),
    commitBoundModelGroupDecision: () => {},
    remoteSourceName: () => null,
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree check'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({}),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: queue.wireHostSession,
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
  } as never);

  const queue = createQueue();
  const scheduler = createScheduler(queue);
  await scheduler.start({ maker: maker as never, getDb: () => db as never });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await scheduler.stop();
    await queue.dispose();
  };
  t.after(async () => {
    t.mock.timers.reset();
    await stop();
    clearCurrentDbClient();
    sqlite.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const engine = scheduler.mcp.getScheduler();
  const plan = await engine.create({
    name: 'nightly', prompt: 'long job', kind: 'cron', cronExpr: '0 3 * * *', timezone: 'UTC', agentKind: 'codex',
    useWorktree: false,
    ...(standalone ? { workspaceKind: 'dialogue', model: 'gpt-6-astra' } : { workspaceKind: 'project', workingDir: dir, targetSessionId: TASK }), notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);
  let finished = false;
  const start = () => {
    const fire = engine.runNow(plan.id).finally(() => { finished = true; });
    void fire.catch(() => {});
    return fire;
  };
  return { db, maker, queue, plan, engine, start, stop, createQueue, createScheduler,
    starts: () => starts,
    onStart: (at: number, act: () => Promise<unknown>) => { duringStart = { at, act }; },
    readRun: async () => (await engine.listRuns(plan.id))[0],
    isFinished: () => finished, finish: () => settleUntil(() => finished, 'the run to finish') };
}

async function interruptedRun(t: test.TestContext, standalone = false) {
  const base = await scheduledRun(t, { standalone });
  const { db, maker, queue, plan, engine, stop, createQueue, createScheduler } = base;
  await Promise.race([base.start(), settleUntil(() => [...maker.sessions.values()][0]?.sent.length === 1, 'the scheduled prompt')]);
  const [session] = maker.sessions.values();
  assert.ok(session, JSON.stringify((await engine.listRuns(plan.id))[0]));
  const emit = (event: { type: string; data: object }) => session.emit({ ...event,
    turnOrigin: session.getCurrentTurnOrigin(), sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const interrupt = async () => {
    emit({ type: 'text', data: { text: 'half done', isFinal: true } });
    emit({ type: 'error', data: INTERRUPTION });
    emit({ type: 'done', data: {} });
    await settle();
  };
  const resumed = async (sent: number) => {
    let ticks = 0;
    await settleUntil(() => {
      if (session.sent.length >= sent) return true;
      if (ticks < 100 && queue.projection(session.id).autoResumePending) {
        t.mock.timers.tick(500);
        ticks += 1;
      }
      return session.sent.length >= sent;
    }, 'the task continues by itself');
    assert.equal(session.sent.length, sent, 'the task continues by itself');
  };
  await interrupt();
  await settleUntil(() => queue.projection(session.id).autoResumePending, 'the interrupted task waits to continue');
  return { ...base, session, emit, interrupt, resumed,
    restart: async () => {
      await stop();
      const nextQueue = createQueue();
      const next = createScheduler(nextQueue);
      await next.start({ maker: maker as never, getDb: () => db as never });
      const run = (await next.mcp.getScheduler().listRuns(plan.id))[0];
      await next.stop();
      await nextQueue.dispose();
      return run;
    } };
}

test('an interrupted scheduled run stays open while its task continues, then succeeds with the final reply', { timeout: 60_000 }, async t => {
  const r = await interruptedRun(t);
  assert.equal((await r.readRun()).status, 'running');
  await r.resumed(2);
  assert.equal(r.isFinished(), false);
  r.emit({ type: 'text', data: { text: 'all done', isFinal: true } });
  r.emit({ type: 'done', data: {} });
  await r.finish();
  const run = await r.readRun();
  assert.equal(run.status, 'success', run.errorMsg);
  assert.equal(run.resultText, 'all done');
});

test('a scheduled run fails once when the continued turn fails for good', { timeout: 60_000 }, async t => {
  const r = await interruptedRun(t);
  await r.resumed(2);
  r.emit({ type: 'error', data: { message: 'invalid api key', isTerminal: true } });
  await r.finish();
  const run = await r.readRun();
  assert.equal(run.status, 'failed');
  assert.match(run.errorMsg ?? '', /invalid api key/);
});

for (const action of ['stop', 'new message', 'delete the task', 'clear the conversation', 'pause the automation'] as const) {
  test(`a scheduled run waiting to continue ends when the user chooses: ${action}`, { timeout: 60_000 }, async t => {
    const r = await interruptedRun(t);
    assert.equal(r.isFinished(), false);
    if (action === 'stop') await r.queue.stop(TASK, { keepQueue: false, pauseQueue: false });
    else if (action === 'new message') await r.queue.enqueue(TASK, { clientId: 'user', text: 'never mind' });
    else if (action === 'delete the task') await r.queue.disposeSession(TASK, { deleted: true });
    else if (action === 'clear the conversation') await r.queue.clearSession(TASK, Date.now());
    else {
      let paused = false;
      const pausing = r.engine.pause(r.plan.id).finally(() => { paused = true; });
      await settleUntil(() => { if (!paused) t.mock.timers.tick(100); return paused; }, 'the automation to pause');
      await pausing;
    }
    await r.finish();
    assert.equal((await r.readRun()).status, action === 'pause the automation' ? 'aborted' : 'failed');
    if (action === 'new message') {
      await settleUntil(() => r.session.sent.length >= 2, 'the user message to go out');
    }
    for (let i = 0; i < 60; i += 1) { t.mock.timers.tick(500); await settle(); }
    assert.deepEqual(r.session.sent.slice(1), action === 'new message' ? ['never mind'] : [], 'the old prompt never continues');
  });
}

test('a Host restart during the wait leaves an interrupted run that can continue, not a failed one', { timeout: 60_000 }, async t => {
  const r = await interruptedRun(t);
  const run = await r.restart();
  assert.equal(run.status, 'interrupted');
  assert.equal(run.errorMsg, 'app restarted');
});

test('an event arriving while the task continues waits instead of starting a second run', { timeout: 60_000 }, async t => {
  const r = await interruptedRun(t, true);
  await r.resumed(2);
  const second = await Promise.race([
    r.engine.dispatchEvent(r.plan.id, { kind: 'webhook', webhook: { events: [{ deliveryId: 'd1', event: 'push' }], omitted: 0 }, onRunCreated: async () => {} } as never),
    settleUntil(() => r.maker.sessions.size === 2, 'a second task').then(() => ({ deferred: false })),
  ]);
  assert.equal(second.deferred, true);
  assert.equal(r.maker.sessions.size, 1);
  assert.equal((await r.engine.listRuns(r.plan.id)).length, 1);
});

async function startupRetryRun(t: test.TestContext, startupFailures: number) {
  const r = await scheduledRun(t, { startupFailures });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const advance = async (done: () => unknown, what: string, stepMs = 10, steps = 3_000) => {
    let ticks = 0;
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      if (await done()) return;
      const projection = r.queue.projection(TASK);
      if (ticks < steps && (!projection.turnInProgress || projection.autoResumePending)) {
        t.mock.timers.tick(stepMs);
        ticks += 1;
      }
      for (let k = 0; k < 10; k += 1) await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  return { ...r, advance,
    say: (extra: object = {}) => r.queue.enqueue(TASK, { clientId: 'user', text: 'and then this', ...extra }),
    session: () => r.maker.sessions.get(TASK),
    sent: () => (r.maker.sessions.get(TASK)?.sent ?? []).map((text: unknown) => String(text).split('\n')[0]),
    queued: () => r.queue.projection(TASK).pendingQueue.map((item: { clientId: string }) => item.clientId === 'user' ? 'user' : 'scheduled') };
}

for (const [message, extra] of [['a message sent', {}], ['an automatic message arriving', { silent: true }]] as const) test(`${message} while the scheduled task is still starting does not end a run whose prompt then goes out`, { timeout: 60_000 }, async t => {
  const r = await startupRetryRun(t, 5);
  r.onStart(4, () => r.say(extra));
  void r.start();
  await r.advance(() => r.sent().length === 1, 'the scheduled prompt');
  assert.deepEqual(r.sent(), ['long job']);
  assert.deepEqual(r.queued(), ['user']);
  assert.equal(r.isFinished(), false);
  assert.equal((await r.readRun()).status, 'running');
  const session = r.session()!;
  for (const event of [{ type: 'text', data: { text: 'all done', isFinal: true } }, { type: 'done', data: {} }]) {
    session.emit({ ...event, turnOrigin: session.getCurrentTurnOrigin(), sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  }
  await r.advance(() => r.isFinished() && r.sent().length === 2, 'the run to finish and the message to go out');
  const run = await r.readRun();
  assert.equal(run.status, 'success', run.errorMsg);
  assert.equal(run.resultText, 'all done');
  assert.deepEqual(r.sent(), ['long job', 'and then this']);
});

test('a message sent while the scheduled task keeps failing to start leaves the run open until its prompt is withdrawn', { timeout: 60_000 }, async t => {
  const r = await startupRetryRun(t, 49);
  const outcomes: string[] = [];
  for (const type of ['failed', 'deferred'] as const) r.engine.on(type as 'failed', () => { outcomes.push(type); });
  r.onStart(11, r.say);
  void r.start();
  await r.advance(() => r.starts() === 50 && r.queue.projection(TASK).error, 'the retries to run out');
  assert.deepEqual(r.queued(), ['scheduled', 'user']);
  assert.deepEqual(outcomes, []);
  assert.equal((await r.readRun()).status, 'running');
  await r.advance(() => r.isFinished(), 'the run to be put off', 30_000, 80);
  assert.deepEqual(outcomes, ['deferred']);
  await r.advance(() => r.sent().length === 1, 'the message');
  assert.deepEqual(r.sent(), ['and then this']);
  assert.deepEqual(r.queued(), []);
});

test('a message sent between two start attempts ends the run and withdraws its prompt', { timeout: 60_000 }, async t => {
  const r = await startupRetryRun(t, 2);
  void r.start();
  await r.advance(() => r.starts() === 3 && r.queue.projection(TASK).autoResumePending, 'the wait before the next attempt');
  await r.say();
  await r.advance(() => r.isFinished() && r.sent().length === 1, 'the run to finish and the message to go out');
  assert.equal((await r.readRun()).status, 'failed');
  for (let i = 0; i < 60; i += 1) { t.mock.timers.tick(500); await settle(); }
  assert.deepEqual(r.sent(), ['and then this']);
  assert.deepEqual(r.queued(), []);
});

test('stopping the task after a message during its start still ends the run', { timeout: 60_000 }, async t => {
  const r = await startupRetryRun(t, 49);
  r.onStart(4, r.say);
  void r.start();
  await r.advance(() => r.starts() === 4 && r.queue.projection(TASK).autoResumePending, 'the next wait');
  assert.equal((await r.readRun()).status, 'running');
  await r.queue.stop(TASK, { keepQueue: false, pauseQueue: false });
  await r.advance(() => r.isFinished(), 'the run to finish');
  assert.equal((await r.readRun()).status, 'aborted');
  const starts = r.starts();
  for (let i = 0; i < 60; i += 1) { t.mock.timers.tick(500); await settle(); }
  assert.equal(r.starts(), starts);
  assert.deepEqual(r.sent(), []);
});
