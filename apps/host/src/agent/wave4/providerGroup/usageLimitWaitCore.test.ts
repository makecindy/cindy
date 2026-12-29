import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentInputCoordinator } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createUsageLimitRecoveryStore } from '../../../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.ts';
import { USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS, USAGE_LIMIT_RESUME_BUFFER_MS } from '../../../../../desktop/src/main/maker-ipc/usageLimitAutoResume.ts';
import type { AgentInputQueuedMessage } from '../../../../../desktop/src/shared/agentInputQueue.ts';
import { createHostSchedulerRecoveryRegistry } from './schedulerRecoveryRegistryCore.ts';
import { createHostUsageWait, type HostUsageWait, type HostUsageWaitPorts } from './usageLimitWaitCore.ts';

const SESSION = 's1';
const LIMIT_MESSAGE = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise<void>(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), what);
}

const queued = (): AgentInputQueuedMessage => ({
  clientId: 'c1', text: 'hello', persistedContent: 'hello',
  chatMessage: { role: 'user', content: 'hello', clientId: 'c1' },
  workingDir: '/project', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
  createOpts: { agentKind: 'codex', workingDir: '/project', model: 'fixture' },
}) as AgentInputQueuedMessage;

interface Options { gateFirstRead?: boolean; reconcile?: boolean; eligible?: boolean; canSwitchAccount?: boolean; registry?: boolean; row?: Record<string, unknown>; owner?: string; file: string; snapshot?: AgentInputQueuedMessage[]; network?: HostUsageWaitPorts['network']; resetAt?: number | null }

const openStores = new Set<{ flush(): Promise<void> }>();

function build(options: Options) {
  let owner = options.owner ?? 'owner-a';
  const clock = { now: 1_000_000 };
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const sends: string[] = [];
  let dispatched = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  let wait!: HostUsageWait;
  let resets = 0;
  const registry = options.registry ? createHostSchedulerRecoveryRegistry({
    coordinator: () => coordinator, clearUsageWait: id => wait.usage.clear(id), clearNetworkWait() {}, teardown() {},
    failureDetail: message => message, log: { info() {} },
  }) : null;
  const store = createUsageLimitRecoveryStore({ filePath: () => `${options.file}.${owner}`, scopeKey: () => owner,
    log: { info() {}, warn() {} } });
  openStores.add(store);
  const hooks: { read?: () => void; eligible?: (options?: { accountSwitch?: boolean }) => Promise<void>; snapshot?: () => Promise<void> } = {};
  const make = () => new AgentInputCoordinator({
    emitProjection(projection) { if (options.reconcile !== false) wait?.reconcile(projection.sessionId); },
    isTurnRunning: () => false, hasPendingInteraction: () => false, hasAssistantProgressAfter: async () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => undefined,
    loadQueueSnapshot: options.snapshot ? async () => { await hooks.snapshot?.(); return options.snapshot!; } : undefined,
    sendToAgent: async (_id, message, _opts, sendOpts) => {
      sends.push(typeof message === 'string' ? message : JSON.stringify((message as { content?: unknown }).content ?? message).slice(0, 40));
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    onDispatchedUserTurn: () => dispatched.resolve(),
    steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    onUsageLimitedTurnError: (id, signals, _item, token) => {
      void wait.waitForReset(id, signals, token, undefined, registry?.openUsageLimit(id, 'run', token, signals.message));
    },
  });
  let coordinator = make();
  const row = { status: 'active', agentKind: 'codex', providerId: null, model: 'fixture', agentDeviceId: null, remoteHostId: null, ...options.row };
  const settled: string[] = [];
  const networkCalls: Array<{ token: number }> = [];
  wait = createHostUsageWait({
    now: () => clock.now, random: () => 0,
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: handle => { (handle as { cleared: boolean }).cleared = true; },
    isEligible: async (_id, opts) => { await hooks.eligible?.(opts); return options.eligible !== false; },
    resolveResetAt: async () => { resets++; return options.resetAt === undefined ? clock.now + 10_000 : options.resetAt; },
    ...(options.canSwitchAccount ? { canSwitchAccount: async () => true } : {}),
    readRow: async () => {
      hooks.read?.();
      if (options.gateFirstRead && reads++ === 0) await gate.promise;
      return row;
    },
    isScheduleOriginCurrent: async () => true,
    ownerKey: () => owner,
    get coordinator() { return coordinator; },
    store,
    settleTerminalChildTaskFailure: id => { settled.push(id); },
    scheduler: registry,
    network: options.network === undefined ? null : options.network,
    log: { info() {}, warn() {} },
  });
  return { get coordinator() { return coordinator; }, wait, hooks, registry, resetCalls: () => resets, clock, timers, sends,
    get dispatched() { return dispatched.promise; }, settled, networkCalls,
    setOwner: (next: string) => { owner = next; }, store, reads: () => reads, openGate: () => gate.resolve(),
    rebuild: () => { dispatched = Promise.withResolvers<void>(); coordinator = make(); } };
}
type Harness = ReturnType<typeof build>;

const tmp = (t: TestContext) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'usage-wait-'));
  t.after(async () => {
    await Promise.all([...openStores].map(store => store.flush()));
    openStores.clear();
    rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'waits.json');
};

