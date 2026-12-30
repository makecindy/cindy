import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { InterruptedTurnAutoResumeGuard } from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.ts';
import { createUsageLimitRecoveryStore, type SavedUsageLimitWait } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostAutoResume } from '../agent/auto-resume.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { usageLimitSavedRoute } from '../agent/wave4/providerGroup/usageLimitWaitCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostGroupRecoverySupply } from './provider-group-recovery-supply.ts';
import { createHostGroupTurnRecoveryAssembly } from './provider-group-turn-recovery.ts';
import type { HostGroupTurnExecutor } from '../agent/wave4/providerGroup/groupTurnRecoveryCore.ts';

const SESSION = 'held-task';
const OTHER = 'fresh-task';
const MESSAGE = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
const ROW = { status: 'active', agentKind: 'codex', providerId: null, model: 'fixture', agentDeviceId: null, remoteHostId: null };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise<void>(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), what);
}

const item = (clientId: string): AgentInputQueuedMessage => ({
  clientId, text: 'hello', persistedContent: 'hello', chatMessage: { role: 'user', content: 'hello', clientId },
  workingDir: '/p', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
  createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture' },
}) as AgentInputQueuedMessage;

const savedWait = (sessionId: string, now: number): SavedUsageLimitWait => ({
  id: `wait-${sessionId}`, sessionId, kind: 'queue-head', item: item(`input-${sessionId}`), error: MESSAGE,
  route: usageLimitSavedRoute(ROW), savedAt: now - 1_000, resumeAt: now + 10_000, attempts: 0,
}) as SavedUsageLimitWait;

async function ownerDatabase() {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'group-recovery-hold-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-hold' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-hold', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, 'owner-hold');
  return { root, close: async () => {
    clearCurrentDbClient();
    await database.dispose();
    rmSync(root, { recursive: true, force: true });
    if (shared !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  } };
}

interface Options { hooks?: boolean; readGate?: Promise<void>; throwBeforeHold?: boolean; throwAfterReopen?: boolean }

async function build(t: TestContext, options: Options = {}) {
  const { root, close: closeDatabase } = await ownerDatabase();
  const extraCleanups: Array<() => unknown | Promise<unknown>> = [];
  const onCleanup = (fn: () => unknown | Promise<unknown>) => { extraCleanups.push(fn); };
  let supply: ReturnType<typeof createHostGroupRecoverySupply> | undefined;
  let realStore: ReturnType<typeof createUsageLimitRecoveryStore> | undefined;
  let queue: ReturnType<typeof createInputQueue> | undefined;
  t.after(async () => {
    try {
      for (const fn of [...extraCleanups].reverse()) {
        try { await fn(); } catch {}
      }
    } finally {
      try { supply?.dispose(); } catch {}
      try { await realStore?.flush(); } catch {}
      try { await queue?.dispose(); } catch {}
      await closeDatabase();
    }
  });
  const clock = { now: Date.now() };
  const timers: Array<{ fn: () => void; cleared: boolean }> = [];
  const persisted: Array<{ sessionId: string; row: unknown }> = [];
  const order: string[] = [];
  const calls = { beforeHold: 0, afterReopen: 0, reopenReads: 0 };
  const quiet = { info() {}, warn() {} };
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug() {}, warn() {} } } as never);
  const createdStore = createUsageLimitRecoveryStore({ filePath: () => path.join(root, 'waits.json'), scopeKey: activeOwnerScopeKey, log: quiet });
  realStore = createdStore;
  const coordinator = () => queue!.orcaCoordinator() as AgentInputCoordinator;
  const createdSupply = createHostGroupRecoverySupply({
    coordinator,
    inputQueue: { profileHoldGeneration: () => queue!.profileHoldGeneration() },
    usage: {
      now: () => clock.now, random: () => 0,
      setTimer: fn => { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
      clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
      isEligible: async () => true,
      resolveResetAt: async () => clock.now + 10_000,
      readRow: async () => {
        if (calls.afterReopen > 0) { calls.reopenReads++; await options.readGate; }
        return ROW;
      },
      isScheduleOriginCurrent: async () => true,
      store: createdStore, settleTerminalChildTaskFailure() {}, network: null, log: quiet,
    },
    scheduler: { clearNetworkWait() {}, teardown() {}, failureDetail: message => message, log: quiet },
    held: {
      capture: (sessionId, data) => ({ sessionId, data }), persist: (sessionId, row) => { persisted.push({ sessionId, row }); },
      surface() {}, settleFailure() {}, deliverTerminal() {},
      bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      noteUserAction() {}, log: quiet,
    },
    evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
  });
  supply = createdSupply;
  const createdQueue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    deferredTurnSettlements: () => { order.push('settlements'); return []; },
    ...(options.hooks === false ? {} : {
      beforeProfileHold: () => {
        calls.beforeHold++;
        if (options.throwBeforeHold) throw new Error('suspend failed');
        createdSupply.suspend();
      },
      afterProfileReopen: async () => {
        calls.afterReopen++;
        if (options.throwAfterReopen) throw new Error('restore failed');
        await createdSupply.usageWait.restoreAll();
        order.push('restored');
      },
    }),
  });
  queue = createdQueue;
  const continued: Array<{ coordinator: AgentInputCoordinator; sessionId: string }> = [];
  const watch = () => {
    const current = coordinator();
    const original = current.continueAfterUsageLimitReset.bind(current);
    current.continueAfterUsageLimitReset = (sessionId, token, info) => {
      continued.push({ coordinator: current, sessionId });
      return original(sessionId, token, info);
    };
    return current;
  };
  const fire = async () => {
    clock.now += 20_000;
    for (const timer of [...timers]) if (!timer.cleared) timer.fn();
    await flush();
    await createdStore.flush();
    await flush();
  };
  return { root, queue: createdQueue, supply: createdSupply, coordinator, timers, persisted, calls, order, store: createdStore, clock, guard, continued, watch, fire, onCleanup };
}
type H = Awaited<ReturnType<typeof build>>;

