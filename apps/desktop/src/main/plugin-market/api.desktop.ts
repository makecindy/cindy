import { app } from 'electron';

import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import {
  PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
  PluginMarketApi,
} from './api.js';
import { pluginObjectUrlOptions } from './objectUrlPolicy.js';

export function createDesktopPluginMarketApi(): PluginMarketApi {
  return new PluginMarketApi(
    (apiPath, options) => serverApiFetch(apiPath, {
      ...options,
      baseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
      redactErrorDetails: true,
      logLabel: '/api/plugins',
      allowedRedactedErrorCodes: options.allowedRedactedErrorCodes ?? PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES,
    }),
    () => app.getVersion(),
    () => getClientEndpoint('pluginApiBaseUrl'),
    Date.now,
    undefined,
    pluginObjectUrlOptions,
  );
}
