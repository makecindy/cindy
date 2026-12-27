import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  botSessionLinks, messages, scheduleRuns, schedules, scheduleSessionLatestRuns, sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostAutoResume } from './auto-resume.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';
import { hostCoordinatorDeps } from './coordinator-deps.ts';
import { createHostScheduler } from './scheduler.ts';
import { createStartupResumeDispatcher, type StartupResumeDispatcherPorts } from './startupResumeDispatcher.ts';
import { createTurnExecutor } from './turn-executor.mjs';
import { hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';

const quiet = { debug() {}, info() {}, warn() {} } as never;

function autoResume(recovery?: Parameters<typeof createHostAutoResume>[0]['recovery']) {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-resume-ports-'));
  const instance = createHostAutoResume({
    userDataDir: () => dir, coordinator: () => ({ abandonAutoResume() {} }) as never, history: () => ({}) as never, getSession: () => null,
    createDbMessage: (async () => ({})) as never, rearmScheduledModelPreparation: (() => {}) as never,
    isProfileHeld: () => false, log: quiet, ...(recovery ? { recovery } : {}),
  });
  return { instance, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const route of ['failPending', 'notifyFailed'] as const) {
  test('group recovery wiring forwards the explicit stop via ' + route, async t => {
    const { createHostGroupRecoveryWiring } = await import('../assembly/provider-group-recovery-wiring.ts');
    const { createUsageLimitRecoveryStore } = await import('../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts');
    const dir = mkdtempSync(path.join(tmpdir(), 'group-recovery-stop-'));
    configureUserDataDir(dir);
    const coordinator = {} as AgentInputCoordinator;
    const wiring = createHostGroupRecoveryWiring({
      queue: () => ({
        orcaCoordinator: () => coordinator,
        profileHoldGeneration: () => 0,
        isHeldForDesktop: () => false,
        captureHeldTurnError: () => null,
        persistHeldTurnError: () => assert.fail('no held turn to persist'),
        drainHistories: async () => {},
      }),
      usage: {
        now: Date.now, random: () => 0, setTimer: () => assert.fail('no usage wait to arm'), clearTimer() {},
        isEligible: async () => false, resolveResetAt: async () => null, readRow: async () => null,
        isScheduleOriginCurrent: async () => true,
        store: createUsageLimitRecoveryStore({ filePath: () => path.join(dir, 'waits.json'), scopeKey: () => 'fixture', log: quiet }),
        settleTerminalChildTaskFailure() {}, log: quiet,
      },
      scheduler: { clearNetworkWait() {}, teardown() {}, failureDetail: error => error, log: quiet },
      held: {
        surface() {}, settleFailure() {}, deliverTerminal() {}, noteUserAction() {}, log: quiet,
        bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      },
      evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => false },
      turnEnd: { readMarker: async () => null, markEnded: async () => {} },
      log: quiet,
    });
    const binding = wiring.bindRuntime({
      coordinator: () => coordinator, isOwnerCurrent: () => true,
      isWorker: () => false, acceptsAccountsExhausted: () => false,
    });
    const { instance, cleanup } = autoResume(binding.recovery);
    t.after(async () => {
      try { await wiring.beforeExit(); }
      finally {
        cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    const scheduler = instance.schedulerAutoResume;
    const failures: Array<[error: string | undefined, stopped: true | 'during-recovery' | undefined]> = [];
    scheduler.onFailed('session', 'ordinary', (error, stopped) => failures.push([error, stopped]));
    scheduler.begin('session', 'ordinary', 1, 'stream aborted');
    scheduler.fail('session', route === 'notifyFailed' ? 1 : undefined);
    assert.deepEqual(failures, [['stream aborted', undefined]]);

    scheduler.onFailed('session', 'stopped', (error, stopped) => failures.push([error, stopped]));
    scheduler.begin('session', 'stopped', 2, 'stream aborted');
    if (route === 'failPending') instance.resetForExplicitStop('session');
    else scheduler.fail('session', 2, 'during-recovery');
    assert.equal(scheduler.isPending('session', 'stopped'), false);
    assert.deepEqual(failures, [['stream aborted', undefined], ['stream aborted', 'during-recovery']]);
  });
}

test('without recovery ports the turn executor sees no usage-limit wait and nothing is stashed', () => {
  const { instance, cleanup } = autoResume();
  assert.equal(instance.usageLimitAutoResume, undefined);
  cleanup();
});

test('a supplied usage wait is the one the turn executor notes progress and user actions on', () => {
  const usage = { noteUserAction() {} };
  const { instance, cleanup } = autoResume({ usage });
  assert.equal(instance.usageLimitAutoResume, usage);
  cleanup();
});

test('an explicit cancel takes the saved waits and then tells the live waits which kind went away', async () => {
  const taken: string[] = [];
  const notified: string[] = [];
  const bound: { cancel?: (id: string, assertWritable: () => void) => Promise<void> } = {};
  const store = (kind: string, rows: Array<{ sessionId: string; id: string }>) => ({
    readAll: () => rows, readAllStrict: () => rows, take: async (id: string) => { taken.push(`${kind}:${id}`); return true; },
  });
  const dispatcher = createStartupResumeDispatcher({
    bindCancelStartupWait: (fn: NonNullable<typeof bound.cancel>) => { bound.cancel = fn; },
    usageLimitWaits: () => store('usage', [{ sessionId: 's', id: 'u1' }]) as never,
    networkWaits: () => store('network', []) as never,
    readRow: async () => null,
    onWaitCancelled: (kind: string, id: string) => { notified.push(`${kind}:${id}`); },
  } as unknown as StartupResumeDispatcherPorts);
  dispatcher.bindSessionCancellation!(id => { notified.push(`session:${id}`); });
  await bound.cancel!('s', () => {});
  assert.deepEqual(taken, ['usage:s']);
  assert.deepEqual(notified, ['session:s', 'usage:s']);
});

test('without recovery.scheduler, fallback schedulerAutoResume keeps pending/bind/cancel/dispose and onTakeoverReleased intact', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-resume-fallback-sched-'));
  const events: string[] = [];
  const instance = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({
      abandonAutoResume() { events.push('coordinator:abandon'); },
    }) as never,
    history: () => ({
      onTurnErrorEvent() { events.push('history:error'); },
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    onTakeoverReleased: (_id, reason) => { events.push(`released:${reason}`); },
    isProfileHeld: () => false,
    log: quiet,
  });
  const failures: Array<string | undefined> = [];
  instance.schedulerAutoResume.onFailed('s', 'run-1', err => { failures.push(err); });
  instance.autoResumeBookkeeping.beginAttempt('s', 1);
  instance.schedulerAutoResume.begin('s', 'run-1', 1, 'upstream error');
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-1'), true);
  const turn = { sessionInstanceId: 'inst-1', turnGeneration: 2 };
  assert.equal(instance.schedulerAutoResume.bindDispatch('s', 'run-1', 99, turn), undefined);
  const unbind = instance.schedulerAutoResume.bindDispatch('s', 'run-1', 1, turn);
  assert.ok(unbind);
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-1', turn), false);
  unbind();
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-1', turn), true);
  assert.equal(instance.cancelSchedulerAutoResume('s', 'run-1'), true);
  assert.equal(failures.length, 1);
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-1'), false);
  assert.ok(events.includes('released:abandoned'));

  const disposeFailures: Array<string | undefined> = [];
  instance.schedulerAutoResume.onFailed('s', 'run-dispose', err => { disposeFailures.push(err); });
  instance.schedulerAutoResume.begin('s', 'run-dispose', 3, 'interrupted before hold');
  instance.disposeOwnedSchedulerRuns();
  instance.disposeOwnedSchedulerRuns();
  assert.equal(disposeFailures.length, 1);
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-dispose'), false);

  instance.autoResumeBookkeeping.beginAttempt('s', 2);
  instance.autoResumeBookkeeping.stashSuppressedError('s', { message: 'boom' }, 2);
  instance.autoResumeBookkeeping.supersedeUnclaimedErrorForUserIntervention('s');
  assert.ok(events.includes('released:error-surfaced'));
  rmSync(dir, { recursive: true, force: true });
});

test('with a supplied recovery.scheduler registry, begin and fail write only once to the registry', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-resume-registry-sched-'));
  const calls: string[] = [];
  let pending: { runId: string; attemptToken: number } | undefined;
  const instance = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({ abandonAutoResume() {} }) as never,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isProfileHeld: () => false,
    recovery: {
      scheduler: {
        begin(_id, runId, token) { calls.push(`begin:${runId}:${token}`); pending = { runId, attemptToken: token }; },
        get: () => pending,
        notifyFailed(_id, runId, token) { calls.push(`notify:${runId}:${token}`); pending = undefined; },
        failPending(_id, token) { calls.push(`failPending:${token}`); pending = undefined; },
        finishScheduledUsageLimitWait() {},
        bindRetryDispatch: () => () => {},
        clear(_id, runId, token) { calls.push(`clear:${runId}:${token}`); pending = undefined; },
        isAutoResumePending: (_id, runId) => pending?.runId === runId,
        onAutoResumeFailed: () => () => {},
        cancelAutoResume(_id, runId) { calls.push(`cancel:${runId}`); return pending?.runId === runId; },
      },
    },
    log: quiet,
  });
  instance.autoResumeBookkeeping.beginAttempt('s', 4);
  instance.schedulerAutoResume.begin('s', 'run-reg', 4, 'drop');
  instance.autoResumeBookkeeping.teardown('s');
  assert.deepEqual(calls, ['begin:run-reg:4', 'notify:run-reg:4']);

  calls.length = 0;
  instance.autoResumeBookkeeping.beginAttempt('s', 5);
  instance.schedulerAutoResume.begin('s', 'run-cancel-interrupted', 5, 'drop');
  assert.equal(instance.cancelSchedulerAutoResume('s', 'run-cancel-interrupted'), true);
  instance.disposeOwnedSchedulerRuns();
  assert.deepEqual(calls, ['begin:run-cancel-interrupted:5', 'cancel:run-cancel-interrupted', 'notify:run-cancel-interrupted:5']);

  calls.length = 0;
  const instanceCleared = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({ abandonAutoResume() {} }) as never,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isProfileHeld: () => false,
    recovery: {
      scheduler: {
        begin(_id, runId, token) { calls.push(`begin:${runId}:${token}`); pending = { runId, attemptToken: token }; },
        get: () => pending,
        notifyFailed(_id, runId, token) { calls.push(`notify:${runId}:${token}`); pending = undefined; },
        failPending(_id, token) { calls.push(`failPending:${token}`); pending = undefined; },
        finishScheduledUsageLimitWait() {},
        bindRetryDispatch: () => () => {},
        clear(_id, runId, token) { calls.push(`clear:${runId}:${token}`); pending = undefined; },
        isAutoResumePending: (_id, runId) => pending?.runId === runId,
        onAutoResumeFailed: () => () => {},
        cancelAutoResume(_id, runId) {
          calls.push(`cancel:${runId}`);
          if (pending?.runId !== runId) return false;
          pending = undefined;
          return true;
        },
      },
    },
    log: quiet,
  });
  instanceCleared.schedulerAutoResume.begin('s', 'run-cancel-wait', 6, 'usage-wait');
  assert.equal(instanceCleared.cancelSchedulerAutoResume('s', 'run-cancel-wait'), true);
  instanceCleared.disposeOwnedSchedulerRuns();
  assert.deepEqual(calls, ['begin:run-cancel-wait:6', 'cancel:run-cancel-wait']);

  const throwWarnings: unknown[] = [];
  const isolatedInstance = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({ abandonAutoResume() {} }) as never,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isProfileHeld: () => false,
    log: { debug() {}, info() {}, warn: (...args: unknown[]) => { throwWarnings.push(args); } } as never,
  });
  const survivingFails: Array<string | undefined> = [];
  isolatedInstance.schedulerAutoResume.onFailed('s-throw', 'run-throw', () => { throw new Error('listener boom'); });
  isolatedInstance.schedulerAutoResume.onFailed('s-survive', 'run-survive', err => { survivingFails.push(err); });
  isolatedInstance.schedulerAutoResume.begin('s-throw', 'run-throw', 1, 'first');
  isolatedInstance.schedulerAutoResume.begin('s-survive', 'run-survive', 2, 'second');
  isolatedInstance.disposeOwnedSchedulerRuns();
  assert.deepEqual(survivingFails, ['second']);
  assert.equal(throwWarnings.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('with a supplied recovery.scheduler, explicit stop marks the failure while a dropped stream stays failed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-resume-recovery-stop-'));
  type Failure = (error?: string, stopped?: true | 'during-recovery') => void;
  const listeners = new Map<string, Set<Failure>>();
  const calls: string[] = [];
  let pending: { runId: string; attemptToken: number; error?: string } | undefined;
  const notify = (runId: string, error: string | undefined, stopped?: true | 'during-recovery') => {
    for (const listener of [...listeners.get(runId) ?? []]) listener(error, stopped);
  };
  const instance = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({ abandonAutoResume() {} }) as never,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isProfileHeld: () => false,
    recovery: { scheduler: {
      begin(_id, runId, token, error) { pending = { runId, attemptToken: token, error }; },
      get: () => pending,
      notifyFailed(_id, runId, token, stopped) {
        calls.push(`notify:${runId}:${token}:${stopped ?? 'none'}`);
        const failed = pending; pending = undefined;
        notify(runId, failed?.error, stopped);
      },
      failPending(_id, token, stopped) {
        calls.push(`failPending:${token ?? 'none'}:${stopped ?? 'none'}`);
        const failed = pending; pending = undefined;
        if (failed) notify(failed.runId, failed.error, stopped);
      },
      finishScheduledUsageLimitWait() {},
      bindRetryDispatch: () => () => {},
      clear() { pending = undefined; },
      isAutoResumePending: (_id, runId) => pending?.runId === runId,
      onAutoResumeFailed(_id, runId, failed) {
        const set = listeners.get(runId) ?? new Set<Failure>();
        set.add(failed); listeners.set(runId, set);
        return () => { set.delete(failed); };
      },
      cancelAutoResume() { pending = undefined; return true; },
    } },
    log: quiet,
  });
  const outcomes: Array<{ error?: string; stopped?: true | 'during-recovery'; status: 'aborted' | 'failed' }> = [];
  const listen = (runId: string) => instance.schedulerAutoResume.onFailed('s', runId, (error, stopped) => {
    outcomes.push({ error, stopped, status: stopped ? 'aborted' : 'failed' });
  });
  listen('run-stop');
  instance.autoResumeBookkeeping.beginAttempt('s', 1);
  instance.schedulerAutoResume.begin('s', 'run-stop', 1, 'stream aborted');
  instance.resetForExplicitStop('s');
  assert.deepEqual(outcomes.at(-1), { error: 'stream aborted', stopped: 'during-recovery', status: 'aborted' });

  listen('run-drop');
  instance.autoResumeBookkeeping.beginAttempt('s', 2);
  instance.schedulerAutoResume.begin('s', 'run-drop', 2, 'stream aborted');
  instance.schedulerAutoResume.fail('s', 2);
  assert.deepEqual(outcomes.at(-1), { error: 'stream aborted', stopped: undefined, status: 'failed' });

  listen('run-next');
  instance.schedulerAutoResume.begin('s', 'run-next', 3, 'stream aborted');
  assert.equal(instance.schedulerAutoResume.isPending('s', 'run-next'), true);
  for (const listener of listeners.get('run-next') ?? []) listener('stream aborted', true);
  assert.deepEqual(outcomes.at(-1), { error: 'stream aborted', stopped: true, status: 'aborted' });
  assert.deepEqual(calls, ['failPending:none:during-recovery', 'notify:run-drop:2:none']);
  rmSync(dir, { recursive: true, force: true });
});