async function failWithLimit(h: Harness) {
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', LIMIT_MESSAGE, { sdkError: 'rate_limit' });
  h.coordinator.onTurnEvent(SESSION, 'done');
  await until(() => h.timers.length > 0 && h.store.readAll().length > 0, 'wait armed and saved');
}

test('a usage limit waits for the reset and continues exactly once', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0]!.ms, 10_000 + USAGE_LIMIT_RESUME_BUFFER_MS);
  assert.equal(h.store.readAll().length, 1);
  const before = h.sends.length;
  h.timers[0]!.fn();
  h.timers[0]!.fn();
  await until(() => h.sends.length > before, 'resumed');
  await flush();
  assert.equal(h.sends.length, before + 1);
  assert.equal(h.store.readAll().length, 0);
  h.wait.dispose();
});

test('a saved wait survives a restart and resumes once on the new coordinator', async (t) => {
  const file = tmp(t);
  const first = build({ file });
  await failWithLimit(first);
  const record = first.store.readAll()[0]!;
  assert.ok(record);
  first.wait.suspend();
  const second = build({ file, snapshot: [record.item] });
  await second.wait.restoreAll();
  await until(() => second.timers.length > 0, 'restored wait armed');
  second.clock.now += 10_000 + USAGE_LIMIT_RESUME_BUFFER_MS;
  second.timers[0]!.fn();
  await until(() => second.sends.length > 0, 'resumed after restart');
  await flush();
  assert.equal(second.sends.length, 1);
  second.timers[0]!.fn();
  await flush();
  assert.equal(second.sends.length, 1);
  assert.equal(second.store.readAll().length, 0);
  second.wait.dispose();
});

test('switching the owner or entering a hold stops the wait and nothing resumes for the old session', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  const sent = h.sends.length;
  h.wait.suspend();
  h.setOwner('owner-b');
  h.timers[0]!.fn();
  await flush();
  await flush();
  assert.equal(h.sends.length, sent);
  await h.wait.restoreAll();
  await flush();
  assert.equal(h.timers.length, 1);
  assert.equal(h.sends.length, sent);
  h.wait.dispose();
});

test('a manual send cancels the wait and its saved record', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  const sent = h.sends.length;
  h.wait.usage.noteUserAction(SESSION);
  assert.equal(h.timers[0]!.cleared, true);
  h.coordinator.cancelUsageLimitWait(SESSION);
  await until(() => h.store.readAll().length === 0, 'saved wait removed');
  h.timers[0]!.fn();
  await flush();
  assert.equal(h.sends.length, sent);
  h.wait.dispose();
});

