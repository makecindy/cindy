import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Scheduler, type Schedule, type ScheduleRun, type ScheduleRunner } from '@cindy/maker-scheduler';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { readCompanionFailoverSnapshot } from '../../../desktop/src/main/localDb/companionFailoverSnapshot.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { setSessionInterruptionBootAtForTests } from '../../../desktop/src/main/localDb/sessionInterruptionBoot.js';
import { messages, scheduleRuns, schedules, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { AgentInputCoordinator, markManualSchedulerContinuation } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { createNetworkRecoveryStore } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.js';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostScheduler } from './scheduler.js';
import { createStartupResumeCore, hostStartupResumePorts, type StartupResumeCorePorts } from './startupResumeCore.js';
import {
  createStartupResumeDispatcher,
  startupResumeQueuePorts,
  type StartupResumeDispatcherPorts,
  type StartupResumeInputQueue,
} from './startupResumeDispatcher.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const BOOT_BASE_MS = Date.now() - 30_000;

interface SentWire {
  sessionId: string;
  text: string;
}

class FakeClock {
  constructor(private currentMs: number) {}
  now(): number { return this.currentMs; }
  timers: Array<{ at: number; fn: () => void }> = [];
  advance(ms: number): void { this.currentMs += ms; }
  fire(): void {
    const due = this.timers.filter(x => x.at <= this.currentMs);
    this.timers = this.timers.filter(x => x.at > this.currentMs);
    for (const d of due) d.fn();
  }
}

function makeCoordinator(sent: SentWire[]) {
  return new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    emitProjection: () => {},
    isTurnRunning: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex' as const,
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async () => undefined,
    sendToAgent: async (sessionId, wire) => {
      sent.push({ sessionId, text: JSON.stringify(wire) });
      return {} as never;
    },
    steerToAgent: async () => {},
    abortSession: async () => {},
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: sessionId => loadAgentInputQueueSnapshotState(sessionId),
    getPersistedClientIds: getPersistedInputClientIds,
  });
}

