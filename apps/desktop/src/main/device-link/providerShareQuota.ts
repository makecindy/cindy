import type { ProviderShareQuotaAccount, ProviderShareQuotaAccountResult } from '../../shared/providerShareInsights.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getAuthState } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { readPluginEnginePrefs } from '../maker-host/plugin-engine-prefs-store.js';
import { readPluginEnginePoolAccountUsages } from '../plugin-engine-accounts/runtime.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { invokeProviderManagement } from '../provider-group/managementClient.js';
import { readProviderGroup } from '../provider-group/store.js';
import { readSubscriptionPoolAccountUsages } from '../subscription-accounts/runtime.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import {
  readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
  triggerClaudeAccountUsageRefresh,
} from '../usage/claudeAccountUsage.js';
import { readCodexAccountUsageSnapshot } from '../usageBroadcaster.js';
import {
  readClaudeSubscriptionUsageSnapshotForDeviceLink,
  readXaiSubscriptionUsageSnapshotForDeviceLink,
  readCodexRateLimitsForHost,
} from '../maker-ipc/usage.js';
import { remoteBackgroundInvoke } from './index.js';
import { createProviderShareQuotaAccounts, type ProviderShareQuotaReadOptions } from './providerShareQuotaAccountCore.js';
import { createProviderShareGroupQuotaReader, type ProviderShareGroupQuotaSources } from './providerShareGroupQuotaCore.js';

const quotaAccounts = createProviderShareQuotaAccounts({
  captureManagement: () => captureProviderManagementScope(),
  scopeKey: () => JSON.stringify([activeOwnerScopeKey(),
    getClientEndpoint('deviceLinkApiBaseUrl'), getClientEndpoint('modelAccessApiBaseUrl')]),
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  pluginEngineSuspended: (key) => readPluginEnginePrefs(key).suspended === true,
  pluginEnginePoolUsages: (providerId, options) => readPluginEnginePoolAccountUsages(providerId, options),
  subscriptionPoolUsages: (providerId, options) => readSubscriptionPoolAccountUsages(providerId, options),
  claudeSubscriptionUsage: (...input) => readClaudeSubscriptionUsageSnapshotForDeviceLink(...input),
  xaiSubscriptionUsage: (providerId) => readXaiSubscriptionUsageSnapshotForDeviceLink(providerId),
  codexRateLimits: (providerId) => readCodexRateLimitsForHost(providerId),
  codexCachedUsage: (providerId) => readCodexAccountUsageSnapshot(providerId),
  personalCloudMember: () => {
    const auth = getAuthState();
    return auth.mode === 'cloud' && auth.user?.membershipKind === 'personal';
  },
  creditUsage: () => serverApiFetch<unknown>('/api/model-access/credit-usage', {
    timeoutMs: 20_000,
    redactErrorDetails: true,
    baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
  }),
  refreshClaudeAccountUsage: (force) => triggerClaudeAccountUsageRefresh(force),
  claudeAccountUsage: () => readClaudeAccountUsageSnapshot(),
  claudeAccountQuotaClear: () => readClaudeAccountQuotaClear(),
  now: () => Date.now(),
});

export function readProviderShareQuotaAccount(providerId: string): Promise<ProviderShareQuotaAccount> {
  return quotaAccounts.account(providerId);
}

export function readProviderShareQuotaAccounts(
  providerId: string,
  options?: ProviderShareQuotaReadOptions,
): Promise<ProviderShareQuotaAccount[]> {
  return quotaAccounts.accounts(providerId, options);
}

export function readProviderShareQuotaAccountResult(providerId: string): Promise<ProviderShareQuotaAccountResult> {
  return quotaAccounts.result(providerId);
}

export function createDesktopShareQuotaReader(readReshare: ProviderShareGroupQuotaSources['readReshare']) {
  return createProviderShareGroupQuotaReader({
    quotaAccounts,
    readReshare,
    readGroup: providerId => readProviderGroup(providerId),
    remoteAccounts: async (deviceId, providerId) => await invokeProviderManagement(
      remoteBackgroundInvoke,
      deviceId,
      { action: 'manage-share', command: { action: 'quota-account', providerId } },
    ) as ProviderShareQuotaAccountResult,
  });
}
