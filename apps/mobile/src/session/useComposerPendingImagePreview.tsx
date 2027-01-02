import { useCallback, useState, type ComponentProps } from "react";
import { ComposerAttachmentPreview } from "./ComposerAttachmentPreview";
import { buildMediaPayload } from "./messagePayload";
import type { MobileMessageGalleryImage } from "./messageGallery";
import type { ComposerAttachmentTrayProps } from "./ComposerAttachmentTray";

function imagePage(key: string, title: string, url: string): MobileMessageGalleryImage {
  const payload = buildMediaPayload({ kind: "image", previewable: true, title, url }, title);
  return { key, title, url, payload };
}

export function useComposerPendingImagePreview({
  attachments,
  previews,
  pendingUploads = [],
  getUploadedAttachmentId,
}: Pick<
  ComposerAttachmentTrayProps,
  "attachments" | "previews" | "pendingUploads"
> & {
  getUploadedAttachmentId: (localId: string) => string | undefined;
}, resolvers: Pick<ComponentProps<typeof ComposerAttachmentPreview>, "resolveRemoteMedia" | "resolveServerMedia"> = {}) {
  const [selection, setSelection] = useState<{ id: string; pending: string[] } | null>(null);
  const pending = pendingUploads.filter(item => item.kind === "image" && item.previewUri && !item.failed);
  const temporary = pending.flatMap(item => getUploadedAttachmentId(item.localId) ? [] : [
    { ...imagePage(item.localId, item.name, item.previewUri), pendingUpload: true },
  ]);
  const open = (id: string) => setSelection({ id, pending: pending.map(item => item.localId) });
  const close = useCallback(() => setSelection(null), []);
  const images: (MobileMessageGalleryImage & { attachmentId: string })[] = [];
  if (selection) {
    const delivered = new Map(selection.pending.map(id => [getUploadedAttachmentId(id), id]));
    for (const item of attachments) {
      if (item.category !== "image" || !previews[item.id]) continue;
      images.push({ ...imagePage(delivered.get(item.id) ?? item.id, item.name, previews[item.id]), attachmentId: item.id });
    }
  }
  const initial = images.find(item => item.key === selection?.id) ?? temporary.find(item => item.key === selection?.id);
  return {
    open,
    close,
    temporary,
    active: !!initial,
    host: initial ? (
      <ComposerAttachmentPreview
        {...resolvers}
        attachments={attachments}
        images={images}
        temporary={temporary}
        selectedId={initial.key}
        onClose={close}
      />
    ) : null,
  };
}
