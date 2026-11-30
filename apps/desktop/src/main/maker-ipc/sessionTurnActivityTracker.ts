import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';

export const TURN_IDLE_THROTTLE_RESTORE_GRACE_MS = 1_000;

/**
 * 结束活动先由逻辑轮次持有：autoResume pending/deferred、认证/网关、溢出与供应商组恢复
 * 最终失败统一经 interruptProductTurn → createProductTurnFailureFinalizer 提交；恢复新轮的
 * running/generation 边界丢弃旧记录。silentStop 不续跑经 settleSilentStopDone 提交，
 * 接受续跑经 captureContinuation 丢弃。计划升级关闭和其他 close/recycle 只清理，不提交。
 */
export class SessionListActivityTracker {
  private readonly turns = new Map<string, {
    identity?: string;
    endedAt?: number;
    settled: boolean;
    held: boolean;
    flush?: ReturnType<typeof setImmediate>;
  }>();

  constructor(private readonly write: (sessionId: string, atMs: number) => void) {}

  start(sessionId: string, identity?: string): void {
    if (identity && this.turns.get(sessionId)?.identity === identity) return;
    this.deleteSession(sessionId);
    this.turns.set(sessionId, { identity, settled: false, held: false });
  }

  end(sessionId: string, options: { statusOnly?: boolean; hold?: boolean; identity?: string } = {}): void {
    if (!this.turns.has(sessionId) ||
      (options.identity && this.turns.get(sessionId)?.identity !== options.identity)) {
      this.start(sessionId, options.identity);
    }
    const turn = this.turns.get(sessionId)!;
    if (turn.settled) return;
    turn.endedAt ??= Date.now();
    turn.held ||= options.hold === true;
    if (turn.held) return;
    if (!options.statusOnly) {
      this.commit(sessionId);
    } else if (!turn.flush) {
      // 同批 status(false) / done 可跨 async iterator 微任务；等当前事件批次结束，
      // 让 silentStop 有机会接管。不是固定毫秒延时，新轮次或关闭会取消此兜底。
      turn.flush = setImmediate(() => {
        turn.flush = undefined;
        if (this.turns.get(sessionId) === turn && !turn.held) this.commit(sessionId);
      });
    }
  }

  commit(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.settled) return;
    if (turn.flush) clearImmediate(turn.flush);
    turn.flush = undefined;
    turn.settled = true;
    if (turn.endedAt !== undefined) this.write(sessionId, turn.endedAt);
  }

  captureContinuation(sessionId: string): () => void {
    const turn = this.turns.get(sessionId);
    return () => {
      if (this.turns.get(sessionId) === turn) this.deleteSession(sessionId);
    };
  }

  deleteSession(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    if (turn?.flush) clearImmediate(turn.flush);
    this.turns.delete(sessionId);
  }
}

/**
 * 维护 desktop 对「逻辑 turn」和「前台恢复 keepalive」的本地视图。
 *
 * `anySessionInTurn()` 只回答产品语义上的 turn 是否还在跑，用于关闭窗口等
 * 需要真实 busy 判断的地方。terminal event 已经广播后会立即恢复 false。
 *
 * keepalive 单独服务 background throttling：terminal event 广播后保留一小段
 * grace，让 renderer 有时间收尾最后一批事件；可重试 `error` 只暴露错误提示，
 * 不释放 keepalive，也不结束逻辑 turn。
 */
export class SessionTurnActivityTracker {
  private readonly sessionInTurn = new Map<string, boolean>();
  private readonly sessionTurnDispatchBoundary = new Map<string, boolean>();
  private readonly sessionTurnKeepalive = new Map<string, boolean>();
  private readonly sessionTurnKeepaliveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastAnySessionTurnKeepalive = false;
  private onAnySessionTurnKeepaliveChange: ((isRunning: boolean) => void) | null = null;
  private onSessionTurnChange: ((sessionId: string) => void) | null = null;
  private readonly sessionTurnObservers = new Set<(sessionId: string) => void>();
  private readonly dispatchBoundaryIdleObservers = new Set<(sessionId: string) => void>();

