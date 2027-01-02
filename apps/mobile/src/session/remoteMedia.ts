import type { MessageImageOpen } from './messageImageOpen';
import { validFileVersion, type FilePeerPreview, type FilePeerVideoCompat } from "@cindy/device-link";
import { peerMediaUri, peerMediaExpiry, peerMediaPlayback, protectPeerMedia, releasePeerMedia } from "@/device-link/peerFileRegistry";
import { isLocalAgentNetMediaReceipt } from '@/device-link/agentNetLocalMediaReceipt';
import { inferAudioMimeType } from '@/device-link/localAudioMime';
import type { LocalMediaPlaybackStreamOptions } from '@/device-link/localMediaStream';
import type { NativeMediaStream } from '@cindy/agent-net/portable';
import type { NormalizedToolMedia } from "@/session/messageNormalize";
import type { RemoteMediaDiskCache } from "./remoteMediaDiskCache";
import { isCanonicalBase64 } from "@cindy/maker-shared";
import {
  isPayloadDesktopLocalMediaUrl,
  isPayloadDirectPreviewableUrl,
} from "@cindy/maker-shared/payload-summary";
import { i18n } from "@/i18n";
import { errorText } from "@/debug/fileDiagnostics";
import { mobileDebugLog } from "@/debug/mobileDebugLog";

const EXPIRY_SAFETY_WINDOW_MS = 60 * 1000;

export function mediaLoadFailureKey(
  error: unknown,
  surface: 'thumbnail' | 'lightbox' = 'lightbox',
): 'message.lightbox.sourceMissing' | 'message.lightbox.deviceOffline' | 'message.lightbox.agentNetUnavailable'
  | 'message.lightbox.checkAgentNet' | 'message.lightbox.loadFailed' {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (code === 'MEDIA_SOURCE_MISSING' || message.includes('[MEDIA_SOURCE_MISSING]')) return 'message.lightbox.sourceMissing';
  if (code === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE' || /\bAGENT_NET_MEDIA_PEER_UNAVAILABLE\b/.test(message)) {
    return surface === 'thumbnail' ? 'message.lightbox.checkAgentNet' : 'message.lightbox.agentNetUnavailable';
  }
  const offlineCodes = ['NOT_CONNECTED', 'DEVICE_LINK_NOT_CONNECTED', 'DEVICE_OFFLINE', 'PEER_OFFLINE'];
  if ((typeof code === 'string' && offlineCodes.includes(code))
    || /\b(?:NOT_CONNECTED|DEVICE_LINK_NOT_CONNECTED|DEVICE_OFFLINE|PEER_OFFLINE)\b/.test(message)) return 'message.lightbox.deviceOffline';
  return 'message.lightbox.loadFailed';
}

export interface MobileRemoteMediaFetchResult {
  playbackPreview?: 'mobile' | 'compact';
  version?: string;
  cacheDownload?: (
    downloadUrl: string,
    onProgress?: (loaded: number, total: number) => void,
  ) => Promise<MobileRemoteMediaFetchResult | null>;
  ossKey: string;
  mimeType: string;
  size: number;
  inlineBase64?: string;
  preview?: boolean;
}

export interface MobileRemoteMediaPresignResult {
  getUrl: string;
  expiresAt: string;
  isAvailable?(): boolean;
  protectLocalFile?(): () => void;
}

export interface MobileResolvedRemoteMedia {
  cachedOriginalFallback?: boolean;
  playbackPreview?: 'mobile' | 'compact';
  isAvailable?(): boolean;
  closeUnusedStream?(): void;
  takeStream?(): MobileResolvedRemoteMedia;
  protectLocalFile?(): () => void;
  url: string;
  ossKey: string;
  mimeType: string;
  size: number;
  expiresAt: string;
  previewable: boolean;
  sourceVersion?: string;
  inlineBase64?: string;
  preview?: boolean;
}

export interface MobileRemoteMediaFetchOptions {
  videoUploadRequested?: () => boolean;
  metadataOnly?: boolean;
  yieldsToReads?: boolean;
  onFileTrace?: (trace: number) => void;
  playback?: boolean;
  adaptivePlayback?: boolean | 'stalled';
  originalImage?: boolean;
  originalCacheMiss?: boolean;
  revalidate?: boolean;
  latest?: boolean;
  beforeFetch?: () => Promise<unknown>;
  onFileExportStart?: () => void;
  retainBackground?: (result: MobileRemoteMediaFetchResult, isCurrent?: () => boolean) => Promise<void>;
  onProgress?: (loaded: number, total: number) => void;
  stream?: boolean;
  reusable?: boolean;
  skipCache?: boolean;
  thumbnail?: boolean;
  preview?: FilePeerPreview;
  videoCompat?: FilePeerVideoCompat;
  signal?: AbortSignal;
  onDiscardOssKey?: (ossKey: string) => void;
}

