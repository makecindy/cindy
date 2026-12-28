import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';

export function knownAttachmentFailureKey(error: unknown) {
  const message = formatRemoteError(error);
  if (/\b(?:MEDIA_SOURCE_MISSING|FILE_NOT_FOUND|ENOENT|NOT_FOUND)\b/.test(message)) return 'files.presentation.preview.failure.notFound';
  if (/\bAGENT_NET_MEDIA_PEER_UNAVAILABLE\b/.test(message)) return 'message.lightbox.agentNetUnavailable';
  if (/\b(?:NOT_CONNECTED|DEVICE_LINK_NOT_CONNECTED|DEVICE_OFFLINE|PEER_OFFLINE|LINK_NOT_OPEN)\b/.test(message)) return 'message.lightbox.deviceOffline';
  if (/\b(?:PERMISSION_DENIED|FORBIDDEN|EACCES)\b/.test(message)) return 'files.presentation.preview.failure.forbidden';
  if (/\bACCESS_REVOKED\b/.test(message)) return 'deviceLink.remoteError.accessRevoked';
  return undefined;
}

export function attachmentFailureKey(error: unknown) {
  return knownAttachmentFailureKey(error) ?? 'deviceLink.remoteError.mediaFetchFailed';
}

export function attachmentRetryKey(failure: ReturnType<typeof attachmentFailureKey>) {
  if (failure === 'files.presentation.preview.failure.forbidden' || failure === 'deviceLink.remoteError.accessRevoked') {
    return 'deviceLink.retryAccess';
  }
  return failure === 'message.lightbox.deviceOffline' ? 'message.attachmentPreview.retry' : 'message.renderer.retryFetch';
}
