import { desktopSubscriptionMutation } from '../subscription-accounts/quotaWriterCore.js';
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { isDesktopProviderGroupHostOwned } from './hostOwnedGroup.desktop.js';
import { hostOwnedGroupWrite } from './hostOwnedGroupCore.js';
import { createProviderGroupStore } from './storeCore.js';
import { createProviderGroupStoreView } from './storeViewCore.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
export type { ProviderGroupBindingCleanup } from './storeCore.js';
const store = createProviderGroupStore({
  withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
});
export const { onProviderGroupChanged, notifyProviderGroupChanged, listProviderGroupBindingCleanups, listProviderGroupReshareCleanups, __testing } = store;
const groupWrite = <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
  hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation(write));
export const completeProviderGroupBindingCleanup = groupWrite(store.completeProviderGroupBindingCleanup);
export const completeProviderGroupReshareCleanup = groupWrite(store.completeProviderGroupReshareCleanup);
export const updateProviderGroup = groupWrite(store.updateProviderGroup);
export const readStoredProviderGroup = store.readProviderGroup;
const view = createProviderGroupStoreView(store);

export function readProviderGroup(providerId: string): ProviderGroupConfig | null {
  return view.readProviderGroup(providerId);
}

export function listProviderGroups(): Record<string, ProviderGroupConfig> {
  return view.listProviderGroups();
}

export const writeProviderGroup = hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation(view.writeProviderGroup));
