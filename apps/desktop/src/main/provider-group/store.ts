import { desktopSubscriptionMutation } from '../subscription-accounts/quotaWriterCore.js';
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { createProviderGroupStore } from './storeCore.js';
import { createProviderGroupStoreView } from './storeViewCore.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
export type { ProviderGroupBindingCleanup } from './storeCore.js';
const store = createProviderGroupStore({
  withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
});
export const { onProviderGroupChanged, listProviderGroupBindingCleanups, listProviderGroupReshareCleanups, __testing } = store;
export const completeProviderGroupBindingCleanup = desktopSubscriptionMutation(store.completeProviderGroupBindingCleanup);
export const completeProviderGroupReshareCleanup = desktopSubscriptionMutation(store.completeProviderGroupReshareCleanup);
export const updateProviderGroup = desktopSubscriptionMutation(store.updateProviderGroup);
export const readStoredProviderGroup = store.readProviderGroup;
const view = createProviderGroupStoreView(store);

export function readProviderGroup(providerId: string): ProviderGroupConfig | null {
  return view.readProviderGroup(providerId);
}

export function listProviderGroups(): Record<string, ProviderGroupConfig> {
  return view.listProviderGroups();
}

export const writeProviderGroup = desktopSubscriptionMutation(view.writeProviderGroup);
