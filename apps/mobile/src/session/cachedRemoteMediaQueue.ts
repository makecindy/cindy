import { isScopedPeer, isSharedTaskPeer, validFileVersion } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { AuthContextValue } from '@/auth/AuthContext';
import { PEER_FILE_DISK_RESERVE_BYTES, protectPeerMedia } from '@/device-link/peerFileRegistry';
import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import { canShareLightboxImage } from './imageLightboxModel';
import type { NormalizedToolMedia } from './messageNormalize';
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
import {
  createRemoteMediaDiskCache,
  type RemoteMediaDiskCache,
  type RemoteMediaDiskCacheHit,
  type RemoteMediaVersionKind,
} from './remoteMediaDiskCache';
import {
  createRemoteMediaResolveQueue,
  type RemoteMediaResolveQueue,
  type RemoteMediaResolveQueueOptions,
  type RemoteMediaResolveQueueDeps,
} from './remoteMediaResolveQueue';

function isMutableImage(media: { kind: string; url: string }): boolean {
  return media.kind === 'image' && media.url.startsWith('xdt-file://');
}

type ResolveMedia = RemoteMediaResolveQueueDeps['resolve'];
type CommitImage = <T>(
  version: string | undefined,
  store: () => Promise<T>,
  verify: (version: string) => Promise<boolean>,
) => Promise<T | undefined>;
const imageWrites = new Map<string, {
  pending: number;
  generation: number;
  version?: string;
  tail: Promise<void>;
}>();

function orderImageWrites(
  sourceOf: (url: string) => string,
  resolve: (commit: CommitImage, ...args: Parameters<ResolveMedia>) => ReturnType<ResolveMedia>,
): ResolveMedia {
  return async (...args) => {
    const [media] = args;
    if (!isMutableImage(media)) return resolve((_, store) => store(), ...args);
    const source = sourceOf(media.url);
    const state = imageWrites.get(source) ?? { pending: 0, generation: 0, version: undefined, tail: Promise.resolve() };
    imageWrites.set(source, state);
    const generation = state.generation;
    state.pending++;
    const release = () => {
      if (--state.pending === 0) imageWrites.delete(source);
    };
    const commit: CommitImage = (version, store, verify) => {
      state.pending++;
      const write = state.tail.then(async () => {
        if (generation !== state.generation) {
          if (!version) return undefined;
          if (version !== state.version && !(await verify(version))) return undefined;
        }
        const stored = await store();
        if (stored) {
          state.generation++;
          state.version = version;
        }
        return stored;
      });
      state.tail = write.then(release, release);
      return write;
    };
    return resolve(commit, ...args).finally(release);
  };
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
  deviceId?: string | null;
  fetchRemoteMedia: MobileRemoteMediaResolverDeps['fetchRemoteMedia'];
  apiFetch: AuthContextValue['apiFetch'];
  diskSource(url: string): string;
}

