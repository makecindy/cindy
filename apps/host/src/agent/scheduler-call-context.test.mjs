import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertScheduleFileCleanupAdmitted,
  assertScheduleWriteAdmitted,
  createScheduleBackgroundInterval,
  currentScheduleSignal,
  noteScheduledRunPersisted,
  runOutsideScheduleCallContext,
  runWithScheduleSignal,
  runWithScheduleWriteGuard,
  waitForSchedulerReady,
} from './scheduler-call-context.ts';
import { makerScheduleIpcBindings } from '../ipc-bindings/maker-schedule.ts';

const OWNER = Object.freeze({ dataOwnerId: 'owner-call-context', ownerGeneration: 1 });

function harness({ waitMs = 5_000 } = {}) {
  const writes = [];
  const box = { scheduler: null };
  const operations = {
    'maker:schedule:update': () => waitForSchedulerReady({
      isStopping: () => false,
      current: () => box.scheduler,
      waitMs,
    }).then(scheduler => {
      writes.push(scheduler);
      return { id: 's1' };
    }),
  };
  const bindings = makerScheduleIpcBindings({
    assertWritable: () => {},
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    getScheduleOperations: () => operations,
  });
  const invoke = signal => bindings['maker:schedule:update']([], { caller: 'local', owner: OWNER, signal });
  return { box, writes, invoke };
}

test('a client that disconnects during the readiness wait ends ABORTED with zero writes', { timeout: 10_000 }, async () => {
  const h = harness();
  const controller = new AbortController();
  const started = Date.now();
  const call = runWithScheduleSignal(controller.signal, () => h.invoke(controller.signal));
  controller.abort();
  await assert.rejects(call, /Request aborted/);
  assert.ok(Date.now() - started < 2_000, 'must not poll for the full 30s wait');
  h.box.scheduler = {};
  await Promise.resolve();
  assert.deepEqual(h.writes, [], 'the closed window must not trigger a write');
});

test('a signal that is already aborted is checked again before the operation starts', { timeout: 10_000 }, async () => {
  const h = harness();
  h.box.scheduler = {};
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runWithScheduleSignal(controller.signal, () => h.invoke(controller.signal)),
    /Request aborted/,
  );
  assert.deepEqual(h.writes, []);
});

test('the wait still returns the typed not-ready error when the deadline passes', { timeout: 10_000 }, async () => {
  const h = harness({ waitMs: 80 });
  await assert.rejects(h.invoke(new AbortController().signal), error => error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(h.writes, []);
});

test('background intervals do not inherit either an active or an accepted request', { timeout: 10_000 }, async () => {
  for (const accepted of [false, true]) {
    const controller = new AbortController();
    const guard = {
      assertOwner: () => {},
      assertHold: () => {},
    };
    const tick = Promise.withResolvers();
    const timer = runWithScheduleSignal(controller.signal, () => runWithScheduleWriteGuard(guard, () => {
      const interval = createScheduleBackgroundInterval(() => {
        try {
          assert.equal(currentScheduleSignal(), undefined);
          assertScheduleWriteAdmitted();
          assertScheduleFileCleanupAdmitted();
          tick.resolve();
        } catch (error) {
          tick.reject(error);
        }
      }, 1);
      if (accepted) noteScheduledRunPersisted();
      controller.abort();
      assert.equal(currentScheduleSignal(), controller.signal);
      assert.throws(assertScheduleFileCleanupAdmitted, /Request aborted/);
      return interval;
    }));
    try {
      await tick.promise;
    } finally {
      clearInterval(timer);
    }
  }
});

test('runOutsideScheduleCallContext detaches synchronous and async work without clearing the caller context', () => {
  const controller = new AbortController();
  controller.abort();
  const guard = {
    assertOwner: () => { throw new Error('owner changed'); },
    assertHold: () => {},
  };
  runWithScheduleSignal(controller.signal, () => runWithScheduleWriteGuard(guard, () => {
    runOutsideScheduleCallContext(() => {
      assert.equal(currentScheduleSignal(), undefined);
      assertScheduleWriteAdmitted();
      assertScheduleFileCleanupAdmitted();
    });
    assert.equal(currentScheduleSignal(), controller.signal);
    assert.throws(assertScheduleWriteAdmitted, /owner changed/);
  }));
});
