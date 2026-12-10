import { i18n } from '@/i18n';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { mediaLoadFailureKey } from '@/session/remoteMedia';

export type FilePreviewFailureKind = 'sourceMissing' | 'deviceOffline' | 'remoteError' | 'plain';

const REMOTE_CODE_MARKER = /\[[A-Z][A-Z0-9_]{2,}\]/;

export function filePreviewFailureKind(error: unknown): FilePreviewFailureKind {
  const mediaKey = mediaLoadFailureKey(error);
  if (mediaKey === 'message.lightbox.sourceMissing') return 'sourceMissing';
  if (mediaKey === 'message.lightbox.deviceOffline') return 'deviceOffline';
  if (REMOTE_CODE_MARKER.test(formatRemoteError(error))) return 'remoteError';
  return 'plain';
}

export function filePreviewFailureText(error: unknown): string {
  if (!error) return i18n.t('deviceLink.remoteError.unclassified');
  switch (filePreviewFailureKind(error)) {
    case 'sourceMissing':
      return i18n.t('message.lightbox.sourceMissing');
    case 'deviceOffline':
      return i18n.t('message.lightbox.deviceOffline');
    case 'remoteError':
      return humanizeRemoteError(error);
    default:
      return formatRemoteError(error);
  }
}