async function restoredAtStart(h: H, sessionId = SESSION) {
  await h.store.save(savedWait(sessionId, h.clock.now), () => true);
  await h.supply.usageWait.restoreAll();
  assert.equal(h.coordinator().hasUsageLimitRecovery(sessionId), true);
}

test('the first profile hold settles a held group error under the generation it was stashed in, so the user still sees it', async (t) => {
  const h = await build(t);
  h.supply.held.errors.stash(SESSION, 1, { message: 'Selected model is at capacity' });
  const before = h.queue.profileHoldGeneration();
  h.queue.holdForDesktop('Desktop is using the profile');
  h.queue.holdForDesktop('Desktop is still using the profile');
  assert.equal(h.calls.beforeHold, 1);
  assert.equal(h.queue.profileHoldGeneration(), before + 1);
  assert.deepEqual(h.persisted.map(entry => entry.sessionId), [SESSION]);
  assert.equal(h.supply.held.pendingCount(), 0);
});

test('a usage-limit wait held across the profile hold is restored on the rebuilt coordinator and continues once', async (t) => {
  const h = await build(t);
  await restoredAtStart(h);
  const old = h.watch();
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(old.hasUsageLimitRecovery(SESSION), false);
  assert.equal(h.timers.every(timer => timer.cleared), true);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.calls.afterReopen, 1);
  assert.deepEqual(h.order, ['restored', 'settlements']);
  const rebuilt = h.watch();
  assert.notEqual(rebuilt, old);
  assert.equal(rebuilt.hasUsageLimitRecovery(SESSION), true);
  assert.equal(h.timers.filter(timer => !timer.cleared).length, 1);
  await h.fire();
  await h.fire();
  assert.deepEqual(h.continued.map(entry => entry.coordinator === rebuilt), [true]);
  assert.deepEqual(h.store.readAll(), []);
});

for (const hooks of [true, false]) test(`after the profile hold is released a new usage-limit wait ${hooks ? 'can be saved again' : 'stays unsaved without the restore hook'}`, async (t) => {
  const h = await build(t, { hooks });
  if (!hooks) h.supply.suspend();
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  const rebuilt = h.coordinator();
  const token = rebuilt.restoreUsageLimitRecovery(OTHER, savedWait(OTHER, h.clock.now), rebuilt.getGeneration(OTHER))!;
  assert.ok(token);
  const armed = await h.supply.usageWait.waitForReset(OTHER, { message: MESSAGE } as never, token);
  await h.store.flush();
  assert.equal(armed, hooks, `hooks=${hooks}`);
  assert.equal(h.store.readAll().some(record => record.sessionId === OTHER), hooks, `hooks=${hooks}`);
});

