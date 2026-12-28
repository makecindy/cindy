import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { InterruptedTurnAutoResumeGuard } from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.ts';
import { createUsageLimitRecoveryStore } from '../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostGroupRecoverySupply } from './provider-group-recovery-supply.ts';
import { createHostGroupTurnRecoveryAssembly } from './provider-group-turn-recovery.ts';

const SESSION = 's1';
const MESSAGE = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise<void>(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), what);
}

const item = (): AgentInputQueuedMessage => ({
  clientId: 'c1', text: 'hello', persistedContent: 'hello', chatMessage: { role: 'user', content: 'hello', clientId: 'c1' },
  workingDir: '/p', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
  createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture' },
}) as AgentInputQueuedMessage;

async function build(t: TestContext, options: { resetAt?: number | null; scheduler?: boolean; gateFirstRead?: boolean; throwPersist?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'group-supply-'));
  let supply: ReturnType<typeof createHostGroupRecoverySupply> | undefined;
  let group: ReturnType<typeof createHostGroupTurnRecoveryAssembly> | undefined;
  let realStore: ReturnType<typeof createUsageLimitRecoveryStore> | undefined;
  t.after(async () => {
    try { supply?.dispose(); } catch {}
    try { group?.dispose(); } catch {}
    await realStore?.flush();
    rmSync(dir, { recursive: true, force: true });
  });
  configureUserDataDir(dir);
  const clock = { now: 5_000_000 };
  const timers: Array<{ fn: () => void; cleared: boolean }> = [];
  const sends: string[] = [];
  let dispatched = Promise.withResolvers<void>();
  let generation = 1;
  const saves: string[] = [];
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug() {}, warn() {} } } as never);
  const createdStore = createUsageLimitRecoveryStore({ filePath: () => path.join(dir, 'waits.json'), scopeKey: activeOwnerScopeKey, log: { info() {}, warn() {} } });
  realStore = createdStore;
  const store: typeof createdStore = { ...createdStore, save: (record, live) => { saves.push(record.id); return createdStore.save(record, live); } };
  let coordinator!: AgentInputCoordinator;
  const quiet = { info() {}, warn() {} };
  const createdSupply = createHostGroupRecoverySupply({
    coordinator: () => coordinator,
    inputQueue: { profileHoldGeneration: () => generation },
    usage: {
      now: () => clock.now, random: () => 0,
      setTimer: fn => { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
      clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
      isEligible: async () => true,
      resolveResetAt: async () => options.resetAt === undefined ? clock.now + 10_000 : options.resetAt,
      readRow: async () => {
        if (options.gateFirstRead && reads++ === 0) await gate.promise;
        return { status: 'active', agentKind: 'codex', model: 'fixture' };
      },
      isScheduleOriginCurrent: async () => true,
      store, settleTerminalChildTaskFailure() {}, network: null, log: quiet,
    },
    scheduler: { clearNetworkWait() {}, teardown() {}, failureDetail: message => message, log: quiet },
    held: {
      capture: options.throwPersist ? (sessionId, data) => ({ sessionId, data }) : () => null,
      persist() { if (options.throwPersist) throw new Error('persist boom'); },
      surface() {}, settleFailure() {}, deliverTerminal() {},
      bookkeeping: { stashSuppressedError() {}, stashOrcaSuppressedTerminal() {}, stashBotGroupSuppressedTerminal() {} },
      noteUserAction() {}, log: quiet,
    },
    evidence: { getSession: () => undefined, isLocalAccountPoolTurn: () => false, hasLocalAccountGroupBinding: () => false, isTerminalError: () => true },
  });
  supply = createdSupply;
  const createdGroup = createHostGroupTurnRecoveryAssembly({
    executor: () => null, isWorker: () => false, acceptsAccountsExhausted: () => false,
    get coordinator() { return coordinator; }, log: quiet, guard, inputQueue: { profileHoldGeneration: () => generation },
    ...createdSupply.groupSources,
  });
  group = createdGroup;
  const make = () => new AgentInputCoordinator({
    emitProjection(projection) { createdSupply.usageWait.reconcile(projection.sessionId); createdSupply.scheduler.reconcile(projection.sessionId); },
    isTurnRunning: () => false, hasPendingInteraction: () => false, hasAssistantProgressAfter: async () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_id, _message, _opts, sendOpts) => {
      sends.push('send');
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    onDispatchedUserTurn: (id, queuedItem, _at, attemptToken) => { createdSupply.scheduler.noteDispatched(id, queuedItem, attemptToken); dispatched.resolve(); },
    onSchedulerQueueHeadRetryClaim: (id, clientId, runId, attemptToken) => createdSupply.scheduler.noteQueueHeadRetryClaim(id, clientId, runId, attemptToken),
    onUiRetry: (id, clientId, source) => { if (source === 'auto') createdSupply.scheduler.noteAutoUiRetry(id, clientId); },
    steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    providerGroupSwitchCandidate: createdGroup.providerGroupSwitchCandidate,
    onUsageLimitedTurnError: (id, signals, queuedItem, token, only) => createdGroup.onUsageLimitedTurnError(id, signals,
      options.scheduler ? { ...queuedItem, origin: { kind: 'scheduler', runId: 'run', scheduleId: 'sch' } } as never : queuedItem, token, only),
  });
  const start = async () => {
    coordinator = make();
    await coordinator.enqueue(SESSION, item());
    await dispatched.promise;
  };
  await start();
  return { get coordinator() { return coordinator; }, supply: createdSupply, timers, sends, clock, store, saves,
    openGate: () => gate.resolve(), reads: () => reads,
    holdAndRebuild: async () => { createdSupply.suspend(); generation++; dispatched = Promise.withResolvers<void>(); await start(); } };
}

