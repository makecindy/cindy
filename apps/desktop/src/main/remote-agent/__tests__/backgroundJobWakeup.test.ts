/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1. `RemoteExecBackgroundNotifier` / `formatBackgroundJobContinuationMessage`：验证工作类后台命令退出后的防抖合并、
 *      隐藏续跑派发、已读去重/撤回、用户停止（`onAbort`）隔离代次及句柄释放（`dispose`）边界；
 *   2. `RemoteExecutor.callTool('Bash' | 'BashOutput' | 'KillShell')` 与 `toolDefinitions()`：控制 spawn 返回的
 *      ChildProcess 的退出事件，验证 `work` vs `service` 分类、退出回调、主动终止与已读观察回调及自动通知提示。
 * - Bug／规则依据：2026-11-30 远程 ACP 会话 `86588a6c` 两次中断事故（`cindy_exec` 后台命令完成后无退出唤醒，模型漏调或幻觉声称调用
 *   `schedule` 即永久停住）；`packages/maker-core/src/agents/claude-code/background-command-kind.ts` 的 `work` vs `service` 契约。
 * - 现有覆盖缺口：原执行器用例把 Windows shell 必须在 5 秒内退出混入通知契约（CI run 46694121244）；
 *   没有退出事件时数组为空不能区分 shell 尚未退出与通知丢失。真实 Windows shell 通知 smoke 复用 `executor.test.ts`。
 * - 最小失败输入：保持 `work` 子进程运行超过原 5 秒预算，再发 exit；以及 `service`/KillShell/close 后发 exit、启动准备期间停止。
 * - tier：unit（只替换 spawn，保留实际执行器、ShellSession、临时脚本和输出读取；事件与时间可控，无外部进程启动等待）。
 *
 * 「仍会唤醒会话的后台命令数」上报（onBackgroundWorkChanged，2026-12-02）：
 * - 生产入口与可观察结果：`RemoteExecutor.callTool('Bash' | 'KillShell')`、`syncBackgroundWork()`、`close()` 报出的数目，
 *   host 据此在回合结束后显示任务仍在后台工作。
 * - Bug／规则依据：Antigravity 插件引擎用 cindy_exec 后台跑测试、回合先结束，唤醒前界面一直显示空闲。
 * - 现有覆盖缺口：上面只验证退出唤醒，没有「命令还在跑」的信号。
 * - 最小失败输入：启动一条 work 命令后读上报（修复前没有任何上报）；长驻服务、KillShell、停止代次变化、关闭各一格。
 *
 * 续跑等这一轮结束再投递（BackgroundWakeDeferral，2026-12-02）：
 * - 生产入口与可观察结果：真实 `RemoteExecBackgroundNotifier` 接 `BackgroundWakeDeferral`，看续跑何时交给会话输入队列（port.send）；
 *   交得早，用户就会在对话的排队区看到一行能取消、移动的「系统指令」。
 * - Bug／规则依据：2026-12-02 用户反馈，智能体还在跑时后台命令先跑完，续跑在排队区挂了 1～2 分钟，用户四次手动删掉；
 *   之后模型都自己调了 BashOutput，续跑本是多余的。
 * - 现有覆盖缺口：上面的通知器用例用「总是立刻入队」的 continuation，不区分会话忙闲。
 * - 最小失败输入：作业在会话忙时退出（canStartNow=false）——修复前防抖结束即入队；以及忙时模型已读到结果、用户停止、
 *   入队前一刻用户发来消息各一格；到点投递被拒一次（下次空闲重试）、空闲时直接投递被拒、连续被拒到上限（下一批
 *   带上这批命令）、会话排队快照尚未恢复（先恢复再判断）、投递途中抛错（暂存与直接两条路径）、投递途中模型已读到
 *   结果（仍丢弃）各一格。
 */
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BackgroundWakeDeferral,
  DEFAULT_BACKGROUND_WAKE_SETTLE_MS,
  MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS,
  DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS,
  formatBackgroundJobContinuationMessage,
  RemoteExecBackgroundNotifier,
  type BackgroundJobExitEvent,
  type RemoteExecBackgroundContinuation,
} from '../controller/backgroundJobWakeup';
import {
  admitTaskAction,
  assertTaskActionCurrent,
  hasTaskActionAuthorization,
  TaskActionAuthorizationError,
} from '../../maker-ipc/taskActionAuthorization';
import { formatReconnectLocalBackgroundJobsNote } from '../controller/startRemote';
import { RemoteExecutor } from '../executor/executor';
import type { LocalBackgroundTaskLifecycleUpdate } from '../executor/shell';
import { ExecutorGate } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((item) => item.text ?? '').join('\n');