export interface MobileRemoteMediaResolverDeps {
  findLocalImage?(url: string): Promise<{ uri: string; mimeType: string; size: number } | null>;
  openLocalAudioStream?(options: LocalMediaPlaybackStreamOptions): Promise<NativeMediaStream | null>;
  retainLocalVideo?(media: MobileResolvedRemoteMedia): Promise<MobileResolvedRemoteMedia>;
  retainLocalImage?(media: MobileResolvedRemoteMedia): Promise<MobileResolvedRemoteMedia>;
  retainLocalPreview?(media: MobileResolvedRemoteMedia): Promise<MobileResolvedRemoteMedia>;
  fetchRemoteMedia(
    url: string,
    opts?: MobileRemoteMediaFetchOptions,
  ): Promise<MobileRemoteMediaFetchResult>;
  presignGet(ossKey: string): Promise<MobileRemoteMediaPresignResult>;
}

export interface MobileRemoteMediaResolveOptions {
  adaptivePlayback?: boolean | 'stalled';
  revalidate?: boolean;
  latest?: boolean;
  yieldsToReads?: boolean;
  beforeFetch?: () => Promise<unknown>;
  onFileExportStart?: () => void;
  discardBackgroundOssKey?: (key: string) => void;
  onProgress?: (loaded: number, total: number) => void;
  onDownloadProgress?: (loaded: number, total: number) => void;
  stream?: boolean;
  reusable?: boolean;
  signal?: AbortSignal;
  skipCache?: boolean;
  thumbnail?: boolean;
  preview?: FilePeerPreview;
  videoCompat?: FilePeerVideoCompat;
  onOssKey?: (ossKey: string) => void;
}

export const REMOTE_MEDIA_NEVER_EXPIRES = "9999-12-31T00:00:00.000Z";

export type ResolveRemoteMediaFn = (
  media: Pick<NormalizedToolMedia, "url" | "previewable"> & {
    kind: NormalizedToolMedia["kind"] | "file";
    adaptivePlayback?: boolean | 'stalled';
    thumbnail?: boolean;
    videoCompat?: FilePeerVideoCompat;
  },
  opts?: {
    onQueued?(promote: () => void): void;
    front?: boolean;
    prefetch?: boolean;
    signal?: AbortSignal;
    forceRefresh?: boolean;
    cachedOnly?: boolean;
    imageOpen?: MessageImageOpen;
    onProgress?(loaded: number, total: number): void;
  },
) => Promise<MobileResolvedRemoteMedia>;

export function isDesktopLocalMediaUrl(url: unknown): url is string {
  return isPayloadDesktopLocalMediaUrl(url);
}

export function isDirectPreviewableMediaUrl(url: unknown): url is string {
  return (
    isPayloadDirectPreviewableUrl(url)
    || (typeof url === "string" && (url.startsWith("data:audio/") || url.startsWith("data:video/")))
  );
}

export function canPreviewResolvedRemoteMedia(
  kind: NormalizedToolMedia["kind"] | "file",
  mimeType: string,
): boolean {
  if (kind === "image") return mimeType.startsWith("image/");
  if (kind === "video") return mimeType.startsWith("video/");
  if (kind === "audio") return mimeType.startsWith("audio/");
  return false;
}

export function localCopyResolvedMedia(
  resolved: MobileResolvedRemoteMedia,
  hit: { uri: string; mimeType: string; size: number } | null | undefined,
): MobileResolvedRemoteMedia | null {
  if (!hit || !hit.uri || !hit.mimeType.startsWith("image/")) return null;
  return {
    url: hit.uri,
    ossKey: resolved.ossKey,
    mimeType: hit.mimeType,
    size: hit.size,
    expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
    previewable: true,
    ...(resolved.preview ? { preview: true } : {}),
  };
}

export async function cacheInlineRemoteMedia(
  kind: NormalizedToolMedia["kind"] | "file",
  resolved: MobileResolvedRemoteMedia,
  diskCache: Pick<RemoteMediaDiskCache, "storeBytes" | "lookup">,
  diskSource: string,
): Promise<MobileResolvedRemoteMedia> {
  const { inlineBase64, url, mimeType, size, expiresAt, previewable } = resolved;
  if (!inlineBase64 || kind === "audio") return resolved;

  await diskCache.storeBytes(diskSource, inlineBase64, mimeType).catch(() => undefined);
  const hit = await diskCache.lookup(diskSource).catch(() => null);
  return {
    url: hit?.uri ?? url,
    ossKey: "",
    mimeType,
    size: hit?.size ?? size,
    expiresAt,
    previewable,
  };
}

