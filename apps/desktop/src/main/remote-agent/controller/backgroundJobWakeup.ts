/**
 * 远程执行器（`cindy_exec`）后台命令完成自动唤醒协调器（控制端）。
 *
 * 远程 / 共享引擎（ACP 插件引擎、远程 Claude Code 等）的 `Bash(run_in_background: true)`
 * 跑在本机控制端的 `ShellSession` 里，外部引擎本身收不到进程退出事件。本模块在「工作类」
 * 后台命令自然退出后，按短防抖窗口合并并通过会话输入协调器投递一条隐藏续跑消息，让模型
 * 无需每轮手动轮询或设 `schedule` 定时器即可自动续跑。
 *
 * 边界保护：
 *  - 已通过 `BashOutput` 读到完成态、或被 `KillShell` 杀掉的作业不再唤醒，并撤回尚未派发的排队续跑；
 *  - 用户点击停止（`abort`）后递增代次，停止前启动的作业后续退出不再唤醒，停止后新启动的作业照常生效；
 *  - 会话关闭（`dispose`）立即撤销防抖定时器、撤回排队续跑，并通过同步栅栏阻止在途入队；
 *  - 续跑正文只携带 `bash_id` 与退出码（不含未信任的 stdout/stderr 或本机路径），由模型再调 `BashOutput` 读取。
 */

import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { runTaskActionRequest } from '../../maker-ipc/taskActionAuthorization.js';

export interface BackgroundJobExitEvent {
  id: string;
  exitCode: number | null;
  errored: boolean;
  /** 工作类后台命令超过运行上限被执行器自动终止时为 true。 */
  timedOut?: boolean;
}

export interface RemoteExecBackgroundContinuation {
  /** 通过会话输入队列派发一条隐藏续跑消息（空闲时自动拉起下一轮，忙时排队）。 */
  dispatch(input: {
    sessionId: string;
    clientId: string;
    message: string;
    /** 入队前同步复核：若已被读取、用户停止或会话关闭则抛错中止入队。 */
    assertDispatchCurrent?: () => void;
  }): Promise<{ ok: boolean; queuedMessageId?: string }>;
  /** 撤回仍在队列中尚未派发的续跑消息；成功撤回返回 true。 */
  cancelQueued?(sessionId: string, clientId: string): boolean;
}

export interface RemoteExecBackgroundNotifierOptions {
  sessionId: string;
  continuation: RemoteExecBackgroundContinuation;
  newId: () => string;
  /** 多个并行后台作业同时退出时的合并防抖窗口（毫秒）。 */
  coalesceMs?: number;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export const DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS = 1_000;

class BackgroundContinuationSupersededError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'BackgroundContinuationSupersededError';
  }
}

interface TrackedBatch {
  clientId: string;
  generation: number;
  /** 本批次尚未被 `BashOutput`/`KillShell` 观察到的已完成作业（按完成先后保序）。 */
  jobs: Map<string, BackgroundJobExitEvent>;
  cancelled: boolean;
  enqueued: boolean;
}

function formatExitStatus(job: BackgroundJobExitEvent): string {
  if (job.timedOut) return 'timed out';
  if (job.errored) return 'failed to run';
  return job.exitCode !== null ? `exit code ${job.exitCode}` : 'status unknown';
}

export function formatBackgroundJobContinuationMessage(jobs: readonly BackgroundJobExitEvent[]): string {
  if (jobs.length === 1) {
    const job = jobs[0]!;
    if (job.timedOut) {
      return `Background command ${job.id} timed out. Call BashOutput with bash_id="${job.id}" to read the partial output and continue the task.`;
    }
    const verb = job.errored ? 'failed to start' : job.exitCode !== null ? 'completed' : 'exited';
    const detail = job.errored
      ? ''
      : ` (${formatExitStatus(job)})`;
    return `Background command ${job.id} ${verb}${detail}. Call BashOutput with bash_id="${job.id}" to read the remaining output and continue the task.`;
  }
  const lines = jobs.map((job) => `- ${job.id} (${formatExitStatus(job)})`);
  return [
    'Background commands completed:',
    ...lines,
    'Call BashOutput for each bash_id to read the remaining output and continue the task.',
  ].join('\n');
}

export class RemoteExecBackgroundNotifier {
  private readonly coalesceMs: number;
  private readonly pending = new Map<string, BackgroundJobExitEvent>();
  private readonly trackedBatches = new Map<string, TrackedBatch>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortGeneration = 0;
  private disposed = false;

  constructor(private readonly opts: RemoteExecBackgroundNotifierOptions) {
    this.coalesceMs = Math.max(0, Math.floor(opts.coalesceMs ?? DEFAULT_BACKGROUND_WAKEUP_COALESCE_MS));
  }

  /** 当前停止代次；后台命令启动时快照该值，用于隔离用户点「停止」之前启动的作业。 */
  currentEpoch(): number {
    return this.abortGeneration;
  }

