import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentInputCoordinator } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { InterruptedTurnAutoResumeGuard } from '../../../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.ts';
import type { AgentInputQueuedMessage } from '../../../../../desktop/src/shared/agentInputQueue.ts';
import type { ProviderGroupTurnErrorHooks } from '../../../../../desktop/src/main/provider-group/service.ts';
import { createHostSchedulerRecoveryRegistry } from './schedulerRecoveryRegistryCore.ts';
import { createHostGroupTurnRecovery, type HostGroupTurnExecutor, type HostGroupTurnRecoveryPorts } from './groupTurnRecoveryCore.ts';

const SESSION = 's1';

function queued(clientId = 'c1'): AgentInputQueuedMessage {
  return {
    clientId, text: 'hello', persistedContent: 'hello',
    chatMessage: { role: 'user', content: 'hello', clientId },
    workingDir: '/project', model: 'fixture', effort: 'medium', permissionMode: 'default',
    hostAcceptedAtMs: 1, createOpts: { agentKind: 'codex', workingDir: '/project', model: 'fixture' },
  } as AgentInputQueuedMessage;
}

interface Calls {
  candidate: number; usage: Array<{ token: number; providerGroupOnly?: true }>;
  executor: Array<{ token: number; hooks: ProviderGroupTurnErrorHooks; done: PromiseWithResolvers<void> }>;
  waits: Array<{ token: number; pending?: unknown }>; releases: number[]; discards: number[]; adopts: number[]; budgetReleases: number; claims: number;
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
  cancels: unknown[][]; progress: unknown[][];
}

async function harness(options: {
  executor?: HostGroupTurnExecutor | null; canRetry?: boolean; owner?: () => string; generation?: () => number;
  exhausted?: boolean; mayHandle?: boolean; worker?: boolean; resumable?: boolean; registry?: boolean; throwCanRetry?: boolean; claim?: boolean;
  realHeld?: boolean; throwExhausted?: boolean; throwTimer?: boolean; throwExecutorInTurn?: boolean;
} = {}) {
  const calls: Calls = { candidate: 0, usage: [], executor: [], waits: [], releases: [], discards: [], adopts: [],
    budgetReleases: 0, claims: 0, timers: [], cancels: [], progress: [] };
  let coordinator!: AgentInputCoordinator;
  let owner = 'owner-a', generation = 1, retry = options.canRetry ?? true;
  const executor: HostGroupTurnExecutor | null = options.executor === undefined ? {
    mayHandleTurnError: () => options.mayHandle ?? true,
    onTurnError: (_id, _signals, token, hooks) => {
      const done = Promise.withResolvers<void>();
      calls.executor.push({ token, hooks, done });
      return done.promise;
    },
  } : options.executor;
  const registry = options.registry ? createHostSchedulerRecoveryRegistry({
    coordinator: () => coordinator, clearUsageWait() {}, clearNetworkWait() {}, teardown() {},
    failureDetail: message => message, log: { info() {} },
  }) : null;
  const ports: HostGroupTurnRecoveryPorts = {
    executor: () => { if (options.throwExecutorInTurn && calls.usage.length > 0) throw new Error('executor'); return executor; },
    canRetry: () => { if (options.throwCanRetry) throw new Error('canRetry'); return retry; },
    isWorker: () => options.worker ?? false,
    acceptsAccountsExhausted: () => true,
    ownerKey: options.owner ?? (() => owner),
    holdGeneration: options.generation ?? (() => generation),
    get coordinator() {
      return new Proxy(coordinator, { get(target, key) {
        if (key === 'cancelUsageLimitWait') return (...args: unknown[]) => { calls.cancels.push(args); return (target.cancelUsageLimitWait as (...a: unknown[]) => unknown)(...args); };
        if (key === 'setProviderGroupSwitchHoldProgress') return (...args: unknown[]) => { calls.progress.push(args); return (target.setProviderGroupSwitchHoldProgress as (...a: unknown[]) => unknown)(...args); };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
    budget: { isExhausted: () => { if (options.throwExhausted) throw new Error('budget'); return options.exhausted ?? false; },
      ...(options.claim === undefined ? {} : { claim: () => { calls.claims++; return options.claim!; } }), release: () => { calls.budgetReleases++; } },
    scheduler: registry,
    waitForReset: async (_id, _signals, token, _recovery, pending) => {
      calls.waits.push(pending ? { token, pending } : { token });
      if (pending) pending.providerGroupPending = false;
      return true;
    },
    held: {
      release: (id, holdId) => { calls.releases.push(holdId); if (options.realHeld) coordinator.releaseProviderGroupSwitchHold(id, holdId); },
      discard: (id, holdId) => { calls.discards.push(holdId); if (options.realHeld) coordinator.releaseProviderGroupSwitchHold(id, holdId); },
      adopt: (_id, _holdId, token) => { calls.adopts.push(token); },
      hasWorkerTerminal: () => false,
      noteUserAction: () => {},
    },
    holdMaxMs: 180_000,
    setTimer: (fn, ms) => { if (options.throwTimer) throw new Error('timer'); const t = { fn, ms, cleared: false }; calls.timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
    log: { warn: () => {} },
  };
  const recovery = createHostGroupTurnRecovery(ports);
  let dispatched = Promise.withResolvers<void>();
  const make = () => new AgentInputCoordinator({
    emitProjection() {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_s, _w, _c, sendOpts) => { await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal); return { kind: 'session-dispatch', source: 'test', dispatched: true }; },
    onDispatchedUserTurn: () => dispatched.resolve(),
    onResumableTurnError: () => options.resumable ? ({ sessionTotal: 3 }) as never : null,
    steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    providerGroupSwitchCandidate: (id, signals, item) => { calls.candidate++; return recovery.providerGroupSwitchCandidate(id, signals, item); },
    claimExternalAutomaticRecovery: () => true,
    onUsageLimitedTurnError: (id, signals, item, token, only) => {
      calls.usage.push({ token, ...(only ? { providerGroupOnly: true as const } : {}) });
      recovery.onUsageLimitedTurnError(id, signals, item, token, only);
    },
  });
  coordinator = make();
  return { get coordinator() { return coordinator; }, calls, recovery, registry, get dispatched() { return dispatched.promise; },
    setOwner: (next: string) => { owner = next; }, bumpGeneration: () => { generation++; }, setRetry: (next: boolean) => { retry = next; },
    rebuild: () => { dispatched = Promise.withResolvers<void>(); coordinator = make(); } };
}

async function failTurn(h: Awaited<ReturnType<typeof harness>>, message = 'Selected model is at capacity') {
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', message, { reason: 'upstream-overload', errorStatus: 529 });
  await new Promise(resolve => setImmediate(resolve));
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
type H = Awaited<ReturnType<typeof harness>>;
const first = (h: H) => h.calls.executor[0]!;
const token = (h: H) => h.calls.usage[0]!.token;
const schedulerSignals = { message: 'Selected model is at capacity', reason: 'upstream-overload', errorStatus: 529 } as never;
const signals = { message: 'Selected model is at capacity', reason: 'upstream-overload', errorStatus: 529 } as never;

test('the candidate token comes from the ended-turn callback and leases the one recovery', async () => {
  const h = await harness();
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, 1), null);
  assert.equal(h.coordinator.leaseUsageLimitRecovery(SESSION, 1), null);
  h.coordinator.onTurnEvent(SESSION, 'error', 'Selected model is at capacity', { reason: 'upstream-overload', errorStatus: 529 });
  await flush();
  assert.equal(h.calls.usage.length, 1);
  assert.equal(first(h).token, token(h));
  const lease = h.recovery.lease.leaseRecovery(SESSION, token(h));
  assert.ok(lease);
  assert.equal(lease, h.coordinator.leaseUsageLimitRecovery(SESSION, token(h)));
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h) + 1), null);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), true);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, {}), false);
  assert.equal(h.calls.waits.length, 0);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);
});

