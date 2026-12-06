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
 *  - 会话这一轮还在跑、或已有别的输入在排队时，宿主侧的 `BackgroundWakeDeferral` 先暂存续跑，等能立刻开始
 *    新一轮时再投递：续跑是给模型的隐藏信号，不在排队区停成一行用户能取消、移动的「系统指令」。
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

export interface RemoteExecBackgroundDispatchInput {
  sessionId: string;
  clientId: string;
  message: string;
  /** 入队前同步复核：若已被读取、用户停止或会话关闭则抛错中止入队。 */
  assertDispatchCurrent?: () => void;
}

export interface RemoteExecBackgroundContinuation {
  /**
   * 派发一条隐藏续跑消息：会话能立刻开始新一轮时直接拉起，否则由宿主暂存到这一轮结束
   * （见 `BackgroundWakeDeferral`）。返回的 `queuedMessageId` 用于之后撤回。
   */
  dispatch(input: RemoteExecBackgroundDispatchInput): Promise<{ ok: boolean; queuedMessageId?: string }>;
  /** 撤回尚未派发（暂存中或仍在队列里）的续跑消息；成功撤回返回 true。 */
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

/** 派发时可能把输入放回排队区的宿主闸门；各项直接取自生产判定，不在这里另写一份。 */
export interface BackgroundWakeGates {
  /** 输入协调器：现在入队会被同步派发（`AgentInputCoordinator.canDispatchImmediately`）。 */
  canDispatchImmediately(sessionId: string): boolean;
  /**
   * 已保存的路由／模型选择应用时要求的空闲（register 的 `isSessionIdleForRouteApply`：没有进行中的回合、
   * 智能体自己的原生后台任务和待答交互）。不满足时派发抛 `BotRouteWaitingForIdleError`，输入被放回排队区。
   */
  isIdleForRouteApply(sessionId: string): boolean;
  /** 智能体即将启动的原生唤醒数：新一轮马上开始，伙伴能力刷新也会因此延后派发。 */
  pendingNativeWakes(sessionId: string): number;
}

/**
 * 后台续跑现在能不能投递：入队会被同步派发，而且派发时不会被路由切换等待或伙伴能力刷新放回排队区。
 * 这些闸门只看智能体自己的回合、原生后台任务（只列仍在运行的）与待答交互；cindy_exec 后台命令跑在
 * 本机执行器里，不在原生任务表中，所以不会出现「等续跑叫模型读完结果才空闲」的互等。
 */
export function canStartBackgroundWake(sessionId: string, gates: BackgroundWakeGates): boolean {
  return gates.canDispatchImmediately(sessionId)
    && gates.isIdleForRouteApply(sessionId)
    && gates.pendingNativeWakes(sessionId) === 0;
}

/** 宿主侧会话端口：判断能否立刻开始新一轮，并经会话输入队列真正投递。 */
export interface BackgroundWakeSessionPort {
  /**
   * 现在投递会不会立刻开始新一轮、且不被放回排队区（见 `canStartBackgroundWake`）。
   * 只有这时投递，协调器才会同步派发，不在排队区留下一行。
   */
  canStartNow(sessionId: string): boolean;
  /**
   * 判断前的准备：让会话的排队快照恢复完成（`ensureQueueRestored`）。恢复前 `canStartNow` 一律为假，
   * 不先恢复，暂存的续跑会一直等下去。失败时保持未恢复，下次复核再试。
   */
  prepare?(sessionId: string): Promise<void>;
  /** 经会话输入队列投递；`assertDispatchCurrent` 在真正入队前同步调用，抛错即不入队。 */
  send(input: RemoteExecBackgroundDispatchInput): Promise<{ ok: boolean; queuedMessageId?: string }>;
  /** 撤回已交给队列、尚未派发的续跑。 */
  cancelQueued?(sessionId: string, clientId: string): boolean;
}

export interface BackgroundWakeDeferralOptions {
  port: BackgroundWakeSessionPort;
  /** 收到「可能空闲」信号后等多久再复核：轮次收尾时空闲标记与队列状态不在同一刻落定。 */
  settleMs?: number;
  log?: RemoteExecBackgroundNotifierOptions['log'];
}

export const DEFAULT_BACKGROUND_WAKE_SETTLE_MS = 150;

class BackgroundWakeNotReadyError extends Error {
  constructor() {
    super('Session cannot start a new turn yet');
    this.name = 'BackgroundWakeNotReadyError';
  }
}

/** 暂存的续跑到点投递被拒（会话暂时不可用等）时，最多连续尝试的次数；之后放弃投递。 */
export const MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS = 3;

interface HeldWake {
  input: RemoteExecBackgroundDispatchInput;
  /** 到点投递已被拒绝的次数。 */
  rejections: number;
}

/**
 * 后台命令完成唤醒的宿主侧暂存：只在会话能立刻开始新一轮时才投递。
 *
 * 续跑是给模型的隐藏信号，不是用户输入。2026-12-02 用户反馈：智能体还在跑时命令先跑完，续跑照常入队，
 * 在对话的排队区停成一行「系统指令」，还带着取消、上移、下移；用户只能手动删掉，删掉后模型又收不到提醒。
 * 现在这种时候先暂存，等这一轮收尾（`onSessionMaybeIdle`）、队列也空了再投递；此时协调器同步派发，
 * 排队区不出现这一行。在此之前模型已用 `BashOutput`／`KillShell` 读到结果，或用户点了停止、会话关闭，
 * 通知器会撤回（`cancelQueued`），暂存项直接丢弃，什么都不发。每个会话一次只投递一条，其余等下一次空闲。
 *
 * 通知器在暂存或投递时就把这一批记成「已入队」。投递被拒或途中出错（例如远程会话正在重连）时放回暂存，下次空闲再试；
 * 连续被拒 `MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS` 次后放弃投递，但仍认这一批的撤回：之后再有命令跑完，
 * 通知器撤回它并把其中的命令并进新的一批，不会让这批完成通知无声消失。
 */
export class BackgroundWakeDeferral implements RemoteExecBackgroundContinuation {
  private readonly settleMs: number;
  private readonly held = new Map<string, Map<string, HeldWake>>();
  /** 多次投递被拒、已放弃投递的批次：只为让通知器能撤回、合并它们。 */
  private readonly abandoned = new Map<string, Set<string>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delivering = new Set<string>();

