import { readPluginEnginePrefs } from '../../../desktop/src/main/maker-host/plugin-engine-prefs-store.js';
import { readPluginEnginePoolAccountUsages } from '../../../desktop/src/main/plugin-engine-accounts/runtime.js';
import {
  accountProviderId, pinnedOwnAccount, readCreatedSubscriptionProvidersIfReadable, resolveSubscriptionPoolProvider,
} from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readLegacyCodexProviderId, readPool, readOpenAiLegacyAccountsIfReadable } from '../../../desktop/src/main/subscription-accounts/store.js';
import { currentProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { readStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { createSharePolicyInputs, type SharePolicyInputs } from '../agent/wave4/providerSharePolicyInputsCore.js';
import { createShareQuotaInputs, readShareQuotaPool, type SharePoolPlacement, type ShareQuotaInputs } from '../agent/wave4/providerShareQuotaInputsCore.js';

export interface HostShareQuotaInputs extends
  Omit<ShareQuotaInputs, 'pluginEngineSuspended' | 'pluginEnginePoolUsages' | 'pool' | 'readUsage' | 'legacyCodexProvider'> {
  subscriptionLogin: SharePoolPlacement['login'];
}

export interface HostSharePolicyInputs extends Omit<SharePolicyInputs, 'partyUsage'>, HostShareQuotaInputs {
  partyUsageReady(store: Pick<ProviderPartyUsageStore, 'tokenSnapshot'>): boolean;
}

export function createHostSharePolicyInputs(inputs: HostSharePolicyInputs) {
  const { policy, execution } = createSharePolicyInputs({
    ...inputs,
    partyUsage() {
      const store = currentProviderPartyUsageStore();
      return inputs.partyUsageReady(store) ? store : null;
    },
  });
  return { policy, quota: { quota: createHostShareQuotaInputs(inputs) }, execution };
}

export function createHostShareQuotaInputs(inputs: HostShareQuotaInputs) {
  return createShareQuotaInputs({
    ...inputs,
    pluginEngineSuspended: key => readPluginEnginePrefs(key).suspended === true,
    pluginEnginePoolUsages: readPluginEnginePoolAccountUsages,
    pool: id => readShareQuotaPool(id, {
      readable: () => !!readOpenAiLegacyAccountsIfReadable() && !!readCreatedSubscriptionProvidersIfReadable(),
      resolve: resolveSubscriptionPoolProvider,
      read: readPool,
      placement: accountProviderId,
      pinned: pinnedOwnAccount,
      login: (kind, accountId) => inputs.subscriptionLogin(kind, accountId),
    }),
    readUsage: readStoredAccountUsage,
    legacyCodexProvider: readLegacyCodexProviderId,
  });
}