test('a resumed turn discards the held error and finishing releases that hold once by id', async () => {
  const h = await harness();
  await failTurn(h);
  first(h).hooks.continuing?.();
  first(h).hooks.resumed?.();
  assert.deepEqual(h.calls.discards, [1]);
  first(h).done.resolve();
  await flush();
  assert.deepEqual(h.calls.releases, [1]);
  assert.equal(h.calls.waits.length, 0);
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null);
});

test('an executor failure falls back to the reset wait exactly once and releases the hold', async () => {
  for (const mode of ['reject', 'throw'] as const) {
    const h = await harness({ executor: {
      mayHandleTurn: undefined,
      mayHandleTurnError: () => true,
      onTurnError: () => { if (mode === 'throw') throw new Error('boom'); return Promise.reject(new Error('boom')); },
    } as never });
    await failTurn(h);
    await flush();
    assert.deepEqual(h.calls.waits, [{ token: token(h) }], mode);
    assert.deepEqual(h.calls.releases, [1], mode);
    assert.equal(h.calls.budgetReleases, 1, mode);
    assert.equal(h.calls.timers.every(timer => timer.cleared), true, mode);
  }
});

test('a late failure after the continuation started never arms a second wait', async () => {
  const h = await harness();
  await failTurn(h);
  first(h).hooks.continuing?.();
  first(h).done.reject(new Error('late'));
  await flush();
  assert.equal(h.calls.waits.length, 0);
  assert.equal(h.calls.budgetReleases, 0);
  assert.deepEqual(h.calls.releases, [1]);
});

test('the fallback hook is at most once even when the executor and the failure both reach it', async () => {
  const h = await harness({ resumable: true });
  await failTurn(h);
  first(h).hooks.beforeFallback?.();
  first(h).hooks.fallback?.(token(h));
  first(h).hooks.fallback?.(token(h));
  assert.equal(first(h).hooks.notHandled?.(token(h)), false);
  assert.equal(h.calls.adopts.length, 0);
  first(h).done.reject(new Error('after fallback'));
  await flush();
  assert.equal(h.calls.budgetReleases, 0);
  assert.deepEqual(h.calls.waits, [{ token: token(h) }]);
  assert.deepEqual(h.calls.releases, [1, 1]);
});

test('a declined group hands the recovery back through the real coordinator once', async () => {
  const h = await harness({ resumable: true });
  await failTurn(h);
  const { notHandled } = first(h).hooks;
  assert.equal(notHandled?.(token(h)), true);
  assert.deepEqual(h.calls.adopts, [3]);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), null);
  assert.equal(notHandled?.(token(h)), false);
  assert.equal(h.calls.adopts.length, 1);
  first(h).done.resolve();
  await flush();
  assert.equal(h.calls.waits.length, 0);
});

test('a stale token or another owner can neither lease nor hand the recovery back', async () => {
  const h = await harness({ resumable: true });
  await failTurn(h);
  const lease = h.coordinator.leaseUsageLimitRecovery(SESSION, token(h))!;
  h.setOwner('owner-b');
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), false);
  assert.equal(h.recovery.lease.rearmContinue(SESSION, lease, null), null);
  assert.equal(first(h).hooks.notHandled?.(token(h)), false);
  assert.equal(h.calls.adopts.length, 0);
  const timersBefore = h.calls.timers.length;
  first(h).hooks.reconnecting?.(1, 5);
  first(h).hooks.switching?.();
  assert.equal(h.calls.timers.length, timersBefore);
  assert.equal(h.calls.progress.length, 0);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);
  h.setOwner('owner-a');
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), false);
  const again = await harness();
  await failTurn(again);
  again.bumpGeneration();
  assert.equal(again.recovery.lease.leaseRecovery(SESSION, token(again)), null);
  assert.equal(again.recovery.lease.rearmContinue(SESSION, again.coordinator.leaseUsageLimitRecovery(SESSION, token(again))!, null), null);
});

