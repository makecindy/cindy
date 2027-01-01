import type { PeerStreamFallback, PeerStreamFileResult } from './peerMediaStream';
import { readRemoteDeviceFile } from './fileAccess';
import { protocol, type CustomScheme } from 'electron';
import fs from 'node:fs/promises';

import { createLogger } from '../logger';
import { collectStreamWithLimit, REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions';
import {
  extractMediaPathQuery,
  isRequestedRemoteMediaUrl,
  parseRemoteMediaManualRetry,
  parseRemoteMediaPreview,
  parseRemoteMediaUrl,
  REMOTE_MEDIA_SCHEME,
} from '../../shared/remoteMediaUrl';
import { hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import { isSvgPreviewUrl } from '../../shared/svgPreviewUrl';
import { isVideoCoverUrl } from '../../shared/videoCoverUrl';
import { parseRangeHeader } from '../videoProtocol';
import * as blobStore from '../cindy-media/blobStore.desktop';
import * as ledger from '../cindy-media/ledger';
import { buildRangedFileResponse, buildRangedMediaResponse, mediaResponseBody } from '../cindy-media/rangeResponse';
import { restrictSvg } from '../cindy-media/svgDocument';
import { svgPreviewResponder } from '../cindy-media/svgPreview.desktop';
import { VIDEO_COVER_MIME, videoCoverResponse } from '../cindy-media/videoCover';
import { remoteInvoke } from './index';
import { DeviceLinkError, DL_MEDIA_FETCH_CHANNEL, FILE_PEER_CHANNEL, validFileVersion } from '@cindy/device-link';
import { downloadToBuffer, openMediaStream, removeRemote } from './mediaTransfer.desktop';
import { captureAgentNetMediaGuard, isAgentNetMediaReference } from './agentNetMediaRouting';
import * as cache from './remoteMediaCacheStore';
import type { RemoteMediaEntry, StreamEntry } from './remoteMediaCacheStore';
import { activeOwnerScopeKey } from '../appSessionState';
import { playbackCache, playbackIdentity } from './remoteVideoCache';
import { cachedVideoResponse } from './cachedVideoResponseCore';
import { remoteFileVersionCache } from './remoteFileVersionCache';
import {
  captureRemoteMediaCacheValidity,
  captureRemoteMediaOwner,
  isImmutableRemoteMedia,
  remoteMediaCacheGeneration,
  remoteMediaPersistentCache,
  remoteMediaPreviewPersistentCache,
} from './remoteMediaPersistentCache';
import { captureFilePeerScope } from './filePeerScope';
import { remoteMediaTurn, type RemoteMediaPurpose, type RemoteMediaTurn } from './remoteMediaTurns';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';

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
const MISSING_MEDIA_TTL_MS = 120_000;
const MISSING_MEDIA_CACHE_MAX = 512;
const MISSING_MEDIA_BYPASS_TOKENS_MAX = 16;
const MEDIA_SOURCE_MISSING_RE =
  /^(?:media:fetch\s+)?(?:[A-Z0-9_]+:\s*)?(?:\[MEDIA_SOURCE_MISSING\]|MEDIA_SOURCE_MISSING(?::|\s|$))/;
const AUDIO_VIDEO_RE = /\.(?:mp4|webm|mov|m4v|mkv|ogv|mp3|wav|ogg|oga|opus|m4a|flac|aac)(?:[?#]|$)/i;
const MODEL_RE = /\.(?:glb|gltf)(?:[?#]|$)/i;

interface MissingMediaEntry {
  expiresAt: number;
  isScopeCurrent: () => boolean;
  consumedBypassTokens?: Set<string>;
}

const missingMediaCache = new Map<string, MissingMediaEntry>();
const missingWriteBarriers = new Map<string, { active: number; epoch: number }>();
let missingMediaCacheOwner = '';
let missingMediaCacheGeneration = -1;

function isMediaSourceMissingError(err: unknown): boolean {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === 'MEDIA_SOURCE_MISSING'
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return MEDIA_SOURCE_MISSING_RE.test(message.trim());
}

function buildMissingMediaResponse(): Response {
  return new Response(null, {
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function deviceMissingMediaKey(ownerScope: string, deviceId: string, origUrl: string): string {
  return JSON.stringify([ownerScope, 'device', deviceId, origUrl]);
}

function sshMissingMediaKey(
  ownerScope: string,
  origin: { remoteHostId: string; workdir: string },
  origUrl: string,
): string {
  return JSON.stringify([ownerScope, 'ssh', origin.remoteHostId, origin.workdir, origUrl]);
}

function syncMissingMediaCacheScope(): { ownerScope: string; generation: number } {
  const ownerScope = activeOwnerScopeKey();
  const generation = remoteMediaCacheGeneration();
  if (missingMediaCacheOwner !== ownerScope || missingMediaCacheGeneration !== generation) {
    missingMediaCache.clear();
    missingMediaCacheOwner = ownerScope;
    missingMediaCacheGeneration = generation;
  }
  return { ownerScope, generation };
}

function sweepExpiredMissingMedia(now = Date.now()): void {
  syncMissingMediaCacheScope();
  for (const [key, entry] of missingMediaCache) {
    if (now >= entry.expiresAt || !entry.isScopeCurrent()) {
      missingMediaCache.delete(key);
    }
  }
}

function isMissingMediaCached(
  key: string,
  bypassAll: boolean,
  bypassToken: string | undefined,
  now = Date.now(),
): boolean {
  syncMissingMediaCacheScope();
  const entry = missingMediaCache.get(key);
  if (!entry) return false;
  if (now >= entry.expiresAt || !entry.isScopeCurrent()) {
    missingMediaCache.delete(key);
    return false;
  }
  if (bypassAll) return false;
  if (bypassToken !== undefined && !entry.consumedBypassTokens?.has(bypassToken)) {
    return false;
  }
  return true;
}

function enterMissingWriteBarrier(
  key: string,
): { barrier: { active: number; epoch: number }; startEpoch: number } {
  let barrier = missingWriteBarriers.get(key);
  if (!barrier) {
    barrier = { active: 0, epoch: 0 };
    missingWriteBarriers.set(key, barrier);
  }
  barrier.active += 1;
  return { barrier, startEpoch: barrier.epoch };
}

function leaveMissingWriteBarrier(key: string, barrier: { active: number; epoch: number }): void {
  barrier.active -= 1;
  if (barrier.active <= 0 && missingWriteBarriers.get(key) === barrier) {
    missingWriteBarriers.delete(key);
  }
}

function markMissingMediaPresent(key: string): void {
  syncMissingMediaCacheScope();
  missingMediaCache.delete(key);
  const barrier = missingWriteBarriers.get(key);
  if (barrier) barrier.epoch += 1;
}

function clearMissingMediaEntry(key: string): void {
  syncMissingMediaCacheScope();
  missingMediaCache.delete(key);
}

function recordMissingMedia(
  key: string,
  expectedOwnerScope: string,
  expectedGeneration: number,
  isScopeCurrent: () => boolean,
  bypassToken: string | undefined,
  now = Date.now(),
): void {
  const { ownerScope, generation } = syncMissingMediaCacheScope();
  if (
    ownerScope !== expectedOwnerScope ||
    generation !== expectedGeneration ||
    !isScopeCurrent()
  ) {
    return;
  }
  const existing = missingMediaCache.get(key);
  let consumedBypassTokens =
    existing && now < existing.expiresAt && existing.isScopeCurrent()
      ? existing.consumedBypassTokens
      : undefined;
  if (bypassToken !== undefined) {
    if (!consumedBypassTokens) consumedBypassTokens = new Set<string>();
    consumedBypassTokens.delete(bypassToken);
    consumedBypassTokens.add(bypassToken);
    while (consumedBypassTokens.size > MISSING_MEDIA_BYPASS_TOKENS_MAX) {
      const oldestToken = consumedBypassTokens.keys().next().value;
      if (oldestToken === undefined) break;
      consumedBypassTokens.delete(oldestToken);
    }
  }
  missingMediaCache.delete(key);
  missingMediaCache.set(key, {
    expiresAt: now + MISSING_MEDIA_TTL_MS,
    isScopeCurrent,
    ...(consumedBypassTokens ? { consumedBypassTokens } : {}),
  });
  for (const [candidateKey, candidateEntry] of missingMediaCache) {
    if (now >= candidateEntry.expiresAt || !candidateEntry.isScopeCurrent()) {
      missingMediaCache.delete(candidateKey);
    } else if (missingMediaCache.size <= MISSING_MEDIA_CACHE_MAX) {
      break;
    }
  }
  while (missingMediaCache.size > MISSING_MEDIA_CACHE_MAX) {
    const oldestKey = missingMediaCache.keys().next().value;
    if (oldestKey === undefined) break;
    missingMediaCache.delete(oldestKey);
  }
}

type ResolvedRemoteMediaEntry = {
  entry: RemoteMediaEntry | PeerStreamFileResult;
  isLocalPreview: boolean;
};

interface PersistentHandles {
  disk: ReturnType<typeof remoteMediaPersistentCache>;
  previewDisk: ReturnType<typeof remoteMediaPreviewPersistentCache>;
}

function lookupWarmPositiveEntry(
  deviceId: string,
  origUrl: string,
  preview?: RemoteMediaPreviewSpec,
): ResolvedRemoteMediaEntry | null {
  const hit = cache.lookup(deviceId, origUrl);
  if (hit && (hit.kind === 'stream' || isImmutableRemoteMedia(origUrl))) {
    return { entry: hit, isLocalPreview: false };
  }
  if (!preview) {
    const activeStream = lookupActivePeerStream(deviceId, origUrl);
    if (activeStream) return { entry: activeStream, isLocalPreview: false };
  }
  if (preview && isImmutableRemoteMedia(origUrl)) {
    const previewHit = cache.lookup(deviceId, previewCacheUrl(origUrl, preview));
    if (previewHit) return { entry: previewHit, isLocalPreview: true };
  }
  return null;
}

async function lookupPersistentPositiveEntry(
  deviceId: string,
  origUrl: string,
  preview: RemoteMediaPreviewSpec | undefined,
  assertCurrent: () => void,
  assertCacheCurrent: () => void,
  guard?: () => void,
): Promise<{ hit: ResolvedRemoteMediaEntry | null; handles: PersistentHandles }> {
  const skipDiskImageCache = isNonImageMedia(origUrl);
  let disk: ReturnType<typeof remoteMediaPersistentCache> = null;
  if (!skipDiskImageCache) {
    try { disk = remoteMediaPersistentCache(deviceId, origUrl, guard); } catch { }
  }
  const saved = await disk?.get(LOCAL_BUFFER_MAX).catch(() => null);
  assertCurrent();
  if (saved) {
    assertCacheCurrent();
    return {
      hit: {
        entry: cache.recordLocal(deviceId, origUrl, saved.bytes, saved.mimeType),
        isLocalPreview: false,
      },
      handles: { disk, previewDisk: null },
    };
  }
  let previewDisk: ReturnType<typeof remoteMediaPreviewPersistentCache> = null;
  if (preview && !skipDiskImageCache) {
    try { previewDisk = remoteMediaPreviewPersistentCache(deviceId, origUrl, preview, guard); } catch { }
    const savedPreview = await previewDisk?.get(LOCAL_BUFFER_MAX).catch(() => null);
    assertCurrent();
    if (savedPreview) {
      assertCacheCurrent();
      return {
        hit: {
          entry: cache.recordLocal(
            deviceId,
            previewCacheUrl(origUrl, preview),
            savedPreview.bytes,
            savedPreview.mimeType,
          ),
          isLocalPreview: true,
        },
        handles: { disk, previewDisk },
      };
    }
  }
  return { hit: null, handles: { disk, previewDisk } };
}

type RemoteMediaPreviewSpec = { maxWidth: number; format: 'webp' };

function previewCacheUrl(origUrl: string, preview: RemoteMediaPreviewSpec): string {
  return `${origUrl}\0preview:${preview.format}:${preview.maxWidth}`;
}

function isAudioVideoUrl(origUrl: string): boolean {
  return origUrl.startsWith('xdt-video://') || origUrl.startsWith('xdt-audio://')
    || AUDIO_VIDEO_RE.test(extractMediaPathQuery(origUrl) ?? origUrl);
}

function isNonImageMedia(origUrl: string): boolean {
  return isAudioVideoUrl(origUrl) || MODEL_RE.test(extractMediaPathQuery(origUrl) ?? origUrl);
}

interface PeerStreamFallbackInflightEntry {
  promise: Promise<StreamEntry | null>;
  generation: number;
  isPeerScopeCurrent: () => boolean;
}

const activePeerStreams = new Map<string, PeerStreamFileResult>();
const peerStreamFallbackInflight = new Map<string, PeerStreamFallbackInflightEntry>();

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

interface InflightEntry {
  promise: Promise<ResolvedRemoteMediaEntry>;
  turn: RemoteMediaTurn;
  generation: number;
  isPeerScopeCurrent: () => boolean;
}

const inflight = new Map<string, InflightEntry>();
const revalidating = new Map<string, () => boolean>();
const RECHECK_REPORT_INTERVAL_MS = 60_000;
const OUTDATED_READ_CODES = new Set(['FILE_PEER_CANCELLED', 'REMOTE_MEDIA_CACHE_CLEARED']);
let recheckReportedAt = -Infinity;

function reportRecheckFailure(error: unknown): void {
  const { code, message } = error instanceof Error ? error as NodeJS.ErrnoException : {};
  const reason = /^[A-Z][A-Z0-9_]{2,63}(?=:|$)/.exec(code ?? message ?? '')?.[0] ?? 'UNKNOWN';
  if (OUTDATED_READ_CODES.has(reason) || Date.now() - recheckReportedAt < RECHECK_REPORT_INTERVAL_MS) return;
  recheckReportedAt = Date.now();
  log.warn(`remote media recheck failed: ${reason}`);
}

interface RemoteMediaDemand {
  purpose: RemoteMediaPurpose;
  svgPreview?: boolean;
}

function remoteMediaDemand(url: string, origUrl: string, forSave: boolean): RemoteMediaDemand {
  const svgPreview = isSvgPreviewUrl(url);
  return {
    purpose: forSave || svgPreview || isRequestedRemoteMediaUrl(url) || isNonImageMedia(origUrl)
      ? 'requested'
      : 'display',
    svgPreview,
  };
}

function takeTurn(deviceId: string, demand: RemoteMediaDemand): RemoteMediaTurn {
  return remoteMediaTurn(activeOwnerScopeKey(), deviceId, demand.purpose, demand.svgPreview ? 'svgPreview' : 'image');
}

const VIDEO_VERSION_RECHECK_MS = 30_000;
const videoVersionChecks = new Map<string, number>();

const guardIds = new WeakMap<() => void, number>();
let nextGuardId = 0;
function inflightKeyOf(deviceId: string, origUrl: string, guard?: () => void): string {
  if (guard) {
    if (!guardIds.has(guard)) guardIds.set(guard, ++nextGuardId);
    return JSON.stringify([activeOwnerScopeKey(), deviceId, origUrl, guardIds.get(guard)]);
  }
  return `${activeOwnerScopeKey()} ${deviceId} ${origUrl}`;
}

async function ensureEntryWithOrigin(
  deviceId: string,
  origUrl: string,
  guard?: () => void,
  preview?: RemoteMediaPreviewSpec,
  demand: RemoteMediaDemand = { purpose: 'display' },
): Promise<ResolvedRemoteMediaEntry> {
  guard?.();
  const warm = lookupWarmPositiveEntry(deviceId, origUrl, preview);
  if (warm) {
    const stream = warm.entry;
    if (stream.kind !== 'stream' || !stream.version || isImmutableRemoteMedia(origUrl)) return warm;
    const current = captureFilePeerScope(deviceId);
    const checkKey = JSON.stringify([activeOwnerScopeKey(), deviceId, origUrl, stream.version]);
    const checkedAt = videoVersionChecks.get(checkKey);
    if (checkedAt !== undefined && Date.now() - checkedAt < VIDEO_VERSION_RECHECK_MS) return warm;
    const matches = await matchesVideoVersion(deviceId, origUrl, stream).catch(error => {
      if (error instanceof DeviceLinkError) return true;
      throw error;
    });
    guard?.();
    if (!current()) throw new Error('FILE_PEER_CANCELLED');
    if (matches) {
      videoVersionChecks.delete(checkKey);
      videoVersionChecks.set(checkKey, Date.now());
      if (videoVersionChecks.size > 64) videoVersionChecks.delete(videoVersionChecks.keys().next().value!);
      return warm;
    }
    videoVersionChecks.delete(checkKey);
    cache.evictEntry(deviceId, origUrl, stream.ossKey);
  }
  const previewKey = preview ? previewCacheUrl(origUrl, preview) : undefined;
  const k = inflightKeyOf(deviceId, previewKey ?? origUrl, guard);
  const currentGeneration = remoteMediaCacheGeneration();
  const pending = inflight.get(k);
  if (pending && pending.generation === currentGeneration && pending.isPeerScopeCurrent()) {
    pending.turn.want(demand.purpose);
    return pending.promise;
  }
  const assertCurrent = captureRemoteMediaOwner();
  const isPeerScopeCurrent = captureFilePeerScope(deviceId);
  const turn = takeTurn(deviceId, demand);
  const cacheValid = captureRemoteMediaCacheValidity();
  const assertCacheCurrent = () => { guard?.(); cacheValid(); };
  const assertReadCurrent = () => {
    assertCurrent();
    if (isAudioVideoUrl(origUrl)) guard?.();
    else assertCacheCurrent();
    if (!isPeerScopeCurrent()) throw new Error('FILE_PEER_CANCELLED');
  };
  const isReadCurrent = () => {
    try {
      assertReadCurrent();
      return true;
    } catch {
      return false;
    }
  };
  let recheckTurn: RemoteMediaTurn | undefined;
  const admission: FetchAdmission = {
    async beforeRequest() {
      admission.admitted ??= turn.enter().then(assertReadCurrent);
      await admission.admitted;
    },
    beforeDownload: () => turn.leave(),
    beforeRecheckDownload: () => recheckTurn?.leave(),
    requestAgain: (request) => turn.run(async () => {
      assertReadCurrent();
      return request();
    }),
    scheduleRevalidation(revalidate) {
      if (revalidating.get(k)?.()) return;
      revalidating.set(k, isReadCurrent);
      recheckTurn = takeTurn(deviceId, { purpose: 'revalidate' });
      void recheckTurn.run(async () => {
        assertReadCurrent();
        admission.admitted = Promise.resolve();
        await revalidate();
      }).catch(reportRecheckFailure).finally(() => {
        if (revalidating.get(k) === isReadCurrent) revalidating.delete(k);
      });
    },
  };
  let inflightEntry!: InflightEntry;
  const p = (async (): Promise<ResolvedRemoteMediaEntry> => {
    const { hit: diskHit, handles: { disk, previewDisk } } = await lookupPersistentPositiveEntry(
      deviceId,
      origUrl,
      preview,
      assertCurrent,
      assertCacheCurrent,
      guard,
    );
    if (diskHit) return diskHit;
    guard?.();
    const { entry, isPreview } = await fetchAndCache(deviceId, origUrl, assertCacheCurrent, admission, guard, preview)
      .finally(() => turn.leave());
    assertCurrent();
    if (entry.kind === 'peer-stream') {
      recordActivePeerStream(deviceId, origUrl, entry);
      return { entry, isLocalPreview: false };
    }
    if (entry.kind === 'local') {
      assertCacheCurrent();
      const targetDisk = isPreview ? previewDisk : disk;
      await targetDisk?.put(entry.bytes, entry.mimeType).catch(() => undefined);
      assertCacheCurrent();
    }
    assertCurrent();
    return { entry, isLocalPreview: false };
  })().finally(() => {
    if (inflight.get(k) === inflightEntry) inflight.delete(k);
  });
  inflightEntry = { promise: p, turn, generation: currentGeneration, isPeerScopeCurrent };
  inflight.set(k, inflightEntry);
  return p;
}

async function ensureEntry(
  deviceId: string,
  origUrl: string,
  guard?: () => void,
  preview?: RemoteMediaPreviewSpec,
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  return (await ensureEntryWithOrigin(deviceId, origUrl, guard, preview)).entry;
}

async function invokeMediaFetch(
  deviceId: string,
  origUrl: string,
  skipCache: boolean,
): Promise<MediaFetchResult> {
  const payload = skipCache
    ? { url: origUrl, prepareOnly: false, skipCache: true }
    : { url: origUrl, prepareOnly: false };
  const res = await remoteInvoke(deviceId, DL_MEDIA_FETCH_CHANNEL, [payload]);
  if (!res.ok) {
    throw new Error(`media:fetch ${res.error?.code ?? 'FAIL'}: ${res.error?.message ?? ''}`);
  }
  return res.result as MediaFetchResult;
}

async function fetchVideoCover(url: string): Promise<Buffer | null> {
  const parsed = parseRemoteMediaUrl(url);
  if (parsed?.origin.kind !== 'device' || !hasVideoCover(parsed.origUrl)) return null;
  const { deviceId } = parsed.origin;
  const assertCurrent = captureRemoteMediaOwner();
  const isPeerScopeCurrent = captureFilePeerScope(deviceId);
  const res = await takeTurn(deviceId, { purpose: 'display' }).run(async () => {
    assertCurrent();
    if (!isPeerScopeCurrent()) throw new Error('FILE_PEER_CANCELLED');
    return remoteInvoke(deviceId, DL_MEDIA_FETCH_CHANNEL, [
      { url: parsed.origUrl, prepareOnly: true, metadataOnly: true, thumbnail: true },
    ]);
  });
  assertCurrent();
  const cover = res.ok ? res.result as MediaFetchResult : undefined;
  return cover?.inlineBase64 && cover.mimeType === VIDEO_COVER_MIME ? Buffer.from(cover.inlineBase64, 'base64') : null;
}

const STORAGE_CONNECTIONS_PER_HOST = 6;
let storageDownloads = 0;
const waitingForStorage: Array<() => void> = [];

async function withStorageConnection<T>(download: () => Promise<T>): Promise<T> {
  if (storageDownloads < STORAGE_CONNECTIONS_PER_HOST) storageDownloads++;
  else await new Promise<void>((resolve) => waitingForStorage.push(resolve));
  try {
    return await download();
  } finally {
    const startNext = waitingForStorage.shift();
    if (startNext) startNext();
    else storageDownloads--;
  }
}

async function downloadLocalEntry(
  deviceId: string,
  origUrl: string,
  fetched: MediaFetchResult,
  assertCurrent: () => void,
): Promise<RemoteMediaEntry | PeerStreamFileResult> {
  const assertRoute = isAgentNetMediaReference(fetched.ossKey) ? undefined : captureAgentNetMediaGuard();
  let versioned: ReturnType<typeof remoteFileVersionCache> = null;
  try { versioned = remoteFileVersionCache(deviceId, origUrl, { ...fetched, assertCacheCurrent: assertCurrent }); } catch { }
  try {
    const { bytes } = await (assertRoute ? withStorageConnection(() => {
      assertCurrent();
      assertRoute();
      return downloadToBuffer(fetched.ossKey);
    }) : downloadToBuffer(fetched.ossKey));
    assertCurrent();
    await versioned?.put(bytes).catch(() => undefined);
    assertCurrent();
    return cache.recordLocal(deviceId, origUrl, bytes, fetched.mimeType);
  } finally {
    void removeRemote(fetched.ossKey, assertRoute);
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
    const entry = cache.recordStream(deviceId, origUrl, fetched.ossKey, fetched.mimeType, fetched.size);
    if (fetched.mimeType.startsWith('video/') && validFileVersion(fetched.version)) entry.version = fetched.version;
    return Promise.resolve(entry);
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
      if (cached?.kind === 'stream' && matchesMetadata(cached)) return cached;
      const { ownerScope, generation } = syncMissingMediaCacheScope();
      const missingKey = deviceMissingMediaKey(ownerScope, deviceId, origUrl);
      if (isMissingMediaCached(missingKey, false, undefined)) return null;
      const pending = peerStreamFallbackInflight.get(streamKey);
      if (pending && pending.generation === generation && pending.isPeerScopeCurrent()) {
        return pending.promise;
      }
      const isPeerScopeCurrent = captureFilePeerScope(deviceId);
      const cacheValid = captureRemoteMediaCacheValidity();
      const { barrier, startEpoch } = enterMissingWriteBarrier(missingKey);
      let inflightFallback!: PeerStreamFallbackInflightEntry;
      const work = (async (): Promise<StreamEntry | null> => {
        try {
          const fetched = await invokeMediaFetch(deviceId, origUrl, false);
          assertOwner();
          guard?.();
          if (!fetched.ossKey || !matchesMetadata(fetched)) return null;
          const version = await relayVideoVersion(deviceId, origUrl, fetched, metadata);
          assertOwner();
          guard?.();
          if (!isPeerScopeCurrent() || fallbackSignal.aborted) return null;
          const recorded = cache.recordStream(
            deviceId,
            origUrl,
            fetched.ossKey,
            fetched.mimeType,
            fetched.size,
          );
          if (version) recorded.version = version;
          markMissingMediaPresent(missingKey);
          return recorded;
        } catch (error) {
          if (isMediaSourceMissingError(error) && !fallbackSignal.aborted && isPeerScopeCurrent()) {
            try {
              assertOwner();
              guard?.();
              cacheValid();
              if (barrier.epoch === startEpoch && !cache.lookup(deviceId, origUrl)) {
                recordMissingMedia(
                  missingKey,
                  ownerScope,
                  generation,
                  isPeerScopeCurrent,
                  undefined,
                );
              }
            } catch {
            }
          }
          log.warn(`peer-stream OSS fallback fetch failed: ${String(error)}`);
          return null;
        }
      })().finally(() => {
        leaveMissingWriteBarrier(missingKey, barrier);
        if (peerStreamFallbackInflight.get(streamKey) === inflightFallback) {
          peerStreamFallbackInflight.delete(streamKey);
        }
      });
      inflightFallback = { promise: work, generation, isPeerScopeCurrent };
      peerStreamFallbackInflight.set(streamKey, inflightFallback);
      return work;
    };

    const streamEntry = await resolveStreamEntry();
    if (!streamEntry || !matchesMetadata(streamEntry) || fallbackSignal.aborted) return null;
    assertOwner();
    guard?.();
    const expectedRange = rangeHeader.replace(/^bytes=/i, '');
    const expectedContentRange = `bytes ${expectedRange}/${metadata.size}`;
    try {
      const response = await serveStream(streamEntry, rangeHeader, fallbackSignal, deviceId, origUrl);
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

async function matchesVideoVersion(device: string, url: string, expected: MediaFetchResult) {
  const response = await remoteInvoke(device, DL_MEDIA_FETCH_CHANNEL, [{ url, prepareOnly: true, metadataOnly: true }]);
  if (!response.ok) return false;
  const latest = response.result as MediaFetchResult;
  return latest.version === expected.version && latest.size === expected.size && latest.mimeType === expected.mimeType;
}

async function relayVideoVersion(device: string, url: string, uploaded: MediaFetchResult, prepared?: MediaFetchResult) {
  if (!uploaded.ossKey || !uploaded.mimeType.startsWith('video/') || !prepared ||
    !validFileVersion(prepared.version) || !playbackIdentity(device, url, prepared)) return;
  if (validFileVersion(uploaded.version)) return uploaded.version;
  if (uploaded.size !== prepared.size || uploaded.mimeType !== prepared.mimeType) return;
  if (await matchesVideoVersion(device, url, prepared).catch(() => false)) return prepared.version;
}

interface FetchAdmission {
  admitted?: Promise<void>;
  beforeRequest(): Promise<void>;
  beforeDownload(): void;
  beforeRecheckDownload(): void;
  requestAgain<T>(request: () => Promise<T>): Promise<T>;
  scheduleRevalidation(revalidate: () => Promise<void>): void;
}

async function fetchAndCache(
  deviceId: string,
  origUrl: string,
  assertCacheCurrent: () => void,
  admission: FetchAdmission,
  guard?: () => void,
  preview?: RemoteMediaPreviewSpec,
): Promise<{ entry: RemoteMediaEntry | PeerStreamFileResult; isPreview: boolean }> {
  const assertCurrent = captureRemoteMediaOwner();
  let prepared: MediaFetchResult | undefined;
  const fetched = await readRemoteDeviceFile(deviceId, origUrl, async (target, channel, args) => {
    if (!(channel === FILE_PEER_CHANNEL && (args[0] as { action?: unknown })?.action === 'close')) {
      await admission.beforeRequest();
      guard?.();
    }
    return remoteInvoke(target, channel, args);
  }, {
    maxPeerBytes: LOCAL_BUFFER_MAX,
    stream: true,
    playback: true,
    playbackCache: metadata => {
      prepared = metadata;
      return playbackCache(deviceId, origUrl, metadata);
    },
    playbackFallback: createPeerStreamOssFallback(deviceId, origUrl, guard),
    ...(preview ? { preview } : {}),
    assertCacheCurrent,
    scheduleRevalidation: admission.scheduleRevalidation,
    beforeRetainDownload: admission.beforeRecheckDownload,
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
  const version = prepared ? await relayVideoVersion(deviceId, origUrl, fetched, prepared) : undefined;
  assertCurrent();
  const isPreview = Boolean(
    preview && fetched.inlineBase64 !== undefined && !validFileVersion(fetched.version),
  );
  const cacheUrl = isPreview && preview ? previewCacheUrl(origUrl, preview) : origUrl;
  admission.beforeDownload();
  try {
    guard?.();
    return {
      entry: await toEntry(deviceId, origUrl, version ? { ...fetched, version } : fetched, assertCacheCurrent, cacheUrl),
      isPreview,
    };
  } catch (err) {
    assertCacheCurrent();
    log.warn(`remote media download failed, retrying with skipCache: ${String(err)}`);
    const refetched = await admission.requestAgain(() => invokeMediaFetch(deviceId, origUrl, true));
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
  return new Response(mediaResponseBody(view), {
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
  device?: string,
  url?: string,
): Promise<Response> {
  const video = device && url ? playbackCache(device, url, entry) : undefined;
  if (video) return cachedVideoResponse(video, entry.size, entry.mimeType, rangeHeader, signal,
    range => serveStream(entry, range, signal));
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
  const retryToken = parseRemoteMediaManualRetry(url);
  if (parsed.origin.kind === 'ssh') {
    const { ownerScope, generation } = syncMissingMediaCacheScope();
    const missingKey = sshMissingMediaKey(ownerScope, parsed.origin, parsed.origUrl);
    if (isMissingMediaCached(missingKey, forSave, retryToken)) {
      log.debug(`remote-media ssh negative cache hit: ${parsed.origin.remoteHostId}`);
      return buildMissingMediaResponse();
    }
    const ownerScopeRef = captureDataOwnerBroadcastScope();
    const isScopeCurrent = () => isDataOwnerBroadcastScopeCurrent(ownerScopeRef);
    const cacheValid = captureRemoteMediaCacheValidity();
    const { barrier, startEpoch } = enterMissingWriteBarrier(missingKey);
    try {
      const { serveSshRemoteMedia } = await import('../file-browser/ssh-media');
      const response = await serveSshRemoteMedia(parsed.origin, parsed.origUrl, rangeHeader);
      if (response.ok) {
        if (!signal?.aborted && isScopeCurrent()) {
          markMissingMediaPresent(missingKey);
        }
        return response;
      }
      if (response.status === 404) {
        if (!signal?.aborted && isScopeCurrent()) {
          let canRecord = true;
          try {
            guard?.();
            cacheValid();
          } catch {
            canRecord = false;
          }
          if (canRecord && barrier.epoch === startEpoch) {
            recordMissingMedia(missingKey, ownerScope, generation, isScopeCurrent, retryToken);
          }
        }
        return buildMissingMediaResponse();
      }
      if ((forSave || retryToken !== undefined) && !signal?.aborted && isScopeCurrent()) {
        try {
          guard?.();
          cacheValid();
          clearMissingMediaEntry(missingKey);
        } catch {
        }
      }
      return response;
    } finally {
      leaveMissingWriteBarrier(missingKey, barrier);
    }
  }
  const deviceId = parsed.origin.deviceId;
  const preview = allowPreview ? parseRemoteMediaPreview(url) : undefined;
  const demand = remoteMediaDemand(url, parsed.origUrl, forSave);
  const assertCurrent = captureRemoteMediaOwner();
  let ownerScope = '';
  let generation = -1;
  let missingKey = '';
  let isPeerScopeCurrent: () => boolean = () => false;
  let cacheValid: () => void = () => {};
  let barrierHandle: { barrier: { active: number; epoch: number }; startEpoch: number } | null = null;
  try {
    if (parsed.origUrl.startsWith('cindy-media://')) {
      const local = await serveLocalCindyMediaBlob(parsed.origUrl, rangeHeader, forSave ? signal : undefined, guard);
      assertCurrent();
      if (local) {
        const currentScope = syncMissingMediaCacheScope();
        markMissingMediaPresent(deviceMissingMediaKey(currentScope.ownerScope, deviceId, parsed.origUrl));
        return local;
      }
    }
    ({ ownerScope, generation } = syncMissingMediaCacheScope());
    missingKey = deviceMissingMediaKey(ownerScope, deviceId, parsed.origUrl);
    isPeerScopeCurrent = captureFilePeerScope(deviceId);
    cacheValid = captureRemoteMediaCacheValidity();
    const assertCacheCurrent = () => { guard?.(); cacheValid(); };
    let resolved: ResolvedRemoteMediaEntry;
    if (isMissingMediaCached(missingKey, forSave, retryToken)) {
      guard?.();
      const warm = lookupWarmPositiveEntry(deviceId, parsed.origUrl, preview);
      if (warm) {
        resolved = warm;
      } else {
        const { hit: diskHit } = await lookupPersistentPositiveEntry(
          deviceId,
          parsed.origUrl,
          preview,
          assertCurrent,
          assertCacheCurrent,
          guard,
        );
        if (!diskHit) {
          log.debug(`remote-media negative cache hit: ${deviceId}`);
          return buildMissingMediaResponse();
        }
        resolved = diskHit;
      }
      guard?.();
      assertCurrent();
    } else {
      barrierHandle = enterMissingWriteBarrier(missingKey);
      resolved = await ensureEntryWithOrigin(deviceId, parsed.origUrl, guard, preview, demand);
      guard?.();
      assertCurrent();
    }
    const { entry, isLocalPreview } = resolved;
    if (entry.kind === 'peer-stream') {
      try {
        const response = await entry.serve(rangeHeader, signal);
        markMissingMediaPresent(missingKey);
        return response;
      } catch (err) {
        if (!entry.isAvailable()) {
          activePeerStreams.delete(peerStreamCacheKey(deviceId, parsed.origUrl));
          const promoted = cache.lookup(deviceId, parsed.origUrl);
          if (promoted?.kind === 'stream' && !signal?.aborted) {
            const response = await serveStream(promoted, rangeHeader, signal, deviceId, parsed.origUrl);
            markMissingMediaPresent(missingKey);
            return response;
          }
        }
        throw err;
      }
    }
    if (entry.kind === 'local') {
      if (!isLocalPreview) markMissingMediaPresent(missingKey);
      return serveLocal(entry, rangeHeader);
    }
    try {
      const response = await serveStream(entry, rangeHeader, signal, deviceId, parsed.origUrl);
      markMissingMediaPresent(missingKey);
      return response;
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
      const retryGeneration = remoteMediaCacheGeneration();
      const joined = inflight.get(k);
      if (joined && joined.generation === retryGeneration && joined.isPeerScopeCurrent()) {
        joined.turn.want(demand.purpose);
        const { entry: fresh } = await joined.promise;
        guard?.();
        const response = fresh.kind === 'peer-stream'
          ? await fresh.serve(rangeHeader, signal)
          : fresh.kind === 'local'
            ? serveLocal(fresh, rangeHeader)
            : await serveStream(fresh, rangeHeader, signal, deviceId, parsed.origUrl);
        markMissingMediaPresent(missingKey);
        return response;
      }
      if (!cache.evictEntry(deviceId, parsed.origUrl, entry.ossKey)) {
        const current = cache.lookup(deviceId, parsed.origUrl);
        if (current && current.kind === 'local') {
          markMissingMediaPresent(missingKey);
          return serveLocal(current, rangeHeader);
        }
        if (current && current.kind === 'stream' && current.ossKey !== entry.ossKey) {
          const response = await serveStream(current, rangeHeader, signal, deviceId, parsed.origUrl);
          markMissingMediaPresent(missingKey);
          return response;
        }
        throw err;
      }
      log.warn(
        `stream open failed for oversized non-AV media, retrying with skipCache: ${String(err)}`,
      );
      let retryInflight!: InflightEntry;
      const retryPeerScope = captureFilePeerScope(deviceId);
      const retryTurn = takeTurn(deviceId, demand);
      const p = (async (): Promise<ResolvedRemoteMediaEntry> => {
        const retryCacheValid = captureRemoteMediaCacheValidity();
        const assertRetryCacheCurrent = () => { guard?.(); retryCacheValid(); };
        const refetched = await retryTurn.run(async () => {
          assertCurrent();
          assertRetryCacheCurrent();
          if (!retryPeerScope()) throw new Error('FILE_PEER_CANCELLED');
          return invokeMediaFetch(deviceId, parsed.origUrl, true);
        });
        assertCurrent();
        guard?.();
        return {
          entry: await toEntry(deviceId, parsed.origUrl, refetched, assertRetryCacheCurrent),
          isLocalPreview: false,
        };
      })().finally(() => {
        if (inflight.get(k) === retryInflight) inflight.delete(k);
      });
      retryInflight = { promise: p, turn: retryTurn, generation: retryGeneration, isPeerScopeCurrent: retryPeerScope };
      inflight.set(k, retryInflight);
      const { entry: fresh } = await p;
      guard?.();
      const response = fresh.kind === 'peer-stream'
        ? await fresh.serve(rangeHeader, signal)
        : fresh.kind === 'local'
          ? serveLocal(fresh, rangeHeader)
          : await serveStream(fresh, rangeHeader, signal, deviceId, parsed.origUrl);
      markMissingMediaPresent(missingKey);
      return response;
    }
  } catch (err) {
    if (isMediaSourceMissingError(err)) {
      if (signal?.aborted) {
        log.warn(`remote-media fetch failed: ${String(err)}`);
        return new Response(null, { status: 502 });
      }
      try {
        assertCurrent();
        guard?.();
      } catch (scopeErr) {
        log.warn(`remote-media fetch failed: ${String(scopeErr)}`);
        return new Response(null, { status: 502 });
      }
      let cacheStillValid = true;
      try {
        cacheValid();
      } catch {
        cacheStillValid = false;
      }
      if (
        missingKey &&
        cacheStillValid &&
        isPeerScopeCurrent() &&
        (!barrierHandle || barrierHandle.barrier.epoch === barrierHandle.startEpoch) &&
        !lookupWarmPositiveEntry(deviceId, parsed.origUrl, preview)
      ) {
        recordMissingMedia(missingKey, ownerScope, generation, isPeerScopeCurrent, retryToken);
      }
      log.warn(`remote-media source missing: ${String(err)}`);
      return buildMissingMediaResponse();
    }
    if (missingKey && (forSave || retryToken !== undefined) && !signal?.aborted && isPeerScopeCurrent()) {
      try {
        assertCurrent();
        guard?.();
        cacheValid();
        clearMissingMediaEntry(missingKey);
      } catch {
      }
    }
    if (!(err instanceof Error && err.message === 'REMOTE_MEDIA_CACHE_CLEARED')) {
      log.warn(`remote-media fetch failed: ${String(err)}`);
    }
    return new Response(null, { status: 502 });
  } finally {
    if (barrierHandle) {
      leaveMissingWriteBarrier(missingKey, barrierHandle.barrier);
    }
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

export function registerRemoteMediaProtocolHandler(svgPreviews = svgPreviewResponder): void {
  protocol.handle(REMOTE_MEDIA_SCHEME, async (request) => {
    const open = () => handleRemoteMedia(request.url, request.headers.get('range'), request.signal, false, undefined, true);
    if (isVideoCoverUrl(request.url)) return videoCoverResponse(() => fetchVideoCover(request.url));
    if (isSvgPreviewUrl(request.url)) return svgPreviews.fromDownload(open);
    const response = await open();
    return parseRemoteMediaUrl(request.url)?.origUrl.startsWith('cindy-media:') ? restrictSvg(response) : response;
  });
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      cache.sweepIdleLocalEntries();
      void cache.sweepIdleStreams();
      sweepExpiredMissingMedia();
    }, cache.__testing.STREAM_TTL_MS);
    sweepTimer.unref?.();
  }
}

export const __testing = {
  handleRemoteMedia,
  ensureEntry,
  isStreamable,
  isMediaSourceMissingError,
  serveLocal,
  serveStream,
  previewCacheUrl,
  sweepExpiredMissingMedia,
  MISSING_MEDIA_TTL_MS,
  MISSING_MEDIA_CACHE_MAX,
  missingMediaCacheSize: () => missingMediaCache.size,
  clearMissingMediaCache: () => {
    missingMediaCache.clear();
    missingWriteBarriers.clear();
    missingMediaCacheOwner = '';
    missingMediaCacheGeneration = -1;
  },
  clearActivePeerStreams: () => {
    activePeerStreams.clear();
    peerStreamFallbackInflight.clear();
  },
};
