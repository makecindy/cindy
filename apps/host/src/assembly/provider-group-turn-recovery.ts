import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import type { InterruptedTurnAutoResumeGuard } from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.js';
import {
  createHostGroupTurnRecovery,
  type HostGroupTurnRecovery,
  type HostGroupTurnRecoveryPorts,
} from '../agent/wave4/providerGroup/groupTurnRecoveryCore.js';

export const HOST_GROUP_SWITCH_HOLD_MAX_MS = 3 * 60_000;

export interface HostGroupTurnRecoverySources
  extends Pick<HostGroupTurnRecoveryPorts, 'executor' | 'canRetry' | 'isWorker' | 'acceptsAccountsExhausted'
    | 'coordinator' | 'waitForReset' | 'held' | 'scheduler' | 'log'> {
  guard: Pick<InterruptedTurnAutoResumeGuard, 'isBudgetExhausted' | 'claimExternalAutomaticRecovery' | 'releaseExternalAutomaticRecovery'>;
  inputQueue: { profileHoldGeneration(): number };
}

export function createHostGroupTurnRecoveryAssembly(sources: HostGroupTurnRecoverySources): HostGroupTurnRecovery {
  return createHostGroupTurnRecovery({
    executor: () => sources.executor(),
    canRetry: (sessionId, signals, worker) => sources.canRetry(sessionId, signals, worker),
    isWorker: (item) => sources.isWorker(item),
    acceptsAccountsExhausted: (item) => sources.acceptsAccountsExhausted(item),
    get coordinator() { return sources.coordinator; },
    waitForReset: (sessionId, signals, token, recovery, pending) => sources.waitForReset(sessionId, signals, token, recovery, pending),
    scheduler: sources.scheduler,
    held: sources.held,
    log: sources.log,
    ownerKey: activeOwnerScopeKey,
    holdGeneration: () => sources.inputQueue.profileHoldGeneration(),
    budget: {
      isExhausted: (sessionId) => sources.guard.isBudgetExhausted(sessionId),
      claim: (sessionId) => sources.guard.claimExternalAutomaticRecovery(sessionId).action === 'allow',
      release: (sessionId) => { sources.guard.releaseExternalAutomaticRecovery(sessionId); },
    },
    holdMaxMs: HOST_GROUP_SWITCH_HOLD_MAX_MS,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  });
}
