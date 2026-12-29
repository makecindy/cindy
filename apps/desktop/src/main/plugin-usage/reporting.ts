import { getAccessToken, getActiveAuthRealm, getCurrentOrganizationId, getCurrentUserId, isLocalMode } from '../authManager.js';
import { isAnalyticsAllowedInMemory } from '../analytics-settings-store.js';
import { isAnalyticsPreferenceWritePending } from '../analyticsSettingsService.js';
import { hasCurrentLegalTermsInMemory } from '../legal-terms-store.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createDesktopPluginMarketApi } from '../plugin-market/api.desktop.js';
import { PluginUsageSendScheduler } from './sendScheduler.js';
import { createPluginUsageReportingCore, type PluginUsageReporting } from './reportingCore.js';

export type { PluginUsageReporting } from './reportingCore.js';

export function createPluginUsageReporting(ownerId: string, scheduler = new PluginUsageSendScheduler()): PluginUsageReporting {
  return createPluginUsageReportingCore({
    ownerId,
    api: createDesktopPluginMarketApi(),
    serverRoot: () => getClientEndpoint('pluginApiBaseUrl'),
    isOwner: () => !isLocalMode() && getCurrentUserId() === ownerId,
    scheduler,
    batchAllowed: hasCurrentLegalTermsInMemory,
    analyticsAllowed: () => !!getAccessToken() && !isAnalyticsPreferenceWritePending() && isAnalyticsAllowedInMemory(),
    realm: getActiveAuthRealm,
    organizationId: getCurrentOrganizationId,
    accessToken: getAccessToken,
    installationPermission: () => {
      if (!getAccessToken() || isAnalyticsPreferenceWritePending() || !isAnalyticsAllowedInMemory()) return null;
      return hasCurrentLegalTermsInMemory() ? 'attributed' : 'legacy';
    },
  });
}
