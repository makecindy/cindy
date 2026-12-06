// Route health lives in auxiliaryModelRouteHealthCore.ts (shared with the Node Host). This module
// builds the single Desktop instance; its ports resolve the Desktop modules when called.
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { onAuxiliaryModelSettingsRead } from './auxiliary-model-settings-store.js';
import { getEffectiveAuxiliaryModelChain } from './resolveAuxiliaryModelChain.js';
import { createAuxiliaryModelRouteHealth } from './auxiliaryModelRouteHealthCore.js';

const desktopHealth = createAuxiliaryModelRouteHealth({
  ownerScopeKey: () => activeOwnerScopeKey(),
  ownerPushStamp: () => getActiveDataOwnerPushStamp(),
  isSessionBoundaryPending: () => isAppSessionBoundaryPending(),
  getEffectiveChain: (models) => getEffectiveAuxiliaryModelChain(models),
  onSettingsRead: (listener) => onAuxiliaryModelSettingsRead(listener),
});
type Instance = typeof desktopHealth;

export function setAuxiliaryModelHealthBroadcaster(...args: Parameters<Instance['setAuxiliaryModelHealthBroadcaster']>): void {
  desktopHealth.setAuxiliaryModelHealthBroadcaster(...args);
}

/** Only a real request can claim the next retry, including when no backup exists. */
export function isAuxiliaryModelTemporarilyUnavailable(...args: Parameters<Instance['isAuxiliaryModelTemporarilyUnavailable']>): boolean {
  return desktopHealth.isAuxiliaryModelTemporarilyUnavailable(...args);
}

/** A delayed click must not close a later incident, even for the same owner and session. */
export function dismissAuxiliaryModelNotice(...args: Parameters<Instance['dismissAuxiliaryModelNotice']>): void {
  desktopHealth.dismissAuxiliaryModelNotice(...args);
}

/** Ignore a previous custom chain's conversation attribution even if the same pins are saved again. */
export function captureAuxiliaryHealthObserver(...args: Parameters<Instance['captureAuxiliaryHealthObserver']>): ReturnType<Instance['captureAuxiliaryHealthObserver']> {
  return desktopHealth.captureAuxiliaryHealthObserver(...args);
}

export function recordAuxiliaryModelResult(...args: Parameters<Instance['recordAuxiliaryModelResult']>): void {
  desktopHealth.recordAuxiliaryModelResult(...args);
}

/** Commit the successful probes only after the entire draft is effective. */
export function recoverTestedAuxiliaryRoutes(...args: Parameters<Instance['recoverTestedAuxiliaryRoutes']>): void {
  desktopHealth.recoverTestedAuxiliaryRoutes(...args);
}

/** Connect all Desktop reads (including settings opened without a dispatch) to the same lifecycle. */
export function observeAuxiliarySettingsReads(): void {
  desktopHealth.observeAuxiliarySettingsReads();
}

/** Remove obsolete alerts as soon as the replacement chain becomes effective. */
export function retainAuxiliaryModelRoutes(...args: Parameters<Instance['retainAuxiliaryModelRoutes']>): void {
  desktopHealth.retainAuxiliaryModelRoutes(...args);
}

export function getAuxiliaryModelHealthSnapshot(...args: Parameters<Instance['getAuxiliaryModelHealthSnapshot']>): ReturnType<Instance['getAuxiliaryModelHealthSnapshot']> {
  return desktopHealth.getAuxiliaryModelHealthSnapshot(...args);
}

export const __testing = { reset: () => desktopHealth.resetForTesting() };
