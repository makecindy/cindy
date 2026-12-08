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
import { sha256MobileAttachmentFile } from './mobileAttachmentSha256';
import { createRemoteMediaDiskCache, type RemoteMediaDiskCache } from './remoteMediaDiskCache';
import {
  createRemoteMediaResolveQueue,
  type RemoteMediaResolveQueue,
  type RemoteMediaResolveQueueOptions,
} from './remoteMediaResolveQueue';

function isMutableImage(media: { kind: string; url: string }): boolean {
  return media.kind === 'image' && media.url.startsWith('xdt-file://');
}

async function localImageRevision(identity: string): Promise<string> {
  const { CryptoDigestAlgorithm, digestStringAsync } = await import('expo-crypto');
  return digestStringAsync(CryptoDigestAlgorithm.SHA256, identity);
}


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
  const retainedImageFiles = new Map<string, () => void>();
  let released = false;
  const retainImageFile = (uri: string, protect: () => () => void): void => {
    if (!released && !retainedImageFiles.has(uri)) {
      retainedImageFiles.set(uri, protect());
    }
  };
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

  const queue = createRemoteMediaResolveQueue({
    shouldRevalidate: isMutableImage,
    resolve: async (media, opts, hooks) => {
      const deps = current();
      const bareDiskSource = deps.diskSource(media.url);
      const diskSource = (media.thumbnail ? 'thumb\u0000' : '') + bareDiskSource;
      const diskCache = await sharedRemoteMediaDiskCache().catch(() => null);
      const mutable = isMutableImage(media);
      const retain = mutable ? retainImageFile : undefined;
      if (media.kind === 'image' && !mutable && !opts?.skipCache && diskCache) {
        const hit =
              (await diskCache.lookup(diskSource).catch(() => null))
          ?? (media.thumbnail ? await diskCache.lookup(bareDiskSource).catch(() => null) : null);
        if (hit) {
          return {
            url: hit.uri,
            ossKey: '',
            mimeType: hit.mimeType,
            size: hit.size,
            expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
            previewable: hit.mimeType.startsWith('image/'),
          };
        }
      }
      let retainedImage = false;
      const retainImage = diskCache && (async (image: MobileResolvedRemoteMedia, source: string) => {
        const revision = mutable
          ? image.sourceVersion ?? await sha256MobileAttachmentFile(image.url, image.size)
          : undefined;
        const hit = revision && !opts?.skipCache ? await diskCache.lookup(source, revision, retain) : null;
        const copy = hit?.size === image.size && hit.mimeType === image.mimeType
          ? hit
          : await diskCache.store(source, image.url, image.mimeType, image.size, revision)
            ? await diskCache.lookup(source, revision, retain)
            : null;
        if (!copy) throw new Error('IMAGE_CACHE_FAILED');
        retainedImage = true;
        return { ...image, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
      });
      const resolved = await resolveMobileRemoteMedia(media, {
        fetchRemoteMedia: deps.fetchRemoteMedia,
        ...(retainImage ? {
          retainLocalImage: async (image: MobileResolvedRemoteMedia) => {
            if (image.preview) throw new Error('IMAGE_PREVIEW_REJECTED_AS_ORIGINAL');
            return retainImage(image, bareDiskSource);
          },
          retainLocalPreview: (image: MobileResolvedRemoteMedia) =>
            retainImage(image, image.preview ? diskSource : bareDiskSource),
        } : {}),
        ...(diskCache ? { retainLocalVideo: async (video: MobileResolvedRemoteMedia) => {
          const stored = await diskCache.store(bareDiskSource, video.url, video.mimeType, video.size);
          const copy = stored ? await diskCache.lookup(bareDiskSource) : null;
          if (!copy) throw new Error('VIDEO_CACHE_FAILED');
          return { ...video, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
            protectLocalFile: () => diskCache.protect(bareDiskSource) };
        } } : {}),
        presignGet: (ossKey) => deps.apiFetch<MobileRemoteMediaPresignResult>(
          '/api/device-link/media/presign-get',
          { baseUrl: deviceLinkMediaApiBaseUrl(ossKey), method: 'POST', body: { key: ossKey } },
        ),
      }, {
        ...opts,
        ...(media.thumbnail ? { thumbnail: true } : {}),
        ...(mutable ? { revalidate: true } : {}),
      });
      const inline = resolved.inlineBase64;
      if (inline && diskCache) {
        if (mutable && resolved.previewable) {
          const revision = resolved.sourceVersion ?? await localImageRevision(inline).catch(() => undefined);
          if (!revision) return resolved;
          const stored = await diskCache.storeBytes(diskSource, inline, resolved.mimeType, revision).catch(() => false);
          const copy = stored ? await diskCache.lookup(diskSource, revision, retain).catch(() => null) : null;
          return localCopyResolvedMedia(resolved, copy) ?? resolved;
        }
        return cacheInlineRemoteMedia(media.kind, resolved, diskCache, diskSource);
      }
      if (media.kind === 'image' && resolved.previewable && diskCache && !retainedImage) {
        const targetDiskSource = resolved.preview ? diskSource : bareDiskSource;
        const revision = mutable ? resolved.sourceVersion : undefined;
        if (mutable && !revision) return resolved;
        const store = diskCache.store(targetDiskSource, resolved.url, resolved.mimeType, resolved.size, revision)
          .catch(() => false);
        if (resolved.ossKey) {
          const key = resolved.ossKey;
          pendingDiskStores.set(key, store.finally(() => {
            pendingDiskStores.delete(key);
          }));
        }
        void store
          .then(async (stored) => {
            if (!stored) return;
            const hit = await diskCache.lookup(targetDiskSource, revision, retain).catch(() => null);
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
      released = true;
      for (const media of queue.releaseAll()) deleteObject(media);
      for (const release of retainedImageFiles.values()) release();
      retainedImageFiles.clear();
    },
  };
}
