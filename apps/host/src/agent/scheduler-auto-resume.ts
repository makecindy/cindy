import { schedulerFailureDetail } from '../../../desktop/src/main/maker-ipc/schedulerQueueBridge.ts';

interface DispatchedTurn { sessionInstanceId: string; turnGeneration: number }
interface PendingRun { runId: string; attemptToken: number; error?: string; dispatchedTurn?: DispatchedTurn }
type FailureListener = (error?: string, stopped?: 'during-recovery') => void;

export function createSchedulerAutoResume() {
  const pendingBySession = new Map<string, PendingRun>();
  const listenersByRun = new Map<string, Set<FailureListener>>();
  const runKey = (sessionId: string, runId: string) => JSON.stringify([sessionId, runId]);
  const current = (sessionId: string, runId: string, attemptToken: number) => {
    const pending = pendingBySession.get(sessionId);
    return pending?.runId === runId && pending.attemptToken === attemptToken ? pending : undefined;
  };
  return {
    begin(sessionId: string, runId: string, attemptToken: number, error?: string) {
      pendingBySession.set(sessionId, { runId, attemptToken, error: error ? schedulerFailureDetail(error) : undefined });
    },
    bindDispatch(sessionId: string, runId: string, attemptToken: number, turn: DispatchedTurn) {
      const pending = current(sessionId, runId, attemptToken);
      if (!pending) return undefined;
      pending.dispatchedTurn = turn;
      return () => { if (pending.dispatchedTurn === turn) delete pending.dispatchedTurn; };
    },
    settleDispatched(sessionId: string, runId: string, attemptToken: number) {
      if (current(sessionId, runId, attemptToken)) pendingBySession.delete(sessionId);
    },
    isPending(sessionId: string, runId: string, turn?: Partial<DispatchedTurn>) {
      const pending = pendingBySession.get(sessionId);
      if (pending?.runId !== runId) return false;
      const dispatched = pending.dispatchedTurn;
      return !dispatched || dispatched.sessionInstanceId !== turn?.sessionInstanceId
        || dispatched.turnGeneration !== turn?.turnGeneration;
    },
    fail(sessionId: string, attemptToken?: number, stopped?: 'during-recovery') {
      const pending = pendingBySession.get(sessionId);
      if (!pending || (attemptToken !== undefined && pending.attemptToken !== attemptToken)) return;
      pendingBySession.delete(sessionId);
      for (const listener of [...listenersByRun.get(runKey(sessionId, pending.runId)) ?? []]) listener(pending.error, stopped);
    },
    onFailed(sessionId: string, runId: string, listener: FailureListener) {
      const key = runKey(sessionId, runId);
      const listeners = listenersByRun.get(key) ?? new Set();
      listenersByRun.set(key, listeners.add(listener));
      return () => { if (listeners.delete(listener) && listeners.size === 0) listenersByRun.delete(key); };
    },
  };
}
