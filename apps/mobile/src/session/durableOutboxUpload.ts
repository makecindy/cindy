import { matchesPendingOssUpload, type DurableUploadPendingTransfer } from './durableOutbox';
import { acknowledgeNativeBackgroundUpload, cancelNativeBackgroundUpload } from './nativeBackgroundUpload';
import type { RemoteSerializedAttachment } from './types';

export function finishDurableUploadTransfer(
  pending: DurableUploadPendingTransfer,
  attachment: RemoteSerializedAttachment,
): void {
  if (pending.kind === 'chat' ? pending.mediaId === attachment.id : matchesPendingOssUpload(pending, attachment)) {
    void acknowledgeNativeBackgroundUpload(pending.transferId);
  } else {
    void cancelNativeBackgroundUpload(pending.transferId);
  }
}