test('a superseding callback keeps the newer run alive when the older executor finishes', async () => {
  const h = await harness({ resumable: true });
  await failTurn(h);
  h.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), token(h));
  assert.equal(h.calls.executor.length, 2);
  assert.equal(h.calls.executor[0]!.hooks.notHandled?.(token(h)), false);
  h.calls.executor[0]!.hooks.fallback?.(token(h));
  assert.equal(h.calls.waits.length, 0);
  const lease = h.recovery.lease.leaseRecovery(SESSION, token(h));
  assert.ok(lease);
  h.calls.executor[0]!.done.resolve();
  await flush();
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), lease);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), true);
  h.calls.executor[1]!.done.resolve();
  await flush();
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), false);
  const old = await harness();
  await failTurn(old);
  old.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), token(old));
  old.calls.executor[0]!.done.reject(new Error('old failed'));
  await flush();
  assert.equal(old.calls.waits.length, 0);
  old.calls.executor[1]!.hooks.fallback?.(token(old));
  assert.equal(old.calls.waits.length, 1);
});

test('a re-armed message is sent on only with its own token while its run is current', async () => {
  const info = { reason: 'usage-limit-reset', attempt: 1, maxAttempts: 1, sessionTotal: 0 };
  const rearmed = async () => {
    const h = await harness();
    await failTurn(h);
    const next = h.recovery.lease.rearmContinue(SESSION, h.recovery.lease.leaseRecovery(SESSION, token(h))!, Date.now())!;
    const forwarded: unknown[][] = [];
    h.coordinator.continueAfterProviderGroupRecovery = async (...args) => { forwarded.push(args); return 'resumed'; };
    return { h, next, forwarded, send: (id: number) => h.recovery.lease.continueSession(SESSION, id, info) };
  };
  const sent = await rearmed();
  assert.equal(await sent.send(token(sent.h)), 'superseded');
  assert.equal(await sent.send(sent.next), 'resumed');
  assert.deepEqual(sent.forwarded, [[SESSION, sent.next, info]]);

  for (const lose of [(h: H) => h.setOwner('owner-b'), (h: H) => h.bumpGeneration(), (h: H) => h.recovery.retireRuns(), (h: H) => h.recovery.dispose()]) {
    const { h, next, forwarded, send } = await rearmed();
    lose(h);
    assert.equal(await send(next), 'superseded');
    assert.deepEqual(forwarded, []);
  }
});

test('rearming moves the run to the new wait token and cancelling stays available', async () => {
  const h = await harness();
  await failTurn(h);
  const lease = h.recovery.lease.leaseRecovery(SESSION, token(h))!;
  const next = h.recovery.lease.rearmContinue(SESSION, lease, null);
  assert.equal(typeof next, 'number');
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null);
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, next!), lease);
  h.setOwner('owner-b');
  h.recovery.lease.cancelContinue(SESSION, next!);
  assert.deepEqual(h.calls.cancels, [[SESSION, next]]);
  assert.equal(h.coordinator.isUsageLimitWaitCurrent(SESSION, next!), false);
});

test('the hold timer only runs while the group is still working and expires the run', async () => {
  const h = await harness();
  await failTurn(h);
  assert.deepEqual(h.calls.timers.map(timer => timer.ms), [180_000]);
  first(h).hooks.reconnecting?.(1, 5);
  first(h).hooks.switching?.();
  assert.deepEqual(h.calls.timers.map(timer => timer.cleared), [true, true, false]);
  first(h).hooks.continuing?.();
  assert.equal(h.calls.timers.at(-1)!.cleared, true);
  first(h).hooks.switching?.();
  const timer = h.calls.timers.at(-1)!;
  const lease = h.coordinator.leaseUsageLimitRecovery(SESSION, token(h))!;
  timer.fn();
  assert.deepEqual(h.calls.releases, [1]);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), false);
  first(h).hooks.fallback?.(token(h));
  assert.deepEqual(h.calls.waits, [{ token: token(h) }]);
  first(h).done.resolve();
  await flush();
  assert.deepEqual(h.calls.releases, [1, 1]);
});

test('without an executor, budget or retry cover the turn waits for the reset and places no hold', async () => {
  for (const [options, released] of [[{ executor: null }, []], [{ canRetry: false }, []], [{ exhausted: true }, [1]]] as const) {
    const h = await harness(options);
    await failTurn(h);
    await flush();
    assert.equal(h.calls.waits.length, 1, JSON.stringify(options));
    assert.equal(h.calls.executor.length, 0);
    assert.deepEqual(h.calls.releases, released, JSON.stringify(options));
    if (!released.length) assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), null);
  }
});

test('scheduler and scheduled-quota turns stay with their own waits', async () => {
  const h = await harness();
  const item = { ...queued(), origin: { kind: 'scheduler', runId: 'run' } } as AgentInputQueuedMessage;
  h.recovery.onUsageLimitedTurnError(SESSION, signals, item, 7);
  assert.deepEqual(h.calls.waits, [{ token: 7 }]);
  assert.equal(h.calls.executor.length, 0);
});

test('a group-only input that cannot be switched returns its budget and hold without waiting', async () => {
  const h = await harness({ executor: null });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 5, true);
  assert.equal(h.calls.budgetReleases, 1);
  assert.equal(h.calls.waits.length, 0);
});

test('the candidate check never throws, defers to the executor and the core has no network entry', async () => {
  const h = await harness({ executor: { mayHandleTurnError: () => { throw new Error('x'); }, onTurnError: async () => {} } });
  assert.equal(h.recovery.providerGroupSwitchCandidate(SESSION, signals, queued()), null);
  const quiet = await harness({ mayHandle: false });
  assert.equal(quiet.recovery.providerGroupSwitchCandidate(SESSION, signals, queued()), null);
  assert.deepEqual(Object.keys(quiet.recovery).sort(), ['dispose', 'lease', 'onUsageLimitedTurnError', 'providerGroupSwitchCandidate', 'retireRuns']);
});

