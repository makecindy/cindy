import { i18n } from '@/i18n';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { knownAttachmentFailureKey } from '@/session/attachmentFailure';

export type FilePreviewFailureKind = 'sourceMissing' | 'deviceOffline' | 'remoteError' | 'plain';

const REMOTE_CODE_MARKER = /\[[A-Z][A-Z0-9_]{2,}\]/;

export function filePreviewFailureKind(error: unknown): FilePreviewFailureKind {
  const mediaKey = knownAttachmentFailureKey(error);
  if (mediaKey === 'files.presentation.preview.failure.notFound') return 'sourceMissing';
  if (mediaKey === 'message.lightbox.deviceOffline') return 'deviceOffline';
  if (mediaKey || REMOTE_CODE_MARKER.test(formatRemoteError(error))) return 'remoteError';
  return 'plain';
}

export function filePreviewFailureText(error: unknown): string {
  if (!error) return i18n.t('deviceLink.remoteError.unclassified');
  const key = knownAttachmentFailureKey(error);
  if (key) return i18n.t(key);
  const message = formatRemoteError(error);
  return REMOTE_CODE_MARKER.test(message) ? humanizeRemoteError(error) : message;
}
