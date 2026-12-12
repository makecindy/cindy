import { SsrFBlockedError } from '@cindy/browser-control-runtime/ssrf-runtime';
import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import manifest from '../shared/wallpaper-video-manifest.json';
import type { WallpaperDownloadProgress } from '../shared/appearanceSettings.js';
import { ingestClientWallpaper } from './cindy-media/ingest.js';
import { resolveHashRef, blobUrl } from './cindy-media/blobStore.desktop.js';
import { withClientWallpaperLock } from './cindy-media/clientWallpaperLock.js';
import { recycleClientWallpapers } from './cindy-media/recycler.js';
import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { getClientEndpoint } from './clientEndpointsService.js';
import { guardedOutboundFetch } from './maker-host/outbound-fetch.desktop.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { readReferencedClientWallpaperUrls } from './custom-wallpaper-settings.js';
import { createDownloader } from './downloader/index.js';
import { createDownloadProgressReporter } from './downloader/progressReporter.js';
import {
  parseParallaxWallpaperScene,
  type ParallaxCameraSpec,
  type ParallaxLayerMotion,
} from '@cindy/maker-shared/parallax-wallpaper';
import { createLogger } from './logger.js';

type OfficialWallpaper = keyof typeof manifest;
type Asset = { sha256: string; bytes: number };
type ManifestParallaxLayer = Asset & {
  z: number;
  blur?: number;
  opacity?: number;
  motion?: ParallaxLayerMotion;
};
type ManifestParallax = {
  width: number;
  height: number;
  focus: number;
  focalLength: number;
  baseZoom: number;
  camera: ParallaxCameraSpec;
  bytes: number;
  layers: readonly ManifestParallaxLayer[];
};
type ProgressBytes = Pick<WallpaperDownloadProgress, 'loaded' | 'total' | 'download'>;
type Transfer = {
  promise: Promise<string | null>;
  progress: ProgressBytes;
  listeners: Set<(progress: ProgressBytes) => void>;
};
type ProgressListener = (progress: WallpaperDownloadProgress) => void;
const pending = new Map<string, Transfer>();
const download = createDownloader();
const log = createLogger('wallpaper-assets');

function isOfficialWallpaper(id: unknown): id is OfficialWallpaper {
  return typeof id === 'string' && Object.hasOwn(manifest, id);
}

export function matchesWallpaperVideo(bytes: Buffer, asset: Asset): boolean {
  return (
    bytes.length === asset.bytes &&
    createHash('sha256').update(bytes).digest('hex') === asset.sha256
  );
}

