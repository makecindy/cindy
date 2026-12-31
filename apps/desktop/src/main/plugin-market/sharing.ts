import { getBuildClientEndpoint } from '../clientEndpointsService.js';
import * as auth from '../authManager.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { rememberIssuedClipboardText } from '../textClipboard.js';
import { prepareMarketShare, readMarketSharePreview, resolvePluginShareDeepLink } from './stage5MarketShareCore.js';

export function readPublicPluginShare(url: string) {
  return readMarketSharePreview({ baseUrl: () => getBuildClientEndpoint('shareBaseUrl'), request: serverApiFetch }, url);
}

export function resolvePublicOrLocalPluginShareDeepLink(url: string) {
  return resolvePluginShareDeepLink({ baseUrl: () => getBuildClientEndpoint('shareBaseUrl'), request: serverApiFetch }, url);
}

export function preparePluginShare(pluginId: unknown, options?: unknown) {
  return prepareMarketShare({
    serverError: ServerApiError, session: auth.getAuthState, realm: auth.getActiveAuthRealm, token: auth.getAccessToken, refresh: auth.refresh,
    baseUrl: () => getBuildClientEndpoint('shareBaseUrl'), region: CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn',
    request: serverApiFetch, allowClipboard: rememberIssuedClipboardText,
  }, pluginId, options);
}