test('fallback schedulerAutoResume settles each path once across success, failure, stop, account switch, and closing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-resume-live-paths-'));
  let current = true;
  const instance = createHostAutoResume({
    userDataDir: () => dir,
    coordinator: () => ({ abandonAutoResume() {} }) as never,
    history: () => ({
      onTurnErrorEvent() {},
      markAutoResumeOutcome: async () => true,
      saveTurnStartedAtForDeferred() {},
      getLastAssistantTranscriptUuid: () => undefined,
      getSessionDbAgentKind: () => undefined,
      enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
    }) as never,
    getSession: () => null,
    createDbMessage: (async () => ({})) as never,
    rearmScheduledModelPreparation: (() => {}) as never,
    isCurrent: () => current,
    isProfileHeld: () => false,
    log: quiet,
  });

  const okFails: Array<string | undefined> = [];
  instance.schedulerAutoResume.onFailed('s-ok', 'run-ok', err => { okFails.push(err); });
  instance.schedulerAutoResume.begin('s-ok', 'run-ok', 1, 'transient');
  const unbind = instance.schedulerAutoResume.bindDispatch('s-ok', 'run-ok', 1, { sessionInstanceId: 'i1', turnGeneration: 1 });
  assert.ok(unbind);
  instance.schedulerAutoResume.settleDispatched('s-ok', 'run-ok', 1);
  assert.equal(instance.schedulerAutoResume.isPending('s-ok', 'run-ok'), false);

  const errFails: Array<string | undefined> = [];
  instance.schedulerAutoResume.onFailed('s-err', 'run-err', err => { errFails.push(err); });
  instance.schedulerAutoResume.begin('s-err', 'run-err', 2, 'fatal');
  instance.schedulerAutoResume.fail('s-err', 2);
  instance.schedulerAutoResume.fail('s-err', 2);
  assert.deepEqual(errFails, ['fatal']);

  const stopFails: Array<[string | undefined, true | 'during-recovery' | undefined]> = [];
  instance.schedulerAutoResume.onFailed('s-stop', 'run-stop', (err, stopped) => { stopFails.push([err, stopped]); });
  instance.autoResumeBookkeeping.beginAttempt('s-stop', 3);
  instance.schedulerAutoResume.begin('s-stop', 'run-stop', 3, 'before stop');
  instance.resetForExplicitStop('s-stop');
  assert.deepEqual(stopFails, [['before stop', 'during-recovery']]);

  const switchFails: Array<string | undefined> = [];
  instance.schedulerAutoResume.onFailed('s-switch', 'run-switch', err => { switchFails.push(err); });
  instance.schedulerAutoResume.begin('s-switch', 'run-switch', 4, 'before switch');
  current = false;
  instance.schedulerAutoResume.begin('s-late', 'run-late', 5, 'after switch');
  assert.equal(instance.schedulerAutoResume.isPending('s-late', 'run-late'), false);
  instance.disposeOwnedSchedulerRuns();
  instance.disposeOwnedSchedulerRuns();
  assert.deepEqual(okFails, []);
  assert.deepEqual(errFails, ['fatal']);
  assert.deepEqual(stopFails, [['before stop', 'during-recovery']]);
  assert.deepEqual(switchFails, ['before switch']);
  assert.equal(instance.schedulerAutoResume.isPending('s-switch', 'run-switch'), false);
  rmSync(dir, { recursive: true, force: true });
});

