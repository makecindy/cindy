/**
 * 启动自动继续期间的「等待自动继续」登记（2026-12-05 用户要求：恢复中的任务不显示红色出错，
 * 只有自动继续失败或放弃时才变红）。
 *
 * 上一个进程中断的任务在本机由会话行上的 `interruptedTurnStartedAt` 表达，桌面侧栏、角标、
 * 手机与远程控制端都据此显示红色。启动自动继续派发需要错峰与模型受理，持久的中断确认
 * （`lastTurnEndedAt`）必须等受理后才写，否则崩溃后无法再次识别中断。这里只改**展示**：
 *
 * - 决定前：总开关开启时，当前账号的启动中断一律先显示为「等待自动继续」，避免启动瞬间闪红。
 * - 决定后：只有在线错峰批次里的任务继续等待；其余中断立刻推送补丁恢复红色。决定最迟
 *   `STARTUP_AUTO_CONTINUE_DECISION_MAX_MS` 后自动落定为空批次。
 * - 派发后：继续等待到模型受理（`lastTurnEndedAt` 补丁，见 `noteTurnEnded`）；派发失败、
 *   被取代或超过 `STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS` 仍未受理时恢复红色。
 *
 * 只在 Desktop 主进程装配；Node Host 与 host client 模式不登记，展示保持原样。
 */

/** Longest a fresh owner's interruptions stay hidden while the startup runner decides. */
export const STARTUP_AUTO_CONTINUE_DECISION_MAX_MS = 60_000;
/** Longest a dispatched continuation may wait for provider acceptance before showing red again. */
export const STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS = 120_000;

export interface StartupBootInterruption {
  sessionId: string;
  startedAt: number;
}

export interface StartupAutoContinuePendingDeps {
  currentScope(): string;
  isEnabled(): boolean;
  /** Host truth: the current owner's still-pending interruptions from before this boot. */
  listBootInterruptions(): Promise<readonly StartupBootInterruption[]>;
  broadcastPatch(sessionId: string, patch: Record<string, unknown>): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class StartupAutoContinuePending {
  private scope: string | null = null;
  /** The master switch as of this owner's startup (read once: serialization calls this per row). */
  private enabled = false;
  private deciding = false;
  private decisionTimer: unknown = null;
  /** Batch members → dispatch acceptance timer (null until dispatched). */
  private readonly batch = new Map<string, unknown>();

  constructor(private readonly deps: StartupAutoContinuePendingDeps) {}

  /** Whether this session's pre-boot interruption is presented as "waiting to continue". */
  isPending(sessionId: string): boolean {
    this.ensureScope();
    return this.enabled && (this.deciding || this.batch.has(sessionId));
  }

  /**
   * The runner's outcome for `scope`: only `sessionIds` keep waiting. Every other pre-boot
   * interruption is pushed back to red. Later calls for the same owner are ignored.
   */
  decide(scope: string, sessionIds: readonly string[]): void {
    this.ensureScope();
    if (!this.enabled || this.scope !== scope || !this.deciding) return;
    this.deciding = false;
    this.clearDecisionTimer();
    for (const sessionId of sessionIds) this.batch.set(sessionId, null);
    // Batch members released before the read completes reveal themselves (see `release`).
    const decided = new Set(sessionIds);
    void this.reveal(scope, (sessionId) => !decided.has(sessionId));
  }

  /** The continuation is queued: keep waiting for provider acceptance, within a bound. */
  noteDispatched(sessionId: string): void {
    if (!this.batch.has(sessionId)) return;
    this.deps.clearTimer(this.batch.get(sessionId));
    this.batch.set(
      sessionId,
      this.deps.setTimer(() => {
        this.deps.log('startup auto-continue not accepted in time', { sessionId });
        this.release(sessionId);
      }, STARTUP_AUTO_CONTINUE_DISPATCH_MAX_MS),
    );
  }

  /** The automatic continuation will not happen (superseded, failed, gave up): show red again. */
  release(sessionId: string): void {
    if (!this.batch.has(sessionId)) return;
    this.deps.clearTimer(this.batch.get(sessionId));
    this.batch.delete(sessionId);
    const scope = this.scope;
    if (scope !== null) void this.reveal(scope, (id) => id === sessionId, sessionId);
  }

  /**
   * `lastTurnEndedAt` advanced (provider accepted the continuation, the user took over, or the
   * turn ended): the interruption is resolved. True when the patch must also clear the flag.
   */
  noteTurnEnded(sessionId: string): boolean {
    // Before the decision every pre-boot interruption was served as waiting.
    if (!this.batch.has(sessionId)) return this.deciding && this.scope === this.deps.currentScope();
    this.deps.clearTimer(this.batch.get(sessionId));
    this.batch.delete(sessionId);
    return true;
  }

  /** Owner boundary or quit: the runner is gone; the next owner decides afresh. */
  cancel(): void {
    this.clearDecisionTimer();
    for (const handle of this.batch.values()) this.deps.clearTimer(handle);
    this.batch.clear();
    this.deciding = false;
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
      this.decide(scope, []);
    }, STARTUP_AUTO_CONTINUE_DECISION_MAX_MS);
  }

  private clearDecisionTimer(): void {
    if (this.decisionTimer === null) return;
    this.deps.clearTimer(this.decisionTimer);
    this.decisionTimer = null;
  }

  private async reveal(
    scope: string,
    shouldReveal: (sessionId: string) => boolean,
    releasedSessionId?: string,
  ): Promise<void> {
    let rows: readonly StartupBootInterruption[];
    try {
      rows = await this.deps.listBootInterruptions();
    } catch (error) {
      this.deps.log('startup auto-continue could not read interruptions', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (scope !== this.deps.currentScope() || scope !== this.scope) return;
    const interrupted = new Map(rows.map((row) => [row.sessionId, row.startedAt]));
    for (const [sessionId, startedAt] of interrupted) {
      if (!shouldReveal(sessionId) || this.isPending(sessionId)) continue;
      this.deps.broadcastPatch(sessionId, { interruptedTurnStartedAt: startedAt, autoContinuePending: false });
    }
    // A released task whose interruption was already resolved (e.g. it is running) only drops the flag.
    if (releasedSessionId && !interrupted.has(releasedSessionId) && !this.isPending(releasedSessionId)) {
      this.deps.broadcastPatch(releasedSessionId, { autoContinuePending: false });
    }
  }
}
