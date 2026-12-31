import { readPluginEnginePrefs } from '../../../desktop/src/main/maker-host/plugin-engine-prefs-store.js';
import { readPluginEnginePoolAccountUsages } from '../../../desktop/src/main/plugin-engine-accounts/runtime.js';
import {
  accountProviderId, pinnedOwnAccount, readCreatedSubscriptionProvidersIfReadable, resolveSubscriptionPoolProvider,
} from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readLegacyCodexProviderId, readPool, readOpenAiLegacyAccountsIfReadable } from '../../../desktop/src/main/subscription-accounts/store.js';
import { currentProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { readStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { readHostCodexAccountUsage } from '../agent/codexAccountUsageCore.js';
import { createSharePolicyInputs, type SharePolicyInputs } from '../agent/wave4/providerSharePolicyInputsCore.js';
import {
  createShareQuotaInputs, readShareQuotaPool, shareQuotaLoginTargets, type SharePoolPlacement, type ShareQuotaInputs,
} from '../agent/wave4/providerShareQuotaInputsCore.js';

export interface HostShareQuotaInputs extends
  Omit<ShareQuotaInputs, 'pluginEngineSuspended' | 'pluginEnginePoolUsages' | 'prepareLogins' | 'pool' | 'liveUsage' | 'readUsage' | 'legacyCodexProvider' | 'codexCachedUsage'> {
  prepareLogin(
    kind: SubscriptionProvider,
    accountId: string,
    check: () => void,
    options?: { cacheOnly?: boolean },
  ): Promise<void>;
  subscriptionLogin: SharePoolPlacement['login'];
  subscriptionUsage(
    kind: SubscriptionProvider, accountId: string, login: NonNullable<ReturnType<SharePoolPlacement['login']>>,
  ): ReturnType<ShareQuotaInputs['liveUsage']>;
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
  const placement: SharePoolPlacement = {
    readable: () => !!readOpenAiLegacyAccountsIfReadable() && !!readCreatedSubscriptionProvidersIfReadable(),
    resolve: resolveSubscriptionPoolProvider,
    read: readPool,
    placement: accountProviderId,
    pinned: pinnedOwnAccount,
    login: (kind, accountId) => inputs.subscriptionLogin(kind, accountId),
  };
  return createShareQuotaInputs({
    ...inputs,
    pluginEngineSuspended: key => readPluginEnginePrefs(key).suspended === true,
    pluginEnginePoolUsages: readPluginEnginePoolAccountUsages,
    async prepareLogins(id, check, options) {
      const targets = shareQuotaLoginTargets(id, placement);
      if (targets) {
        const loginOptions = options?.cacheOnly ? { cacheOnly: true } : undefined;
        await Promise.all(targets.accountIds.map(accountId => inputs.prepareLogin(targets.kind, accountId, check, loginOptions)));
      }
    },
    pool: id => readShareQuotaPool(id, placement),
    liveUsage: (kind, { id, identity, generation }) => inputs.subscriptionUsage(kind, id, { usageFingerprint: identity, generation }),
    readUsage: readStoredAccountUsage,
    legacyCodexProvider: readLegacyCodexProviderId,
    codexCachedUsage: id => readHostCodexAccountUsage(id),
  });
}
