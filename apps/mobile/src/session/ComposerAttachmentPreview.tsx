import { attachmentPreviewKind } from "@cindy/maker-shared/attachment-preview";
import { ImageLightbox, type ImageLightboxAnnotationConfig } from "./ImageLightbox";
import { RemoteAttachmentGallery, RemoteAttachmentPreview, type GalleryAttachment } from "./RemoteAttachmentPreview";
import { toRemoteAttachmentUrl } from "./messagePayload";
import type { MobileMessageGalleryImage } from "./messageGallery";
import { isDirectPreviewableMediaUrl, type ResolveRemoteMediaFn } from "./remoteMedia";
import type { RemoteSerializedAttachment } from "./types";

export function ComposerAttachmentPreview({
  attachments,
  images,
  temporary = [],
  selectedId,
  annotation,
  resolveRemoteMedia,
  resolveServerMedia,
  onClose,
}: {
  attachments: readonly RemoteSerializedAttachment[];
  images: readonly (MobileMessageGalleryImage & { attachmentId?: string })[];
  temporary?: readonly MobileMessageGalleryImage[];
  selectedId: string | null;
  annotation?: ImageLightboxAnnotationConfig;
  resolveRemoteMedia?: ResolveRemoteMediaFn;
  resolveServerMedia?: import("@/chat/chatServerClient").ResolveChatServerMedia;
  onClose(): void;
}) {
  if (!selectedId) return null;
  const initial = images.find(item => item.key === selectedId) ?? temporary.find(item => item.key === selectedId);
  if (!initial && !attachments.some(item => item.id === selectedId)) return null;
  if (initial && images.length === attachments.length) {
    return <ImageLightbox images={temporary.length ? [...images, ...temporary] : images} initialImageKey={initial.key} initialUrl={initial.url}
      annotation={annotation} onClose={onClose} />;
  }
  const localImages = new Map(images.map(image => [image.attachmentId ?? image.key, image]));
  const items = attachments.map((attachment): GalleryAttachment => {
    const { id, name, mimeType } = attachment;
    const kind = attachment.category === "image" ? "image" : attachmentPreviewKind(name, mimeType);
    const mediaKind = kind === "audio" || kind === "video" || kind === "image" ? kind : undefined;
    const source = attachment.url || attachment.path;

    return {
      id, name, mimeType, mediaKind, image: localImages.get(id),
      resolveForShare: kind === "audio" && source && !resolveServerMedia && resolveRemoteMedia && !isDirectPreviewableMediaUrl(source)
        ? signal => resolveRemoteMedia({ kind: "file", url: toRemoteAttachmentUrl(source), previewable: false }, { front: true, signal })
        : undefined,
      resolve: async (signal, forceRefresh, videoCompat) => {
        if (resolveServerMedia) {
          const item = await resolveServerMedia(id, signal);
          const url = new URL(item.url ?? "");
          if (item.id !== id || url.protocol !== "https:" || url.username || url.password)
            throw new Error("ATTACHMENT_PREVIEW_URL_INVALID");
          return { url: url.href, mimeType: item.mimeType, size: item.size };
        }
        if (!source) throw new Error("MEDIA_SOURCE_MISSING");
        if (isDirectPreviewableMediaUrl(source)) return { url: source, mimeType };
        if (!resolveRemoteMedia) throw new Error("MEDIA_SOURCE_MISSING");
        return resolveRemoteMedia(
          { kind: mediaKind ?? "file", url: toRemoteAttachmentUrl(source), previewable: false,
            ...(videoCompat ? { videoCompat } : {}) },
          { front: true, signal, ...(forceRefresh ? { forceRefresh: true } : {}) },
        );
      },
    };
  });
  for (const image of temporary) {
    items.push({ id: image.key, name: image.title, image, resolve: async () => ({ url: image.url }) });
  }
  const only = items.length === 1 ? items[0] : null;
  if (only && only.mediaKind !== "image" && only.mediaKind !== "video")
    return <><RemoteAttachmentPreview key={only.id} name={only.name} mediaKind={only.mediaKind}
      resolve={only.resolve} resolveForShare={only.resolveForShare} onClose={onClose} /></>;
  return <RemoteAttachmentGallery items={items} selectedId={selectedId} annotation={annotation} onClose={onClose} />;
}
