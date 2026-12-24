import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';

export type MediaTransferStage = 'prepare' | 'upload' | 'download';

export class MediaDownloadAuthorizationError extends Error {
  constructor(readonly discardCheckpoint: () => Promise<void>) {
    super('DOWNLOAD_AUTHORIZATION_FAILED');
  }
}

const TRANSFER_STAGE_SYMBOL = Symbol.for('cindy.mediaTransferStage');
const VALID_STAGES = new Set<MediaTransferStage>(['prepare', 'upload', 'download']);

export function isMediaTransferCancelled(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object' && 'name' in error && error.name === 'AbortError') return true;
  const code = typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'FILE_PEER_CANCELLED' || code === 'DOWNLOAD_CANCELLED' || code === 'ABORTED' || code === 'PREVIEW_CANCELLED' || code === 'SHARE_CANCELLED') {
    return true;
  }
  const message = formatRemoteError(error);
  return /\b(?:FILE_PEER_CANCELLED|DOWNLOAD_CANCELLED|ABORTED|PREVIEW_CANCELLED|SHARE_CANCELLED)\b/.test(message);
}

export function withMediaTransferStage(error: unknown, stage: MediaTransferStage): Error {
  if (isMediaTransferCancelled(error)) {
    return error instanceof Error ? error : new Error(String(error ?? 'ABORTED'));
  }
  if (error instanceof Error) {
    if (!readMediaTransferStage(error)) {
      try {
        Object.defineProperty(error, TRANSFER_STAGE_SYMBOL, {
          value: stage,
          enumerable: false,
          configurable: true,
        });
      } catch {
        const wrapped = new Error(error.message, { cause: error });
        if ('code' in error && error.code !== undefined) {
          Object.assign(wrapped, { code: error.code });
        }
        Object.defineProperty(wrapped, TRANSFER_STAGE_SYMBOL, {
          value: stage,
          enumerable: false,
          configurable: true,
        });
        return wrapped;
      }
    }
    return error;
  }
  const wrapped = new Error(String(error ?? 'MEDIA_TRANSFER_FAILED'));
  Object.defineProperty(wrapped, TRANSFER_STAGE_SYMBOL, {
    value: stage,
    enumerable: false,
    configurable: true,
  });
  return wrapped;
}

export function readMediaTransferStage(error: unknown): MediaTransferStage | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if (isMediaTransferCancelled(error)) return undefined;
  const record = error as { transferStage?: unknown; code?: unknown; [TRANSFER_STAGE_SYMBOL]?: unknown };
  const symbolStage = record[TRANSFER_STAGE_SYMBOL];
  if (typeof symbolStage === 'string' && VALID_STAGES.has(symbolStage as MediaTransferStage)) {
    return symbolStage as MediaTransferStage;
  }
  if (typeof record.transferStage === 'string' && VALID_STAGES.has(record.transferStage as MediaTransferStage)) {
    return record.transferStage as MediaTransferStage;
  }
  const code = record.code;
  const message = formatRemoteError(error);
  if (code === 'STREAMING_MANIFEST_NOT_DOWNLOADABLE' || /\bSTREAMING_MANIFEST_NOT_DOWNLOADABLE\b/.test(message)) {
    return undefined;
  }
  if (code === 'FILE_EXPORT_FAILED' || code === 'FILE_EXPORT_TIMEOUT' || /\b(?:FILE_EXPORT_FAILED|FILE_EXPORT_TIMEOUT)\b/.test(message)) {
    return 'upload';
  }
  if (code === 'DOWNLOAD_FAILED' || code === 'PREVIEW_DOWNLOAD_FAILED' || /\b(?:DOWNLOAD_FAILED|PREVIEW_DOWNLOAD_FAILED)\b/.test(message)) {
    return 'download';
  }
  const match = /\bMEDIA_STAGE_(PREPARE|UPLOAD|DOWNLOAD)\b/.exec(message);
  if (match) return match[1]!.toLowerCase() as MediaTransferStage;
  return undefined;
}

export function mediaTransferStageFailureKey(stage: MediaTransferStage) {
  if (stage === 'prepare') return 'files.preview.prepareFailed' as const;
  if (stage === 'upload') return 'files.preview.uploadFailed' as const;
  return 'files.preview.downloadStageFailed' as const;
}

export function knownAttachmentFailureKey(error: unknown) {
  const message = formatRemoteError(error);
  if (/\b(?:MEDIA_SOURCE_MISSING|FILE_NOT_FOUND|ENOENT|NOT_FOUND)\b/.test(message)) return 'files.presentation.preview.failure.notFound';
  if (/\b(?:NOT_CONNECTED|DEVICE_LINK_NOT_CONNECTED|DEVICE_OFFLINE|PEER_OFFLINE|LINK_NOT_OPEN)\b/.test(message)) return 'message.lightbox.deviceOffline';
  if (/\bAGENT_NET_MEDIA_PEER_UNAVAILABLE\b/.test(message)) return 'message.lightbox.agentNetUnavailable';
  if (/\b(?:PERMISSION_DENIED|FORBIDDEN|EACCES)\b/.test(message)) return 'files.presentation.preview.failure.forbidden';
  if (/\bACCESS_REVOKED\b/.test(message)) return 'deviceLink.remoteError.accessRevoked';
  return undefined;
}

export function mediaTransferFailureKey(
  error: unknown,
  fallback: 'files.preview.downloadFailed' | 'files.browser.shareFailed' | 'deviceLink.remoteError.mediaFetchFailed' = 'files.preview.downloadFailed',
  fallbackStage?: MediaTransferStage,
) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const message = formatRemoteError(error);
  if (code === 'STREAMING_MANIFEST_NOT_DOWNLOADABLE' || /\bSTREAMING_MANIFEST_NOT_DOWNLOADABLE\b/.test(message)) {
    return 'files.preview.streamingNotDownloadable' as const;
  }
  const known = knownAttachmentFailureKey(error);
  if (known) return known;
  const stage = readMediaTransferStage(error) ?? fallbackStage;
  if (stage) return mediaTransferStageFailureKey(stage);
  return fallback;
}

export function attachmentFailureKey(error: unknown) {
  return knownAttachmentFailureKey(error) ?? 'deviceLink.remoteError.mediaFetchFailed';
}

export function attachmentRetryKey(failure: ReturnType<typeof attachmentFailureKey> | ReturnType<typeof mediaTransferFailureKey>) {
  if (failure === 'files.presentation.preview.failure.forbidden' || failure === 'deviceLink.remoteError.accessRevoked') {
    return 'deviceLink.retryAccess';
  }
  return failure === 'message.lightbox.deviceOffline' ? 'message.attachmentPreview.retry' : 'message.renderer.retryFetch';
}
