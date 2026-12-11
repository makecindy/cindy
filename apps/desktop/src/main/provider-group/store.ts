import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { createProviderGroupStore } from './storeCore.js';
import { createProviderGroupStoreView } from './storeViewCore.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
export type { ProviderGroupBindingCleanup } from './storeCore.js';
const store = createProviderGroupStore({
  withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
});
export const { onProviderGroupChanged, listProviderGroupBindingCleanups, completeProviderGroupBindingCleanup,
  updateProviderGroup, listProviderGroupReshareCleanups, completeProviderGroupReshareCleanup, __testing } = store;
export const readStoredProviderGroup = store.readProviderGroup;
const view = createProviderGroupStoreView(store);

export function readProviderGroup(providerId: string): ProviderGroupConfig | null {
  return view.readProviderGroup(providerId);
}

export function listProviderGroups(): Record<string, ProviderGroupConfig> {
  return view.listProviderGroups();
}

export function writeProviderGroup(providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null, assertCaller?: () => void) {
  return view.writeProviderGroup(providerId, config, expectedConfig, assertCaller);
}