test('input-queue profile hold hooks run in order, isolate hook throws, and skip idle release and restore when stopping or re-held', async (t) => {
  const order: string[] = [];
  let reopenGate: PromiseWithResolvers<void> | null = null;
  let throwOnHold = false;
  let throwOnReopen = false;
  let stopDuringBeforeReopen = false;
  let reholdDuringAfterReopen = false;
  let deferredCalls = 0;

  const queue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    beforeProfileHold: () => {
      order.push('beforeProfileHold');
      if (throwOnHold) throw new Error('hook hold boom');
    },
    beforeProfileReopen: () => {
      order.push('beforeProfileReopen');
      if (stopDuringBeforeReopen) queue.beginStop();
    },
    afterProfileReopen: async () => {
      order.push('afterProfileReopen:start');
      if (reopenGate) await reopenGate.promise;
      if (reholdDuringAfterReopen) queue.holdForDesktop('re-held during restore');
      if (throwOnReopen) throw new Error('hook reopen boom');
      order.push('afterProfileReopen:end');
    },
    deferredTurnSettlements: () => {
      deferredCalls += 1;
      order.push('deferredTurnSettlements');
      return [];
    },
  });
  t.after(() => queue.dispose());

  throwOnHold = true;
  throwOnReopen = true;
  queue.holdForDesktop('hold 1');
  queue.holdForDesktop('hold 1 duplicate');
  assert.equal(queue.isHeldForDesktop(), true);
  assert.equal(await queue.releaseDesktopHold(), true);
  assert.deepEqual(order, [
    'beforeProfileHold',
    'beforeProfileReopen',
    'afterProfileReopen:start',
    'deferredTurnSettlements',
  ]);
  assert.equal(deferredCalls, 1);

  order.length = 0;
  throwOnHold = false;
  throwOnReopen = false;
  reholdDuringAfterReopen = true;
  reopenGate = Promise.withResolvers<void>();
  queue.holdForDesktop('hold 2');
  const releasingRehold = queue.releaseDesktopHold();
  await new Promise(resolve => setImmediate(resolve));
  reopenGate.resolve();
  assert.equal(await releasingRehold, false);
  assert.equal(queue.isHeldForDesktop(), true);
  assert.deepEqual(order, [
    'beforeProfileHold',
    'beforeProfileReopen',
    'afterProfileReopen:start',
    'beforeProfileHold',
    'afterProfileReopen:end',
  ]);
  assert.equal(deferredCalls, 1);

  order.length = 0;
  reholdDuringAfterReopen = false;
  reopenGate = null;
  stopDuringBeforeReopen = true;
  const intervals: unknown[] = [];
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = origSetInterval(...args);
    intervals.push(handle);
    return handle;
  }) as typeof setInterval;
  let stopReleaseResult: boolean | undefined;
  try {
    stopReleaseResult = await queue.releaseDesktopHold();
  } finally {
    globalThis.setInterval = origSetInterval;
    for (const h of intervals) clearInterval(h as ReturnType<typeof setInterval>);
  }
  assert.equal(stopReleaseResult, false);
  assert.deepEqual(order, ['beforeProfileReopen']);
  assert.equal(deferredCalls, 1);
  assert.equal(intervals.length, 0);

  let afterReopenDeferred = 0;
  const afterGate = Promise.withResolvers<void>();
  const stopAfterQueue = createInputQueue({
    getMaker: () => null,
    hub: { publish() {} },
    afterProfileReopen: async () => {
      await afterGate.promise;
    },
    deferredTurnSettlements: () => {
      afterReopenDeferred += 1;
      return [];
    },
  });
  t.after(() => stopAfterQueue.dispose());
  stopAfterQueue.holdForDesktop('hold 3');
  const releasingDuringAfter = stopAfterQueue.releaseDesktopHold();
  await new Promise(resolve => setImmediate(resolve));
  stopAfterQueue.beginStop();
  afterGate.resolve();
  assert.equal(await releasingDuringAfter, false);
  assert.equal(afterReopenDeferred, 0);
});

