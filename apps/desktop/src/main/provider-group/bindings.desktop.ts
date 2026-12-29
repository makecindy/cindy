import { desktopSubscriptionMutation } from '../subscription-accounts/quotaWriterCore.js';
import { isDesktopProviderGroupHostOwned } from './hostOwnedGroup.desktop.js';
import { hostOwnedGroupWrite } from './hostOwnedGroupCore.js';
import {
  completeProviderGroupBindingCleanup,
  listProviderGroupBindingCleanups,
  readProviderGroup,
  type ProviderGroupBindingCleanup,
} from './store.js';
import { createProviderGroupBindings } from './bindings.js';
export type { ProviderGroupBinding, ProviderGroupRef, ProviderGroupRelease } from './bindings.js';
export { ProviderGroupCleanupIncompleteError } from './bindings.js';
const bindings = createProviderGroupBindings({ completeProviderGroupBindingCleanup, listProviderGroupBindingCleanups, readProviderGroup });
export const { MAX_PROVIDER_GROUP_BINDINGS, readProviderGroupBinding, listProviderGroupBindings,
  listRemoteProviderGroupBindings, isProviderGroupReleased, __testing } = bindings;
const groupWrite = <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
  hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation(write));
export const writeProviderGroupBinding = hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, desktopSubscriptionMutation(bindings.writeProviderGroupBinding));
export const markProviderGroupReleased = groupWrite(bindings.markProviderGroupReleased);
export const pruneProviderGroupBindings = groupWrite(bindings.pruneProviderGroupBindings);
