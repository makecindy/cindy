import {
  NETWORK_RECOVERY_EVENT_DEBOUNCE_MS,
  NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  NETWORK_RECOVERY_STAGGER_MAX_MS,
  NETWORK_RECOVERY_STAGGER_STEP_MS,
} from './networkRecoveryAutoResume.js';

export const STARTUP_WORKER_PROVIDER_MAX_WAIT_MS = 120_000;
const RUNNING_SCHEDULE_RETRY_MS = 15_000;
const RUNNING_SCHEDULE_MAX_RETRIES = 8;
export type StartupInterruptedEligibility = boolean | 'provider-unreachable';
export type StartupInterruptedResumeResult = StartupInterruptedEligibility | 'deferred';

export interface StartupInterruptedAutoResumeSummary {
  mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
  count: number;
}

export interface StartupInterruptedCandidate {
  sessionId: string;
  interruptedAt: number;
}

export interface StartupInterruptedAutoResumeDeps {
  isAutoResumeEnabled(): boolean;
  listCandidates(): Promise<readonly StartupInterruptedCandidate[]>;
  isEligible(sessionId: string): Promise<boolean | 'worker'>;
  isAutoResumeStopped(sessionId: string): Promise<boolean>;
  probeConnectivity(): Promise<boolean>;
  isStillEligible(sessionId: string): Promise<StartupInterruptedEligibility>;
  resumeSessionNow(sessionId: string, isAttemptCurrent?: () => boolean): Promise<StartupInterruptedResumeResult>;
  retryScheduledRun?(sessionId: string, isAttemptCurrent?: () => boolean): Promise<StartupInterruptedResumeResult>;
  parkForNetworkRecovery(sessionId: string): Promise<boolean>;
  onBatchScheduled?(sessionIds: readonly string[]): void;
  onDispatchSettled?(sessionId: string, continued: boolean): void;
  onNetworkWaiting?(sessionId: string): void;
  onNetworkRestored?(): void;
  now(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class StartupInterruptedAutoResumeRunner {
  private readonly timers = new Map<string, unknown>();
  private readonly stopped = new Set<string>();
  private readonly covering = new Set<string>();
  private readonly waitingWorkers = new Set<string>();
  private readonly pendingWorkers = new Set<string>();
  private readonly deferred = new Set<string>();
  private earlyUserInputs: Set<string> | null = new Set();
  private networkTimer: unknown = null;
  private networkProbePending = false;
  private networkChangedDuringProbe = false;
  private networkProbeStep = 0;
  private networkDeadline = 0;
  private networkConfirmed = false;
  private pendingDispatches = 0;
  private settledWaiters: Array<() => void> = [];
  private cancelled = false;

  constructor(private readonly deps: StartupInterruptedAutoResumeDeps) {}

  cancel(): void {
    this.cancelled = true;
    for (const handle of this.timers.values()) {
      this.deps.clearTimer(handle);
    }
    this.timers.clear();
    this.waitingWorkers.clear();
    this.pendingWorkers.clear();
    this.deferred.clear();
    this.earlyUserInputs = null;
    this.covering.clear();
    this.clearNetworkTimer();
    this.pendingDispatches = 0;
    this.flushSettledWaiters();
  }

  noteUserInput(sessionId: string): boolean {
    this.earlyUserInputs?.add(sessionId);
    if (!this.pendingWorkers.has(sessionId)) return false;
    this.cancelSession(sessionId);
    return true;
  }

  noteWorkerEnqueued(sessionId: string): void {
    this.pendingWorkers.delete(sessionId);
  }

  cancelSession(sessionId: string): void {
    this.pendingWorkers.delete(sessionId);
    this.stopped.add(sessionId);
    this.covering.delete(sessionId);
    if (this.waitingWorkers.delete(sessionId)) {
      if (this.waitingWorkers.size === 0) this.clearNetworkTimer();
      this.deps.onDispatchSettled?.(sessionId, false);
      return;
    }
    if (!this.timers.has(sessionId)) return;
    this.deps.clearTimer(this.timers.get(sessionId));
    this.timers.delete(sessionId);
    this.settle(sessionId, false);
  }

  cancelWaitingWorker(sessionId: string): void {
    if (this.isWaitingForNetwork(sessionId)) this.cancelSession(sessionId);
  }

  isWaitingForNetwork(sessionId: string): boolean {
    return this.waitingWorkers.has(sessionId);
  }

  notifyNetworkChanged(): void {
    if (this.waitingWorkers.size === 0) return;
    if (this.networkProbePending) {
      this.networkChangedDuringProbe = true;
      return;
    }
    this.scheduleNetworkProbe(0);
  }

  isCovering(sessionId: string): boolean {
    return this.covering.has(sessionId);
  }

  whenDispatchesSettled(): Promise<void> {
    if (this.cancelled || this.pendingDispatches === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.settledWaiters.push(resolve);
    });
  }

  private flushSettledWaiters(): void {
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async run(): Promise<StartupInterruptedAutoResumeSummary> {
    try {
      return await this.scheduleStartupContinuations();
    } finally {
      this.earlyUserInputs = null;
      for (const id of this.pendingWorkers) {
        if (!this.covering.has(id)) this.pendingWorkers.delete(id);
      }
    }
  }

  private async scheduleStartupContinuations(): Promise<StartupInterruptedAutoResumeSummary> {
    if (this.cancelled) return { mode: 'none', count: 0 };
    if (!this.deps.isAutoResumeEnabled()) {
      return { mode: 'disabled', count: 0 };
    }

    const rawCandidates = await this.deps.listCandidates();
    if (this.cancelled) return { mode: 'none', count: 0 };
    if (rawCandidates.length === 0) return { mode: 'none', count: 0 };

    const ordered = [...rawCandidates].sort((a, b) => b.interruptedAt - a.interruptedAt);
    const verdicts = await Promise.all(ordered.map(async ({ sessionId }) => {
      const verdict = await this.deps.isEligible(sessionId).catch(() => false);
      return verdict && !(await this.deps.isAutoResumeStopped(sessionId).catch(() => false)) ? verdict : false;
    }));
    if (this.cancelled) return { mode: 'none', count: 0 };
    const candidates = ordered.filter(({ sessionId }, index) => {
      if (verdicts[index] !== 'worker') return verdicts[index] === true;
      if (this.earlyUserInputs?.has(sessionId) || this.stopped.has(sessionId)) return false;
      this.pendingWorkers.add(sessionId);
      return true;
    }).map(({ sessionId }) => sessionId);
    this.earlyUserInputs = null;
    if (candidates.length === 0) {
      return { mode: 'none', count: 0 };
    }

    const online = await this.deps.probeConnectivity().catch(() => false);
    const eligible = candidates.filter(id => !this.stopped.has(id));
    if (this.cancelled || !eligible.length) return { mode: 'none', count: 0 };

    if (online) {
      this.confirmNetwork();
      const reachable = await Promise.all(eligible.map(async id =>
        !this.pendingWorkers.has(id) || this.deps.isStillEligible(id).catch(() => false)));
      if (this.cancelled) return { mode: 'none', count: 0 };
      const batch = eligible.filter((id, index) => reachable[index] === true && !this.stopped.has(id));
      const waiting = eligible.filter((id, index) => reachable[index] === 'provider-unreachable'
        && this.canWaitForProvider(id));
      if (batch.length === 0 && waiting.length === 0) return { mode: 'none', count: 0 };
      this.deps.onBatchScheduled?.([...batch, ...waiting]);
      for (const id of waiting) this.waitForProvider(id);
      if (batch.length === 0) return { mode: 'waiting-network', count: waiting.length };
      this.scheduleDispatches(batch);
      this.deps.log('startup interrupted auto-resume scheduled (online)', { count: batch.length });
      return { mode: 'resumed', count: batch.length };
    }

    const waiting = eligible.filter(id => this.pendingWorkers.has(id));
    if (waiting.length > 0) {
      this.networkDeadline = this.deps.now() + NETWORK_RECOVERY_MAX_WAIT_MS;
      for (const id of waiting) {
        this.waitingWorkers.add(id);
        this.covering.add(id);
      }
      this.deps.onBatchScheduled?.(waiting);
      for (const id of waiting) this.deps.onNetworkWaiting?.(id);
      this.scheduleNetworkProbe(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    }

    let parked = 0;
    for (const sessionId of eligible) {
      if (this.cancelled) break;
      if (waiting.includes(sessionId) || this.stopped.has(sessionId)) continue;
      const ok = await this.deps.parkForNetworkRecovery(sessionId).catch((error) => {
        this.deps.log('startup interrupted auto-resume park failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
      if (ok && !this.cancelled && !this.stopped.has(sessionId)) {
        parked += 1;
        this.covering.add(sessionId);
      }
    }
    const waitingWorkers = waiting.filter(id => this.covering.has(id)).length;
    this.deps.log('startup interrupted auto-resume parked for network recovery (offline)', {
      eligible: eligible.length,
      parked,
      waitingWorkers,
    });
    const count = parked + waitingWorkers;
    return count > 0 ? { mode: 'waiting-network', count } : { mode: 'none', count: 0 };
  }

  private clearNetworkTimer(): void {
    if (this.networkTimer === null) return;
    this.deps.clearTimer(this.networkTimer);
    this.networkTimer = null;
  }

  private scheduleNetworkProbe(delay: number): void {
    this.clearNetworkTimer();
    const checkIn = this.networkConfirmed ? NETWORK_RECOVERY_EVENT_DEBOUNCE_MS : Infinity;
    const probeAt = this.deps.now() + delay;
    this.networkTimer = this.deps.setTimer(() => {
      this.networkTimer = null;
      if (this.releaseExpiredOrDisabledWorkers()) return;
      const remaining = probeAt - this.deps.now();
      if (remaining > 0) {
        this.scheduleNetworkProbe(remaining);
        return;
      }
      void this.probeWaitingWorkers();
    }, Math.max(0, Math.min(delay, checkIn, this.networkDeadline - this.deps.now())));
  }

  private releaseExpiredOrDisabledWorkers(): boolean {
    if (this.deps.now() < this.networkDeadline && this.deps.isAutoResumeEnabled()) return false;
    for (const id of this.waitingWorkers) this.cancelSession(id);
    return true;
  }

  private confirmNetwork(): void {
    this.networkConfirmed = true;
    this.networkDeadline = this.deps.now() + STARTUP_WORKER_PROVIDER_MAX_WAIT_MS;
    this.networkProbeStep = 0;
  }

  private canWaitForProvider(sessionId: string): boolean {
    return this.networkConfirmed && !this.cancelled && !this.stopped.has(sessionId)
      && this.deps.now() < this.networkDeadline && this.deps.isAutoResumeEnabled();
  }

  private waitForProvider(sessionId: string): boolean {
    if (!this.canWaitForProvider(sessionId)) return false;
    this.waitingWorkers.add(sessionId);
    this.covering.add(sessionId);
    this.deps.onNetworkWaiting?.(sessionId);
    if (this.networkTimer === null) this.scheduleNetworkProbe(this.networkProbePending
      ? this.networkDeadline - this.deps.now() : NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    return true;
  }

  private async probeWaitingWorkers(): Promise<void> {
    if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
    if (this.networkProbePending) return;
    this.networkProbePending = true;
    try {
      if (this.networkConfirmed) {
        this.scheduleNetworkProbe(this.networkDeadline - this.deps.now());
        await this.retryWaitingProviders();
      } else if (await this.deps.probeConnectivity().catch(() => false)) {
        if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
        this.confirmNetwork();
        const workers = [...this.waitingWorkers];
        this.waitingWorkers.clear();
        this.deps.onNetworkRestored?.();
        this.scheduleDispatches(workers, () => this.deps.isAutoResumeEnabled());
      }
    } finally {
      this.networkProbePending = false;
    }
    if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
    const delay = this.networkChangedDuringProbe ? NETWORK_RECOVERY_EVENT_DEBOUNCE_MS
      : NETWORK_RECOVERY_PROBE_BACKOFF_MS[this.networkProbeStep]!;
    this.networkChangedDuringProbe = false;
    this.networkProbeStep = Math.min(this.networkProbeStep + 1, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1);
    this.scheduleNetworkProbe(delay);
  }

  private async retryWaitingProviders(): Promise<void> {
    this.deps.onNetworkRestored?.();
    const workers = [...this.waitingWorkers];
    const verdicts = await Promise.all(workers.map(id => this.deps.isStillEligible(id).catch(() => false)));
    if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
    const ready: string[] = [];
    for (const [index, id] of workers.entries()) {
      if (!this.waitingWorkers.has(id) || verdicts[index] === 'provider-unreachable') continue;
      if (verdicts[index] === true) {
        this.waitingWorkers.delete(id);
        ready.push(id);
      } else {
        this.cancelSession(id);
      }
    }
    if (this.waitingWorkers.size === 0) this.clearNetworkTimer();
    this.scheduleDispatches(ready, () => this.deps.isAutoResumeEnabled());
  }

  private scheduleDispatches(sessionIds: readonly string[], isAttemptCurrent?: () => boolean): void {
    this.pendingDispatches += sessionIds.length;
    sessionIds.forEach((sessionId, index) => {
      if (this.stopped.has(sessionId)) { this.settle(sessionId, false); return; }
      this.covering.add(sessionId);
      const delayMs = Math.min(index * NETWORK_RECOVERY_STAGGER_STEP_MS, NETWORK_RECOVERY_STAGGER_MAX_MS);
      const handle = this.deps.setTimer(() => {
        if (!this.timers.delete(sessionId)) return;
        void this.dispatchStaggeredResume(sessionId, isAttemptCurrent);
      }, delayMs);
      this.timers.set(sessionId, handle);
    });
  }

  private async dispatchStaggeredResume(
    sessionId: string,
    isAttemptCurrent?: () => boolean,
    retries = 0,
  ): Promise<void> {
    let result: StartupInterruptedResumeResult = false;
    let waiting = false;
    try {
      const canDispatch = () => !this.cancelled && !this.stopped.has(sessionId)
        && (isAttemptCurrent?.() ?? true)
        && (retries === 0 || this.deps.isAutoResumeEnabled());
      if (!canDispatch()) return;
      const eligible = await this.deps.isStillEligible(sessionId);
      if (!canDispatch()) return;
      if (eligible !== true) {
        waiting = retries === 0 && eligible === 'provider-unreachable' && this.waitForProvider(sessionId);
        return;
      }
      if (retries > 0) {
        result = isAttemptCurrent
          ? await this.deps.retryScheduledRun!(sessionId, isAttemptCurrent)
          : await this.deps.retryScheduledRun!(sessionId);
      } else {
        result = isAttemptCurrent
          ? await this.deps.resumeSessionNow(sessionId, isAttemptCurrent)
          : await this.deps.resumeSessionNow(sessionId);
      }
      waiting = retries === 0 && result === 'provider-unreachable' && this.waitForProvider(sessionId);
    } catch (error) {
      this.deps.log('startup interrupted auto-resume dispatch failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (result === 'deferred' && this.deps.retryScheduledRun && retries < RUNNING_SCHEDULE_MAX_RETRIES
        && !this.cancelled && !this.stopped.has(sessionId)
        && (isAttemptCurrent?.() ?? true) && this.deps.isAutoResumeEnabled()) {
        if (!this.deferred.has(sessionId)) {
          this.deferred.add(sessionId);
          this.finishDispatch();
        }
        this.timers.set(sessionId, this.deps.setTimer(() => {
          if (this.timers.delete(sessionId)) {
            void this.dispatchStaggeredResume(sessionId, isAttemptCurrent, retries + 1);
          }
        }, RUNNING_SCHEDULE_RETRY_MS));
        return;
      }
      this.settle(sessionId, result === true && !this.stopped.has(sessionId), waiting);
    }
  }

  private settle(sessionId: string, continued: boolean, waiting = false): void {
    if (!continued && !waiting) this.covering.delete(sessionId);
    if (this.cancelled) return;
    if (!waiting) {
      this.pendingWorkers.delete(sessionId);
      this.deps.onDispatchSettled?.(sessionId, continued);
    }
    if (!this.deferred.delete(sessionId)) this.finishDispatch();
  }

  private finishDispatch(): void {
    if (--this.pendingDispatches === 0) this.flushSettledWaiters();
  }
}
