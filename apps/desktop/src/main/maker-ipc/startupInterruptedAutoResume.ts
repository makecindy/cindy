import {
  NETWORK_RECOVERY_EVENT_DEBOUNCE_MS,
  NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  NETWORK_RECOVERY_STAGGER_MAX_MS,
  NETWORK_RECOVERY_STAGGER_STEP_MS,
} from './networkRecoveryAutoResume.js';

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
  isStillEligible(sessionId: string): Promise<boolean>;
  resumeSessionNow(sessionId: string, isAttemptCurrent?: () => boolean): Promise<boolean>;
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
  private networkTimer: unknown = null;
  private networkProbePending = false;
  private networkChangedDuringProbe = false;
  private networkProbeStep = 0;
  private networkDeadline = 0;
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
    this.covering.clear();
    this.clearNetworkTimer();
    this.pendingDispatches = 0;
    this.flushSettledWaiters();
  }

  cancelSession(sessionId: string): void {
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
    const candidates = ordered.filter((_, index) => verdicts[index]).map(({ sessionId }) => sessionId);
    const workers = new Set(ordered.filter((_, index) => verdicts[index] === 'worker').map(({ sessionId }) => sessionId));
    if (this.cancelled || candidates.length === 0) {
      return { mode: 'none', count: 0 };
    }

    const online = await this.deps.probeConnectivity().catch(() => false);
    const eligible = candidates.filter(id => !this.stopped.has(id));
    if (this.cancelled || !eligible.length) return { mode: 'none', count: 0 };

    if (online) {
      const reachable = await Promise.all(eligible.map(id =>
        !workers.has(id) || this.deps.isStillEligible(id).catch(() => false)));
      const batch = eligible.filter((id, index) => reachable[index] && !this.stopped.has(id));
      if (this.cancelled || batch.length === 0) return { mode: 'none', count: 0 };
      this.deps.onBatchScheduled?.(batch);
      this.scheduleDispatches(batch);
      this.deps.log('startup interrupted auto-resume scheduled (online)', { count: batch.length });
      return { mode: 'resumed', count: batch.length };
    }

    const waiting = eligible.filter(id => workers.has(id));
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
      if (workers.has(sessionId) || this.stopped.has(sessionId)) continue;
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
    this.networkTimer = this.deps.setTimer(() => {
      this.networkTimer = null;
      void this.probeWaitingWorkers();
    }, Math.max(0, Math.min(delay, this.networkDeadline - this.deps.now())));
  }

  private releaseExpiredOrDisabledWorkers(): boolean {
    if (this.deps.now() < this.networkDeadline && this.deps.isAutoResumeEnabled()) return false;
    for (const id of this.waitingWorkers) this.cancelSession(id);
    return true;
  }

  private async probeWaitingWorkers(): Promise<void> {
    if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
    this.networkProbePending = true;
    const online = await this.deps.probeConnectivity().catch(() => false);
    this.networkProbePending = false;
    if (this.waitingWorkers.size === 0 || this.releaseExpiredOrDisabledWorkers()) return;
    if (online) {
      const workers = [...this.waitingWorkers];
      this.waitingWorkers.clear();
      this.deps.onNetworkRestored?.();
      this.scheduleDispatches(workers, () => this.deps.isAutoResumeEnabled());
      return;
    }
    const delay = this.networkChangedDuringProbe ? NETWORK_RECOVERY_EVENT_DEBOUNCE_MS
      : NETWORK_RECOVERY_PROBE_BACKOFF_MS[this.networkProbeStep]!;
    this.networkChangedDuringProbe = false;
    this.networkProbeStep = Math.min(this.networkProbeStep + 1, NETWORK_RECOVERY_PROBE_BACKOFF_MS.length - 1);
    this.scheduleNetworkProbe(delay);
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

  private async dispatchStaggeredResume(sessionId: string, isAttemptCurrent?: () => boolean): Promise<void> {
    let continued = false;
    try {
      const canDispatch = () => !this.cancelled && !this.stopped.has(sessionId) && (isAttemptCurrent?.() ?? true);
      if (!canDispatch()) return;
      if (!(await this.deps.isStillEligible(sessionId))) return;
      if (!canDispatch()) return;
      continued = isAttemptCurrent
        ? await this.deps.resumeSessionNow(sessionId, isAttemptCurrent)
        : await this.deps.resumeSessionNow(sessionId);
    } catch (error) {
      this.deps.log('startup interrupted auto-resume dispatch failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.settle(sessionId, continued && !this.stopped.has(sessionId));
    }
  }

  private settle(sessionId: string, continued: boolean): void {
    if (!continued) this.covering.delete(sessionId);
    if (this.cancelled) return;
    this.deps.onDispatchSettled?.(sessionId, continued);
    if (--this.pendingDispatches === 0) this.flushSettledWaiters();
  }
}
