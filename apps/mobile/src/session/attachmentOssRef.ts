import { parseAttachmentOssRef } from '@cindy/device-link';

export {
  ATTACH_OSS_SCHEME,
  buildAttachmentOssRef,
  buildLegacyAttachmentOssRef,
  isAttachmentOssRef,
  isValidAttachmentIntegrity,
  LEGACY_ATTACH_OSS_SCHEME,
  parseAttachmentOssRef,
} from '@cindy/device-link';
export type { AttachmentIntegrity, AttachmentOssRef } from '@cindy/device-link';

export function matchesPendingOssUpload(
  transfer: { kind: string; key?: string } | undefined,
  attachment: { path: string },
): boolean {
  return transfer?.kind === 'oss' && !!transfer.key && parseAttachmentOssRef(attachment.path)?.ossKey === transfer.key;
}
