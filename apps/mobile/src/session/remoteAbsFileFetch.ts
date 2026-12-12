import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { i18n } from '@/i18n';
import type {
  FileBrowserReadFileResult,
  MobileMakerTransport,
  RemoteTextFilePreviewResult,
} from '@/device-link/mobileMakerTransport';
import { releasePeerMedia } from '@/device-link/peerFileRegistry';
import {
  effectiveRemoteMediaSshContext,
  remoteFileMediaUrl,
  type RemoteMediaFetchConstraints,
  type RemoteMediaSshContext,
} from '@/session/fileBrowserGallery';
import {
  isResolvedRemoteMediaFresh,
  resolveMobileRemoteMedia,
  type MobileRemoteMediaPresignResult,
  type MobileResolvedRemoteMedia,
} from '@/session/remoteMedia';

export interface RemoteAbsFileFetchDeps {
  stream?: boolean;
  maker: Pick<MobileMakerTransport, 'fetchRemoteMedia'>;
  deviceId: string;
  openLink: (deviceId: string) => Promise<unknown>;
  presignGet: (ossKey: string) => Promise<MobileRemoteMediaPresignResult>;
  deleteOssObject?: (key: string) => void;
  isCancelled?: () => boolean;
}

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 64;

interface CacheEntry {
  media: MobileResolvedRemoteMedia;
  cachedAt: number;
}

const cache = new Map<string, CacheEntry>();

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

export async function fetchRemoteAbsFileToUrl(
  deps: RemoteAbsFileFetchDeps,
  absPath: string,
  ssh?: RemoteMediaSshContext | null,
): Promise<string> {
  const eff = effectiveRemoteMediaSshContext(ssh);
  const sshKey = eff
    ? `${eff.sessionId}\u0000${eff.remoteHostId}\u0000${eff.workdir}`
    : '';
  const key = `${deps.deviceId}\u0000${absPath}\u0000${sshKey}\u0000${deps.stream === false ? 'file' : 'stream'}`;
  const cached = deps.stream === false ? null : lookupCache(key, Date.now());
  if (cached) return cached.url;
  const abort = deps.isCancelled ? new AbortController() : null;
  const check = () => {
    if (deps.isCancelled?.()) abort?.abort();
  };
  const assertActive = () => {
    check();
    if (abort?.signal.aborted) throw new Error(i18n.t('files.export.leftPage'));
  };
  const timer = abort ? setInterval(check, 100) : null;
  try {
    const fetchOpts = {
      beforeFetch: () => deps.openLink(deps.deviceId),
      ...(deps.deleteOssObject ? { discardBackgroundOssKey: deps.deleteOssObject } : {}),
      ...(deps.stream === false ? { stream: false } : {}),
      ...(abort ? { signal: abort.signal } : {}),
    };
    const resolved = await withTransientRemoteRetry(async () => {
      assertActive();
      return resolveMobileRemoteMedia(
        { kind: 'image', url: remoteFileMediaUrl(absPath, undefined, ssh) },
        { fetchRemoteMedia: deps.maker.fetchRemoteMedia, presignGet: deps.presignGet },
        Object.keys(fetchOpts).length ? fetchOpts : undefined,
      );
    });
    if (resolved.ossKey && resolved.url.startsWith('file://')) {
      deps.deleteOssObject?.(resolved.ossKey);
    }
    if (deps.stream !== false) rememberFetch(key, resolved, Date.now());
    assertActive();
    return resolved.url;
  } finally {
    if (timer) clearInterval(timer);
  }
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
    return resolveMobileRemoteMedia(
      { kind: 'image', url: remoteFileMediaUrl(absPath, undefined, ssh, constraints) },
      { fetchRemoteMedia: deps.maker.fetchRemoteMedia, presignGet: deps.presignGet },
      { onOssKey, signal, stream: false, skipCache: true, ...(onProgress ? { onProgress } : {}) },
    );
  });
}

export function adaptTextFilePreviewResult(
  absPath: string,
  res: RemoteTextFilePreviewResult,
): FileBrowserReadFileResult {
  if (res.success && typeof res.data === 'string') {
    return {
      ok: true,
      data: { relPath: absPath, content: res.data, size: res.size, mtimeMs: 0 },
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
  signal: AbortSignal = new AbortController().signal,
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
    if (preview && (!preview.success || !preview.transferRequired)) return preview;
  }
  const maxBytes = 10 * 1024 * 1024;
  const uploaded = new Set<string>();
  let localUri: string | undefined;
  try {
    let media: MobileResolvedRemoteMedia;
    try {
      media = await resolveMobileRemoteMedia(
        { kind: 'image', url: remoteFileMediaUrl(path, undefined, effSsh, { maxBytes }) },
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
          return { success: false, reason: 'not_found', size: 0, limitMb: 10 };
        }
        if (/超出取件大小上限|REMOTE_FILE_TOO_LARGE|FILE_TOO_LARGE/i.test(msg)) {
          return { success: false, reason: 'oversize', size: maxBytes + 1, limitMb: 10 };
        }
        if (/\[PERMISSION_DENIED\]|\bFORBIDDEN\b/i.test(msg)) {
          return { success: false, reason: 'forbidden', size: 0, limitMb: 10 };
        }
      }
      throw error;
    }
    if (media.url.startsWith('file://')) localUri = media.url;
    assertActive();
    if (!Number.isSafeInteger(media.size) || media.size < 0) throw new Error('PREVIEW_CHANGED');
    if (media.size > maxBytes) return { success: false, reason: 'oversize', size: media.size, limitMb: 10 };
    if (media.inlineBase64 !== undefined) {
      const bytes = Uint8Array.from(atob(media.inlineBase64), (c) => c.charCodeAt(0));
      if (bytes.byteLength !== media.size) throw new Error('PREVIEW_CHANGED');
      const data = new TextDecoder('utf-8').decode(bytes);
      assertActive();
      return { success: true, data, size: media.size, limitMb: 10 };
    }
    const { withDownloadedRemoteMediaFile } = await import('./remoteMediaDiskCacheExpo');
    const result = await withDownloadedRemoteMediaFile(media.url, media.mimeType, maxBytes, async (file) => {
      assertActive();
      if (file.size !== media.size) throw new Error('PREVIEW_CHANGED');
      const data = await file.text();
      assertActive();
      return { success: true, data, size: media.size, limitMb: 10 };
    }, signal);
    assertActive();
    if (!result) throw new Error('PREVIEW_READ_FAILED');
    return result;
  } finally {
    if (localUri) releasePeerMedia(localUri);
    for (const key of uploaded) deps.deleteOssObject?.(key);
  }
}
