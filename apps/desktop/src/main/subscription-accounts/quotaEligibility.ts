import type { MenubarSubscriptionInput } from '../menubar/snapshot.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../maker-host/nativeProviderAuthBinding.js';
import { accountProviderId, resolveSubscriptionPoolProvider } from './placement.js';
import { readPool } from './store.js';

export function canReadSubscriptionAccountQuota(provider: SubscriptionProvider, providerId: string, id: string): boolean {
  if (isAppSessionBoundaryPending() || accountProviderId(provider, id) !== providerId) return false;
  const pool = readPool(provider);
  if (pool && (!pool.accounts.some(account => account.id === id) || (pool.disconnected && providerId === provider))) return false;
  if (id !== 'default') return pool !== null;
  return isNativeProviderAuthBound(provider, { repair: false }) && (provider !== 'openai' || !pool || pool.legacyCodexDefault === true
    || isNativeProviderAuthSharedSystemCredential(provider, { repair: false }));
}

export function isReadableProviderQuotaSource(source: MenubarSubscriptionInput, codexAccountConnected: (id: string) => boolean): boolean {
  if (source.device || source.shared) return false;
  if (source.family === 'codex' && source.providerId !== 'openai' && !source.pooled && source.localPoolAccountId === undefined) {
    return !isAppSessionBoundaryPending() && !resolveSubscriptionPoolProvider(source.providerId) && codexAccountConnected(source.providerId);
  }
  return (source.family !== 'claude' && source.family !== 'codex')
    || canReadSubscriptionAccountQuota(source.family === 'claude' ? 'anthropic' : 'openai', source.providerId, source.localPoolAccountId ?? 'default');
}
