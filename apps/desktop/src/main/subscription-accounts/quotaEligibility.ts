import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../maker-host/nativeProviderAuthBinding.js';
import { accountProviderId } from './placement.js';
import { readPool } from './store.js';

export function canReadSubscriptionAccountQuota(provider: SubscriptionProvider, providerId: string, id: string): boolean {
  if (isAppSessionBoundaryPending() || accountProviderId(provider, id) !== providerId) return false;
  const pool = readPool(provider);
  if (pool && (!pool.accounts.some(account => account.id === id) || (pool.disconnected && providerId === provider))) return false;
  if (id !== 'default') return pool !== null;
  return isNativeProviderAuthBound(provider, { repair: false }) && (provider !== 'openai' || !pool || pool.legacyCodexDefault === true
    || isNativeProviderAuthSharedSystemCredential(provider, { repair: false }));
}
