import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';

const ATTACHMENT_TRANSFER_FAILED = 'DEVICE_LINK_MEDIA_TRANSFER_FAILED';
const ATTACHMENT_TRANSFER_REASON_RE = /^Attachment transfer failed \((download_timeout|download_empty|download_failed|download_http_403|download_http_503|integrity_mismatch|peer_denied|peer_cancelled|peer_unavailable|local_storage_failed|source_unavailable|media_backend_unavailable)\)$/;

export function attachmentTransferErrorI18nKey(message: string): string | null {
  const parsed = parseAgentErrorCode(message);
  if (parsed?.code !== ATTACHMENT_TRANSFER_FAILED) return null;
  const reason = ATTACHMENT_TRANSFER_REASON_RE.exec(parsed.fallback)?.[1];
  return reason ? `session.remoteError.${ATTACHMENT_TRANSFER_FAILED}_${reason.toUpperCase()}` : null;
}
