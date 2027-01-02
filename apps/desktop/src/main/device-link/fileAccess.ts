import {
  readDeviceFile,
  DL_MEDIA_FETCH_CHANNEL,
  FILE_PEER_CHANNEL,
  FILE_PEER_MAX_BYTES,
  FILE_INLINE_MAX_BYTES,
  isSharedTaskPeer,
  isScopedPeer,
  parseFilePeerPreview,
  validFileVersion,
  type DeviceFileResult,
  type FilePeerPreview,
} from '@cindy/device-link';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openRemotePeerMediaStream,
  type PeerStreamFallback,
  type PeerStreamFileResult,
} from './peerMediaStream';
import { tryPeerFile, copyReceivedFile } from './filePeer';
import { activeOwnerScopeKey } from '../appSessionState';
import { captureFilePeerScope } from './filePeerScope';
import { downloadCache } from './remoteVideoCache';
import { continuePartialDownload, finishCloudDownload, isResumableDownload } from './partialDownloadCore';
import { downloadToFile, openMediaStream, removeRemote } from './mediaTransfer.desktop';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import type { VideoRangeCache } from './remoteVideoCacheCore';
import { captureRemoteMediaCacheValidity } from './remoteMediaPersistentCache';

type Invoke = Parameters<typeof tryPeerFile>[2];
type LocalFileResult = DeviceFileResult & { path: string; preview?: boolean; dispose(): Promise<void> };
const latestFiles = new Map<string, { url: string; metadata: DeviceFileResult }>();
const playbackStreams = new Map<string, PeerStreamFileResult>();
const fileReadPeers = new Map<string, { expiresAt: number; current(): boolean }>();
const FILE_READ_CAPABILITY_TTL_MS = 30_000;
let latestOwner = '';
export function readRemoteDeviceFile(
  device: string,
  url: string,
  rawInvoke: Invoke,
  options: {
    signal?: AbortSignal;
    onProgress?: (received: number, total: number) => void;
    skipCache?: boolean;
    cacheFirst?: boolean;
    maxPeerBytes?: number;
    maxBytes?: number;
    stream?: boolean;
    playback?: boolean;
    playbackFallback?: PeerStreamFallback;
    playbackCache?: (metadata: DeviceFileResult) => VideoRangeCache | undefined;
    preview?: FilePeerPreview;
    workdir?: string;
    relPath?: string;
    previewBaseDir?: string;
    fallback?: () => Promise<DeviceFileResult>;
    assertCacheCurrent?: () => void;
    yieldsToReads?: boolean;
    scheduleRevalidation?: (revalidate: () => Promise<void>) => void;
    beforeRetainDownload?: () => void;
  } = {},
) {
  const normalizedPreview = options.preview ? parseFilePeerPreview(options.preview) : undefined;
  const owner = captureDataOwnerBroadcastScope();
  const assertCacheCurrent = options.assertCacheCurrent ?? captureRemoteMediaCacheValidity();
  const isCurrent = captureFilePeerScope(device);
  const scope = activeOwnerScopeKey();
  if (latestOwner !== scope) { latestFiles.clear(); playbackStreams.clear(); fileReadPeers.clear(); latestOwner = scope; }
  const checkVideo = () => {
    if (!isCurrent() || options.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
    assertCacheCurrent();
  };
  const resumable = (media: DeviceFileResult) => !options.stream && !options.skipCache && !normalizedPreview &&
    !isScopedPeer(device) && isResumableDownload(media);
  let retained: { metadata: DeviceFileResult; received: number } | undefined;
  const resumeProgress = (media: DeviceFileResult) => {
    const prefix = retained;
    if (!prefix || prefix.metadata.version !== media.version || prefix.metadata.size !== media.size ||
      prefix.metadata.mimeType !== media.mimeType) return options.onProgress;
    return (received: number, total: number) => {
      if (received <= prefix.received && received < total) return;
      prefix.received = received;
      options.onProgress?.(received, total);
    };
  };
  const cacheKey = JSON.stringify([scope, device, url, options.workdir, options.relPath]);
  let returnedCached = false;
  const isPreviewResult = (result: DeviceFileResult | LocalFileResult | PeerStreamFileResult): boolean =>
    ('preview' in result && result.preview === true) ||
    Boolean(
      normalizedPreview &&
        !result.ossKey &&
        typeof result.inlineBase64 === 'string' &&
        !validFileVersion(result.version),
    );
  const remember = (result: DeviceFileResult) => {
    if (isCurrent() && !isPreviewResult(result) && validFileVersion(result.version))
      latestFiles.set(cacheKey, { url, metadata: { ossKey: '', size: result.size, mimeType: result.mimeType, version: result.version } });
    return result;
  };
  const invoke: Invoke = async (target, channel, args) => {
    const closing = channel === FILE_PEER_CHANNEL &&
      (args[0] as { action?: unknown } | undefined)?.action === 'close';
    if (closing
      ? !isDataOwnerBroadcastScopeCurrent(owner)
      : options.signal?.aborted || !isCurrent())
      throw new Error('FILE_PEER_CANCELLED');
    return rawInvoke(target, channel, args);
  };
  const fetch = async (prepareOnly: boolean, metadataOnly = false, thumbnail = false, startImage = false): Promise<DeviceFileResult> => {
    const response = await invoke(device, DL_MEDIA_FETCH_CHANNEL, [
      {
        url,
        prepareOnly,
        ...(metadataOnly && !isSharedTaskPeer(device) ? { metadataOnly: true } : {}),
        ...(thumbnail ? { thumbnail: true } : {}),
        ...(startImage ? { mediaStart: 'image' } : {}),
        ...(options.skipCache ? { skipCache: true } : {}),
      },
    ]);
    if (!response.ok) {
      const error = (response as { error?: { code?: string; message?: string } }).error;
      throw new Error(`${error?.code ?? 'FILE_READ_FAILED'}: ${error?.message ?? ''}`);
    }
    return response.result as DeviceFileResult;
  };
  const storeInline = async (result: DeviceFileResult) => {
    const { remoteFileVersionCache } = await import('./remoteFileVersionCache');
    if (options.signal?.aborted || !isCurrent()) return;
    await remoteFileVersionCache(device, url, { ...result, assertCacheCurrent })
      ?.put(Buffer.from(result.inlineBase64!, 'base64'));
  };
  const fallback = !isSharedTaskPeer(device) && options.fallback
    ? options.fallback
    : () => fetch(false, false, Boolean(normalizedPreview));
  return readDeviceFile<LocalFileResult | PeerStreamFileResult>({
    cacheFirst: options.skipCache || options.cacheFirst === false || isSharedTaskPeer(device) ? undefined : {
      read: async () => {
        const previous = latestFiles.get(cacheKey);
        if (!previous || previous.metadata.mimeType.startsWith('video/') ||
          (options.stream && previous.metadata.mimeType.startsWith('audio/'))) return null;
        const { remoteFileVersionCache } = await import('./remoteFileVersionCache');
        const path = await remoteFileVersionCache(device, previous.url, { ...previous.metadata, assertCacheCurrent })?.get();
        if (!path) return null;
        if (previous.metadata.size <= FILE_INLINE_MAX_BYTES) {
          const bytes = await fs.readFile(path);
          if (bytes.length !== previous.metadata.size) return null;
          url = previous.url;
          returnedCached = true;
          return { ...previous.metadata, inlineBase64: bytes.toString('base64') };
        }
        const copy = await copyReceivedFile({ ...previous.metadata, path, dispose: async () => {} });
        url = previous.url;
        returnedCached = true;
        return { ...copy, ossKey: '' };
      },
      retain: async (result) => {
        if (isPreviewResult(result)) return;
        if (result.ossKey && validFileVersion(result.version)) {
          const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-file-peer-'));
          try {
            const file = path.join(directory, 'file');
            options.beforeRetainDownload?.();
            await downloadToFile(result.ossKey, file, undefined, undefined, options.signal);
            if (!isCurrent() || options.signal?.aborted) return;
            if ((await fs.stat(file)).size !== result.size) return;
            const { remoteFileVersionCache } = await import('./remoteFileVersionCache');
            await remoteFileVersionCache(device, url, { ...result, assertCacheCurrent })?.put(file);
          } finally { await fs.rm(directory, { recursive: true, force: true }); }
        }
        remember(result);
      },
      scheduleRevalidation: options.scheduleRevalidation,
    },
    inline: () => fetch(true),
    revalidate: () => fetch(true, true),
    inlineCache: {
      read: async (metadata) => {
        const { remoteFileVersionCache } = await import('./remoteFileVersionCache');
        const cache = remoteFileVersionCache(device, url, { ...metadata, assertCacheCurrent });
        if (options.skipCache) {
          await cache?.invalidate();
          return null;
        }
        const path = await cache?.get();
        if (!path) return null;
        const bytes = await fs.readFile(path);
        if (bytes.length !== metadata.size) return null;
        return { ossKey: '', size: bytes.length, mimeType: metadata.mimeType,
          version: metadata.version, inlineBase64: bytes.toString('base64') };
      },
      store: storeInline,
    },
    stream: options.stream,
    peerStream: options.playback && !isSharedTaskPeer(device) ? async metadata => {
      const previous = playbackStreams.get(cacheKey);
      if (!options.signal && !options.skipCache && previous?.isAvailable() &&
        previous.version === metadata.version && previous.size === metadata.size && previous.mimeType === metadata.mimeType) {
        playbackStreams.delete(cacheKey); playbackStreams.set(cacheKey, previous);
        return previous;
      }
      playbackStreams.delete(cacheKey);
      const stream = await openRemotePeerMediaStream(
        device,
        url,
        invoke,
        metadata,
        isCurrent,
        options.signal,
        options.playbackFallback,
        options.skipCache ? undefined : options.playbackCache?.(metadata),
      );
      if (stream && !options.signal && stream.isAvailable()) {
        for (const [key, value] of playbackStreams) if (!value.isAvailable()) playbackStreams.delete(key);
        playbackStreams.set(cacheKey, stream);
        if (playbackStreams.size > 8) playbackStreams.delete(playbackStreams.keys().next().value!);
      }
      return stream;
    } : undefined,
    signal: options.signal,
    isCurrent,
    discard: async (result) => {
      if ('dispose' in result && typeof result.dispose === 'function') await result.dispose();
      else if (result.ossKey && isDataOwnerBroadcastScopeCurrent(owner))
        await removeRemote(result.ossKey);
    },
    prepare: async () => {
      if (options.workdir && options.fallback) {
        const ordinaryRead = options.cacheFirst === false && !options.skipCache && !normalizedPreview &&
          !options.stream && !isScopedPeer(device) && !isSharedTaskPeer(device);
        const known = ordinaryRead && fileReadPeers.get(device);
        const probe = !known || known.expiresAt <= Date.now() || !known.current();
        if (probe) {
          const caps = await invoke(device, 'file-browser:remote-op', [
            { op: 'caps', workdir: options.workdir },
          ]);
          if (options.signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
          if (!caps.ok) throw new Error('FILE_CAPABILITY_FAILED');
          if (!(caps.result as { fileRead?: boolean })?.fileRead) return fallback();
        }
        const reference = await invoke(device, 'file-browser:remote-op', [
          { op: 'fileUrl', workdir: options.workdir, relPath: options.relPath },
        ]);
        const file = reference.result as { ok?: boolean; url?: string; message?: string };
        if (!reference.ok || !file?.ok || !file.url) {
          if (known && fileReadPeers.get(device) === known) fileReadPeers.delete(device);
          throw new Error(file?.message ?? 'FILE_READ_FAILED');
        }
        if (ordinaryRead && probe && isCurrent()) {
          fileReadPeers.set(device, { expiresAt: Date.now() + FILE_READ_CAPABILITY_TTL_MS, current: isCurrent });
        }
        url = file.url;
        if (options.maxBytes !== undefined || options.previewBaseDir) {
          const bounded = new URL(url);
          if (options.previewBaseDir) bounded.searchParams.set('baseDir', options.previewBaseDir);
          if (options.maxBytes !== undefined) bounded.searchParams.set('maxBytes', String(options.maxBytes));
          url = bounded.toString();
        }
        if (ordinaryRead && options.maxBytes !== undefined && !latestFiles.has(cacheKey)) {
          if (options.maxBytes <= FILE_INLINE_MAX_BYTES) return fetch(true);
          if (options.maxBytes <= 512 * 1024 && /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(options.relPath ?? '')) {
            const image = await fetch(true, true, false, true);
            if (image.size > FILE_INLINE_MAX_BYTES && validFileVersion(image.version) && typeof image.inlineBase64 === 'string')
              await storeInline(image).catch(() => undefined);
            return image;
          }
        }
      }
      return fetch(true, true);
    },
    peer: async (metadata) => {
      if (
        isSharedTaskPeer(device) ||
        metadata.size > Math.min(options.maxPeerBytes ?? FILE_PEER_MAX_BYTES, FILE_PEER_MAX_BYTES)
      )
        return null;
      const cache = resumable(metadata) ? downloadCache(device, url, metadata) : undefined;
      const continueDownload = () => cache ? continuePartialDownload(cache, metadata, {
        open: () => openRemotePeerMediaStream(device, url, invoke, metadata, isCurrent,
          options.signal, undefined, cache, options.yieldsToReads),
        check: checkVideo, signal: options.signal, onProgress: resumeProgress(metadata),
      }) : Promise.resolve(null);
      const continued = await continueDownload();
      if (continued) return continued;
      const partial = cache && {
        ...(options.yieldsToReads ? { yieldsToReads: true } : {}),
        keep: async (file: string, received: number, source: { version?: string; size: number }) => {
          if (source.version !== metadata.version || source.size !== metadata.size) return false;
          if (!(await cache.adopt(file, received))) return false;
          retained = { metadata, received };
          return true;
        },
      };
      const peerMetadata = { ...metadata, ...(options.skipCache ? { skipCache: true } : {}), assertCacheCurrent };
      const result = normalizedPreview
        ? await tryPeerFile(device, url, invoke, options.signal, options.onProgress, peerMetadata, normalizedPreview)
        : partial
          ? await tryPeerFile(device, url, invoke, options.signal, options.onProgress, peerMetadata, undefined, partial)
          : await tryPeerFile(device, url, invoke, options.signal, options.onProgress, peerMetadata);
      if (!result && retained) {
        const rest = await continueDownload();
        if (rest) return rest;
      } else if (!result && !options.signal?.aborted && isCurrent()) {
        try {
          options.onProgress?.(0, metadata.size);
        } catch {
        }
      }
      return result ? { ...result, ossKey: '' } : null;
    },
    isFallbackPreview: normalizedPreview ? isPreviewResult : undefined,
    fallback,
  }).then(async (result): Promise<DeviceFileResult | LocalFileResult | PeerStreamFileResult> => {
    if (!returnedCached) remember(result);
    if (!result.ossKey || !resumable(result)) return result;
    try {
      const cache = downloadCache(device, url, result);
      if (!cache) return result;
      checkVideo();
      const local = await finishCloudDownload(cache, result, {
        open: range => openMediaStream(result.ossKey, range ?? undefined, options.signal),
        check: checkVideo, signal: options.signal, onProgress: resumeProgress(result),
      });
      void removeRemote(result.ossKey).catch(() => {});
      return local;
    } catch {
      if (!isCurrent() || options.signal?.aborted) {
        if (isDataOwnerBroadcastScopeCurrent(owner)) await removeRemote(result.ossKey).catch(() => {});
        throw new Error('FILE_PEER_CANCELLED');
      }
      checkVideo();
      return result;
    }
  });
}