export async function resolveImageShareUri(
  media: NormalizedToolMedia,
  displayUri: string,
  mimeType: string,
  diskSource: CachedRemoteMediaDeps['diskSource'],
  sizeBytes?: number,
): Promise<string | null> {
  if (displayUri.startsWith('file://')) return displayUri;
  if (!canShareLightboxImage(displayUri)) return null;
  if (!isMutableImage(media)) {
    const source = diskSource(media.url);
    const disk = await sharedRemoteMediaDiskCache().catch(() => null);
    if (!disk) return null;
    const cached = await disk.lookup(source).catch(() => null);
    if (cached) return cached.uri;
    if (!media.previewable && await disk.store(source, displayUri, mimeType, sizeBytes)) {
      const copy = await disk.lookup(source).catch(() => null);
      if (copy) return copy.uri;
    }
  }
  const { downloadRemoteMediaShareTemp } = await import('./remoteMediaDiskCacheExpo');
  return downloadRemoteMediaShareTemp(displayUri, mimeType);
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
  const deleteObject = (media: Pick<MobileResolvedRemoteMedia, 'ossKey'>) => {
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

  const lookupImage = async (
    disk: RemoteMediaDiskCache,
    source: string,
    fallback?: string,
    retain?: Parameters<RemoteMediaDiskCache['lookup']>[2],
  ): Promise<MobileResolvedRemoteMedia | null> => {
    const hit = await disk.lookup(source, undefined, retain).catch(() => null)
      ?? (fallback ? await disk.lookup(fallback, undefined, retain).catch(() => null) : null);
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
    shouldRevalidate: media => media.kind === 'file' || isMutableImage(media),
    sourceKey: url => String(getMobileAuthOwner().generation) + '\u0000' + current().diskSource(url),
    lookupCachedPreview: async media => {
      const deps = current();
      if (!deps.deviceId || isScopedPeer(deps.deviceId) || !isMutableImage(media)) return null;
      const source = deps.diskSource(media.url);
      const disk = await sharedRemoteMediaDiskCache();
      return lookupImage(disk, 'thumb\u0000' + source, source, retainImageFile);
    },
    lookupDiskImage: async media => {
      if (isMutableImage(media)) return null;
      const source = current().diskSource(media.url);
      const disk = await sharedRemoteMediaDiskCache();
      const hit = await lookupImage(disk, media.thumbnail ? 'thumb\u0000' + source : source);
      return current().diskSource(media.url) === source ? hit : null;
    },
    resolve: orderImageWrites(url => current().diskSource(url), async (orderedCommit, media, opts, hooks) => {
      const deps = current();
      const owner = getMobileAuthOwner();
      const bareDiskSource = deps.diskSource(media.url);
      const assertCurrent = () => {
        if (!isMobileAuthOwnerCurrent(owner) || current().diskSource(media.url) !== bareDiskSource) {
          throw new Error('MEDIA_SOURCE_CHANGED');
        }
      };
      const fetchSourceVersion = async (): Promise<string | undefined> => {
        assertCurrent();
        if (deps.deviceId && isSharedTaskPeer(deps.deviceId)) return undefined;
        const metadata = await deps.fetchRemoteMedia(media.url, { metadataOnly: true }).catch(() => null);
        assertCurrent();
        return validFileVersion(metadata?.version) ? metadata.version : undefined;
      };
      const verifySource = async (version: string) => (await fetchSourceVersion()) === version;
      const commit = <T>(version: string | undefined, store: () => Promise<T>) =>
        orderedCommit(version, store, verifySource);
      const videoDiskSource = media.videoCompat ? `compat=${media.videoCompat}\u0000${bareDiskSource}` : bareDiskSource;
      const thumbDiskSource = 'thumb\u0000' + bareDiskSource;
      const diskSource = (media.thumbnail ? 'thumb\u0000' : '') + bareDiskSource;
      const diskCache = await sharedRemoteMediaDiskCache().catch(() => null);
      const mutable = isMutableImage(media);
      const retain = mutable ? retainImageFile : undefined;
      type PreviousImage = RemoteMediaDiskCacheHit & { legacyThumbHash?: string };
      const previousImage = async (source: string, sourceVersion?: string): Promise<PreviousImage | null> => {
        if (!mutable || !diskCache) return null;
        const previous = await diskCache.lookup(source).catch(() => null);
        if (!previous || source !== thumbDiskSource || previous.sourceVersion || previous.versionKind) {
          return previous;
        }
        const legacyThumbHash = await sha256MobileAttachmentFile(previous.uri, previous.size).catch(() => undefined);
        return { ...previous, legacyThumbHash };
      };
      const invalidateCounterpart = async (
        source: string,
        sourceVersion: string | undefined,
        previous: PreviousImage | null,
        revision: string | undefined,
        versionKind?: RemoteMediaVersionKind,
      ): Promise<void> => {
        if (!mutable || !diskCache) return;
        const counterpart = source === bareDiskSource ? thumbDiskSource : bareDiskSource;
        const existing = await diskCache.lookup(counterpart).catch(() => null);
        if (!existing) return;
        const counterpartVersion = existing.sourceVersion;
        const legacyThumbChanged = async (refreshedRevision: string | undefined): Promise<boolean> => {
          if (!previous?.legacyThumbHash || existing.versionKind) return false;
          const refreshed = await diskCache.lookup(source, refreshedRevision).catch(() => null);
          if (!refreshed || refreshed.mimeType !== previous.mimeType) return false;
          const hash = await sha256MobileAttachmentFile(refreshed.uri, refreshed.size).catch(() => undefined);
          return !!hash && hash !== previous.legacyThumbHash;
        };
        let stale = false;
        if (sourceVersion) {
          const previousSourceVersion = previous?.sourceVersion;
          if (counterpartVersion) {
            stale = counterpartVersion !== sourceVersion;
          } else if (previousSourceVersion) {
            stale = previousSourceVersion !== sourceVersion;
          } else if (existing.version !== sourceVersion) {
            stale = await legacyThumbChanged(sourceVersion);
          }
        } else if (counterpartVersion) {
          const sameVersionlessRevision = Boolean(
            versionKind
            && previous
            && !previous.sourceVersion
            && previous.versionKind === versionKind
            && previous.version
            && revision
            && previous.version === revision,
          );
          if (!sameVersionlessRevision) {
            const currentVersion = await fetchSourceVersion().catch(() => undefined);
            stale = !!currentVersion && currentVersion !== counterpartVersion;
          }
        } else if (await legacyThumbChanged(revision)) {
          const currentVersion = await fetchSourceVersion().catch(() => undefined);
          stale = !!currentVersion && currentVersion !== existing.version;
        }
        if (stale) await diskCache.remove(counterpart, existing).catch(() => undefined);
      };
      if (media.kind === 'image' && !mutable && !opts?.skipCache && diskCache) {
        const hit = hooks?.diskChecked
          ? media.thumbnail ? await lookupImage(diskCache, bareDiskSource) : null
          : await lookupImage(diskCache, diskSource, media.thumbnail ? bareDiskSource : undefined);
        if (hooks?.imageOpen) hooks.imageOpen.details.cache = hit ? 'disk' : 'miss';
        if (hit) return hit;
      }
      const imageOpen = hooks?.imageOpen;
      let viaCloud = false;
      let cloudKey = '';
      const fileOptions = media.kind === 'file' ? {
        stream: false,
        latest: true,
        onFileExportStart: () => { viaCloud = true; },
        onOssKey: (key: string) => { cloudKey = key; },
        onProgress: (loaded: number, total: number) => hooks?.onProgress(viaCloud ? loaded / 2 : loaded, total),
        onDownloadProgress: (loaded: number, total: number) =>
          hooks?.onProgress(viaCloud ? (total + loaded) / 2 : loaded, total),
      } : {};
      let retainedImage = false;
      const retainImage = diskCache && (async (image: MobileResolvedRemoteMedia, source: string) => {
        const revision = mutable
          ? image.sourceVersion ?? await sha256MobileAttachmentFile(image.url, image.size)
          : undefined;
        const versionKind: RemoteMediaVersionKind | undefined = mutable && !image.sourceVersion ? 'file' : undefined;
        const copy = await commit(image.sourceVersion, async () => {
          const previous = await previousImage(source, image.sourceVersion);
          const hit = revision && !opts?.skipCache ? await diskCache.lookup(source, revision, retain) : null;
          const local = hit?.size === image.size && hit.mimeType === image.mimeType
            && hit.sourceVersion === image.sourceVersion
            && hit.versionKind === versionKind
            ? hit
            : await diskCache.store(source, image.url, image.mimeType, image.size, revision, image.sourceVersion, versionKind)
              ? await diskCache.lookup(source, revision, retain)
              : null;
          if (local) await invalidateCounterpart(source, image.sourceVersion, previous, revision, versionKind);
          return local;
        });
        if (copy === undefined) {
          retainedImage = true;
          retainImageFile(image.url, () => protectPeerMedia(image.url));
          return image;
        }
        if (!copy) throw new Error('IMAGE_CACHE_FAILED');
        retainedImage = true;
        return { ...image, url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
      });
      const original = mutable && !media.thumbnail && !opts?.skipCache && diskCache &&
        deps.deviceId && !isScopedPeer(deps.deviceId)
        ? await diskCache.lookup(bareDiskSource, undefined, retain).catch(() => undefined)
        : undefined;
      assertCurrent();
      const resolve = () => resolveMobileRemoteMedia(media, {
        fetchRemoteMedia: (url, options) => {
          assertCurrent();
          const request = hooks?.videoUploadRequested || (original === null && options?.originalImage)
            ? {
              ...options,
              ...(hooks?.videoUploadRequested ? { videoUploadRequested: hooks.videoUploadRequested } : {}),
              ...(original === null && options?.originalImage ? { originalCacheMiss: true } : {}),
            } : options;
          return deps.fetchRemoteMedia(url, imageOpen
            ? { ...request, onFileTrace: trace => { imageOpen.details.trace = trace; } }
            : request);
        },
        ...(retainImage ? {
          retainLocalImage: async (image: MobileResolvedRemoteMedia) => {
            if (image.preview) throw new Error('IMAGE_PREVIEW_REJECTED_AS_ORIGINAL');
            return retainImage(image, bareDiskSource);
          },
          retainLocalPreview: (image: MobileResolvedRemoteMedia) =>
            retainImage(image, image.preview ? diskSource : bareDiskSource),
        } : {}),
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
        ...(media.adaptivePlayback ? { adaptivePlayback: media.adaptivePlayback } : {}),
        ...(mutable ? { revalidate: true } : {}),
        ...(hooks?.prefetch && media.kind === 'image' ? { yieldsToReads: true } : {}),
        ...(media.videoCompat ? { videoCompat: media.videoCompat } : {}),
        ...fileOptions,
      });
      const resolveOriginal = async (): Promise<MobileResolvedRemoteMedia> => {
        if (!original || !validFileVersion(original.sourceVersion) || !original.mimeType.startsWith('image/')) return resolve();
        const metadata = await deps.fetchRemoteMedia(media.url, { metadataOnly: true });
        assertCurrent();
        if (metadata.version !== original.sourceVersion || metadata.size !== original.size ||
            metadata.mimeType !== original.mimeType) return resolve();
        retainedImage = true;
        return {
          url: original.uri, size: original.size, mimeType: original.mimeType, sourceVersion: original.sourceVersion,
          ossKey: '', previewable: true, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
        };
      };
      const resolved = await resolveOriginal().catch(async (error: unknown) => {
        if (cloudKey && isMobileAuthOwnerCurrent(owner)) deleteObject({ ossKey: cloudKey });
        if (mutable && diskCache && deps.deviceId && !isSharedTaskPeer(deps.deviceId)
          && (isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error))) {
          assertCurrent();
          if (!media.thumbnail) {
            const [thumbHit, originalHit] = await Promise.all([
              diskCache.lookup(thumbDiskSource).catch(() => null),
              diskCache.lookup(bareDiskSource).catch(() => null),
            ]);
            if (thumbHit?.sourceVersion && originalHit?.sourceVersion && thumbHit.sourceVersion !== originalHit.sourceVersion) {
              throw error;
            }
          }
          const cached = media.thumbnail
            ? await lookupImage(diskCache, diskSource, bareDiskSource, retain)
            : await lookupImage(diskCache, bareDiskSource, undefined, retain);
          if (cached) return media.thumbnail ? cached : { ...cached, cachedOriginalFallback: true };
        }
        throw error;
      });
      try { assertCurrent(); }
      catch (error) { resolved.closeUnusedStream?.(); throw error; }
      if (media.kind === 'file' && !resolved.protectLocalFile && resolved.url.startsWith('file://')) {
        return { ...resolved, protectLocalFile: () => protectPeerMedia(resolved.url) };
      }
      const inline = resolved.inlineBase64;
      if (inline && diskCache) {
        if (mutable && resolved.previewable) {
          const revision = resolved.sourceVersion ?? await localImageRevision(inline).catch(() => undefined);
          if (!revision) return resolved;
          const versionKind: RemoteMediaVersionKind | undefined = resolved.sourceVersion ? undefined : 'inline';
          const stored = await commit(resolved.sourceVersion, async () => {
            const previous = await previousImage(diskSource, resolved.sourceVersion);
            const saved = await diskCache.storeBytes(
              diskSource, inline, resolved.mimeType, revision, resolved.sourceVersion, versionKind,
            ).catch(() => false);
            if (saved) await invalidateCounterpart(diskSource, resolved.sourceVersion, previous, revision, versionKind);
            return saved;
          });
          const copy = stored ? await diskCache.lookup(diskSource, revision, retain).catch(() => null) : null;
          return localCopyResolvedMedia(resolved, copy) ?? resolved;
        }
        return cacheInlineRemoteMedia(
          media.kind,
          resolved,
          diskCache,
          media.kind === 'video' ? videoDiskSource : diskSource,
        );
      }
      if (media.kind === 'image' && resolved.previewable && diskCache && !retainedImage) {
        const targetDiskSource = resolved.preview ? diskSource : bareDiskSource;
        const revision = mutable ? resolved.sourceVersion : undefined;
        if (mutable && !revision) return resolved;
        const store = commit(revision, async () => {
          const previous = await previousImage(targetDiskSource, revision);
          const saved = await diskCache.store(targetDiskSource, resolved.url, resolved.mimeType, resolved.size, revision, revision)
            .catch(() => false);
          if (saved) await invalidateCounterpart(targetDiskSource, revision, previous, revision);
          return saved;
        });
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
    }),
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