describe('RemoteExecBackgroundNotifier', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces concurrent job exits into one continuation message after debounce', async () => {
    vi.useFakeTimers();
    const dispatched: Array<{ sessionId: string; clientId: string; message: string }> = [];
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        dispatched.push({ sessionId: input.sessionId, clientId: input.clientId, message: input.message });
        return { ok: true, queuedMessageId: input.clientId };
      }),
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-1',
      continuation,
      newId: () => `id-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_aaaa1111', exitCode: 0, errored: false }, epoch);
    vi.advanceTimersByTime(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS - 200);
    notifier.onJobExited({ id: 'bash_bbbb2222', exitCode: 1, errored: false }, epoch);
    expect(dispatched).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toEqual({
      sessionId: 'sess-1',
      clientId: 'remote-exec-bg:id-1',
      message: formatBackgroundJobContinuationMessage([
        { id: 'bash_aaaa1111', exitCode: 0, errored: false },
        { id: 'bash_bbbb2222', exitCode: 1, errored: false },
      ]),
    });
    expect(dispatched[0]!.message).toContain('bash_aaaa1111 (exit code 0)');
    expect(dispatched[0]!.message).toContain('bash_bbbb2222 (exit code 1)');
  });

  it('skips dispatch when the job is observed before debounce fires', async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn(async () => ({ ok: true }));
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-obs-early',
      continuation: { dispatch },
      newId: () => 'id-1',
    });

    notifier.onJobExited({ id: 'bash_11112222', exitCode: 0, errored: false }, notifier.currentEpoch());
    notifier.onJobObserved('bash_11112222');

    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS * 2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels a queued continuation once all jobs in the batch are observed', async () => {
    vi.useFakeTimers();
    const cancelQueued = vi.fn(() => true);
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        return { ok: true, queuedMessageId: `q-${input.clientId}` };
      }),
      cancelQueued,
    };
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-queued',
      continuation,
      newId: () => 'batch-1',
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_1', exitCode: 0, errored: false }, epoch);
    notifier.onJobExited({ id: 'bash_2', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);

    // Observing only one job in a 2-job batch keeps the queued continuation.
    notifier.onJobObserved('bash_1');
    expect(cancelQueued).not.toHaveBeenCalled();

    // Observing the second job cancels the queued continuation.
    notifier.onJobObserved('bash_2');
    expect(cancelQueued).toHaveBeenCalledOnce();
    expect(cancelQueued).toHaveBeenCalledWith('sess-queued', 'q-remote-exec-bg:batch-1');
  });

  it('aborts in-flight dispatch via assertDispatchCurrent and cancels post-enqueue race on observe/dispose', async () => {
    vi.useFakeTimers();
    const cancelQueued = vi.fn(() => true);
    let releaseDispatch!: () => void;
    let fenceThrew = false;
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        await new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
        try {
          input.assertDispatchCurrent?.();
        } catch (error) {
          fenceThrew = true;
          throw error;
        }
        return { ok: true, queuedMessageId: input.clientId };
      }),
      cancelQueued,
    };
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-race',
      continuation,
      newId: () => 'race-1',
    });

    notifier.onJobExited({ id: 'bash_race', exitCode: 0, errored: false }, notifier.currentEpoch());
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);

    // Model reads BashOutput while dispatch is still awaiting lock/DB before enqueue.
    notifier.onJobObserved('bash_race');
    releaseDispatch();
    await Promise.resolve();
    await Promise.resolve();

    expect(fenceThrew).toBe(true);
    expect(cancelQueued).not.toHaveBeenCalled();
  });

  it('suppresses pre-abort jobs after onAbort() while allowing post-abort jobs to wake normally', async () => {
    vi.useFakeTimers();
    const cancelQueued = vi.fn(() => true);
    const dispatched: string[] = [];
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        dispatched.push(input.message);
        return { ok: true, queuedMessageId: input.clientId };
      }),
      cancelQueued,
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-abort',
      continuation,
      newId: () => `id-${++seq}`,
    });

    const preAbortEpoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_old_enqueued', exitCode: 0, errored: false }, preAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(1);

    // User clicks Stop: previously enqueued batch is cancelled and late pre-abort exits are ignored.
    notifier.onAbort();
    expect(cancelQueued).toHaveBeenCalledWith('sess-abort', 'remote-exec-bg:id-1');

    notifier.onJobExited({ id: 'bash_old_late', exitCode: 0, errored: false }, preAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(1);

    // A new background job started in a later turn gets the new epoch and wakes normally.
    const postAbortEpoch = notifier.currentEpoch();
    expect(postAbortEpoch).toBeGreaterThan(preAbortEpoch);
    notifier.onJobExited({ id: 'bash_new', exitCode: 2, errored: false }, postAbortEpoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toContain('bash_new');
    expect(dispatched[1]).toContain('exit code 2');
  });

  it('cancels pending and queued continuations on dispose() and ignores subsequent exits', async () => {
    vi.useFakeTimers();
    const cancelQueued = vi.fn(() => true);
    const dispatch = vi.fn(async (input: { clientId: string; assertDispatchCurrent?: () => void }) => {
      input.assertDispatchCurrent?.();
      return { ok: true, queuedMessageId: input.clientId };
    });
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-dispose',
      continuation: { dispatch, cancelQueued },
      newId: () => `id-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    notifier.onJobExited({ id: 'bash_1', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    notifier.onJobExited({ id: 'bash_2', exitCode: 0, errored: false }, epoch);

    notifier.dispose();
    expect(cancelQueued).toHaveBeenCalledWith('sess-dispose', 'remote-exec-bg:id-1');

    notifier.onJobExited({ id: 'bash_3', exitCode: 0, errored: false }, notifier.currentEpoch());
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS * 2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('coalesces still-queued batches across >32 flushes without losing cancellation and skips already-consumed batches', async () => {
    vi.useFakeTimers();
    const queued = new Map<string, string>();
    const continuation: RemoteExecBackgroundContinuation = {
      dispatch: vi.fn(async (input) => {
        input.assertDispatchCurrent?.();
        queued.set(input.clientId, input.message);
        return { ok: true, queuedMessageId: input.clientId };
      }),
      cancelQueued: vi.fn((_sessionId, clientId) => queued.delete(clientId)),
    };
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-many-batches',
      continuation,
      newId: () => `b-${++seq}`,
    });

    const epoch = notifier.currentEpoch();
    for (let i = 1; i <= 40; i += 1) {
      notifier.onJobExited({ id: `bash_${i}`, exitCode: 0, errored: false }, epoch);
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    }

    // All 40 sequential flushes while busy coalesce into a single queued continuation.
    expect(queued.size).toBe(1);
    const [coalescedMessage] = [...queued.values()];
    expect(coalescedMessage).toContain('bash_1 (exit code 0)');
    expect(coalescedMessage).toContain('bash_40 (exit code 0)');

    // Observing all 40 jobs (including the earliest batches beyond 32) cancels the queued wakeup.
    for (let i = 1; i <= 39; i += 1) {
      notifier.onJobObserved(`bash_${i}`);
    }
    expect(queued.size).toBe(1);
    notifier.onJobObserved('bash_40');
    expect(queued.size).toBe(0);

    // If a batch has already been dequeued by the session (cancelQueued returns false),
    // the next flush must not re-send its jobs.
    notifier.onJobExited({ id: 'bash_consumed', exitCode: 0, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(queued.size).toBe(1);
    queued.clear(); // Simulate session queue dequeuing and delivering the continuation.

    notifier.onJobExited({ id: 'bash_fresh', exitCode: 1, errored: false }, epoch);
    await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    expect(queued.size).toBe(1);
    const [freshMessage] = [...queued.values()];
    expect(freshMessage).toContain('bash_fresh');
    expect(freshMessage).not.toContain('bash_consumed');
  });

  // 2026-12-02 现场：后台命令退出回调继承了其它会话已过期的 send_to_session 授权上下文，
  // sendToSessionInternal -> assertTaskActionCurrent() 抛 TASK_ACTION_AUTHORIZATION_EXPIRED
  // 后被 flush() 捕获记 warn 并丢弃唤醒。
  it('dispatches background continuations without inheriting an expired ambient task-action context', async () => {
    // Use real zero-delay timers so Node's AsyncLocalStorage genuinely propagates into setTimeout
    // (fake timers drop ALS context on scheduled callbacks and would mask a missing exit).
    let current = true;
    const decision = await admitTaskAction(
      { sessionId: 'other-session', server: 'cindy_helper', tool: 'send_to_session', args: { targetSessionId: 'other' } },
      {
        key: 'expired-input',
        ownerInput: true,
        delegated: true,
        assertCurrent: async () => {
          if (!current) throw new TaskActionAuthorizationError('The active input changed.');
        },
      },
    );
    if (!decision.ok || !decision.run) throw new Error('expected ambient task action to be admitted');

    const warn = vi.fn();
    let dispatchSawAuth: boolean | undefined;
    let timerSawStore: boolean | undefined;
    const dispatched: string[] = [];
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-bg-isolated',
      continuation: {
        dispatch: vi.fn(async (input) => {
          dispatchSawAuth = hasTaskActionAuthorization();
          // Mirrors sendToSessionInternal's opening assertTaskActionCurrent() check.
          await assertTaskActionCurrent();
          input.assertDispatchCurrent?.();
          dispatched.push(input.message);
          return { ok: true, queuedMessageId: input.clientId };
        }),
      },
      newId: () => 'id-isolated',
      coalesceMs: 0,
      log: { warn },
    });

    await decision.run(async () => {
      setTimeout(() => {
        timerSawStore = hasTaskActionAuthorization();
      }, 0);
      notifier.onJobExited({ id: 'bash_after_expiry', exitCode: 0, errored: false }, notifier.currentEpoch());
    });
    // The unrelated send_to_session action expires before the debounce timer fires.
    current = false;

    await vi.waitFor(() => {
      expect(timerSawStore).toBe(true);
      expect(dispatched).toHaveLength(1);
    });

    expect(dispatchSawAuth).toBe(false);
    expect(dispatched[0]).toContain('bash_after_expiry completed (exit code 0)');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('BackgroundWakeDeferral', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 真实通知器接暂存；`ready` 模拟会话能否立刻开新一轮，`sent` 是真正交给会话输入队列的续跑。 */
  function setup(opts?: {
    beforeEnqueue?: (state: { ready: boolean }) => void;
    rejectSends?: number;
    /** 前几次投递在途中抛错（会话或宿主暂时故障）。 */
    throwSends?: number;
    /** 会话的排队快照尚未恢复：恢复前 canStartNow 为假，只有 prepare 能完成恢复。 */
    unrestored?: boolean;
  }) {
    vi.useFakeTimers();
    const state = { ready: false };
    const sent: string[] = [];
    let rejectionsLeft = opts?.rejectSends ?? 0;
    let throwsLeft = opts?.throwSends ?? 0;
    let restored = !opts?.unrestored;
    const deferral = new BackgroundWakeDeferral({
      port: {
        canStartNow: () => state.ready && restored,
        prepare: async () => {
          restored = true;
        },
        send: async (input) => {
          if (rejectionsLeft > 0) {
            rejectionsLeft -= 1;
            return { ok: false };
          }
          if (throwsLeft > 0) {
            throwsLeft -= 1;
            throw new Error('host temporarily unavailable');
          }
          opts?.beforeEnqueue?.(state);
          input.assertDispatchCurrent?.();
          sent.push(input.message);
          return { ok: true, queuedMessageId: input.clientId };
        },
      },
    });
    let seq = 0;
    const notifier = new RemoteExecBackgroundNotifier({
      sessionId: 'sess-wake',
      continuation: deferral,
      newId: () => `w-${++seq}`,
    });
    const exit = async (id: string) => {
      notifier.onJobExited({ id, exitCode: 0, errored: false }, notifier.currentEpoch());
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS);
    };
    const signal = async () => {
      deferral.onSessionMaybeIdle('sess-wake');
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WAKE_SETTLE_MS);
    };
    return { state, sent, notifier, exit, signal };
  }

  it('holds the wake while the turn runs and delivers it once when the session can start a new turn', async () => {
    const t = setup();
    await t.exit('bash_install');
    // 修复前防抖一结束就入队，排队区出现「系统指令」。
    expect(t.sent).toEqual([]);

    // 收尾信号到了，但还不能开新一轮（比如用户的消息还在排队）：继续暂存。
    await t.signal();
    expect(t.sent).toEqual([]);

    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_install');

    await t.signal();
    expect(t.sent).toHaveLength(1);
  });

  it('delivers right away when the session is already idle', async () => {
    const t = setup();
    t.state.ready = true;
    await t.exit('bash_ci');
    expect(t.sent).toHaveLength(1);
  });

  it.each([
    { name: 'the model already read the result', drop: (n: RemoteExecBackgroundNotifier) => n.onJobObserved('bash_tests') },
    { name: 'the user stopped the turn', drop: (n: RemoteExecBackgroundNotifier) => n.onAbort() },
    { name: 'the task was closed', drop: (n: RemoteExecBackgroundNotifier) => n.dispose() },
  ])('sends nothing later when $name while the wake was held', async ({ drop }) => {
    const t = setup();
    await t.exit('bash_tests');
    drop(t.notifier);
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toEqual([]);
  });

  // 判定在排队快照恢复前一律为假；暂存器不先让会话恢复，续跑就一直等下去。
  it('restores the session queue before deciding, so an unrestored session still gets its wake', async () => {
    const t = setup({ unrestored: true });
    t.state.ready = true;
    await t.exit('bash_cold');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_cold');
  });

  // PR #14850 Codex P2：到点投递被拒（如远程会话正在重连）时，通知器已把这一批记成「已入队」。只记日志就丢掉，
  // 之后的批次既撤不回也并不进它，这批命令的完成通知就无声消失。
  it('retries a held wake on the next idle when its delivery is rejected', async () => {
    const t = setup({ rejectSends: 1 });
    await t.exit('bash_deploy');
    t.state.ready = true;
    await t.signal();
    expect(t.sent).toEqual([]);

    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_deploy');
  });

  // PR #14850 Codex P1：会话本就空闲、直接投递被拒时，原样回报失败会让通知器删掉这一批，命令同样不再提醒。
  it('re-holds a wake whose immediate delivery is rejected', async () => {
    const t = setup({ rejectSends: 1 });
    t.state.ready = true;
    await t.exit('bash_reconnect');
    expect(t.sent).toEqual([]);

    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_reconnect');
  });

  // PR #14850 Codex P2：投递途中抛错（非通知器栅栏）时只记日志就丢，通知器仍以为它在排队，这批命令不再提醒。
  it.each([
    { name: 'held until the turn ends', readyAtExit: false },
    { name: 'delivered right away', readyAtExit: true },
  ])('re-holds a wake whose delivery throws ($name)', async ({ readyAtExit }) => {
    const t = setup({ throwSends: 1 });
    t.state.ready = readyAtExit;
    await t.exit('bash_flaky');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_flaky');
  });

  it('drops a wake whose job is read while its delivery is in flight', async () => {
    let notifier: RemoteExecBackgroundNotifier | undefined;
    const t = setup({ beforeEnqueue: () => notifier?.onJobObserved('bash_read') });
    notifier = t.notifier;
    await t.exit('bash_read');
    t.state.ready = true;
    await t.signal();
    await t.signal();
    expect(t.sent).toEqual([]);
  });

  it('carries the jobs of a wake abandoned after repeated rejections into the next batch', async () => {
    const t = setup({ rejectSends: MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS });
    await t.exit('bash_first');
    t.state.ready = true;
    for (let attempt = 0; attempt <= MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS; attempt += 1) await t.signal();
    expect(t.sent).toEqual([]);

    await t.exit('bash_second');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_first');
    expect(t.sent[0]).toContain('bash_second');
  });

  it('keeps holding when a new turn starts between the readiness check and the enqueue', async () => {
    let flipped = false;
    const t = setup({
      beforeEnqueue: (state) => {
        if (flipped) return;
        // 恢复队列的这一小段里用户发来了消息。
        flipped = true;
        state.ready = false;
      },
    });
    t.state.ready = true;
    await t.exit('bash_build');
    expect(t.sent).toEqual([]);

    t.state.ready = true;
    await t.signal();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('bash_build');
  });
});

