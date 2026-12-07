/** Production wiring of the plugin market server icon cache (cindy-media + guarded HTTPS download). */
import { getActiveAppSession } from '../appSessionState.js';
import { integrationCacheGet, integrationCachePut } from '../cindy-media/integrationCache.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { captureRemoteMediaOwner } from '../device-link/remoteMediaPersistentCache.js';
import { fetchPublicImageBytes } from '../im/publicImageFetch.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  createPluginMarketServerIconCache,
  PLUGIN_MARKET_ICON_CACHE,
  PLUGIN_MARKET_ICON_MAX_BYTES,
} from './serverIconCache.js';

const SERVER_ICON_FETCH_TIMEOUT_MS = 15_000;

export const pluginMarketServerIconCache = createPluginMarketServerIconCache({
  scope: () => {
    const session = getActiveAppSession();
    const assertCurrent = captureRemoteMediaOwner();
    const db = getDbClient().drizzle;
    return {
      key: `${session.mode}:${session.dataOwnerId ?? ''}`,
      get: async (cacheKey) => {
        assertCurrent();
        return (await integrationCacheGet(cacheKey, db))?.url ?? null;
      },
      put: async (cacheKey, bytes, mimeType) => {
        assertCurrent();
        return (
          await integrationCachePut(
            {
              cacheKey,
              integration: PLUGIN_MARKET_ICON_CACHE,
              buffer: bytes,
              mimeType,
              assertStillValid: assertCurrent,
            },
            db,
          )
        ).url;
      },
    };
  },
  fetchPublic: (url) =>
    fetchPublicImageBytes(url, PLUGIN_MARKET_ICON_MAX_BYTES, undefined, {
      timeoutMs: SERVER_ICON_FETCH_TIMEOUT_MS,
    }),
  sniff: (bytes) => sniffMediaMime(bytes),
});