  /** 工作类后台命令自然退出时触发。 */
  onJobExited(event: BackgroundJobExitEvent, startedEpoch: number): void {
    if (this.disposed || startedEpoch !== this.abortGeneration) return;
    this.pending.set(event.id, event);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.coalesceMs);
      this.timer.unref?.();
    }
  }

  /** 模型已通过 `BashOutput` 读到完成态，或通过 `KillShell` 结束作业时调用。 */
  onJobObserved(jobId: string): void {
    this.pending.delete(jobId);
    if (this.pending.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const [key, batch] of this.trackedBatches) {
      if (!batch.jobs.delete(jobId)) continue;
      if (batch.jobs.size === 0) {
        batch.cancelled = true;
        if (batch.enqueued) {
          this.safeCancelQueued(batch.clientId);
        }
        this.trackedBatches.delete(key);
      }
    }
  }

  /** 用户主动停止当前回合：作废之前启动的所有后台作业通知，之后新启动的作业仍正常生效。 */
  onAbort(): void {
    this.abortGeneration += 1;
    this.clearPendingAndQueued();
  }

  /** 会话句柄释放：停止所有待发与排队中的续跑通知。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortGeneration += 1;
    this.clearPendingAndQueued();
  }

  private clearPendingAndQueued(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
    for (const batch of this.trackedBatches.values()) {
      batch.cancelled = true;
      if (batch.enqueued) {
        this.safeCancelQueued(batch.clientId);
      }
    }
    this.trackedBatches.clear();
  }

  private safeCancelQueued(clientId: string): boolean {
    try {
      return this.opts.continuation.cancelQueued?.(this.opts.sessionId, clientId) === true;
    } catch (error) {
      this.opts.log?.debug?.('remote-exec background continuation cancel failed', {
        sessionId: this.opts.sessionId,
        clientId,
        error: String(error),
      });
      return false;
    }
  }

  private isBatchSuperseded(batch: TrackedBatch): boolean {
    return this.disposed
      || batch.generation !== this.abortGeneration
      || batch.cancelled
      || batch.jobs.size === 0;
  }

  private flush(): void {
    if (this.disposed || this.pending.size === 0) return;
    const newJobs = [...this.pending.values()];
    this.pending.clear();
    const generation = this.abortGeneration;

    // 合并仍在队列中尚未派发的同代批次：撤回旧排队消息并将其未读作业并入本批，
    // 既避免长时间忙碌时堆积多条排队续跑，也保证无论累计多少批都不会丢失撤回能力。
    // 若 cancelQueued 返回 false，说明该旧批次已被队列消费，直接清理跟踪记录不重复重发。
    const mergedJobs = new Map<string, BackgroundJobExitEvent>();
    if (this.opts.continuation.cancelQueued) {
      for (const [key, existing] of [...this.trackedBatches.entries()]) {
        if (!existing.enqueued || existing.cancelled || existing.generation !== generation) continue;
        const removed = this.safeCancelQueued(existing.clientId);
        existing.cancelled = true;
        this.trackedBatches.delete(key);
        if (removed) {
          for (const [id, event] of existing.jobs) {
            mergedJobs.set(id, event);
          }
        }
      }
    }
    for (const job of newJobs) {
      mergedJobs.set(job.id, job);
    }

    const jobs = [...mergedJobs.values()];
    const clientId = `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}${this.opts.newId()}`;
    const batch: TrackedBatch = {
      clientId,
      generation,
      jobs: mergedJobs,
      cancelled: false,
      enqueued: false,
    };
    this.trackedBatches.set(clientId, batch);

    const message = formatBackgroundJobContinuationMessage(jobs);
    // 后台命令自然退出属于宿主自发续跑，不继承子进程/定时器偶然带入的任务动作授权上下文。
    void Promise.resolve()
      .then(() => runTaskActionRequest(() => this.opts.continuation.dispatch({
        sessionId: this.opts.sessionId,
        clientId,
        message,
        assertDispatchCurrent: () => {
          if (this.isBatchSuperseded(batch)) {
            throw new BackgroundContinuationSupersededError('Background job continuation superseded before enqueue');
          }
        },
      })))
      .then((result) => {
        if (!result.ok) {
          this.trackedBatches.delete(clientId);
          this.opts.log?.debug?.('remote-exec background continuation not accepted', {
            sessionId: this.opts.sessionId,
            clientId,
          });
          return;
        }
        const effectiveClientId = result.queuedMessageId ?? clientId;
        batch.clientId = effectiveClientId;
        batch.enqueued = true;
        if (this.isBatchSuperseded(batch)) {
          this.safeCancelQueued(effectiveClientId);
          this.trackedBatches.delete(clientId);
        } else if (!this.opts.continuation.cancelQueued) {
          this.trackedBatches.delete(clientId);
        }
      })
      .catch((error) => {
        this.trackedBatches.delete(clientId);
        if (error instanceof BackgroundContinuationSupersededError) return;
        this.opts.log?.warn('remote-exec background continuation dispatch failed', {
          sessionId: this.opts.sessionId,
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}
