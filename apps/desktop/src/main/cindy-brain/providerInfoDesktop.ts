import type { GhostProviderInfoRequest } from '@cindy/plugin-protocol';
import { getDeviceId } from '../authManager.js';
import { findReceivedShare } from '../device-link/providerShareGuest.js';
import { peekMeteredProviderAccountUsage } from '../maker-host/provider-account-usage.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { getQuotaOverviewService } from '../quota-overview/service.js';
import { listSubscriptionPoolSources, readCachedSubscriptionPoolUsage, readSessionBoundSubscriptionAccount } from '../subscription-accounts/runtime.js';
import {
  readClaudeSubscriptionUsageSnapshot, readCodexAccountUsageSnapshot, readXaiSubscriptionUsageSnapshot,
} from '../usageBroadcaster.js';
import { readProviderInfo, type ProviderInfoPorts } from './providerInfoReadCore.js';
import type { ProviderInfoReading } from './providerInfoSlot.js';

const desktopSources = (): ProviderInfoPorts => ({
  deviceId: getDeviceId,
  overview: () => getQuotaOverviewService().latest(),
  shares: { find: findReceivedShare, quota: shareId => getQuotaOverviewService().cachedSharedQuota(shareId) },
  listProviders: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({
    allowSideEffects: false, snapshotOnly: true,
  }),
  pluginEngines: listPluginEngineViews,
  savedCapacity: true,
  payAsYouGo: () => false,
  boundAccount: readSessionBoundSubscriptionAccount,
  poolSources: listSubscriptionPoolSources,
  poolUsage: readCachedSubscriptionPoolUsage,
  codexUsage: readCodexAccountUsageSnapshot,
  claudeUsage: readClaudeSubscriptionUsageSnapshot,
  xaiUsage: readXaiSubscriptionUsageSnapshot,
  meteredUsage: peekMeteredProviderAccountUsage,
});

export function readDesktopProviderInfo(query: GhostProviderInfoRequest): Promise<ProviderInfoReading | null> {
  return readProviderInfo(query, desktopSources());
}
