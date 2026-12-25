export const STARTUP_AUTO_CONTINUE_DECISION_MAX_MS = 60_000;
export const STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS = 120_000;

export interface StartupAutoContinuePendingDeps {
  currentScope(): string;
  isEnabled(): boolean;
  readBootInterruption(sessionId: string): Promise<number | null>;
  broadcastPatch(sessionId: string, patch: Record<string, unknown>): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

interface InterruptionObservation {
  interruption: number | null;
  resolvedThrough: number;
}

interface BatchEntry extends InterruptionObservation {
  phase: 'scheduled' | 'waiting' | 'releasing';
  workerClientId?: string;
  timer?: unknown;
}

export class StartupAutoContinuePending {
  private scope: string | null = null;
  private enabled = false;
  private deciding = false;
  private decisionTimedOut = false;
  private decisionTimer: unknown = null;
  private readonly provisional = new Map<string, InterruptionObservation | null>();
  private readonly batch = new Map<string, BatchEntry>();

  constructor(private readonly deps: StartupAutoContinuePendingDeps) {}

  hasResponsibility(sessionId: string): boolean {
    return this.scope === this.deps.currentScope() && this.batch.has(sessionId);
  }

  isPending(sessionId: string, startedAt: number): boolean {
    this.ensureScope();
    if (this.deciding) {
      const observed = this.provisional.get(sessionId);
      if (observed === null || startedAt <= (observed?.resolvedThrough ?? 0)) return false;
      this.provisional.set(sessionId, {
        interruption: Math.max(observed?.interruption ?? 0, startedAt),
        resolvedThrough: observed?.resolvedThrough ?? 0,
      });
      return true;
    }
    const entry = this.batch.get(sessionId);
    if (entry?.phase !== 'waiting' || startedAt <= entry.resolvedThrough) return false;
    entry.interruption = Math.max(entry.interruption ?? 0, startedAt);
    return true;
  }

  decide(scope: string, sessionIds: readonly string[], extend = false): void {
    if (scope !== this.deps.currentScope()) return;
    this.ensureScope();
    if (!this.enabled || this.scope !== scope) return;
    if (!this.deciding) {
      if (this.decisionTimedOut || extend) {
        for (const sessionId of sessionIds) {
          if (!this.batch.has(sessionId)) this.batch.set(sessionId, { phase: 'scheduled', interruption: null, resolvedThrough: 0 });
        }
      }
      return;
    }
    this.deciding = false;
    this.clearDecisionTimer();
    for (const sessionId of sessionIds) {
      const observed = this.provisional.get(sessionId);
      this.batch.set(sessionId, {
        phase: observed === null ? 'scheduled' : 'waiting',
        interruption: observed?.interruption ?? null,
        resolvedThrough: observed?.resolvedThrough ?? 0,
      });
    }
    for (const [sessionId, observed] of this.provisional) {
      if (observed?.interruption != null && !this.batch.has(sessionId)) this.restoreInterruption(sessionId, observed.interruption);
    }
    this.provisional.clear();
  }

  noteDispatchStarting(sessionId: string, startedAt: number, workerClientId?: string): void {
    if (this.scope !== this.deps.currentScope()) return;
    const entry = this.batch.get(sessionId);
    if (!entry || entry.phase === 'releasing' || startedAt <= entry.resolvedThrough) return;
    entry.workerClientId = workerClientId;
    entry.interruption = Math.max(entry.interruption ?? 0, startedAt);
    if (entry.phase === 'scheduled') {
      entry.phase = 'waiting';
      this.deps.broadcastPatch(sessionId, { interruptedTurnStartedAt: null, autoContinuePending: true });
    }
  }

  noteDispatched(sessionId: string): void {
    if (this.scope !== this.deps.currentScope()) return;
    const entry = this.batch.get(sessionId);
    if (entry?.phase !== 'waiting') return;
    this.deps.clearTimer(entry.timer);
    entry.timer = this.deps.setTimer(() => {
      this.deps.log('startup auto-continue not accepted in time', { sessionId });
      this.release(sessionId);
    }, STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS);
  }