test('a profile hold that returns while the release is draining does not restore anything', async (t) => {
  const h = await build(t);
  await restoredAtStart(h);
  h.queue.holdForDesktop('Desktop is using the profile');
  const interrupted = h.queue.releaseDesktopHold();
  h.queue.holdForDesktop('Desktop opened the profile again');
  assert.equal(await interrupted, false);
  assert.equal(h.calls.afterReopen, 0);
  assert.equal(h.calls.beforeHold, 1);
  assert.equal(h.timers.filter(timer => !timer.cleared).length, 0);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.calls.afterReopen, 1);
  assert.equal(h.timers.filter(timer => !timer.cleared).length, 1);
});

test('a profile hold that returns while the restore is running stops it and leaves the saved wait for the next release', async (t) => {
  const gate = Promise.withResolvers<void>();
  const h = await build(t, { readGate: gate.promise });
  await restoredAtStart(h);
  h.queue.holdForDesktop('Desktop is using the profile');
  const releasing = h.queue.releaseDesktopHold();
  await until(() => h.calls.reopenReads === 1, 'restore is reading the saved wait');
  h.queue.holdForDesktop('Desktop opened the profile again');
  gate.resolve();
  assert.equal(await releasing, false);
  assert.equal(h.timers.filter(timer => !timer.cleared).length, 0);
  assert.equal(h.store.readAll().length, 1);
  assert.equal(h.calls.beforeHold, 2);
  assert.deepEqual(h.order, ['restored']);
});

test('an owner that is stopping never restores after the hold', async (t) => {
  const h = await build(t);
  await restoredAtStart(h);
  h.queue.holdForDesktop('Desktop is using the profile');
  const releasing = h.queue.releaseDesktopHold();
  h.queue.beginStop();
  assert.equal(await releasing, false);
  assert.equal(await h.queue.releaseDesktopHold(), false);
  assert.equal(h.calls.afterReopen, 0);
});

test('an owner stop during the restore, with the supply suspended first, leaves the saved wait unarmed', async (t) => {
  const gate = Promise.withResolvers<void>();
  const h = await build(t, { readGate: gate.promise });
  await restoredAtStart(h);
  h.queue.holdForDesktop('Desktop is using the profile');
  const releasing = h.queue.releaseDesktopHold();
  await until(() => h.calls.reopenReads === 1, 'restore is reading the saved wait');
  h.supply.suspend();
  h.queue.beginStop();
  gate.resolve();
  await releasing;
  assert.equal(h.timers.filter(timer => !timer.cleared).length, 0);
  assert.equal(h.store.readAll().length, 1);
});

test('a failing hook only logs: the hold still happens and the release still reports success', async (t) => {
  const h = await build(t, { throwBeforeHold: true, throwAfterReopen: true });
  const before = h.queue.profileHoldGeneration();
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(h.queue.isHeldForDesktop(), true);
  assert.equal(h.queue.profileHoldGeneration(), before + 1);
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.equal(h.queue.isHeldForDesktop(), false);
  assert.equal(h.calls.afterReopen, 1);
  assert.deepEqual(h.order, ['settlements']);
});

