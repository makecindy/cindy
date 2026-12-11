import { app } from 'electron';

import { getClientEndpoint } from '../clientEndpointsService.js';
import { getAccessToken } from '../authManager.js';
import { ServerApiError, serverApiFetch } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
  PluginMarketApi,
  type Fetcher,
} from './api.js';
import { pluginObjectUrlOptions } from './objectUrlPolicy.js';
import { marketOperation, refreshMarketCredential } from './stage5MarketCatalogCore.js';

const fetchMarket: Fetcher = async (apiPath, options) => {
  const fetchOptions = {
    ...options,
    baseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
    redactErrorDetails: true,
    logLabel: '/api/plugins',
    allowedRedactedErrorCodes: options.allowedRedactedErrorCodes ?? PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
  };
  const operation = marketOperation();
  if (!operation || !options.skipAutoRefresh || options.token !== undefined) return serverApiFetch(apiPath, fetchOptions);
  operation.check();
  const token = getAccessToken();
  if (!token) return serverApiFetch(apiPath, { ...fetchOptions, token: null });
  try {
    return await serverApiFetch(apiPath, { ...fetchOptions, token,
      allowedRedactedErrorCodes: [...fetchOptions.allowedRedactedErrorCodes, 'TOKEN_EXPIRED'],
    });
  } catch (error) {
    operation.check();
    if (!(error instanceof ServerApiError) || error.statusCode !== 401 || error.code !== 'TOKEN_EXPIRED') throw error;
    if (!(await refreshMarketCredential(operation.check, async () => false)))
      throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to read the plugin market');
    const refreshedToken = getAccessToken();
    if (!refreshedToken) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to read the plugin market');
    return serverApiFetch(apiPath, { ...fetchOptions, token: refreshedToken });
  }
};

export function createDesktopPluginMarketApi(): PluginMarketApi {
  return new PluginMarketApi(
    fetchMarket,
    () => app.getVersion(),
    () => getClientEndpoint('pluginApiBaseUrl'),
    Date.now,
    undefined,
    pluginObjectUrlOptions,
  );
}