const failTurn = async (h: Awaited<ReturnType<typeof build>>) => {
  h.coordinator.onTurnEvent(SESSION, 'error', MESSAGE, { sdkError: 'rate_limit' });
  h.coordinator.onTurnEvent(SESSION, 'done');
};

test('a scheduler turn waits for the reset, asks the runner for capacity, and continues exactly once', async (t) => {
  const h = await build(t, { scheduler: true });
  const events: string[] = [];
  let capacity = false;
  const failures: string[] = [];
  h.supply.scheduler.onAutoResumeFailed(SESSION, 'run', error => { failures.push(String(error)); },
    { start: () => { events.push('start'); }, resume: () => { events.push('resume'); return capacity; } });
  await failTurn(h);
  await until(() => h.timers.length > 0 && h.store.readAll().length > 0, 'armed and saved');
  assert.deepEqual(events, ['start']);
  assert.equal(h.supply.scheduler.get(SESSION)?.usageLimitToken !== undefined, true);
  const before = h.sends.length;
  h.timers[0]!.fn();
  await until(() => h.timers.length > 1, 're-armed while the runner has no capacity');
  assert.equal(h.sends.length, before);
  capacity = true;
  h.timers[1]!.fn();
  await until(() => h.sends.length > before, 'resumed');
  await flush();
  assert.equal(h.sends.length, before + 1);
  assert.deepEqual(events, ['start', 'resume', 'resume']);
  assert.deepEqual(failures, []);
  assert.equal(h.store.readAll().length, 0);
});

test('without a usable reset time the scheduler run ends once and the error is left for the user', async (t) => {
  const h = await build(t, { scheduler: true, resetAt: null });
  const failures: string[] = [];
  h.supply.scheduler.onAutoResumeFailed(SESSION, 'run', () => { failures.push('failed'); });
  await failTurn(h);
  await until(() => failures.length > 0, 'run finished');
  await flush();
  assert.deepEqual(failures, ['failed']);
  assert.equal(h.supply.scheduler.get(SESSION), undefined);
  assert.equal(h.timers.length, 0);
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), false);
  assert.equal(h.coordinator.getProjection(SESSION).error, MESSAGE);
});

test('suspending while waiting stops the timer and the saved wait survives for the next owner', async (t) => {
  const h = await build(t);
  await failTurn(h);
  await until(() => h.timers.length > 0 && h.store.readAll().length > 0, 'armed and saved');
  const before = h.sends.length;
  h.supply.suspend();
  assert.equal(h.timers[0]!.cleared, true);
  h.timers[0]!.fn();
  await flush();
  assert.equal(h.sends.length, before);
  assert.equal(h.store.readAll().length, 1);
});

test('a save still running from before a hold never lands on the same token of the rebuilt coordinator', async (t) => {
  const h = await build(t, { gateFirstRead: true });
  await failTurn(h);
  await until(() => h.reads() > 0, 'old save started');
  await h.holdAndRebuild();
  await h.supply.usageWait.restoreAll();
  await failTurn(h);
  await until(() => h.saves.length === 1 && h.store.readAll().length === 1, 'new wait saved');
  const fresh = h.store.readAll()[0]!;
  h.openGate();
  await flush();
  await h.supply.usageWait.flush();
  await flush();
  assert.equal(h.saves.length, 1);
  assert.deepEqual(h.store.readAll().map(record => record.id), [fresh.id]);
});

test('suspend and dispose still stop usage timers and scheduler entries even when held settlement throws', async (t) => {
  const h = await build(t, { throwPersist: true });
  await failTurn(h);
  await until(() => h.timers.length > 0 && h.store.readAll().length > 0, 'armed and saved');
  h.supply.held.errors.stash(SESSION, 1, { message: MESSAGE });
  assert.throws(() => h.supply.suspend(), /persist boom/);
  assert.equal(h.timers[0]!.cleared, true);

  h.supply.held.errors.stash(SESSION, 2, { message: MESSAGE });
  h.supply.scheduler.openUsageLimit(SESSION, 'run-throw', 2, MESSAGE);
  assert.throws(() => h.supply.dispose(), /persist boom/);
  assert.equal(h.supply.scheduler.get(SESSION), undefined);
});
