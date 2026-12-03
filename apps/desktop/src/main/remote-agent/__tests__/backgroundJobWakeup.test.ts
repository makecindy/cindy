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
 *   带上这批命令）、会话排队快照尚未恢复（先恢复再判断）各一格。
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
import { RemoteExecutor } from '../executor/executor';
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
    /** 会话的排队快照尚未恢复：恢复前 canStartNow 为假，只有 prepare 能完成恢复。 */
    unrestored?: boolean;
  }) {
    vi.useFakeTimers();
    const state = { ready: false };
    const sent: string[] = [];
    let rejectionsLeft = opts?.rejectSends ?? 0;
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
    beforeWorktreeAccess?: () => Promise<void>;
  }) {
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const gate = new ExecutorGate(workspace, 'full');
    return new RemoteExecutor({
      workspace,
      gate,
      rgPath: 'rg',
      tempDir: path.join(root, `tmp-${Math.random().toString(16).slice(2)}`),
      ...(hooks.epoch ? { backgroundNotificationEpoch: hooks.epoch } : {}),
      ...(hooks.onExit ? { onBackgroundJobExit: hooks.onExit } : {}),
      ...(hooks.onObserved ? { onBackgroundJobObserved: hooks.onObserved } : {}),
      ...(hooks.onWork ? { onBackgroundWorkChanged: hooks.onWork } : {}),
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
});