export function isResolvedRemoteMediaFresh(
  media: Pick<MobileResolvedRemoteMedia, "expiresAt" | "isAvailable">,
  now = Date.now(),
): boolean {
  const expiresAt = Date.parse(media.expiresAt);
  return (
    media.isAvailable?.() !== false && Number.isFinite(expiresAt) && expiresAt - now > EXPIRY_SAFETY_WINDOW_MS
  );
}

export function wrapPlaybackStream(
  playback: Pick<NativeMediaStream, 'url' | 'isOpen' | 'close' | 'retain'>,
  fields: Pick<MobileResolvedRemoteMedia, 'ossKey' | 'size' | 'mimeType' | 'playbackPreview' | 'sourceVersion'>,
): MobileResolvedRemoteMedia {
  let consumers = 0;
  let closed = false;
  const closeIfIdle = () => {
    if (consumers || closed) return;
    closed = true;
    void playback.close();
  };
  const source: MobileResolvedRemoteMedia = {
    ...(fields.playbackPreview ? { playbackPreview: fields.playbackPreview } : {}),
    url: playback.url,
    ossKey: fields.ossKey,
    size: fields.size,
    mimeType: fields.mimeType,
    previewable: true,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    ...(fields.sourceVersion ? { sourceVersion: fields.sourceVersion } : {}),
    isAvailable: () => !closed && playback.isOpen(),
    closeUnusedStream: closeIfIdle,
    protectLocalFile: () => {
      const releaseIdleProtection = playback.retain?.();
      consumers++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releaseIdleProtection?.();
        consumers--;
        closeIfIdle();
      };
    },
    takeStream: () => {
      consumers++;
      let pending = true;
      const finish = () => {
        if (!pending) return;
        pending = false;
        consumers--;
        closeIfIdle();
      };
      return {
        ...source,
        closeUnusedStream: finish,
        protectLocalFile: () => {
          try { return source.protectLocalFile!(); }
          finally { finish(); }
        },
      };
    },
  };
  return source;
}