test('no usable reset time hands a network failure to network recovery with the promoted token only', async (t) => {
  const calls: number[] = [];
  const h = build({ file: tmp(t), resetAt: null, network: {
    isLocallyOffline: () => true, noteHardOffline() {},
    onRecoverableError: async (_id, _signals, token) => { calls.push(token); return true; },
  } });
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', 'getaddrinfo ENOTFOUND api.example.com', { reason: 'network', isOffline: true } as never);
  await flush();
  assert.equal(h.timers.length, 0);
  assert.equal(h.store.readAll().length, 0);
  assert.ok(calls.length <= 1);
  h.wait.dispose();
});

test('a saved wait for a session that was cleared after the wait was saved is dropped instead of resumed', async (t) => {
  const file = tmp(t);
  const first = build({ file });
  await failWithLimit(first);
  const record = first.store.readAll()[0]!;
  first.wait.suspend();
  const second = build({ file, snapshot: [record.item], row: { clearedAt: record.savedAt + 1 } });
  await second.wait.restoreAll();
  await until(() => second.store.readAll().length === 0, 'stale saved wait removed');
  assert.equal(second.timers.length, 0);
  second.wait.dispose();
});

test('a reset that fires while the owner changes never continues the old owner\'s session', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  const sent = h.sends.length;
  h.hooks.read = () => h.setOwner('owner-b');
  h.timers[0]!.fn();
  await flush();
  await flush();
  await flush();
  assert.equal(h.sends.length, sent);
  h.wait.dispose();
});

test('a wait the reset time cannot be found for ends its scheduler run once without leaving a timer', async (t) => {
  const h = build({ file: tmp(t), resetAt: null, registry: true });
  const failures: string[] = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('failed'); });
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', LIMIT_MESSAGE, { sdkError: 'rate_limit' });
  h.coordinator.onTurnEvent(SESSION, 'done');
  await until(() => failures.length > 0, 'run ended');
  await flush();
  assert.deepEqual(failures, ['failed']);
  assert.equal(h.timers.length, 0);
  h.wait.dispose();
});

test('a wait for a run that another run replaced is not armed', async (t) => {
  const h = build({ file: tmp(t), registry: true });
  h.registry!.begin(SESSION, 'other', 1);
  assert.equal(await h.wait.waitForReset(SESSION, { message: LIMIT_MESSAGE } as never, 99, undefined, undefined), false);
  assert.equal(h.resetCalls(), 0);
  assert.equal(h.timers.length, 0);
  h.wait.dispose();
});

test('restoring twice keeps the one saved wait, and a suspended wait can be restored again', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  await h.wait.restoreAll();
  await h.wait.restoreAll();
  await h.wait.flush();
  await flush();
  assert.equal(h.store.readAll().length, 1);
  assert.equal(h.timers.length, 1);
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), true);
  h.wait.suspend();
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), false);
  await h.wait.restoreAll();
  await until(() => h.timers.length === 2, 'restored after suspend');
  assert.equal(h.store.readAll().length, 1);
  h.wait.dispose();
});

test('cancelling a wait removes its saved record so a restart cannot bring it back', async (t) => {
  const h = build({ file: tmp(t) });
  await failWithLimit(h);
  h.wait.cancel(SESSION);
  await until(() => h.store.readAll().length === 0, 'record removed');
  await h.wait.restoreAll();
  assert.equal(h.timers.length, 1);
  h.wait.dispose();
});

test('a restored wait for a session that is no longer eligible leaves no record or timer', async (t) => {
  const file = tmp(t);
  const first = build({ file });
  await failWithLimit(first);
  const record = first.store.readAll()[0]!;
  first.wait.suspend();
  const second = build({ file, snapshot: [record.item], eligible: false, reconcile: false });
  await second.wait.restoreAll();
  await until(() => second.store.readAll().length === 0, 'record removed');
  assert.equal(second.timers.length, 0);
  second.wait.dispose();
});

