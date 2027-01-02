import {
  AttachmentCollectionContext,
  type AttachmentCollectionItem,
} from '@/components/chat/AttachmentCollection';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import {
  annotationCropMark,
  annotationInkMarks,
  type AnnotationBox,
} from '@cindy/maker-shared/image-annotation-marks';
import { memo, useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Crop, ImageIcon, Pen, TriangleAlert, X } from 'lucide-react';
import type { PendingImage } from '@/hooks/useAttachments';

import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { AnnotationStrokesSvg } from '@/components/chat/AnnotationStrokesSvg';
import { cropBox, type ImageSize } from '@/components/chat/annotationMarks';
import { ImageHoverPreview } from '@/components/chat/ImageHoverPreview';
import { formatBytes } from '@/components/chat/formatBytes';
import { TextLightbox } from '@/components/chat/lazyPreviewLightboxes';
import { AttachmentTypeThumb } from './AttachmentTypeThumb';
import { cn } from '@/lib/utils';
import type { AttachedFile, ImageAnnotationStroke } from '@/lib/fileTypes';
import { shouldOpenTextLightbox } from '@/lib/filePreview';
import { isDangerousAttachmentName } from '../../../shared/attachmentSafety';
import { orientedSize, usePreviewDimensions } from '@/components/chat/LargeImageDetail';
import { composerImagePreviewUrl, isLargeImage, LARGE_IMAGE_THUMB_EDGE } from '../../../shared/composerImagePreview';
import { isLoadableImageSource } from '../../../shared/imageSourcePolicy';

export function AttachmentRejectionStrip({
  rejections,
  onDismiss,
}: {
  rejections: { id: string; message: string }[];
  onDismiss: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {rejections.map((r) => (
        <div
          key={r.id}
          role="status"
          className={cn(
            'pointer-events-auto inline-flex max-w-[640px] items-center gap-2',
            'rounded-full border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
            'px-4 py-2.5 text-13 font-medium leading-snug text-[var(--cmd-palette-item-text)]',
            'shadow-[shadow:var(--shadow-menu)]',
          )}
        >
          <TriangleAlert
            aria-hidden
            className="h-4 w-4 shrink-0 text-[var(--error-fg)]"
            strokeWidth={2}
          />
          <span className="min-w-0 max-w-[calc(100vw-96px)] break-words">{r.message}</span>
          <button
            type="button"
            onClick={() => onDismiss(r.id)}
            aria-label={t('newChat.chatInput.attachmentRejection.dismiss')}
            className="-mr-1 shrink-0 rounded-full p-0.5 opacity-60 transition-opacity hover:opacity-100"
          >
            <X aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </div>
      ))}
    </>
  );
}

function applyAnnotationEdit(
  file: AttachedFile,
  result: { strokes: ImageAnnotationStroke[]; imageSize?: ImageSize },
  onUpdate: (id: string, patch: Partial<AttachedFile>) => void,
): void {
  if (result.strokes.length === 0) {
    onUpdate(file.id, { annotationStrokes: undefined, annotationImageSize: undefined });
  } else {
    onUpdate(file.id, { annotationStrokes: result.strokes, annotationImageSize: result.imageSize });
  }
}

function croppedThumbStyle(crop: AnnotationBox, size: ImageSize): CSSProperties {
  const edge = Math.min(crop.width, crop.height);
  const percent = (value: number) => `${(value / edge) * 100}%`;
  return {
    width: percent(size.width),
    height: percent(size.height),
    left: percent(edge / 2 - crop.x - crop.width / 2),
    top: percent(edge / 2 - crop.y - crop.height / 2),
  };
}

export const ThumbnailStrip = memo(function ThumbnailStrip({
  attachments,
  pendingImages,
  onRemove,
  onUpdate,
}: {
  attachments: AttachedFile[];
  pendingImages?: readonly PendingImage[];
  onRemove: (id: string) => void;
  onUpdate: (id: string, patch: Partial<AttachedFile>) => void;
}) {
  const collection: AttachmentCollectionItem[] = attachments.flatMap((file) => {
    const media = file.category === 'image' && Boolean(file.url || file.base64);
    const source = media ? imageSource(file) : file.path;
    return source
      ? [
          {
            id: file.id,
            name: file.name,
            source,
            kind: attachmentPreviewKind(file.name, file.mimeType),
            media,
            image: media
              ? {
                  annotationEdit: {
                    initialStrokes: file.annotationStrokes,
                    onSave: (result: { strokes: ImageAnnotationStroke[]; imageSize?: ImageSize }) =>
                      applyAnnotationEdit(file, result, onUpdate),
                  },
                }
              : undefined,
          },
        ]
      : [];
  });
  return (
    <AttachmentCollectionContext.Provider value={collection}>
      <div className="scrollbar-hide flex items-center gap-2 overflow-x-auto pb-2 pl-0 pr-2 pt-2">
      {attachments.map((file) => (
        <ThumbnailItem key={file.id} file={file} onRemove={onRemove} onUpdate={onUpdate} />
      ))}
      {pendingImages?.map(file => (
        <div key={file.id} data-pending-image="" className="group relative h-14 w-14 shrink-0" title={file.name}>
          <ImagePlaceholder />
          <RemoveAttachment file={file} onRemove={onRemove} />
        </div>
      ))}
    </div>
    </AttachmentCollectionContext.Provider>
  );
});

