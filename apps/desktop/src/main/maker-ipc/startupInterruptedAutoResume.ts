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
  private readonly timers = new Set<unknown>();
  private readonly covering = new Set<string>();
  private pendingDispatches = 0;
  private settledWaiters: Array<() => void> = [];
  private cancelled = false;

  constructor(private readonly deps: StartupInterruptedAutoResumeDeps) {}

  cancel(): void {
    this.cancelled = true;
    for (const handle of this.timers) {
      this.deps.clearTimer(handle);
    }
    this.timers.clear();
    this.pendingDispatches = 0;
    this.flushSettledWaiters();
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
    const eligible: string[] = [];
    for (const candidate of ordered) {
      if (this.cancelled) return { mode: 'none', count: 0 };
      const ok = await this.deps.isEligible(candidate.sessionId).catch(() => false);
      if (ok && !(await this.deps.isAutoResumeStopped(candidate.sessionId).catch(() => false))) {
        eligible.push(candidate.sessionId);
      }
    }
    if (this.cancelled || eligible.length === 0) {
      return { mode: 'none', count: 0 };
    }

    const online = await this.deps.probeConnectivity().catch(() => false);
    if (this.cancelled) return { mode: 'none', count: 0 };

    if (online) {
      this.pendingDispatches = eligible.length;
      this.deps.onBatchScheduled?.(eligible);
      eligible.forEach((sessionId, index) => {
        this.covering.add(sessionId);
        const delayMs = Math.min(
          index * NETWORK_RECOVERY_STAGGER_STEP_MS,
          NETWORK_RECOVERY_STAGGER_MAX_MS,
        );
        const handle = this.deps.setTimer(() => {
          this.timers.delete(handle);
          void this.dispatchStaggeredResume(sessionId);
        }, delayMs);
        this.timers.add(handle);
      });
      this.deps.log('startup interrupted auto-resume scheduled (online)', {
        count: eligible.length,
      });
      return { mode: 'resumed', count: eligible.length };
    }

    let parked = 0;
    for (const sessionId of eligible) {
      if (this.cancelled) break;
      const ok = await this.deps.parkForNetworkRecovery(sessionId).catch((error) => {
        this.deps.log('startup interrupted auto-resume park failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
      if (ok) {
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
      if (this.cancelled) return;
      if (!(await this.deps.isStillEligible(sessionId))) return;
      if (this.cancelled) return;
      continued = await this.deps.resumeSessionNow(sessionId);
    } catch (error) {
      this.deps.log('startup interrupted auto-resume dispatch failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (!continued) this.covering.delete(sessionId);
      if (!this.cancelled) {
        this.deps.onDispatchSettled?.(sessionId, continued);
        if (this.pendingDispatches > 0) {
          this.pendingDispatches -= 1;
          if (this.pendingDispatches === 0) this.flushSettledWaiters();
        }
      }
    }
  }
}
