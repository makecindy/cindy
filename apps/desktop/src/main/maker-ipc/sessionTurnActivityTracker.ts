import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';
import { isSuccessfulAssistantReplyDoneData } from '../cindy-brain/assistantReplyHook.js';

export const TURN_IDLE_THROTTLE_RESTORE_GRACE_MS = 1_000;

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

  endIfTracked(sessionId: string): boolean {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.settled) return false;
    turn.held = false;
    turn.endedAt ??= Date.now();
    this.commit(sessionId);
    return true;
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

  setSessionTurnChangeListener(listener: ((sessionId: string) => void) | null): void {
    this.onSessionTurnChange = listener;
  }

  addSessionTurnObserver(observer: (sessionId: string) => void): () => void {
    this.sessionTurnObservers.add(observer);
    return () => this.sessionTurnObservers.delete(observer);
  }

  addDispatchBoundaryIdleObserver(observer: (sessionId: string) => void): () => void {
    this.dispatchBoundaryIdleObservers.add(observer);
    return () => this.dispatchBoundaryIdleObservers.delete(observer);
  }

  private notifyDispatchBoundaryIdle(sessionId: string): void {
    for (const observer of this.dispatchBoundaryIdleObservers) {
      try {
        observer(sessionId);
      } catch {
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

const NON_SUCCESS_CODEX_RAW_STATUSES = new Set(['failed', 'cancelled', 'interrupted']);
const INTERRUPTED_TURN_STATUSES = new Set<unknown>(['cancelled', 'interrupted']);
const CLAUDE_ABORTED_TERMINAL_REASONS = new Set<unknown>(['aborted_streaming', 'aborted_tools']);

export function isInterruptedTurnDone(event: AgentEvent): boolean {
  if (event.type !== 'done') return false;
  const data = event.data as {
    cancelled?: unknown;
    status?: unknown;
    replyDelivered?: unknown;
    replyInterrupted?: unknown;
    terminal_reason?: unknown;
    raw?: { status?: unknown } | null;
  } | null | undefined;
  if (data?.replyDelivered === true) return false;
  return data?.cancelled === true
    || data?.replyInterrupted === true
    || INTERRUPTED_TURN_STATUSES.has(data?.status)
    || INTERRUPTED_TURN_STATUSES.has(data?.raw?.status)
    || CLAUDE_ABORTED_TERMINAL_REASONS.has(data?.terminal_reason);
}

export function resolveProductTerminalOutcome(event: AgentEvent): {
  status: 'done' | 'error';
  finalText: string;
  diagnostic?: string;
} {
  const data = event.data as {
    result?: unknown;
    message?: unknown;
    sdkError?: unknown;
    reason?: unknown;
    status?: unknown;
    stopReason?: unknown;
    cancelled?: unknown;
    raw?: { status?: unknown };
    error?: { message?: unknown };
  } | null | undefined;
  const rawStatus = data?.raw && typeof data.raw === 'object' ? data.raw.status : undefined;
  const failed =
    isTerminalTurnErrorEvent(event) ||
    !isSuccessfulAssistantReplyDoneData(event.data) ||
    (event.type === 'done' &&
      event.source === 'codex' &&
      (data?.cancelled === true ||
        (typeof rawStatus === 'string' && NON_SUCCESS_CODEX_RAW_STATUSES.has(rawStatus))));
  const finalText = typeof data?.result === 'string' && data.result.length > 0 ? data.result : '';
  if (!failed) return { status: 'done', finalText };
  const statusLabel =
    typeof data?.stopReason === 'string' && data.stopReason.trim()
      ? data.stopReason.trim()
      : typeof data?.status === 'string' && data.status.trim()
        ? data.status.trim()
        : typeof rawStatus === 'string' && rawStatus.trim()
          ? rawStatus.trim()
          : data?.cancelled === true
            ? 'cancelled'
            : undefined;
  const diagnostic = [
    data?.message,
    data?.sdkError,
    data?.reason,
    data?.error?.message,
    statusLabel ? `Turn ended with status: ${statusLabel}` : undefined,
  ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return { status: 'error', finalText, diagnostic };
}

export function resolveWorkerTerminalOutcome(event: AgentEvent, product = resolveProductTerminalOutcome(event)) {
  const data = event.data as { type?: unknown; stopReason?: unknown } | null | undefined;
  if (product.status === 'done' && event.type === 'done' && data?.type === 'acp/prompt_end' &&
      (data.stopReason === 'max_tokens' || data.stopReason === 'max_turn_requests')) {
    return { status: 'error' as const, finalText: product.finalText, diagnostic: `Turn ended with status: ${data.stopReason}` };
  }
  return product;
}
