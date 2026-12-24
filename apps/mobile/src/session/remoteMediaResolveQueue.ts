import type { MessageImageOpen } from './messageImageOpen';
import type { FilePeerVideoCompat } from '@cindy/device-link';
import { MediaDownloadAuthorizationError } from './attachmentFailure';
import { i18n } from '@/i18n';
import {
  isResolvedRemoteMediaFresh,
  type MobileResolvedRemoteMedia,
} from '@/session/remoteMedia';

export interface RemoteMediaRequest {
  adaptivePlayback?: boolean | 'stalled';
  fileExport?: boolean;
  kind: 'image' | 'video' | 'audio' | 'file';
  url: string;
  thumbnail?: boolean;
  videoCompat?: FilePeerVideoCompat;
  stream?: boolean;
}

function requestKeyOf(media: RemoteMediaRequest, source: string): string {
  const prefix = `${media.kind === 'file' ? 'file\u0000' : media.stream === false ? 'nonstream\u0000' : ''}${media.thumbnail ? 'thumb\u0000' : ''}${media.videoCompat ? `compat=${media.videoCompat}\u0000` : ''}`;
  const playback = media.adaptivePlayback ? media.adaptivePlayback === 'stalled' ? 'stalled\u0000' : 'adaptive\u0000' : '';
  return (media.fileExport ? 'export\u0000' : '') + playback + prefix + source;
}

export interface RemoteMediaResolveHooks {
  imageOpen?: MessageImageOpen;
  diskChecked?: boolean;
  onLocalCopy(media: MobileResolvedRemoteMedia): void;
  onProgress(loaded: number, total: number): void;
}

export interface RemoteMediaResolveQueueDeps {
  resolve(
    media: RemoteMediaRequest,
    opts?: { skipCache?: boolean; signal?: AbortSignal; onOssKey?: (key: string) => void },
    hooks?: RemoteMediaResolveHooks,
  ): Promise<MobileResolvedRemoteMedia>;
  sourceKey?(url: string): string;
  lookupDiskImage?(media: RemoteMediaRequest): Promise<MobileResolvedRemoteMedia | null>;
  isFresh?(media: MobileResolvedRemoteMedia, now: number): boolean;
  shouldRevalidate?(request: RemoteMediaRequest): boolean;
  now?(): number;
  onOrphanResolved?(media: MobileResolvedRemoteMedia): void;
}

export interface RemoteMediaResolveQueueOptions {
  maxConcurrent?: number;
  errorTtlMs?: number;
  maxCacheBytes?: number;
}

export interface RemoteMediaRequestOptions {
  onQueued?(promote: () => void): void;
  front?: boolean;
  prefetch?: boolean;
  signal?: AbortSignal;
  forceRefresh?: boolean;
  cachedOnly?: boolean;
  imageOpen?: MessageImageOpen;
  onProgress?(loaded: number, total: number): void;
}

export interface RemoteMediaResolveQueue {
  request(media: RemoteMediaRequest, opts?: RemoteMediaRequestOptions): Promise<MobileResolvedRemoteMedia>;
  peekFresh(url: string): MobileResolvedRemoteMedia | null;
  evict(url: string): MobileResolvedRemoteMedia | null;
  releaseAll(): MobileResolvedRemoteMedia[];
  stats(): { inFlight: number; queued: number };
}

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_ERROR_TTL_MS = 20 * 1000;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;

interface QueueEntry {
  media: RemoteMediaRequest;
  waiters: Array<{
    resolve: (media: MobileResolvedRemoteMedia) => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
    cachedOnly?: boolean;
    imageOpen?: MessageImageOpen;
    onProgress?(loaded: number, total: number): void;
  }>;
  inFlight: boolean;
  controller?: AbortController;
  diskPending?: boolean;
  diskChecked?: boolean;
  prefetch?: boolean;
  skipCache: boolean;
  forcedFollowUp?: QueueEntry['waiters'];
}

