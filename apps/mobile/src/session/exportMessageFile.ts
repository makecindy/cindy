import { peerVideoDownload } from '@/device-link/peerVideoDownload';
import { MediaDownloadAuthorizationError, withMediaTransferStage } from './attachmentFailure';
import { resolveAttachmentPreviewSource, type MessagePayload } from './messagePayload';
import type { ResolveRemoteMediaFn } from './remoteMedia';
import { downloadRemoteMediaShareTemp } from './remoteMediaDiskCacheExpo';

export async function exportMessageFile(
  payload: Extract<MessagePayload, { kind: 'file' }>,
  onResolveRemoteMedia: ResolveRemoteMediaFn,
  signal: AbortSignal,
  valid: () => boolean,
  share: (uri: string, mimeType: string | undefined) => Promise<void>,
): Promise<void> {
  let releaseResolved: (() => void) | undefined;
  try {
    const resolved = await resolveAttachmentPreviewSource(
      payload,
      onResolveRemoteMedia,
      signal,
      false,
      undefined,
      { stream: false, fileExport: true },
    );
    releaseResolved = 'protectLocalFile' in resolved ? resolved.protectLocalFile?.() : undefined;
    if (!valid()) return;
    const mimeType = resolved.mimeType;
    const size = 'size' in resolved && typeof resolved.size === 'number' ? resolved.size : undefined;
    const resumeKey = 'downloadResumeKey' in resolved ? resolved.downloadResumeKey : undefined;
    const downloadCopy = (uri: string) => downloadRemoteMediaShareTemp(
      uri,
      mimeType ?? 'application/octet-stream',
      payload.title,
      signal,
      undefined,
      { resumeKey, reportAuthorizationFailure: true, ...(size && size > 0 ? { expectedSize: size } : {}) },
    ).catch(async (error: unknown) => {
      if (error instanceof MediaDownloadAuthorizationError) {
        if ('onDownloadDenied' in resolved) resolved.onDownloadDenied?.(error);
        if ('invalidateDownloadCache' in resolved) await resolved.invalidateDownloadCache?.().catch(() => undefined);
        if (signal.aborted) await error.discardCheckpoint();
        throw withMediaTransferStage(error, 'download');
      }
      throw error;
    });
    const shared = peerVideoDownload(resolved.url);
    const localUri = resolved.url.startsWith('file://')
      ? resolved.url
      : await (shared ? shared(signal, () => {}, downloadCopy) : downloadCopy(resolved.url));
    if (!valid()) return;
    if (!localUri) throw withMediaTransferStage(new Error('DOWNLOAD_FAILED'), 'download');
    await share(localUri, mimeType);
  } finally {
    releaseResolved?.();
  }
}
