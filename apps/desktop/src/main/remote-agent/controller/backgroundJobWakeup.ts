import type { Session } from '@cindy/maker-core';
import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { runTaskActionRequest } from '../../maker-ipc/taskActionAuthorization.js';

export interface BackgroundJobExitEvent {
  id: string;
  exitCode: number | null;
  errored: boolean;
  timedOut?: boolean;
}

export interface RemoteExecBackgroundDispatchInput {
  sessionId: string;
  clientId: string;
  message: string;
  finishedCommands?: number;
  commandWait?: BackgroundCommandWait;
  assertDispatchCurrent?: () => void;
}

export interface BackgroundCommandWait {
  since?: number;
  engine?: string;
  queuedLogged?: boolean;
}

export interface RemoteExecBackgroundContinuation {
  dispatch(input: RemoteExecBackgroundDispatchInput): Promise<{ ok: boolean; queuedMessageId?: string }>;
  cancelQueued?(sessionId: string, clientId: string): boolean;
  isDelivering?(sessionId: string, clientId: string): boolean;
  onSessionMaybeIdle?(sessionId: string): void;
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
  commandWait: BackgroundCommandWait;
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
          this.safeCancelQueued(batch.clientId);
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

    const mergedJobs = new Map<string, BackgroundJobExitEvent>();
    let commandWait: BackgroundCommandWait = {};
    if (this.opts.continuation.cancelQueued) {
      for (const [key, existing] of [...this.trackedBatches.entries()]) {
        if (!existing.enqueued || existing.cancelled || existing.generation !== generation) continue;
        const removed = this.safeCancelQueued(existing.clientId);
        if (!removed && this.opts.continuation.isDelivering?.(this.opts.sessionId, existing.clientId)) continue;
        this.trackedBatches.delete(key);
        if (removed) {
          existing.cancelled = true;
          if ((existing.commandWait.since ?? Infinity) < (commandWait.since ?? Infinity)) commandWait = existing.commandWait;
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
      commandWait,
      cancelled: false,
      enqueued: false,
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

export interface BackgroundWakeGates {
  canDispatchImmediately(sessionId: string): boolean;
  isIdleForRouteApply(sessionId: string): boolean;
  pendingNativeWakes(sessionId: string): number;
  hasUnfinishedTurn(sessionId: string): boolean;
}

export function canStartBackgroundWake(sessionId: string, gates: BackgroundWakeGates): boolean {
  return gates.canDispatchImmediately(sessionId)
    && gates.isIdleForRouteApply(sessionId)
    && gates.pendingNativeWakes(sessionId) === 0
    && !gates.hasUnfinishedTurn(sessionId);
}

export interface CommandsHoldingWake {
  engine: string;
  running: number;
}

export function countCommandsHoldingWake(
  session: Pick<Session, 'agentKind' | 'isTurnRunning' | 'listBackgroundTasks' | 'countPendingWakeContinuations' | 'hasUnfinishedHandleTurn'>,
  gates: { canDispatchImmediately: boolean; hasPendingInteraction: boolean },
): CommandsHoldingWake | null {
  if (!gates.canDispatchImmediately || gates.hasPendingInteraction || session.isTurnRunning()
    || session.countPendingWakeContinuations() > 0 || session.hasUnfinishedHandleTurn()) return null;
  const tasks = session.listBackgroundTasks();
  return tasks.length > 0 && tasks.every((task) => typeof task.taskId === 'string' && task.taskId.startsWith('bash_') && task.backgroundCommandKind !== undefined)
    ? { engine: session.agentKind, running: tasks.length }
    : null;
}

export interface BackgroundWakeSessionPort {
  canStartNow(sessionId: string): boolean;
  commandsHoldingWake?(sessionId: string): CommandsHoldingWake | null;
  prepare?(sessionId: string): Promise<void>;
  send(input: RemoteExecBackgroundDispatchInput): Promise<{ ok: boolean; queuedMessageId?: string }>;
  cancelQueued?(sessionId: string, clientId: string): boolean;
}

export interface BackgroundWakeDeferralOptions {
  port: BackgroundWakeSessionPort;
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

export const MAX_BACKGROUND_WAKE_DELIVERY_ATTEMPTS = 3;

interface HeldWake {
  input: RemoteExecBackgroundDispatchInput;
  rejections: number;
}

export class BackgroundWakeDeferral implements RemoteExecBackgroundContinuation {
  private readonly settleMs: number;
  private readonly held = new Map<string, Map<string, HeldWake>>();
  private readonly abandoned = new Map<string, Set<string>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delivering = new Map<string, string>();
  private readonly signalledWhileDelivering = new Set<string>();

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

  isDelivering(sessionId: string, clientId: string): boolean {
    return this.delivering.get(sessionId) === clientId;
  }

  onSessionMaybeIdle(sessionId: string): void {
    if (this.delivering.has(sessionId)) this.signalledWhileDelivering.add(sessionId);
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
      this.opts.log?.debug?.('remote-exec background wake prepare failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private hold(wake: HeldWake): { ok: true; queuedMessageId: string } {
    wake.input.assertDispatchCurrent?.();
    const { sessionId, clientId } = wake.input;
    let bucket = this.held.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      this.held.set(sessionId, bucket);
    }
    bucket.set(clientId, wake);
    if ((this.delivering.get(sessionId) ?? clientId) === clientId) this.noteCommandWait(wake.input);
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
    if (this.delivering.has(sessionId)) return;
    if (!this.opts.port.canStartNow(sessionId)) {
      for (const wake of this.held.get(sessionId)?.values() ?? []) this.noteCommandWait(wake.input);
      return;
    }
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
      this.opts.log?.debug?.('remote-exec background wake dropped before delivery', {
        sessionId,
        clientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private noteCommandWait(input: RemoteExecBackgroundDispatchInput): void {
    const wait = input.commandWait;
    if (!wait || wait.since !== undefined) return;
    this.runDiagnostic(() => {
      const holding = this.opts.port.commandsHoldingWake?.(input.sessionId);
      if (!holding) return;
      wait.since = Date.now();
      wait.engine = holding.engine;
      this.opts.log?.info?.('remote-exec background wake waits for other commands', {
        engine: holding.engine,
        finishedCommands: input.finishedCommands,
        runningCommands: holding.running,
      });
    });
  }

  private noteQueued(input: RemoteExecBackgroundDispatchInput): void {
    const wait = input.commandWait;
    if (wait?.since === undefined || wait.queuedLogged) return;
    const waitedMs = Date.now() - wait.since;
    wait.queuedLogged = true;
    this.runDiagnostic(() => this.opts.log?.info?.('remote-exec background wake queued after waiting for other commands', {
      engine: wait.engine,
      finishedCommands: input.finishedCommands,
      waitedMs,
    }));
  }

  private runDiagnostic(record: () => void): void {
    try {
      record();
    } catch {
      return;
    }
  }

  private keepAfterRejection(wake: HeldWake): { ok: true; queuedMessageId: string } {
    wake.input.assertDispatchCurrent?.();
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
    input.assertDispatchCurrent?.();
    const { sessionId } = input;
    let notReady = false;
    let superseded = false;
    this.delivering.set(sessionId, input.clientId);
    try {
      const result = await this.opts.port.send({
        sessionId,
        clientId: input.clientId,
        get message() { return input.message; },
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
      if (result.ok) this.noteQueued(input);
      return result;
    } catch (error) {
      if (notReady) {
        const held = this.hold(wake);
        if (this.signalledWhileDelivering.has(sessionId)) this.onSessionMaybeIdle(sessionId);
        return held;
      }
      if (superseded) throw error;
      this.opts.log?.debug?.('remote-exec background wake delivery failed', {
        sessionId,
        clientId: input.clientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false };
    } finally {
      this.delivering.delete(sessionId);
      this.signalledWhileDelivering.delete(sessionId);
    }
  }
}
