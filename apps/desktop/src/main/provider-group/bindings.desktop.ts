import { desktopSubscriptionMutation } from '../subscription-accounts/quotaWriterCore.js';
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
export const writeProviderGroupBinding = desktopSubscriptionMutation(bindings.writeProviderGroupBinding);
export const markProviderGroupReleased = desktopSubscriptionMutation(bindings.markProviderGroupReleased);
export const pruneProviderGroupBindings = desktopSubscriptionMutation(bindings.pruneProviderGroupBindings);