test('retireRuns fences in-flight runs and settles hung scheduler runs immediately without disposing the core', async () => {
  const h = await harness({ registry: true, resumable: true });
  const failures: Array<string | undefined> = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', error => { failures.push(error); });
  h.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 7);
  await flush();
  assert.equal(h.registry!.get(SESSION)?.providerGroupPending, true);
  h.recovery.retireRuns();
  assert.equal(h.calls.timers.every(timer => timer.cleared), true);
  assert.deepEqual(failures, ['Selected model is at capacity']);
  assert.equal(h.registry!.get(SESSION), undefined);
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, 7), null);
  first(h).hooks.fallback?.(7);
  first(h).done.resolve();
  await flush();
  assert.deepEqual(failures, ['Selected model is at capacity']);
  assert.equal(h.calls.waits.length, 0);
  h.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 8);
  await flush();
  assert.equal(h.calls.executor.length, 2);
});

test('dispose retires every run and timer', async () => {
  const h = await harness({ resumable: true });
  await failTurn(h);
  const lease = h.coordinator.leaseUsageLimitRecovery(SESSION, token(h))!;
  h.recovery.dispose();
  assert.equal(h.calls.timers.every(timer => timer.cleared), true);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), false);
  assert.equal(first(h).hooks.notHandled?.(token(h)), false);
  first(h).hooks.fallback?.(token(h));
  assert.equal(h.calls.waits.length, 0);
});

test('a group-only input whose executor fails returns its budget once and never waits', async () => {
  const h = await harness({ executor: { mayHandleTurnError: () => true, onTurnError: () => Promise.reject(new Error('boom')) } });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 5, true);
  await flush();
  assert.equal(h.calls.budgetReleases, 1);
  assert.equal(h.calls.waits.length, 0);
});

const schedulerItem = () => ({ ...queued(), origin: { kind: 'scheduler', runId: 'run' } }) as AgentInputQueuedMessage;

test('a scheduler turn opens its run, hands the pending run to the wait and the run ends once when no wait takes it', async () => {
  const h = await harness({ registry: true, executor: null });
  const failures: Array<string | undefined> = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', error => { failures.push(error); });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  const pending = h.registry!.get(SESSION)!;
  assert.deepEqual({ runId: pending.runId, token: pending.usageLimitToken, group: pending.providerGroupPending }, { runId: 'run', token: 7, group: false });
  assert.deepEqual(h.calls.waits, [{ token: 7, pending }]);
  assert.equal(h.calls.executor.length, 0);
  assert.deepEqual(failures, []);
});

test('a scheduler turn the group did not take over finishes its run once, and a replaced run is not notified', async () => {
  const h = await harness({ registry: true });
  const failures: string[] = [];
  const unsubscribe = h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('run'); });
  h.registry!.onAutoResumeFailed(SESSION, 'newer', () => { failures.push('newer'); });
  h.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 7);
  await flush();
  first(h).done.resolve();
  await flush();
  first(h).done.resolve();
  await flush();
  assert.deepEqual(failures, ['run']);
  assert.equal(h.registry!.get(SESSION), undefined);
  unsubscribe();
  h.registry!.notifyFailed(SESSION, 'run');
  assert.deepEqual(failures, ['run']);
});

test('a scheduler run replaced by a newer one is not finished by the old group attempt', async () => {
  const h = await harness({ registry: true });
  const failures: string[] = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('run'); });
  h.registry!.onAutoResumeFailed(SESSION, 'newer', () => { failures.push('newer'); });
  h.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 7);
  await flush();
  h.registry!.openUsageLimit(SESSION, 'newer', 7);
  first(h).done.resolve();
  await flush();
  assert.deepEqual(failures, []);
  assert.equal(h.registry!.get(SESSION)?.runId, 'newer');
});

test('a scheduler turn whose preparation throws still ends up with the wait that owns its run', async () => {
  const h = await harness({ registry: true, throwCanRetry: true });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  assert.equal(h.calls.waits.length, 1);
  assert.equal((h.calls.waits[0]!.pending as { runId: string }).runId, 'run');
  assert.equal(h.calls.executor.length, 0);
});

test('a scheduler turn claims the automatic recovery budget and a refused claim goes straight to the wait', async () => {
  const refused = await harness({ registry: true, claim: false });
  refused.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  assert.equal(refused.calls.claims, 1);
  assert.equal(refused.calls.executor.length, 0);
  assert.equal(refused.calls.waits.length, 1);
  const allowed = await harness({ registry: true, claim: true });
  allowed.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  assert.equal(allowed.calls.executor.length, 1);
  const plain = await harness({ registry: true, claim: false });
  plain.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 7);
  assert.equal(plain.calls.claims, 0);
  assert.equal(plain.calls.executor.length, 1);
});

test('when the group gives up on a scheduler turn the wait receives the same run', async () => {
  const h = await harness({ registry: true });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  const pending = h.registry!.get(SESSION);
  first(h).hooks.fallback?.(7);
  assert.equal(h.calls.waits.length, 1);
  assert.equal(h.calls.waits[0]!.pending, pending);
});

test('a throw while preparing a held turn releases the hold once, retires the run and hands the turn to the wait', async () => {
  for (const option of ['throwExhausted', 'throwTimer'] as const) {
    const h = await harness({ realHeld: true, [option]: true });
    await failTurn(h);
    await flush();
    assert.equal(h.calls.usage.length, 1, option);
    assert.equal(h.calls.executor.length, 0, option);
    assert.deepEqual(h.calls.releases, [1], option);
    assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), null, option);
    assert.deepEqual(h.calls.waits, [{ token: token(h) }], option);
    assert.equal(h.calls.budgetReleases, 1, option);
    assert.equal(h.calls.timers.every(timer => timer.cleared), true, option);
    assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null, option);
  }
});

