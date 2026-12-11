import type { PeerStreamFileResult } from './peerMediaStream';
import { readRemoteDeviceFile } from './fileAccess';
import { protocol, type CustomScheme } from 'electron';
import fs from 'node:fs/promises';

import { createLogger } from '../logger';
import { collectStreamWithLimit, REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions';
import { parseRemoteMediaUrl, REMOTE_MEDIA_SCHEME } from '../../shared/remoteMediaUrl';
import { parseRangeHeader } from '../videoProtocol';
import * as blobStore from '../cindy-media/blobStore.desktop';
import * as ledger from '../cindy-media/ledger';
import { buildRangedFileResponse, buildRangedMediaResponse } from '../cindy-media/rangeResponse';
import { remoteInvoke } from './index';
import { DL_MEDIA_FETCH_CHANNEL, FILE_PEER_CHANNEL } from '@cindy/device-link';
import { downloadToBuffer, openMediaStream, removeRemote } from './mediaTransfer.desktop';
import * as cache from './remoteMediaCacheStore';
import type { RemoteMediaEntry, StreamEntry } from './remoteMediaCacheStore';
import { activeOwnerScopeKey } from '../appSessionState';
import { remoteFileVersionCache } from './remoteFileVersionCache';
import { captureRemoteMediaCacheValidity, captureRemoteMediaOwner, isImmutableRemoteMedia, remoteMediaPersistentCache } from './remoteMediaPersistentCache';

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

async function ensureEntry(deviceId: string, origUrl: string, guard?: () => void): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  guard?.();
  const hit = cache.lookup(deviceId, origUrl);
  if (hit && (hit.kind === 'stream' || isImmutableRemoteMedia(origUrl))) return hit;
  const k = inflightKeyOf(deviceId, origUrl, guard);
  const pending = inflight.get(k);
  if (pending) return pending;
  const assertCurrent = captureRemoteMediaOwner();
  const cacheValid = captureRemoteMediaCacheValidity();
  const assertCacheCurrent = () => { guard?.(); cacheValid(); };
  const p = (async () => {
    let disk: ReturnType<typeof remoteMediaPersistentCache> = null;
    try { disk = remoteMediaPersistentCache(deviceId, origUrl, guard); } catch { }
    const saved = await disk?.get(LOCAL_BUFFER_MAX).catch(() => null);
    assertCurrent();
    if (saved) {
      assertCacheCurrent();
      return cache.recordLocal(deviceId, origUrl, saved.bytes, saved.mimeType);
    }
    guard?.();
    const entry = await fetchAndCache(deviceId, origUrl, assertCacheCurrent, guard);
    assertCurrent();
    if (entry.kind === 'local') {
      assertCacheCurrent();
      await disk?.put(entry.bytes, entry.mimeType).catch(() => undefined);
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
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  if (fetched.inlineBase64 !== undefined) {
    assertCurrent();
    return Promise.resolve(
      cache.recordLocal(
        deviceId,
        origUrl,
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

async function fetchAndCache(deviceId: string, origUrl: string, assertCacheCurrent: () => void, guard?: () => void): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  const assertCurrent = captureRemoteMediaOwner();
  const fetched = await readRemoteDeviceFile(deviceId, origUrl, (target, channel, args) => {
    if (!(channel === FILE_PEER_CHANNEL && (args[0] as { action?: unknown })?.action === 'close')) guard?.();
    return remoteInvoke(target, channel, args);
  }, {
    maxPeerBytes: LOCAL_BUFFER_MAX,
    stream: true,
    playback: true,
    assertCacheCurrent,
  });
  if ('kind' in fetched && fetched.kind === 'peer-stream') return fetched;
  if ('path' in fetched) {
    try {
      const bytes = await fs.readFile(fetched.path);
      assertCacheCurrent();
      return cache.recordLocal(
        deviceId,
        origUrl,
        bytes,
        fetched.mimeType,
      );
    } finally {
      await fetched.dispose();
    }
  }
  assertCurrent();
  try {
    guard?.();
    return await toEntry(deviceId, origUrl, fetched, assertCacheCurrent);
  } catch (err) {
    assertCacheCurrent();
    log.warn(`remote media download failed, retrying with skipCache: ${String(err)}`);
    const refetched = await invokeMediaFetch(deviceId, origUrl, true);
    assertCurrent();
    guard?.();
    return toEntry(deviceId, origUrl, refetched, assertCacheCurrent);
  }
}

function serveLocal(
  entry: { bytes: Buffer; mimeType: string },
  rangeHeader: string | null,
): Response {
  const buffer = entry.bytes;
  const totalSize = buffer.byteLength;
  const range = parseRangeHeader(rangeHeader, totalSize);
  if (range) {
    const slice = buffer.subarray(range.start, range.end + 1);
    const body = slice.buffer.slice(
      slice.byteOffset,
      slice.byteOffset + slice.byteLength,
    ) as ArrayBuffer;
    return new Response(body, {
      status: 206,
      headers: {
        'Content-Type': entry.mimeType,
        'Content-Length': String(slice.byteLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      },
    });
  }
  const body = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': entry.mimeType,
      'Content-Length': String(totalSize),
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
): Promise<Response> {
  const parsed = parseRemoteMediaUrl(url);
  if (!parsed) return new Response(null, { status: 400 });
  if (parsed.origin.kind === 'ssh') {
    const { serveSshRemoteMedia } = await import('../file-browser/ssh-media');
    return serveSshRemoteMedia(parsed.origin, parsed.origUrl, rangeHeader);
  }
  const deviceId = parsed.origin.deviceId;
  const assertCurrent = captureRemoteMediaOwner();
  try {
    if (parsed.origUrl.startsWith('cindy-media://')) {
      const local = await serveLocalCindyMediaBlob(parsed.origUrl, rangeHeader, forSave ? signal : undefined, guard);
      assertCurrent();
      if (local) return local;
    }
    const entry = await ensureEntry(deviceId, parsed.origUrl, guard);
    guard?.();
    assertCurrent();
    if (entry.kind === 'peer-stream') return entry.serve(rangeHeader, signal);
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
  return handleRemoteMedia(url, null, signal, true);
}

export async function fetchRemoteMediaImageBytes(
  url: string,
  guard?: () => void,
): Promise<{ buffer: Buffer; mimeType: string }> {
  guard?.();
  const res = await handleRemoteMedia(url, null, undefined, false, guard);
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
    handleRemoteMedia(request.url, request.headers.get('range'), request.signal),
  );
  if (!sweepTimer) {
    sweepTimer = setInterval(() => void cache.sweepIdleStreams(), cache.__testing.STREAM_TTL_MS);
    sweepTimer.unref?.();
  }
}

export const __testing = { handleRemoteMedia, ensureEntry, isStreamable, serveLocal, serveStream };