test('a save still running from before a suspend cannot reach the same token on a rebuilt coordinator', async (t) => {
  const h = build({ file: tmp(t), gateFirstRead: true });
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', LIMIT_MESSAGE, { sdkError: 'rate_limit' });
  h.coordinator.onTurnEvent(SESSION, 'done');
  await until(() => h.reads() > 0, 'old save started');
  h.wait.suspend();
  h.rebuild();
  await h.wait.restoreAll();
  await failWithLimit(h);
  const fresh = h.store.readAll()[0]!;
  h.openGate();
  await flush();
  await h.wait.flush();
  await flush();
  assert.deepEqual(h.store.readAll().map(record => record.id), [fresh.id]);
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), true);
  h.wait.dispose();
});

test('a scheduler wait that outlives a hold ends its own run without touching the rebuilt coordinator', async (t) => {
  const h = build({ file: tmp(t), gateFirstRead: true, registry: true });
  const failures: string[] = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run', () => { failures.push('run'); });
  await h.coordinator.enqueue(SESSION, queued());
  await h.dispatched;
  h.coordinator.onTurnEvent(SESSION, 'error', LIMIT_MESSAGE, { sdkError: 'rate_limit' });
  h.coordinator.onTurnEvent(SESSION, 'done');
  await until(() => h.reads() > 0, 'old save started');
  h.wait.suspend();
  h.rebuild();
  await h.wait.restoreAll();
  let released = 0;
  const original = h.coordinator.releaseScheduledUsageLimitRecovery.bind(h.coordinator);
  h.coordinator.releaseScheduledUsageLimitRecovery = (...args) => { released++; return original(...args); };
  h.openGate();
  await until(() => failures.length > 0, 'old run ended');
  await h.wait.flush();
  await flush();
  assert.deepEqual(failures, ['run']);
  assert.equal(h.registry!.get(SESSION), undefined);
  assert.equal(released, 0);
  assert.equal(h.store.readAll().length, 0);
  h.wait.dispose();
});

async function savedWait(t: TestContext) {
  const file = tmp(t);
  const first = build({ file });
  await failWithLimit(first);
  const record = first.store.readAll()[0]!;
  first.wait.suspend();
  first.wait.dispose();
  return { file, record };
}

const once = () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  return { hook: () => (calls++ === 0 ? gate.promise : Promise.resolve()), open: () => gate.resolve(), calls: () => calls };
};

test('a restore that wakes after a hold and rebuild leaves the new wait and its saved record in place', async (t) => {
  const { file, record } = await savedWait(t);
  const h = build({ file, snapshot: [record.item] });
  const eligible = once();
  h.hooks.eligible = eligible.hook;
  const old = h.wait.restoreAll();
  await until(() => eligible.calls() === 1, 'old restore waiting for eligibility');
  h.wait.suspend();
  h.rebuild();
  await h.wait.restoreAll();
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), true);
  eligible.open();
  await old;
  await h.wait.flush();
  await flush();
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), true);
  assert.deepEqual(h.store.readAll().map(wait => wait.id), [record.id]);
  const live = h.timers.filter(timer => !timer.cleared);
  assert.equal(live.length, 1);
  live[0]!.fn();
  await until(() => h.sends.length > 0, 'resumed');
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.store.readAll().length, 0);
  h.wait.dispose();
});

test('a newer restoreAll across suspend clears isSuspended and reconciles stale scheduler waits even while an older restoreAll is still awaiting', async (t) => {
  const { file, record } = await savedWait(t);
  const h = build({ file, snapshot: [record.item], registry: true });
  const stalePending = h.registry!.openUsageLimit('stale-session', 'run-stale', 99, LIMIT_MESSAGE);
  stalePending.providerGroupPending = false;
  const staleFailures: Array<string | undefined> = [];
  h.registry!.onAutoResumeFailed('stale-session', 'run-stale', err => { staleFailures.push(err); });
  const eligible = once();
  h.hooks.eligible = eligible.hook;
  const old = h.wait.restoreAll();
  await until(() => eligible.calls() === 1, 'old restore waiting for eligibility');
  assert.equal(h.wait.isSuspended(), true);
  h.wait.suspend();
  h.rebuild();
  await h.wait.restoreAll();
  assert.equal(h.wait.isSuspended(), false);
  assert.deepEqual(staleFailures, [LIMIT_MESSAGE]);
  assert.equal(h.registry!.get('stale-session'), undefined);
  eligible.open();
  await old;
  assert.equal(h.wait.isSuspended(), false);
  h.wait.dispose();
});

