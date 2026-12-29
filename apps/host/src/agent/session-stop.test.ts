import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostTaskBusy, type HostTaskBusyPorts } from './session-close.ts';
import {
  createDirectAbortReconcile, createHostSessionAbort, DIRECT_ABORT_RECONCILE_RETRY_MS, type HostSessionStopPort,
} from './session-stop.ts';

function recordingPort(live: boolean) {
  const calls: string[] = [];
  const port: HostSessionStopPort = {
    markManualInterrupt: (id, reason) => { calls.push(`interrupt:${id}:${reason}`); },
    pauseGoal: id => { calls.push(`goal:${id}`); return undefined; },
    resetAutoResume: id => { calls.push(`reset:${id}`); },
    isLive: () => live,
    captureBoundary: id => `boundary:${id}`,
    abortTurn: async id => { calls.push(`abort:${id}`); },
    settlePendingInteractions: (id, boundary) => { calls.push(`settle:${id}:${String(boundary)}`); },
  };
  return { calls, abort: createHostSessionAbort(port) };
}

test('aborting a task with no live runtime still resets its auto-resume, as Desktop main does', async () => {
  const { calls, abort } = recordingPort(false);
  await abort('idle');
  assert.deepEqual(calls, ['interrupt:idle:abort_session', 'goal:idle', 'reset:idle']);
});

test('aborting a live task stops the turn before settling its prompts and leaves auto-resume to the turn', async () => {
  const { calls, abort } = recordingPort(true);
  await abort('live');
  assert.deepEqual(calls, ['interrupt:live:abort_session', 'goal:live', 'abort:live', 'settle:live:boundary:live']);
});

function reconcilePort() {
  const session = {};
  const state = { current: true, running: true, reconciled: 0, reads: 0 };
  const port = {
    isCurrent: () => state.current,
    isTurnRunning: () => state.running,
    readLiveTurn: () => {
      state.reads += 1;
      if (!state.current) throw new Error('agent runtime is not ready');
      return { session, generation: 1 };
    },
    reconcileIdle: () => { state.reconciled += 1; },
  };
  return { state, reconcile: createDirectAbortReconcile(port) };
}

test('an abort still in flight when the queue stops schedules no idle reconcile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, reconcile } = reconcilePort();
  const release = Promise.withResolvers<void>();
  const aborting = reconcile.around('task', () => release.promise);
  reconcile.dispose();
  release.resolve();
  await aborting;
  t.mock.timers.tick(DIRECT_ABORT_RECONCILE_RETRY_MS * 4);
  assert.equal(state.reconciled, 0);
});

test('a scheduled idle reconcile stops at a lost owner without reading the runtime', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, reconcile } = reconcilePort();
  await reconcile.around('task', async () => {});
  assert.equal(state.reconciled, 1);
  const reads = state.reads;
  state.current = false;
  assert.doesNotThrow(() => t.mock.timers.tick(DIRECT_ABORT_RECONCILE_RETRY_MS));
  assert.equal(state.reads, reads);
  assert.equal(state.reconciled, 1);
});

type BusyFlags = {
  maker: boolean; turnRunning: boolean; recovering: boolean; settling: boolean; continuation: boolean;
  pendingWork: boolean; queued: boolean; provisional: boolean; prompt: boolean; activity: boolean; liveRunning: boolean;
  backgroundTasks: boolean;
};
const IDLE: BusyFlags = {
  maker: true, turnRunning: false, recovering: false, settling: false, continuation: false, pendingWork: false,
  queued: false, provisional: false, prompt: false, activity: false, liveRunning: false, backgroundTasks: false,
};

function busyFor(flags: BusyFlags) {
  const ports: HostTaskBusyPorts = {
    maker: () => (flags.maker ? { getSession: () => ({
      isTurnRunning: () => flags.liveRunning,
      listBackgroundTasks: () => (flags.backgroundTasks ? [{}] : []),
    }) } : null),
    queue: {
      isTurnRunning: () => flags.turnRunning,
      isTurnRecovering: () => flags.recovering,
      isTurnSettling: () => flags.settling,
      isTurnContinuationPending: () => flags.continuation,
      hasPendingQueuedWork: () => flags.pendingWork,
      hasQueuedItems: () => flags.queued,
    },
    isProvisional: () => flags.provisional,
    hasPendingInteraction: () => flags.prompt,
    hasBackgroundActivity: () => flags.activity,
  };
  return createHostTaskBusy(ports);
}

test('idle close treats each busy condition on its own as busy, including the conservative ones', () => {
  assert.equal(busyFor(IDLE).forIdleClose('task'), false);
  const conditions: [keyof BusyFlags, boolean][] = [
    ['maker', false], ['turnRunning', true], ['recovering', true], ['settling', true], ['continuation', true],
    ['pendingWork', true], ['queued', true], ['provisional', true], ['prompt', true], ['activity', true],
    ['liveRunning', true], ['backgroundTasks', true],
  ];
  for (const [flag, value] of conditions) {
    assert.equal(busyFor({ ...IDLE, [flag]: value }).forIdleClose('task'), true, flag);
  }
});

test('draft discard waits only for queue work, so being a draft does not block it', () => {
  assert.equal(busyFor({ ...IDLE, provisional: true }).forDraftDiscard('task'), false);
  for (const flag of ['turnRunning', 'recovering', 'settling', 'continuation', 'pendingWork', 'queued'] as const) {
    assert.equal(busyFor({ ...IDLE, [flag]: true }).forDraftDiscard('task'), true, flag);
  }
});
