/** Platform assembly for the shared service. */
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { createProviderGroupStore } from './storeCore.js';
import { createProviderGroupStoreView } from './storeViewCore.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
export type { ProviderGroupBindingCleanup } from './storeCore.js';
const store = createProviderGroupStore({
  // Availability revocation reaches Device Link, whose bootstrap also reads groups.
  // Preserve the live import across that cycle instead of capturing an unset port.
  withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
});
export const { onProviderGroupChanged, listProviderGroupBindingCleanups, completeProviderGroupBindingCleanup,
  updateProviderGroup, listProviderGroupReshareCleanups, completeProviderGroupReshareCleanup, __testing } = store;
export const readStoredProviderGroup = store.readProviderGroup;
const view = createProviderGroupStoreView(store);

// Function declarations, as before: the Device Link import cycle may reach them before this module ran.
export function readProviderGroup(providerId: string): ProviderGroupConfig | null {
  return view.readProviderGroup(providerId);
}

export function listProviderGroups(): Record<string, ProviderGroupConfig> {
  return view.listProviderGroups();
}

export function writeProviderGroup(providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null, assertCaller?: () => void) {
  return view.writeProviderGroup(providerId, config, expectedConfig, assertCaller);
}