async function ensureWallpaperAsset(
  id: unknown,
  kind: 'image' | 'video',
  onProgress?: ProgressListener,
): Promise<string | null> {
  if (!isOfficialWallpaper(id)) throwIpcError('INVALID_PARAMS', 'Unsupported wallpaper');
  const entry = manifest[id];
  if (entry.delivery !== 'cdn') return null;
  const asset = kind === 'image' ? entry.image : 'sha256' in entry ? entry : null;
  if (!asset) return null;
  const ext = kind === 'image' ? '.webp' : '.mp4';
  const key = asset.sha256 + ext;
  let transfer = pending.get(key);
  if (!transfer) {
    const progress: ProgressBytes = { loaded: 0, total: asset.bytes };
    const listeners = new Set<(progress: ProgressBytes) => void>();
    const reporter = createDownloadProgressReporter({
      initialPhase: 'downloading',
      total: asset.bytes,
      throttleMs: 0,
      emit: () => undefined,
    });
    const report = (loaded: number) => {
      progress.loaded = Number.isFinite(loaded) ? Math.max(0, Math.min(loaded, asset.bytes)) : 0;
      progress.download = reporter.snapshot();
      for (const listener of listeners) listener({ ...progress });
    };
    const operation = (async () => {
      let temporaryDirectory: string | undefined;
      try {
        const url = blobUrl(asset.sha256, ext, 'client-wallpaper');
        const cachedPath = resolveHashRef(asset.sha256, ext, 'client-wallpaper').absPath;
        const cached = await readBoundedFileNoFollow(cachedPath, asset.bytes).catch(() => null);
        if (cached && matchesWallpaperVideo(cached, asset)) {
          reporter.setPhase('completed');
          report(asset.bytes);
          return url;
        }

        const base = getClientEndpoint('cdnBaseUrl');
        if (!base) throw new Error('Wallpaper CDN unavailable');
        const source = new URL(base.replace(/\/+$/, '') + '/wallpapers/' + key);
        if (source.protocol !== 'https:' || source.username || source.password)
          throw new Error('Invalid wallpaper CDN');
        temporaryDirectory = await fs.mkdtemp(path.join(app.getPath('temp'), 'cindy-wallpaper-'));
        const targetPath = path.join(temporaryDirectory, key);
        await download({
          url: source.href,
          targetPath,
          sha256: asset.sha256,
          expectedSize: asset.bytes,
          maxBytes: asset.bytes,
          redirect: 'error',
          isUrlAllowed: (candidate) => candidate === source.href,
          request: async (url, init) => {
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
          resume: false,
          retry: { maxAttempts: 3 },
          timeout: { totalMs: 120_000 },
          logger: log,
          onProgress: (event) => {
            reporter.callbacks.onProgress(event);
            report(event.loaded);
          },
          onRetry: (event) => {
            reporter.callbacks.onRetry(event);
            report(0);
          },
        });
        const bytes = await readBoundedFileNoFollow(targetPath, asset.bytes);
        if (!bytes || !matchesWallpaperVideo(bytes, asset))
          throw new Error('Invalid wallpaper download');
        const published = await withClientWallpaperLock(async () => {
          const media = await ingestClientWallpaper({
            buffer: bytes,
            mimeType: kind === 'image' ? 'image/webp' : 'video/mp4',
          });
          await recycleClientWallpapers(readReferencedClientWallpaperUrls(), ext).catch(
            () => undefined,
          );
          return media.url;
        });
        reporter.setPhase('completed');
        report(asset.bytes);
        return published;
      } catch {
        log.warn('Wallpaper unavailable; keeping the preview');
        return null;
      } finally {
        if (temporaryDirectory)
          await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    })().finally(() => pending.delete(key));
    transfer = { promise: operation, progress, listeners };
    pending.set(key, transfer);
  }
  const notify = (progress: ProgressBytes) => {
    try {
      onProgress?.({ wallpaperId: id, kind, ...progress });
    } catch {
    }
  };
  if (onProgress) {
    transfer.listeners.add(notify);
    notify({ ...transfer.progress });
  }
  try {
    return await transfer.promise;
  } finally {
    transfer.listeners.delete(notify);
  }
}

function buildOfficialParallaxSceneBuffer(parallax: ManifestParallax): Buffer | null {
  const raw = {
    version: 1,
    width: parallax.width,
    height: parallax.height,
    focus: parallax.focus,
    focalLength: parallax.focalLength,
    baseZoom: parallax.baseZoom,
    camera: parallax.camera,
    layers: parallax.layers.map((layer) => ({
      file: blobUrl(layer.sha256, '.webp', 'client-wallpaper'),
      z: layer.z,
      ...(layer.blur !== undefined ? { blur: layer.blur } : {}),
      ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
      ...(layer.motion ? { motion: layer.motion } : {}),
    })),
  };
  const parsed = parseParallaxWallpaperScene(raw, { fileMode: 'cindy-media' });
  if (!parsed) return null;
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

async function ensureSingleCdnBlob(
  id: OfficialWallpaper,
  kind: 'image' | 'video' | 'parallax',
  asset: Asset,
  ext: '.webp' | '.mp4',
  temporaryDirectory: string,
  onByteProgress: (loaded: number, speedBps: number) => void,
  onRetryAttempt: (event: { attempt: number; delayMs: number; cause: Error }) => void,
): Promise<Buffer> {
  const cachedPath = resolveHashRef(asset.sha256, ext, 'client-wallpaper').absPath;
  const cached = await readBoundedFileNoFollow(cachedPath, asset.bytes).catch(() => null);
  if (cached && matchesWallpaperVideo(cached, asset)) {
    onByteProgress(asset.bytes, 0);
    return cached;
  }

  const base = getClientEndpoint('cdnBaseUrl');
  if (!base) throw new Error('Wallpaper CDN unavailable');
  const key = asset.sha256 + ext;
  const source = new URL(base.replace(/\/+$/, '') + '/wallpapers/' + key);
  if (source.protocol !== 'https:' || source.username || source.password)
    throw new Error('Invalid wallpaper CDN');
  const targetPath = path.join(temporaryDirectory, key);
  await download({
    url: source.href,
    targetPath,
    sha256: asset.sha256,
    expectedSize: asset.bytes,
    maxBytes: asset.bytes,
    redirect: 'error',
    isUrlAllowed: (candidate) => candidate === source.href,
    request: async (url, init) => {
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
    resume: false,
    retry: { maxAttempts: 3 },
    timeout: { totalMs: 120_000 },
    logger: log,
    onProgress: (event) => {
      onByteProgress(event.loaded, event.speedBps);
    },
    onRetry: (event) => {
      onRetryAttempt(event);
    },
  });
  const bytes = await readBoundedFileNoFollow(targetPath, asset.bytes);
  if (!bytes || !matchesWallpaperVideo(bytes, asset))
    throw new Error('Invalid wallpaper download');
  return bytes;
}

export async function ensureWallpaperParallax(
  id: unknown,
  onProgress?: ProgressListener,
): Promise<string | null> {
  if (!isOfficialWallpaper(id)) throwIpcError('INVALID_PARAMS', 'Unsupported wallpaper');
  const entry = manifest[id];
  if (entry.delivery !== 'cdn') return null;
  const parallax =
    'parallax' in entry && entry.parallax ? (entry.parallax as ManifestParallax) : null;
  if (!parallax || !parallax.layers.length) return null;
  const sceneBuffer = buildOfficialParallaxSceneBuffer(parallax);
  if (!sceneBuffer) return null;
  const sceneHash = createHash('sha256').update(sceneBuffer).digest('hex');
  const totalBytes = parallax.layers.reduce((sum, layer) => sum + layer.bytes, 0);
  const key = `parallax:${id}:${sceneHash}`;
  let transfer = pending.get(key);
  if (!transfer) {
    const progress: ProgressBytes = { loaded: 0, total: totalBytes };
    const listeners = new Set<(progress: ProgressBytes) => void>();
    const reporter = createDownloadProgressReporter({
      initialPhase: 'downloading',
      total: totalBytes,
      throttleMs: 0,
      emit: () => undefined,
    });
    const layerLoaded = new Array<number>(parallax.layers.length).fill(0);
    const reportAggregate = () => {
      const sum = layerLoaded.reduce((acc, value) => acc + value, 0);
      progress.loaded = Number.isFinite(sum) ? Math.max(0, Math.min(sum, totalBytes)) : 0;
      progress.download = reporter.snapshot();
      for (const listener of listeners) listener({ ...progress });
    };
    const operation = (async () => {
      let temporaryDirectory: string | undefined;
      try {
        temporaryDirectory = await fs.mkdtemp(path.join(app.getPath('temp'), 'cindy-wallpaper-'));
        const layerBuffers: Buffer[] = [];
        for (let index = 0; index < parallax.layers.length; index++) {
          const layer = parallax.layers[index]!;
          const bytes = await ensureSingleCdnBlob(
            id,
            'parallax',
            layer,
            '.webp',
            temporaryDirectory,
            (loaded, speedBps) => {
              layerLoaded[index] = Math.min(layer.bytes, Math.max(0, loaded));
              const aggregateLoaded = layerLoaded.reduce((acc, value) => acc + value, 0);
              reporter.callbacks.onProgress({
                loaded: aggregateLoaded,
                total: totalBytes,
                percent: totalBytes > 0 ? Math.min(100, (aggregateLoaded / totalBytes) * 100) : null,
                speedBps,
              });
              reportAggregate();
            },
            (retryEvent) => {
              layerLoaded[index] = 0;
              reporter.callbacks.onRetry(retryEvent);
              reportAggregate();
            },
          );
          layerBuffers.push(bytes);
        }
        const published = await withClientWallpaperLock(async () => {
          for (const bytes of layerBuffers) {
            await ingestClientWallpaper({
              buffer: bytes,
              mimeType: 'image/webp',
            });
          }
          const sceneMedia = await ingestClientWallpaper({
            buffer: sceneBuffer,
            mimeType: 'application/json',
          });
          await recycleClientWallpapers(readReferencedClientWallpaperUrls(), '.webp').catch(
            () => undefined,
          );
          return sceneMedia.url;
        });
        reporter.setPhase('completed');
        layerLoaded.fill(0);
        if (layerLoaded.length > 0) layerLoaded[0] = totalBytes;
        reportAggregate();
        return published;
      } catch {
        log.warn('Parallax wallpaper unavailable; keeping the preview');
        return null;
      } finally {
        if (temporaryDirectory)
          await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    })().finally(() => pending.delete(key));
    transfer = { promise: operation, progress, listeners };
    pending.set(key, transfer);
  }
  const notify = (progress: ProgressBytes) => {
    try {
      onProgress?.({ wallpaperId: id, kind: 'parallax', ...progress });
    } catch {
    }
  };
  if (onProgress) {
    transfer.listeners.add(notify);
    notify({ ...transfer.progress });
  }
  try {
    return await transfer.promise;
  } finally {
    transfer.listeners.delete(notify);
  }
}

export const ensureWallpaperVideo = (
  id: unknown,
  onProgress?: ProgressListener,
): Promise<string | null> => ensureWallpaperAsset(id, 'video', onProgress);
export const ensureWallpaperImage = (
  id: unknown,
  onProgress?: ProgressListener,
): Promise<string | null> => ensureWallpaperAsset(id, 'image', onProgress);

export const __testing = { reset: () => pending.clear() };
