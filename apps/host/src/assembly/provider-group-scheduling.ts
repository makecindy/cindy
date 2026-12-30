import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { writeProviderGroupCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { captureProviderManagementScope, withProviderGroupMutation } from '../../../desktop/src/main/provider-group/managementScope.js';
import { createLegacyOpenAiPoolImport } from '../../../desktop/src/main/subscription-accounts/openAiPoolMergeCore.js';
import { isSubscriptionProvider, SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { ProviderGroupSchedulingSources } from '../agent/wave4/providerGroup/schedulingCore.js';
import type { createHostGroupStorage } from './provider-group-storage.js';

type Storage = Pick<ReturnType<typeof createHostGroupStorage>, 'groups' | 'bindings' | 'withWriter'>;

export interface ProviderGroupAccountEvents {
  subscribe(listener: (event: { type?: unknown; channel?: unknown; payload?: unknown }) => void): () => void;
}

export function hostProviderGroupScheduling(events: ProviderGroupAccountEvents, storage: Storage): ProviderGroupSchedulingSources {
  const legacyPool = createLegacyOpenAiPoolImport({
    ownerKey: () => activeOwnerScopeKey(),
    captureScope: () => captureProviderManagementScope(),
    withMutation: task => withProviderGroupMutation(task),
    readStoredGroup: providerId => storage.groups.readProviderGroup(providerId),
    listBindings: () => storage.bindings.listProviderGroupBindings(),
  });
  return {
    onSubscriptionAccountsChanged: listener => events.subscribe(event => {
      if (event.type !== 'plugin_push' || event.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
      const payload = event.payload && typeof event.payload === 'object'
        ? event.payload as { providerId?: unknown; resetAccountId?: unknown; change?: unknown } : null;
      const providerId = payload?.providerId;
      if (!isSubscriptionProvider(providerId)) return;
      const change = payload?.change === 'usage' || payload?.change === 'load' ? payload.change : undefined;
      listener(providerId, typeof payload?.resetAccountId === 'string' ? payload.resetAccountId : undefined, change);
    }),
    async prepareGroup(providerId, check) {
      if (!legacyPool.pending(providerId)) return;
      await storage.withWriter(() => legacyPool.prepare(providerId, check));
    },
    writeCooling: (value, check, recovered) => writeProviderGroupCooling(value, check, recovered),
  };
}
