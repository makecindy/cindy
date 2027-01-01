import { INLINE_TEXT_PREVIEW_BYTES, localTextPages, openTextPages, isBinaryPreviewText } from './textPreviewPages';
import type { FilePeerVideoCompat } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { withDeviceRequestFailure } from '@/device-link/remoteAccessTargets';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { isLocalAgentNetMediaReceipt } from '@/device-link/agentNetLocalMediaReceipt';
import { inferAudioMimeType } from '@/device-link/localAudioMime';
import type { LocalMediaPlaybackStreamOptions } from '@/device-link/localMediaStream';
import { i18n } from '@/i18n';
import type {
  FileBrowserReadFileResult,
  MobileMakerTransport,
  RemoteTextFilePreviewResult,
} from '@/device-link/mobileMakerTransport';
import { releasePeerMedia } from '@/device-link/peerFileRegistry';
import { isPermanentPresignKeyError } from '@/session/fileBrowserExport';
import {
  effectiveRemoteMediaSshContext,
  remoteFileMediaUrl,
  type RemoteMediaFetchConstraints,
  type RemoteMediaSshContext,
} from '@/session/fileBrowserGallery';
import {
  canPreviewResolvedRemoteMedia,
  isResolvedRemoteMediaFresh,
  resolveMobileRemoteMedia,
  wrapPlaybackStream,
  type MobileRemoteMediaPresignResult,
  type MobileRemoteMediaResolverDeps,
  type MobileResolvedRemoteMedia,
} from '@/session/remoteMedia';

export interface RemoteAbsFileFetchDeps {
  stream?: boolean;
  latest?: boolean;
  mediaKind?: 'image' | 'video' | 'audio';
  videoCompat?: FilePeerVideoCompat;
  skipCache?: boolean;
  onProgress?: (loaded: number, total: number) => void;
  maker: Pick<MobileMakerTransport, 'fetchRemoteMedia'>;
  deviceId: string;
  openLink: (deviceId: string) => Promise<unknown>;
  presignGet: (ossKey: string) => Promise<MobileRemoteMediaPresignResult>;
  openLocalAudioStream?: MobileRemoteMediaResolverDeps['openLocalAudioStream'];
  deleteOssObject?: (key: string) => void;
  isCancelled?: () => boolean;
}

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 64;
const PENDING_UPLOAD_TTL_MS = 10 * 60 * 1000;
const PENDING_UPLOAD_MAX = 64;

interface CacheEntry {
  media: MobileResolvedRemoteMedia;
  cachedAt: number;
}

interface PendingUploadEntry {
  ossKey: string;
  mimeType: string;
  size: number;
  cachedAt: number;
}

const cache = new Map<string, CacheEntry>();
const pendingUploads = new Map<string, PendingUploadEntry>();

function lookupCache(key: string, now: number): MobileResolvedRemoteMedia | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (now - hit.cachedAt >= CACHE_TTL_MS || !isResolvedRemoteMediaFresh(hit.media, now)) {
    cache.delete(key);
    return null;
  }
  return hit.media;
}

