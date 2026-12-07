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

export function isAuxiliaryModelTemporarilyUnavailable(...args: Parameters<Instance['isAuxiliaryModelTemporarilyUnavailable']>): boolean {
  return desktopHealth.isAuxiliaryModelTemporarilyUnavailable(...args);
}

export function dismissAuxiliaryModelNotice(...args: Parameters<Instance['dismissAuxiliaryModelNotice']>): void {
  desktopHealth.dismissAuxiliaryModelNotice(...args);
}

export function captureAuxiliaryHealthObserver(...args: Parameters<Instance['captureAuxiliaryHealthObserver']>): ReturnType<Instance['captureAuxiliaryHealthObserver']> {
  return desktopHealth.captureAuxiliaryHealthObserver(...args);
}

export function recordAuxiliaryModelResult(...args: Parameters<Instance['recordAuxiliaryModelResult']>): void {
  desktopHealth.recordAuxiliaryModelResult(...args);
}

export function recoverTestedAuxiliaryRoutes(...args: Parameters<Instance['recoverTestedAuxiliaryRoutes']>): void {
  desktopHealth.recoverTestedAuxiliaryRoutes(...args);
}

export function observeAuxiliarySettingsReads(): void {
  desktopHealth.observeAuxiliarySettingsReads();
}

export function retainAuxiliaryModelRoutes(...args: Parameters<Instance['retainAuxiliaryModelRoutes']>): void {
  desktopHealth.retainAuxiliaryModelRoutes(...args);
}

export function getAuxiliaryModelHealthSnapshot(...args: Parameters<Instance['getAuxiliaryModelHealthSnapshot']>): ReturnType<Instance['getAuxiliaryModelHealthSnapshot']> {
  return desktopHealth.getAuxiliaryModelHealthSnapshot(...args);
}

export const __testing = { reset: () => desktopHealth.resetForTesting() };
