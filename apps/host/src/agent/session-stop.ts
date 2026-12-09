import type { OrcaManualInterruptReason } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostSessionStopPort {
  markManualInterrupt(sessionId: string, reason: OrcaManualInterruptReason): void;
  pauseGoal(sessionId: string): Promise<void> | undefined;
  resetAutoResume(sessionId: string): void;
  isLive(sessionId: string): boolean;
  abortTurn(sessionId: string): Promise<void>;
}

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
    return settleExplicitStop(attemptStopStep(() => port.abortTurn(sessionId)), goalPause);
  };
}