test('a group turn that ends after the profile hold never touches the rebuilt coordinator', async (t) => {
  const h = await build(t);
  const quiet = { warn() {} };
  const executions: Array<{ hooks: Parameters<HostGroupTurnExecutor['onTurnError']>[3]; done: PromiseWithResolvers<void> }> = [];
  const waits: number[] = [];
  let budgetReleases = 0;
  const group = createHostGroupTurnRecoveryAssembly({
    ...h.supply.groupSources,
    executor: () => ({
      mayHandleTurnError: () => true,
      onTurnError: (_id, _signals, _token, hooks) => {
        const done = Promise.withResolvers<void>();
        executions.push({ hooks, done });
        return done.promise;
      },
    }),
    canRetry: () => true, isWorker: () => false, acceptsAccountsExhausted: () => false,
    get coordinator() { return h.coordinator(); }, log: quiet,
    guard: { ...h.guard, isBudgetExhausted: () => false, claimExternalAutomaticRecovery: () => ({ action: 'allow' }) as never,
      releaseExternalAutomaticRecovery: () => { budgetReleases++; } } as never,
    inputQueue: { profileHoldGeneration: () => h.queue.profileHoldGeneration() },
    waitForReset: async (...args) => { waits.push(args[2]); return h.supply.groupSources.waitForReset(...args); },
  });
  h.onCleanup(() => group.dispose());
  group.onUsageLimitedTurnError(SESSION, { message: 'Selected model is at capacity' } as never, item('group-input'), 7);
  assert.equal(executions.length, 1);
  h.queue.holdForDesktop('Desktop is using the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  const rebuilt = h.coordinator();
  const touched: string[] = [];
  for (const name of ['releaseProviderGroupSwitchHold', 'cancelUsageLimitWait', 'releaseScheduledUsageLimitRecovery', 'resumeAfterProviderGroupDeclined'] as const) {
    const original = (rebuilt[name] as (...args: unknown[]) => unknown).bind(rebuilt);
    (rebuilt as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { touched.push(name); return original(...args); };
  }
  const [old] = executions;
  old!.hooks.fallback?.(7);
  old!.done.reject(new Error('late failure'));
  await flush();
  group.lease.cancelContinue(SESSION, 7);
  assert.equal(group.lease.leaseRecovery(SESSION, 7), null);
  assert.deepEqual(waits, []);
  assert.equal(budgetReleases, 0);
  assert.deepEqual(touched, []);
});

test('schedulerAutoResume and provider group recovery compete without double-settlement, lost takeover release, or cross-hold token clobbering', async (t) => {
  const h = await build(t);
  const quiet = { debug() {}, info() {}, warn() {} };
  const takeoverReleases: Array<{ sessionId: string; reason?: string }> = [];
  const executions: Array<{ token: number; hooks: Parameters<HostGroupTurnExecutor['onTurnError']>[3]; done: PromiseWithResolvers<void> }> = [];
  let activeCoordinator!: AgentInputCoordinator;
  let activeAutoResume!: ReturnType<typeof createHostAutoResume>;
  const supply = createHostGroupRecoverySupply({
    coordinator: () => activeCoordinator,
    inputQueue: { profileHoldGeneration: () => h.queue.profileHoldGeneration() },
    usage: {
      now: () => h.clock.now, random: () => 0,
      setTimer: fn => { const timer = { fn, cleared: false }; h.timers.push(timer); return timer; },
      clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
      isEligible: async () => true,
      resolveResetAt: async () => h.clock.now + 10_000,
      readRow: async () => ROW,
      isScheduleOriginCurrent: async () => true,
      store: h.store, settleTerminalChildTaskFailure() {}, network: null, log: quiet,
    },
    scheduler: {
      clearNetworkWait() {},
      teardown: sessionId => activeAutoResume.autoResumeBookkeeping.teardown(sessionId),
      failureDetail: message => message,
      log: quiet,
    },
    held: {
      capture: (sessionId, data) => ({ sessionId, data }),
      persist() {}, surface() {}, settleFailure() {}, deliverTerminal() {},
      bookkeeping: {
        stashSuppressedError: (sessionId, detail, token) => activeAutoResume.autoResumeBookkeeping.stashSuppressedError(sessionId, detail as never, token),
        stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {},
      },
      noteUserAction() {}, log: quiet,
    },
    evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
  });
  const fallbackGate = Promise.withResolvers<void>();
  h.onCleanup(() => fallbackGate.resolve());
  const makeAutoResume = (coord: () => AgentInputCoordinator, isCurrent?: () => boolean) => createHostAutoResume({
    userDataDir: () => h.root,
    coordinator: coord,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label, fn) => fn(undefined as never),
    }),
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    maybeApplySessionRuntimeFallback: async () => {
      await fallbackGate.promise;
      return { session: null, outcome: 'unchanged' as const };
    },
    readModelGroupInputMode: createOpts => (createOpts as { modelGroup?: 'enabled' }).modelGroup,
    onTakeoverReleased: (sessionId, reason) => { takeoverReleases.push({ sessionId, reason }); },
    ...(isCurrent ? { isCurrent } : {}),
    isProfileHeld: () => h.queue.isHeldForDesktop(),
    recovery: supply.autoResumeRecovery,
    log: quiet,
  });
  let dispatched = Promise.withResolvers<void>();
  let generation1Live = true;
  activeAutoResume = makeAutoResume(() => activeCoordinator, () => generation1Live);
  const autoResume1 = activeAutoResume;
  const group = createHostGroupTurnRecoveryAssembly({
    ...supply.groupSources,
    executor: () => ({
      mayHandleTurnError: () => true,
      onTurnError: (_id, _signals, token, hooks) => {
        const done = Promise.withResolvers<void>();
        executions.push({ token, hooks, done });
        return done.promise;
      },
    }),
    canRetry: () => true, isWorker: () => false, acceptsAccountsExhausted: () => false,
    get coordinator() { return activeCoordinator; }, log: quiet,
    guard: autoResume1.interruptedTurnAutoResumeGuard,
    inputQueue: { profileHoldGeneration: () => h.queue.profileHoldGeneration() },
  });
  h.onCleanup(() => { group.dispose(); supply.dispose(); });
  activeCoordinator = new AgentInputCoordinator({
    emitProjection() {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_s, _w, _c, sendOpts) => {
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    onDispatchedUserTurn: () => dispatched.resolve(),
    steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    isResumableTurnErrorCandidate: autoResume1.canRecoverTurn,
    onResumableTurnErrorDiscarded: autoResume1.onResumableTurnErrorDiscarded,
    onResumableTurnError: autoResume1.onResumableTurnError,
    onUnconfirmedAutoResumeTurn: autoResume1.onUnconfirmedAutoResumeTurn,
    providerGroupSwitchCandidate: group.providerGroupSwitchCandidate,
    claimExternalAutomaticRecovery: sessionId => autoResume1.interruptedTurnAutoResumeGuard.claimExternalAutomaticRecovery(sessionId).action === 'allow',
    onUsageLimitedTurnError: group.onUsageLimitedTurnError,
  });

  const handoffFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-handoff', err => { handoffFailures.push(err); });
  await activeCoordinator.enqueue(SESSION, {
    ...item('sched-handoff'),
    createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture', modelGroup: 'enabled' },
    origin: { kind: 'scheduler', runId: 'run-handoff', scheduleId: 'sch-1', scheduleName: 'Nightly' },
  } as AgentInputQueuedMessage);
  await dispatched.promise;
  activeCoordinator.onTurnEvent(SESSION, 'error', 'Upstream overloaded', { reason: 'remote_agent_restarted', errorStatus: 529 });
  activeCoordinator.onTurnEvent(SESSION, 'done');
  await flush();
  assert.equal(executions.length, 1);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff'), true);
  assert.equal(executions[0]!.hooks.notHandled?.(executions[0]!.token), true);
  executions[0]!.done.resolve();
  await flush();
  assert.deepEqual(handoffFailures, []);
  const pendingAfterHandoff = supply.scheduler.get(SESSION);
  assert.ok(pendingAfterHandoff);
  assert.equal(pendingAfterHandoff.runId, 'run-handoff');
  assert.equal(pendingAfterHandoff.usageLimitToken, undefined);
  assert.ok(pendingAfterHandoff.attemptToken > 0);
  const handoffToken = pendingAfterHandoff.attemptToken;
  const turn = { sessionInstanceId: 'inst-handoff', turnGeneration: 1 };
  assert.equal(autoResume1.schedulerAutoResume.bindDispatch(SESSION, 'run-handoff', handoffToken + 77, turn), undefined);
  autoResume1.schedulerAutoResume.fail(SESSION, handoffToken + 77);
  assert.deepEqual(handoffFailures, []);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff'), true);
  const unbind = autoResume1.schedulerAutoResume.bindDispatch(SESSION, 'run-handoff', handoffToken, turn);
  assert.ok(unbind);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff', turn), false);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff', { sessionInstanceId: 'inst-handoff', turnGeneration: 2 }), true);
  unbind();
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff', turn), true);
  assert.equal(autoResume1.cancelSchedulerAutoResume(SESSION, 'run-handoff'), true);
  assert.equal(handoffFailures.length, 1);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-handoff'), false);
  assert.ok(takeoverReleases.some(r => r.sessionId === SESSION && r.reason === 'abandoned'));
  autoResume1.schedulerAutoResume.fail(SESSION, handoffToken);
  supply.scheduler.failPending(SESSION, handoffToken);
  assert.equal(handoffFailures.length, 1);

  dispatched = Promise.withResolvers<void>();
  const usageFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-usage', err => { usageFailures.push(err); });
  await activeCoordinator.enqueue(SESSION, {
    ...item('sched-usage'),
    origin: { kind: 'scheduler', runId: 'run-usage', scheduleId: 'sch-1', scheduleName: 'Nightly' },
  } as AgentInputQueuedMessage);
  await dispatched.promise;
  const timersBeforeUsage = h.timers.length;
  activeCoordinator.onTurnEvent(SESSION, 'error', MESSAGE, { sdkError: 'rate_limit' });
  activeCoordinator.onTurnEvent(SESSION, 'done');
  await flush();
  assert.equal(executions.length, 2);
  executions[1]!.hooks.fallback?.(executions[1]!.token);
  executions[1]!.done.resolve();
  await until(() => h.timers.length > timersBeforeUsage && h.store.readAll().length > 0, 'usage wait armed for scheduler run');
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-usage'), true);
  autoResume1.schedulerAutoResume.settleDispatched(SESSION, 'run-usage', 0);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-usage'), true);
  assert.equal(autoResume1.cancelSchedulerAutoResume(SESSION, 'run-usage'), true);
  await flush();
  assert.equal(usageFailures.length, 1);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-usage'), false);
  assert.equal(h.timers.slice(timersBeforeUsage).every(timer => timer.cleared), true);
  assert.equal(activeCoordinator.hasUsageLimitRecovery(SESSION), false);

  dispatched = Promise.withResolvers<void>();
  const stopUsageFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.onFailed(OTHER, 'run-usage-stop', err => { stopUsageFailures.push(err); });
  await activeCoordinator.enqueue(OTHER, {
    ...item('sched-usage-stop'),
    origin: { kind: 'scheduler', runId: 'run-usage-stop', scheduleId: 'sch-1', scheduleName: 'Nightly' },
  } as AgentInputQueuedMessage);
  await dispatched.promise;
  activeCoordinator.onTurnEvent(OTHER, 'error', MESSAGE, { sdkError: 'rate_limit' });
  activeCoordinator.onTurnEvent(OTHER, 'done');
  await flush();
  assert.equal(executions.length, 3);
  executions[2]!.hooks.fallback?.(executions[2]!.token);
  executions[2]!.done.resolve();
  await until(() => supply.scheduler.get(OTHER)?.runId === 'run-usage-stop' && supply.scheduler.get(OTHER)?.usageLimitToken !== undefined, 'second usage wait armed');
  assert.equal(autoResume1.schedulerAutoResume.isPending(OTHER, 'run-usage-stop'), true);
  autoResume1.resetForExplicitStop(OTHER);
  assert.equal(stopUsageFailures.length, 1);
  assert.equal(autoResume1.schedulerAutoResume.isPending(OTHER, 'run-usage-stop'), false);
  autoResume1.schedulerAutoResume.fail(OTHER);
  assert.equal(stopUsageFailures.length, 1);

  const userInterruptFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.begin(SESSION, 'run-prior', 5, 'prior');
  const groupPendingRun = supply.scheduler.openUsageLimit(SESSION, 'run-group-interrupt', 99, 'capacity');
  assert.equal(groupPendingRun.providerGroupPending, true);
  autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-group-interrupt', err => { userInterruptFailures.push(err); });
  autoResume1.schedulerAutoResume.fail(SESSION);
  assert.equal(userInterruptFailures.length, 1);
  assert.equal(autoResume1.schedulerAutoResume.isPending(SESSION, 'run-group-interrupt'), false);

  const oldFailures: Array<string | undefined> = [];
  const newFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-old', err => { oldFailures.push(err); });
  autoResume1.autoResumeBookkeeping.beginAttempt(SESSION, 1);
  autoResume1.schedulerAutoResume.begin(SESSION, 'run-old', 1, 'pre-hold error');
  h.queue.holdForDesktop('Desktop is using the profile');
  generation1Live = false;
  assert.equal(await h.queue.releaseDesktopHold(), true);
  const rebuiltCoordinator = h.coordinator();
  const autoResume2 = makeAutoResume(() => rebuiltCoordinator, () => true);
  activeAutoResume = autoResume2;
  autoResume2.schedulerAutoResume.onFailed(SESSION, 'run-new', err => { newFailures.push(err); });
  autoResume2.autoResumeBookkeeping.beginAttempt(SESSION, 1);
  autoResume2.schedulerAutoResume.begin(SESSION, 'run-new', 1, 'post-hold error');
  assert.equal(autoResume2.schedulerAutoResume.isPending(SESSION, 'run-new'), true);
  autoResume1.schedulerAutoResume.fail(SESSION, 1);
  autoResume1.schedulerAutoResume.fail(SESSION);
  autoResume1.autoResumeBookkeeping.teardown(SESSION);
  autoResume1.autoResumeBookkeeping.teardown(SESSION);
  autoResume1.resetForExplicitStop(SESSION);
  autoResume1.schedulerAutoResume.begin(SESSION, 'run-stale-late', 9, 'late');
  assert.equal(autoResume1.cancelSchedulerAutoResume(SESSION, 'run-new'), false);
  assert.deepEqual(newFailures, []);
  assert.deepEqual(oldFailures, []);
  assert.equal(autoResume2.schedulerAutoResume.isPending(SESSION, 'run-new'), true);
  assert.equal(supply.scheduler.get(SESSION)?.runId, 'run-new');
  autoResume2.schedulerAutoResume.settleDispatched(SESSION, 'run-new', 1);
  assert.equal(autoResume2.schedulerAutoResume.isPending(SESSION, 'run-new'), false);
  assert.deepEqual(newFailures, []);
});