test('a group-only scheduler input whose preparation throws returns its budget and ends its run without waiting', async () => {
  const h = await harness({ registry: true, throwExhausted: true });
  const failures: string[] = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('run'); });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 9, true);
  await flush();
  assert.equal(h.calls.budgetReleases, 1);
  assert.equal(h.calls.waits.length, 0);
  assert.equal(h.calls.executor.length, 0);
  assert.deepEqual(failures, ['run']);
  assert.equal(h.registry!.get(SESSION), undefined);
});

test('after a hold and a rebuilt coordinator the old run cannot release, wait or return budget', async () => {
  const h = await harness({ realHeld: true });
  await failTurn(h);
  const old = first(h);
  const oldTimer = h.calls.timers[0]!;
  h.bumpGeneration();
  h.rebuild();
  old.hooks.beforeFallback?.();
  old.hooks.fallback?.(old.token);
  old.hooks.resumed?.();
  oldTimer.fn();
  old.done.reject(new Error('late'));
  await flush();
  assert.deepEqual(h.calls.releases, []);
  assert.deepEqual(h.calls.discards, []);
  assert.deepEqual(h.calls.waits, []);
  assert.equal(h.calls.budgetReleases, 0);
});

test('a late old run never touches the same hold id or token on the rebuilt coordinator', async () => {
  const h = await harness({ realHeld: true });
  await failTurn(h);
  const old = first(h);
  h.bumpGeneration();
  h.rebuild();
  await failTurn(h);
  const fresh = h.calls.executor[1]!;
  assert.equal(fresh.token, old.token);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);
  const lease = h.recovery.lease.leaseRecovery(SESSION, fresh.token);
  assert.ok(lease);
  old.hooks.resumed?.();
  old.hooks.beforeFallback?.();
  old.done.resolve();
  await flush();
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);
  assert.deepEqual(h.calls.releases, []);
  assert.deepEqual(h.calls.discards, []);
  assert.equal(h.recovery.lease.isLeaseCurrent(SESSION, lease), true);
  fresh.done.resolve();
  await flush();
  assert.deepEqual(h.calls.releases, [1]);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), null);
});

test('a scheduler run whose group attempt ends after a hold is ended without touching the rebuilt coordinator', async () => {
  const h = await harness({ registry: true });
  const failures: string[] = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('run'); });
  h.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 7);
  h.bumpGeneration();
  h.rebuild();
  let released = 0;
  const original = h.coordinator.releaseScheduledUsageLimitRecovery.bind(h.coordinator);
  h.coordinator.releaseScheduledUsageLimitRecovery = (...args) => { released++; return original(...args); };
  first(h).done.resolve();
  await flush();
  assert.deepEqual(failures, ['run']);
  assert.equal(h.registry!.get(SESSION), undefined);
  assert.equal(released, 0);
});

test('after a hold an old executor cannot cancel the same token on the rebuilt coordinator', async () => {
  const h = await harness();
  await failTurn(h);
  const old = first(h);
  h.bumpGeneration();
  h.rebuild();
  h.setRetry(false);
  await failTurn(h);
  assert.equal(h.calls.usage[1]!.token, old.token);
  h.recovery.lease.cancelContinue(SESSION, old.token);
  assert.deepEqual(h.calls.cancels, []);
  assert.ok(h.coordinator.leaseUsageLimitRecovery(SESSION, old.token));
  old.done.resolve();
  await flush();
  h.recovery.lease.cancelContinue(SESSION, old.token);
  assert.deepEqual(h.calls.cancels, []);
});

test('a throw after the run is registered leaves no run that can still lease the recovery', async () => {
  const h = await harness({ throwTimer: true });
  await failTurn(h);
  await flush();
  assert.equal(h.calls.executor.length, 0);
  assert.deepEqual(h.calls.waits, [{ token: token(h) }]);
  assert.equal(h.recovery.lease.leaseRecovery(SESSION, token(h)), null);
});

test('a throw before the hold is read still releases the hold the coordinator placed', async () => {
  const h = await harness({ realHeld: true, throwExecutorInTurn: true });
  await failTurn(h);
  await flush();
  assert.equal(h.calls.executor.length, 0);
  assert.deepEqual(h.calls.releases, [1]);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), null);
  assert.deepEqual(h.calls.waits, [{ token: token(h) }]);
  assert.equal(h.calls.budgetReleases, 1);
});

test('a scheduler turn that claimed the recovery budget returns it when preparation then throws', async () => {
  let thrown = false;
  const h = await harness({ registry: true, claim: true, generation: () => {
    if (!thrown) { thrown = true; throw new Error('generation'); }
    return 1;
  } });
  h.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  await flush();
  assert.equal(h.calls.claims, 1);
  assert.equal(h.calls.executor.length, 0);
  assert.equal(h.calls.budgetReleases, 1);
  assert.equal(h.calls.waits.length, 1);
  assert.equal((h.calls.waits[0]!.pending as { runId: string }).runId, 'run');
});

test('an old executor that fails after a hold neither returns budget nor falls back', async () => {
  const h = await harness({ realHeld: true });
  await failTurn(h);
  const old = first(h);
  h.bumpGeneration();
  h.rebuild();
  old.done.reject(new Error('late'));
  await flush();
  assert.equal(h.calls.budgetReleases, 0);
  assert.deepEqual(h.calls.waits, []);
  assert.deepEqual(h.calls.releases, []);
});

