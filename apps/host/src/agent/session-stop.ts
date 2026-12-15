import type { OrcaManualInterruptReason } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostSessionStopPort {
  markManualInterrupt(sessionId: string, reason: OrcaManualInterruptReason): void;
  pauseGoal(sessionId: string): Promise<void> | undefined;
  resetAutoResume(sessionId: string): void;
  isLive(sessionId: string): boolean;
  captureBoundary(sessionId: string): unknown;
  abortTurn(sessionId: string, assertAuthority?: () => void): Promise<void>;
  settlePendingInteractions(sessionId: string, boundary: unknown): void;
}

export interface HostDirectAbortReconcilePort {
  isCurrent(): boolean;
  isTurnRunning(sessionId: string): boolean;
  readLiveTurn(sessionId: string): { session: object; generation: number | null } | undefined;
  reconcileIdle(sessionId: string): void;
}

export const DIRECT_ABORT_RECONCILE_RETRY_MS = 250;

export type HostSessionAbort = (sessionId: unknown, assertAuthority?: () => void) => Promise<void>;

export function requireStopSessionId(value: unknown): string {
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
  return value;
}

export function attemptStopStep<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function startGoalPause(port: Pick<HostSessionStopPort, 'pauseGoal'>, sessionId: string): Promise<void> {
  return attemptStopStep(() => port.pauseGoal(sessionId));
}

export async function settleExplicitStop(action: Promise<unknown>, goalPause: Promise<void>): Promise<void> {
  const [acted, paused] = await Promise.allSettled([action, goalPause]);
  if (acted.status === 'rejected') throw acted.reason;
  if (paused.status === 'rejected') throw paused.reason;
}

export function createHostSessionAbort(port: HostSessionStopPort): HostSessionAbort {
  return async (rawSessionId, assertAuthority) => {
    const sessionId = requireStopSessionId(rawSessionId);
    assertAuthority?.();
    port.markManualInterrupt(sessionId, 'abort_session');
    const goalPause = startGoalPause(port, sessionId);
    if (!port.isLive(sessionId)) {
      port.resetAutoResume(sessionId);
      return settleExplicitStop(Promise.resolve(), goalPause);
    }
    const boundary = port.captureBoundary(sessionId);
    const aborted = attemptStopStep(() => port.abortTurn(sessionId, assertAuthority))
      .finally(() => port.settlePendingInteractions(sessionId, boundary));
    return settleExplicitStop(aborted, goalPause);
  };
}

export function createDirectAbortReconcile(port: HostDirectAbortReconcilePort) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;
  const cancel = (sessionId: string) => {
    clearTimeout(timers.get(sessionId));
    timers.delete(sessionId);
  };
  const reconcile = (sessionId: string, boundary: NonNullable<ReturnType<HostDirectAbortReconcilePort['readLiveTurn']>>) => {
    const current = () => {
      if (disposed || !port.isCurrent()) return false;
      const live = port.readLiveTurn(sessionId);
      return live?.session === boundary.session && live.generation === boundary.generation;
    };
    if (!current() || !port.isTurnRunning(sessionId)) return;
    port.reconcileIdle(sessionId);
    if (!port.isTurnRunning(sessionId)) return;
    const timer = setTimeout(() => {
      if (timers.get(sessionId) !== timer) return;
      timers.delete(sessionId);
      reconcile(sessionId, boundary);
    }, DIRECT_ABORT_RECONCILE_RETRY_MS);
    timer.unref?.();
    timers.set(sessionId, timer);
  };
  return {
    async around(sessionId: string, abort: () => Promise<void>): Promise<void> {
      cancel(sessionId);
      const boundary = port.readLiveTurn(sessionId);
      try {
        await abort();
      } finally {
        if (boundary) reconcile(sessionId, boundary);
      }
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
