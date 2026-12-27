import type { FilePeerVideoCompat } from "@cindy/device-link";
import { attachmentPreviewKind } from "@cindy/maker-shared/attachment-preview";
import type { NativeMediaStream } from "@cindy/agent-net/portable";
import { i18n } from "@/i18n";
import type { MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import { isLocalAgentNetMediaReceipt } from "@/device-link/agentNetLocalMediaReceipt";
import { inferAudioMimeType } from "@/device-link/localAudioMime";
import type { LocalMediaPlaybackStreamOptions } from "@/device-link/localMediaStream";
import {
  clearCachedExportUpload,
  clearCachedExportUrl,
  getCachedExportEntry,
  getCachedExportUpload,
  storeCachedExportUpload,
  storeCachedExportUrl,
} from "@/session/fileBrowserCache";
import type { MobileRemoteMediaPresignResult } from "@/session/remoteMedia";
import {
  peerMediaExpiry,
  peerMediaPlayback,
  peerMediaUri,
  protectPeerMedia,
  releasePeerMedia,
} from "@/device-link/peerFileRegistry";
import { errorText } from "@/debug/fileDiagnostics";
import { mobileDebugLog } from "@/debug/mobileDebugLog";

export interface ExportRemoteFileDeps {
  stream?: boolean;
  latest?: boolean;
  playback?: boolean;
  videoCompat?: FilePeerVideoCompat;
  skipCache?: boolean;
  maker: Pick<MobileMakerTransport, "fileBrowser">;
  deviceId: string;
  openLink: (deviceId: string) => Promise<unknown>;
  presignGet: (ossKey: string) => Promise<MobileRemoteMediaPresignResult>;
  openLocalAudioStream?: (options: LocalMediaPlaybackStreamOptions) => Promise<NativeMediaStream | null>;
  deleteOssObject?: (key: string) => void;
  isCancelled?: () => boolean;
  onProgress?: (uploaded: number, total: number) => void;
}

export interface ExportedRemoteFile {
  url: string;
  mimeType?: string;
  size?: number;
  expiresAt?: string;
  isAvailable?: () => boolean;
  protectLocalFile?: () => () => void;
}

export function isPermanentPresignKeyError(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  if (status === 400 || status === 403 || status === 404 || status === 410) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b(?:404|410|NO_SUCH_KEY|NOT_FOUND|MEDIA_SOURCE_MISSING|INVALID_KEY|KEY_EXPIRED)\b/i.test(message);
}

function wrapExportPlaybackStream(
  playback: Pick<NativeMediaStream, "url" | "isOpen" | "close" | "retain">,
  mimeType: string,
  size: number,
): ExportedRemoteFile {
  let consumers = 0;
  return {
    url: playback.url,
    mimeType,
    size,
    isAvailable: () => playback.isOpen(),
    protectLocalFile: () => {
      const releaseIdleProtection = playback.retain?.();
      consumers += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releaseIdleProtection?.();
        if (--consumers === 0) void playback.close();
      };
    },
  };
}