test('cancelContinue stays fenced after dispose, after a newer run completes, or while a newer run has not rearmed that token', async () => {
  const afterDispose = await harness();
  await failTurn(afterDispose);
  const lease1 = afterDispose.recovery.lease.leaseRecovery(SESSION, token(afterDispose))!;
  const rearmed1 = afterDispose.recovery.lease.rearmContinue(SESSION, lease1, null)!;
  afterDispose.recovery.dispose();
  afterDispose.recovery.lease.cancelContinue(SESSION, rearmed1);
  assert.deepEqual(afterDispose.calls.cancels, []);

  const afterNewRun = await harness();
  await failTurn(afterNewRun);
  const leaseOld = afterNewRun.recovery.lease.leaseRecovery(SESSION, token(afterNewRun))!;
  const oldRearmed = afterNewRun.recovery.lease.rearmContinue(SESSION, leaseOld, null)!;
  afterNewRun.bumpGeneration();
  afterNewRun.rebuild();
  await failTurn(afterNewRun);
  const activeGen2 = afterNewRun.calls.executor[1]!;
  afterNewRun.recovery.lease.cancelContinue(SESSION, oldRearmed);
  assert.deepEqual(afterNewRun.calls.cancels, []);
  activeGen2.done.resolve();
  await flush();
  afterNewRun.setRetry(false);
  await failTurn(afterNewRun);
  const gen2WaitToken = afterNewRun.calls.usage.at(-1)!.token;
  afterNewRun.recovery.lease.cancelContinue(SESSION, gen2WaitToken);
  assert.deepEqual(afterNewRun.calls.cancels, []);
  assert.ok(afterNewRun.coordinator.leaseUsageLimitRecovery(SESSION, gen2WaitToken));
});

test('a superseded or disposed run never fires its old timer, releases the new hold, discards held state, or frees budget', async () => {
  const superseded = await harness({ realHeld: true });
  await failTurn(superseded);
  const oldTimer = superseded.calls.timers[0]!;
  const oldExec = superseded.calls.executor[0]!;
  superseded.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), token(superseded));
  assert.equal(oldTimer.cleared, true);
  assert.equal(superseded.calls.budgetReleases, 1);
  oldTimer.fn();
  oldExec.hooks.beforeFallback?.();
  oldExec.hooks.resumed?.();
  oldExec.done.reject(new Error('superseded failure'));
  await flush();
  assert.deepEqual(superseded.calls.releases, []);
  assert.deepEqual(superseded.calls.discards, []);
  assert.equal(superseded.calls.budgetReleases, 1);
  assert.equal(superseded.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);

  const disposed = await harness({ realHeld: true, registry: true });
  const failures: string[] = [];
  disposed.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('failed'); });
  disposed.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  const exec = first(disposed);
  disposed.recovery.dispose();
  exec.hooks.beforeFallback?.();
  exec.hooks.resumed?.();
  exec.done.reject(new Error('after dispose'));
  await flush();
  assert.deepEqual(disposed.calls.releases, []);
  assert.deepEqual(disposed.calls.discards, []);
  assert.equal(disposed.calls.budgetReleases, 0);
  assert.deepEqual(failures, []);
});

test('early exits settle providerGroupOnly scheduler pending runs and release hold budgets, and hold-free runs honor continuing and resumed', async () => {
  const groupOnly = await harness({ registry: true, canRetry: false });
  const failures: string[] = [];
  groupOnly.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('failed'); });
  groupOnly.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7, true);
  await flush();
  assert.equal(groupOnly.calls.budgetReleases, 1);
  assert.deepEqual(failures, ['failed']);
  assert.equal(groupOnly.registry!.get(SESSION), undefined);

  const exhausted = await harness({ realHeld: true, exhausted: true });
  await failTurn(exhausted);
  await flush();
  assert.deepEqual(exhausted.calls.releases, [1]);
  assert.equal(exhausted.calls.budgetReleases, 1);
  assert.equal(exhausted.calls.waits.length, 1);

  const holdFree = await harness({ registry: true, claim: true });
  holdFree.recovery.onUsageLimitedTurnError(SESSION, signals, schedulerItem(), 7);
  const exec = first(holdFree);
  assert.equal(typeof exec.hooks.continuing, 'function');
  assert.equal(typeof exec.hooks.resumed, 'function');
  exec.hooks.continuing?.();
  exec.done.reject(new Error('post-continue failure'));
  await flush();
  assert.equal(holdFree.calls.budgetReleases, 0);
  assert.deepEqual(holdFree.calls.waits, []);
});

