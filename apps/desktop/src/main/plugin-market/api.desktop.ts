/**
 * Desktop wiring for the shared (Electron-free) plugin market client.
 *
 * The client itself lives in api.ts so the Node Host can reuse the same request
 * shaping and parsers. This module supplies the desktop-only pieces: the
 * authenticated fetch with its redacted log label, the app version header, the
 * endpoint from the client endpoint manifest, and the local dev object-URL policy.
 */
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
      // Plugin market paths carry the user's Plugin IDs; keep them out of local logs.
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