export async function resolveMobileRemoteMedia(
  media: { kind: NormalizedToolMedia["kind"] | "file"; url: string },
  deps: MobileRemoteMediaResolverDeps,
  opts?: MobileRemoteMediaResolveOptions,
): Promise<MobileResolvedRemoteMedia> {
  const retainCopy = media.kind === 'video'
    ? deps.retainLocalVideo
    : media.kind === 'image'
      ? (opts?.thumbnail ? deps.retainLocalPreview : deps.retainLocalImage)
      : undefined;
  const stream = retainCopy ? false : opts?.stream;
  const retain = async (resolved: MobileResolvedRemoteMedia, fallback?: MobileResolvedRemoteMedia) => {
    if (!retainCopy) return resolved;
    try { return await retainCopy(resolved); }
    catch (error) {
      if (media.kind !== 'image') throw error;
      if (fallback) return fallback;
      return resolveMobileRemoteMedia(
        media,
        { ...deps, retainLocalImage: undefined, retainLocalPreview: undefined },
        { ...opts, stream: true },
      );
    }
    finally { releasePeerMedia(resolved.url); }
  };
  if (media.kind === 'image' && !opts?.skipCache) {
    const local = await (deps.findLocalImage
      ? deps.findLocalImage(media.url)
      : import('./sentAttachmentThumbStore').then((store) => store.resolveSentAttachmentThumb(media.url)))
      .catch(() => null);
    if (local) return {
      url: local.uri, mimeType: local.mimeType, size: local.size,
      ossKey: '', expiresAt: REMOTE_MEDIA_NEVER_EXPIRES, previewable: true,
    };
  }
  if (!isDesktopLocalMediaUrl(media.url)) {
    throw new Error(i18n.t("composer.attachments.notFetchableMedia"));
  }
  const fetchOpts = {
    ...(media.kind === 'image' && retainCopy && !opts?.thumbnail && !opts?.preview ? { originalImage: true } : {}),
    ...(media.kind === 'video' && opts?.stream !== false ? { playback: true, ...(opts?.adaptivePlayback ? { adaptivePlayback: opts.adaptivePlayback } : {}) } : {}),
    ...(opts?.revalidate || media.kind === 'video' ? { revalidate: true } : {}),
    ...(opts?.latest ? { latest: true } : {}),
    ...(opts?.yieldsToReads ? { yieldsToReads: true } : {}),
    ...(opts?.onFileExportStart ? { onFileExportStart: opts.onFileExportStart } : {}),
    ...(opts?.beforeFetch ? { beforeFetch: opts.beforeFetch } : {}),
    ...(stream === false && !opts?.thumbnail && !opts?.preview ? { retainBackground: async (result: MobileRemoteMediaFetchResult, isCurrent?: () => boolean) => {
      if (!result.ossKey || isCurrent?.() === false) return;
      try {
        const signed = await deps.presignGet(result.ossKey);
        const copy = await result.cacheDownload?.(signed.getUrl);
        const uri = copy && peerMediaUri(copy);
        if (uri) releasePeerMedia(uri);
      } finally { if (isCurrent?.() !== false) opts?.discardBackgroundOssKey?.(result.ossKey); }
    } } : {}),
    ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
    ...(stream !== undefined ? { stream } : {}),
    ...(opts?.reusable ? { reusable: true } : {}),
    ...(opts?.onOssKey ? { onDiscardOssKey: opts.onOssKey } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.skipCache ? { skipCache: true } : {}),
    ...(opts?.thumbnail ? { thumbnail: true } : {}),
    ...(opts?.preview ? { preview: opts.preview } : {}),
    ...(opts?.videoCompat ? { videoCompat: opts.videoCompat } : {}),
  };
  const fetched = await deps.fetchRemoteMedia(
    media.url,
    Object.keys(fetchOpts).length > 0 ? fetchOpts : undefined,
  );
  const serveLocalAudio = async (
    candidate: MobileResolvedRemoteMedia,
    options: {
      protectLocalFile?: () => (() => void) | null | undefined;
      isPeerMedia?: boolean;
      fallback?: MobileResolvedRemoteMedia;
    },
  ): Promise<MobileResolvedRemoteMedia> => {
    const mimeType = inferAudioMimeType(candidate.mimeType, media.url);
    const openStream = deps.openLocalAudioStream
      ?? ((streamOptions: LocalMediaPlaybackStreamOptions) =>
        import('@/device-link/localMediaStream').then((m) => m.openLocalMediaPlaybackStream(streamOptions)));
    let streamHandle: NativeMediaStream | null;
    try {
      streamHandle = await openStream({
        uri: candidate.url,
        mimeType,
        size: candidate.size,
        signal: opts?.signal,
        protectLocalFile: options.protectLocalFile,
      });
    } catch (error) {
      if (options.isPeerMedia) releasePeerMedia(candidate.url);
      if (options.fallback && !opts?.signal?.aborted) return options.fallback;
      throw error;
    }
    if (!streamHandle) {
      if (options.isPeerMedia) releasePeerMedia(candidate.url);
      if (options.fallback) return options.fallback;
      throw new Error('LOCAL_AUDIO_STREAM_UNAVAILABLE');
    }
    return wrapPlaybackStream(streamHandle, {
      ossKey: candidate.ossKey,
      size: streamHandle.size,
      mimeType,
      ...(candidate.sourceVersion ? { sourceVersion: candidate.sourceVersion } : {}),
    });
  };
  const playback = peerMediaPlayback(fetched);
  if (playback) {
    return wrapPlaybackStream(playback, {
      ...(fetched.playbackPreview ? { playbackPreview: fetched.playbackPreview } : {}),
      ossKey: '',
      size: fetched.size,
      mimeType: fetched.mimeType,
    });
  }
  const sourceVersion = media.kind === 'image' && validFileVersion(fetched.version)
    ? fetched.version
    : undefined;
  const local = peerMediaUri(fetched);
  if (local) {
    const candidate: MobileResolvedRemoteMedia = {
      url: local,
      ossKey: "",
      size: fetched.size,
      mimeType: fetched.mimeType,
      expiresAt: peerMediaExpiry(fetched)!,
      previewable: canPreviewResolvedRemoteMedia(media.kind, fetched.mimeType),
      ...(sourceVersion ? { sourceVersion } : {}),
      ...(fetched.preview ? { preview: true } : {}),
    };
    if (media.kind === 'audio' && local.startsWith('file://')) {
      return serveLocalAudio(candidate, {
        protectLocalFile: () => protectPeerMedia(local, true),
        isPeerMedia: true,
      });
    }
    return retain(candidate);
  }
  if (isValidInlineResult(fetched)) {
    return {
      url: `data:${fetched.mimeType};base64,${fetched.inlineBase64}`,
      ossKey: "",
      mimeType: fetched.mimeType,
      size: fetched.size,
      expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
      previewable: canPreviewResolvedRemoteMedia(media.kind, fetched.mimeType),
      ...(sourceVersion ? { sourceVersion } : {}),
      inlineBase64: fetched.inlineBase64,
    };
  }
  if (typeof fetched?.ossKey === "string" && fetched.ossKey.length > 0) {
    opts?.onOssKey?.(fetched.ossKey);
  }
  if (!isValidFetchResult(fetched)) {
    throw new Error(i18n.t("composer.attachments.mediaResultInvalid"));
  }
  const presignStartedAt = Date.now();
  const signed = await deps.presignGet(fetched.ossKey).catch((error: unknown) => {
    mobileDebugLog("warn", "files", "remote media presign failed", {
      kind: media.kind,
      ms: Date.now() - presignStartedAt,
      error: errorText(error),
    });
    throw error;
  });
  if (!isValidPresignResult(signed)) {
    mobileDebugLog("warn", "files", "remote media presign invalid", { kind: media.kind });
    throw new Error(i18n.t("composer.attachments.mediaUrlInvalid"));
  }
  const signedMedia: MobileResolvedRemoteMedia = {
    url: signed.getUrl,
    ...(isLocalAgentNetMediaReceipt(signed)
      ? {
          ...(signed.isAvailable ? { isAvailable: signed.isAvailable } : {}),
          protectLocalFile: signed.protectLocalFile,
        }
      : {}),
    ossKey: fetched.ossKey,
    mimeType: fetched.mimeType,
    size: fetched.size,
    expiresAt: signed.expiresAt,
    previewable: canPreviewResolvedRemoteMedia(media.kind, fetched.mimeType),
    ...(sourceVersion ? { sourceVersion } : {}),
  };
  const downloaded = await fetched.cacheDownload?.(signed.getUrl, ...(opts?.onDownloadProgress ? [opts.onDownloadProgress] : []));
  const downloadedUri = downloaded && peerMediaUri(downloaded);
  if (downloadedUri) {
    const candidate: MobileResolvedRemoteMedia = {
      url: downloadedUri, ossKey: fetched.ossKey, mimeType: fetched.mimeType, size: fetched.size,
      expiresAt: peerMediaExpiry(downloaded!)!,
      previewable: signedMedia.previewable,
      ...(sourceVersion ? { sourceVersion } : {}),
    };
    if (media.kind === 'audio' && downloadedUri.startsWith('file://')) {
      return serveLocalAudio(candidate, {
        protectLocalFile: () => protectPeerMedia(downloadedUri, true),
        isPeerMedia: true,
        fallback: signedMedia.url.startsWith('http') ? signedMedia : undefined,
      });
    }
    return retain(candidate, signedMedia);
  }
  if (media.kind === 'audio' && signedMedia.url.startsWith('file://')) {
    return serveLocalAudio(signedMedia, {
      protectLocalFile: signedMedia.protectLocalFile,
    });
  }
  if (media.kind !== "image")
    mobileDebugLog("debug", "files", "remote media presigned", {
      kind: media.kind,
      ms: Date.now() - presignStartedAt,
      size: fetched.size,
    });
  return signedMedia;
}

