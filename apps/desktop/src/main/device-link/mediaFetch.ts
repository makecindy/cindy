import path from 'node:path';
import { open, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import { FILE_INLINE_MAX_BYTES, FILE_PEER_MAX_BYTES, isScopedPeer, validFileVersion, type DeviceFileResult, type MediaFileExportRequest } from '@cindy/device-link';

import { VIDEO_COVER_MIME } from '../cindy-media/videoCover.js';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';
import { resolveRealpathWithPercentFallback } from '../percentEncodedPathCore.js';
import { getSessionFsSnapshot } from '../localDb/sessionFsSnapshot.js';
import { mimeOf } from './mediaMime.js';
import type { createMediaTransfer } from './mediaTransfer.js';
import { withSourceFileHandleContext } from './sourceFileError.js';
import { createLogger } from '../logger.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { sharedTaskMediaId, withSharedTaskMedia } from './sharedTaskMediaContext.js';
import type { SharedTaskPeerCapture } from './sharedTaskDispatch.js';
import { readPreparedMedia } from './mediaReadCore.js';
import { readFileVersion } from './fileVersion.js';
import { mobileVideoPreview } from './mobileVideoPreview.js';
import { resolveCompatMp4ForFile } from './videoCompatCacheCore.js';
import { createSingleFlightMap } from '../file-browser/exportUploadCacheCore.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { mediaFileExport, startMediaFileExport } from './mediaFileExportCore.js';
import type { createRemoteControlAccess } from './remoteControlAccessCore.js';
import { agentNetMediaCacheScope, agentNetMediaDestination, captureAgentNetMediaGuard } from './agentNetMediaRouting.js';
import {
  THUMB_INPUT_MAX_BYTES,
  THUMB_RENDER_TIMEOUT_MS,
  canThumbnailImage,
  renderChatThumbnailSharp,
  withThumbnailRenderTimeout,
  type ChatThumbnailRenderer,
} from './chatThumbnail.js';

type ResolvedMedia = { absPath: string; mimeType?: string };
type ResolveMedia = (url: string) => ResolvedMedia | Promise<ResolvedMedia>;

export interface MediaFetchPorts extends Pick<ReturnType<typeof createMediaTransfer>, 'uploadLocalFile' | 'removeRemote'> {
  resolveImage: ResolveMedia;
  resolveVideo: ResolveMedia;
  resolveBlob: ResolveMedia;
  loadVideoCover(absPath: string): Promise<Buffer | null>;
  assertLocalMediaPath(realPath: string, requestedPath: string): Promise<void>;
  assertSharedTaskMedia(url: string, capture: SharedTaskPeerCapture): Promise<string | { file: string } | undefined>;
  materializeSshRemoteMedia(origin: { remoteHostId: string; workdir: string }, url: string, limits: {
    baseDir?: string; maxBytes?: number; allowOutsideWorkdir?: boolean; allowAnyMime?: boolean;
  }): Promise<
    | { ok: true; cachePath: string; sourceVersion: string; mime: string }
    | { ok: false; status: number; message: string; reason?: 'directory' | 'oversize' }>;
  access: Pick<ReturnType<typeof createRemoteControlAccess>,
    'onRemoteControlAccessChanged' | 'deviceAccessGeneration' | 'remoteControlAccessGeneration' | 'isControllerAccessAllowed'>;
}

export interface MediaFetchResult extends DeviceFileResult {
  transferId?: string;
  uploaded?: number;
}

export type { ChatThumbnailRenderer };

export function createMediaFetch(ports: MediaFetchPorts) {
const { uploadLocalFile, removeRemote } = ports;
const { onRemoteControlAccessChanged, deviceAccessGeneration, remoteControlAccessGeneration, isControllerAccessAllowed } = ports.access;
const log = createLogger('device-link:mediaFetch');

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

const UPLOAD_CACHE_TTL_MS = 30 * 60 * 1000;
const UPLOAD_CACHE_MAX = 512;

interface UploadCacheEntry {
  ossKey: string;
  mimeType: string;
  size: number;
  statSize: number;
  statMtimeMs: number;
  uploadedAt: number;
}

const uploadCache = new Map<string, UploadCacheEntry>();
const inFlightUploads = createSingleFlightMap<{ key: string; size: number; contentType: string }>();

const THUMB_INLINE_MAX_BYTES = 700 * 1024;

let thumbnailRenderer: ChatThumbnailRenderer = renderChatThumbnailSharp;

function parsePathQuery(url: string): string {
  const p = new URL(url).searchParams.get('path');
  if (!p) throw new Error('媒体 URL 缺少 path');
  if (!(p.startsWith('/') || WIN_ABS_RE.test(p))) {
    throw new Error('媒体 path 必须为绝对路径');
  }
  return path.resolve(p);
}

interface PathMediaConstraints {
  baseDir: string | null;
  maxBytes: number | null;
}

function parsePathMediaConstraints(url: string, posixOnly = false): PathMediaConstraints {
  const params = new URL(url).searchParams;
  const rawBaseDir = params.get('baseDir');
  const rawMaxBytes = params.get('maxBytes');

  let baseDir: string | null = null;
  if (rawBaseDir !== null) {
    if (!rawBaseDir.trim()) throw new Error('媒体 baseDir 不能为空');
    if (posixOnly) {
      if (!rawBaseDir.startsWith('/')) {
        throw new Error('媒体 baseDir 必须为绝对路径');
      }
      baseDir = path.posix.resolve(rawBaseDir);
    } else {
      if (!(rawBaseDir.startsWith('/') || WIN_ABS_RE.test(rawBaseDir))) {
        throw new Error('媒体 baseDir 必须为绝对路径');
      }
      baseDir = path.resolve(rawBaseDir);
    }
  }

  let maxBytes: number | null = null;
  if (rawMaxBytes !== null) {
    const n = Number(rawMaxBytes);
    if (!Number.isInteger(n) || n <= 0) throw new Error('媒体 maxBytes 必须为正整数');
    maxBytes = n;
  }
  return { baseDir, maxBytes };
}

function isInsideRealDir(realChild: string, realBase: string): boolean {
  const rel = path.relative(realBase, realChild);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function parseSshMediaOrigin(
  url: string,
): Promise<{ remoteHostId: string; workdir: string } | null> {
  const params = new URL(url).searchParams;
  const hasSessionId = params.has('sessionId');
  const hasRemoteHostId = params.has('remoteHostId');
  const hasWorkdir = params.has('workdir');
  if (!hasSessionId && !hasRemoteHostId && !hasWorkdir) return null;

  const sessionId = params.get('sessionId') ?? '';
  const remoteHostId = params.get('remoteHostId') ?? '';
  const workdir = params.get('workdir') ?? '';
  if (
    !hasSessionId ||
    !hasRemoteHostId ||
    !hasWorkdir ||
    !sessionId.trim() ||
    !remoteHostId.trim() ||
    !workdir.trim()
  ) {
    throw new Error('SSH 媒体参数不完整：sessionId、remoteHostId 和 workdir 必须同时提供');
  }

  const snapshot = await getSessionFsSnapshot(sessionId);
  if (!snapshot) throw new Error('SSH 媒体会话不存在');
  const trustedRemoteHostId = snapshot.remoteHostId ?? '';
  const trustedWorkdir = snapshot.workingDir ?? '';
  if (!trustedRemoteHostId.trim() || !trustedWorkdir.trim()) {
    throw new Error('SSH 媒体会话不是有效的 SSH 会话');
  }
  if (remoteHostId !== trustedRemoteHostId || workdir !== trustedWorkdir) {
    throw new Error('SSH 媒体上下文与会话记录不一致');
  }
  return { remoteHostId: trustedRemoteHostId, workdir: trustedWorkdir };
}

async function resolveLocalMedia(url: string): Promise<ResolvedMedia> {
  if (url.startsWith('xdt-image://')) return ports.resolveImage(url);
  if (url.startsWith('xdt-video://')) return ports.resolveVideo(url);
  if (url.startsWith('cindy-media://')) return ports.resolveBlob(url);
  if (url.startsWith('xdt-file://') || url.startsWith('xdt-audio://')) {
    return { absPath: parsePathQuery(url) };
  }
  throw new Error(`不支持的媒体 scheme: ${url.slice(0, 24)}`);
}

function lookupUploadCache(
  url: string,
  statSize: number,
  statMtimeMs: number,
  now: number,
): UploadCacheEntry | null {
  const hit = uploadCache.get(url);
  if (!hit) return null;
  if (
    now - hit.uploadedAt >= UPLOAD_CACHE_TTL_MS ||
    hit.statSize !== statSize ||
    hit.statMtimeMs !== statMtimeMs
  ) {
    uploadCache.delete(url);
    return null;
  }
  return hit;
}

function rememberUpload(url: string, entry: UploadCacheEntry): void {
  uploadCache.delete(url);
  uploadCache.set(url, entry);
  while (uploadCache.size > UPLOAD_CACHE_MAX) {
    const oldest = uploadCache.keys().next().value;
    if (oldest === undefined) break;
    uploadCache.delete(oldest);
  }
}

async function resolveAuthorizedMedia(arg: unknown, maximumBytes?: number) {
  const record =
    arg && typeof arg === 'object'
      ? (arg as { url?: unknown; skipCache?: unknown; thumbnail?: unknown })
      : {};
  const url = record.url;
  if (typeof url !== 'string' || !url) throw new Error('media:fetch 缺少 url');
  const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
  let sharedRoot: string | { file: string } | undefined;
  if (sharedTask) {
    sharedRoot = await ports.assertSharedTaskMedia(url, sharedTask);
  }
  const isPathMedia = url.startsWith('xdt-file://') || url.startsWith('xdt-audio://');
  const sshOrigin = isPathMedia ? await parseSshMediaOrigin(url) : null;
  const constraints: PathMediaConstraints = isPathMedia
    ? parsePathMediaConstraints(url, Boolean(sshOrigin))
    : { baseDir: null, maxBytes: null };
  if (maximumBytes !== undefined)
    constraints.maxBytes = Math.min(constraints.maxBytes ?? maximumBytes, maximumBytes);
  let absPath: string;
  let sourceVersion: string | undefined;
  let mimeType: string | undefined;
  if (sshOrigin) {
    const sshLimits = {
      ...(constraints.baseDir ? { baseDir: constraints.baseDir } : {}),
      ...(constraints.maxBytes !== null ? { maxBytes: constraints.maxBytes } : {}),
      allowOutsideWorkdir: !sharedTask,
      allowAnyMime: true,
    };
    const materialized = await ports.materializeSshRemoteMedia(sshOrigin, url, sshLimits);
    if (!materialized.ok) {
      if (materialized.reason === 'directory') {
        throw new Error('[REMOTE_UNSUPPORTED] Directory transfer through a nested SSH connection is not supported');
      }
      if (materialized.reason === 'oversize') {
        throw new Error('[FILE_TOO_LARGE] ' + materialized.message);
      }
      if (materialized.status === 404) {
        throw new Error(`[MEDIA_SOURCE_MISSING] SSH 媒体取回失败（404）：${materialized.message}`);
      }
      if (materialized.status === 403) {
        throw new Error(`[PERMISSION_DENIED] SSH 媒体取回失败（403）：${materialized.message}`);
      }
      throw new Error(`SSH 媒体取回失败（${materialized.status}）：${materialized.message}`);
    }
    absPath = materialized.cachePath;
    sourceVersion = materialized.sourceVersion;
    mimeType = materialized.mime;
  } else {
    ({ absPath, mimeType } = await resolveLocalMedia(url));
    if (!isPathMedia) {
      try {
        const source = await withSourceFileHandleContext(absPath, () => stat(absPath));
        if (!source.isFile()) throw new Error('[MEDIA_SOURCE_MISSING] Media source is not a file');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
        }
        throw error;
      }
    }
  }
  let uploadExtHint: string | undefined;

  if (isPathMedia && !sshOrigin) {
    const blocklist = getSensitiveMediaBlocklist();
    const resolvedTarget = await resolveRealpathWithPercentFallback(absPath, {
      isAllowed: (candidate) => isPathAllowedAgainst(candidate, blocklist),
      realpathFn: realpath,
    });
    if (!resolvedTarget.ok) {
      if (resolvedTarget.reason === 'denied') {
        log.warn(`media:fetch blocked sensitive path ${url.slice(0, 60)}`);
        throw new Error('该路径位于敏感目录,已阻止远程取件');
      }
      if ((resolvedTarget.error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
      }
      throw new Error('媒体文件不存在或不可读');
    }
    absPath = resolvedTarget.absPath;
    const real = resolvedTarget.realPath;
    if (sharedRoot && (typeof sharedRoot === 'string'
      ? !isInsideRealDir(real, sharedRoot)
      : path.relative(sharedRoot.file, real) !== '')) {
      throw new Error('[PERMISSION_DENIED] Media left the shared task file scope');
    }
    if (!isPathAllowedAgainst(real, blocklist)) {
      log.warn(`media:fetch blocked sensitive realpath ${url.slice(0, 60)}`);
      throw new Error('该路径位于敏感目录,已阻止远程取件');
    }
    await ports.assertLocalMediaPath(real, absPath);
    if (constraints.baseDir) {
      let realBase: string;
      try {
        realBase = await realpath(constraints.baseDir);
      } catch {
        throw new Error('资源基目录不存在或不可读');
      }
      if (!isInsideRealDir(real, realBase)) {
        log.warn(`media:fetch blocked out-of-base resource ${url.slice(0, 60)}`);
        throw new Error('资源不在允许的基目录内,已阻止远程取件');
      }
    }
    uploadExtHint = path.extname(absPath);
    absPath = real;
  }

  const deferMaxBytesForThumbnail = record.thumbnail === true && canThumbnailImage(absPath, mimeType);
  if (constraints.maxBytes !== null && !sshOrigin && !deferMaxBytesForThumbnail) {
    const sizeStat = await stat(absPath);
    if (sizeStat.size > constraints.maxBytes) {
      log.warn(
        `media:fetch rejected oversize ${sizeStat.size}B > ${constraints.maxBytes}B ${url.slice(0, 60)}`,
      );
      throw new Error(`资源超出取件大小上限(${sizeStat.size} > ${constraints.maxBytes} 字节)`);
    }
  }

  return {
    absPath, mimeType, uploadExtHint, maxBytes: constraints.maxBytes,
    sourceVersion,
  };
}

function fetchLocalMediaToOss(arg: unknown): Promise<MediaFetchResult> {
  const scope = activeOwnerScopeKey();
  const assertCurrent = () => { if (scope !== activeOwnerScopeKey()) throw new Error('DEVICE_LINK_SCOPE_CHANGED'); };
  return fetchLocalMediaForOwner(arg, assertCurrent).then((result) => { assertCurrent(); return result; });
}
async function fetchLocalMediaForOwner(arg: unknown, assertCurrent: () => void): Promise<MediaFetchResult> {
  const record =
    arg && typeof arg === 'object'
      ? (arg as {
          url?: unknown;
          skipCache?: unknown;
          thumbnail?: unknown;
          prepareOnly?: unknown;
          metadataOnly?: unknown;
          mediaStart?: unknown;
          inlineOriginal?: unknown;
          playbackRange?: unknown;
          playbackPreview?: unknown;
          videoCompat?: unknown;
          reusable?: unknown;
          fileExport?: MediaFileExportRequest;
        })
      : {};
  const request = record.fileExport;
  const peer = agentNetMediaDestination();
  const canExport = peer && !isScopedPeer(peer) && !getDeviceLinkInvokeContext()?.sharedTask && !sharedTaskMediaId();
  if (request !== undefined) {
    if (!canExport || !request || typeof request !== 'object') throw new Error('FILE_EXPORT_UNAVAILABLE');
    if (request.action !== 'start') {
      const job = mediaFileExport(peer, request.transferId);
      const empty = { ossKey: '', size: 0, mimeType: '' };
      if (request.action === 'status') return { ...empty, ...await job.poll() };
      if (request.action === 'accept') await job.accept();
      else if (request.action === 'cancel') job.cancel();
      else throw new Error('FILE_EXPORT_UNAVAILABLE');
      return empty;
    }
    if (!validFileVersion(request.version) || record.thumbnail || record.prepareOnly || record.videoCompat)
      throw new Error('FILE_EXPORT_UNAVAILABLE');
  }
  const localFile = canExport && typeof record.url === 'string' && /^xdt-file:\/\/open\?path=[^&#]+$/.test(record.url);
  if (request && !localFile) throw new Error('FILE_EXPORT_UNAVAILABLE');
  const generation = (request || (record.playbackPreview && canExport)) && peer
    ? { global: remoteControlAccessGeneration(), device: deviceAccessGeneration(peer) }
    : null;
  const authorized = await resolveAuthorizedMedia(arg);
  assertCurrent();
  let { absPath, mimeType, uploadExtHint, sourceVersion, maxBytes } = authorized;
  const url = record.url as string;
  const videoCompat = record.videoCompat === 'mp4' ? 'mp4' : undefined;
  let compatVersion: string | undefined;
  if (videoCompat === 'mp4') {
    const resolvedMime =
      mimeType ?? mimeOf((uploadExtHint ?? path.extname(absPath)).replace(/^\./, '').toLowerCase());
    const compat = await resolveCompatMp4ForFile(absPath, resolvedMime, sourceVersion).catch(() => null);
    assertCurrent();
    if (compat && compat.size <= FILE_PEER_MAX_BYTES) {
      absPath = compat.absPath;
      mimeType = compat.mimeType;
      uploadExtHint = '.mp4';
      sourceVersion = compat.sourceVersion;
      compatVersion = compat.version;
      if (maxBytes !== null) {
        maxBytes = Math.min(FILE_PEER_MAX_BYTES, Math.max(maxBytes, compat.size));
      }
    }
  }
  const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
  const mediaScope = sharedTask?.author.sharedTaskId ?? sharedTaskMediaId();
  agentNetMediaDestination();
  const streamReusable = record.reusable === true && url.startsWith('xdt-file://');
  const compatSuffix = compatVersion ? `:${compatVersion}` : videoCompat ? ':mp4' : '';
  const reusableSuffix = streamReusable ? ':reusable' : '';
  const skipCache = record.skipCache === true;
  const prepareLocalFile = async (): Promise<MediaFetchResult> => {
    const file = await open(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new Error('REMOTE_FILE_NOT_REGULAR');
      if (maxBytes !== null && before.size > maxBytes) throw new Error('REMOTE_FILE_TOO_LARGE');
      const identity = await readFileVersion(file, absPath, before, sourceVersion);
      const result = {
        ossKey: '',
        size: before.size,
        version: compatVersion ?? identity.version,
        mimeType:
          mimeType ??
          mimeOf((uploadExtHint ?? path.extname(absPath)).replace(/^\./, '').toLowerCase()),
      };
      if (canExport && !request && record.prepareOnly === true && record.metadataOnly === true &&
          (record.mediaStart !== undefined || record.playbackRange !== undefined)) {
        const preview = generation && record.playbackPreview && !videoCompat && result.mimeType === 'video/mp4'
          ? await mobileVideoPreview(record, {
            scope: JSON.stringify([activeOwnerScopeKey(), peer, generation.global, generation.device]), file, path: absPath,
            size: before.size, version: identity.version, sourceVersion,
          }) : undefined;
        if (generation && (generation.global !== remoteControlAccessGeneration() ||
            generation.device !== deviceAccessGeneration(peer) || !isControllerAccessAllowed(peer))) throw new Error('ACCESS_REVOKED');
        if (preview && (await readFileVersion(file, absPath, await file.stat(), sourceVersion)).version !== identity.version)
          throw new Error('FILE_PEER_CHANGED');
        const prepared = preview
          ? await readPreparedMedia(record, { ...result, size: preview.bytes.length, version: preview.version }, file, preview, absPath)
          : await readPreparedMedia(record, result, file, identity, absPath, sourceVersion);
        assertCurrent();
        if (agentNetMediaDestination() !== peer) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
        if (prepared) return preview ? { ...prepared, playbackPreview: preview.quality } : prepared;
      }
      if (record.metadataOnly === true || before.size > FILE_INLINE_MAX_BYTES) {
        log.debug(`media:fetch prepare → transfer size=${before.size} mime=${result.mimeType}`);
        return { ...result, transferRequired: true, ...(localFile && !videoCompat && before.size > FILE_INLINE_MAX_BYTES ? { supportsFileExport: true } : {}) };
      }
      const bytes = identity.bytes ?? Buffer.alloc(before.size);
      let offset = identity.bytes ? bytes.length : 0;
      while (offset < bytes.length) {
        const read = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!read.bytesRead) throw new Error('REMOTE_FILE_CHANGED');
        offset += read.bytesRead;
      }
      const after = await file.stat();
      if (!compatVersion && (await readFileVersion(file, absPath, after, sourceVersion)).version !== result.version)
        throw new Error('REMOTE_FILE_CHANGED');
      log.debug(`media:fetch prepare → inline size=${before.size} mime=${result.mimeType}`);
      return { ...result, inlineBase64: bytes.toString('base64') };
    } finally {
      await file.close();
    }
  };
  if (request && peer && generation) {
    const transportScope = agentNetMediaCacheScope();
    const owner = captureAgentNetMediaGuard(assertCurrent);
    const check = () => {
      owner();
      if (generation.global !== remoteControlAccessGeneration() || generation.device !== deviceAccessGeneration(peer)
        || !isControllerAccessAllowed(peer) || transportScope !== agentNetMediaCacheScope()) throw new Error('ACCESS_REVOKED');
    };
    const metadata = await prepareLocalFile();
    if (!metadata.supportsFileExport || metadata.version !== request.version) throw new Error('FILE_PEER_CHANGED');
    return { ...metadata, ...startMediaFileExport({
      peer, metadata, assertCurrent: check,
      onRevoke: cancel => onRemoteControlAccessChanged(scope => {
        if (scope === 'all' || scope.deviceId === peer) cancel();
      }),
      upload: (signal, onProgress) => {
        let read = 0, confirmed = 0;
        const report = () => onProgress(read ? Math.floor((read + confirmed) / 2) : confirmed);
        return uploadLocalFile(absPath, {
          assertCurrent: owner, signal, maxBytes: metadata.size, extHint: uploadExtHint,
          onSourceRead: bytes => { read = bytes; report(); },
          onProgress: bytes => { confirmed = bytes; report(); },
        });
      },
      verify: async () => {
        const current = await resolveAuthorizedMedia({ url });
        if (absPath !== current.absPath || (await prepareLocalFile()).version !== metadata.version)
          throw new Error('FILE_PEER_CHANGED');
      },
      discard: key => { void removeRemote(key, owner); },
    }) };
  }
  if (record.prepareOnly === true && record.thumbnail !== true) {
    return prepareLocalFile();
  }
  if (record.thumbnail === true && canThumbnailImage(absPath, mimeType)) {
    try {
      const inputStat = await stat(absPath);
      if (inputStat.size > 0 && inputStat.size <= THUMB_INPUT_MAX_BYTES) {
        const thumb = await withThumbnailRenderTimeout(
          thumbnailRenderer(absPath, mimeType ? { mimeType } : undefined),
          THUMB_RENDER_TIMEOUT_MS,
        );
        const inlineCap =
          maxBytes !== null ? Math.min(THUMB_INLINE_MAX_BYTES, maxBytes) : THUMB_INLINE_MAX_BYTES;
        if (thumb && thumb.byteLength > 0 && thumb.byteLength <= inlineCap) {
          log.debug(`media:fetch thumb ${url.slice(0, 40)} → inline ${thumb.byteLength}B`);
          return {
            ossKey: '',
            mimeType: 'image/webp',
            size: thumb.byteLength,
            inlineBase64: thumb.toString('base64'),
          };
        }
      }
    } catch (err) {
      log.warn('chat thumbnail render failed, fallback to full image', {
        error: err instanceof Error ? err.message : String(err),
        url: url.slice(0, 60),
      });
    }
    if (maxBytes !== null) {
      const fallbackStat = await stat(absPath);
      if (fallbackStat.size > maxBytes) {
        log.warn(
          `media:fetch rejected oversize fallback ${fallbackStat.size}B > ${maxBytes}B ${url.slice(0, 60)}`,
        );
        throw new Error(`资源超出取件大小上限(${fallbackStat.size} > ${maxBytes} 字节)`);
      }
    }
  }
  if (record.thumbnail === true && hasVideoCover(url)) {
    const cover = await ports.loadVideoCover(absPath).catch(() => null);
    assertCurrent();
    if (cover) {
      return { ossKey: '', mimeType: VIDEO_COVER_MIME, size: cover.byteLength, inlineBase64: cover.toString('base64') };
    }
  }
  if (record.prepareOnly === true) {
    return prepareLocalFile();
  }
  const transportScope = agentNetMediaCacheScope();
  const cacheKey =
    `${activeOwnerScopeKey()}\0` +
    (transportScope ? transportScope + '\0' : '') +
    (mediaScope ? `${mediaScope}:${url}` : url) +
    compatSuffix +
    reusableSuffix;

  const cacheable = url.startsWith('xdt-image://') || url.startsWith('cindy-media://') || streamReusable;
  const versioned = !cacheable && !/^(audio|video)\//.test(
    mimeType ?? mimeOf((uploadExtHint ?? path.extname(absPath)).replace(/^\./, '').toLowerCase()),
  );
  const readIdentity = async () => {
    const file = await open(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = await file.stat();
      if (!st.isFile()) throw new Error('REMOTE_FILE_NOT_REGULAR');
      return { stat: st, ...(await readFileVersion(file, absPath, st, sourceVersion)) };
    } finally {
      await file.close();
    }
  };
  const beforeUpload = versioned ? await readIdentity() : null;
  const st = beforeUpload?.stat ?? (cacheable ? await stat(absPath) : null);
  const cacheMtimeMs = compatVersion ? 0 : (st?.mtimeMs ?? 0);
  if (cacheable && st) {
    if (skipCache) {
      uploadCache.delete(cacheKey);
    } else {
      const hit = lookupUploadCache(cacheKey, st.size, cacheMtimeMs, Date.now());
      if (hit) {
        log.debug(`media:fetch cache hit ${url.slice(0, 40)} → ossKey=${hit.ossKey}`);
        return { ossKey: hit.ossKey, mimeType: hit.mimeType, size: hit.size };
      }
    }
  }

  if (sharedTask && !sharedTask.isCurrent()) throw new Error('[PERMISSION_DENIED] Shared task access revoked');
  assertCurrent();
  const runUpload = () =>
    withSharedTaskMedia(sharedTask?.author.sharedTaskId, () => uploadLocalFile(absPath, {
      assertCurrent,
      ...(maxBytes !== null ? { maxBytes } : {}),
      ...(mimeType ? { contentType: mimeType } : {}),
      ...(uploadExtHint ? { extHint: uploadExtHint } : {}),
    }));
  const uploaded =
    cacheable && st && !skipCache
      ? await inFlightUploads.run(`${activeOwnerScopeKey()}\0${cacheKey}\0${st.size}\0${cacheMtimeMs}`, runUpload)
      : await runUpload();
  if (cacheable && st) {
    rememberUpload(cacheKey, {
      ossKey: uploaded.key,
      mimeType: uploaded.contentType,
      size: uploaded.size,
      statSize: st.size,
      statMtimeMs: cacheMtimeMs,
      uploadedAt: Date.now(),
    });
  }
  log.debug(`media:fetch ${url.slice(0, 40)} → ossKey=${uploaded.key} size=${uploaded.size}`);
  const afterUpload = versioned ? await readIdentity().catch(() => null) : null;
  const version = beforeUpload && afterUpload && uploaded.size === beforeUpload.stat.size
    && beforeUpload.version === afterUpload.version
    ? beforeUpload.version : undefined;
  return { ossKey: uploaded.key, mimeType: uploaded.contentType, size: uploaded.size, ...(version ? { version } : {}) };
}

const __testing = {
  resolveLocalMedia,
  parsePathQuery,
  parsePathMediaConstraints,
  isInsideRealDir,
  parseSshMediaOrigin,
  uploadCache,
  UPLOAD_CACHE_TTL_MS,
  UPLOAD_CACHE_MAX,
  THUMB_INLINE_MAX_BYTES,
  THUMB_INPUT_MAX_BYTES,
  THUMB_RENDER_TIMEOUT_MS,
  setThumbnailRenderer(renderer: ChatThumbnailRenderer | null): void {
    thumbnailRenderer = renderer ?? renderChatThumbnailSharp;
  },
};
return { resolveAuthorizedMedia, fetchLocalMediaToOss, __testing };
}
