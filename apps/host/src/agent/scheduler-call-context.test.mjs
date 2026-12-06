/*
 * 测试价值
 * - 生产入口与可观察结果：maker:schedule:* 的 Host binding 在实际调用
 *   createScheduleOperations 处理器时，会把请求的 ctx.signal 放进
 *   scheduler-call-context 的 AsyncLocalStorage；生产 withScheduler 的就绪等待
 *   依赖它停止轮询。这里用同一 binding + 真实等待函数验证断连立即退出、就绪后
 *   零写入、超时返回类型化错误。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md 第 5 批 Batch 5A；客户端断连后
 *   请求不得继续空等 30s，更不得在等待结束后替已关闭的窗口执行写操作。
 * - 现有覆盖缺口：batch5a-scheduler.test.mjs 走真实 HTTP，但其 harness 使用了直接的
 *   withScheduler，不经过 30s 就绪等待循环，覆盖不到等待期取消。
 * - 最小失败输入：scheduler 尚未就绪、signal 在等待中断开；scheduler 立即就绪但
 *   signal 已断开；等待超时且 scheduler 始终未就绪。
 * - tier：进程内纯函数联调（无 HTTP、无 SQLite、无子进程）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertScheduleFileCleanupAdmitted,
  assertScheduleWriteAdmitted,
  createScheduleBackgroundInterval,
  currentScheduleSignal,
  noteScheduledRunPersisted,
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
  // The call has yielded inside the 50 ms readiness tick; abort before the next check.
  controller.abort();
  await assert.rejects(call, /Request aborted/);
  assert.ok(Date.now() - started < 2_000, 'must not poll for the full 30s wait');
  // The scheduler becoming ready afterwards must not revive the cancelled request.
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