function imageSource(file: AttachedFile): string | undefined {
  if (file.url) return isLoadableImageSource(file.url) ? file.url : undefined;
  return file.base64 ? `data:${file.mimeType};base64,${file.base64}` : undefined;
}

function ImagePlaceholder({ busy = true }: { busy?: boolean }) {
  return (
    <span aria-busy={busy} className="absolute inset-0 flex items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-tertiary)]">
      <ImageIcon className="h-5 w-5" aria-hidden />
    </span>
  );
}

function RemoveAttachment({ file, onRemove }: { file: PendingImage; onRemove: (id: string) => void }) {
  return (
    <button
      type="button"
      className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full text-10 text-white opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      style={{ backgroundColor: 'var(--file-remove-bg)' }}
      onClick={(event) => {
        event.stopPropagation();
        onRemove(file.id);
      }}
      aria-label={`Remove ${file.name}`}
    >
      &times;
    </button>
  );
}

function ThumbnailItem({
  file,
  onRemove,
  onUpdate,
}: {
  file: AttachedFile;
  onRemove: (id: string) => void;
  onUpdate: (id: string, patch: Partial<AttachedFile>) => void;
}) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const thumbRef = useRef<HTMLDivElement>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);

  const [lightbox, setLightbox] = useState<{ id: string; src: string } | null>(null);
  const [textLightboxOpen, setTextLightboxOpen] = useState(false);
  const [thumbNaturalSize, setThumbNaturalSize] = useState<{
    src: string;
    width: number;
    height: number;
  } | null>(null);
  const isDownloadOnly =
    isDangerousAttachmentName(file.name) || isDangerousAttachmentName(file.path);

  useLayoutEffect(() => {
    if (isHovered && file.category !== 'image' && thumbRef.current) {
      const rect = thumbRef.current.getBoundingClientRect();
      setPopoverPos({
        top: rect.top,
        left: rect.left + rect.width / 2,
      });
    } else {
      setPopoverPos(null);
    }
  }, [file.category, isHovered]);

  const handleOpenPreview = useCallback(async () => {
    setIsHovered(false);
    if (file.category === 'image') {
      const src = imageSource(file);
      if (src) setLightbox({ id: file.id, src });
      return;
    }
    if (isDownloadOnly) return;
    if (!file.path) return;
    if (!(await shouldOpenTextLightbox(file.path))) return;
    setTextLightboxOpen(true);
  }, [file, isDownloadOnly]);

  const isImageThumb = file.category === 'image' && Boolean(file.url || file.base64);
  const annotationSize = file.annotationStrokes?.length ? file.annotationImageSize : undefined;
  const needsOriginalSize = file.annotationStrokes?.length && !annotationSize;
  const source = imageSource(file);
  const imageUnavailable = isImageThumb && !source;
  const previewDisabled = isDownloadOnly || imageUnavailable;
  const legacy = usePreviewDimensions(needsOriginalSize ? source : undefined);
  const largeLegacy = legacy && legacy !== 'failed' && isLargeImage(legacy) ? legacy : null;
  const thumbSrc = legacy === undefined ? undefined :
    source && (!needsOriginalSize || largeLegacy || legacy === 'failed') ? composerImagePreviewUrl(source, 'thumb') : source;
  const hoverSrc = source && thumbNaturalSize && thumbNaturalSize.src === thumbSrc &&
    Math.max(thumbNaturalSize.width, thumbNaturalSize.height) === LARGE_IMAGE_THUMB_EDGE
    ? composerImagePreviewUrl(source) : thumbSrc;
  const thumbSize =
    thumbNaturalSize && thumbNaturalSize.src === thumbSrc && thumbNaturalSize.width > 0 && thumbNaturalSize.height > 0
      ? annotationSize ?? (largeLegacy ? orientedSize(largeLegacy, thumbNaturalSize) : thumbNaturalSize)
      : null;
  const thumbCrop =
    thumbSize && file.annotationStrokes ? cropBox(file.annotationStrokes, thumbSize) : null;
  const extLabel = file.ext.replace('.', '').toUpperCase();
  const [liveByteSize, setLiveByteSize] = useState<number | null>(null);
  const shownSize = liveByteSize ?? file.size;
  const hasSize =
    Number.isFinite(shownSize) && (liveByteSize !== null ? shownSize >= 0 : shownSize > 0);
  const metaLine = [extLabel || null, hasSize ? formatBytes(shownSize) : null]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <div
        ref={thumbRef}
        className="group relative shrink-0"
        style={isImageThumb ? { width: 56, height: 56 } : { height: 56, maxWidth: 220 }}
        title={imageUnavailable ? t('chat.imageMissing.unavailable') : undefined}
        onPointerEnter={() => setIsHovered(true)}
        onPointerLeave={() => setIsHovered(false)}
      >
        <button
          type="button"
          className={cn(
            'h-full w-full border-0 bg-transparent p-0 text-left',
            previewDisabled ? 'cursor-default' : 'cursor-pointer',
          )}
          onClick={handleOpenPreview}
          disabled={previewDisabled}
          aria-label={
            imageUnavailable
              ? `${file.name}, ${t('chat.imageMissing.unavailable')}`
              : isDownloadOnly
              ? t('chat.userMessage.attachmentAttachedAria', { name: file.name })
              : `Preview ${file.name}`
          }
        >
          {file.category === 'image' && (file.url || file.base64) ? (
            <span className="relative block h-full w-full overflow-hidden rounded-lg">
              <span
                className="absolute left-0 top-0 block h-full w-full"
                style={thumbCrop && thumbSize ? croppedThumbStyle(thumbCrop, thumbSize) : undefined}
              >
                {thumbSrc && <img
                  src={thumbSrc}
                  decoding="async"
                  alt={file.name}
                  className="h-full w-full object-cover"
                  draggable={false}
                  onError={() => setThumbNaturalSize({ src: thumbSrc, width: 0, height: 0 })}
                  onLoad={(event) => {
                    setThumbNaturalSize({
                      src: thumbSrc,
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    });
                  }}
                />}
                {(!thumbSrc || thumbNaturalSize?.src !== thumbSrc || thumbNaturalSize.width === 0) && <ImagePlaceholder busy={Boolean(thumbSrc) && thumbNaturalSize?.src !== thumbSrc} />}
                {file.annotationStrokes?.length && thumbSize ? (
                  <span className="pointer-events-none absolute inset-0" aria-hidden>
                    <AnnotationStrokesSvg
                      strokes={thumbCrop ? annotationInkMarks(file.annotationStrokes) : file.annotationStrokes}
                      naturalWidth={thumbSize.width}
                      naturalHeight={thumbSize.height}
                      preserveAspectRatio="xMidYMid slice"
                      className="block h-full w-full"
                    />
                  </span>
                ) : null}
              </span>
              {file.annotationStrokes && file.annotationStrokes.length > 0 ? (
                <span
                  className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full"
                  style={{ backgroundColor: 'var(--annotation-accent)' }}
                  aria-hidden
                >
                  {annotationCropMark(file.annotationStrokes) ? (
                    <Crop className="h-2.5 w-2.5 text-white" />
                  ) : (
                    <Pen className="h-2.5 w-2.5 text-white" />
                  )}
                </span>
              ) : null}
            </span>
          ) : (
            <div
              className="flex h-full w-full items-center gap-2 rounded-xl px-2"
              style={{ backgroundColor: 'var(--surface-chip)' }}
            >
              <span
                className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              >
                <AttachmentTypeThumb file={file} onByteSize={setLiveByteSize} />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-xs" style={{ color: 'var(--text-primary)' }}>
                  {file.name}
                </span>
                {metaLine ? (
                  <span className="truncate text-11" style={{ color: 'var(--text-secondary)' }}>
                    {metaLine}
                  </span>
                ) : null}
              </span>
            </div>
          )}
        </button>

        <RemoveAttachment file={file} onRemove={onRemove} />

        {file.category === 'image' && hoverSrc && !(thumbNaturalSize?.src === thumbSrc && thumbNaturalSize?.width === 0) ? (
          <ImageHoverPreview
            open={isHovered}
            anchorRef={thumbRef}
            src={hoverSrc}
            alt={file.name}
            annotationStrokes={file.annotationStrokes}
            annotationImageSize={annotationSize ?? (largeLegacy ? thumbSize ?? undefined : undefined)}
          />
        ) : null}
        {isHovered &&
          popoverPos &&
          file.category !== 'image' &&
          createPortal(
            <div
              className="pointer-events-none fixed z-50 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs"
              style={{
                top: popoverPos.top - 10,
                left: popoverPos.left,
                transform: 'translate(-50%, -100%)',
                backgroundColor: 'var(--tooltip-bg)',
                color: 'var(--tooltip-text)',
              }}
            >
              {file.path}
            </div>,
            document.body,
          )}
      </div>
      {lightbox && lightbox.id === file.id && (
        <ImageLightbox
          src={lightbox.src}
          composerThumbnailSize={
            source === lightbox.src && thumbNaturalSize && thumbNaturalSize.src === thumbSrc &&
            thumbNaturalSize.width > 0 && thumbNaturalSize.height > 0 ? thumbNaturalSize : undefined
          }
          openingId={file.id}
          onClose={() => setLightbox(null)}
          annotationEdit={
            file.category === 'image' && (file.url || file.base64)
              ? {
                  initialStrokes: file.annotationStrokes,
                  onSave: (result) => applyAnnotationEdit(file, result, onUpdate),
                }
              : undefined
          }
        />
      )}
      {textLightboxOpen && (
        <TextLightbox
          filePath={file.path}
          fileName={file.name}
          onClose={() => setTextLightboxOpen(false)}
        />
      )}
    </>
  );
}