function rememberFetch(key: string, media: MobileResolvedRemoteMedia, now: number): void {
  cache.delete(key);
  cache.set(key, { media, cachedAt: now });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function lookupPendingUpload(key: string, now: number): PendingUploadEntry | null {
  const hit = pendingUploads.get(key);
  if (!hit) return null;
  if (now - hit.cachedAt >= PENDING_UPLOAD_TTL_MS) {
    pendingUploads.delete(key);
    return null;
  }
  return hit;
}

function rememberPendingUpload(key: string, entry: PendingUploadEntry): void {
  pendingUploads.delete(key);
  pendingUploads.set(key, entry);
  while (pendingUploads.size > PENDING_UPLOAD_MAX) {
    const oldest = pendingUploads.keys().next().value;
    if (oldest === undefined) break;
    pendingUploads.delete(oldest);
  }
}

function releaseAbortedResolvedMedia(resolved: MobileResolvedRemoteMedia): void {
  if (resolved.closeUnusedStream) resolved.closeUnusedStream();
  else resolved.protectLocalFile?.()?.();
}

export async function fetchRemoteAbsFileToMedia(
  deps: RemoteAbsFileFetchDeps,
  absPath: string,
  ssh?: RemoteMediaSshContext | null,
): Promise<MobileResolvedRemoteMedia> {
  const eff = effectiveRemoteMediaSshContext(ssh);
  const sshKey = eff
    ? `${eff.sessionId}\u0000${eff.remoteHostId}\u0000${eff.workdir}`
    : '';
  const kind = deps.mediaKind ?? 'image';
  const compat = deps.videoCompat ?? '';
  const owner = getMobileAuthOwner();
  const ownerScope = `${owner.accountKey}\u0000${owner.generation}`;
  const key = `${ownerScope}\u0000${deps.deviceId}\u0000${absPath}\u0000${sshKey}\u0000${deps.stream === false ? 'file' : 'stream'}\u0000${kind}\u0000${compat}`;
  let forceSkipCache = deps.skipCache === true;
  if (deps.stream !== false && forceSkipCache) {
    cache.delete(key);
    pendingUploads.delete(key);
  }
  if (deps.stream !== false && !forceSkipCache) {
    const cached = lookupCache(key, Date.now());
    if (cached) return cached;
    const pending = lookupPendingUpload(key, Date.now());
    if (pending) {
      if (deps.isCancelled?.()) throw new Error(i18n.t('files.export.leftPage'));
      try {
        const signed = await deps.presignGet(pending.ossKey);
        const localReceipt = isLocalAgentNetMediaReceipt(signed);
        if (deps.isCancelled?.()) {
          if (localReceipt) signed.protectLocalFile?.()?.();
          throw new Error(i18n.t('files.export.leftPage'));
        }
        pendingUploads.delete(key);
        if (kind === 'audio' && localReceipt && signed.getUrl.startsWith('file://')) {
          const mimeType = inferAudioMimeType(pending.mimeType, absPath);
          const openStream = deps.openLocalAudioStream
            ?? ((streamOptions: LocalMediaPlaybackStreamOptions) =>
              import('@/device-link/localMediaStream').then((m) => m.openLocalMediaPlaybackStream(streamOptions)));
          const playback = await openStream({
            uri: signed.getUrl,
            mimeType,
            size: pending.size,
            protectLocalFile: signed.protectLocalFile,
          });
          if (!playback) throw new Error('LOCAL_AUDIO_STREAM_UNAVAILABLE');
          if (deps.isCancelled?.()) {
            void playback.close();
            throw new Error(i18n.t('files.export.leftPage'));
          }
          return wrapPlaybackStream(playback, {
            ossKey: pending.ossKey,
            size: playback.size,
            mimeType,
          });
        }
        const resolved: MobileResolvedRemoteMedia = {
          url: signed.getUrl,
          ...(localReceipt ? { protectLocalFile: signed.protectLocalFile } : {}),
          ossKey: pending.ossKey,
          mimeType: pending.mimeType,
          size: pending.size,
          expiresAt: signed.expiresAt,
          previewable: canPreviewResolvedRemoteMedia(kind, pending.mimeType),
        };
        if (!localReceipt) rememberFetch(key, resolved, Date.now());
        return resolved;
      } catch (error) {
        if (deps.isCancelled?.()) throw new Error(i18n.t('files.export.leftPage'));
        if (!isPermanentPresignKeyError(error)) throw error;
        pendingUploads.delete(key);
        forceSkipCache = true;
      }
    }
  }
  const abort = deps.isCancelled ? new AbortController() : null;
  const check = () => {
    if (deps.isCancelled?.()) abort?.abort();
  };
  const assertActive = () => {
    check();
    if (abort?.signal.aborted) throw new Error(i18n.t('files.export.leftPage'));
  };
  const timer = abort ? setInterval(check, 100) : null;
  let exporting = false;
  let unclaimedKey: string | undefined;
  try {
    const fetchRemoteMedia: RemoteAbsFileFetchDeps['maker']['fetchRemoteMedia'] = async (url, opts) => {
      if (deps.stream !== false && !forceSkipCache) {
        const cachedUpload = lookupPendingUpload(key, Date.now());
        if (cachedUpload) {
          return {
            ossKey: cachedUpload.ossKey,
            mimeType: cachedUpload.mimeType,
            size: cachedUpload.size,
          };
        }
      }
      const result = await deps.maker.fetchRemoteMedia(url, opts);
      if (deps.stream !== false && result.ossKey) {
        rememberPendingUpload(key, {
          ossKey: result.ossKey,
          mimeType: result.mimeType,
          size: result.size,
          cachedAt: Date.now(),
        });
      }
      return result;
    };
    const presignGet: RemoteAbsFileFetchDeps['presignGet'] = async (ossKey) => {
      try {
        const signed = await deps.presignGet(ossKey);
        pendingUploads.delete(key);
        return signed;
      } catch (error) {
        if (deps.stream !== false && isPermanentPresignKeyError(error)) {
          pendingUploads.delete(key);
        }
        throw error;
      }
    };
    const fetchOpts = {
      ...(deps.stream === false && !eff && !deps.videoCompat ? {
        onFileExportStart: () => { exporting = true; },
        onOssKey: (value: string) => { if (exporting) unclaimedKey = value; },
      } : {}),
      beforeFetch: () => deps.openLink(deps.deviceId),
      ...(deps.deleteOssObject ? { discardBackgroundOssKey: deps.deleteOssObject } : {}),
      ...(deps.stream === false ? { stream: false } : { reusable: true }),
      ...(deps.latest ? { latest: true } : {}),
      ...(deps.videoCompat ? { videoCompat: deps.videoCompat } : {}),
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      ...(forceSkipCache ? { skipCache: true } : {}),
      ...(abort ? { signal: abort.signal } : {}),
    };
    const resolved = await withTransientRemoteRetry(async () => {
      assertActive();
      return withDeviceRequestFailure(deps.deviceId, () => resolveMobileRemoteMedia(
        { kind, url: remoteFileMediaUrl(absPath, undefined, ssh) },
        {
          fetchRemoteMedia,
          presignGet,
          ...(deps.openLocalAudioStream ? { openLocalAudioStream: deps.openLocalAudioStream } : {}),
        },
        fetchOpts,
      )).catch((error: unknown) => {
        if (!exporting) throw error;
        return { error };
      });
    });
    if ('error' in resolved) throw resolved.error;
    if (exporting && !isMobileAuthOwnerCurrent(owner)) {
      releaseAbortedResolvedMedia(resolved);
      throw new Error('FILE_PEER_CANCELLED');
    }
    if (deps.stream === false && resolved.ossKey && resolved.url.startsWith('file://')) {
      unclaimedKey = undefined;
      deps.deleteOssObject?.(resolved.ossKey);
    }
    check();
    if (abort?.signal.aborted) {
      releaseAbortedResolvedMedia(resolved);
      throw new Error(i18n.t('files.export.leftPage'));
    }
    unclaimedKey = undefined;
    if (deps.stream !== false && !resolved.protectLocalFile) rememberFetch(key, resolved, Date.now());
    return resolved;
  } finally {
    if (timer) clearInterval(timer);
    if (unclaimedKey && isMobileAuthOwnerCurrent(owner)) deps.deleteOssObject?.(unclaimedKey);
  }
}

export async function fetchRemoteAbsFileToUrl(
  deps: RemoteAbsFileFetchDeps,
  absPath: string,
  ssh?: RemoteMediaSshContext | null,
): Promise<string> {
  const resolved = await fetchRemoteAbsFileToMedia(deps, absPath, ssh);
  return resolved.url;
}

export async function fetchRemoteAbsFileOnce(
  deps: RemoteAbsFileFetchDeps,
  absPath: string,
  ssh?: RemoteMediaSshContext | null,
  onOssKey?: (ossKey: string) => void,
  constraints?: RemoteMediaFetchConstraints | null,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<MobileResolvedRemoteMedia> {
  return withTransientRemoteRetry(async () => {
    const assertActive = () => { if (signal?.aborted) throw new Error('PREVIEW_CANCELLED'); };
    assertActive();
    await deps.openLink(deps.deviceId);
    assertActive();
    return withDeviceRequestFailure(deps.deviceId, () => resolveMobileRemoteMedia(
      { kind: 'file', url: remoteFileMediaUrl(absPath, undefined, ssh, constraints) },
      { fetchRemoteMedia: deps.maker.fetchRemoteMedia, presignGet: deps.presignGet },
      {
        onOssKey, signal, stream: false,
        ...(deps.skipCache === false ? { revalidate: true } : { skipCache: true }),
        ...(onProgress ? { onProgress } : {}),
      },
    ));
  });
}

export function adaptTextFilePreviewResult(
  absPath: string,
  res: RemoteTextFilePreviewResult,
): FileBrowserReadFileResult {
  if (res.success && typeof res.data === 'string') {
    return {
      ok: true,
      data: { relPath: absPath, content: res.data, size: res.size, mtimeMs: 0,
        ...(res[localTextPages] ? { [localTextPages]: res[localTextPages] } : {}),
      },
    };
  }
  if (res.reason === 'oversize') {
    return {
      ok: false,
      code: 'OVERSIZE',
      stat: { relPath: absPath, type: 'file', size: res.size, mtimeMs: 0 },
    };
  }
  const message = res.reason === 'not_found'
    ? i18n.t('composer.attachments.fileNotFound')
    : res.reason === 'forbidden'
      ? i18n.t('composer.attachments.pathNotReadable')
      : res.error ?? i18n.t('composer.attachments.readFailed');
  return { ok: false, code: 'READ_FAILED', message };
}

export async function readRemoteTextFilePreview(
  deps: RemoteAbsFileFetchDeps & {
    readPreview: (path: string) => Promise<RemoteTextFilePreviewResult>;
    isCurrent: () => boolean;
  },
  path: string,
  signal?: AbortSignal,
  ssh?: RemoteMediaSshContext | null,
): Promise<RemoteTextFilePreviewResult> {
  const assertActive = () => {
    if (signal?.aborted || !deps.isCurrent()) throw new Error('PREVIEW_CANCELLED');
  };
  assertActive();
  const effSsh = effectiveRemoteMediaSshContext(ssh);
  let preview: RemoteTextFilePreviewResult | undefined;
  if (!effSsh) {
    try {
      preview = await deps.readPreview(path);
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'PAYLOAD_TOO_LARGE') throw error;
    }
    assertActive();
    if (preview && (preview.success ? !preview.transferRequired : preview.reason !== 'oversize')) return preview;
  }
  const expectedSize = preview?.size;
  const uploaded = new Set<string>();
  let localUri: string | undefined;
  try {
    let media: MobileResolvedRemoteMedia;
    try {
      media = await resolveMobileRemoteMedia(
        { kind: 'file', url: remoteFileMediaUrl(path, undefined, effSsh, expectedSize ? { maxBytes: expectedSize } : undefined) },
        { fetchRemoteMedia: deps.maker.fetchRemoteMedia, presignGet: deps.presignGet },
        { signal, stream: false, revalidate: true, beforeFetch: async () => {
          assertActive();
          await deps.openLink(deps.deviceId);
          assertActive();
        }, onOssKey: (key) => uploaded.add(key) },
      );
    } catch (error) {
      if (effSsh) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/\[MEDIA_SOURCE_MISSING\]|ENOENT|NOT_FOUND/i.test(msg)) {
          return { success: false, reason: 'not_found', size: 0 };
        }
        if (/超出取件大小上限|REMOTE_FILE_TOO_LARGE|FILE_TOO_LARGE/i.test(msg)) {
          return { success: false, reason: 'oversize', size: expectedSize ?? 0 };
        }
        if (/\[PERMISSION_DENIED\]|\bFORBIDDEN\b/i.test(msg)) {
          return { success: false, reason: 'forbidden', size: 0 };
        }
      }
      throw error;
    }
    if (media.url.startsWith('file://')) localUri = media.url;
    assertActive();
    if (!Number.isSafeInteger(media.size) || media.size < 0) throw new Error('PREVIEW_CHANGED');
    if (expectedSize !== undefined && media.size !== expectedSize) throw new Error('PREVIEW_CHANGED');
    if (media.inlineBase64 !== undefined) {
      const bytes = Uint8Array.from(atob(media.inlineBase64), (c) => c.charCodeAt(0));
      if (bytes.byteLength !== media.size) throw new Error('PREVIEW_CHANGED');
      const data = new TextDecoder('utf-8').decode(bytes);
      assertActive();
      return { success: true, data, size: media.size };
    }
    const { withDownloadedRemoteMediaFile } = await import('./remoteMediaDiskCacheExpo');
    localUri = undefined;
    const result = await withDownloadedRemoteMediaFile<RemoteTextFilePreviewResult>(media.url, media.mimeType, undefined, async (file) => {
      assertActive();
      if (file.size !== media.size) throw new Error('PREVIEW_CHANGED');
      if (file.size > INLINE_TEXT_PREVIEW_BYTES) {
        const pages = await openTextPages(file);
        assertActive();
        if (isBinaryPreviewText(pages.first)) return { success: false, reason: 'read_failed', size: file.size };
        return { success: true, data: pages.first, size: file.size, ...(signal ? { [localTextPages]: pages } : {}) };
      }
      const data = await file.text();
      assertActive();
      return { success: true, data, size: media.size };
    }, signal, undefined, { allowEmpty: true, expectedBytes: media.size, retainUntil: value => value[localTextPages] ? signal : undefined });
    assertActive();
    if (!result) throw new Error('PREVIEW_READ_FAILED');
    return result;
  } finally {
    if (localUri) releasePeerMedia(localUri);
    for (const key of uploaded) deps.deleteOssObject?.(key);
  }
}
