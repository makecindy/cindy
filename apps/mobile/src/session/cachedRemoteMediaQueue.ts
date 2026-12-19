import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { AuthContextValue } from '@/auth/AuthContext';
import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import {
  REMOTE_MEDIA_NEVER_EXPIRES,
  cacheInlineRemoteMedia,
  localCopyResolvedMedia,
  resolveMobileRemoteMedia,
  type MobileRemoteMediaPresignResult,
  type MobileRemoteMediaResolverDeps,
  type MobileResolvedRemoteMedia,
} from './remoteMedia';
import { createRemoteMediaDiskCache, type RemoteMediaDiskCache } from './remoteMediaDiskCache';
import {
  createRemoteMediaResolveQueue,
  type RemoteMediaResolveQueue,
  type RemoteMediaResolveQueueOptions,
} from './remoteMediaResolveQueue';

let sharedDiskCache: Promise<RemoteMediaDiskCache> | null = null;

export function sharedRemoteMediaDiskCache(): Promise<RemoteMediaDiskCache> {
  sharedDiskCache ??= Promise.all([import('expo-file-system'), import('./remoteMediaDiskCacheExpo')])
    .then(([{ Paths }, { createExpoRemoteMediaDiskCacheIO }]) => createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO(), {
      availableBytes: () => Paths.availableDiskSpace,
      reserveBytes: PEER_FILE_DISK_RESERVE_BYTES,
      canEvict: (mimeType) => mimeType.startsWith('video/'),
    }));
  sharedDiskCache.catch(() => { sharedDiskCache = null; });
  return sharedDiskCache;
}

export function remoteMediaDiskSource(userId: string | null | undefined, deviceId: string | null | undefined, url: string): string {
  return `${userId || 'unknown-user'}\u0000${deviceId || 'unknown-device'}\u0000${url}`;
}

export interface CachedRemoteMediaDeps {
  fetchRemoteMedia: MobileRemoteMediaResolverDeps['fetchRemoteMedia'];
  apiFetch: AuthContextValue['apiFetch'];
  diskSource(url: string): string;
}

export interface CachedRemoteMediaQueue {
  queue: RemoteMediaResolveQueue;
  releaseAll(): void;
}

