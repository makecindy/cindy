/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1. `RemoteExecBackgroundNotifier` / `formatBackgroundJobContinuationMessage`：验证工作类后台命令退出后的防抖合并、
 *      隐藏续跑派发、已读去重/撤回、用户停止（`onAbort`）隔离代次及句柄释放（`dispose`）边界；
 *   2. `RemoteExecutor.callTool('Bash' | 'BashOutput' | 'KillShell')` 与 `toolDefinitions()`：验证真实子进程
 *      `work` vs `service` 分类、自然退出回调、主动终止与已读观察回调，以及工具描述中的自动通知提示。
 * - Bug／规则依据：2026-11-30 远程 ACP 会话 `86588a6c` 两次中断事故（`cindy_exec` 后台命令完成后无退出唤醒，模型漏调或幻觉声称调用
 *   `schedule` 即永久停住）；`packages/maker-core/src/agents/claude-code/background-command-kind.ts` 的 `work` vs `service` 契约。
 * - 现有覆盖缺口：`executor.test.ts` 与 `connectionPool.test.ts` 仅验证手动 `BashOutput` 轮询，未覆盖退出自动唤醒、去重撤回与 `abort` 隔离。
 * - 最小失败输入：远程 `Bash(run_in_background: true)` 启动的 `work` 命令自然退出后不触发 `dispatch`，或 `service`/`KillShell`/pre-abort 作业误触发唤醒。
 * - tier：unit（纯状态机用例使用 fake timers；执行器用例复用文件级临时目录与瞬时子进程，单文件总耗时 < 3s）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS,
  formatBackgroundJobContinuationMessage,
  RemoteExecBackgroundNotifier,
  type BackgroundJobExitEvent,
  type RemoteExecBackgroundContinuation,
} from '../controller/backgroundJobWakeup';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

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
});

describe('RemoteExecutor background exit notifications', () => {
  let root: string;
  let project: string;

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
      ...(hooks.beforeWorktreeAccess ? { beforeWorktreeAccess: hooks.beforeWorktreeAccess } : {}),
    });
  }

  it('notifies on work command exit, skips service commands, and suppresses on KillShell / close', async () => {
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

      await vi.waitFor(() => {
        expect(exits).toContainEqual({
          event: { id: workId!, exitCode: 7, errored: false },
          epoch: 3,
        });
      }, { timeout: 5_000 });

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

      await vi.waitFor(async () => {
        const res = text(await executor.callTool('BashOutput', { bash_id: serviceId }));
        expect(res).toContain('<status>completed</status>');
      }, { timeout: 5_000 });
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
      expect(exits.some((item) => item.event.id === killedId)).toBe(false);

      // 4. Closing executor terminates remaining work commands without firing onExit.
      const closedStarted = text(await executor.callTool('Bash', {
        command: 'sleep 30',
        run_in_background: true,
      }));
      const closedId = /ID: (bash_[0-9a-f]+)/.exec(closedStarted)?.[1];
      expect(closedId).toBeTruthy();
      await executor.close();
      expect(exits.some((item) => item.event.id === closedId)).toBe(false);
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

      await vi.waitFor(() => {
        expect(exits).toContainEqual({
          event: { id: jobId!, exitCode: 0, errored: false },
          epoch: 1,
        });
      }, { timeout: 5_000 });
    } finally {
      await executor.close();
    }
  });
});