test('turn-executor optional observeTurnEvent and usageLimitAutoResume.noteProgress are dormant when omitted and active when supplied', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'turn-exec-ports-'));
  configureUserDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const observed: Array<{ id: string; type: string }> = [];
  let progressCalls = 0;
  const runWith = async (withPorts: boolean) => {
    const maker = createFakeMaker();
    const ar = withPorts
      ? createHostAutoResume({
          userDataDir: () => dir,
          coordinator: () => ({ abandonAutoResume() {} }) as never,
          history: () => ({
            onTurnErrorEvent() {},
            markAutoResumeOutcome: async () => true,
            saveTurnStartedAtForDeferred() {},
            getLastAssistantTranscriptUuid: () => undefined,
            getSessionDbAgentKind: () => undefined,
            enqueueDurableWrite: async (_label: string, fn: (scope: never) => unknown) => fn(undefined as never),
          }) as never,
          getSession: () => null,
          createDbMessage: (async () => ({})) as never,
          rearmScheduledModelPreparation: (() => {}) as never,
          isProfileHeld: () => false,
          recovery: { usage: { noteUserAction() {}, noteProgress() { progressCalls += 1; } } },
          log: quiet,
        })
      : undefined;
    const executor = createTurnExecutor({
      getMaker: () => maker,
      hub: { publish() {} },
      isCurrent: () => true,
      assertCurrent: () => {},
      isStoppingRuntime: () => false,
      readSession: async () => ({ id: 's-turn', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir }),
      persistMessage: async () => {},
      onPersistenceError() {},
      onTerminal() {},
      sent() {},
      statDirectory: async () => ({ isDirectory: () => true }),
      readAuthorizationHistory: async () => [],
      admitLocalRoute: async () => {},
      getAutoResume: () => ar,
      ...(withPorts ? { observeTurnEvent: (s: { id: string }, e: { type: string }) => { observed.push({ id: s.id, type: e.type }); } } : {}),
    });
    const session = await maker.createSession({ id: 's-turn', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir });
    const sending = executor.send('s-turn', 'hello', { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir }, { clientId: withPorts ? 'c2' : 'c1' });
    await waitUntil(() => session.sent.length === 1, 'turn executor send');
    session.emit({ type: 'text', data: { text: 'hi', isFinal: true }, sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });
    session.emit({ type: 'done', data: {}, sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });
    await sending;
    await settleLoops();
    await executor.close('s-turn', undefined, { deleted: true });
  };

  await runWith(false);
  assert.equal(observed.length, 0);
  assert.equal(progressCalls, 0);

  await runWith(true);
  assert.ok(observed.some(item => item.id === 's-turn' && item.type === 'text'));
  assert.ok(progressCalls >= 1);
});