  constructor(private readonly opts: BackgroundWakeDeferralOptions) {
    this.settleMs = Math.max(0, Math.floor(opts.settleMs ?? DEFAULT_BACKGROUND_WAKE_SETTLE_MS));
  }

  async dispatch(input: RemoteExecBackgroundDispatchInput): Promise<{ ok: boolean; queuedMessageId?: string }> {
    const wake: HeldWake = { input, rejections: 0 };
    await this.prepare(input.sessionId);
    if (this.delivering.has(input.sessionId) || !this.opts.port.canStartNow(input.sessionId)) {
      return this.hold(wake);
    }
    const result = await this.deliver(wake);
    return result.ok ? result : this.keepAfterRejection(wake);
  }

  cancelQueued(sessionId: string, clientId: string): boolean {
    const bucket = this.held.get(sessionId);
    if (bucket?.delete(clientId)) {
      if (bucket.size === 0) this.forgetSession(sessionId);
      return true;
    }
    const abandoned = this.abandoned.get(sessionId);
    if (abandoned?.delete(clientId)) {
      if (abandoned.size === 0) this.abandoned.delete(sessionId);
      return true;
    }
    return this.opts.port.cancelQueued?.(sessionId, clientId) === true;
  }

  /** 会话可能刚变成空闲时调用（队列状态广播、轮次收尾）；该会话没有暂存项时为空操作。 */
  onSessionMaybeIdle(sessionId: string): void {
    if (!this.held.has(sessionId) || this.timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.flush(sessionId).catch((error) => {
        this.opts.log?.warn('remote-exec background wake flush failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.settleMs);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  private async prepare(sessionId: string): Promise<void> {
    try {
      await this.opts.port.prepare?.(sessionId);
    } catch (error) {
      // 恢复失败时 canStartNow 保持为假，续跑留在暂存，下次复核再试。
      this.opts.log?.debug?.('remote-exec background wake prepare failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private hold(wake: HeldWake): { ok: true; queuedMessageId: string } {
    const { sessionId, clientId } = wake.input;
    let bucket = this.held.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.held.set(sessionId, bucket);
    }
    bucket.set(clientId, wake);
    return { ok: true, queuedMessageId: clientId };
  }

  private forgetSession(sessionId: string): void {
    this.held.delete(sessionId);
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  private async flush(sessionId: string): Promise<void> {
    if (this.delivering.has(sessionId) || !this.held.has(sessionId)) return;
    await this.prepare(sessionId);
    if (this.delivering.has(sessionId) || !this.opts.port.canStartNow(sessionId)) return;
    const bucket = this.held.get(sessionId);
    const next = bucket?.values().next().value;
    if (!bucket || !next) return;
    const { clientId } = next.input;
    bucket.delete(clientId);
    if (bucket.size === 0) this.forgetSession(sessionId);
    try {
      const result = await this.deliver(next);
      if (!result.ok) this.keepAfterRejection(next);
    } catch (error) {
      // 通知器的栅栏抛错：已被读取、用户停止或会话关闭，丢弃即可。
      this.opts.log?.debug?.('remote-exec background wake dropped before delivery', {
        sessionId,
        clientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 投递被拒（会话暂时不可用等）：放回暂存等下次空闲；连续被拒到上限后放弃投递，但仍认这一批的撤回。
   * 两种情况都回报「已入队」，让通知器保留这一批，之后能撤回或把其中的命令并进新的一批。
   */
  private keepAfterRejection(wake: HeldWake): { ok: true; queuedMessageId: string } {
    const { sessionId, clientId } = wake.input;
    const rejections = wake.rejections + 1;
    if (rejections < MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS) {
      this.opts.log?.debug?.('remote-exec background wake not accepted; held for the next idle', {
        sessionId,
        clientId,
        rejections,
      });
      return this.hold({ input: wake.input, rejections });
    }
    let abandoned = this.abandoned.get(sessionId);
    if (!abandoned) {
      abandoned = new Set();
      this.abandoned.set(sessionId, abandoned);
    }
    abandoned.add(clientId);
    this.opts.log?.warn('remote-exec background wake abandoned after repeated rejections', {
      sessionId,
      clientId,
      rejections,
    });
    return { ok: true, queuedMessageId: clientId };
  }

  private async deliver(wake: HeldWake): Promise<{ ok: boolean; queuedMessageId?: string }> {
    const { input } = wake;
    const { sessionId } = input;
    let notReady = false;
    let superseded = false;
    this.delivering.add(sessionId);
    try {
      return await this.opts.port.send({
        ...input,
        // 入队前最后一刻再确认一次：期间用户发了消息或新一轮已开始，就放回暂存，不进排队区。
        assertDispatchCurrent: () => {
          try {
            input.assertDispatchCurrent?.();
          } catch (error) {
            superseded = true;
            throw error;
          }
          if (!this.opts.port.canStartNow(sessionId)) {
            notReady = true;
            throw new BackgroundWakeNotReadyError();
          }
        },
      });
    } catch (error) {
      if (notReady) return this.hold(wake);
      // 通知器的栅栏：已被读取、用户停止或会话关闭，交给调用方丢弃。
      if (superseded) throw error;
      // 投递途中出错（会话或宿主暂时故障）：与被拒同样处理，调用方放回暂存或放弃，不让这批完成通知无声消失。
      this.opts.log?.debug?.('remote-exec background wake delivery failed', {
        sessionId,
        clientId: input.clientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false };
    } finally {
      this.delivering.delete(sessionId);
    }
  }
}