export async function exportRemoteFile(
  deps: ExportRemoteFileDeps,
  workdir: string,
  relPath: string,
  mtimeMs: number,
): Promise<ExportedRemoteFile> {
  const compat = deps.videoCompat ?? "";
  const ownerScope = deps.maker.fileBrowser.cacheScope ?? deps.deviceId;
  const scope = JSON.stringify([ownerScope, deps.stream === true ? "stream" : "file"]);
  const isAudioStreamPreview = (mimeType: string | undefined) =>
    deps.stream === true
    && (attachmentPreviewKind(relPath, mimeType) === "audio" || (mimeType?.startsWith("audio/") ?? false));
  const openLocalAudio = async (
    uri: string,
    mimeType: string | undefined,
    size: number,
    options: {
      signal?: AbortSignal;
      protectLocalFile?: () => (() => void) | null | undefined;
      isPeerMedia?: boolean;
      fallback?: ExportedRemoteFile;
    },
  ): Promise<ExportedRemoteFile> => {
    const concreteMime = inferAudioMimeType(mimeType, relPath);
    const openStream = deps.openLocalAudioStream
      ?? ((streamOptions: LocalMediaPlaybackStreamOptions) =>
        import("@/device-link/localMediaStream").then((m) => m.openLocalMediaPlaybackStream(streamOptions)));
    let playback: NativeMediaStream | null;
    try {
      playback = await openStream({
        uri,
        mimeType: concreteMime,
        size,
        signal: options.signal,
        protectLocalFile: options.protectLocalFile,
      });
    } catch (error) {
      if (options.isPeerMedia) releasePeerMedia(uri);
      if (options.fallback && !options.signal?.aborted && !deps.isCancelled?.()) return options.fallback;
      throw error;
    }
    if (!playback) {
      if (options.isPeerMedia) releasePeerMedia(uri);
      if (options.fallback) return options.fallback;
      throw new Error("LOCAL_AUDIO_STREAM_UNAVAILABLE");
    }
    if (options.signal?.aborted || deps.isCancelled?.()) {
      void playback.close();
      throw new Error(i18n.t("files.export.leftPage"));
    }
    return wrapExportPlaybackStream(playback, concreteMime, playback.size);
  };
  let forceSkipCache = deps.skipCache === true;
  if (deps.stream === true && forceSkipCache) {
    clearCachedExportUrl(scope, workdir, relPath, mtimeMs, compat);
    clearCachedExportUpload(scope, workdir, relPath, mtimeMs, compat);
  }
  if (deps.stream === true && !forceSkipCache) {
    const cached = getCachedExportEntry(scope, workdir, relPath, mtimeMs, compat);
    if (cached) {
      mobileDebugLog("debug", "files", "file export cache hit", { stream: true });
      return cached;
    }
    const cachedUpload = getCachedExportUpload(scope, workdir, relPath, mtimeMs, compat);
    if (cachedUpload) {
      if (deps.isCancelled?.()) throw new Error(i18n.t("files.export.leftPage"));
      const presignStartedAt = Date.now();
      try {
        const signed = await deps.presignGet(cachedUpload.ossKey);
        if (deps.isCancelled?.()) {
          if (isLocalAgentNetMediaReceipt(signed)) signed.protectLocalFile?.()?.();
          throw new Error(i18n.t("files.export.leftPage"));
        }
        const localReceipt = isLocalAgentNetMediaReceipt(signed);
        if (localReceipt && signed.getUrl.startsWith("file://") && isAudioStreamPreview(cachedUpload.mimeType)) {
          return await openLocalAudio(signed.getUrl, cachedUpload.mimeType, cachedUpload.size, {
            protectLocalFile: signed.protectLocalFile,
          });
        }
        if (!localReceipt) {
          storeCachedExportUrl(
            scope,
            workdir,
            relPath,
            mtimeMs,
            signed.getUrl,
            signed.expiresAt,
            compat,
            cachedUpload.mimeType,
          );
        }
        mobileDebugLog("debug", "files", "file export upload cache presigned", {
          ms: Date.now() - presignStartedAt,
          size: cachedUpload.size,
        });
        return {
          url: signed.getUrl,
          mimeType: cachedUpload.mimeType,
          size: cachedUpload.size,
          expiresAt: signed.expiresAt,
          ...(localReceipt
            ? { protectLocalFile: signed.protectLocalFile }
            : {}),
        };
      } catch (error) {
        if (deps.isCancelled?.()) throw new Error(i18n.t("files.export.leftPage"));
        if (!isPermanentPresignKeyError(error)) {
          mobileDebugLog("warn", "files", "file export cached upload presign failed", {
            ms: Date.now() - presignStartedAt,
            error: errorText(error),
          });
          throw error;
        }
        clearCachedExportUpload(scope, workdir, relPath, mtimeMs, compat);
        forceSkipCache = true;
      }
    }
  }
  const abort = new AbortController();
  const check = () => {
    if (deps.isCancelled?.()) abort.abort();
  };
  check();
  const timer = setInterval(check, 100);
  try {
    if (abort.signal.aborted) throw new Error(i18n.t("files.export.leftPage"));
    const result = await deps.maker.fileBrowser.readBytes(
      workdir,
      relPath,
      abort.signal,
      () => deps.openLink(deps.deviceId),
      {
        stream: deps.stream === true,
        ...(deps.latest ? { latest: true } : {}),
        ...(deps.playback ? { playback: true } : {}),
        ...(deps.videoCompat ? { videoCompat: deps.videoCompat } : {}),
        ...(forceSkipCache ? { skipCache: true } : {}),
        onProgress: deps.onProgress,
        retainBackground: async (fresh, isCurrent) => {
          if (!fresh.ossKey || isCurrent?.() === false) return;
          try {
            const signed = await deps.presignGet(fresh.ossKey);
            const local = await fresh.cacheDownload?.(signed.getUrl);
            const uri = local && peerMediaUri(local);
            if (uri) releasePeerMedia(uri);
          } finally {
            if (isCurrent?.() !== false) deps.deleteOssObject?.(fresh.ossKey);
          }
        },
      },
    );
    check();
    const playback = peerMediaPlayback(result);
    if (playback) {
      if (abort.signal.aborted) {
        void playback.close();
        throw new Error(i18n.t("files.export.leftPage"));
      }
      return wrapExportPlaybackStream(playback, result.mimeType, result.size);
    }
    if (abort.signal.aborted) throw new Error(i18n.t("files.export.leftPage"));
    const local = peerMediaUri(result);
    if (local) {
      if (local.startsWith("file://") && isAudioStreamPreview(result.mimeType)) {
        return await openLocalAudio(local, result.mimeType, result.size, {
          signal: abort.signal,
          protectLocalFile: () => protectPeerMedia(local, true),
          isPeerMedia: true,
        });
      }
      return {
        url: local,
        mimeType: result.mimeType,
        size: result.size,
        expiresAt: peerMediaExpiry(result),
      };
    }
    if (result.inlineBase64 !== undefined) {
      return {
        url: `data:${result.mimeType};base64,${result.inlineBase64}`,
        mimeType: result.mimeType,
        size: result.size,
      };
    }
    if (deps.stream === true && result.ossKey) {
      storeCachedExportUpload(
        scope,
        workdir,
        relPath,
        mtimeMs,
        { ossKey: result.ossKey, mimeType: result.mimeType, size: result.size },
        compat,
      );
    }
    const presignStartedAt = Date.now();
    const signed = await deps.presignGet(result.ossKey).catch((error: unknown) => {
      if (deps.stream === true && isPermanentPresignKeyError(error)) {
        clearCachedExportUpload(scope, workdir, relPath, mtimeMs, compat);
      }
      mobileDebugLog("warn", "files", "file export presign failed", {
        ms: Date.now() - presignStartedAt,
        error: errorText(error),
      });
      throw error;
    });
    const downloaded = await result.cacheDownload?.(signed.getUrl);
    const downloadedUri = downloaded && peerMediaUri(downloaded);
    if (downloadedUri) {
      if (deps.stream === true) {
        clearCachedExportUpload(scope, workdir, relPath, mtimeMs, compat);
      }
      if (downloadedUri.startsWith("file://") && isAudioStreamPreview(result.mimeType)) {
        const httpsFallback = signed.getUrl.startsWith("http")
          ? {
              url: signed.getUrl,
              mimeType: result.mimeType,
              size: result.size,
              expiresAt: signed.expiresAt,
            }
          : undefined;
        const exported = await openLocalAudio(downloadedUri, result.mimeType, result.size, {
          signal: abort.signal,
          protectLocalFile: () => protectPeerMedia(downloadedUri, true),
          isPeerMedia: true,
          fallback: httpsFallback,
        });
        if (exported !== httpsFallback) deps.deleteOssObject?.(result.ossKey);
        return exported;
      }
      deps.deleteOssObject?.(result.ossKey);
      return {
        url: downloadedUri,
        mimeType: result.mimeType,
        size: result.size,
      };
    }
    mobileDebugLog("debug", "files", "file export presigned", {
      ms: Date.now() - presignStartedAt,
      size: result.size,
    });
    const localReceipt = isLocalAgentNetMediaReceipt(signed);
    check();
    if (abort.signal.aborted) {
      if (localReceipt) signed.protectLocalFile?.()?.();
      throw new Error(i18n.t("files.export.leftPage"));
    }
    if (localReceipt && signed.getUrl.startsWith("file://") && isAudioStreamPreview(result.mimeType)) {
      return await openLocalAudio(signed.getUrl, result.mimeType, result.size, {
        signal: abort.signal,
        protectLocalFile: signed.protectLocalFile,
      });
    }
    if (deps.stream === true && !localReceipt) {
      storeCachedExportUrl(
        scope,
        workdir,
        relPath,
        mtimeMs,
        signed.getUrl,
        signed.expiresAt,
        compat,
        result.mimeType,
      );
    }
    return {
      url: signed.getUrl,
      mimeType: result.mimeType,
      size: result.size,
      expiresAt: signed.expiresAt,
      ...(localReceipt
        ? { protectLocalFile: signed.protectLocalFile }
        : {}),
    };
  } finally {
    clearInterval(timer);
  }
}

export async function exportRemoteFileToUrl(
  deps: ExportRemoteFileDeps,
  workdir: string,
  relPath: string,
  mtimeMs: number,
): Promise<string> {
  const exported = await exportRemoteFile(deps, workdir, relPath, mtimeMs);
  return exported.url;
}