  setTurnKeepaliveChangeListener(listener: ((isRunning: boolean) => void) | null): void {
    this.onAnySessionTurnKeepaliveChange = listener;
    this.lastAnySessionTurnKeepalive = this.anySessionTurnKeepalive();
    listener?.(this.lastAnySessionTurnKeepalive);
  }

  /** 某个任务的逻辑 turn 开始 / 结束(含任务关闭)。只通知变化，监听方自己去读当前状态。 */
  setSessionTurnChangeListener(listener: ((sessionId: string) => void) | null): void {
    this.onSessionTurnChange = listener;
  }

  /** 额外的旁观者(与上面的主监听方并存);返回取消订阅。语义相同:只通知变化。 */
  addSessionTurnObserver(observer: (sessionId: string) => void): () => void {
    this.sessionTurnObservers.add(observer);
    return () => this.sessionTurnObservers.delete(observer);
  }

  /** 当某会话的 dispatch boundary 从 busy 释放为 idle 时通知(含 status→done 序列与关闭/强停)。 */
  addDispatchBoundaryIdleObserver(observer: (sessionId: string) => void): () => void {
    this.dispatchBoundaryIdleObservers.add(observer);
    return () => this.dispatchBoundaryIdleObservers.delete(observer);
  }

  private notifyDispatchBoundaryIdle(sessionId: string): void {
    for (const observer of this.dispatchBoundaryIdleObservers) {
      try {
        observer(sessionId);
      } catch {
        // 监听方的问题不能影响 turn 记账。
      }
    }
  }

  private setInTurn(sessionId: string, isRunning: boolean | null): void {
    const before = this.sessionInTurn.get(sessionId) === true;
    if (isRunning === null) this.sessionInTurn.delete(sessionId);
    else this.sessionInTurn.set(sessionId, isRunning);
    if (before !== (isRunning === true)) {
      for (const listener of [this.onSessionTurnChange, ...this.sessionTurnObservers]) {
        try {
          listener?.(sessionId);
        } catch {
          // 监听方的问题不能影响 turn 记账。
        }
      }
    }
  }

  isSessionInTurn(sessionId: string): boolean {
    return this.sessionInTurn.get(sessionId) === true;
  }

  isSessionTurnDispatchBoundaryBusy(sessionId: string): boolean {
    return this.sessionTurnDispatchBoundary.get(sessionId) === true;
  }

  anySessionInTurn(): boolean {
    for (const isRunning of this.sessionInTurn.values()) {
      if (isRunning) return true;
    }
    return false;
  }

  listSessionsInTurn(): readonly string[] {
    const ids: string[] = [];
    for (const [sessionId, isRunning] of this.sessionInTurn) {
      if (isRunning) ids.push(sessionId);
    }
    return ids;
  }

  setSessionInTurn(sessionId: string, isRunning: boolean): void {
    const wasBoundaryBusy = this.isSessionTurnDispatchBoundaryBusy(sessionId);
    if (isRunning) this.clearScheduledSessionTurnKeepalive(sessionId);
    this.sessionTurnDispatchBoundary.set(sessionId, isRunning);
    this.sessionTurnKeepalive.set(sessionId, isRunning);
    this.setInTurn(sessionId, isRunning);
    if (wasBoundaryBusy && !isRunning) {
      this.notifyDispatchBoundaryIdle(sessionId);
    }
    this.notifyAnySessionTurnKeepaliveIfChanged();
  }

  deleteSession(sessionId: string): void {
    const wasBoundaryBusy = this.isSessionTurnDispatchBoundaryBusy(sessionId);
    this.clearScheduledSessionTurnKeepalive(sessionId);
    this.sessionTurnDispatchBoundary.delete(sessionId);
    this.sessionTurnKeepalive.delete(sessionId);
    this.setInTurn(sessionId, null);
    if (wasBoundaryBusy) {
      this.notifyDispatchBoundaryIdle(sessionId);
    }
    this.notifyAnySessionTurnKeepaliveIfChanged();
  }

