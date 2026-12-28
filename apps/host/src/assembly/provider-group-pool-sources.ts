import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import type { ProviderGroupCooling } from '../../../desktop/src/main/provider-group/cooling.js';
import { readSubscriptionAccountCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { accountProviderId, providerAccounts, resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { apiKeyPoolMember } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { readAccountBinding, readLegacyCodexProviderId, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostPoolSchedulingSources, type HostPoolSchedulingPorts,
  type HostPoolSchedulingSources } from '../agent/wave4/providerGroup/poolSchedulingSourcesCore.js';

export interface HostPoolSchedulingDeps extends Pick<HostPoolSchedulingPorts, 'facts' | 'legacyCanRun' | 'allocator' | 'now' | 'held' | 'holdGeneration'> {
  memoryCooling?(provider: SubscriptionProvider, accountId: string): ProviderGroupCooling | undefined;
}

export function hostProviderGroupPoolSources(deps: HostPoolSchedulingDeps): HostPoolSchedulingSources {
  return createHostPoolSchedulingSources({
    ...deps,
    owner: () => isAppSessionBoundaryPending() || getActiveAppSession().mode === 'signed-out' ? null : activeOwnerScopeKey(),
    resolve: providerId => {
      const ref = resolveSubscriptionPoolProvider(providerId);
      return ref ? { kind: ref.kind, providerId: ref.providerId, ...(ref.apiKey ? { apiKey: true as const } : {}) } : null;
    },
    readPool: provider => readPool(provider),
    accountsOf: (provider, accounts, providerId) => providerAccounts(provider, [...accounts], providerId),
    ownerOf: (provider, accountId) => accountProviderId(provider, accountId),
    cooling: (provider, accountId) => [readSubscriptionAccountCooling()[provider]?.[accountId], deps.memoryCooling?.(provider, accountId)],
    defaultBound: (provider, pool) => isNativeProviderAuthBound(provider, { repair: false })
      && (provider !== 'openai' || pool.legacyCodexDefault === true
        || isNativeProviderAuthSharedSystemCredential(provider, { repair: false })),
    legacyProviderId: accountId => readLegacyCodexProviderId(accountId),
    binding: (key, provider) => readAccountBinding(key, provider),
    apiKeyMember: accountId => apiKeyPoolMember(accountId),
  });
}
