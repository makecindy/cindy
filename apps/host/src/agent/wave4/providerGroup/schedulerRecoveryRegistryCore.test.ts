import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostSchedulerRecoveryRegistry } from './schedulerRecoveryRegistryCore.ts';

function build(state: { usage?: boolean; network?: boolean; owner?: string; suspended?: boolean } = {}) {
  const calls: string[] = [];
  const microtasks: Array<() => void> = [];
  const registry = createHostSchedulerRecoveryRegistry({
    coordinator: () => ({
      releaseScheduledUsageLimitRecovery: (...a: unknown[]) => { calls.push(`release-usage:${a.join(',')}`); return true; },
      releaseScheduledNetworkRecovery: (...a: unknown[]) => { calls.push(`release-network:${a.join(',')}`); return true; },
      isSharedReconnectPending: () => true,
      hasUsageLimitRecovery: () => state.usage === true,
      hasNetworkRecoveryCandidate: () => state.network === true,
    }) as never,
    clearUsageWait: id => { calls.push(`clear-usage:${id}`); },
    clearNetworkWait: id => { calls.push(`clear-network:${id}`); },
    teardown: id => { calls.push(`teardown:${id}`); },
    failureDetail: message => `detail:${message}`,
    log: { info() {} },
    queueMicrotask: fn => { microtasks.push(fn); },
    ...(state.owner !== undefined ? { ownerKey: () => state.owner! } : {}),
    ...(state.suspended !== undefined ? { isUsageWaitSuspended: () => state.suspended === true } : {}),
  });
  return { registry, calls, microtasks };
}

test('a run ends once, with the stored detail, and only for the run that is still current', () => {
  const { registry } = build();
  const seen: Array<string | undefined> = [];
  const off = registry.onAutoResumeFailed('s', 'run', error => { seen.push(error); });
  registry.begin('s', 'run', 2, 'boom');
  registry.notifyFailed('s', 'other');
  registry.notifyFailed('s', 'run', 9);
  assert.deepEqual(seen, []);
  registry.notifyFailed('s', 'run', 2);
  registry.notifyFailed('s', 'run', 2);
  assert.deepEqual(seen, ['detail:boom']);
  off();
  registry.begin('s', 'run', 3);
  registry.notifyFailed('s', 'run');
  assert.deepEqual(seen, ['detail:boom']);
});

test('an unsubscribed listener leaves no registration and a throwing listener does not stop the others', () => {
  const { registry } = build();
  const seen: string[] = [];
  const off = registry.onAutoResumeFailed('s', 'run', () => { seen.push('a'); });
  const offThrowing = registry.onAutoResumeFailed('s', 'run', () => { throw new Error('x'); });
  const offC = registry.onAutoResumeFailed('s', 'run', () => { seen.push('c'); });
  off();
  assert.equal(registry.listenerRuns(), 1);
  registry.begin('s', 'run', 1);
  registry.notifyFailed('s', 'run');
  assert.deepEqual(seen, ['c']);
  offThrowing();
  offC();
  assert.equal(registry.listenerRuns(), 0);
  registry.dispose();
  registry.begin('s', 'run', 1);
  registry.notifyFailed('s', 'run');
  assert.deepEqual(seen, ['c']);
});

test('finishing a usage wait clears the timer, ends the run and releases the coordinator wait once', () => {
  const { registry, calls } = build();
  let ended = 0;
  registry.onAutoResumeFailed('s', 'run', () => { ended++; });
  const pending = registry.openUsageLimit('s', 'run', 5, 'limit');
  registry.finishUsageLimitWait('s', 6);
  assert.equal(ended, 0);
  registry.finishUsageLimitWait('s', 5);
  registry.finishUsageLimitWait('s', 5);
  assert.equal(ended, 1);
  assert.deepEqual(calls, ['clear-usage:s', 'release-usage:s,run,']);
  assert.equal(registry.get('s'), undefined);
  registry.settleGroupPending('s', pending, 5);
  assert.equal(ended, 1);
});

test('the group handback keeps the run while a retry owns it and the wait asks the runner for capacity', () => {
  const { registry } = build();
  const events: string[] = [];
  let capacity = false;
  registry.onAutoResumeFailed('s', 'run', () => { events.push('failed'); }, {
    start: () => { events.push('start'); }, resume: () => { events.push('resume'); return capacity; },
  });
  const pending = registry.openUsageLimit('s', 'run', 5);
  pending.retryClientId = 'retry';
  registry.settleGroupPending('s', pending, 5);
  assert.deepEqual(events, []);
  registry.startQuotaWait('s', pending);
  assert.equal(registry.resumeQuotaWait('s', 'usage', 5), false);
  capacity = true;
  assert.equal(registry.resumeQuotaWait('s', 'usage', 5), true);
  assert.equal(registry.resumeQuotaWait('s', 'usage', 99), true);
  assert.deepEqual(events, ['start', 'resume', 'resume']);
});

test('retry claims bind only the run that waits, and the dispatch of the claimed retry clears it', () => {
  const { registry } = build();
  registry.begin('s', 'run', 4);
  registry.noteQueueHeadRetryClaim('s', 'c1', 'run', 3);
  assert.equal(registry.get('s')?.retryClientId, undefined);
  registry.noteQueueHeadRetryClaim('s', 'c1', 'run', 4);
  assert.equal(registry.get('s')?.retryClientId, 'c1');
  registry.noteDispatched('s', { clientId: 'other', origin: { kind: 'scheduler', runId: 'run' } }, 4);
  assert.ok(registry.get('s'));
  registry.noteDispatched('s', { clientId: 'c1', origin: { kind: 'scheduler', runId: 'run' } }, 4);
  assert.equal(registry.get('s'), undefined);
  const pending = registry.openUsageLimit('s', 'run', 8);
  registry.noteAutoUiRetry('s', 'c2');
  assert.equal(pending.retryClientId, 'c2');
  registry.noteDispatched('s', { clientId: 'c2' });
  assert.equal(registry.get('s'), undefined);
});