test('retireRuns releases each in-flight run budget once without affecting late callbacks or successor runs', async () => {
  const h = await harness({ realHeld: true });
  await failTurn(h);
  const firstRun = first(h);
  h.recovery.retireRuns();
  assert.equal(h.calls.budgetReleases, 1);

  firstRun.done.reject(new Error('late after retire'));
  await flush();
  assert.equal(h.calls.budgetReleases, 1);

  h.coordinator.releaseProviderGroupSwitchHold(SESSION, 1);
  h.rebuild();
  await failTurn(h);
  assert.equal(h.coordinator.getProviderGroupSwitchHoldId(SESSION), 1);
  const secondRun = h.calls.executor[1]!;
  assert.equal(h.calls.budgetReleases, 1);
  firstRun.hooks.fallback?.(firstRun.token);
  firstRun.hooks.resumed?.();
  assert.equal(h.calls.budgetReleases, 1);

  h.recovery.retireRuns();
  assert.equal(h.calls.budgetReleases, 2);
  secondRun.done.reject(new Error('second late after retire'));
  await flush();
  assert.equal(h.calls.budgetReleases, 2);

  const realGuard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug() {}, warn() {} } } as never);
  const realExecs: Array<{ done: PromiseWithResolvers<void> }> = [];
  const realRecovery = createHostGroupTurnRecovery({
    executor: () => ({
      mayHandleTurnError: () => true,
      onTurnError: () => {
        const done = Promise.withResolvers<void>();
        realExecs.push({ done });
        return done.promise;
      },
    }),
    canRetry: () => true,
    isWorker: () => false,
    acceptsAccountsExhausted: () => true,
    ownerKey: () => 'owner-a',
    holdGeneration: () => 1,
    coordinator: {
      scheduledQuotaOrigin: () => undefined,
      getProviderGroupSwitchHoldId: () => 1,
      setProviderGroupSwitchHoldProgress: () => false,
      resumeAfterProviderGroupDeclined: () => false,
      leaseUsageLimitRecovery: () => null,
      isRecoveryLeaseCurrent: () => false,
      rearmUsageLimitWait: () => null,
      cancelUsageLimitWait: () => ({}) as never,
      continueAfterProviderGroupRecovery: async () => 'superseded',
    },
    budget: {
      isExhausted: id => realGuard.isBudgetExhausted(id),
      claim: id => realGuard.claimExternalAutomaticRecovery(id).action === 'allow',
      release: id => { realGuard.releaseExternalAutomaticRecovery(id); },
    },
    scheduler: null,
    waitForReset: async () => true,
    held: { release() {}, discard() {}, adopt() {}, hasWorkerTerminal: () => false, noteUserAction() {} },
    holdMaxMs: 180_000,
    setTimer: () => ({}),
    clearTimer() {},
    log: { warn() {} },
  });
  for (let i = 0; i < 3; i++) {
    assert.equal(realGuard.claimExternalAutomaticRecovery(SESSION).action, 'allow');
    realRecovery.onUsageLimitedTurnError(SESSION, signals, queued(`rc-${i}`), i + 1);
    realRecovery.retireRuns();
    realExecs[i]!.done.reject(new Error(`late-${i}`));
  }
  await flush();
  assert.equal(realGuard.isBudgetExhausted(SESSION), false);
  assert.equal(realGuard.claimExternalAutomaticRecovery(SESSION).action, 'allow');
  realRecovery.onUsageLimitedTurnError(SESSION, signals, queued('rc-next'), 99);
  assert.equal(realGuard.commitExternalAutomaticRecovery(SESSION), true);
  assert.equal(realGuard.commitExternalAutomaticRecovery(SESSION), false);

  const sched = await harness({ registry: true, claim: true });
  sched.recovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 7);
  const schedRun = first(sched);
  sched.recovery.retireRuns();
  assert.equal(sched.calls.budgetReleases, 1);
  schedRun.done.reject(new Error('late scheduler reject'));
  await flush();
  assert.equal(sched.calls.budgetReleases, 1);

  const groupOnly = await harness();
  groupOnly.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 9, true);
  const groupOnlyRun = first(groupOnly);
  groupOnly.recovery.retireRuns();
  assert.equal(groupOnly.calls.budgetReleases, 1);
  groupOnlyRun.done.reject(new Error('late groupOnly reject'));
  await flush();
  assert.equal(groupOnly.calls.budgetReleases, 1);
});

test('retireRuns does not double-release a run whose budget was already committed or handed back by executor hooks', async () => {
  for (const mode of ['continuing', 'resumed', 'beforeFallback', 'fallback', 'notHandled', 'accountsExhausted'] as const) {
    const h = await harness({ realHeld: true, resumable: true });
    await failTurn(h);
    const run = first(h);
    if (mode === 'continuing') run.hooks.continuing?.();
    else if (mode === 'resumed') run.hooks.resumed?.();
    else if (mode === 'beforeFallback') run.hooks.beforeFallback?.();
    else if (mode === 'fallback') run.hooks.fallback?.(run.token);
    else if (mode === 'notHandled') run.hooks.notHandled?.(run.token);
    else run.hooks.accountsExhausted?.(run.token);
    h.recovery.retireRuns();
    run.done.reject(new Error(`late after ${mode}`));
    await flush();
    assert.equal(h.calls.budgetReleases, 0, mode);
  }
});

test('a superseding run on the same session returns the superseded run budget once and keeps the new run budget intact', async () => {
  const h = await harness({ realHeld: true });
  await failTurn(h);
  const oldRun = first(h);
  h.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), token(h));
  const newRun = h.calls.executor[1]!;
  assert.equal(h.calls.budgetReleases, 1);

  oldRun.done.reject(new Error('old superseded reject'));
  await flush();
  assert.equal(h.calls.budgetReleases, 1);

  newRun.done.reject(new Error('new run failure'));
  await flush();
  assert.equal(h.calls.budgetReleases, 2);
});

test('retireRuns returns budget to the guard captured at claim time and never decrements a rebuilt guard', async () => {
  let activeGuardReleases = 0;
  let oldGuardReleases = 0;
  const guard1 = {
    isExhausted: () => false,
    claim: () => true,
    release: () => { oldGuardReleases++; },
  };
  const guard2 = {
    isExhausted: () => false,
    claim: () => true,
    release: () => { activeGuardReleases++; },
  };
  let currentBudget = guard1;
  let owner = 'owner-a';
  let generation = 1;
  const executor: HostGroupTurnExecutor = {
    mayHandleTurnError: () => true,
    onTurnError: () => new Promise<void>(() => {}),
  };
  const recovery = createHostGroupTurnRecovery({
    executor: () => executor,
    canRetry: () => true,
    isWorker: () => false,
    acceptsAccountsExhausted: () => true,
    ownerKey: () => owner,
    holdGeneration: () => generation,
    coordinator: {
      scheduledQuotaOrigin: () => undefined,
      getProviderGroupSwitchHoldId: () => 1,
      setProviderGroupSwitchHoldProgress: () => false,
      resumeAfterProviderGroupDeclined: () => false,
      leaseUsageLimitRecovery: () => null,
      isRecoveryLeaseCurrent: () => false,
      rearmUsageLimitWait: () => null,
      cancelUsageLimitWait: () => ({}) as never,
      continueAfterProviderGroupRecovery: async () => 'superseded',
    },
    get budget() { return currentBudget; },
    scheduler: null,
    waitForReset: async () => true,
    held: { release() {}, discard() {}, adopt() {}, hasWorkerTerminal: () => false, noteUserAction() {} },
    holdMaxMs: 180_000,
    setTimer: () => ({}),
    clearTimer() {},
    log: { warn() {} },
  });
  recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 1);
  owner = 'owner-b';
  generation++;
  currentBudget = guard2;
  recovery.retireRuns();
  assert.equal(oldGuardReleases, 1);
  assert.equal(activeGuardReleases, 0);

  const shared = await harness({ realHeld: true });
  await failTurn(shared);
  shared.setOwner('owner-b');
  shared.recovery.retireRuns();
  assert.equal(shared.calls.budgetReleases, 0);

  const sharedGen = await harness({ realHeld: true });
  await failTurn(sharedGen);
  sharedGen.bumpGeneration();
  sharedGen.recovery.retireRuns();
  assert.equal(sharedGen.calls.budgetReleases, 0);
});