  scheduleIdleAfterStatusBroadcast(sessionId: string): void {
    this.scheduleIdleAfterBroadcast(sessionId, { releaseDispatchBoundary: false });
  }

  scheduleIdleAfterTerminalBroadcast(sessionId: string): void {
    this.scheduleIdleAfterBroadcast(sessionId, { releaseDispatchBoundary: true });
  }

  private scheduleIdleAfterBroadcast(
    sessionId: string,
    options: { releaseDispatchBoundary: boolean },
  ): void {
    const wasBoundaryBusy = this.isSessionTurnDispatchBoundaryBusy(sessionId);
    if (options.releaseDispatchBoundary) {
      this.sessionTurnDispatchBoundary.set(sessionId, false);
    }
    this.setInTurn(sessionId, false);
    if (wasBoundaryBusy && options.releaseDispatchBoundary) {
      this.notifyDispatchBoundaryIdle(sessionId);
    }
    this.clearScheduledSessionTurnKeepalive(sessionId);
    this.sessionTurnKeepalive.set(sessionId, true);
    this.notifyAnySessionTurnKeepaliveIfChanged();
    const timer = setTimeout(() => {
      this.sessionTurnKeepaliveTimers.delete(sessionId);
      this.sessionTurnKeepalive.set(sessionId, false);
      this.notifyAnySessionTurnKeepaliveIfChanged();
    }, TURN_IDLE_THROTTLE_RESTORE_GRACE_MS);
    this.sessionTurnKeepaliveTimers.set(sessionId, timer);
  }

  private anySessionTurnKeepalive(): boolean {
    if (this.anySessionInTurn()) return true;
    for (const isRunning of this.sessionTurnKeepalive.values()) {
      if (isRunning) return true;
    }
    return false;
  }

  private clearScheduledSessionTurnKeepalive(sessionId: string): void {
    const timer = this.sessionTurnKeepaliveTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.sessionTurnKeepaliveTimers.delete(sessionId);
  }

  private notifyAnySessionTurnKeepaliveIfChanged(): void {
    const next = this.anySessionTurnKeepalive();
    if (next === this.lastAnySessionTurnKeepalive) return;
    this.lastAnySessionTurnKeepalive = next;
    this.onAnySessionTurnKeepaliveChange?.(next);
  }
}

export interface TurnRunningSessionSnapshot {
  isTurnRunning?: () => boolean;
}

export function collectInTurnSessionIds(
  tracker: { listSessionsInTurn(): readonly string[] },
  activeSessions: Iterable<{ id: string; isTurnRunning?: () => boolean }>,
): string[] {
  const ids = new Set(tracker.listSessionsInTurn());
  for (const session of activeSessions) {
    if (session.isTurnRunning?.()) ids.add(session.id);
  }
  return [...ids];
}

export function hasAnySessionInTurn(
  tracker: { anySessionInTurn(): boolean },
  activeSessions: Iterable<TurnRunningSessionSnapshot>,
): boolean {
  if (tracker.anySessionInTurn()) return true;
  for (const session of activeSessions) {
    if (session.isTurnRunning?.()) return true;
  }
  return false;
}

/**
 * Coordinator dispatch boundary uses both views:
 * - maker-core live state covers Session.send reservations before desktop sees a status event.
 * - the desktop tracker latches until terminal done/error delivery is processed.
 */
export function isSessionTurnDispatchBoundaryBusy(
  tracker: { isSessionTurnDispatchBoundaryBusy(sessionId: string): boolean },
  sessionId: string,
  session: TurnRunningSessionSnapshot | null | undefined,
): boolean {
  return tracker.isSessionTurnDispatchBoundaryBusy(sessionId) || session?.isTurnRunning?.() === true;
}

export function isTerminalTurnErrorEvent(event: AgentEvent): boolean {
  return isTerminalAgentErrorEvent(event);
}
