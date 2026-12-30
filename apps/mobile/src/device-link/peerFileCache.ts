import { Directory, File, Paths } from "expo-file-system";
import { peerDownloadResumes } from "./peerFileResume";
import { adoptDownloadPrefix, downloadPartialKey, hasDownloadPartial, lookupVideoStart, openVideoRangeCache } from "./videoRangeCache";
import { sniffImageMimeFromBase64 } from "@/session/imageAnnotationModel";
import {
  CryptoDigestAlgorithm,
  digestStringAsync,
  randomUUID,
} from "expo-crypto";
import {
  FILE_INLINE_MAX_BYTES,
  FILE_PEER_RANGE_BYTES,
  isScopedPeer,
  originalFileCacheUrl,
  type FilePeerRange,
  validFileVersion,
  type DeviceFileResult,
  type NormalizedFilePeerPreview,
} from "@cindy/device-link";
import { createRemoteMediaDiskCache } from "@/session/remoteMediaDiskCache";
import { createExpoRemoteMediaDiskCacheIO, downloadRemoteFileRange, downloadRemoteMediaShareTemp, withDownloadedRemoteMediaFile } from "@/session/remoteMediaDiskCacheExpo";
import {
  PEER_FILE_DISK_RESERVE_BYTES,
  recordPeerMedia,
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
const originalSource = (device: string, url: string) =>
  JSON.stringify([device, isScopedPeer(device) ? url : originalFileCacheUrl(url)]);
export const DOWNLOAD_INTERRUPTED = 'DOWNLOAD_INTERRUPTED';
const CLOUD_PIECE_BYTES = 8 * FILE_PEER_RANGE_BYTES;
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
  async function lookupOriginal(device: string, url: string, version?: string) {
    const source = originalSource(device, url);
    const legacy = JSON.stringify([device, url]);
    const hit = await cache.lookup(source, version);
    if (hit) return { ...hit, source };
    if (source === legacy) return null;
    const previous = await cache.lookup(legacy, version);
    return previous && { ...previous, source: legacy };
  }
  const videoSource = (device: string, url: string) => JSON.stringify([namespace, device, originalFileCacheUrl(url)]);
  async function stageCopy(source: string, uri: string, metadata: Metadata, active: () => boolean) {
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
      await new File(uri).copy(copy);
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
  }
  async function downloadPieces(device: string, url: string, metadata: Metadata, downloadUrl: string,
    active: () => boolean, signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void) {
    const { size } = metadata;
    const ranges = await api.videoRanges(device, url, metadata, size <= CLOUD_PIECE_BYTES);
    if (!ranges) return;
    const live = () => active() && !signal?.aborted;
    let failures = 0;
    try {
      for (;;) {
        const state = ranges.snapshot();
        if (!state) return;
        if (!live()) return null;
        onProgress?.(state.bytes, size);
        if (state.uri) return await stageCopy(originalSource(device, url), state.uri, metadata, live);
        const end = Math.min(state.limit, state.start + CLOUD_PIECE_BYTES) - 1;
        const piece = await downloadRemoteFileRange(downloadUrl, state.start, end, size, signal,
          loaded => onProgress?.(state.bytes + loaded, size));
        if (piece === 'unsupported') return;
        if (!live()) return null;
        if (!piece) {
          if (++failures > 2) throw new Error(DOWNLOAD_INTERRUPTED);
          await new Promise(resolve => setTimeout(resolve, failures * 1000));
          continue;
        }
        failures = 0;
        ranges.write(state.start, piece);
        if ((ranges.snapshot()?.bytes ?? 0) <= state.bytes) return;
      }
    } finally { ranges.close(); }
  }
  const api = {
    async lookupVideo(device: string, url: string) {
      const hit = await lookupOriginal(device, url);
      if (!hit || !validFileVersion(hit.version) || !hit.mimeType.startsWith('video/')) return;
      const file = new File(hit.uri);
      const isOpen = () => file.exists && file.size === hit.size;
      return { ...hit, url: hit.uri, isOpen, close: async () => {},
        retain() {
          if (!isOpen()) throw new Error('FILE_PEER_UNAVAILABLE');
          return cache.protect(hit.source, hit.uri);
        },
      };
    },
    lookupVideoStart(device: string, url: string) {
      return lookupVideoStart(videoSource(device, url), peerDownloadResumes.peekVideo(owner, device, url));
    },
    videoRanges(device: string, url: string, metadata: Metadata, existingOnly = false) {
      const source = originalSource(device, url);
      const partial = () => {
        const download = peerDownloadResumes.peekVideo(owner, device, url);
        return download && download.version === metadata.version && download.totalSize === metadata.size
          ? download : undefined;
      };
      return openVideoRangeCache(videoSource(device, url), metadata.version, metadata.size, async uri => {
        const saved = await cache.store(source, uri, metadata.mimeType, metadata.size, metadata.version);
        if (saved && partial()) peerDownloadResumes.discard(owner, device, url);
        return saved;
      }, partial, existingOnly);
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
      const hit = /[?&](?:baseDir|maxBytes)=/.test(url)
        ? await cache.lookup(JSON.stringify([device, url])) : await lookupOriginal(device, url);
      if (!active() || !hit || !validFileVersion(hit.version)) return null;
      const metadata = { size: hit.size, mimeType: hit.mimeType, version: hit.version };
      return hit.size <= FILE_INLINE_MAX_BYTES
        ? api.readInline(device, url, metadata, active)
        : api.read(device, url, metadata, active);
    },
    async download(device: string, url: string, metadata: Metadata, downloadUrl: string,
      active: () => boolean, signal?: AbortSignal,
      onProgress?: (loaded: number, total: number) => void): Promise<LocalPeerMedia | null> {
      if (!active() || !validFileVersion(metadata.version)) return null;
      if (!isScopedPeer(device)) {
        const pieces = await downloadPieces(device, url, metadata, downloadUrl, active, signal, onProgress);
        if (pieces !== undefined) return pieces;
      }
      if (!active() || !(await api.prune(device, url, metadata.size))) return null;
      const uri = await downloadRemoteMediaShareTemp(downloadUrl, metadata.mimeType, undefined, signal, onProgress);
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
      const hit = await lookupOriginal(device, url, metadata.version);
      if (!active() || !hit || hit.size !== metadata.size) return null;
      const inlineBase64 = await new File(hit.uri).base64();
      if (!active()) return null;
      return { ossKey: '', ...metadata, inlineBase64 };
    },
    async storeInline(device: string, url: string, result: DeviceFileResult) {
      if (!validFileVersion(result.version) || typeof result.inlineBase64 !== 'string'
        || result.size > FILE_INLINE_MAX_BYTES) return;
      await cache.store(originalSource(device, url),
        `data:${result.mimeType};base64,${result.inlineBase64}`, result.mimeType, result.size, result.version);
    },
    prune: (device: string, url: string, size: number) => cache.prune(2 * size, originalSource(device, url)),
    lookupPreview: async (identity: string, previousTransfer?: { device: string; url: string }) =>
      await cache.lookup(`html-preview:${identity}`) ?? (previousTransfer
        ? lookupOriginal(previousTransfer.device, previousTransfer.url) : null),
    storePreview: (identity: string, uri: string, mime: string, size: number) =>
      cache.store(`html-preview:${identity}`, uri, mime, size),
    async invalidate(device: string, url: string) {
      const legacy = JSON.stringify([device, url]);
      const source = originalSource(device, url);
      await cache.remove(source);
      if (legacy !== source) await cache.remove(legacy);
    },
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
          version: metadata.version,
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
      const hit = await lookupOriginal(device, url, metadata.version);
      if (!active() || !hit || hit.size !== metadata.size) return null;
      return stageCopy(hit.source, hit.uri, metadata, active);
    },
    async resumeDownload(device: string, url: string, metadata: Metadata, active: () => boolean,
      fetch: (range: FilePeerRange) => Promise<Uint8Array | null>, progress?: (bytes: number, total: number) => void,
      turn: <T>(read: () => Promise<T>) => Promise<T> = read => read()) {
      const { version, size } = metadata;
      if (!active() || isScopedPeer(device) || !validFileVersion(version)) return;
      const ranges = await api.videoRanges(device, url, metadata, true);
      if (!ranges) return;
      try {
        for (;;) {
          const state = ranges.snapshot();
          if (!state) return;
          if (!active()) return null;
          try { progress?.(state.bytes, size); } catch {}
          if (state.uri) return await stageCopy(originalSource(device, url), state.uri, metadata, active);
          const advanced = await turn(async () => {
            const next = ranges.snapshot();
            if (!next || next.uri) return true;
            const start = next.start;
            const end = Math.min(next.limit, start + FILE_PEER_RANGE_BYTES) - 1;
            const data = await fetch({ start, end, version });
            if (!active() || data?.length !== end - start + 1) return false;
            ranges.write(start, data);
            return (ranges.snapshot()?.bytes ?? 0) > next.bytes;
          });
          if (!advanced) return null;
        }
      } finally { ranges.close(); }
    },
    partialKey: async (device: string, url: string, metadata: Metadata) => isScopedPeer(device)
      ? undefined : downloadPartialKey(videoSource(device, url), metadata.version, metadata.size),
    hasPartial: hasDownloadPartial,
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
        originalSource(device, url),
        uri,
        result.mimeType,
        result.size,
        metadata.version,
      );
    },
  };
  return api;
}
