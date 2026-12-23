import {
  createProviderShareExecutorRouteCore, type ExecutorRouteScope,
} from '../agent/wave4/providerShareExecutorRouteCore.js';

export function createHostShareRouteDecision(live: () => ExecutorRouteScope | null) {
  return createProviderShareExecutorRouteCore(live);
}
