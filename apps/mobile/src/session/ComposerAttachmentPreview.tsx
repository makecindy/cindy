import { attachmentPreviewKind } from "@cindy/maker-shared/attachment-preview";
import {
  ImageLightbox,
  type ImageLightboxAnnotationConfig,
} from "./ImageLightbox";
import { RemoteAttachmentPreview } from "./RemoteAttachmentPreview";
import { isPayloadDirectPreviewableUrl, toRemoteAttachmentUrl } from "./messagePayload";
import type { MobileMessageGalleryImage } from "./messageGallery";
import { isDirectPreviewableMediaUrl, type ResolveRemoteMediaFn } from "./remoteMedia";
import type { RemoteSerializedAttachment } from "./types";

export function ComposerAttachmentPreview({
  attachments,
  images,
  selectedId,
  annotation,
  getLocalDraftAttachment,
  resolveRemoteMedia,
  onClose,
}: {
  attachments: readonly RemoteSerializedAttachment[];
  images: readonly MobileMessageGalleryImage[];
  selectedId: string | null;
  annotation: ImageLightboxAnnotationConfig;
  getLocalDraftAttachment?(id: string): RemoteSerializedAttachment | undefined;
  resolveRemoteMedia: ResolveRemoteMediaFn;
  onClose(): void;
}) {
  const index = attachments.findIndex((item) => item.id === selectedId);
  const attachment = attachments[index];
  if (!attachment) return null;
  const image = images.find((item) => item.key === attachment.id);
  const audio = attachmentPreviewKind(attachment.name, attachment.mimeType) === "audio";
  const source = attachment.url || attachment.path;
  const resolveLocal = /^file:/i.test(source) ? async () => {
    const local = getLocalDraftAttachment?.(attachment.id);
    if (!local || local.path !== source || local.path !== attachment.path || local.name !== attachment.name
      || local.size !== attachment.size || local.mimeType !== attachment.mimeType || local.category !== attachment.category)
      throw new Error("MEDIA_SOURCE_MISSING");
    return { url: local.path, mimeType: local.mimeType, size: local.size };
  } : undefined;
  return (
    <>
      {image ? (
        <ImageLightbox
          key={attachment.id}
          annotation={annotation}
          images={images}
          initialImageKey={image.key}
          initialUrl={image.url}
          onResolveRemoteMedia={resolveRemoteMedia}
          onClose={onClose}
        />
      ) : (
        <RemoteAttachmentPreview
          key={resolveLocal ? source : attachment.id}
          name={attachment.name}
          mediaKind={audio ? "audio" : undefined}
          onClose={onClose}
          resolveForShare={resolveLocal}
          resolve={resolveLocal ?? (async (signal, forceRefresh) => {
            if (!source) throw new Error("MEDIA_SOURCE_MISSING");
            const direct: boolean = audio ? isDirectPreviewableMediaUrl(source) : isPayloadDirectPreviewableUrl(source);
            if (direct)
              return { url: source, mimeType: attachment.mimeType };
            return resolveRemoteMedia(
              {
                kind: audio ? "audio" : "file",
                url: toRemoteAttachmentUrl(source),
                previewable: false,
              },
              { front: true, signal, ...(forceRefresh ? { forceRefresh: true } : {}) },
            );
          })}
        />
      )}
    </>
  );
}
