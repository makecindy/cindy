import type { PeerStreamFallback, PeerStreamFileResult } from './peerMediaStream';
import { readRemoteDeviceFile } from './fileAccess';
import { protocol, type CustomScheme } from 'electron';
import fs from 'node:fs/promises';

import { createLogger } from '../logger';
import { collectStreamWithLimit, REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions';
import {
  parseRemoteMediaPreview,
  parseRemoteMediaUrl,
  REMOTE_MEDIA_SCHEME,
} from '../../shared/remoteMediaUrl';
import { parseRangeHeader } from '../videoProtocol';
import * as blobStore from '../cindy-media/blobStore.desktop';
import * as ledger from '../cindy-media/ledger';
import { buildRangedFileResponse, buildRangedMediaResponse } from '../cindy-media/rangeResponse';
import { remoteInvoke } from './index';
import { DL_MEDIA_FETCH_CHANNEL, FILE_PEER_CHANNEL, validFileVersion } from '@cindy/device-link';
import { downloadToBuffer, openMediaStream, removeRemote } from './mediaTransfer.desktop';
import * as cache from './remoteMediaCacheStore';
import type { RemoteMediaEntry, StreamEntry } from './remoteMediaCacheStore';
import { activeOwnerScopeKey } from '../appSessionState';
import { remoteFileVersionCache } from './remoteFileVersionCache';
import {
  captureRemoteMediaCacheValidity,
  captureRemoteMediaOwner,
  isImmutableRemoteMedia,
  remoteMediaPersistentCache,
  remoteMediaPreviewPersistentCache,
} from './remoteMediaPersistentCache';

const log = createLogger('device-link:remoteMediaProtocol');

interface MediaFetchResult {
  version?: string;
  ossKey: string;
  mimeType: string;
  size: number;
  inlineBase64?: string;
}

function isStreamable(mimeType: string): boolean {
  return mimeType.startsWith('video/') || mimeType.startsWith('audio/');
}

const LOCAL_BUFFER_MAX = 64 * 1024 * 1024;
const ACTIVE_PEER_STREAM_CAP = 16;
const NON_IMAGE_PERSISTENT_CACHE_RE =
  /\.(?:mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac|glb|gltf)(?:[?#]|$)/i;

type RemoteMediaPreviewSpec = { maxWidth: number; format: 'webp' };

function previewCacheUrl(origUrl: string, preview: RemoteMediaPreviewSpec): string {
  return `${origUrl}\0preview:${preview.format}:${preview.maxWidth}`;
}

function isNonImagePersistentUrl(url: string): boolean {
  return (
    url.startsWith('xdt-video://') ||
    url.startsWith('xdt-audio://') ||
    NON_IMAGE_PERSISTENT_CACHE_RE.test(url)
  );
}

const activePeerStreams = new Map<string, PeerStreamFileResult>();
const peerStreamFallbackInflight = new Map<string, Promise<StreamEntry | null>>();

function peerStreamCacheKey(deviceId: string, origUrl: string): string {
  return `${activeOwnerScopeKey()}\0${deviceId}\0${origUrl}`;
}

function lookupActivePeerStream(deviceId: string, origUrl: string): PeerStreamFileResult | null {
  if (!isImmutableRemoteMedia(origUrl)) return null;
  const key = peerStreamCacheKey(deviceId, origUrl);
  const existing = activePeerStreams.get(key);
  if (!existing) return null;
  if (!existing.isAvailable()) {
    activePeerStreams.delete(key);
    return null;
  }
  activePeerStreams.delete(key);
  activePeerStreams.set(key, existing);
  return existing;
}

function recordActivePeerStream(deviceId: string, origUrl: string, stream: PeerStreamFileResult): void {
  if (!isImmutableRemoteMedia(origUrl) || !stream.isAvailable()) return;
  for (const [key, value] of activePeerStreams) {
    if (!value.isAvailable()) activePeerStreams.delete(key);
  }
  const key = peerStreamCacheKey(deviceId, origUrl);
  activePeerStreams.delete(key);
  activePeerStreams.set(key, stream);
  if (activePeerStreams.size > ACTIVE_PEER_STREAM_CAP) {
    const oldest = activePeerStreams.keys().next().value;
    if (oldest !== undefined) activePeerStreams.delete(oldest);
  }
}

async function serveLocalCindyMediaBlob(
  origUrl: string,
  rangeHeader: string | null,
  saveSignal?: AbortSignal,
  guard?: () => void,
): Promise<Response | null> {
  const assertCurrent = captureRemoteMediaOwner();
  let resolved: { absPath: string; mimeType: string; hash: string };
  try {
    resolved = blobStore.resolveSafe(origUrl);
  } catch {
    return null;
  }
  let buffer: Buffer;
  try {
    if (!await ledger.hasNonCacheBlob(resolved.hash)) return null;
    assertCurrent();
    if (saveSignal) {
      const opened = await blobStore.openBlobFile(origUrl);
      try {
        assertCurrent();
        guard?.();
      } catch (error) {
        await opened.file.close();
        throw error;
      }
      void ledger.touchBlob(resolved.hash);
      return await buildRangedFileResponse({
        ...opened, rangeHeader, cacheControl: 'public, max-age=31536000, immutable',
        signal: saveSignal,
      });
    }
    buffer = await fs.readFile(resolved.absPath);
    assertCurrent();
  } catch {
    return null;
  }
  guard?.();
  void ledger.touchBlob(resolved.hash);
  return buildRangedMediaResponse({
    buffer,
    mimeType: resolved.mimeType,
    rangeHeader,
    cacheControl: 'public, max-age=31536000, immutable',
  });
}

const inflight = new Map<string, Promise<RemoteMediaEntry | PeerStreamFileResult>>();

const guardIds = new WeakMap<() => void, number>();
let nextGuardId = 0;
function inflightKeyOf(deviceId: string, origUrl: string, guard?: () => void): string {
  if (guard) {
    if (!guardIds.has(guard)) guardIds.set(guard, ++nextGuardId);
    return JSON.stringify([activeOwnerScopeKey(), deviceId, origUrl, guardIds.get(guard)]);
  }
  return `${activeOwnerScopeKey()} ${deviceId} ${origUrl}`;
}

async function ensureEntry(
  deviceId: string,
  origUrl: string,
  guard?: () => void,
  preview?: RemoteMediaPreviewSpec,
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  guard?.();
  const hit = cache.lookup(deviceId, origUrl);
  if (hit && (hit.kind === 'stream' || isImmutableRemoteMedia(origUrl))) return hit;
  if (!preview) {
    const activeStream = lookupActivePeerStream(deviceId, origUrl);
    if (activeStream) return activeStream;
  }
  const previewKey = preview ? previewCacheUrl(origUrl, preview) : undefined;
  if (previewKey) {
    const previewHit = cache.lookup(deviceId, previewKey);
    if (previewHit && isImmutableRemoteMedia(origUrl)) return previewHit;
  }
  const k = inflightKeyOf(deviceId, previewKey ?? origUrl, guard);
  const pending = inflight.get(k);
  if (pending) return pending;
  const assertCurrent = captureRemoteMediaOwner();
  const cacheValid = captureRemoteMediaCacheValidity();
  const assertCacheCurrent = () => { guard?.(); cacheValid(); };
  const p = (async () => {
    const skipDiskImageCache = isNonImagePersistentUrl(origUrl);
    let disk: ReturnType<typeof remoteMediaPersistentCache> = null;
    if (!skipDiskImageCache) {
      try { disk = remoteMediaPersistentCache(deviceId, origUrl, guard); } catch { }
    }
    const saved = await disk?.get(LOCAL_BUFFER_MAX).catch(() => null);
    assertCurrent();
    if (saved) {
      assertCacheCurrent();
      return cache.recordLocal(deviceId, origUrl, saved.bytes, saved.mimeType);
    }
    let previewDisk: ReturnType<typeof remoteMediaPreviewPersistentCache> = null;
    if (preview && !skipDiskImageCache) {
      try { previewDisk = remoteMediaPreviewPersistentCache(deviceId, origUrl, preview, guard); } catch { }
      const savedPreview = await previewDisk?.get(LOCAL_BUFFER_MAX).catch(() => null);
      assertCurrent();
      if (savedPreview) {
        assertCacheCurrent();
        return cache.recordLocal(deviceId, previewKey!, savedPreview.bytes, savedPreview.mimeType);
      }
    }
    guard?.();
    const { entry, isPreview } = await fetchAndCache(deviceId, origUrl, assertCacheCurrent, guard, preview);
    assertCurrent();
    if (entry.kind === 'peer-stream') {
      recordActivePeerStream(deviceId, origUrl, entry);
      return entry;
    }
    if (entry.kind === 'local') {
      assertCacheCurrent();
      const targetDisk = isPreview ? previewDisk : disk;
      await targetDisk?.put(entry.bytes, entry.mimeType).catch(() => undefined);
      assertCacheCurrent();
    }
    assertCurrent();
    return entry;
  })().finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

async function invokeMediaFetch(
  deviceId: string,
  origUrl: string,
  skipCache: boolean,
): Promise<MediaFetchResult> {
  const payload = skipCache ? { url: origUrl, skipCache: true } : { url: origUrl };
  const res = await remoteInvoke(deviceId, DL_MEDIA_FETCH_CHANNEL, [payload]);
  if (!res.ok) {
    throw new Error(`media:fetch ${res.error?.code ?? 'FAIL'}: ${res.error?.message ?? ''}`);
  }
  return res.result as MediaFetchResult;
}

async function downloadLocalEntry(
  deviceId: string,
  origUrl: string,
  fetched: MediaFetchResult,
  assertCurrent: () => void,
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  let versioned: ReturnType<typeof remoteFileVersionCache> = null;
  try { versioned = remoteFileVersionCache(deviceId, origUrl, { ...fetched, assertCacheCurrent: assertCurrent }); } catch { }
  try {
    const { bytes } = await downloadToBuffer(fetched.ossKey);
    assertCurrent();
    await versioned?.put(bytes).catch(() => undefined);
    assertCurrent();
    return cache.recordLocal(deviceId, origUrl, bytes, fetched.mimeType);
  } finally {
    void removeRemote(fetched.ossKey);
  }
}

function toEntry(
  deviceId: string,
  origUrl: string,
  fetched: MediaFetchResult,
  assertCurrent: () => void,
  cacheUrl = origUrl,
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  if (fetched.inlineBase64 !== undefined) {
    assertCurrent();
    return Promise.resolve(
      cache.recordLocal(
        deviceId,
        cacheUrl,
        Buffer.from(fetched.inlineBase64, 'base64'),
        fetched.mimeType,
      ),
    );
  }
  if (isStreamable(fetched.mimeType) || fetched.size > LOCAL_BUFFER_MAX) {
    return Promise.resolve(
      cache.recordStream(deviceId, origUrl, fetched.ossKey, fetched.mimeType, fetched.size),
    );
  }
  return downloadLocalEntry(deviceId, origUrl, fetched, assertCurrent);
}

function createPeerStreamOssFallback(
  deviceId: string,
  origUrl: string,
  guard?: () => void,
): PeerStreamFallback {
  const assertOwner = captureRemoteMediaOwner();
  return async (rangeHeader, fallbackSignal, metadata) => {
    guard?.();
    assertOwner();
    const streamKey = peerStreamCacheKey(deviceId, origUrl);
    activePeerStreams.delete(streamKey);
    const matchesMetadata = (entry: { size: number; version?: string }): boolean =>
      entry.size === metadata.size &&
      (!validFileVersion(entry.version) || entry.version === metadata.version);

    const resolveStreamEntry = async (): Promise<StreamEntry | null> => {
      const cached = cache.lookup(deviceId, origUrl);
      if (cached?.kind === 'stream' && cached.size === metadata.size) return cached;
      const pending = peerStreamFallbackInflight.get(streamKey);
      if (pending) return pending;
      const work = (async (): Promise<StreamEntry | null> => {
        try {
          const fetched = await invokeMediaFetch(deviceId, origUrl, false);
          assertOwner();
          guard?.();
          if (!fetched.ossKey || !matchesMetadata(fetched)) return null;
          return cache.recordStream(
            deviceId,
            origUrl,
            fetched.ossKey,
            fetched.mimeType,
            fetched.size,
          );
        } catch (error) {
          log.warn(`peer-stream OSS fallback fetch failed: ${String(error)}`);
          return null;
        }
      })().finally(() => {
        if (peerStreamFallbackInflight.get(streamKey) === work) {
          peerStreamFallbackInflight.delete(streamKey);
        }
      });
      peerStreamFallbackInflight.set(streamKey, work);
      return work;
    };

    const streamEntry = await resolveStreamEntry();
    if (!streamEntry || fallbackSignal.aborted) return null;
    assertOwner();
    guard?.();
    const expectedRange = rangeHeader.replace(/^bytes=/i, '');
    const expectedContentRange = `bytes ${expectedRange}/${metadata.size}`;
    try {
      const response = await serveStream(streamEntry, rangeHeader, fallbackSignal);
      const contentRange = response.headers.get('Content-Range')?.trim();
      if (response.status !== 206 || contentRange !== expectedContentRange || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      return response.body;
    } catch (error) {
      log.warn(`peer-stream OSS fallback stream open failed: ${String(error)}`);
      return null;
    }
  };
}

async function fetchAndCache(
  deviceId: string,
  origUrl: string,
  assertCacheCurrent: () => void,
  guard?: () => void,
  preview?: RemoteMediaPreviewSpec,
): Promise<{ entry: RemoteMediaEntry | PeerStreamFileResult; isPreview: boolean }> {
  const assertCurrent = captureRemoteMediaOwner();
  const fetched = await readRemoteDeviceFile(deviceId, origUrl, (target, channel, args) => {
    if (!(channel === FILE_PEER_CHANNEL && (args[0] as { action?: unknown })?.action === 'close')) guard?.();
    return remoteInvoke(target, channel, args);
  }, {
    maxPeerBytes: LOCAL_BUFFER_MAX,
    stream: true,
    playback: true,
    playbackFallback: createPeerStreamOssFallback(deviceId, origUrl, guard),
    ...(preview ? { preview } : {}),
    assertCacheCurrent,
  });
  if ('kind' in fetched && fetched.kind === 'peer-stream') {
    return { entry: fetched, isPreview: false };
  }
  if ('path' in fetched) {
    try {
      const bytes = await fs.readFile(fetched.path);
      assertCacheCurrent();
      const isPreview = Boolean(
        preview && (fetched.preview === true || !validFileVersion(fetched.version)),
      );
      const cacheUrl = isPreview && preview ? previewCacheUrl(origUrl, preview) : origUrl;
      return {
        entry: cache.recordLocal(deviceId, cacheUrl, bytes, fetched.mimeType),
        isPreview,
      };
    } finally {
      await fetched.dispose();
    }
  }
  assertCurrent();
  const isPreview = Boolean(
    preview && fetched.inlineBase64 !== undefined && !validFileVersion(fetched.version),
  );
  const cacheUrl = isPreview && preview ? previewCacheUrl(origUrl, preview) : origUrl;
  try {
    guard?.();
    return {
      entry: await toEntry(deviceId, origUrl, fetched, assertCacheCurrent, cacheUrl),
      isPreview,
    };
  } catch (err) {
    assertCacheCurrent();
    log.warn(`remote media download failed, retrying with skipCache: ${String(err)}`);
    const refetched = await invokeMediaFetch(deviceId, origUrl, true);
    assertCurrent();
    guard?.();
    return {
      entry: await toEntry(deviceId, origUrl, refetched, assertCacheCurrent),
      isPreview: false,
    };
  }
}

function serveLocal(
  entry: { bytes: Buffer; mimeType: string },
  rangeHeader: string | null,
): Response {
  const buffer = entry.bytes;
  const totalSize = buffer.byteLength;
  const range = parseRangeHeader(rangeHeader, totalSize);
  const view = range ? buffer.subarray(range.start, range.end + 1) : buffer;
  const body = view.buffer instanceof ArrayBuffer
    ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    : new Uint8Array(view);
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': entry.mimeType,
      'Content-Length': String(view.byteLength),
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}` } : {}),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    },
  });
}

function trackStreamEnd(
  src: ReadableStream<Uint8Array>,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  let ended = false;
  const fire = (): void => {
    if (!ended) {
      ended = true;
      onEnd();
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          fire();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        fire();
      }
    },
    cancel(reason) {
      fire();
      return reader.cancel(reason);
    },
  });
}

async function serveStream(
  entry: StreamEntry,
  rangeHeader: string | null,
  signal?: AbortSignal,
): Promise<Response> {
  cache.retainStream(entry);
  const upstreamController = new AbortController();
  let ended = false;
  const finish = (reason?: unknown): void => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', abort);
    upstreamController.abort(reason);
    cache.releaseStream(entry);
  };
  const abort = (): void => finish(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    upstreamController.signal.throwIfAborted();
    const upstream = await openMediaStream(entry.ossKey, rangeHeader ?? undefined, upstreamController.signal);
    if (upstreamController.signal.aborted) {
      void upstream.body?.cancel().catch(() => {});
      upstreamController.signal.throwIfAborted();
    }
    const headers: Record<string, string> = {
      'Content-Type': entry.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    };
    const cr = upstream.headers.get('content-range');
    if (cr) headers['Content-Range'] = cr;
    const cl = upstream.headers.get('content-length');
    if (cl) headers['Content-Length'] = cl;
    const body = upstream.body
      ? trackStreamEnd(upstream.body, () => finish())
      : (finish(), null);
    return new Response(body, { status: upstream.status, headers });
  } catch (err) {
    finish();
    throw err;
  }
}

async function handleRemoteMedia(
  url: string,
  rangeHeader: string | null,
  signal?: AbortSignal,
  forSave = false,
  guard?: () => void,
  allowPreview = !forSave,
): Promise<Response> {
  const parsed = parseRemoteMediaUrl(url);
  if (!parsed) return new Response(null, { status: 400 });
  if (parsed.origin.kind === 'ssh') {
    const { serveSshRemoteMedia } = await import('../file-browser/ssh-media');
    return serveSshRemoteMedia(parsed.origin, parsed.origUrl, rangeHeader);
  }
  const deviceId = parsed.origin.deviceId;
  const preview = allowPreview ? parseRemoteMediaPreview(url) : undefined;
  const assertCurrent = captureRemoteMediaOwner();
  try {
    if (parsed.origUrl.startsWith('cindy-media://')) {
      const local = await serveLocalCindyMediaBlob(parsed.origUrl, rangeHeader, forSave ? signal : undefined, guard);
      assertCurrent();
      if (local) return local;
    }
    const entry = await ensureEntry(deviceId, parsed.origUrl, guard, preview);
    guard?.();
    assertCurrent();
    if (entry.kind === 'peer-stream') {
      try {
        return await entry.serve(rangeHeader, signal);
      } catch (err) {
        if (!entry.isAvailable()) {
          activePeerStreams.delete(peerStreamCacheKey(deviceId, parsed.origUrl));
          const promoted = cache.lookup(deviceId, parsed.origUrl);
          if (promoted?.kind === 'stream' && !signal?.aborted) {
            return await serveStream(promoted, rangeHeader, signal);
          }
        }
        throw err;
      }
    }
    if (entry.kind === 'local') return serveLocal(entry, rangeHeader);
    try {
      return await serveStream(entry, rangeHeader, signal);
    } catch (err) {
      if (isStreamable(entry.mimeType) || signal?.aborted) throw err;
      if (
        !parsed.origUrl.startsWith('xdt-image://') &&
        !parsed.origUrl.startsWith('cindy-media://')
      ) {
        throw err;
      }
      guard?.();
      const k = inflightKeyOf(deviceId, parsed.origUrl, guard);
      const joined = inflight.get(k);
      if (joined) {
        const fresh = await joined;
        guard?.();
        return fresh.kind === 'peer-stream' ? await fresh.serve(rangeHeader, signal) : fresh.kind === 'local'
          ? serveLocal(fresh, rangeHeader)
          : await serveStream(fresh, rangeHeader, signal);
      }
      if (!cache.evictEntry(deviceId, parsed.origUrl, entry.ossKey)) {
        const current = cache.lookup(deviceId, parsed.origUrl);
        if (current && current.kind === 'local') return serveLocal(current, rangeHeader);
        if (current && current.kind === 'stream' && current.ossKey !== entry.ossKey) {
          return await serveStream(current, rangeHeader, signal);
        }
        throw err;
      }
      log.warn(
        `stream open failed for oversized non-AV media, retrying with skipCache: ${String(err)}`,
      );
      const p = (async () => {
        const cacheValid = captureRemoteMediaCacheValidity();
        const assertCacheCurrent = () => { guard?.(); cacheValid(); };
        const refetched = await invokeMediaFetch(deviceId, parsed.origUrl, true);
        assertCurrent();
        guard?.();
        return toEntry(deviceId, parsed.origUrl, refetched, assertCacheCurrent);
      })().finally(() => inflight.delete(k));
      inflight.set(k, p);
      const fresh = await p;
      guard?.();
      return fresh.kind === 'peer-stream' ? await fresh.serve(rangeHeader, signal) : fresh.kind === 'local'
        ? serveLocal(fresh, rangeHeader)
        : await serveStream(fresh, rangeHeader, signal);
    }
  } catch (err) {
    log.warn(`remote-media fetch failed: ${String(err)}`);
    return new Response(null, { status: 502 });
  }
}

export function openRemoteMediaForSave(url: string, signal: AbortSignal): Promise<Response> {
  return handleRemoteMedia(url, null, signal, true, undefined, false);
}

export async function fetchRemoteMediaImageBytes(
  url: string,
  guard?: () => void,
): Promise<{ buffer: Buffer; mimeType: string }> {
  guard?.();
  const res = await handleRemoteMedia(url, null, undefined, false, guard, false);
  if (!res.ok) {
    throw new Error(`remote media fetch failed: HTTP ${res.status}`);
  }
  if (!res.body) {
    throw new Error('remote media fetch failed: empty body');
  }
  const reader = res.body.getReader();
  let buffer: Buffer;
  try {
    buffer = await collectStreamWithLimit(reader, REMOTE_IMAGE_MAX_BYTES);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  guard?.();
  const mimeType = res.headers.get('Content-Type') ?? 'application/octet-stream';
  return { buffer, mimeType };
}

export const remoteMediaSchemePrivilege: CustomScheme = {
  scheme: REMOTE_MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    bypassCSP: false,
    stream: false,
    corsEnabled: false,
  },
};

let sweepTimer: ReturnType<typeof setInterval> | null = null;

export function registerRemoteMediaProtocolHandler(): void {
  protocol.handle(REMOTE_MEDIA_SCHEME, (request) =>
    handleRemoteMedia(request.url, request.headers.get('range'), request.signal, false, undefined, true),
  );
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      cache.sweepIdleLocalEntries();
      void cache.sweepIdleStreams();
    }, cache.__testing.STREAM_TTL_MS);
    sweepTimer.unref?.();
  }
}

export const __testing = {
  handleRemoteMedia,
  ensureEntry,
  isStreamable,
  serveLocal,
  serveStream,
  previewCacheUrl,
  clearActivePeerStreams: () => {
    activePeerStreams.clear();
    peerStreamFallbackInflight.clear();
  },
};