test('hold rebuild never restores old scheduler auto-resume items onto the new runtime, and disposing the old runtime settles only its owned interrupted runs once', async (t) => {
  const h = await build(t);
  const quiet = { debug() {}, info() {}, warn() {} };
  let activeCoordinator!: AgentInputCoordinator;
  let activeAutoResume!: ReturnType<typeof createHostAutoResume>;
  const supply = createHostGroupRecoverySupply({
    coordinator: () => activeCoordinator,
    inputQueue: { profileHoldGeneration: () => h.queue.profileHoldGeneration() },
    usage: {
      now: () => h.clock.now, random: () => 0,
      setTimer: fn => { const timer = { fn, cleared: false }; h.timers.push(timer); return timer; },
      clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
      isEligible: async () => true,
      resolveResetAt: async () => h.clock.now + 10_000,
      readRow: async () => ROW,
      isScheduleOriginCurrent: async () => true,
      store: h.store, settleTerminalChildTaskFailure() {}, network: null, log: quiet,
    },
    scheduler: {
      clearNetworkWait() {},
      teardown: sessionId => activeAutoResume.autoResumeBookkeeping.teardown(sessionId),
      failureDetail: message => message,
      log: quiet,
    },
    held: {
      capture: (sessionId, data) => ({ sessionId, data }),
      persist() {}, surface() {}, settleFailure() {}, deliverTerminal() {},
      bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      noteUserAction() {}, log: quiet,
    },
    evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
  });
  h.onCleanup(() => supply.dispose());
  const makeCoordinator = () => new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    emitProjection() {},
    isTurnRunning: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async () => {},
    sendToAgent: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }),
    steerToAgent: async () => {},
    abortSession: async () => {},
    hasAssistantProgressAfter: async () => false,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
  });
  const makeAutoResume = (coord: () => AgentInputCoordinator, isCurrent: () => boolean) => createHostAutoResume({
    userDataDir: () => h.root,
    coordinator: coord,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label, fn) => fn(undefined as never),
    }),
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isCurrent,
    isProfileHeld: () => h.queue.isHeldForDesktop(),
    recovery: supply.autoResumeRecovery,
    log: quiet,
  });

  const coordinator1 = makeCoordinator();
  activeCoordinator = coordinator1;
  let generation1Live = true;
  const autoResume1 = makeAutoResume(() => coordinator1, () => generation1Live);
  activeAutoResume = autoResume1;

  coordinator1.setExecutionPaused(SESSION, true);
  await coordinator1.ensureQueueRestored(SESSION);
  const oldScheduledResumeItem: AgentInputQueuedMessage = {
    ...item('sched-auto-resume-1'),
    autoResume: true,
    autoResumeInfo: { reason: 'interrupted', attempt: 1, maxAttempts: 3, sessionTotal: 1 },
    origin: { kind: 'scheduler', runId: 'run-pre-hold', scheduleId: 'sch-1', scheduleName: 'Nightly' },
  };
  await coordinator1.enqueue(SESSION, oldScheduledResumeItem);
  await flush();
  assert.deepEqual((await loadAgentInputQueueSnapshotState(SESSION)).items, [],
    'scheduler-managed auto-resume items are excluded from persisted queue snapshots');

  const oldFailures: Array<string | undefined> = [];
  const usageFailures: Array<string | undefined> = [];
  autoResume1.schedulerAutoResume.onFailed(SESSION, 'run-pre-hold', err => { oldFailures.push(err); });
  autoResume1.schedulerAutoResume.onFailed(OTHER, 'run-usage-kept', err => { usageFailures.push(err); });
  autoResume1.autoResumeBookkeeping.beginAttempt(SESSION, 1);
  autoResume1.schedulerAutoResume.begin(SESSION, 'run-pre-hold', 1, 'interrupted before hold');
  supply.scheduler.openUsageLimit(OTHER, 'run-usage-kept', 77, 'quota');

  h.queue.holdForDesktop('Desktop is using the profile');
  autoResume1.disposeOwnedSchedulerRuns();
  generation1Live = false;
  autoResume1.disposeOwnedSchedulerRuns();
  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.deepEqual(oldFailures, ['interrupted before hold'], 'owned interrupted-turn run settles exactly once on dispose');
  assert.equal(supply.scheduler.get(SESSION), undefined, 'disposed interrupted run is not left hanging in shared registry');
  assert.equal(supply.scheduler.get(OTHER)?.usageLimitToken, 77, 'usage-limit wait on another session is untouched');
  assert.deepEqual(usageFailures, []);

  const coordinator2 = makeCoordinator();
  activeCoordinator = coordinator2;
  const autoResume2 = makeAutoResume(() => coordinator2, () => true);
  activeAutoResume = autoResume2;
  await coordinator2.ensureQueueRestored(SESSION);
  assert.equal(coordinator2.hasQueuedItemWhere(SESSION, queued => queued.origin?.kind === 'scheduler'), false,
    'rebuilt coordinator restores no old scheduler auto-resume item');

  const newFailures: Array<string | undefined> = [];
  autoResume2.schedulerAutoResume.onFailed(SESSION, 'run-post-hold', err => { newFailures.push(err); });
  autoResume2.schedulerAutoResume.begin(SESSION, 'run-post-hold', 1, 'fresh post-hold');
  assert.equal(autoResume2.settleUndispatchedInterruptedAutoResume(SESSION, oldScheduledResumeItem), false,
    'rebuilt bookkeeping refuses an old attemptToken it never began');
  autoResume2.onUnconfirmedAutoResumeTurn(SESSION, oldScheduledResumeItem);
  autoResume1.schedulerAutoResume.fail(SESSION, 1);
  autoResume1.autoResumeBookkeeping.teardown(SESSION);
  assert.deepEqual(oldFailures, ['interrupted before hold'], 'old run never settles twice');
  assert.deepEqual(newFailures, [], 'new post-hold run with token 1 is never disturbed by old item or old runtime');
  assert.equal(supply.scheduler.get(SESSION)?.runId, 'run-post-hold');
});