export function createRemoteMediaResolveQueue(
  deps: RemoteMediaResolveQueueDeps,
  options: RemoteMediaResolveQueueOptions = {},
): RemoteMediaResolveQueue {
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  const errorTtlMs = options.errorTtlMs ?? DEFAULT_ERROR_TTL_MS;
  const maxCacheBytes = Math.max(0, options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES);
  const isFresh = deps.isFresh ?? ((media, now) => isResolvedRemoteMediaFresh(media, now));
  const now = deps.now ?? (() => Date.now());

  const cache = new Map<string, MobileResolvedRemoteMedia>();
  const retired = new Map<string, MobileResolvedRemoteMedia>();
  let cacheBytes = 0;
  const errorCache = new Map<string, { message: string; until: number }>();
  const deniedDownloads = new Map<string, MediaDownloadAuthorizationError>();
  const entries = new Map<string, QueueEntry>();
  const pendingOrder: string[] = [];
  let inFlightCount = 0;
  let released = false;
  const sourceKey = deps.sourceKey ?? ((url: string) => url);
  const keyOf = (media: RemoteMediaRequest) => requestKeyOf(media, sourceKey(media.url));
  const cacheMiss = () => new Error(i18n.t('composer.attachments.mediaCacheMiss'));

  function estimateCacheBytes(media: MobileResolvedRemoteMedia): number {
    const inlineBytes = media.inlineBase64 ? media.inlineBase64.length * 2 : 0;
    const metadataBytes = 256 + media.url.length * 2 + media.ossKey.length * 2;
    const declaredBytes = Number.isFinite(media.size) && media.size > 0
      ? Math.min(media.size, 8 * 1024 * 1024)
      : 0;
    return Math.max(metadataBytes + inlineBytes, declaredBytes);
  }

  function deleteCacheEntry(key: string): MobileResolvedRemoteMedia | null {
    const current = cache.get(key);
    if (!current) return null;
    cache.delete(key);
    cacheBytes = Math.max(0, cacheBytes - estimateCacheBytes(current));
    return current;
  }

  function retire(media: MobileResolvedRemoteMedia | null | undefined): void {
    if (!media?.ossKey) return;
    trackObject(media.ossKey);
  }

  function trackObject(ossKey: string): void {
    const media = {
      url: '',
      ossKey,
      mimeType: '',
      size: 0,
      expiresAt: '',
      previewable: false,
    };
    if (released) deps.onOrphanResolved?.(media);
    else retired.set(ossKey, media);
  }

  function setCacheEntry(key: string, media: MobileResolvedRemoteMedia): void {
    deleteCacheEntry(key);
    cache.set(key, media);
    cacheBytes += estimateCacheBytes(media);
    while (cacheBytes > maxCacheBytes && cache.size > 1) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const removed = deleteCacheEntry(oldest);
      retire(removed);
    }
  }

  function denyDownload(key: string, error: MediaDownloadAuthorizationError): void {
    deniedDownloads.set(key, error);
    errorCache.delete(key);
    retire(deleteCacheEntry(key));
  }

  function touchCacheEntry(key: string, media: MobileResolvedRemoteMedia): void {
    cache.delete(key);
    cache.set(key, media);
  }

  function detachWaiter(entry: QueueEntry, waiter: QueueEntry['waiters'][number]): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  function settleEntry(key: string, entry: QueueEntry, result: MobileResolvedRemoteMedia | null, err?: unknown): void {
    if (entries.get(key) === entry) entries.delete(key);
    for (const waiter of entry.waiters) {
      detachWaiter(entry, waiter);
      if (result) waiter.resolve(!waiter.signal?.aborted && result.takeStream ? result.takeStream() : result);
      else waiter.reject(err);
    }
    entry.waiters.length = 0;
  }

  function upgradeToLocalCopy(key: string, local: MobileResolvedRemoteMedia): void {
    if (released) return;
    const current = cache.get(key);
    if (!current) return;
    if (current.ossKey !== local.ossKey) return;
    setCacheEntry(key, local);
  }

  function probeDisk(key: string, entry: QueueEntry): void {
    if (!deps.lookupDiskImage || entry.diskPending || entry.diskChecked || entry.skipCache || entry.inFlight) return;
    entry.diskPending = true;
    void deps.lookupDiskImage(entry.media).catch(() => null).then(hit => {
      if (entries.get(key) !== entry) return;
      entry.diskPending = false;
      entry.diskChecked = true;
      if (keyOf(entry.media) !== key || (!hit && entry.waiters.every(waiter => waiter.cachedOnly))) {
        pendingOrder.splice(pendingOrder.indexOf(key), 1);
        settleEntry(key, entry, null, cacheMiss());
      } else if (!entry.skipCache && hit) {
        for (const { imageOpen } of entry.waiters) {
          if (imageOpen) imageOpen.details.cache = 'disk';
        }
        const previous = cache.get(key);
        if (previous?.ossKey && previous.ossKey !== hit.ossKey) retire(previous);
        setCacheEntry(key, hit);
        pendingOrder.splice(pendingOrder.indexOf(key), 1);
        settleEntry(key, entry, hit);
      }
      pump();
    });
  }

  function pump(): void {
    while (inFlightCount < maxConcurrent && pendingOrder.length > 0) {
      const index = pendingOrder.findIndex(key => {
        const candidate = entries.get(key);
        return !candidate?.diskPending && (!candidate?.prefetch || inFlightCount < Math.max(1, maxConcurrent - 1));
      });
      if (index < 0) break;
      const [key] = pendingOrder.splice(index, 1);
      const entry = entries.get(key);
      if (!entry || entry.inFlight || entry.waiters.length === 0) continue;
      if (keyOf(entry.media) !== key || entry.waiters.every(waiter => waiter.cachedOnly)) {
        settleEntry(key, entry, null, cacheMiss());
        continue;
      }
      entry.inFlight = true;
      inFlightCount += 1;
      const imageOpen = entry.waiters.find(waiter => waiter.imageOpen)?.imageOpen;
      imageOpen?.dequeued();
      if (entry.media.fileExport) entry.controller = new AbortController();
      let issuedOssKey: string | undefined;
      void deps.resolve(
        entry.media,
        entry.controller
          ? {
              ...(entry.skipCache ? { skipCache: true } : {}),
              signal: entry.controller.signal,
              onOssKey: (key) => { issuedOssKey = key; },
            }
          : entry.skipCache ? { skipCache: true } : undefined,
        {
          imageOpen, diskChecked: entry.diskChecked, onLocalCopy: (local) => upgradeToLocalCopy(key, local),
          onProgress: (loaded, total) => {
            for (const waiter of entry.waiters) waiter.onProgress?.(loaded, total);
          },
        },
      )
        .then((resolved) => {
          if (keyOf(entry.media) !== key) {
            resolved.closeUnusedStream?.();
            if (entry.forcedFollowUp?.length) entry.waiters.push(...entry.forcedFollowUp);
            settleEntry(key, entry, null, abortError());
            return;
          }
          if (released && entry.forcedFollowUp?.length) {
            entry.waiters.push(...entry.forcedFollowUp);
            entry.forcedFollowUp = undefined;
          }
          const abandoned = entry.controller?.signal.aborted ||
            (resolved.closeUnusedStream && entry.waiters.every(waiter => waiter.signal?.aborted));
          if (abandoned) resolved.closeUnusedStream?.();
          if (released || entry.controller?.signal.aborted) {
            deps.onOrphanResolved?.(resolved);
            settleEntry(key, entry, resolved);
            return;
          }
          if (!abandoned) {
            deniedDownloads.delete(key);
            if (entry.media.fileExport) {
              resolved.onDownloadDenied = (error) => {
                const current = cache.get(key);
                if (!released && keyOf(entry.media) === key && (!current || current === resolved)) denyDownload(key, error);
              };
            }
            const prev = cache.get(key);
            if (prev?.ossKey && prev.ossKey !== resolved.ossKey) retire(prev);
            setCacheEntry(key, resolved);
          }
          errorCache.delete(key);
          const followUp = entry.forcedFollowUp;
          entry.forcedFollowUp = undefined;
          settleEntry(key, entry, resolved);
          if (followUp?.length) {
            const follow: QueueEntry = { media: entry.media, waiters: followUp, inFlight: false, skipCache: true };
            entries.set(key, follow);
            pendingOrder.unshift(key);
          }
        })
        .catch((err) => {
          if (issuedOssKey && keyOf(entry.media) === key) trackObject(issuedOssKey);
          if (entry.forcedFollowUp?.length) {
            entry.waiters.push(...entry.forcedFollowUp);
            entry.forcedFollowUp = undefined;
          }
          if (!released && keyOf(entry.media) === key && !entry.controller?.signal.aborted) {
            if (entry.media.fileExport && err instanceof MediaDownloadAuthorizationError) denyDownload(key, err);
            else errorCache.set(key, {
              message: err instanceof Error ? err.message : String(err),
              until: now() + errorTtlMs,
            });
            if (entry.skipCache) {
              const prev = cache.get(key);
              if (prev) {
                deleteCacheEntry(key);
                retire(prev);
              }
            }
          }
          settleEntry(key, entry, null, err);
        })
        .finally(() => {
          inFlightCount -= 1;
          pump();
        });
    }
  }

  function promoteQueued(key: string): void {
    const entry = entries.get(key);
    if (!entry || entry.inFlight) return;
    entry.prefetch = false;
    const index = pendingOrder.indexOf(key);
    if (index > 0) {
      pendingOrder.splice(index, 1);
      pendingOrder.unshift(key);
    }
  }

  function request(
    media: RemoteMediaRequest,
    opts: RemoteMediaRequestOptions = {},
  ): Promise<MobileResolvedRemoteMedia> {
    if (released || opts.signal?.aborted) return Promise.reject(abortError());
    const key = keyOf(media);
    const { imageOpen } = opts;
    const refresh = opts.forceRefresh || deniedDownloads.has(key);
    const cached = cache.get(key);
    if (cached && !refresh && isFresh(cached, now()) &&
      (opts.cachedOnly || !deps.shouldRevalidate?.(media))) {
      touchCacheEntry(key, cached);
      if (imageOpen) imageOpen.details.cache = 'memory';
      return Promise.resolve(cached.takeStream?.() ?? cached);
    }
    const existing = entries.get(key);
    const preview = opts.cachedOnly && media.kind === 'image' && media.thumbnail && !opts.forceRefresh;
    if (opts.cachedOnly && !(preview && (existing || deps.lookupDiskImage))) {
      if (opts.front && existing) {
        promoteQueued(key);
        if (media.kind === 'image' && inFlightCount >= maxConcurrent) probeDisk(key, existing);
        pump();
      }
      return Promise.reject(cacheMiss());
    }

    const negative = errorCache.get(key);
    if (negative && (refresh || negative.until <= now())) {
      errorCache.delete(key);
    } else if (negative) {
      return Promise.reject(new Error(negative.message));
    }

    return new Promise<MobileResolvedRemoteMedia>((resolve, reject) => {
      let entry = entries.get(key);
      if (!entry) {
        entry = { media, waiters: [], inFlight: false, skipCache: !!refresh, prefetch: opts.prefetch };
        entries.set(key, entry);
        if (opts.front) pendingOrder.unshift(key);
        else pendingOrder.push(key);
      } else if (opts.forceRefresh && !entry.inFlight) {
        entry.skipCache = true;
      }
      if (opts.front) promoteQueued(key);
      if (preview || (opts.front && media.kind === 'image' && inFlightCount >= maxConcurrent)) probeDisk(key, entry);

      if (imageOpen && entry.inFlight) imageOpen.details.cache = 'shared';
      const waiter: QueueEntry['waiters'][number] = { resolve, reject, signal: opts.signal, imageOpen, cachedOnly: opts.cachedOnly, onProgress: opts.onProgress };
      if (opts.signal) {
        waiter.onAbort = () => {
          const current = entries.get(key);
          if (!current) return;
          if (current.inFlight) {
            const followIdx = current.forcedFollowUp?.indexOf(waiter) ?? -1;
            if (followIdx >= 0) {
              current.forcedFollowUp?.splice(followIdx, 1);
              waiter.reject(abortError());
              return;
            }
            if (!media.fileExport && media.kind !== 'file' && (media.kind !== 'image' || !media.thumbnail)) return;
          }
          const idx = current.waiters.indexOf(waiter);
          if (idx < 0) return;
          current.waiters.splice(idx, 1);
          waiter.reject(abortError());
          if (current.waiters.length === 0 && !current.forcedFollowUp?.length) {
            if (media.fileExport) {
              current.controller?.abort();
              void deniedDownloads.get(key)?.discardCheckpoint();
            }
            if (!current.inFlight || current.controller) {
              entries.delete(key);
              const orderIdx = pendingOrder.indexOf(key);
              if (orderIdx >= 0) pendingOrder.splice(orderIdx, 1);
            }
          }
        };
        opts.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      if (opts.forceRefresh && entry.inFlight && !entry.skipCache) {
        (entry.forcedFollowUp ??= []).push(waiter);
      } else {
        entry.waiters.push(waiter);
      }
      if (!entry.inFlight && opts.onQueued) opts.onQueued(() => {
        if (opts.signal?.aborted || entries.get(key) !== entry || entry.inFlight) return;
        promoteQueued(key);
        pump();
      });
      pump();
    });
  }

  return {
    request,
    peekFresh(url) {
      const key = sourceKey(url);
      const cached = cache.get(key);
      if (!cached || !isFresh(cached, now())) return null;
      touchCacheEntry(key, cached);
      return cached;
    },
    evict(url) {
      const key = sourceKey(url);
      const cached = deleteCacheEntry(key);
      for (const adaptivePlayback of [true, 'stalled'] as const) {
        const adaptive = keyOf({ kind: 'video', url, adaptivePlayback });
        retire(deleteCacheEntry(adaptive));
        errorCache.delete(adaptive);
      }
      retire(cached);
      errorCache.delete(key);
      return cached;
    },
    releaseAll() {
      released = true;
      for (const [key, entry] of entries) {
        if (!entry.media.fileExport) continue;
        entry.controller?.abort();
        void deniedDownloads.get(key)?.discardCheckpoint();
      }
      for (const key of pendingOrder.splice(0)) {
        const entry = entries.get(key);
        if (!entry || entry.inFlight) continue;
        settleEntry(key, entry, null, abortError());
      }
      const allByOssKey = new Map(retired);
      for (const media of cache.values()) {
        if (!media.ossKey) continue;
        if (media.inlineBase64 === undefined) {
          allByOssKey.set(media.ossKey, media);
        } else {
          const { inlineBase64: _inlineBase64, ...smallRecord } = media;
          allByOssKey.set(media.ossKey, smallRecord);
        }
      }
      const all = [...allByOssKey.values()];
      cache.clear();
      retired.clear();
      cacheBytes = 0;
      errorCache.clear();
      deniedDownloads.clear();
      return all;
    },
    stats() {
      return { inFlight: inFlightCount, queued: pendingOrder.length };
    },
  };
}

function abortError(): Error {
  return new Error(i18n.t('composer.attachments.mediaFetchCancelled'));
}