export function createCachedRemoteMediaQueue(
  current: () => CachedRemoteMediaDeps,
  queueOptions: RemoteMediaResolveQueueOptions = {},
): CachedRemoteMediaQueue {
  const pendingDiskStores = new Map<string, Promise<unknown>>();
  const deleteObject = (media: MobileResolvedRemoteMedia) => {
    if (!media.ossKey) return;
    const doDelete = (): void => {
      void current().apiFetch('/api/device-link/media', {
        baseUrl: deviceLinkMediaApiBaseUrl(media.ossKey),
        method: 'DELETE',
        body: { key: media.ossKey },
      }).catch(() => undefined);
    };
    const pending = pendingDiskStores.get(media.ossKey);
    if (pending) void pending.then(doDelete, doDelete);
    else doDelete();
  };

  const lookupImage = async (disk: RemoteMediaDiskCache, source: string, fallback?: string) => {
    const hit = await disk.lookup(source).catch(() => null)
      ?? (fallback ? await disk.lookup(fallback).catch(() => null) : null);
    return hit ? {
      url: hit.uri,
      ossKey: '',
      mimeType: hit.mimeType,
      size: hit.size,
      expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
      previewable: hit.mimeType.startsWith('image/'),
    } : null;
  };

  const queue = createRemoteMediaResolveQueue({
    sourceKey: url => String(getMobileAuthOwner().generation) + '\u0000' + current().diskSource(url),
    lookupDiskImage: async media => {
      const source = current().diskSource(media.url);
      const disk = await sharedRemoteMediaDiskCache();
      const hit = await lookupImage(disk, media.thumbnail ? 'thumb\u0000' + source : source);
      return current().diskSource(media.url) === source ? hit : null;
    },
    resolve: async (media, opts, hooks) => {
      const deps = current();
      const owner = getMobileAuthOwner();
      const bareDiskSource = deps.diskSource(media.url);
      const assertCurrent = () => {
        if (!isMobileAuthOwnerCurrent(owner) || current().diskSource(media.url) !== bareDiskSource) {
          throw new Error('MEDIA_SOURCE_CHANGED');
        }
      };
      const videoDiskSource = media.videoCompat ? `compat=${media.videoCompat}\u0000${bareDiskSource}` : bareDiskSource;
      const diskSource = (media.thumbnail ? 'thumb\u0000' : '') + bareDiskSource;
      const diskCache = await sharedRemoteMediaDiskCache().catch(() => null);
      if (media.kind === 'image' && !opts?.skipCache && diskCache) {
        const hit = hooks?.diskChecked
          ? media.thumbnail ? await lookupImage(diskCache, bareDiskSource) : null
          : await lookupImage(diskCache, diskSource, media.thumbnail ? bareDiskSource : undefined);
        if (hooks?.imageOpen) hooks.imageOpen.details.cache = hit ? 'disk' : 'miss';
        if (hit) return hit;
      }
      const imageOpen = hooks?.imageOpen;
      let retainedImage = false;
      const resolved = await resolveMobileRemoteMedia(media, {
        fetchRemoteMedia: (url, options) => {
          assertCurrent();
          return deps.fetchRemoteMedia(url, imageOpen
            ? { ...options, onFileTrace: trace => { imageOpen.details.trace = trace; } }
            : options);
        },
        ...(diskCache ? { retainLocalImage: async (image: MobileResolvedRemoteMedia) => {
          if (image.preview) throw new Error('IMAGE_PREVIEW_REJECTED_AS_ORIGINAL');
          const stored = await diskCache.store(bareDiskSource, image.url, image.mimeType, image.size);
          const copy = stored ? await diskCache.lookup(bareDiskSource) : null;
          if (!copy) throw new Error('IMAGE_CACHE_FAILED');
          retainedImage = true;
          return { ...image, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
        } } : {}),
        ...(diskCache ? { retainLocalPreview: async (image: MobileResolvedRemoteMedia) => {
          const targetSource = image.preview ? diskSource : bareDiskSource;
          const stored = await diskCache.store(targetSource, image.url, image.mimeType, image.size);
          const copy = stored ? await diskCache.lookup(targetSource) : null;
          if (!copy) throw new Error('IMAGE_CACHE_FAILED');
          retainedImage = true;
          return { ...image, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
        } } : {}),
        ...(diskCache ? { retainLocalVideo: async (video: MobileResolvedRemoteMedia) => {
          const stored = await diskCache.store(videoDiskSource, video.url, video.mimeType, video.size);
          const copy = stored ? await diskCache.lookup(videoDiskSource) : null;
          if (!copy) throw new Error('VIDEO_CACHE_FAILED');
          return { ...video, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
            protectLocalFile: () => diskCache.protect(videoDiskSource) };
        } } : {}),
        presignGet: (ossKey) => deps.apiFetch<MobileRemoteMediaPresignResult>(
          '/api/device-link/media/presign-get',
          { baseUrl: deviceLinkMediaApiBaseUrl(ossKey), method: 'POST', body: { key: ossKey }, assertCurrent },
        ),
      }, {
        ...opts,
        ...(media.thumbnail ? { thumbnail: true } : {}),
        ...(media.adaptivePlayback ? { adaptivePlayback: true } : {}),
        ...(media.videoCompat ? { videoCompat: media.videoCompat } : {}),
      });
      try { assertCurrent(); }
      catch (error) { resolved.closeUnusedStream?.(); throw error; }
      if (resolved.inlineBase64 && diskCache) {
        return cacheInlineRemoteMedia(
          media.kind,
          resolved,
          diskCache,
          media.kind === 'video' ? videoDiskSource : diskSource,
        );
      }
      if (media.kind === 'image' && resolved.previewable && diskCache && !retainedImage) {
        const targetDiskSource = resolved.preview ? diskSource : bareDiskSource;
        const store = (
          resolved.preview
            ? diskCache.store(diskSource, resolved.url, resolved.mimeType, resolved.size)
            : diskCache.store(bareDiskSource, resolved.url, resolved.mimeType, resolved.size)
        ).catch(() => false);
        if (resolved.ossKey) {
          const key = resolved.ossKey;
          pendingDiskStores.set(key, store.finally(() => {
            pendingDiskStores.delete(key);
          }));
        }
        void store
          .then(async (stored) => {
            if (!stored) return;
            const hit = await diskCache.lookup(targetDiskSource).catch(() => null);
            const local = localCopyResolvedMedia(resolved, hit);
            if (local) hooks?.onLocalCopy(local);
          })
          .catch(() => undefined);
      }
      return resolved;
    },
    onOrphanResolved: deleteObject,
  }, queueOptions);

  return {
    queue,
    releaseAll: () => {
      for (const media of queue.releaseAll()) deleteObject(media);
    },
  };
}