test('retireRuns skips release for unbudgeted runs, isolates release throws, avoids double release on prep throw, and skips superseded runs after continuing', async () => {
  const unbudgeted = await harness();
  unbudgeted.recovery.onUsageLimitedTurnError(SESSION, signals, queued(), 11);
  unbudgeted.recovery.onUsageLimitedTurnError(SESSION, signals, queued('c2'), 12);
  unbudgeted.recovery.retireRuns();
  assert.equal(unbudgeted.calls.budgetReleases, 0);

  const supersededContinued = await harness({ realHeld: true });
  await failTurn(supersededContinued);
  first(supersededContinued).hooks.continuing?.();
  supersededContinued.recovery.onUsageLimitedTurnError(SESSION, signals, queued('c2'), token(supersededContinued));
  assert.equal(supersededContinued.calls.budgetReleases, 0);

  let releaseCalls = 0;
  const warned: string[] = [];
  const failures: string[] = [];
  const registry = createHostSchedulerRecoveryRegistry({
    coordinator: () => ({}) as never,
    clearUsageWait() {},
    clearNetworkWait() {},
    teardown() {},
    failureDetail: m => m,
    log: { info() {} },
  });
  registry.onAutoResumeFailed('s-a', 'r-a', () => { failures.push('s-a'); });
  registry.onAutoResumeFailed('s-b', 'r-b', () => { failures.push('s-b'); });
  const throwingRecovery = createHostGroupTurnRecovery({
    executor: () => ({ mayHandleTurnError: () => true, onTurnError: () => new Promise<void>(() => {}) }),
    canRetry: () => true,
    isWorker: () => false,
    acceptsAccountsExhausted: () => true,
    ownerKey: () => 'owner-a',
    holdGeneration: () => 1,
    coordinator: {
      scheduledQuotaOrigin: () => undefined,
      getProviderGroupSwitchHoldId: () => null,
      setProviderGroupSwitchHoldProgress: () => false,
      resumeAfterProviderGroupDeclined: () => false,
      leaseUsageLimitRecovery: () => null,
      isRecoveryLeaseCurrent: () => false,
      rearmUsageLimitWait: () => null,
      cancelUsageLimitWait: () => ({}) as never,
      continueAfterProviderGroupRecovery: async () => 'superseded',
    },
    budget: {
      isExhausted: () => false,
      claim: () => true,
      release: sessionId => {
        releaseCalls++;
        if (sessionId === 's-a') throw new Error('release boom');
      },
    },
    scheduler: registry,
    waitForReset: async () => true,
    held: { release() {}, discard() {}, adopt() {}, hasWorkerTerminal: () => false, noteUserAction() {} },
    holdMaxMs: 180_000,
    setTimer: () => ({}),
    clearTimer() {},
    log: { warn: msg => { warned.push(msg); } },
  });
  throwingRecovery.onUsageLimitedTurnError('s-a', schedulerSignals, { ...queued(), origin: { kind: 'scheduler', runId: 'r-a' } } as AgentInputQueuedMessage, 1);
  throwingRecovery.onUsageLimitedTurnError('s-b', schedulerSignals, { ...queued('c2'), origin: { kind: 'scheduler', runId: 'r-b' } } as AgentInputQueuedMessage, 2);
  throwingRecovery.retireRuns();
  assert.equal(releaseCalls, 2);
  assert.deepEqual(failures.sort(), ['s-a', 's-b']);
  assert.equal(warned.length, 1);

  let prepReleases = 0;
  const prepRecovery = createHostGroupTurnRecovery({
    executor: () => null,
    canRetry: () => true,
    isWorker: () => false,
    acceptsAccountsExhausted: () => true,
    ownerKey: () => 'owner-a',
    holdGeneration: () => 1,
    coordinator: {
      scheduledQuotaOrigin: () => undefined,
      getProviderGroupSwitchHoldId: () => null,
      setProviderGroupSwitchHoldProgress: () => false,
      resumeAfterProviderGroupDeclined: () => false,
      leaseUsageLimitRecovery: () => null,
      isRecoveryLeaseCurrent: () => false,
      rearmUsageLimitWait: () => null,
      cancelUsageLimitWait: () => ({}) as never,
      continueAfterProviderGroupRecovery: async () => 'superseded',
    },
    budget: {
      isExhausted: () => false,
      release: () => { prepReleases++; },
    },
    scheduler: {
      openUsageLimit: (sessionId, runId, attemptToken) => ({
        sessionId,
        runId,
        attemptToken,
        usageLimitToken: attemptToken,
        providerGroupPending: true,
        error: 'x',
      } as never),
      settleGroupPending: () => { throw new Error('settle boom'); },
      get: () => undefined,
      notifyFailed() {},
    },
    waitForReset: async () => true,
    held: { release() {}, discard() {}, adopt() {}, hasWorkerTerminal: () => false, noteUserAction() {} },
    holdMaxMs: 180_000,
    setTimer: () => ({}),
    clearTimer() {},
    log: { warn() {} },
  });
  prepRecovery.onUsageLimitedTurnError(SESSION, schedulerSignals, schedulerItem(), 5, true);
  assert.equal(prepReleases, 1);
});