test('a throwing isEligible during restoreOne cancels the unarmed coordinator wait and settles its scheduler wait', async (t) => {
  const { file, record } = await savedWait(t);
  const h = build({ file, snapshot: [record.item], registry: true });
  const schedRecord = {
    ...record,
    item: { ...record.item, origin: { kind: 'scheduler', scheduleId: 's1', scheduleName: 'S1', runId: 'run-boom' } },
  };
  await h.store.save(schedRecord as never, () => true);
  const pending = h.registry!.openUsageLimit(SESSION, 'run-boom', 5, LIMIT_MESSAGE);
  pending.providerGroupPending = false;
  const failures: Array<string | undefined> = [];
  h.registry!.onAutoResumeFailed(SESSION, 'run-boom', err => { failures.push(err); });
  h.hooks.eligible = () => Promise.reject(new Error('eligibility boom'));
  await assert.rejects(() => h.wait.restoreAll(), /eligibility boom/);
  assert.equal(h.wait.isSuspended(), false);
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), false);
  assert.deepEqual(failures, [LIMIT_MESSAGE]);
  assert.equal(h.registry!.get(SESSION), undefined);
  h.wait.dispose();
});

test('a restore pass from before a hold does not restore a wait before the rebuilt coordinator has its queue', async (t) => {
  const { file, record } = await savedWait(t);
  const h = build({ file, snapshot: [record.item] });
  const before = once();
  h.hooks.snapshot = before.hook;
  const old = h.wait.restoreAll();
  await until(() => before.calls() === 1, 'old pass waiting for its queue');
  h.wait.suspend();
  h.rebuild();
  const after = once();
  h.hooks.snapshot = after.hook;
  const newer = h.wait.restoreAll();
  await until(() => after.calls() === 1, 'new pass waiting for its queue');
  before.open();
  await old;
  await flush();
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), false);
  after.open();
  await newer;
  await h.wait.flush();
  await flush();
  assert.equal(h.coordinator.hasUsageLimitRecovery(SESSION), true);
  assert.equal(h.coordinator.getProjection(SESSION).pendingQueue?.length ?? 0, 1);
  assert.deepEqual(h.store.readAll().map(wait => wait.id), [record.id]);
  const live = h.timers.filter(timer => !timer.cleared);
  assert.equal(live.length, 1);
  live[0]!.fn();
  await until(() => h.sends.length > 0, 'resumed');
  await flush();
  assert.equal(h.sends.length, 1);
  h.wait.dispose();
});

test('account-switch waits preserve accountSwitch across save and restore with eligibility options and short delay', async (t) => {
  const file = tmp(t);
  const first = build({ file, canSwitchAccount: true });
  const firstEligibleCalls: Array<{ accountSwitch?: boolean } | undefined> = [];
  first.hooks.eligible = async opts => { firstEligibleCalls.push(opts); };
  await failWithLimit(first);
  const saved = first.store.readAll()[0];
  assert.equal(saved?.accountSwitch, true);
  assert.equal(first.timers[0]!.ms, USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  assert.deepEqual(firstEligibleCalls, [{ accountSwitch: true }]);
  first.wait.suspend();

  const second = build({ file, snapshot: [saved!.item], canSwitchAccount: true });
  const restoreEligibleCalls: Array<{ accountSwitch?: boolean } | undefined> = [];
  second.hooks.eligible = async opts => { restoreEligibleCalls.push(opts); };
  second.clock.now = saved!.resumeAt + 5_000;
  await second.wait.restoreAll();
  assert.deepEqual(restoreEligibleCalls, [{ accountSwitch: true }]);
  assert.equal(second.timers.length, 1);
  assert.equal(second.timers[0]!.ms, USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  second.wait.dispose();
});
