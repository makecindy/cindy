import type { IMHost } from '@cindy/im';
import { integrationCacheKey, type createIntegrationCache } from '../../cindy-media/integrationCacheCore.js';
import { createLogger } from '../../logger.js';
import { verifiedInboundMediaMime } from './inboundMediaVerify.js';

type Cache = ReturnType<typeof createIntegrationCache>;
type IMHostMediaCache = NonNullable<IMHost['media']>;

export function createImMediaCache(ports: {
  put: Cache['integrationCachePut'];
  get: Cache['integrationCacheGet'];
  pin(hash: string): Promise<void>;
  resolveImage(url: string): string;
  fetchPublicImage?: IMHostMediaCache['fetchRemoteImage'];
}): IMHostMediaCache {
  const log = createLogger('im:media-cache');
  return {
    cacheImage: async ({ integration, token, buffer, mimeType, staging }) => {
      const hit = await ports.put({
        cacheKey: integrationCacheKey(integration, token),
        integration,
        buffer,
        mimeType: verifiedInboundMediaMime(buffer, mimeType, 'image'),
        isCache: staging === true,
      });
      return {
        absPath: hit.absPath,
        url: hit.url,
        mimeType: hit.mimeType,
        ...(staging ? { discard: hit.rollbackRef } : {}),
      };
    },
    cacheMedia: async ({ integration, token, buffer, mimeType }) => {
      const hit = await ports.put({
        cacheKey: integrationCacheKey(integration, token),
        integration,
        buffer,
        mimeType: verifiedInboundMediaMime(buffer, mimeType, 'av'),
        isCache: true,
      });
      return {
        absPath: hit.absPath,
        url: hit.url,
        mimeType: hit.mimeType,
        discard: hit.rollbackRef,
      };
    },
    getCachedImage: async (integration, token, options) => {
      const hit = await ports.get(integrationCacheKey(integration, token));
      if (!hit) return null;
      if (options?.shouldReuse?.() === false) return null;
      try {
        if (!options?.staging) await ports.pin(hit.hash);
      } catch (err) {
        log.warn('im getCachedImage: pinBlob failed', {
          integration,
          hash: hit.hash,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { absPath: hit.absPath, url: hit.url, mimeType: hit.mimeType };
    },
    resolveMediaUrl: (url) => {
      try {
        return url.startsWith('cindy-media://') || url.startsWith('xdt-image://')
          ? ports.resolveImage(url)
          : null;
      } catch {
        return null;
      }
    },
    fetchRemoteImage: ports.fetchPublicImage,
  };
}
