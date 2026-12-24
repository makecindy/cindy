import { Directory, File, Paths } from "expo-file-system";
import { MediaDownloadAuthorizationError } from '@/session/attachmentFailure';
import { peerDownloadResumes } from "./peerFileResume";
import { lookupVideoStart, openVideoRangeCache } from "./videoRangeCache";
import { sniffImageMimeFromBase64 } from "@/session/imageAnnotationModel";
import {
  CryptoDigestAlgorithm,
  digestStringAsync,
  randomUUID,
} from "expo-crypto";
import {
  FILE_INLINE_MAX_BYTES,
  validFileVersion,
  type DeviceFileResult,
  type NormalizedFilePeerPreview,
} from "@cindy/device-link";
import { createRemoteMediaDiskCache } from "@/session/remoteMediaDiskCache";
import { createExpoRemoteMediaDiskCacheIO, downloadRemoteMediaShareTemp, withDownloadedRemoteMediaFile } from "@/session/remoteMediaDiskCacheExpo";
import {
  PEER_FILE_DISK_RESERVE_BYTES,
  recordPeerMedia,
  peerFileDownloadResumeKey,
  peerMediaUri,
  releasePeerMedia,
  type LocalPeerMedia,
} from "./peerFileRegistry";

type Metadata = Pick<DeviceFileResult, "size" | "mimeType" | "version">;
function imagePreviewCacheKey(
  device: string,
  url: string,
  preview: NormalizedFilePeerPreview,
): string {
  return `file-preview:${JSON.stringify([device, url, preview.format, preview.maxWidth])}`;
}
const caches = new Map<string, ReturnType<typeof openPeerFileCache>>();
export function createPeerFileCache(owner: string) {
  let cache = caches.get(owner);
  if (!cache) {
    cache = openPeerFileCache(owner);
    caches.set(owner, cache);
    void cache.catch(() => {
      if (caches.get(owner) === cache) caches.delete(owner);
    });
  }
  return cache;
}
async function openPeerFileCache(owner: string) {
  const namespace = `files-${await digestStringAsync(CryptoDigestAlgorithm.SHA256, owner)}`;
  const cache = createRemoteMediaDiskCache(
    createExpoRemoteMediaDiskCacheIO(namespace),
    {
      availableBytes: () => Paths.availableDiskSpace,
      reserveBytes: PEER_FILE_DISK_RESERVE_BYTES,
      persistAccess: true,
    },
  );
  const videoSource = (device: string, url: string) => JSON.stringify([namespace, device, url]);
  const api = {
    async lookupVideo(device: string, url: string) {
      const source = JSON.stringify([device, url]);
      const hit = await cache.lookup(source);
      if (!hit || !validFileVersion(hit.version) || !hit.mimeType.startsWith('video/')) return;
      const file = new File(hit.uri);
      const isOpen = () => file.exists && file.size === hit.size;
      return { ...hit, url: hit.uri, isOpen, close: async () => {},
        retain() {
          if (!isOpen()) throw new Error('FILE_PEER_UNAVAILABLE');
          return cache.protect(source, hit.uri);
        },
      };
    },
    lookupVideoStart(device: string, url: string) {
      return lookupVideoStart(videoSource(device, url), peerDownloadResumes.peekVideo(owner, device, url));
    },
    videoRanges(device: string, url: string, metadata: Metadata) {
      const source = JSON.stringify([device, url]);
      const partial = () => {
        const download = peerDownloadResumes.peekVideo(owner, device, url);
        return download && download.version === metadata.version && download.totalSize === metadata.size
          ? download : undefined;
      };
      return openVideoRangeCache(videoSource(device, url), metadata.version, metadata.size, async uri => {
        const saved = await cache.store(source, uri, metadata.mimeType, metadata.size, metadata.version);
        if (saved && partial()) peerDownloadResumes.discard(owner, device, url);
        return saved;
      }, partial);
    },
    lookupAvatar: (identity: string) => cache.lookup(`companion-avatar:${identity}`),
    storeAvatar: async (identity: string, uri: string, mime: string, active: () => boolean) => {
      if (uri.startsWith('file://')) {
        const file = new File(uri);
        return active() && file.exists && file.size > 0 && file.size <= 5 * 1024 * 1024
          ? cache.store(`companion-avatar:${identity}`, uri, mime, file.size) : false;
      }
      return withDownloadedRemoteMediaFile(uri, mime, 5 * 1024 * 1024, async file => {
        const { readAsStringAsync, EncodingType } = await import('expo-file-system/legacy');
        const head = await readAsStringAsync(file.uri, { encoding: EncodingType.Base64, position: 0, length: 16 });
        const actualMime = sniffImageMimeFromBase64(head);
        return active() && actualMime ? cache.store(`companion-avatar:${identity}`, file.uri, actualMime, file.size) : false;
      },
      new AbortController().signal);
    },
    async readLatest(device: string, url: string, active: () => boolean): Promise<DeviceFileResult | null> {
      const hit = await cache.lookup(JSON.stringify([device, url]));
      if (!active() || !hit || !validFileVersion(hit.version)) return null;
      const metadata = { size: hit.size, mimeType: hit.mimeType, version: hit.version };
      return hit.size <= FILE_INLINE_MAX_BYTES
        ? api.readInline(device, url, metadata, active)
        : api.read(device, url, metadata, active);
    },
    async download(device: string, url: string, metadata: Metadata, downloadUrl: string,
      active: () => boolean, signal?: AbortSignal,
      onProgress?: (loaded: number, total: number) => void): Promise<LocalPeerMedia | null> {
      if (!active() || !validFileVersion(metadata.version) || !(await api.prune(device, url, metadata.size))) return null;
      const uri = await downloadRemoteMediaShareTemp(downloadUrl, metadata.mimeType, undefined, signal, onProgress, {
        resumeKey: peerFileDownloadResumeKey(owner, device, url, metadata),
        expectedSize: metadata.size,
        reportAuthorizationFailure: true,
      }).catch(async (error: unknown) => {
        if (error instanceof MediaDownloadAuthorizationError) {
          if (active()) await api.invalidate(device, url).catch(() => undefined);
          if (signal?.aborted) await error.discardCheckpoint();
        }
        throw error;
      });
      if (!uri) return null;
      const file = new File(uri);
      const dispose = () => { if (file.exists) file.delete(); };
      if (!active() || signal?.aborted || file.size !== metadata.size) { dispose(); return null; }
      const result = { ossKey: '', ...metadata };
      if (!recordPeerMedia(result, uri, dispose)) { dispose(); return null; }
      await api.store(device, url, metadata, result).catch(() => undefined);
      if (!active() || signal?.aborted) { releasePeerMedia(uri); return null; }
      return result;
    },
    async readInline(device: string, url: string, metadata: Metadata, active: () => boolean) {
      if (!validFileVersion(metadata.version) || metadata.size > FILE_INLINE_MAX_BYTES) return null;
      const hit = await cache.lookup(JSON.stringify([device, url]), metadata.version);
      if (!active() || !hit || hit.size !== metadata.size) return null;
      const inlineBase64 = await new File(hit.uri).base64();
      if (!active()) return null;
      return { ossKey: '', ...metadata, inlineBase64 };
    },
    async storeInline(device: string, url: string, result: DeviceFileResult) {
      if (!validFileVersion(result.version) || typeof result.inlineBase64 !== 'string'
        || result.size > FILE_INLINE_MAX_BYTES) return;
      await cache.store(JSON.stringify([device, url]),
        `data:${result.mimeType};base64,${result.inlineBase64}`, result.mimeType, result.size, result.version);
    },
    prune: (device: string, url: string, size: number) => cache.prune(2 * size, JSON.stringify([device, url])),
    lookupPreview: async (identity: string, previousTransfer?: { device: string; url: string }) =>
      await cache.lookup(`html-preview:${identity}`) ?? (previousTransfer
        ? cache.lookup(JSON.stringify([previousTransfer.device, previousTransfer.url])) : null),
    storePreview: (identity: string, uri: string, mime: string, size: number) =>
      cache.store(`html-preview:${identity}`, uri, mime, size),
    invalidate: (device: string, url: string) =>
      cache.remove(JSON.stringify([device, url])),
    invalidateImagePreview: (
      device: string,
      url: string,
      preview: NormalizedFilePeerPreview,
    ) => cache.remove(imagePreviewCacheKey(device, url, preview)),
    async readImagePreview(
      device: string,
      url: string,
      preview: NormalizedFilePeerPreview,
      metadata: Metadata | undefined,
      active: () => boolean,
    ) {
      if (!metadata || !validFileVersion(metadata.version)) return null;
      const source = imagePreviewCacheKey(device, url, preview);
      const hit = await cache.lookup(source, metadata.version);
      if (!active() || !hit) return null;
      if (!(await cache.prune(hit.size, source)) || !active()) return null;
      const directory = new Directory(
        Paths.cache,
        "remote-media-share",
        "file-peer",
      );
      directory.create({ intermediates: true, idempotent: true });
      const copy = new File(directory, randomUUID());
      const dispose = () => {
        if (copy.exists) copy.delete();
      };
      try {
        await new File(hit.uri).copy(copy);
        if (!active() || copy.size !== hit.size) {
          dispose();
          return null;
        }
        const result: LocalPeerMedia = {
          ossKey: "",
          size: hit.size,
          mimeType: hit.mimeType,
          preview: true,
        };
        if (recordPeerMedia(result, copy.uri, dispose)) return result;
      } catch {
      }
      dispose();
      return null;
    },
    async storeImagePreview(
      device: string,
      url: string,
      preview: NormalizedFilePeerPreview,
      metadata: Metadata | undefined,
      result: LocalPeerMedia,
    ) {
      if (
        !metadata ||
        !validFileVersion(metadata.version) ||
        result.preview !== true
      )
        return;
      const uri = peerMediaUri(result);
      const source = imagePreviewCacheKey(device, url, preview);
      if (!uri || !(await cache.prune(2 * result.size, source))) return;
      await cache.store(
        source,
        uri,
        result.mimeType,
        result.size,
        metadata.version,
      );
    },
    async read(
      device: string,
      url: string,
      metadata: Metadata | undefined,
      active: () => boolean,
    ) {
      if (!metadata || !validFileVersion(metadata.version)) return null;
      const source = JSON.stringify([device, url]);
      const hit = await cache.lookup(source, metadata.version);
      if (!active() || !hit || hit.size !== metadata.size) return null;
      if (!(await cache.prune(metadata.size, source)) || !active()) return null;
      const directory = new Directory(
        Paths.cache,
        "remote-media-share",
        "file-peer",
      );
      directory.create({ intermediates: true, idempotent: true });
      const copy = new File(directory, randomUUID());
      const dispose = () => {
        if (copy.exists) copy.delete();
      };
      try {
        await new File(hit.uri).copy(copy);
        if (!active() || copy.size !== metadata.size) {
          dispose();
          return null;
        }
        const result = { ossKey: "", ...metadata };
        if (recordPeerMedia(result, copy.uri, dispose)) return result;
      } catch {
      }
      dispose();
      return null;
    },
    async store(
      device: string,
      url: string,
      metadata: Metadata | undefined,
      result: LocalPeerMedia,
    ) {
      if (
        !metadata ||
        result.preview === true ||
        !validFileVersion(metadata.version) ||
        result.version !== metadata.version ||
        result.size !== metadata.size
      )
        return;
      const uri = peerMediaUri(result);
      if (!uri || !(await api.prune(device, url, result.size))) return;
      await cache.store(
        JSON.stringify([device, url]),
        uri,
        result.mimeType,
        result.size,
        metadata.version,
      );
    },
  };
  return api;
}