test('retry dispatch binding and pending checks follow the dispatched turn', () => {
  const { registry } = build();
  registry.begin('s', 'run', 4);
  const turn = { sessionInstanceId: 'i', turnGeneration: 1 };
  assert.equal(registry.bindRetryDispatch('s', 'run', 5, 'c', true, turn), undefined);
  const release = registry.bindRetryDispatch('s', 'run', 4, 'c', true, turn)!;
  assert.equal(registry.isAutoResumePending('s', 'run', turn), false);
  assert.equal(registry.isAutoResumePending('s', 'run', { sessionInstanceId: 'i', turnGeneration: 2 }), true);
  release();
  assert.equal(registry.isAutoResumePending('s', 'run', turn), true);
  assert.equal(registry.isAutoResumePending('s', 'x'), false);
  assert.equal(registry.isSharedReconnectPending('s', 'run'), true);
});

test('cancelling goes through the wait that holds the run and falls back to tearing the resume down', () => {
  const { registry, calls } = build();
  assert.equal(registry.cancelAutoResume('s', 'run'), false);
  registry.begin('s', 'run', 1);
  assert.equal(registry.cancelAutoResume('s', 'run'), true);
  assert.deepEqual(calls, ['teardown:s']);
  registry.openUsageLimit('s', 'run', 3);
  assert.equal(registry.cancelAutoResume('s', 'run'), true);
  assert.equal(calls.at(-1), 'release-usage:s,run,');
});

test('the projection check ends a run whose wait the coordinator no longer holds', () => {
  const live = build({ usage: true });
  const pending = live.registry.openUsageLimit('s', 'run', 1);
  live.registry.reconcile('s');
  assert.ok(live.registry.get('s'));
  pending.providerGroupPending = false;
  live.registry.reconcile('s');
  assert.ok(live.registry.get('s'));
  const gone = build({ usage: false });
  gone.registry.openUsageLimit('s', 'run', 1).providerGroupPending = false;
  gone.registry.reconcile('s');
  assert.equal(gone.registry.get('s'), undefined);
});

test('a retried network wait is finished only if its candidate is gone after the retry released it', () => {
  const { registry, microtasks, calls } = build({ network: false });
  registry.begin('s', 'run', 0);
  const pending = registry.get('s')!;
  pending.networkRecoveryToken = 9;
  pending.retryClientId = 'r';
  registry.finishScheduledUsageLimitWait('s', 'other');
  assert.equal(microtasks.length, 0);
  registry.finishScheduledUsageLimitWait('s', 'r');
  assert.equal(microtasks.length, 1);
  microtasks[0]!();
  assert.equal(registry.get('s'), undefined);
  assert.ok(calls.includes('clear-network:s'));
});

test('usage-wait suspension guards reconcile, rebinding shifts tokens cleanly, and settleOtherOwners clears only foreign owners', () => {
  const state = { usage: false, owner: 'owner-a', suspended: true };
  const { registry } = build(state);
  const failures: string[] = [];
  registry.onAutoResumeFailed('s1', 'run-a', err => { failures.push(`s1:${err}`); });
  registry.onAutoResumeFailed('s2', 'run-b', err => { failures.push(`s2:${err}`); });
  const pending = registry.openUsageLimit('s1', 'run-a', 2, 'quota');
  pending.providerGroupPending = false;
  registry.reconcile('s1');
  registry.reconcileUsageWaits();
  assert.equal(registry.get('s1')?.usageLimitToken, 2);
  assert.equal(registry.rebindUsageLimitToken('s1', 'wrong', 1), false);
  assert.equal(registry.rebindUsageLimitToken('s1', 'run-a', 1), true);
  assert.equal(registry.get('s1')?.usageLimitToken, 1);
  state.owner = 'owner-b';
  const foreign = registry.openUsageLimit('s2', 'run-b', 3, 'quota-b');
  foreign.providerGroupPending = false;
  registry.settleOtherOwners();
  assert.deepEqual(failures, ['s1:detail:quota']);
  assert.equal(registry.get('s1'), undefined);
  assert.equal(registry.get('s2')?.runId, 'run-b');
  state.suspended = false;
  registry.reconcileUsageWaits();
  assert.deepEqual(failures, ['s1:detail:quota', 's2:detail:quota-b']);
  assert.equal(registry.get('s2'), undefined);
});

test('both recovery failure paths preserve explicit stops without inferring one from the message', () => {
  const { registry } = build();
  const outcomes: Array<true | 'during-recovery' | undefined> = [];
  registry.onAutoResumeFailed('s', 'run', (_error, stopped) => { outcomes.push(stopped); });
  registry.begin('s', 'run', 1, 'stream aborted');
  registry.failPending('s', undefined, 'during-recovery');
  registry.begin('s', 'run', 2, 'stream aborted');
  registry.notifyFailed('s', 'run', 2, 'during-recovery');
  registry.begin('s', 'run', 3, 'stream aborted');
  registry.failPending('s', 3);
  assert.deepEqual(outcomes, ['during-recovery', 'during-recovery', undefined]);
});