export function formatRemoteMediaSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function isValidInlineResult(
  value: MobileRemoteMediaFetchResult,
): value is MobileRemoteMediaFetchResult & { inlineBase64: string } {
  return (
    !!value &&
    typeof value.inlineBase64 === "string" &&
    typeof value.mimeType === "string" &&
    /^[\w.+-]+\/[\w.+-]+$/.test(value.mimeType) &&
    typeof value.size === "number" &&
    Number.isFinite(value.size) &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    value.inlineBase64.length <= 1024 * 1024 &&
    isCanonicalBase64(value.inlineBase64) &&
    (value.inlineBase64.length / 4) * 3 -
      (value.inlineBase64.endsWith("==")
        ? 2
        : value.inlineBase64.endsWith("=")
          ? 1
          : 0) ===
      value.size
  );
}

function isValidFetchResult(value: MobileRemoteMediaFetchResult): boolean {
  return (
    !!value &&
    typeof value.ossKey === "string" &&
    value.ossKey.length > 0 &&
    typeof value.mimeType === "string" &&
    value.mimeType.length > 0 &&
    typeof value.size === "number" &&
    Number.isFinite(value.size) &&
    value.size >= 0
  );
}

function isValidPresignResult(value: MobileRemoteMediaPresignResult): boolean {
  return (
    !!value &&
    typeof value.getUrl === "string" &&
    (value.getUrl.startsWith("http") || (isLocalAgentNetMediaReceipt(value) && value.getUrl.startsWith('file://'))) &&
    typeof value.expiresAt === "string" &&
    Number.isFinite(Date.parse(value.expiresAt))
  );
}
