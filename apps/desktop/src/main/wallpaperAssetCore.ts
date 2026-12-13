import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import manifest from '../shared/wallpaper-video-manifest.json';
import type { WallpaperDownloadProgress } from '../shared/appearanceSettings.js';
import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { throwIpcError } from './utils/ipcValidate.js';
import type { createDownloader } from './downloader/index.js';
import { createDownloadProgressReporter } from './downloader/progressReporter.js';

type OfficialWallpaper = keyof typeof manifest;
type Asset = { sha256: string; bytes: number };
type ProgressBytes = Pick<WallpaperDownloadProgress, 'loaded' | 'total' | 'download'>;
type Transfer = {
  promise: Promise<string | null>;
  progress: ProgressBytes;
  guards: Set<() => void>;
  listeners: Set<(progress: ProgressBytes) => void>;
};
type ProgressListener = (progress: WallpaperDownloadProgress) => void;

function isOfficialWallpaper(id: unknown): id is OfficialWallpaper {
  return typeof id === 'string' && Object.hasOwn(manifest, id);
}

export function matchesWallpaperVideo(bytes: Buffer, asset: Asset): boolean {
  return (
    bytes.length === asset.bytes &&
    createHash('sha256').update(bytes).digest('hex') === asset.sha256
  );
}

type Download = ReturnType<typeof createDownloader>;
export interface WallpaperAssetPorts {
  download: Download;
  request(id: string, kind: 'image' | 'video', source: URL): NonNullable<Parameters<Download>[0]['request']>;
  temp(): string;
  cdn(): string | undefined | null;
  cached(hash: string, ext: string): { url: string; file: string };
  publish(bytes: Buffer, kind: 'image' | 'video', ext: '.webp' | '.mp4', assertWritable?: () => void): Promise<string>;
  log: NonNullable<Parameters<Download>[0]['logger']>;
}

export function createWallpaperAssets(ports: WallpaperAssetPorts, assertWritable?: () => void) {
  const pending = new Map<string, Transfer>();
  const { log, download } = ports;
  async function ensureWallpaperAsset(
    id: unknown,
    kind: 'image' | 'video',
    onProgress?: ProgressListener,
    documentGuard?: () => void,
  ): Promise<string | null> {
    const checkDocument = documentGuard ?? (() => {});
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
      const guards = new Set([checkDocument]);
      const checkTransfer = () => {
        assertWritable?.();
        for (const guard of guards) { try { guard(); return; } catch {} }
        throw new Error('No current wallpaper request');
      };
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
          checkTransfer();
          const { url, file: cachedPath } = ports.cached(asset.sha256, ext);
          const cached = await readBoundedFileNoFollow(cachedPath, asset.bytes).catch(() => null);
          if (cached && matchesWallpaperVideo(cached, asset)) {
            reporter.setPhase('completed');
            report(asset.bytes);
            return url;
          }

          const base = ports.cdn();
          if (!base) throw new Error('Wallpaper CDN unavailable');
          const source = new URL(base.replace(/\/+$/, '') + '/wallpapers/' + key);
          if (source.protocol !== 'https:' || source.username || source.password)
            throw new Error('Invalid wallpaper CDN');
          checkTransfer();
          temporaryDirectory = await fs.mkdtemp(path.join(ports.temp(), 'cindy-wallpaper-'));
          const targetPath = path.join(temporaryDirectory, key);
          await download({
            url: source.href,
            targetPath,
            sha256: asset.sha256,
            expectedSize: asset.bytes,
            maxBytes: asset.bytes,
            redirect: 'error',
            isUrlAllowed: (candidate) => candidate === source.href,
            request: ports.request(id, kind, source),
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
          checkTransfer();
          const published = await ports.publish(bytes, kind, ext, documentGuard || assertWritable ? checkTransfer : undefined);
          reporter.setPhase('completed');
          report(asset.bytes);
          return published;
        } catch {
          log.warn?.('Wallpaper unavailable; keeping the preview');
          return null;
        } finally {
          if (temporaryDirectory)
            await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
        }
      })().finally(() => pending.delete(key));
      transfer = { promise: operation, progress, listeners, guards };
      pending.set(key, transfer);
    }
    transfer.guards.add(checkDocument);
    const notify = (progress: ProgressBytes) => {
      try {
        assertWritable?.();
        checkDocument();
        onProgress?.({ wallpaperId: id, kind, ...progress });
      } catch {
      }
    };
    if (onProgress) {
      transfer.listeners.add(notify);
      notify({ ...transfer.progress });
    }
    try {
      const result = await transfer.promise;
      assertWritable?.();
      checkDocument();
      return result;
    } finally {
      transfer.guards.delete(checkDocument);
      transfer.listeners.delete(notify);
    }
  }

  return { ensureWallpaperAsset, reset: () => pending.clear() };
}
