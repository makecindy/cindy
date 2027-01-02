import type { TaskEvent, TaskEventReceipt, TaskEventWithdrawal } from '../../maker-ipc/task-event-inbox.js';
import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { runTaskActionRequest } from '../../maker-ipc/taskActionAuthorization.js';
import type { Session } from '@cindy/maker-core';

export interface BackgroundJobExitEvent {
  id: string;
  exitCode: number | null;
  errored: boolean;
  timedOut?: boolean;
}

export interface BackgroundCommandWait {
  since?: number;
  engine?: string;
  queuedLogged?: boolean;
}

export interface RemoteExecBackgroundDispatchInput extends TaskEvent {
  message: string;
  finishedCommands?: number;
  commandWait?: BackgroundCommandWait;
}

export interface RemoteExecBackgroundContinuation {
  dispatch(input: RemoteExecBackgroundDispatchInput): Promise<TaskEventReceipt>;
  withdrawQueued?(sessionId: string, clientId: string): TaskEventWithdrawal;
}

export interface RemoteExecBackgroundNotifierOptions {
  sessionId: string;
  continuation: RemoteExecBackgroundContinuation;
  newId: () => string;
  coalesceMs?: number;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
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
  jobs: Map<string, BackgroundJobExitEvent>;
  cancelled: boolean;
  enqueued: boolean;
  commandWait: BackgroundCommandWait;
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

  currentEpoch(): number {
    return this.abortGeneration;
  }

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
          this.safeWithdrawQueued(batch.clientId);
        }
        this.trackedBatches.delete(key);
      }
    }
  }

  onAbort(): void {
    this.abortGeneration += 1;
    this.clearPendingAndQueued();
  }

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
        this.safeWithdrawQueued(batch.clientId);
      }
    }
    this.trackedBatches.clear();
  }

  private safeWithdrawQueued(clientId: string): TaskEventWithdrawal {
    try {
      return this.opts.continuation.withdrawQueued?.(this.opts.sessionId, clientId) ?? 'absent';
    } catch (error) {
      this.opts.log?.debug?.('remote-exec background continuation cancel failed', {
        sessionId: this.opts.sessionId,
        clientId,
        error: String(error),
      });
      return 'in-flight';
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

    const mergedJobs = new Map<string, BackgroundJobExitEvent>();
    let commandWait: BackgroundCommandWait = {};
    if (this.opts.continuation.withdrawQueued) {
      for (const [key, existing] of [...this.trackedBatches.entries()]) {
        if (!existing.enqueued || existing.cancelled || existing.generation !== generation) continue;
        const withdrawal = this.safeWithdrawQueued(existing.clientId);
        if (withdrawal === 'in-flight') continue;
        this.trackedBatches.delete(key);
        if (withdrawal === 'withdrawn') {
          existing.cancelled = true;
          if ((existing.commandWait.since ?? Infinity) < (commandWait.since ?? Infinity)) {
            commandWait = existing.commandWait;
          }
          for (const [id, event] of existing.jobs) {
            mergedJobs.set(id, event);
          }
        }
      }
    }
    for (const job of newJobs) {
      mergedJobs.set(job.id, job);
    }

    const clientId = `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}${this.opts.newId()}`;
    const batch: TrackedBatch = {
      clientId,
      generation,
      jobs: mergedJobs,
      cancelled: false,
      enqueued: false,
      commandWait,
    };
    this.trackedBatches.set(clientId, batch);

    void Promise.resolve()
      .then(() => runTaskActionRequest(() => this.opts.continuation.dispatch({
        sessionId: this.opts.sessionId,
        clientId,
        get message() {
          return formatBackgroundJobContinuationMessage([...batch.jobs.values()]);
        },
        get finishedCommands() {
          return batch.jobs.size;
        },
        commandWait,
        isCurrent: () => !this.isBatchSuperseded(batch),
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
          this.safeWithdrawQueued(effectiveClientId);
          this.trackedBatches.delete(clientId);
        } else if (!this.opts.continuation.withdrawQueued) {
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

export interface BackgroundWakeGates {
  canDispatchImmediately(sessionId: string): boolean;
  isIdleForRouteApply(sessionId: string): boolean;
  pendingNativeWakes(sessionId: string): number;
}

export function canStartBackgroundWake(sessionId: string, gates: BackgroundWakeGates): boolean {
  return gates.canDispatchImmediately(sessionId)
    && gates.isIdleForRouteApply(sessionId)
    && gates.pendingNativeWakes(sessionId) === 0;
}

export const DEFAULT_BACKGROUND_WAKE_SETTLE_MS = 150;
export const MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS = 3;

export interface CommandsHoldingWake {
  engine: string;
  running: number;
}

export interface BackgroundWakeCommandGates {
  canDispatchImmediately: boolean;
  hasPendingInteraction: boolean;
}

export function countCommandsHoldingWake(
  session: Pick<Session, 'agentKind' | 'isTurnRunning' | 'listBackgroundTasks' | 'countPendingWakeContinuations'>,
  gates: BackgroundWakeCommandGates,
): CommandsHoldingWake | null {
  if (!gates.canDispatchImmediately || gates.hasPendingInteraction || session.isTurnRunning()
    || session.countPendingWakeContinuations() > 0) {
    return null;
  }
  const tasks = session.listBackgroundTasks();
  if (tasks.length === 0) return null;
  const allLocalCommands = tasks.every((task) => typeof task.taskId === 'string'
    && task.taskId.startsWith('bash_')
    && task.backgroundCommandKind !== undefined);
  if (!allLocalCommands) return null;
  return { engine: session.agentKind, running: tasks.length };
}

export function noteBackgroundWakeWaiting(
  input: RemoteExecBackgroundDispatchInput,
  commandsHoldingWake: () => CommandsHoldingWake | null | undefined,
  log?: { info?(message: string, meta?: Record<string, unknown>): void },
): void {
  try {
    const wait = input.commandWait;
    if (!wait || wait.since !== undefined) return;
    const holding = commandsHoldingWake();
    if (!holding) return;
    wait.since = Date.now();
    wait.engine = holding.engine;
    log?.info?.('remote-exec background wake waits for other commands', {
      engine: holding.engine,
      finishedCommands: input.finishedCommands,
      runningCommands: holding.running,
    });
  } catch {
    return;
  }
}

export function noteBackgroundWakeQueued(
  input: RemoteExecBackgroundDispatchInput,
  log?: { info?(message: string, meta?: Record<string, unknown>): void },
): void {
  try {
    const wait = input.commandWait;
    if (wait?.since === undefined || wait.queuedLogged) return;
    const waitedMs = Date.now() - wait.since;
    wait.queuedLogged = true;
    log?.info?.('remote-exec background wake queued after waiting for other commands', {
      engine: wait.engine,
      finishedCommands: input.finishedCommands,
      waitedMs,
    });
  } catch {
    return;
  }
}
