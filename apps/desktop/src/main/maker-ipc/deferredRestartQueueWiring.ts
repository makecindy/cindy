export const DEFERRED_RESTART_WAKE_REASON = 'deferred-codex-restart-settled';

export function createDeferredRestartQueueGate(deps: {
  hasPendingCredentialSwitchEntry: (sessionId: string) => boolean;
  isSessionRestarting: (sessionId: string) => boolean;
}): (sessionId: string) => boolean {
  return (sessionId) => {
    if (deps.hasPendingCredentialSwitchEntry(sessionId)) return true;
    return deps.isSessionRestarting(sessionId);
  };
}

export function createDeferredRestartSettledWake(deps: {
  wakeSession: (sessionId: string, reason: string) => void;
}): (sessionIds: string[]) => void {
  return (sessionIds) => {
    for (const sessionId of sessionIds) {
      deps.wakeSession(sessionId, DEFERRED_RESTART_WAKE_REASON);
    }
  };
}
