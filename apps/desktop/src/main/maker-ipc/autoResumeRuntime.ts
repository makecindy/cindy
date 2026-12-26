import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { AutoResumeBookkeeping, type AutoResumeBookkeepingDeps } from './autoResumeBookkeeping.js';
import {
  InterruptedTurnAutoResumeGuard,
  type InterruptedTurnAutoResumeGuardDeps,
} from './interruptedTurnAutoResume.js';
import {
  SilentStopAutoResumeGuard,
  type SilentStopAutoResumeGuardDeps,
} from './silentStopAutoResume.js';

export interface AutoResumeRuntimePorts {
  isSilentStopAutoResumeEnabled: () => boolean;
  isInterruptedTurnAutoResumeEnabled: (sessionId: string) => boolean;
  guardLog: SilentStopAutoResumeGuardDeps['log'] & InterruptedTurnAutoResumeGuardDeps['log'];
  bookkeeping: Omit<AutoResumeBookkeepingDeps, 'rollbackGuardPendingResume'>;
  restoreAutoResumeRecovery: (
    sessionId: string,
    clientId: string,
    attemptToken: number | null,
  ) => boolean;
  finishScheduledUsageLimitWait: (sessionId: string, retryClientId: string) => void;
  settleProviderGroupContinuation: (sessionId: string, dispatched: boolean, restoredRecovery?: boolean) => void;
}

export function forwardAutoResumeAbandon(
  current: () => { abandonAutoResume: AutoResumeBookkeepingDeps['abandonTakeover'] } | null,
): AutoResumeBookkeepingDeps['abandonTakeover'] {
  return (...args) => current()?.abandonAutoResume(...args);
}

export function createAutoResumeRuntime(ports: AutoResumeRuntimePorts) {
  const silentStopAutoResumeGuard = new SilentStopAutoResumeGuard({
    isEnabled: ports.isSilentStopAutoResumeEnabled,
    log: ports.guardLog,
  });
  const interruptedTurnAutoResumeGuard = new InterruptedTurnAutoResumeGuard({
    isEnabled: ports.isInterruptedTurnAutoResumeEnabled,
    log: ports.guardLog,
  });

  const autoResumeBookkeeping = new AutoResumeBookkeeping({
    ...ports.bookkeeping,
    rollbackGuardPendingResume: (sessionId, attemptToken) => {
      if (typeof attemptToken === 'number') {
        interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, attemptToken);
      }
    },
  });

  function autoResumeAttemptToken(item: AgentInputQueuedMessage): number | null {
    if (
      item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ||
      item.autoResumeInfo?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON
    ) return null;
    const value = item.autoResumeInfo?.sessionTotal;
    return item.autoResume === true && typeof value === 'number' ? value : null;
  }

  function settleUndispatchedAutoResumeOutcome(
    sessionId: string,
    item: AgentInputQueuedMessage,
    attemptToken: number,
  ): boolean {
    return autoResumeBookkeeping.settleOutcomeForClient(
      sessionId,
      attemptToken,
      item.clientId,
      'failed',
    );
  }

  function settleUndispatchedInterruptedAutoResume(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): boolean {
    if (
      item.autoResume === true &&
      (item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ||
        item.autoResumeInfo?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON)
    ) {
      const restored = ports.restoreAutoResumeRecovery(sessionId, item.clientId, null);
      ports.finishScheduledUsageLimitWait(sessionId, item.clientId);
      ports.settleProviderGroupContinuation(sessionId, false, restored);
      return false;
    }
    const attemptToken = autoResumeAttemptToken(item);
    if (attemptToken === null) return false;
    const ownsAttempt = autoResumeBookkeeping.hasPendingLifecycleForClient(
      sessionId,
      attemptToken,
      item.clientId,
    );
    const restored = ports.restoreAutoResumeRecovery(sessionId, item.clientId, attemptToken);
    settleUndispatchedAutoResumeOutcome(sessionId, item, attemptToken);
    if (!ownsAttempt) return false;
    interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, attemptToken);
    autoResumeBookkeeping.finalizeSuppressedError(sessionId, attemptToken, {
      surfaceBanner: restored,
      restoredRecovery: restored,
    });
    return true;
  }

  return {
    silentStopAutoResumeGuard,
    interruptedTurnAutoResumeGuard,
    autoResumeBookkeeping,
    autoResumeAttemptToken,
    settleUndispatchedInterruptedAutoResume,
  };
}
