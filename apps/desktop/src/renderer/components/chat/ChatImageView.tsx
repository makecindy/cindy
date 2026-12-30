import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import {
  resolveUserImageTileGeometry,
  userImageTileMinWidth,
  type UserImageNaturalSize,
} from '@cindy/maker-shared/user-image-strip';
import { CHAT_FOCUS_CLASS } from './chatChrome';
import { useId, useRef, useState } from 'react';
import { Box, Copy, FolderOpen, Maximize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { extractIpcError } from '@/utils/ipcError';
import { useMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { ImageLightbox } from './ImageLightbox';
import { MediaSidebarAction } from './MediaSidebarAction';
import type { GalleryOccurrence } from './ImageGalleryContext';
import { useImageClipboard } from './useImageClipboard';
import { ImageQrMenuItems, useImageContextMenu } from './ImageQrMenuItems';
import { ModelLightbox } from './ModelLightbox';
import { ImageMissingPlaceholder } from './ImageMissingPlaceholder';
import { ChatLoadingImage } from './ChatLoadingImage';
import { composerImagePreviewUrl, LONG_IMAGE_RATIO } from '../../../shared/composerImagePreview';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { useRemoteMediaErrorRetry } from '@/hooks/useRemoteMediaErrorRetry';
import {
  isRemoteMediaUrl,
  toRemoteMediaManualRetryUrl,
  toRemoteMediaPreviewUrl,
} from '../../../shared/remoteMediaUrl';
import { isLoadableImageSource } from '../../../shared/imageSourcePolicy';
import { useImageLoadFailure } from './useImageLoadFailure';
import type { ToolMediaModelFile } from './AgentActionRow';

export function opensModelViewer(modelFile: ToolMediaModelFile | undefined): boolean {
  return Boolean(modelFile && ['GLB', 'GLTF'].includes(modelFile.format.toUpperCase()));
}

export type ChatImageVariant = 'user-attached' | 'tool-output';

const TILE_SIZE_MEMORY_LIMIT = 400;
const tileSizeMemory = new Map<string, UserImageNaturalSize>();

function rememberTileSize(src: string, size: UserImageNaturalSize): void {
  if (src.length > 512 || size.width <= 0 || size.height <= 0) return;
  tileSizeMemory.set(src, size);
  if (tileSizeMemory.size > TILE_SIZE_MEMORY_LIMIT) {
    const oldest = tileSizeMemory.keys().next().value;
    if (oldest !== undefined) tileSizeMemory.delete(oldest);
  }
}

interface ChatImageViewProps {
  src: string;
  recoverImage?: () => Promise<boolean>;
  resolveImage?: () => Promise<string>;
  filename: string;
  variant: ChatImageVariant;
  modelFile?: ToolMediaModelFile;
  sessionId?: string;
  annotationSourceUrl?: string;
  annotationStrokes?: AnnotationMark[];
  galleryOccurrence?: GalleryOccurrence;
  tileHeight?: number;
}

const VARIANT_STYLES: Record<
  ChatImageVariant,
  {
    style: React.CSSProperties;
    className: string;
  }
> = {
  'user-attached': {
    style: { maxWidth: 280, maxHeight: 180 },
    className: 'rounded-xl object-contain cursor-pointer hover:opacity-90 transition-opacity',
  },
  'tool-output': {
    style: { maxWidth: 'min(100%, 50vw, 480px)', maxHeight: 'min(40vh, 420px)', height: 'auto' },
    className:
      'self-start rounded-xl border border-[var(--msg-tool-card-border)] object-contain cursor-pointer hover:opacity-90 transition-opacity',
  },
};

export function ChatImageView({
  src,
  recoverImage,
  resolveImage,
  filename,
  variant,
  modelFile,
  sessionId,
  annotationSourceUrl,
  annotationStrokes,
  galleryOccurrence,
  tileHeight,
}: ChatImageViewProps) {
  const { t } = useTranslation();
  const { preference: previewPreference } = useMediaPreviewOpenPreference();
  const displaySrc = useRemoteMediaUrl(src, sessionId);
  const [lightboxOpen, setLightboxOpen] = useState<{ kind: 'image' | 'model'; src?: string; forceModal?: boolean } | null>(null);
  const previewTriggerRef = useRef<HTMLImageElement>(null);
  const longImageHintId = useId();
  const [imageSize, setImageSize] = useState<{ src: string; width: number; height: number } | null>(null);
  const tile = variant === 'user-attached' && tileHeight !== undefined && tileHeight > 0;
  const tileSize = !tile
    ? null
    : imageSize?.src === displaySrc
      ? imageSize
      : displaySrc.length <= 512 ? tileSizeMemory.get(displaySrc) : null;
  const tileGeometry = tile ? resolveUserImageTileGeometry(tileSize, tileHeight) : null;
  const tileStyle: React.CSSProperties | undefined = tileGeometry
    ? {
        width: tileGeometry.width,
        height: tileGeometry.height,
        minWidth: `min(100%, ${userImageTileMinWidth(tileGeometry.width, tileGeometry.height)}px)`,
        flex: '0 1 auto',
      }
    : undefined;
  const tileCropped = Boolean(
    tileGeometry?.anchor === 'top' && tileSize && tileSize.height / tileSize.width > LONG_IMAGE_RATIO,
  );
  const longImage =
    !tile && variant === 'user-attached' && !modelFile &&
    imageSize?.src === displaySrc && imageSize.width > 0 &&
    imageSize.height / imageSize.width > LONG_IMAGE_RATIO;
  const closePreview = () => {
    setLightboxOpen(null);
    previewTriggerRef.current?.focus({ preventScroll: true });
  };
  const remote = isRemoteMediaUrl(displaySrc);
  const { errored, onLoadError, retry: retryRemote, manualRetryToken } = useRemoteMediaErrorRetry(displaySrc);
  const localFailure = useImageLoadFailure(remote ? undefined : displaySrc);
  const recoveryAttempted = useRef(false);
  const recoveryInFlight = useRef(false);
  function retryLocalImage() {
    if (!recoverImage || recoveryInFlight.current) return;
    recoveryInFlight.current = true;
    void recoverImage().then(recovered => { if (recovered) localFailure.retry(); }, () => undefined)
      .finally(() => { recoveryInFlight.current = false; });
  }
  const loadable = isLoadableImageSource(displaySrc);
  const imageStatus = !loadable ? 'unavailable' : remote ? (errored ? 'unavailable' : null) : localFailure.status;
  const { menuPos, openMenu, closeMenu } = useImageContextMenu(modelFile ? '' : displaySrc, displaySrc);
  const [modelPending, setModelPending] = useState<'open' | 'reveal' | null>(null);

  const { canCopy, canReveal: canRevealInFolder, copyImage, revealImage } = useImageClipboard(displaySrc, resolveImage);

  if (imageStatus) {
    const placeholder = (
      <ImageMissingPlaceholder
        filename={filename}
        status={imageStatus}
        onRetry={!loadable ? undefined : remote ? retryRemote : recoverImage ? retryLocalImage : localFailure.canRetry ? localFailure.retry : undefined}
        compact={tile}
      />
    );
    return tile ? (
      <span data-user-image-tile="" data-tile-state="failed" className="relative block" style={tileStyle}>
        {placeholder}
      </span>
    ) : placeholder;
  }

  const { style, className } = VARIANT_STYLES[variant];
  const previewSrc = remote ? toRemoteMediaPreviewUrl(displaySrc) : composerImagePreviewUrl(displaySrc);
  const inlineSrc =
    remote && manualRetryToken
      ? toRemoteMediaManualRetryUrl(previewSrc, manualRetryToken)
      : previewSrc;
  const tileImageStyle: React.CSSProperties | undefined = tileGeometry
    ? {
        position: 'absolute', inset: 0, width: '100%', height: '100%',
        objectFit: tileGeometry.fit === 'natural' ? 'scale-down' : 'cover',
        objectPosition: tileGeometry.anchor,
      }
    : undefined;
  const describedBy = longImage || tileCropped ? longImageHintId : undefined;

  const showMenu = modelFile !== undefined || canCopy || canRevealInFolder;

  async function handleCopyImage(): Promise<void> {
    closeMenu();
    await copyImage();
  }

  async function handleRevealInFolder(): Promise<void> {
    closeMenu();
    await revealImage();
  }

  async function handleModelAction(action: 'open' | 'reveal'): Promise<void> {
    if (!modelFile || modelPending) return;
    setModelPending(action);
    try {
      if (action === 'open') {
        await window.electronAPI.openMediaWithDefaultApp({ url: modelFile.url });
      } else {
        const res = await window.electronAPI.showItemInFolder({ url: modelFile.url });
        if (!res.success) {
          toast.error(res.error ?? t('chat.media.openFolderFailed'));
        }
      }
    } catch (err) {
      toast.error(
        extractIpcError(err)?.message ??
          (action === 'open'
            ? t('chat.media.openModelFailed', 'Failed to open model')
            : t('chat.media.openFolderFailed')),
      );
    } finally {
      setModelPending(null);
      closeMenu();
    }
  }

  return (
    <>
      <span
        className={
          tile
            ? cn(
                'relative block overflow-hidden rounded-xl bg-[var(--surface-chip)]',
                'transition-[width,min-width] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
              )
            : longImage ? 'relative inline-flex min-w-0 max-w-full' : 'contents'
        }
        style={tile ? tileStyle : longImage ? { width: 240, aspectRatio: '1' } : undefined}
        {...(tileGeometry
          ? { 'data-user-image-tile': '', 'data-tile-fit': tileGeometry.fit, 'data-tile-anchor': tileGeometry.anchor }
          : {})}
      >
        <ChatLoadingImage
          ref={previewTriggerRef}
          src={inlineSrc}
          alt={filename}
          placeholderClassName={tile ? 'absolute inset-0' : undefined}
          style={tileImageStyle ?? (longImage ? {
            position: 'absolute', inset: 0,
            width: '100%', height: '100%',
            objectFit: 'cover', objectPosition: 'top',
          } : style)}
          aria-describedby={describedBy}
          onLoad={(event) => {
            recoveryAttempted.current = false;
            const image = event.currentTarget;
            if (!image.isConnected) return;
            const size = { width: image.naturalWidth, height: image.naturalHeight };
            if (tile) rememberTileSize(displaySrc, size);
            setImageSize({ src: displaySrc, ...size });
          }}
          className={tile
            ? 'cursor-pointer rounded-xl hover:opacity-90 transition-opacity motion-reduce:transition-none'
            : cn(className, CHAT_FOCUS_CLASS, 'motion-reduce:transition-none')}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.currentTarget.click();
            }
          }}
          draggable={false}
          data-gallery-src={displaySrc}
          onClick={() => {
            const next = opensModelViewer(modelFile) ? 'model' : 'image';
            if (resolveImage) {
              void resolveImage().then(resolved => setLightboxOpen({ kind: next, src: resolved }), () => undefined);
            } else setLightboxOpen({ kind: next });
          }}
          onContextMenu={(e) => void openMenu(e, showMenu, resolveImage)}
          onError={remote ? onLoadError : () => {
            localFailure.onError();
            if (!recoverImage || recoveryAttempted.current) return;
            recoveryAttempted.current = true;
            retryLocalImage();
          }}
        />
        {longImage && (
          <span
            id={longImageHintId}
            data-share-exclude
            className="pointer-events-none absolute bottom-2 left-2 right-2 w-fit max-w-[calc(100%_-_16px)] rounded-full bg-[var(--surface-elevated)] px-2 py-1 text-12 leading-[1.33] text-[var(--text-primary)]"
          >
            {t('chat.media.longImagePreview')}
          </span>
        )}
        {tileCropped && (
          <span id={longImageHintId} data-share-exclude className="sr-only">
            {t('chat.media.longImagePreview')}
          </span>
        )}
      </span>
      {(showMenu || menuPos) && (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open && modelPending) return;
            if (!open) closeMenu();
          }}
        >
          <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
          <DropdownMenuContent align="start" sideOffset={2}>
            {showMenu && <DownloadImageMenuItem src={displaySrc} resolveSrc={resolveImage} />}
            {modelFile ? (
              <>
                {opensModelViewer(modelFile) &&
                  (previewPreference === 'sidebar' ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        closeMenu();
                        setLightboxOpen({ kind: 'model', forceModal: true });
                      }}
                    >
                      <Maximize2 className="mr-2 h-4 w-4" />
                      {t('chat.markdownRenderer.openInPopupPreview')}
                    </DropdownMenuItem>
                  ) : (
                    <MediaSidebarAction menuItem kind="model" src={modelFile.url} poster={displaySrc} sessionId={sessionId} />
                  ))}
                <DropdownMenuItem
                  disabled={modelPending !== null}
                  onSelect={(e) => {
                    e.preventDefault();
                    void handleModelAction('open');
                  }}
                >
                  {modelPending === 'open' ? (
                    <Spinner size={16} className="mr-2" />
                  ) : (
                    <Box className="mr-2 h-4 w-4" />
                  )}
                  {t('chat.media.openModel', 'Open model')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={modelPending !== null}
                  onSelect={(e) => {
                    e.preventDefault();
                    void handleModelAction('reveal');
                  }}
                >
                  {modelPending === 'reveal' ? (
                    <Spinner size={16} className="mr-2" />
                  ) : (
                    <FolderOpen className="mr-2 h-4 w-4" />
                  )}
                  {t('chat.media.revealModel', 'Reveal model in folder')}
                </DropdownMenuItem>
              </>
            ) : (
              <>
                {showMenu && (previewPreference === 'sidebar' ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      closeMenu();
                      if (resolveImage) {
                        void resolveImage().then(
                          (resolved) => setLightboxOpen({ kind: 'image', src: resolved, forceModal: true }),
                          () => undefined,
                        );
                      } else setLightboxOpen({ kind: 'image', forceModal: true });
                    }}
                  >
                    <Maximize2 className="mr-2 h-4 w-4" />
                    {t('chat.markdownRenderer.openInPopupPreview')}
                  </DropdownMenuItem>
                ) : (
                  <MediaSidebarAction menuItem kind="image" src={displaySrc} filename={filename} sessionId={sessionId} resolveSrc={resolveImage} />
                ))}
                {canCopy && (
                  <DropdownMenuItem onClick={handleCopyImage}>
                    <Copy className="mr-2 h-4 w-4" />
                    {t('chat.media.copyImage')}
                  </DropdownMenuItem>
                )}
                {canRevealInFolder && (
                  <DropdownMenuItem onClick={handleRevealInFolder}>
                    <FolderOpen className="mr-2 h-4 w-4" />
                    {t('chat.media.revealImage')}
                  </DropdownMenuItem>
                )}
                {menuPos?.qr && <ImageQrMenuItems qr={menuPos.qr} />}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {lightboxOpen?.kind === 'image' &&
        (annotationSourceUrl && annotationStrokes?.length && displaySrc === src ? (
          <ImageLightbox
            filename={filename}
            sessionId={sessionId}
            src={annotationSourceUrl}
            initialStrokes={annotationStrokes}
            annotationFallbackSrc={displaySrc}
            galleryOccurrence={galleryOccurrence}
            enableGallery
            forceModal={lightboxOpen.forceModal}
            onClose={closePreview}
          />
        ) : (
          <ImageLightbox
            filename={filename}
            sessionId={sessionId}
            src={lightboxOpen.src ?? displaySrc}
            resolveOpeningSource={recoverImage ? resolveImage : undefined}
            galleryOccurrence={galleryOccurrence}
            enableGallery
            forceModal={lightboxOpen.forceModal}
            onClose={closePreview}
          />
        ))}
      {lightboxOpen?.kind === 'model' && modelFile && (
        <ModelLightbox
          sessionId={sessionId}
          source={{ kind: 'blob', url: modelFile.url, poster: displaySrc }}
          forceModal={lightboxOpen.forceModal}
          onClose={closePreview}
        />
      )}
    </>
  );
}