async function createDbHarness(t: TestContext, ownerId = 'owner-a') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fast-restart-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const clients: DbClient[] = [];
  const open = async (owner = ownerId) => {
    const opened = await openOwnerDatabase({
      userDataDir: root, ownerId: owner, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({
      db: opened.db,
      drizzle: opened.drizzle,
      dispose: async () => { opened.db.close(); },
    });
    clients.push(client);
    return client;
  };
  const primary = await open(ownerId);
  clearCurrentDbClient();
  setCurrentDbClient(primary, ownerId);
  t.after(async () => {
    clearCurrentDbClient();
    for (const c of clients) await c.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, primary, open };
}

function seedScheduledSession(
  client: DbClient,
  opts: {
    scheduleId: string;
    runId: string;
    sessionId: string;
    firedAt: number;
    heartbeatAt: number;
    runStatus?: ScheduleRun['status'];
    scheduleStatus?: Schedule['status'];
    errorMsg?: string | null;
  },
) {
  const { scheduleId, runId, sessionId, firedAt, heartbeatAt } = opts;
  client.drizzle.insert(sessions).values({
    id: sessionId,
    source: 'scheduler',
    status: 'active',
    title: `sched-${sessionId}`,
    workingDir: '/project',
    agentKind: 'codex',
    model: 'gpt-5',
    activeTurnStartedAt: firedAt + 10,
    lastTurnEndedAt: firedAt,
    createdAt: firedAt,
    updatedAt: firedAt,
  }).run();
  client.drizzle.insert(messages).values({
    id: `msg-${runId}`,
    clientId: `msg-${runId}`,
    sessionId,
    role: 'user',
    content: JSON.stringify('scheduled prompt'),
    agentMeta: JSON.stringify({ origin: { kind: 'scheduler', scheduleId, runId } }),
    createdAt: firedAt + 10,
  }).run();
  client.drizzle.insert(schedules).values({
    id: scheduleId,
    name: `schedule-${scheduleId}`,
    prompt: 'scheduled prompt',
    kind: 'cron',
    cronExpr: '0 0 * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'codex',
    useWorktree: false,
    persistentSession: true,
    targetSessionId: sessionId,
    workingDir: '/project',
    status: opts.scheduleStatus ?? 'active',
    notifyDesktop: false,
    notifyFeishu: false,
    nextFireAt: firedAt + 3_600_000,
    createdAt: firedAt - 1000,
    updatedAt: firedAt - 1000,
  }).run();
  client.drizzle.insert(scheduleRuns).values({
    id: runId,
    scheduleId,
    sessionId,
    firedAt,
    heartbeatAt,
    status: opts.runStatus ?? 'running',
    errorMsg: opts.errorMsg ?? null,
  }).run();
}

function seedOrdinarySession(client: DbClient, sessionId: string, startedAt: number) {
  client.drizzle.insert(sessions).values({
    id: sessionId,
    source: 'desktop',
    status: 'active',
    title: `ordinary-${sessionId}`,
    workingDir: '/project',
    agentKind: 'codex',
    model: 'gpt-5',
    activeTurnStartedAt: startedAt,
    lastTurnEndedAt: startedAt - 10,
    createdAt: startedAt - 100,
    updatedAt: startedAt,
  }).run();
  client.drizzle.insert(messages).values({
    id: `msg-${sessionId}`,
    clientId: `msg-${sessionId}`,
    sessionId,
    role: 'user',
    content: JSON.stringify('ordinary user prompt'),
    createdAt: startedAt,
  }).run();
}

const runStatus = (client: DbClient, runId: string) =>
  client.drizzle.select().from(scheduleRuns).where(eq(scheduleRuns.id, runId)).get()?.status;

interface HostNode {
  storage: DrizzleScheduleStorage;
  scheduler: Scheduler;
  coordinator: AgentInputCoordinator;
  core: ReturnType<typeof createStartupResumeCore>;
  sent: SentWire[];
  enqueued: Array<{ sessionId: string; originRunId?: string }>;
  state: {
    enabled: boolean;
    declared: boolean;
    canStart: boolean;
    held: boolean;
    holdGeneration: number;
    scope: string;
    db: unknown;
    cancelSession: ((id: string) => void) | null;
  };
  stop(): Promise<void>;
}

function makeClockTimers(clock: FakeClock) {
  return {
    setTimer: (fn: () => void, delayMs: number) => {
      if (delayMs === 15_000) {
        const entry = { at: clock.now() + delayMs, fn };
        clock.timers.push(entry);
        return entry;
      }
      const timer = setTimeout(fn, delayMs >= 25_000 ? delayMs : 0);
      timer.unref?.();
      return timer;
    },
    clearTimer: (handle: unknown) => {
      const idx = clock.timers.indexOf(handle as { at: number; fn: () => void });
      if (idx >= 0) {
        clock.timers.splice(idx, 1);
        return;
      }
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
}

function createHostNode(
  t: TestContext,
  root: string,
  client: DbClient,
  clock: FakeClock,
  opts?: { scope?: string },
): HostNode {
  const sent: SentWire[] = [];
  const enqueued: Array<{ sessionId: string; originRunId?: string }> = [];
  const coordinator = makeCoordinator(sent);
  const storage = new DrizzleScheduleStorage(() => client.drizzle, () => {});
  const state = {
    enabled: true,
    declared: true,
    canStart: true,
    held: false,
    holdGeneration: 0,
    scope: opts?.scope ?? 'owner-a',
    db: client as unknown,
    cancelSession: null as ((id: string) => void) | null,
  };

  let core!: ReturnType<typeof createStartupResumeCore>;
  const noopRunner: ScheduleRunner = {
    fire: async () => ({ sessionId: '', resultText: 'noop' }),
  };

  const scheduler = new Scheduler({
    storage,
    runner: noopRunner,
    clock,
    logger: quiet,
    tickIntervalMs: 60_000,
  });

  const networkWaits = createNetworkRecoveryStore({
    filePath: () => path.join(root, `network-${Math.random().toString(36).slice(2)}.json`),
    scopeKey: () => state.scope,
    log: quiet,
  });
  const usageLimitWaits = createUsageLimitRecoveryStore({
    filePath: () => path.join(root, `usage-${Math.random().toString(36).slice(2)}.json`),
    scopeKey: () => state.scope,
    log: quiet,
  });

  const coordinatorView = {
    canResumeStartupInterruptedTurn: (id: string) => coordinator.canResumeStartupInterruptedTurn(id),
    getGeneration: (id: string) => coordinator.getGeneration(id),
  };

  const dispatcherPorts: StartupResumeDispatcherPorts = {
    bindCancelStartupWait: (cancel) => {
      state.cancelSession = (id: string) => { void cancel(id, () => {}); };
    },
    coordinator: () => coordinatorView,
    ensureQueueRestored: async (id) => { await coordinator.ensureQueueRestored(id); },
    isTurnRunning: () => false,
    readRow: (id) => getSessionRowSnapshot(id),
    networkWaits: () => networkWaits,
    usageLimitWaits: () => usageLimitWaits,
    isSharedTaskActive: () => false,
    goalOwnsProbe: async () => false,
    companionShadow: () => () => false,
    readCompanion: (id, isShadowed) => readCompanionFailoverSnapshot(id, isShadowed),
    readQueue: async (id) => (await loadAgentInputQueueSnapshotState(id, { repair: false })).items,
    scope: () => state.scope,
    isBoundaryPending: () => false,
    async resumeScheduled(sessionId, item, isCurrent, enqueue) {
      const continuationRunner: ScheduleRunner = {
        fire: async (schedule, ctx) => {
          if (!isCurrent()) throw new Error('Startup continuation was superseded');
          const continuation = markManualSchedulerContinuation({
            ...item,
            origin: { kind: 'scheduler', scheduleId: schedule.id, scheduleName: schedule.name, runId: ctx.runId },
          });
          await enqueue(continuation);
          client.drizzle.update(sessions).set({ lastTurnEndedAt: clock.now() + 100 }).where(eq(sessions.id, sessionId)).run();
          return { sessionId, resultText: `resumed:${ctx.runId}` };
        },
      };
      if (await scheduler.hasRunningRunForSession(sessionId)) return isCurrent() ? 'deferred' : null;
      if (!isCurrent()) return null;
      const resumed = await scheduler.resumeInterruptedRun(sessionId, continuationRunner);
      if (resumed || !isCurrent()) return resumed ?? null;
      return (await scheduler.hasRunningRunForSession(sessionId)) && isCurrent() ? 'deferred' : null;
    },
    enqueue: async (id, item, isCurrent) => {
      const ok = isCurrent() && coordinator.enqueueStartupInterruptedContinuation(id, item);
      if (ok) {
        enqueued.push({
          sessionId: id,
          originRunId: item.origin?.kind === 'scheduler' ? item.origin.runId : undefined,
        });
      }
      return ok;
    },
    releaseRestored: async (id) => coordinator.resumeRestoredQueueForStartup(id),
    probeUrl: () => null,
    fetch: async () => ({ status: 200 }),
    log: () => {},
  };

  const dispatcher = createStartupResumeDispatcher(dispatcherPorts);
  const basePorts = hostStartupResumePorts({
    dispatcher,
    profileDir: root,
    isHeld: () => state.held,
    holdGeneration: () => state.holdGeneration,
    isDeclared: () => state.declared,
    canStart: () => state.canStart,
    companionShadow: () => () => false,
    waitForCompanionShadow: async () => () => false,
    publish: () => {},
    log: quiet,
  });

  const corePorts: StartupResumeCorePorts = {
    ...basePorts,
    scope: () => state.scope,
    db: () => state.db,
    isEnabled: () => state.enabled,
    ...makeClockTimers(clock),
  };
  core = createStartupResumeCore(corePorts);

  const stop = async () => {
    core.cancel();
    await scheduler.stop({ interrupted: true });
  };
  t.after(stop);
  return { storage, scheduler, coordinator, core, sent, enqueued, state, stop };
}

async function setupScheduledScenario(
  t: TestContext,
  suffix: string,
  opts?: {
    now?: number;
    seed?: boolean;
    autoStart?: boolean;
    beforeStart?: (primary: DbClient, now: number, ids: { scheduleId: string; runId: string; sessionId: string }) => void;
  },
) {
  const { root, primary, open } = await createDbHarness(t);
  const now = opts?.now ?? BOOT_BASE_MS;
  const clock = new FakeClock(now);
  setSessionInterruptionBootAtForTests(now);
  const ids = { scheduleId: `sch-${suffix}`, runId: `run-${suffix}`, sessionId: `sess-${suffix}` };
  if (opts?.seed !== false) {
    seedScheduledSession(primary, { ...ids, firedAt: now - 5_000, heartbeatAt: now - 3_000 });
  }
  opts?.beforeStart?.(primary, now, ids);
  const host = createHostNode(t, root, primary, clock);
  await host.scheduler.start();
  if (opts?.autoStart !== false) {
    host.core.start();
    await settleScheduled(host);
  }
  return { root, primary, open, now, clock, host, ...ids };
}

async function flushAsync(turns = 20) {
  for (let i = 0; i < turns; i += 1) await new Promise(r => setImmediate(r));
}

async function advanceWithTicks(clock: FakeClock, schedulers: Scheduler[], totalMs: number, stepMs = 15_500) {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    clock.advance(step);
    remaining -= step;
    await Promise.all(schedulers.map(s => s.tick()));
    clock.fire();
    await flushAsync();
  }
}

async function eventually(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function settleScheduled(node: HostNode) {
  await node.core.settled();
  await flushAsync();
}

test('1. fast restart defers unswept running scheduled run while staying pending, then resumes with runId after 60s sweep', async (t) => {
  const { primary, now, clock, host, runId, sessionId } = await setupScheduledScenario(t, '1');

  assert.equal(host.sent.length, 0);
  assert.equal(runStatus(primary, runId), 'running');
  assert.equal(host.core.receiptId(sessionId), null);
  assert.equal(host.core.isAutoContinuePending(sessionId, now - 4_990), true);
  assert.deepEqual(await host.core.candidates(), []);

  await advanceWithTicks(clock, [host.scheduler], 90_000);
  await settleScheduled(host);
  await eventually(() => host.sent.length >= 1, 'swept scheduled run resume');

  assert.equal(host.sent.length, 1);
  assert.equal(host.enqueued.length, 1);
  assert.equal(host.enqueued[0]?.sessionId, sessionId);
  assert.equal(host.enqueued[0]?.originRunId, runId);
  const runAfterSweep = primary.drizzle.select().from(scheduleRuns).where(eq(scheduleRuns.id, runId)).get();
  assert.equal(runAfterSweep?.status, 'success');
  assert.equal(runAfterSweep?.resultText, `resumed:${runId}`);
});

test('2a. concurrent sweep and startup resume in the same process never continue the same run twice', async (t) => {
  const { primary, clock, host, runId } = await setupScheduledScenario(t, 'race', { autoStart: false });

  await advanceWithTicks(clock, [host.scheduler], 58_000);
  host.core.start();
  await Promise.all([
    advanceWithTicks(clock, [host.scheduler], 35_000),
    host.core.settled(),
  ]);
  await settleScheduled(host);
  await eventually(() => host.sent.length >= 1, 'concurrent sweep/startup resume');

  assert.equal(host.sent.length, 1);
  assert.equal(host.enqueued.length, 1);
  assert.equal(host.enqueued[0]?.originRunId, runId);
  assert.equal(runStatus(primary, runId), 'success');
});

test('2b. Desktop and Host sharing the same SQLite DB never continue the same swept run twice', async (t) => {
  const { root, primary, open, clock, host: hostA, runId } = await setupScheduledScenario(t, 'shared', { autoStart: false });
  const peerDb = await open('owner-a');
  const desktopB = createHostNode(t, root, peerDb, clock);
  await desktopB.scheduler.start();

  hostA.core.start();
  desktopB.core.start();
  await Promise.all([settleScheduled(hostA), settleScheduled(desktopB)]);
  assert.equal(hostA.sent.length + desktopB.sent.length, 0);

  await advanceWithTicks(clock, [hostA.scheduler, desktopB.scheduler], 90_000);
  await Promise.all([settleScheduled(hostA), settleScheduled(desktopB)]);
  await eventually(() => hostA.sent.length + desktopB.sent.length >= 1, 'shared-DB single resume');

  const totalSent = [...hostA.sent, ...desktopB.sent];
  const totalEnqueued = [...hostA.enqueued, ...desktopB.enqueued];
  assert.equal(totalSent.length, 1);
  assert.equal(totalEnqueued.length, 1);
  assert.equal(totalEnqueued[0]?.originRunId, runId);
  assert.equal(runStatus(primary, runId), 'success');
});

test('3. never steals a live peer process run and stops retrying after max cap when heartbeat persists', async (t) => {
  const { primary, open, now, clock, host, runId, sessionId } = await setupScheduledScenario(t, 'live');
  const peerDb = await open('owner-a');
  const liveStorage = new DrizzleScheduleStorage(() => peerDb.drizzle, () => {});
  assert.equal(host.sent.length, 0);
  assert.equal(host.core.isAutoContinuePending(sessionId, now - 4_990), true);

  for (let step = 0; step < 20; step += 1) {
    clock.advance(15_000);
    await liveStorage.touchRunHeartbeats([runId], clock.now());
    await host.scheduler.tick();
    clock.fire();
    await flushAsync();
  }
  await settleScheduled(host);

  assert.equal(clock.timers.length, 0);
  assert.equal(host.sent.length, 0);
  assert.equal(runStatus(primary, runId), 'running');
  assert.equal(host.core.isAutoContinuePending(sessionId, now - 4_990), false);
});

test('4. state changes during deferral block resume without hanging and desktop hold follows claim ownership', async (t) => {
  const blockedScenarios = [
    'user-message-in-process',
    'user-message-db-only',
    'paused',
    'deleted',
    'account-switch',
    'auto-resume-off',
  ] as const;

  for (const scenario of blockedScenarios) {
    await t.test(scenario, async (st) => {
      const { primary, now, clock, host, scheduleId, sessionId } = await setupScheduledScenario(st, scenario);
      assert.equal(host.sent.length, 0);

      if (scenario === 'user-message-in-process') {
        host.coordinator.stop(sessionId);
        host.state.cancelSession?.(sessionId);
      } else if (scenario === 'user-message-db-only') {
        primary.drizzle.insert(messages).values({
          id: `user-msg-${scenario}`, clientId: `user-msg-${scenario}`, sessionId,
          role: 'user', content: JSON.stringify('manual follow-up'), createdAt: now + 10_000,
        }).run();
      } else if (scenario === 'paused') {
        primary.drizzle.update(schedules).set({ status: 'paused' }).where(eq(schedules.id, scheduleId)).run();
      } else if (scenario === 'deleted') {
        primary.drizzle.delete(schedules).where(eq(schedules.id, scheduleId)).run();
      } else if (scenario === 'account-switch') {
        host.state.scope = 'owner-b';
        host.core.cancel();
      } else if (scenario === 'auto-resume-off') {
        host.state.enabled = false;
      }

      await advanceWithTicks(clock, [host.scheduler], 105_000);
      await settleScheduled(host);
      assert.equal(host.sent.length, 0, `${scenario} must not auto-resume`);
      assert.equal(host.enqueued.length, 0, `${scenario} must not enqueue continuation`);
    });
  }

  await t.test('desktop-hold released without Desktop claiming resumes once with original runId', async (st) => {
    const { primary, clock, host, runId } = await setupScheduledScenario(st, 'hold-unclaimed');
    assert.equal(host.sent.length, 0);

    host.state.held = true;
    host.state.holdGeneration += 1;
    await advanceWithTicks(clock, [host.scheduler], 90_000);
    await settleScheduled(host);
    assert.equal(host.sent.length, 0, 'must not resume while Desktop holds Host');
    assert.equal(runStatus(primary, runId), 'interrupted');

    host.state.held = false;
    host.state.holdGeneration += 1;
    host.core.resumeAfterHold();
    await eventually(() => host.sent.length >= 1, 'resume after hold released unclaimed');
    await settleScheduled(host);

    assert.equal(host.sent.length, 1);
    assert.equal(host.enqueued.length, 1);
    assert.equal(host.enqueued[0]?.originRunId, runId);
    assert.equal(runStatus(primary, runId), 'success');
  });

  await t.test('desktop-hold released after Desktop already claimed the run does not resume again on Host', async (st) => {
    const { root, primary, open, clock, host, runId } = await setupScheduledScenario(st, 'hold-claimed');
    const desktopDb = await open('owner-a');
    const desktop = createHostNode(st, root, desktopDb, clock);
    await desktop.scheduler.start();
    assert.equal(host.sent.length, 0);

    host.state.held = true;
    host.state.holdGeneration += 1;
    desktop.core.start();
    await advanceWithTicks(clock, [host.scheduler, desktop.scheduler], 90_000);
    await eventually(() => desktop.sent.length >= 1, 'Desktop claims run during hold');
    await Promise.all([settleScheduled(host), settleScheduled(desktop)]);
    assert.equal(desktop.sent.length, 1);
    assert.equal(desktop.enqueued[0]?.originRunId, runId);
    assert.equal(host.sent.length, 0);
    assert.equal(runStatus(primary, runId), 'success');

    host.state.held = false;
    host.state.holdGeneration += 1;
    host.core.resumeAfterHold();
    await advanceWithTicks(clock, [host.scheduler], 45_000);
    await settleScheduled(host);
    assert.equal(host.sent.length, 0, 'Host must not resume a run Desktop already claimed');
    assert.equal(host.enqueued.length, 0);
  });
});

test('5. a second Host restart before the 60s sweep still recovers cleanly after sweep', async (t) => {
  const { root, primary, clock, host: host2, runId, sessionId } = await setupScheduledScenario(t, '2nd');
  assert.equal(host2.sent.length, 0);

  await advanceWithTicks(clock, [host2.scheduler], 30_000);
  await host2.stop();

  clock.advance(3_000);
  setSessionInterruptionBootAtForTests(clock.now());
  const host3 = createHostNode(t, root, primary, clock);
  await host3.scheduler.start();
  host3.core.start();
  await settleScheduled(host3);
  assert.equal(host3.sent.length, 0);

  await advanceWithTicks(clock, [host3.scheduler], 90_000);
  await settleScheduled(host3);
  await eventually(() => host3.sent.length >= 1, 'host3 swept resume');

  assert.equal(host3.sent.length, 1);
  assert.equal(host3.enqueued.length, 1);
  assert.equal(host3.enqueued[0]?.sessionId, sessionId);
  assert.equal(host3.enqueued[0]?.originRunId, runId);
  assert.equal(runStatus(primary, runId), 'success');
});

test('6. unrelated ordinary sessions still auto-resume immediately at startup unchanged', async (t) => {
  const { primary, clock, host, runId, sessionId } = await setupScheduledScenario(t, 'mix', {
    beforeStart: (db, now) => { seedOrdinarySession(db, 'sess-ordinary', now - 4_000); },
  });

  await eventually(() => host.sent.length >= 1, 'ordinary session startup resume');
  assert.equal(host.sent.length, 1);
  assert.equal(host.enqueued.length, 1);
  assert.equal(host.enqueued[0]?.sessionId, 'sess-ordinary');
  assert.equal(host.enqueued[0]?.originRunId, undefined);
  assert.equal(runStatus(primary, runId), 'running');

  await advanceWithTicks(clock, [host.scheduler], 90_000);
  await settleScheduled(host);
  await eventually(() => host.sent.length >= 2, 'swept scheduled session resume');
  assert.equal(host.sent.length, 2);
  assert.equal(host.enqueued.length, 2);
  assert.equal(host.enqueued[1]?.sessionId, sessionId);
  assert.equal(host.enqueued[1]?.originRunId, runId);
});

test('7. does not take over another process run started after this boot when its heartbeat stalls', async (t) => {
  const { primary, clock, host } = await setupScheduledScenario(t, 'other-proc', { now: Date.now(), seed: false });

  await advanceWithTicks(clock, [host.scheduler], 90_000);
  seedScheduledSession(primary, {
    scheduleId: 'sch-other-proc', runId: 'run-other-proc', sessionId: 'sess-other-proc',
    firedAt: clock.now(), heartbeatAt: clock.now(),
  });
  await advanceWithTicks(clock, [host.scheduler], 105_000);
  await settleScheduled(host);

  assert.equal(runStatus(primary, 'run-other-proc'), 'interrupted');
  assert.equal(host.sent.length, 0);
  assert.equal(host.enqueued.length, 0);
});

test('8. does not auto-resume a scheduled run awaiting ask_user answer after fast restart', async (t) => {
  const { primary, clock, host, runId } = await setupScheduledScenario(t, 'ask', {
    now: Date.now(),
    beforeStart: (db, now, ids) => {
      db.drizzle.insert(messages).values({
        id: 'msg-ask', clientId: 'msg-ask', sessionId: ids.sessionId, role: 'ask_user',
        content: JSON.stringify({ requestId: 'q1', questions: [{ question: 'Deploy now?' }], status: 'pending' }),
        createdAt: now - 4_000,
      }).run();
    },
  });

  await advanceWithTicks(clock, [host.scheduler], 105_000);
  await settleScheduled(host);

  assert.equal(runStatus(primary, runId), 'interrupted');
  assert.equal(host.sent.length, 0);
  assert.equal(host.enqueued.length, 0);
});

test('9. toggling auto-resume off during retry await stops resume and arms no further retry timer', async (t) => {
  const { primary, clock, host, runId } = await setupScheduledScenario(t, 'toggle-mid');
  assert.equal(host.sent.length, 0);

  for (let i = 0; i < 5; i += 1) {
    clock.advance(15_000);
    await host.scheduler.tick();
  }
  await flushAsync(40);
  assert.equal(runStatus(primary, runId), 'interrupted');

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const origHasRunning = host.scheduler.hasRunningRunForSession.bind(host.scheduler);
  let gated = false;
  host.scheduler.hasRunningRunForSession = async (sid: string) => {
    if (!gated) {
      gated = true;
      entered.resolve();
      await release.promise;
    }
    return origHasRunning(sid);
  };

  clock.fire();
  await entered.promise;
  host.state.enabled = false;
  release.resolve();
  await flushAsync(40);
  await settleScheduled(host);

  assert.equal(host.sent.length, 0, 'must not resume when auto-resume is turned off mid-retry await');
  assert.equal(host.enqueued.length, 0);
  assert.equal(runStatus(primary, runId), 'interrupted');
  assert.equal(clock.timers.length, 0);
});

test('10. real input-queue + real hostScheduler desktop hold during hasRunningScheduleRun does not enter markUnknown and recovers after release', async (t) => {
  const { root, primary } = await createDbHarness(t);
  const now = BOOT_BASE_MS;
  const clock = new FakeClock(now);
  setSessionInterruptionBootAtForTests(now);
  seedScheduledSession(primary, {
    scheduleId: 'sch-real-hold', runId: 'run-real-hold', sessionId: 'sess-real-hold',
    firedAt: now - 5_000, heartbeatAt: now - 3_000,
  });

  let held: { reason: string; pid?: number } | null = null;
  let holdGeneration = 0;
  const sent: Array<{ sessionId: string; text: string }> = [];
  const logs: string[] = [];

  const fakeSession = {
    id: 'sess-real-hold',
    agentKind: 'codex',
    model: 'gpt-5',
    workDir: '/project',
    isTurnRunning: () => false,
    onEvent: () => () => {},
    send: async (wire: unknown) => {
      sent.push({ sessionId: 'sess-real-hold', text: JSON.stringify(wire) });
      primary.drizzle.update(sessions).set({ lastTurnEndedAt: clock.now() + 100 }).where(eq(sessions.id, 'sess-real-hold')).run();
    },
    abort: async () => {},
    close: async () => {},
  };
  const maker = {
    getSession: (id: string) => (id === 'sess-real-hold' ? fakeSession : undefined),
    getSessionMeta: async () => ({ workDir: '/project', agentKind: 'codex', model: 'gpt-5' }),
    isSessionAlive: () => true,
    createSession: async () => fakeSession,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };

  const hostScheduler = createHostScheduler({
    profileHold: () => held as never,
    profileHoldGeneration: () => holdGeneration,
    workingDirectory: {
      statDirectory: async () => ({ isDirectory: () => true }),
      isCindyMakeWorktreePath: () => false,
      isWorkingDirectoryFallback: () => false,
      recoverUnrestoredWorktree: async () => false,
      recoverMissingWorkingDir: async () => false,
      resolveRecoveredWorkingDir: (_id: string, dir: string) => dir,
      peekWorkingDirectoryRecoveryNote: () => null,
      consumeWorkingDirectoryRecoveryNote: () => null,
    },
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async () => fakeSession as never,
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: quiet,
    quietArchive: {
      getLiveSession: () => undefined,
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      isPromptTracked: () => false,
      removeQueuedPrompt: () => {},
      enqueuePrompt: async () => ({ clientId: 'noop' }),
    }),
    modelGroupStart: { prepare: async () => null } as never,
    resolveBoundModelGroup: async () => ({ kind: 'unbound' }) as never,
    commitBoundModelGroupDecision: async () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: {} as never,
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => ({ status: 'none' }) as never,
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }) as never,
    createMessage: async () => ({}) as never,
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { isPending: () => false, wait: async () => {} } as never,
  });

  await hostScheduler.start({ maker: maker as never, getDb: () => primary.drizzle as never });

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdInjected = false;

  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => {
      const r = await getSessionRowSnapshot(id);
      return r ? { ...r, permissionMode: 'ask', planModeEnabled: false } : null;
    },
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish() {} },
    hasRunningScheduleRun: async (id: string) => {
      if (!holdInjected) {
        holdInjected = true;
        entered.resolve();
        await release.promise;
      }
      return hostScheduler.hasRunningScheduleRunForSession(id);
    },
    resumeInterruptedScheduleRun: (id: string, enqueue: Parameters<typeof hostScheduler.resumeInterruptedScheduleRun>[1]) =>
      hostScheduler.resumeInterruptedScheduleRun(id, enqueue),
  });

  const networkWaits = createNetworkRecoveryStore({
    filePath: () => path.join(root, 'net-real-hold.json'), scopeKey: () => 'owner-a', log: quiet,
  });
  const usageLimitWaits = createUsageLimitRecoveryStore({
    filePath: () => path.join(root, 'usage-real-hold.json'), scopeKey: () => 'owner-a', log: quiet,
  });
  const dispatcher = createStartupResumeDispatcher({
    ...startupResumeQueuePorts(queue as unknown as StartupResumeInputQueue),
    readRow: (id) => getSessionRowSnapshot(id),
    networkWaits: () => networkWaits,
    usageLimitWaits: () => usageLimitWaits,
    isSharedTaskActive: () => false,
    goalOwnsProbe: async () => false,
    companionShadow: () => () => false,
    readCompanion: (id, isShadowed) => readCompanionFailoverSnapshot(id, isShadowed),
    readQueue: async (id) => (await loadAgentInputQueueSnapshotState(id, { repair: false })).items,
    scope: () => 'owner-a',
    isBoundaryPending: () => false,
    probeUrl: () => null,
    fetch: async () => ({ status: 200 }),
    log: (m) => { logs.push(m); },
  });

  const basePorts = hostStartupResumePorts({
    dispatcher,
    profileDir: root,
    isHeld: () => held !== null,
    holdGeneration: () => holdGeneration,
    isDeclared: () => true,
    canStart: () => true,
    companionShadow: () => () => false,
    waitForCompanionShadow: async () => () => false,
    publish: () => {},
    log: { info: (m) => { logs.push(m); } },
  });
  const core = createStartupResumeCore({
    ...basePorts,
    scope: () => 'owner-a',
    db: () => primary,
    isEnabled: () => true,
    ...makeClockTimers(clock),
  });

  try {
    core.start();
    await entered.promise;
    held = { reason: 'desktop-handover', pid: 4242 };
    holdGeneration += 1;
    release.resolve();
    await flushAsync(40);

    assert.equal(logs.includes('startup resume receipt unknown'), false, 'desktop hold during hasRunningScheduleRun must not enter markUnknown');
    assert.equal(sent.length, 0);

    primary.drizzle.update(scheduleRuns).set({ status: 'interrupted', errorMsg: 'app restarted' }).where(eq(scheduleRuns.id, 'run-real-hold')).run();
    held = null;
    holdGeneration += 1;
    core.resumeAfterHold();
    await eventually(() => sent.length >= 1, 'real input-queue resume after hold released');
    await flushAsync(40);

    assert.equal(sent.length, 1);
    assert.equal(logs.includes('startup resume receipt unknown'), false);
    assert.ok(sent[0]?.text.includes('The previous turn was interrupted'));
  } finally {
    core.cancel();
    await queue.dispose();
    await hostScheduler.stop();
  }
});

test('11. pending ask_user card inserted by another process during deferral blocks retry', async (t) => {
  const { primary, now, clock, host, runId, sessionId } = await setupScheduledScenario(t, 'late-ask');
  assert.equal(host.sent.length, 0);
  assert.equal(host.core.isAutoContinuePending(sessionId, now - 4_990), true);

  primary.drizzle.insert(messages).values({
    id: 'msg-late-ask', clientId: 'msg-late-ask', sessionId, role: 'ask_user',
    content: JSON.stringify({ requestId: 'q-late', questions: [{ question: 'Proceed?' }], status: 'pending' }),
    createdAt: now + 5_000,
  }).run();

  await advanceWithTicks(clock, [host.scheduler], 105_000);
  await settleScheduled(host);

  assert.equal(runStatus(primary, runId), 'interrupted');
  assert.equal(host.sent.length, 0, 'must not resume once pending ask_user card appeared during deferral');
  assert.equal(host.enqueued.length, 0);
  assert.equal(clock.timers.length, 0);
  assert.equal(host.core.isAutoContinuePending(sessionId, now - 4_990), false);
});
