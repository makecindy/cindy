/**
 * 启动自动继续期间的「等待自动继续」登记（2026-12-05 用户要求：恢复中的任务不显示红色出错，
 * 只有自动继续失败或放弃时才变红）。
 *
 * 上一个进程中断的任务在本机由会话行上的 `interruptedTurnStartedAt` 表达，桌面侧栏、角标、
 * 手机与远程控制端都据此显示红色。启动自动继续派发需要错峰与模型受理，持久的中断确认
 * （`lastTurnEndedAt`）必须等受理后才写，否则崩溃后无法再次识别中断。这里只改**展示**：
 *
 * - 决定前：候选范围内已读到的中断先显示等待，并保留这一轮的中断时间。
 * - 决定后：批次外或超时的临时等待恢复红色；迟到的批次在派发复核前不隐藏红色。
 * - 派发后：继续等待到模型受理（`lastTurnEndedAt` 补丁，见 `noteTurnEnded`）；派发失败、
 *   被取代或超过 `STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS` 仍未受理时恢复红色。
 *
 * 只在 Desktop 主进程装配；Node Host 与 host client 模式不登记，展示保持原样。
 */

/** Longest a fresh owner's interruptions stay hidden while the startup runner decides. */
export const STARTUP_AUTO_CONTINUE_DECISION_MAX_MS = 60_000;
/** Longest a dispatched continuation may wait for provider acceptance before showing red again. */
export const STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS = 120_000;

export interface StartupAutoContinuePendingDeps {
  currentScope(): string;
  isEnabled(): boolean;
  /** Host truth: a still-pending interruption eligible for the current owner's alerts. */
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
  timer?: unknown;
}

export class StartupAutoContinuePending {
  private scope: string | null = null;
  /** The master switch as of this owner's startup (read once: serialization calls this per row). */
  private enabled = false;
  private deciding = false;
  private decisionTimedOut = false;
  private decisionTimer: unknown = null;
  private readonly provisional = new Map<string, InterruptionObservation | null>();
  private readonly batch = new Map<string, BatchEntry>();

  constructor(private readonly deps: StartupAutoContinuePendingDeps) {}

  /** Whether this session's pre-boot interruption is presented as "waiting to continue". */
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

  /**
   * The runner's outcome for `scope`: only `sessionIds` keep waiting. Every other pre-boot
   * interruption is pushed back to red. A real online batch can still arrive after the UI timeout.
   */
  decide(scope: string, sessionIds: readonly string[]): void {
    if (scope !== this.deps.currentScope()) return;
    this.ensureScope();
    if (!this.enabled || this.scope !== scope) return;
    if (!this.deciding) {
      if (this.decisionTimedOut) {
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

  noteDispatchStarting(sessionId: string, startedAt: number): void {
    if (this.scope !== this.deps.currentScope()) return;
    const entry = this.batch.get(sessionId);
    if (!entry || entry.phase === 'releasing' || startedAt <= entry.resolvedThrough) return;
    entry.interruption = Math.max(entry.interruption ?? 0, startedAt);
    if (entry.phase === 'scheduled') {
      entry.phase = 'waiting';
      this.deps.broadcastPatch(sessionId, { interruptedTurnStartedAt: null, autoContinuePending: true });
    }
  }

  /** The continuation is queued: keep waiting for provider acceptance, within a bound. */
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

  /** The automatic continuation will not happen (superseded, failed, gave up): show red again. */
  release(sessionId: string): void {
    if (this.scope !== this.deps.currentScope()) return;
    const entry = this.batch.get(sessionId);
    if (!entry || entry.phase === 'releasing') return;
    this.deps.clearTimer(entry.timer);
    if (entry.interruption === null) {
      this.batch.delete(sessionId);
      return;
    }
    entry.phase = 'releasing';
    void this.reveal(sessionId, entry);
  }

  /**
   * A boundary covers the recorded interruption, or the session was deleted. True when
   * the outgoing patch must clear waiting. Visibility changes do not settle the interruption.
   */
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

  /** Drop a stale alert projection, not a scheduled or dispatched continuation. */
  noteVisibilityLost(sessionId: string): boolean {
    if (this.scope !== this.deps.currentScope()) return false;
    if (this.batch.get(sessionId)?.phase === 'releasing') return this.batch.delete(sessionId);
    const observed = this.provisional.get(sessionId);
    if (observed?.interruption == null) return false;
    this.provisional.set(sessionId, null);
    return true;
  }

  /** Owner boundary or quit: the runner is gone; the next owner decides afresh. */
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

  private async reveal(sessionId: string, entry: BatchEntry): Promise<void> {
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
      this.restoreInterruption(sessionId, startedAt !== null && startedAt > entry.resolvedThrough ? startedAt : null);
    }
  }
}
