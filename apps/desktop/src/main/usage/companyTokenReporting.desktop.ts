import { app, net } from 'electron';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { readCompanyTokenReportingPreference } from '../analytics-settings-store.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readByokInferenceBase } from '../model-access/byokCredentials.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import * as auth from '../authManager.js';
import { getClientEndpointForRealm } from '../clientEndpointsService.js';
import { createCompanyTokenReportingCore } from './companyTokenReportingCore.js';

export function createCompanyTokenReporting(
  subscribe: (listener: (personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) => void) => () => void,
) {
  return createCompanyTokenReportingCore({
    storageDir: app.getPath('userData'),
    fetch: (url, init) => net.fetch(url, init),
    getAuthState: () => auth.getAuthState(),
    getAccessToken: () => auth.getAccessToken(),
    getActiveAuthRealm: () => auth.getActiveAuthRealm(),
    onAuthStateChange: (listener) => auth.onAuthStateChange(listener),
    refreshAuth: (options) => auth.refresh(options),
    getAuthApiBaseUrl: (realm) => getClientEndpointForRealm(realm, 'authApiBaseUrl'),
    readPreference: () => readCompanyTokenReportingPreference(),
    subscribePreference: subscribe,
    getActiveCatalog: () => getActiveCatalog(),
    getPluginHarnessRegistry: () => getPluginHarnessRegistry(),
    readByokInferenceBase: (id) => readByokInferenceBase(id),
    effectiveXdGatewayBaseUrl: () => effectiveXdGatewayBaseUrl(),
  });
}
