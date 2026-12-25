import type { AttachmentImageIntrinsicSize } from './mediaThumbnail';

export const ATTACHMENT_INTRINSIC_CACHE_MAX = 500;

export const attachmentIntrinsicSizeCache = new Map<
  string,
  AttachmentImageIntrinsicSize
>();

export function clearAttachmentIntrinsicSizes(
  predicate?: (key: string) => boolean,
): void {
  if (!predicate) {
    attachmentIntrinsicSizeCache.clear();
    return;
  }
  for (const key of attachmentIntrinsicSizeCache.keys()) {
    if (predicate(key)) attachmentIntrinsicSizeCache.delete(key);
  }
}
