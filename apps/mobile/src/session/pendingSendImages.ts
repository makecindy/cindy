import { i18n } from '@/i18n';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { buildMediaPayload } from '@/session/messagePayload';
import { isDesktopLocalMediaUrl, isDirectPreviewableMediaUrl } from '@/session/remoteMedia';
import { getSentAttachmentThumbUri } from '@/session/sentAttachmentThumbStore';
import type { MobileOutboxThumb } from '@/session/sessionOutbox';

export function pendingSendGalleryImage(
  thumb: MobileOutboxThumb,
  displayedUri?: string | null,
  slot?: number,
): MobileMessageGalleryImage | null {
  const previewRef = thumb.previewRef ?? thumb.ossRef;
  const previewUri = displayedUri === undefined
    ? (previewRef ? getSentAttachmentThumbUri(previewRef) : null) ?? thumb.uri
    : displayedUri;
  const remoteUrl = isDesktopLocalMediaUrl(thumb.ossRef) || isDirectPreviewableMediaUrl(thumb.ossRef)
    ? thumb.ossRef : null;
  const localUrl = previewUri && (
    isDirectPreviewableMediaUrl(previewUri)
    || /^(?:file|ph|content|assets-library):\/\//.test(previewUri)
  ) ? previewUri : null;
  const url = remoteUrl ?? localUrl;
  if (!url) return null;
  const title = i18n.t('message.renderer.imageFallbackTitle');
  return {
    key: thumb.key,
    title,
    url,
    payload: {
      ...buildMediaPayload({ kind: 'image', url, previewable: !isDesktopLocalMediaUrl(url) }, title),
      galleryImageKey: thumb.key,
      galleryImageSlot: slot,
    },
    ...(localUrl ? { previewUri: localUrl } : {}),
  };
}