  noteWorkerDispatchRefused(sessionId: string, clientId: string, canReveal: () => boolean): void {
    if (this.batch.get(sessionId)?.workerClientId === clientId) this.release(sessionId, canReveal);
  }

  release(sessionId: string, canReveal?: () => boolean): void {
    if (this.scope !== this.deps.currentScope()) return;
    if (this.deciding && !canReveal) {
      const observed = this.provisional.get(sessionId);
      this.provisional.set(sessionId, null);
      if (observed?.interruption != null) this.restoreInterruption(sessionId, observed.interruption);
      return;
    }
    const entry = this.batch.get(sessionId);
    if (!entry || entry.phase === 'releasing') return;
    this.deps.clearTimer(entry.timer);
    if (entry.interruption === null) {
      this.batch.delete(sessionId);
      return;
    }
    entry.phase = 'releasing';
    void this.reveal(sessionId, entry, canReveal);
  }

  noteTurnEnded(sessionId: string, resolvedThrough?: number): boolean {
    this.ensureScope();
    const boundary = resolvedThrough ?? Number.POSITIVE_INFINITY;
    if (this.deciding) {
      const observed = this.provisional.get(sessionId);
      if (observed === null) return false;
      const interruption = observed?.interruption ?? null;
      const resolved = interruption !== null && interruption <= boundary;
      this.provisional.set(sessionId, {
        interruption: resolved ? null : interruption,
        resolvedThrough: Math.max(observed?.resolvedThrough ?? 0, boundary),
      });
      return resolved;
    }
    const entry = this.batch.get(sessionId);
    if (!entry) return false;
    entry.resolvedThrough = Math.max(entry.resolvedThrough, boundary);
    if (resolvedThrough !== undefined && (entry.interruption === null || entry.interruption > boundary)) return false;
    this.deps.clearTimer(entry.timer);
    this.batch.delete(sessionId);
    return entry.phase !== 'scheduled';
  }

  noteVisibilityLost(sessionId: string): boolean {
    if (this.scope !== this.deps.currentScope()) return false;
    if (this.batch.get(sessionId)?.phase === 'releasing') return this.batch.delete(sessionId);
    const observed = this.provisional.get(sessionId);
    if (observed?.interruption == null) return false;
    this.provisional.set(sessionId, null);
    return true;
  }

  cancel(): void {
    this.clearDecisionTimer();
    for (const { timer } of this.batch.values()) this.deps.clearTimer(timer);
    this.batch.clear();
    this.provisional.clear();
    this.deciding = false;
    this.decisionTimedOut = false;
    this.scope = null;
  }

  private ensureScope(): void {
    const scope = this.deps.currentScope();
    if (this.scope === scope) return;
    this.cancel();
    this.scope = scope;
    this.enabled = this.deps.isEnabled();
    if (!this.enabled) return;
    this.deciding = true;
    this.decisionTimer = this.deps.setTimer(() => {
      this.deps.log('startup auto-continue decision timed out; showing interruptions', {});
      this.decisionTimedOut = true;
      this.decide(scope, []);
    }, STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
  }

  private clearDecisionTimer(): void {
    if (this.decisionTimer === null) return;
    this.deps.clearTimer(this.decisionTimer);
    this.decisionTimer = null;
  }

  private restoreInterruption(sessionId: string, startedAt: number | null): void {
    this.deps.broadcastPatch(sessionId, startedAt === null
      ? { autoContinuePending: false }
      : { interruptedTurnStartedAt: startedAt, autoContinuePending: false });
  }

  private async reveal(sessionId: string, entry: BatchEntry, canReveal?: () => boolean): Promise<void> {
    let startedAt: number | null = null;
    try {
      startedAt = await this.deps.readBootInterruption(sessionId);
    } catch (error) {
      this.deps.log('startup auto-continue could not read interruptions', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (this.batch.get(sessionId) !== entry) return;
    this.batch.delete(sessionId);
    if (this.scope === this.deps.currentScope()) {
      this.restoreInterruption(sessionId, startedAt !== null && startedAt > entry.resolvedThrough
        && (canReveal?.() ?? true) ? startedAt : null);
    }
  }
}