async function settleLoops() {
  for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve));
}

async function waitUntil(done: () => unknown, what: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await done()) return;
    await settleLoops();
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function setupLiveSchedulerRun(t: test.TestContext) {
  const OWNER = 'owner-x3-hooks-live';
  const TASK = 'task-x3-hooks-live';
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-x3-hooks-sched-'));
  const sqlite = new Database(path.join(dir, 'scheduler.db'));
  for (const table of [sessions, botSessionLinks, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) {
    const columns = Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(', ')})`);
  }
  sqlite.prepare(`INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source,
    permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, 'Nightly', 'codex', 'gpt-6-astra', ?, 'project',
    'active', 'desktop', 'ask', 0, 1, 1)`).run(TASK, dir);
  configureUserDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: OWNER });
  const db = drizzle(sqlite);
  setCurrentDbClient({ sqlite, drizzle: db } as never, OWNER);

  const maker = Object.assign(createFakeMaker(), {
    isSessionAlive: (id: string) => maker.getSession(id) !== null,
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  });
  let owner = { id: OWNER };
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
  });
  const createScheduler = (queue: ReturnType<typeof createQueue>) => createHostScheduler({
    profileHold: queue.profileHoldReason,
    profileHoldGeneration: queue.profileHoldGeneration,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => queue.workingDirectoryRecovery()),
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async (opts: { id: string; permissionMode?: string }) => maker.createSession(opts),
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
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected worktree check'),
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
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await scheduler.stop();
    await queue.dispose();
  };
  t.after(async () => {
    t.mock.timers.reset();
    await cleanup();
    clearCurrentDbClient();
    sqlite.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const engine = scheduler.mcp.getScheduler();
  const plan = await engine.create({
    name: 'nightly', prompt: 'long job', kind: 'cron', cronExpr: '0 3 * * *', timezone: 'UTC', agentKind: 'codex',
    useWorktree: false, workspaceKind: 'project', workingDir: dir, targetSessionId: TASK,
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);
  const failedEvents: unknown[] = [];
  engine.on('failed' as never, ev => { failedEvents.push(ev); });
  let finished = false;
  const fire = engine.runNow(plan.id).finally(() => { finished = true; });
  void fire.catch(() => {});
  await Promise.race([fire, waitUntil(() => [...maker.sessions.values()][0]?.sent.length === 1, 'scheduled prompt')]);
  const [session] = maker.sessions.values();
  assert.ok(session);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emit = (event: { type: string; data: object }) => session.emit({
    ...event,
    turnOrigin: session.getCurrentTurnOrigin(),
    sessionTurnGeneration: session.generation,
    sessionInstanceId: session.instanceId,
  });
  emit({ type: 'text', data: { text: 'half done', isFinal: true } });
  emit({ type: 'error', data: { message: 'Upstream overloaded', reason: 'upstream-overload', isTerminal: true } });
  emit({ type: 'done', data: {} });
  await settleLoops();
  assert.ok(queue.projection(session.id).autoResumePending);

  return {
    db, maker, queue, scheduler, engine, plan, failedEvents,
    isFinished: () => finished,
    switchOwner: (next: string) => { owner = { id: next }; },
    readRun: async () => (await engine.listRuns(plan.id))[0],
    reopenAndReadRun: async () => {
      const nextQueue = createQueue();
      const nextScheduler = createScheduler(nextQueue);
      await nextScheduler.start({ maker: maker as never, getDb: () => db as never });
      const run = (await nextScheduler.mcp.getScheduler().listRuns(plan.id))[0];
      await nextScheduler.stop();
      await nextQueue.dispose();
      return run;
    },
    markCleaned: () => { cleaned = true; },
  };
}

for (const mode of ['normal-exit', 'account-switch'] as const) {
  test(`live Host ${mode} with main.ts beginStop order keeps waiting scheduled auto-resume interrupted without spurious failure`, { timeout: 60_000 }, async t => {
    const h = await setupLiveSchedulerRun(t);
    h.scheduler.beginStop();
    h.queue.beginStop();
    await settleLoops();
    await h.scheduler.stop();
    await h.queue.dispose();
    if (mode === 'account-switch') h.switchOwner('owner-next');
    h.markCleaned();
    assert.equal(h.failedEvents.length, 0);
    if (mode === 'normal-exit') {
      const run = await h.reopenAndReadRun();
      assert.equal(run.status, 'interrupted');
      assert.equal(run.errorMsg, 'app restarted');
    }
  });
}

test('live Host profile hold and release settles an orphaned waiting scheduled auto-resume exactly once instead of hanging forever', { timeout: 60_000 }, async t => {
  const h = await setupLiveSchedulerRun(t);
  h.queue.holdForDesktop('Desktop took the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  await waitUntil(() => h.isFinished(), 'orphaned scheduled run to settle after hold release');
  const run = await h.readRun();
  assert.equal(run.status, 'failed');
  assert.equal(h.failedEvents.length, 1);
  await h.scheduler.stop();
  await h.queue.dispose();
  h.markCleaned();
  assert.equal(h.failedEvents.length, 1);
});

test('when groupRecovery is omitted, hostCoordinatorDeps and createInputQueue keep existing behavior unchanged', async (t) => {
  const published: unknown[] = [];
  const publish = (projection: unknown) => { published.push(projection); };
  const dir = mkdtempSync(path.join(tmpdir(), 'dormant-group-recovery-'));
  const sqlite = new Database(path.join(dir, 'dormant.db'));
  for (const table of [sessions, messages]) {
    const columns = Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(', ')})`);
  }
  for (const sid of ['s-plugin-unreceipted', 's-plugin-authorized', 's-bg-live', 's-bg-hold']) {
    sqlite.prepare(`INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source,
      permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, ?, 'codex', 'gpt-6-astra', ?, 'project',
      'active', 'desktop', 'ask', 0, 1, 1)`).run(sid, sid, dir);
  }
  configureUserDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: 'owner-dormant' });
  const db = drizzle(sqlite);
  setCurrentDbClient({ sqlite, drizzle: db } as never, 'owner-dormant');
  const owner = { id: 'owner-dormant' };
  const maker = createFakeMaker();
  const cleanupQueue = createInputQueue({
    getMaker: () => maker,
    getOwner: () => owner,
    hub: { publish() {} },
    readSession: async (id: string) => ({
      id,
      source: 'desktop',
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: null,
      workingDir: dir,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    statDirectory: async () => ({ isDirectory: () => true }),
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    hasAssistantProgressAfter: async () => false,
    admitLocalRoute: async () => {},
    sent() {},
  });
  t.after(async () => {
    try { await cleanupQueue.dispose(); } finally {
      clearCurrentDbClient();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const autoRes = autoResume();
  t.after(() => autoRes.cleanup());
  const baseCoordinatorCtx = {
    deps: {
      getMaker: () => maker as never,
      readSession: async () => ({ id: 's-dormant' } as never),
      hasAssistantProgressAfter: async () => false,
      rewindPersistedUserMessageAfterClear: async () => {},
      loadClearBoundary: async () => 0,
      getPersistedClientIds: async () => new Set(),
      resolveSessionReferences: async () => [],
      supersedeRetriedUserTurn: async () => {},
      touchSessionActivity: async () => {},
      hub: { publish() {} },
    } as never,
    executor: {
      send: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }) as never,
      steer: async () => {},
      abort: async () => {},
      isRunning: () => false,
      isSettling: () => false,
      reconcileIdle: async () => {},
      beforeDispatchUserTurn: async () => undefined,
      onUndispatchedUserTurn() {},
      persistTerminalSendError: async () => {},
      autoResumeHistory: () => ({ getLastAssistantTranscriptUuid: () => undefined }),
      onPersistedSendRejected() {},
      closeRuntime: async () => {},
    } as never,
    coordinator: () => ({ getProjection: () => ({}), hasActiveDispatchedTurn: () => false, hasQueuedItemWhere: () => false, getClearBoundaryMs: () => 0 }) as never,
    scheduleBridge: () => ({
      onPersistedSendRejected() {},
      recoverySourceClientId: () => undefined,
      modelFallbackAllowed: () => false,
      rejectStartup() {},
    }),
    assertCurrent() {},
    mayStartQueuedDispatch: () => true,
    noteAborting() {},
    publish: publish as never,
    persist: async () => {},
    flushed: async () => {},
    loadQueueSnapshot: async () => [],
    restoreQueueAttachments: async () => {},
    sealDiscardedInput() {},
    afterSnapshot() {},
    attachmentOwnership: { getCurrentReceipts: () => [], markPersistenceStarted() {}, settleDurable: async () => {}, markPersistenceFailed() {}, transferCurrent() {}, getCurrentOwnerId: () => undefined, markDurable: async () => {}, discardClient() {} } as never,
    acceptedCallbacks: { run: async () => {}, rollback: async () => {}, discard() {} } as never,
    schedulePreparations: new Map(),
    scheduleDiscardWatchers: new Map(),
    autoResume: autoRes.instance,
    rollover: () => null,
    noteQuietArchiveUserAction() {},
    takeQuietHandoff: () => undefined,
  };
  for (const depsWithout of [
    hostCoordinatorDeps(baseCoordinatorCtx),
    hostCoordinatorDeps({ ...baseCoordinatorCtx, groupRecovery: null }),
  ]) {
    assert.equal(depsWithout.emitProjection, publish);
    assert.equal(depsWithout.providerGroupSwitchCandidate, undefined);
    assert.equal(depsWithout.onUsageLimitedTurnError, undefined);
    assert.equal(depsWithout.onNetworkRecoverableError, undefined);
    assert.equal(depsWithout.onSchedulerQueueHeadRetryClaim, undefined);
  }

  await maker.createSession({ id: 's-plugin-unreceipted', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir });
  await cleanupQueue.enqueue('s-plugin-unreceipted', {
    clientId: 'plugin-target:unreceipted',
    text: 'blocked plugin target',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  await waitUntil(
    () => Boolean(cleanupQueue.projection('s-plugin-unreceipted').error)
      && cleanupQueue.projection('s-plugin-unreceipted').pendingQueue.length === 0,
    'unreceipted plugin-target rejected without reaching engine',
  );
  assert.equal(maker.getSession('s-plugin-unreceipted')?.sent.length ?? 0, 0);

  const acceptedTargets: Array<[string, string]> = [];
  const unbindPlugin = cleanupQueue.bindPluginTaskLifecycle({
    onAccepted: async () => {},
    onDiscarded() {},
    onSettled() {},
    onTargetAccepted: async (id: string, item: { clientId: string }) => { acceptedTargets.push([id, item.clientId]); },
  });
  await maker.createSession({ id: 's-plugin-authorized', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir });
  await cleanupQueue.enqueue('s-plugin-authorized', {
    clientId: 'plugin-target:authorized',
    text: 'allowed plugin target',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  await waitUntil(() => (maker.getSession('s-plugin-authorized')?.sent.length ?? 0) === 1, 'authorized plugin-target sent');
  assert.deepEqual(acceptedTargets, [['s-plugin-authorized', 'plugin-target:authorized']]);
  unbindPlugin();

  const steered: string[] = [];
  await maker.createSession({ id: 's-bg-live', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir });
  await cleanupQueue.enqueue('s-bg-live', {
    clientId: 'bg-first',
    text: 'first',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  await waitUntil(() => (maker.getSession('s-bg-live')?.sent.length ?? 0) === 1, 'bg-first sent');
  const bgSession = maker.getSession('s-bg-live');
  assert.ok(bgSession);
  bgSession.capabilities = { ...bgSession.capabilities, sameTurnSteer: { supported: true } };
  let bgAwaiting = false;
  bgSession.isAwaitingBackgroundTasks = () => bgAwaiting;
  bgSession.isTurnRunning = () => true;
  bgSession.steer = async (msg: { content: string }) => { bgAwaiting = false; steered.push(msg.content); return { accepted: true }; };
  await cleanupQueue.enqueue('s-bg-live', {
    clientId: 'bg-second',
    text: 'second',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  await settleLoops();
  assert.deepEqual(steered, []);
  bgAwaiting = true;
  bgSession.emit({ type: 'done', turnContinuationId: 0 });
  await waitUntil(() => steered.length === 1, 'live background-wait steer without groupRecovery');
  assert.match(steered[0]!, /second/);

  await cleanupQueue.enqueue('s-bg-live', {
    clientId: 'bg-third-after-stop',
    text: 'third after stop',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  bgAwaiting = true;
  cleanupQueue.beginStop();
  bgSession.emit({ type: 'done', turnContinuationId: 0 });
  await settleLoops();
  assert.equal(steered.length, 1);

  await cleanupQueue.dispose();
  assert.equal(cleanupQueue.isHeldForDesktop(), false);

  const holdSteered: string[] = [];
  await maker.createSession({ id: 's-bg-hold', agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir });
  await cleanupQueue.enqueue('s-bg-hold', {
    clientId: 'bg-hold-first',
    text: 'hold first',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  await waitUntil(() => (maker.getSession('s-bg-hold')?.sent.length ?? 0) === 1, 'bg-hold-first sent');
  const holdSession = maker.getSession('s-bg-hold');
  assert.ok(holdSession);
  holdSession.capabilities = { ...holdSession.capabilities, sameTurnSteer: { supported: true } };
  let holdAwaiting = true;
  holdSession.isAwaitingBackgroundTasks = () => holdAwaiting;
  holdSession.isTurnRunning = () => true;
  holdSession.steer = async (msg: { content: string }) => { holdAwaiting = false; holdSteered.push(msg.content); return { accepted: true }; };
  await cleanupQueue.enqueue('s-bg-hold', {
    clientId: 'bg-hold-second',
    text: 'hold second',
    workingDir: dir,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'ask',
    createOpts: { agentKind: 'codex', model: 'gpt-6-astra', workingDir: dir },
  } as never);
  cleanupQueue.holdForDesktop('desktop hold');
  assert.equal(cleanupQueue.isHeldForDesktop(), true);
  holdSession.emit({ type: 'done', turnContinuationId: 0 });
  await settleLoops();
  assert.deepEqual(holdSteered, []);
  holdSession.isTurnRunning = () => false;
  holdSession.emit({ type: 'done', data: {} });
  await waitUntil(() => !cleanupQueue.hasRunningTurns(), 'hold turn ended');
  assert.equal(await cleanupQueue.releaseDesktopHold(), true);
});
