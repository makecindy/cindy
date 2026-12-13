import { SsrFBlockedError } from '@cindy/browser-control-runtime/ssrf-runtime';
import { app } from 'electron';
import type { WallpaperDownloadProgress } from '../shared/appearanceSettings.js';
import { ingestClientWallpaper } from './cindy-media/ingest.js';
import { resolveHashRef, blobUrl } from './cindy-media/blobStore.desktop.js';
import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import { recycleClientWallpapers } from './cindy-media/recycler.js';
import { getClientEndpoint } from './clientEndpointsService.js';
import { guardedOutboundFetch } from './maker-host/outbound-fetch.desktop.js';
import { readReferencedClientWallpaperUrls } from './custom-wallpaper-settings.js';
import { createDownloader } from './downloader/index.js';
import { createLogger } from './logger.js';

import { createWallpaperAssets } from './wallpaperAssetCore.js';
export { matchesWallpaperVideo } from './wallpaperAssetCore.js';

type ProgressListener = (progress: WallpaperDownloadProgress) => void;
const log = createLogger('wallpaper-assets');
const assets = createWallpaperAssets({
  log,
  download: createDownloader(),
  temp: () => app.getPath('temp'),
  cdn: () => getClientEndpoint('cdnBaseUrl'),
  cached: (hash, ext) => ({ url: blobUrl(hash, ext, 'client-wallpaper'), file: resolveHashRef(hash, ext, 'client-wallpaper').absPath }),
  request: (id, kind, source) => async (url, init) => {
    try {
      return await guardedOutboundFetch(url, { ...init, credentials: 'omit' }, () => {}, {
        targetUrl: source.href,
        allowBenchmarkFakeIp: true,
      });
    } catch (error) {
      let cause: unknown = error;
      let reason = 'Network request failed';
      let code: string | undefined;
      for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
        if (cause instanceof SsrFBlockedError) {
          reason = 'SSRF policy blocked the wallpaper request';
          code = 'SSRF_BLOCKED';
          break;
        }
        const candidate = (cause as NodeJS.ErrnoException).code;
        if (
          candidate &&
          /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|UND_ERR_CONNECT_TIMEOUT)$/.test(
            candidate,
          )
        ) {
          code = candidate;
          reason = 'Wallpaper network request failed';
        }
        cause = cause.cause;
      }
      log.warn('Wallpaper request failed', { wallpaperId: id, kind, reason, code });
      throw error;
    }
  },
  publish: (buffer, kind, ext, assertWritable) => withClientWallpaperLock(async () => {
    assertWritable?.();
    const input = { buffer, mimeType: kind === 'image' ? 'image/webp' as const : 'video/mp4' as const, ...(assertWritable ? { assertStillValid: assertWritable } : {}) };
    const media = await ingestClientWallpaper(input);
    assertWritable?.();
    await recycleClientWallpapers(readReferencedClientWallpaperUrls(), ext, assertWritable).catch(() => undefined);
    return media.url;
  }, assertWritable),
});

export const ensureWallpaperVideo = (
  id: unknown,
  onProgress?: ProgressListener,
  assertWritable?: () => void,
): Promise<string | null> => assets.ensureWallpaperAsset(id, 'video', onProgress, assertWritable);
export const ensureWallpaperImage = (
  id: unknown,
  onProgress?: ProgressListener,
  assertWritable?: () => void,
): Promise<string | null> => assets.ensureWallpaperAsset(id, 'image', onProgress, assertWritable);

export const __testing = { reset: assets.reset };