describe('RemoteExecutor background exit notifications', () => {
  let root: string;
  let project: string;
  let children: ChildProcess[];

  beforeEach(() => {
    children = [];
    // Keep shell preparation/notification registration real; only the OS process
    // lifetime is controlled. A slow shell is still running, not a lost exit event.
    vi.mocked(spawn).mockImplementation(() => {
      const child = new ChildProcess();
      children.push(child);
      return child;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bg-wakeup-'));
    project = path.join(root, 'project');
    fs.mkdirSync(project, { recursive: true });
  });

  afterAll(async () => {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }).catch(() => undefined);
  });

  function makeExecutor(hooks: {
    epoch?: () => number;
    onExit?: (event: BackgroundJobExitEvent, startedEpoch: number) => void;
    onObserved?: (id: string) => void;
    onWork?: (workingCount: number) => void;
    onTaskUpdate?: (update: LocalBackgroundTaskLifecycleUpdate) => void;
    beforeWorktreeAccess?: () => Promise<void>;
    backgroundWorkTimeoutMs?: number;
    compactToolCatalog?: boolean;
  }) {
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const gate = new ExecutorGate(workspace, 'full');
    return new RemoteExecutor({
      workspace,
      gate,
      rgPath: 'rg',
      tempDir: path.join(root, `tmp-${Math.random().toString(16).slice(2)}`),
      ...(hooks.compactToolCatalog !== undefined ? { compactToolCatalog: hooks.compactToolCatalog } : {}),
      ...(hooks.backgroundWorkTimeoutMs !== undefined
        ? { backgroundWorkTimeoutMs: hooks.backgroundWorkTimeoutMs }
        : {}),
      ...(hooks.epoch ? { backgroundNotificationEpoch: hooks.epoch } : {}),
      ...(hooks.onExit ? { onBackgroundJobExit: hooks.onExit } : {}),
      ...(hooks.onObserved ? { onBackgroundJobObserved: hooks.onObserved } : {}),
      ...(hooks.onWork ? { onBackgroundWorkChanged: hooks.onWork } : {}),
      ...(hooks.onTaskUpdate ? { onBackgroundTaskUpdate: hooks.onTaskUpdate } : {}),
      ...(hooks.beforeWorktreeAccess ? { beforeWorktreeAccess: hooks.beforeWorktreeAccess } : {}),
    });
  }

  it('notifies on work command exit, skips service commands, and suppresses on KillShell / close', async () => {
    vi.useFakeTimers();
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    const observed: string[] = [];
    const epoch = 3;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      onObserved: (id) => observed.push(id),
    });

    try {
      // Tool definition advertises automatic completion notification when hook is attached.
      const bashDef = executor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(bashDef?.description).toContain('notify you automatically when they finish');

      // 1. Finite work command notifies on exit and reports observed when BashOutput reads completed status.
      const workStarted = text(await executor.callTool('Bash', {
        command: 'echo work-done; exit 7',
        run_in_background: true,
      }));
      const workId = /ID: (bash_[0-9a-f]+)/.exec(workStarted)?.[1];
      expect(workId).toBeTruthy();
      expect(workStarted).toContain('notified automatically when it finishes');

      expect(children).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(exits).toEqual([]);
      expect(text(await executor.callTool('BashOutput', { bash_id: workId }))).toContain('<status>running</status>');
      children[0]!.emit('exit', 7, null);
      expect(exits).toEqual([{
        event: { id: workId!, exitCode: 7, errored: false },
        epoch: 3,
      }]);

      const readRes = text(await executor.callTool('BashOutput', { bash_id: workId }));
      expect(readRes).toContain('<status>completed</status>');
      expect(readRes).toContain('<exit_code>7</exit_code>');
      expect(observed).toContain(workId);

      // 2. Service command (classified as 'service' via classifyBackgroundCommand) does NOT advertise or fire exit wakeup.
      const serviceStarted = text(await executor.callTool('Bash', {
        command: 'false && pnpm dev',
        run_in_background: true,
      }));
      const serviceId = /ID: (bash_[0-9a-f]+)/.exec(serviceStarted)?.[1];
      expect(serviceId).toBeTruthy();
      expect(serviceStarted).not.toContain('notified automatically');

      expect(children).toHaveLength(2);
      children[1]!.emit('exit', 1, null);
      const serviceOutput = text(await executor.callTool('BashOutput', { bash_id: serviceId }));
      expect(serviceOutput).toContain('<status>completed</status>');
      expect(exits.some((item) => item.event.id === serviceId)).toBe(false);

      // 3. Killed work command triggers onObserved and does NOT fire onExit.
      const killedStarted = text(await executor.callTool('Bash', {
        command: 'sleep 30',
        run_in_background: true,
      }));
      const killedId = /ID: (bash_[0-9a-f]+)/.exec(killedStarted)?.[1];
      expect(killedId).toBeTruthy();
      const killRes = text(await executor.callTool('KillShell', { shell_id: killedId }));
      expect(killRes).toContain('Successfully killed');
      expect(observed).toContain(killedId);
      expect(children).toHaveLength(3);
      children[2]!.emit('exit', 1, null);
      expect(text(await executor.callTool('BashOutput', { bash_id: killedId }))).toContain('<status>killed</status>');
      expect(exits.some((item) => item.event.id === killedId)).toBe(false);

      // 4. Closing executor terminates remaining work commands without firing onExit.
      const closedStarted = text(await executor.callTool('Bash', {
        command: 'sleep 30',
        run_in_background: true,
      }));
      const closedId = /ID: (bash_[0-9a-f]+)/.exec(closedStarted)?.[1];
      expect(closedId).toBeTruthy();
      await executor.close();
      expect(children).toHaveLength(4);
      children[3]!.emit('exit', 1, null);
      expect(exits.some((item) => item.event.id === closedId)).toBe(false);
    } finally {
      await executor.close();
    }
  });

  it('reports how many running background commands will still wake the session as they start, exit, are killed, are orphaned by a stop, or the executor closes', async () => {
    const work: number[] = [];
    let epoch = 1;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: () => undefined,
      onWork: (count) => work.push(count),
    });
    const start = async (command: string) =>
      /ID: (bash_[0-9a-f]+)/.exec(text(await executor.callTool('Bash', { command, run_in_background: true })))?.[1];

    try {
      await start('pnpm test');
      // A long-lived service never wakes the session: not counted.
      await start('pnpm dev');
      expect(work).toEqual([1]);
      const buildId = await start('pnpm build');
      expect(work).toEqual([1, 2]);
      // KillShell: the command will not wake the session, so it stops counting before the process exits.
      await executor.callTool('KillShell', { shell_id: buildId });
      expect(work).toEqual([1, 2, 1]);
      children[2]!.emit('exit', 143, null);
      children[0]!.emit('exit', 0, null);
      expect(work).toEqual([1, 2, 1, 0]);

      // A stop bumps the epoch: commands started before it no longer wake the session.
      await start('pnpm test');
      epoch += 1;
      executor.syncBackgroundWork();
      await start('pnpm lint');
      expect(work).toEqual([1, 2, 1, 0, 1, 0, 1]);
      await executor.close();
      expect(work).toEqual([1, 2, 1, 0, 1, 0, 1, 0]);
    } finally {
      await executor.close();
    }
  });

  it('snapshots startedEpoch before async startup prep so an abort during launch suppresses exit wakeup', async () => {
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    let epoch = 1;
    let releasePrep!: () => void;
    let prepReached!: () => void;
    const prepReachedPromise = new Promise<void>((resolve) => {
      prepReached = resolve;
    });
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      beforeWorktreeAccess: async () => {
        prepReached();
        await new Promise<void>((resolve) => {
          releasePrep = resolve;
        });
      },
    });

    try {
      const startPromise = executor.callTool('Bash', {
        command: 'echo pre-abort-done',
        run_in_background: true,
      });
      await prepReachedPromise;
      // User clicks Stop while Bash startup is still awaiting async prep.
      epoch += 1;
      releasePrep();

      const startedText = text(await startPromise);
      const jobId = /ID: (bash_[0-9a-f]+)/.exec(startedText)?.[1];
      expect(jobId).toBeTruthy();
      expect(startedText).not.toContain('notified automatically');

      expect(children).toHaveLength(1);
      children[0]!.emit('exit', 0, null);
      expect(exits).toEqual([{
        event: { id: jobId!, exitCode: 0, errored: false },
        epoch: 1,
      }]);
    } finally {
      await executor.close();
    }
  });

  // 2026-12-02 回归（挂死后台 work 命令永久滞留 + 远端重连后模型误信 server restart）：
  // - 依据：远程 ACP 现场发现 cindy_exec work 后台进程挂死超 3 小时，既不退出唤醒也持续泄露进程；
  //   同时远端 15 分钟 idleReclaim 重连后，引擎注入的 "server restart" 会误导模型重跑仍在本机存活的命令。
  // - 覆盖缺口：原用例未覆盖 work 后台超时终止/唤醒/常驻豁免，也未覆盖 listActiveBackgroundTasks 与重连摘要。
  // - 最小失败输入：work 子进程永不发 exit 且跨过 backgroundWorkTimeoutMs；service 子进程跨过同一阈值。
  // - tier：unit（vi.useFakeTimers + mock spawn，零真实等待）。
  // 依据:后台任务面板对执行器命令只显示命令原文、看不到退出码,命令结束后也读不到输出。
  // 缺口:原用例只断言 taskId/状态/种类。最小失败输入:带 description 启动 → 以非零码退出。
  it('titles background commands with the agent description, reports the exit code, and keeps the output file after exit', async () => {
    const updates: LocalBackgroundTaskLifecycleUpdate[] = [];
    const executor = makeExecutor({ onTaskUpdate: (u) => updates.push(u) });
    try {
      const started = text(await executor.callTool('Bash', {
        command: 'pnpm test',
        description: '运行单测',
        run_in_background: true,
      }));
      const id = /ID: (bash_[0-9a-f]+)/.exec(started)?.[1]!;
      expect(updates[0]).toMatchObject({ taskId: id, status: 'running', title: '运行单测', command: 'pnpm test' });
      expect(updates[0]!.summary).toBeUndefined();
      expect(executor.listActiveBackgroundTasks()[0]).toMatchObject({ taskId: id, title: '运行单测' });
      const outputFile = executor.findBackgroundTaskOutputFile(id);
      expect(outputFile).toMatch(new RegExp(`${id}\\.output$`));

      children[0]!.emit('exit', 2, null);
      expect(updates.at(-1)).toMatchObject({ taskId: id, status: 'failed', summary: 'Exit code 2' });
      expect(executor.listActiveBackgroundTasks()).toEqual([]);
      expect(executor.findBackgroundTaskOutputFile(id)).toBe(outputFile);
      expect(executor.findBackgroundTaskOutputFile('bash_missing')).toBeUndefined();
    } finally {
      await executor.close();
    }
  });

  it('times out hung work background commands with timed_out wakeup while sparing service commands', async () => {
    vi.useFakeTimers();
    const exits: Array<{ event: BackgroundJobExitEvent; epoch: number }> = [];
    const observed: string[] = [];
    const work: number[] = [];
    const taskUpdates: Array<[string, LocalBackgroundTaskLifecycleUpdate['status'], 'work' | 'service']> = [];
    const executor = makeExecutor({
      backgroundWorkTimeoutMs: 5_000,
      epoch: () => 2,
      onExit: (event, startedEpoch) => exits.push({ event, epoch: startedEpoch }),
      onObserved: (id) => observed.push(id),
      onWork: (count) => work.push(count),
      onTaskUpdate: (u) => taskUpdates.push([u.taskId, u.status, u.backgroundCommandKind]),
    });

    try {
      // 普通版与精简版工具说明均应同步后台工作超时规则（60m 默认、最高 2h、常驻不超时）。
      const fullBash = executor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(fullBash?.description).toContain('60 minutes');
      expect(fullBash?.description).toContain('7200000');
      const compactExecutor = makeExecutor({ compactToolCatalog: true });
      const compactBash = compactExecutor.toolDefinitions().find((tool) => tool.name === 'Bash');
      expect(compactBash?.description).toContain('bg work 60m, max 2h');
      await compactExecutor.close();

      // 传入低于默认阈值的 timeout（如模型习惯带入前台上限）不得把工作类后台命令提前杀掉。
      const workStarted = text(await executor.callTool('Bash', {
        command: 'pnpm --filter @cindy/desktop typecheck',
        run_in_background: true,
        timeout: 1_000,
      }));
      const workId = /ID: (bash_[0-9a-f]+)/.exec(workStarted)?.[1]!;
      const serviceStarted = text(await executor.callTool('Bash', {
        command: 'pnpm dev',
        run_in_background: true,
      }));
      const serviceId = /ID: (bash_[0-9a-f]+)/.exec(serviceStarted)?.[1]!;

      expect(executor.listActiveBackgroundTasks().map((t) => [t.taskId, t.backgroundCommandKind])).toEqual([
        [workId, 'work'],
        [serviceId, 'service'],
      ]);
      expect(work).toEqual([1]);
      expect(taskUpdates).toEqual([
        [workId, 'running', 'work'],
        [serviceId, 'running', 'service'],
      ]);

      // 超过 1_000ms 但未到 5_000ms：仍正常运行，不误杀。
      await vi.advanceTimersByTimeAsync(2_000);
      expect(exits).toEqual([]);

      // 刚过 5_000ms 进入终止宽限期（child 尚未 exit/fallback）：BashOutput 仍报 running，不提前暴露未记账的 timed_out。
      await vi.advanceTimersByTimeAsync(3_100);
      expect(text(await executor.callTool('BashOutput', { bash_id: workId }))).toContain('<status>running</status>');
      expect(observed).not.toContain(workId);

      // 超过 5_000ms + 2_500ms fallback：即使子进程拒绝发 exit 也强制收尾、唤醒、推送 failed 终态并清零后台工作计数。
      await vi.advanceTimersByTimeAsync(2_600);
      expect(exits).toEqual([{
        event: { id: workId, exitCode: null, errored: false, timedOut: true },
        epoch: 2,
      }]);
      expect(work).toEqual([1, 0]);
      expect(taskUpdates).toContainEqual([workId, 'failed', 'work']);
      expect(formatBackgroundJobContinuationMessage([exits[0]!.event])).toContain(
        `Background command ${workId} timed out.`,
      );
      expect(formatBackgroundJobContinuationMessage([
        exits[0]!.event,
        { id: 'bash_ok', exitCode: 0, errored: false },
      ])).toContain(`- ${workId} (timed out)`);

      const out = text(await executor.callTool('BashOutput', { bash_id: workId }));
      expect(out).toContain('<status>timed_out</status>');
      expect(out).toContain('Background command timed out after 5s');
      expect(observed).toContain(workId);

      // 常驻服务（pnpm dev）不受工作超时影响，仍存活且可通过 stopBackgroundTask 精确终止并推送 stopped 终态。
      expect(executor.listActiveBackgroundTasks().map((t) => t.taskId)).toEqual([serviceId]);
      expect(executor.stopBackgroundTask('bash_missing')).toBe(false);
      expect(executor.stopBackgroundTask(serviceId)).toBe(true);
      expect(executor.listActiveBackgroundTasks()).toEqual([]);
      expect(taskUpdates).toContainEqual([serviceId, 'stopped', 'service']);

      // 超时兜底 finalize 后底层子进程仍未真正 exit 时，close() 仍须对其补发终止（不遗留孤儿进程）。
      Object.defineProperty(children[0]!, 'pid', { value: 999_999, configurable: true });
      const spawnMock = vi.mocked(spawn);
      const killsBeforeClose = spawnMock.mock.calls.filter(([cmd]) => cmd === 'taskkill').length;
      const processKillSpy = process.platform !== 'win32'
        ? vi.spyOn(process, 'kill').mockImplementation(() => true)
        : undefined;
      await executor.close();
      if (process.platform === 'win32') {
        const killsAfterClose = spawnMock.mock.calls.filter(([cmd]) => cmd === 'taskkill').length;
        expect(killsAfterClose).toBeGreaterThan(killsBeforeClose);
      } else {
        expect(processKillSpy).toHaveBeenCalledWith(-999_999, 'SIGTERM');
      }
    } finally {
      await executor.close();
    }
  });

  it('builds reconnect notice only for current-epoch running or unobserved local jobs without leaking commands', async () => {
    let epoch = 1;
    const executor = makeExecutor({
      epoch: () => epoch,
      onExit: () => undefined,
    });
    try {
      expect(formatReconnectLocalBackgroundJobsNote(executor.listLocalBackgroundJobsForReconnectNotice())).toBeUndefined();

      const oldText = text(await executor.callTool('Bash', { command: 'echo secret-old', run_in_background: true }));
      const oldId = /ID: (bash_[0-9a-f]+)/.exec(oldText)?.[1]!;
      epoch += 1; // 模拟停止回合后进入新代次：旧代次作业不再写入重连提示。

      const runningText = text(await executor.callTool('Bash', { command: 'pnpm test --secret-token', run_in_background: true }));
      const runningId = /ID: (bash_[0-9a-f]+)/.exec(runningText)?.[1]!;
      const doneText = text(await executor.callTool('Bash', { command: 'echo done-secret', run_in_background: true }));
      const doneId = /ID: (bash_[0-9a-f]+)/.exec(doneText)?.[1]!;
      children[2]!.emit('exit', 0, null);

      const summary = executor.listLocalBackgroundJobsForReconnectNotice();
      expect(summary).toEqual([
        { id: runningId, status: 'running', exitCode: null },
        { id: doneId, status: 'completed', exitCode: 0 },
      ]);
      const note = formatReconnectLocalBackgroundJobsNote(summary)!;
      expect(note).toContain(`${runningId} (running)`);
      expect(note).toContain(`${doneId} (completed, exit code 0)`);
      expect(note).not.toContain(oldId);
      expect(note).not.toContain('secret');

      // BashOutput 观察完成态后，不再出现在重连提示中。
      await executor.callTool('BashOutput', { bash_id: doneId });
      expect(executor.listLocalBackgroundJobsForReconnectNotice()).toEqual([
        { id: runningId, status: 'running', exitCode: null },
      ]);
    } finally {
      await executor.close();
    }
  });
});
