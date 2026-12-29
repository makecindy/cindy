import { createAuxiliaryModelChainResolver } from './resolveAuxiliaryModelChainCore.js';
import { isAuxiliaryModelCustomized, readAuxiliaryModelSettings } from './auxiliary-model-settings-store.js';
import { expandAuxiliaryRouteRef, expandAuxiliaryRouteRefStable } from './auxiliaryRouteRefs.js';

export type { AuxiliaryModelChainSource, EffectiveAuxiliaryModelChain } from './resolveAuxiliaryModelChainCore.js';

const desktopResolver = createAuxiliaryModelChainResolver({
  readAuxiliaryModelSettings: (...args) => readAuxiliaryModelSettings(...args),
  expandRouteRef: (routeId) => expandAuxiliaryRouteRef(routeId),
  expandRouteRefStable: (routeId) => expandAuxiliaryRouteRefStable(routeId),
});
type Instance = typeof desktopResolver;

export function getEffectiveAuxiliaryModelChain(...args: Parameters<Instance['getEffectiveAuxiliaryModelChain']>): ReturnType<Instance['getEffectiveAuxiliaryModelChain']> {
  return desktopResolver.getEffectiveAuxiliaryModelChain(...args);
}

export function getEffectiveAuxiliaryModelChainSnapshot(...args: Parameters<Instance['getEffectiveAuxiliaryModelChainSnapshot']>): ReturnType<Instance['getEffectiveAuxiliaryModelChainSnapshot']> {
  return desktopResolver.getEffectiveAuxiliaryModelChainSnapshot(...args);
}

export function getEffectiveAuxiliaryModelRefs(...args: Parameters<Instance['getEffectiveAuxiliaryModelRefs']>): ReturnType<Instance['getEffectiveAuxiliaryModelRefs']> {
  return desktopResolver.getEffectiveAuxiliaryModelRefs(...args);
}

export { isAuxiliaryModelCustomized };

export function getEffectiveAuxiliaryModelLabel(): string | null {
  return desktopResolver.getEffectiveAuxiliaryModelLabel();
}

export function formatAuxiliaryModelRefLabel(...args: Parameters<Instance['formatAuxiliaryModelRefLabel']>): ReturnType<Instance['formatAuxiliaryModelRefLabel']> {
  return desktopResolver.formatAuxiliaryModelRefLabel(...args);
}

export function parsedAuxiliaryModelRefs(...args: Parameters<Instance['parsedAuxiliaryModelRefs']>): ReturnType<Instance['parsedAuxiliaryModelRefs']> {
  return desktopResolver.parsedAuxiliaryModelRefs(...args);
}
