import {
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
  isEligible(sessionId: string): Promise<boolean>;
  isAutoResumeStopped(sessionId: string): Promise<boolean>;
  probeConnectivity(): Promise<boolean>;
  isStillEligible(sessionId: string): Promise<boolean>;
  resumeSessionNow(sessionId: string): Promise<boolean>;
  parkForNetworkRecovery(sessionId: string): Promise<boolean>;
  onBatchScheduled?(sessionIds: readonly string[]): void;
  onDispatchSettled?(sessionId: string, continued: boolean): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class StartupInterruptedAutoResumeRunner {
  private readonly timers = new Map<string, unknown>();
  private readonly stopped = new Set<string>();
  private readonly covering = new Set<string>();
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
    this.pendingDispatches = 0;
    this.flushSettledWaiters();
  }

  cancelSession(sessionId: string): void {
    this.stopped.add(sessionId);
    this.covering.delete(sessionId);
    if (!this.timers.has(sessionId)) return;
    this.deps.clearTimer(this.timers.get(sessionId));
    this.timers.delete(sessionId);
    this.settle(sessionId, false);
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
    const verdicts = await Promise.all(ordered.map(async ({ sessionId }) => (
      await this.deps.isEligible(sessionId).catch(() => false)
      && !(await this.deps.isAutoResumeStopped(sessionId).catch(() => false))
    )));
    const candidates = ordered.filter((_, index) => verdicts[index]).map(({ sessionId }) => sessionId);
    if (this.cancelled || candidates.length === 0) {
      return { mode: 'none', count: 0 };
    }

    const online = await this.deps.probeConnectivity().catch(() => false);
    const eligible = candidates.filter(id => !this.stopped.has(id));
    if (this.cancelled || !eligible.length) return { mode: 'none', count: 0 };

    if (online) {
      this.pendingDispatches = eligible.length;
      this.deps.onBatchScheduled?.(eligible);
      eligible.forEach((sessionId, index) => {
        if (this.stopped.has(sessionId)) { this.settle(sessionId, false); return; }
        this.covering.add(sessionId);
        const delayMs = Math.min(
          index * NETWORK_RECOVERY_STAGGER_STEP_MS,
          NETWORK_RECOVERY_STAGGER_MAX_MS,
        );
        const handle = this.deps.setTimer(() => {
          if (!this.timers.delete(sessionId)) return;
          void this.dispatchStaggeredResume(sessionId);
        }, delayMs);
        this.timers.set(sessionId, handle);
      });
      this.deps.log('startup interrupted auto-resume scheduled (online)', {
        count: eligible.length,
      });
      return { mode: 'resumed', count: eligible.length };
    }

    let parked = 0;
    for (const sessionId of eligible) {
      if (this.cancelled) break;
      if (this.stopped.has(sessionId)) continue;
      const ok = await this.deps.parkForNetworkRecovery(sessionId).catch((error) => {
        this.deps.log('startup interrupted auto-resume park failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
      if (ok && !this.stopped.has(sessionId)) {
        parked += 1;
        this.covering.add(sessionId);
      }
    }
    this.deps.log('startup interrupted auto-resume parked for network recovery (offline)', {
      eligible: eligible.length,
      parked,
    });
    return parked > 0 ? { mode: 'waiting-network', count: parked } : { mode: 'none', count: 0 };
  }

  private async dispatchStaggeredResume(sessionId: string): Promise<void> {
    let continued = false;
    try {
      if (this.cancelled || this.stopped.has(sessionId)) return;
      if (!(await this.deps.isStillEligible(sessionId))) return;
      if (this.cancelled || this.stopped.has(sessionId)) return;
      continued = await this.deps.resumeSessionNow(sessionId);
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
