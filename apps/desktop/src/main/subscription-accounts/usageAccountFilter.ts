import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { accountProviderId, pinnedOwnAccount, resolveSubscriptionPoolProvider } from './placement.js';

export function subscriptionUsageAccountFilter(
  providerId?: string,
): (kind: SubscriptionProvider, accountId: string) => boolean {
  if (!providerId) return () => true;
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) {
    if (getActiveCatalog().providers.some(provider => provider.id === providerId)) return () => false;
    throwIpcError('NOT_FOUND', 'Subscription provider does not exist');
  }
  const pinned = ref.providerId === ref.kind ? undefined : pinnedOwnAccount(ref);
  return (kind, accountId) => kind === ref.kind
    && (pinned ? accountId === pinned : accountProviderId(kind, accountId) === ref.providerId);
}
