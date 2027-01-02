import { usePreviewFocusReturn } from './PreviewChrome';

import { saveImageAs } from './DownloadImageMenuItem';
import { useImageClipboard } from './useImageClipboard';
import {
  canOpenMediaInSidebar,
  MediaSidebarAction,
  mediaSidebarFallbackKey,
  openMediaInSidebar,
} from './MediaSidebarAction';
import { useAutoOpenInSidebar, useAutoSidebarPreviewDisabled } from './SidebarPreviewAction';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import {
  Minus,
  Plus,
  Maximize,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  MessageSquarePlus,
  Pen,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { imageThumbnailUrl } from '@/lib/mediaThumbnail';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { extractIpcError } from '@/utils/ipcError';
import { getMimeType, extractExt, type AttachedFile } from '@/lib/fileTypes';
import {
  blobToDataUrl,
  burnInAnnotations,
  isImageBytesReachable,
  loadImageSourceBase64,
} from '@/lib/annotationBurnIn';
import {
  isRemoteMediaUrl,
  nextRemoteMediaManualRetryToken,
  parseRemoteMediaUrl,
  toRemoteMediaManualRetryUrl,
  toRequestedRemoteMediaUrl,
} from '../../../shared/remoteMediaUrl';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { openFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { composerDraftKeyForRightSidebarSession } from '@/features/cc-agent/newMakerDraftRightSidebar';
import {
  ANNOTATION_MARK_INKS,
  annotationCropMark,
  cloneAnnotationMark,
} from '@cindy/maker-shared/image-annotation-marks';
import type { AnnotationStroke } from './lightboxAnnotations';
import type { ImageSize, PixelPoint } from './annotationMarks';
import {
  AnnotationEditor,
  annotationTargetKind,
  annotationTargetStyle,
  canFillAnnotation,
  type PointerReach,
} from './annotationEditor';
import { readAnnotationPreference, saveAnnotationPreference } from './annotationPreference';
import { AnnotationLayer, MIDDLE_HANDLE_MIN_EDGE_PX } from './AnnotationLayer';
import {
  ANNOTATION_TOOL_KEYS,
  AnnotationCropToggle,
  AnnotationStyleBar,
  AnnotationTools,
  AnnotationVisibilityButton,
} from './AnnotationToolbar';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getDraft, saveDraft, trackPendingDraftAttachment } from '@/lib/composerDraftStore';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useChatSessionFile } from './ChatSessionFileContext';
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_WHEEL_IDLE_MS,
  LIGHTBOX_ZOOM_STEP,
  clampScale,
  createWheelSourceTracker,
  imageLightboxWheelIntent,
  type LightboxViewport,
  normalizeWheelDelta,
  wheelZoomFactor,
  zoomAtPoint,
} from './lightboxGestures';
import {
  galleryOpeningByTarget,
  galleryOpeningIndex,
  ImageGalleryContext,
  ImageGalleryScopeContext,
  type GalleryImage,
  type GalleryOccurrence,
} from './ImageGalleryContext';
import { containImageSize } from './imageDisplaySize';
import { LargeImageDetail, orientedSize, usePreviewDimensions } from './LargeImageDetail';
import { composerImagePreviewUrl, isLargeImage, LARGE_IMAGE_THUMB_EDGE } from '../../../shared/composerImagePreview';
import { useWorkspaceMediaPath } from './useWorkspaceMediaPath';
import { fitThumbnail, useImageThumbnail } from './useImageThumbnail';
import {
  ActivePreviewCollection,
  AttachmentCollectionPreview,
  useOpeningCollection,
} from './AttachmentCollection';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewHeader,
  PreviewFooter,
  PreviewButton as LightboxToolbarButton,
  PreviewScrim,
  previewPanelSize,
} from './PreviewChrome';
import { previewAdjacentIndex, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const IMAGE_MIN_SCALE = 1;
const IMAGE_DOUBLE_CLICK_SCALE = 2;
const DRAG_CLICK_SUPPRESS_PX = 4;
const FIT_VIEWPORT: LightboxViewport = { scale: 1, tx: 0, ty: 0 };

const log = createLogger('ImageLightbox');

const HIDE_HOLD_MS = 300;
const FOOTER_BASE_HEIGHT = 80;
const TOOL_BY_KEY = new Map(
  Object.entries(ANNOTATION_TOOL_KEYS).map(([tool, key]) => [
    key.toLowerCase(),
    tool as keyof typeof ANNOTATION_TOOL_KEYS,
  ]),
);

function keyboardLetter(event: KeyboardEvent): string {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase();
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : event.key;
}

const EMPTY_STROKES: readonly AnnotationStroke[] = [];

function editableItemStrokes(
  item: GalleryImage | undefined,
  failedSources: ReadonlySet<string>,
): readonly AnnotationStroke[] {
  if (!item?.annotationSourceUrl || !item.annotationStrokes?.length) return EMPTY_STROKES;
  return failedSources.has(item.annotationSourceUrl) ? EMPTY_STROKES : item.annotationStrokes;
}

function isSpacePanExemptTarget(target: EventTarget | null): boolean {
  if (isEditableKeyboardTarget(target)) return true;
  return (
    target instanceof Element &&
    target.closest('button, a[href], [role="button"], [role="menuitem"], [role="checkbox"]') !==
      null
  );
}

const FOOTER_SIDE_PADDING = 32;
const FOOTER_GROUP_GAP = 25;
const COMPACT_CROP_TOGGLE_SAVING = 14;

type AnnotationToolbarLayout = 'row' | 'stacked' | 'compact';

function annotationToolbarLayout(footer: HTMLElement): AnnotationToolbarLayout {
  const widthOf = (group: string) =>
    footer.querySelector<HTMLElement>(`[data-annotation-toolbar-group="${group}"]`)?.offsetWidth ??
    0;
  const label = footer.querySelector<HTMLElement>('[data-annotation-crop-label].sr-only');
  const collapsed = label ? label.scrollWidth + COMPACT_CROP_TOGGLE_SAVING : 0;
  const available = footer.clientWidth - FOOTER_SIDE_PADDING;
  const outer = widthOf('zoom') + FOOTER_GROUP_GAP + widthOf('actions') + collapsed;
  if (available <= 0 || outer + FOOTER_GROUP_GAP + widthOf('tools') <= available) return 'row';
  return outer <= available ? 'stacked' : 'compact';
}

function isMacPlatform(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
}

interface ImageLightboxProps {
  trackPresence?: boolean;
  openingId?: string;
  composerThumbnailSize?: ImageSize;
  src: string;
  resolveOpeningSource?: () => Promise<string>;
  filename?: string;
  caption?: string;
  onClose: () => void;
  galleryId?: string;
  galleryTarget?: string;
  galleryOccurrence?: GalleryOccurrence;
  enableGallery?: boolean;
  sessionId?: string;
  annotationEdit?: {
    initialStrokes?: readonly AnnotationStroke[];
    onSave: (result: { strokes: AnnotationStroke[]; imageSize?: ImageSize }) => void | Promise<void>;
  };
  initialStrokes?: readonly AnnotationStroke[];
  annotationFallbackSrc?: string;
  autoAnnotate?: boolean;
  forceModal?: boolean;
}

function xdtFileUrlToPath(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    return new URL(url).searchParams.get('path');
  } catch {
    return null;
  }
}

function legacyMediaIpcParams(src: string): { url?: string; filePath?: string } {
  const filePath = xdtFileUrlToPath(src);
  return filePath ? { filePath } : { url: src };
}

const DIRECT_CACHEABLE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const DIRECT_CACHEABLE_DATA_RE = /^data:image\/(png|jpeg|gif|webp);base64,/i;

function mediaActionCapabilities(src: string, hasSession: boolean) {
  const isImageCache = src.startsWith('xdt-image://') || src.startsWith('cindy-media://');
  const localFilePath = xdtFileUrlToPath(src);
  const isLocalMedia = isImageCache || localFilePath !== null;
  const isHttp = /^https?:\/\//.test(src);
  const isRemoteMedia = src.startsWith('cindy-remote-media://');
  const bytesReachable = isImageBytesReachable(src);
  return {
    canCopy: bytesReachable,
    canReveal: isLocalMedia,
    canOpenWith: isLocalMedia || isRemoteMedia,
    canSaveAs: bytesReachable,
    canSendToChat: hasSession && bytesReachable,
    canOpenInBrowser: isHttp,
  };
}

function isDirectCacheable(src: string): boolean {
  if (
    src.startsWith('xdt-image://') ||
    src.startsWith('cindy-media://') ||
    src.startsWith('cindy-remote-media://')
  )
    return true;
  if (/^https?:\/\//.test(src)) return true;
  if (DIRECT_CACHEABLE_DATA_RE.test(src)) return true;
  const localFilePath = xdtFileUrlToPath(src);
  return (
    localFilePath !== null && DIRECT_CACHEABLE_EXTS.has(extractExt(localFilePath).toLowerCase())
  );
}

function useGalleryImageSrc(item: GalleryImage): { src: string; revision: number } {
  const workspace = item.workspace;
  const resolved = useWorkspaceMediaPath(workspace?.path, workspace?.workingDir ?? '', Boolean(workspace));
  const { revision } = resolved;
  if (!workspace || resolved.pending) return { src: item.src, revision };
  return { src: workspace.address(resolved.src) ?? item.src, revision };
}

export function ImageLightbox(props: ImageLightboxProps) {
  const { t } = useTranslation();
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const file = useChatSessionFile();
  const target = useSidebarTargetSessionId(file.disableFileSidebar ? undefined : props.sessionId ?? file.sessionId);
  const hasAnnotatedFallback = Boolean(props.initialStrokes?.length && props.annotationFallbackSrc);
  const autoSrc = hasAnnotatedFallback ? props.annotationFallbackSrc! : props.src;
  const autoResolve = hasAnnotatedFallback ? undefined : props.resolveOpeningSource;
  const suppressModal = useAutoOpenInSidebar({
    enabled:
      !props.forceModal &&
      !props.autoAnnotate &&
      !props.annotationEdit &&
      !disabled &&
      !collection &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      Boolean(target) &&
      canOpenMediaInSidebar({ kind: 'image', src: autoSrc, resolveSrc: autoResolve }),
    open: (isCurrent) =>
      openMediaInSidebar({
        target: target!,
        kind: 'image',
        src: autoSrc,
        filename: props.filename,
        resolveSrc: autoResolve,
        isCurrent,
        fallbackName: t(mediaSidebarFallbackKey('image')),
      }),
    onOpened: props.onClose,
  });
  const items = useOpeningCollection(props.annotationFallbackSrc ?? props.src, props.openingId);
  const sessionImages = useContext(ImageGalleryContext);
  const scope = useContext(ImageGalleryScopeContext);
  const [browsesSession] = useState(
    () =>
      props.enableGallery === true &&
      galleryOpeningIndex(sessionImages, {
        src: props.annotationFallbackSrc ?? props.src,
        galleryId: props.galleryId,
        target: props.galleryTarget,
        occurrence: props.galleryOccurrence,
        scope,
      }) >= 0,
  );
  if (suppressModal) return null;
  return items && !browsesSession ? (
    <AttachmentCollectionPreview
      items={items}
      source={props.annotationFallbackSrc ?? props.src}
      onClose={props.onClose}
      initial={<ImageLightboxContent {...props} enableGallery={false} trackPresence={false} />}
    />
  ) : (
    <ImageLightboxContent {...props} />
  );
}

function ImageLightboxContent({
  src,
  composerThumbnailSize,
  resolveOpeningSource,
  filename,
  caption,
  onClose,
  enableGallery = false,
  galleryId,
  galleryTarget,
  galleryOccurrence,
  sessionId: sessionIdProp,
  annotationEdit,
  initialStrokes,
  annotationFallbackSrc,
  autoAnnotate = false,
  trackPresence,
}: ImageLightboxProps) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  const sessionImages = useContext(ImageGalleryContext);
  const galleryScope = useContext(ImageGalleryScopeContext);
  const { sessionId: contextSessionId, workingDir } = useChatSessionFile();
  const chatSessionId = sessionIdProp ?? contextSessionId;
  const sidebarTargetSessionId = useSidebarTargetSessionId(chatSessionId);
  const [isVisible, setIsVisible] = useState(false);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const [manualRetry, setManualRetry] = useState<{ load: string; token: string } | null>(null);
  const [gallery] = useState<{ items: readonly GalleryImage[]; start: number }>(() => {
    const single: GalleryImage =
      annotationFallbackSrc && !annotationEdit && initialStrokes?.length
        ? { src: annotationFallbackSrc, annotationSourceUrl: src, annotationStrokes: initialStrokes }
        : { src, caption };
    if (!enableGallery) return { items: [single], start: 0 };
    const opening = {
      src: single.src,
      galleryId,
      target: galleryTarget,
      occurrence: galleryOccurrence,
      scope: galleryScope,
    };
    const start = galleryOpeningIndex(sessionImages, opening);
    if (!sessionImages || start < 0) return { items: [single], start: 0 };
    const matched = sessionImages[start]!;
    if (single.annotationSourceUrl && !matched.annotationSourceUrl) {
      const items = [...sessionImages];
      items[start] = { ...matched, ...single };
      return { items, start };
    }
    if (matched.src === src || !galleryOpeningByTarget(matched, opening))
      return { items: sessionImages, start };
    const items = [...sessionImages];
    items[start] = { ...matched, src, workspace: undefined };
    return { items, start };
  });
  const galleryItems = gallery.items;
  const [index, setIndex] = useState<number>(gallery.start);
  const hasMultiple = galleryItems.length > 1;
  const currentItem = galleryItems[index] ?? { src };
  const [isAnnotating, setIsAnnotating] = useState(autoAnnotate);
  const captionRef = useRef<HTMLParagraphElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const [footerHeight, setFooterHeight] = useState(0);
  const [toolbarLayout, setToolbarLayout] = useState<AnnotationToolbarLayout>('row');
  const toolsStacked = toolbarLayout !== 'row';
  const hasTallFooter = Boolean(currentItem.caption) || isAnnotating;
  const imageBottomInset = hasTallFooter
    ? Math.max(0, footerHeight + 8 - FOOTER_BASE_HEIGHT)
    : 0;
  useLayoutEffect(() => {
    const footer = footerRef.current;
    if (!hasTallFooter || !footer) return;
    const measure = () => {
      setFooterHeight(footer.offsetHeight);
      setToolbarLayout(annotationToolbarLayout(footer));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(footer, { box: 'border-box' });
    return () => observer.disconnect();
  }, [hasTallFooter, isAnnotating]);
  const [failedAnnotationSources, setFailedAnnotationSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const failedAnnotationSourcesRef = useRef(failedAnnotationSources);
  failedAnnotationSourcesRef.current = failedAnnotationSources;
  const itemImage = useGalleryImageSrc(currentItem);
  const annotatedStrokes = editableItemStrokes(currentItem, failedAnnotationSources);
  const baseSrc =
    annotatedStrokes.length > 0 && currentItem.annotationSourceUrl
      ? currentItem.annotationSourceUrl
      : itemImage.src;
  const baseLoad = itemImage.revision + ':' + baseSrc;
  const [recoveredImage, setRecoveredImage] = useState<{
    index: number; baseLoad: string; src: string;
  } | null>(null);
  const currentSrc =
    recoveredImage?.index === index && recoveredImage.baseLoad === baseLoad
      ? recoveredImage.src
      : baseSrc;
  const currentLoad = `${itemImage.revision}:${currentSrc}`;
  const ordinaryThumbnail = currentSrc === src && composerThumbnailSize && !isLargeImage(composerThumbnailSize) &&
    Math.max(composerThumbnailSize.width, composerThumbnailSize.height) !== LARGE_IMAGE_THUMB_EDGE;
  const dimensions = usePreviewDimensions(ordinaryThumbnail ? undefined : currentSrc, retryVersion);
  const largeSize = dimensions && dimensions !== 'failed' && isLargeImage(dimensions) ? dimensions : null;
  const displaySrc = largeSize || dimensions === 'failed' ? composerImagePreviewUrl(currentSrc, 'fit') : currentSrc;
  const previewImgSrc = manualRetry?.load === currentLoad && isRemoteMediaUrl(currentSrc)
    ? toRemoteMediaManualRetryUrl(currentSrc, manualRetry.token)
    : dimensions === undefined ? undefined : displaySrc;
  const previewRetryRef = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { previewRetryRef.current = null; }, [index, baseLoad]);
  const isClosingRef = useRef(false);
  const isSendingToChatRef = useRef(false);
  const [isSendingToChat, setIsSendingToChat] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const lastMenuCloseAt = useRef(0);

  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isWheeling, setIsWheeling] = useState(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  useLightboxLayerPresence(trackPresence);
  const viewportRef = useRef<LightboxViewport>(FIT_VIEWPORT);
  const dragStartRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const dragMovedRef = useRef(false);
  const isWheelingRef = useRef(false);
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [editor] = useState(
    () =>
      new AnnotationEditor(
        annotationEdit?.initialStrokes ??
          initialStrokes ??
          gallery.items[gallery.start]?.annotationStrokes ??
          EMPTY_STROKES,
        readAnnotationPreference(),
        saveAnnotationPreference,
      ),
  );
  const hasMarks = useSyncExternalStore(editor.subscribe, () => editor.marks.length > 0);
  const annotateCursor = useSyncExternalStore(editor.subscribe, () => editor.getState().cursor);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceHeldRef = useRef(false);
  const confirmPendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [naturalSize, setNaturalSize] = useState<{ src: string; w: number; h: number } | null>(
    null,
  );
  const [viewportSize, setViewportSize] = useState(() =>
    previewPanelSize({ width: window.innerWidth, height: window.innerHeight }),
  );
  const imgRef = useRef<HTMLImageElement>(null);
  const showsBurnedThumbnail = annotatedStrokes.length > 0 && !annotationCropMark(annotatedStrokes);
  const thumbnail = useImageThumbnail(
    currentSrc,
    imageThumbnailUrl(showsBurnedThumbnail ? itemImage.src : currentSrc),
    imgRef,
  );
  const isAnnotatingRef = useRef(false);
  isAnnotatingRef.current = isAnnotating;

  useEffect(() => {
    if (isAnnotating || !spaceHeldRef.current) return;
    spaceHeldRef.current = false;
    setSpaceHeld(false);
  }, [isAnnotating]);

  useEffect(() => {
    const updateViewportSize = () => {
      setViewportSize(previewPanelSize({ width: window.innerWidth, height: window.innerHeight }));
    };
    window.addEventListener('resize', updateViewportSize);
    return () => window.removeEventListener('resize', updateViewportSize);
  }, []);

  const currentNaturalSize = naturalSize?.src === currentSrc ? naturalSize : null;
  const maxImageWidth = viewportSize.width - 80;
  const maxImageHeight = viewportSize.height - 160 - imageBottomInset;
  const fittedImageSize = currentNaturalSize
    ? containImageSize(
        { width: currentNaturalSize.w, height: currentNaturalSize.h },
        maxImageWidth,
        maxImageHeight,
      )
    : null;
  const thumbnailFrame = thumbnail.size && dimensions !== undefined
    ? fittedImageSize ?? fitThumbnail(
        thumbnail.size,
        dimensions && dimensions !== 'failed' ? orientedSize(dimensions, thumbnail.size) : null,
        maxImageWidth,
        maxImageHeight,
      )
    : null;
  const imageSize = useMemo<ImageSize | null>(
    () =>
      currentNaturalSize && currentNaturalSize.w > 0 && currentNaturalSize.h > 0
        ? { width: currentNaturalSize.w, height: currentNaturalSize.h }
        : null,
    [currentNaturalSize?.w, currentNaturalSize?.h],
  );
  const imageSizeRef = useRef(imageSize);
  useLayoutEffect(() => {
    imageSizeRef.current = imageSize;
    editor.setImageSize(imageSize);
  }, [editor, imageSize]);

  const performDiscardAnnotation = () => {
    if (autoAnnotate) {
      handleClose();
      return;
    }
    drawingPointerIdRef.current = null;
    editor.discard();
    setIsAnnotating(false);
  };

  const hasUnsavedStrokeChanges = (): boolean => editor.hasChanges();

  const confirmDialog = useOptionalConfirmDialog();
  const discardAnnotation = async (): Promise<void> => {
    if (confirmPendingRef.current) return;
    if (!confirmDialog || !hasUnsavedStrokeChanges()) {
      performDiscardAnnotation();
      return;
    }
    confirmPendingRef.current = true;
    let confirmed = false;
    try {
      confirmed = await confirmDialog.confirm({
        title: t('chat.media.annotateDiscardConfirmTitle'),
        description: t('chat.media.annotateDiscardConfirmDescription'),
        confirmText: t('chat.media.annotateDiscardConfirmAction'),
        cancelText: t('chat.media.annotateDiscardConfirmCancel'),
        confirmVariant: 'destructive',
      });
    } finally {
      setTimeout(() => {
        confirmPendingRef.current = false;
      }, 0);
    }
    if (confirmed && mountedRef.current) performDiscardAnnotation();
  };
  const activeCollection = useContext(ActivePreviewCollection);
  const requestClose = async (leave = handleClose) => {
    if (confirmPendingRef.current) return;
    if (!hasUnsavedStrokeChanges()) {
      leave();
      return;
    }
    if (!confirmDialog) return;
    confirmPendingRef.current = true;
    try {
      const canSave = Boolean(annotationEdit || chatSessionId);
      const choice = canSave
        ? await confirmDialog.confirmThree({
            title: t('chat.media.annotateDiscardConfirmTitle'),
            description: t('chat.media.annotateDiscardConfirmDescription'),
            confirmText: t('chat.media.annotateSave'),
            cancelText: t('chat.media.annotateDiscardConfirmCancel'),
            tertiaryText: t('chat.media.annotateDiscardConfirmAction'),
          })
        : (await confirmDialog.confirm({
              title: t('chat.media.annotateDiscardConfirmTitle'),
              confirmText: t('chat.media.annotateDiscardConfirmAction'),
              cancelText: t('chat.media.annotateDiscardConfirmCancel'),
            }))
          ? 'tertiary'
          : 'cancel';
      if (!mountedRef.current) return;
      if (choice === 'tertiary') leave();
      if (choice === 'confirm') {
        if (annotationEdit) await handleAnnotationSave(leave);
        else await handleSendToChat(leave);
      }
    } finally {
      setTimeout(() => {
        confirmPendingRef.current = false;
      }, 0);
    }
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useEffect(() => {
    if (!activeCollection) return;
    activeCollection.beforeLeave.current = (leave) => {
      void requestCloseRef.current(leave);
    };
    return () => {
      activeCollection.beforeLeave.current = null;
    };
  }, [activeCollection?.beforeLeave]);

  const applyViewport = useCallback((next: LightboxViewport) => {
    viewportRef.current = next;
    setScale(next.scale);
    setTranslate({ x: next.tx, y: next.ty });
  }, []);

  const markWheeling = useCallback(() => {
    if (!isWheelingRef.current) {
      isWheelingRef.current = true;
      setIsWheeling(true);
    }
    if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    wheelIdleTimerRef.current = setTimeout(() => {
      isWheelingRef.current = false;
      setIsWheeling(false);
      wheelIdleTimerRef.current = null;
    }, LIGHTBOX_WHEEL_IDLE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    };
  }, []);

  const resetViewport = useCallback(() => {
    applyViewport(FIT_VIEWPORT);
  }, [applyViewport]);

  const zoomBy = useCallback(
    (factor: number) => {
      const current = viewportRef.current;
      const nextScale = clampScale(current.scale * factor, IMAGE_MIN_SCALE, LIGHTBOX_MAX_SCALE);
      if (nextScale === current.scale) return;
      if (nextScale === 1) {
        applyViewport(FIT_VIEWPORT);
        return;
      }
      applyViewport({ ...current, scale: nextScale });
    },
    [applyViewport],
  );

  const indexEffectRanRef = useRef(false);
  useEffect(() => {
    if (!indexEffectRanRef.current) {
      indexEffectRanRef.current = true;
      return;
    }
    resetViewport();
    setIsAnnotating(false);
    drawingPointerIdRef.current = null;
    editor.reset(editableItemStrokes(galleryItems[index], failedAnnotationSourcesRef.current));
    setNaturalSize((size) => (size?.src === currentSrc ? size : null));
  }, [index, resetViewport]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const trackWheelSource = createWheelSourceTracker();
    const onWheel = (e: globalThis.WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && e.target instanceof Node && captionRef.current?.contains(e.target)) return;
      e.preventDefault();
      const current = viewportRef.current;
      const source =
        e.ctrlKey || e.metaKey
          ? 'mouse'
          : trackWheelSource(
              {
                deltaMode: e.deltaMode,
                deltaX: e.deltaX,
                deltaY: e.deltaY,
                shiftKey: e.shiftKey,
                wheelDeltaY: (e as globalThis.WheelEvent & { wheelDeltaY?: number }).wheelDeltaY,
              },
              e.timeStamp,
            );
      const intent = imageLightboxWheelIntent(e, source, current.scale);
      if (intent === 'none') return;
      if (intent === 'pan') {
        markWheeling();
        applyViewport({
          ...current,
          tx: current.tx - normalizeWheelDelta(e.deltaX, e.deltaMode),
          ty: current.ty - normalizeWheelDelta(e.deltaY, e.deltaMode),
        });
        return;
      }
      const rect = overlay.getBoundingClientRect();
      const point = {
        cx: e.clientX - rect.left - rect.width / 2,
        cy: e.clientY - rect.top - (rect.height - imageBottomInset) / 2,
      };
      const next = zoomAtPoint(
        current,
        point,
        wheelZoomFactor(e.deltaY, e.deltaMode),
        IMAGE_MIN_SCALE,
        LIGHTBOX_MAX_SCALE,
      );
      if (next === current) return;
      markWheeling();
      applyViewport(next.scale === 1 ? FIT_VIEWPORT : next);
    };
    overlay.addEventListener('wheel', onWheel, { passive: false });
    return () => overlay.removeEventListener('wheel', onWheel);
  }, [applyViewport, imageBottomInset, markWheeling]);

  function startPan(clientX: number, clientY: number) {
    if (viewportRef.current.scale <= 1) return;
    dragMovedRef.current = false;
    setIsDragging(true);
    const current = viewportRef.current;
    dragStartRef.current = { x: clientX, y: clientY, tx: current.tx, ty: current.ty };
  }

  function handleImageMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    startPan(e.clientX, e.clientY);
  }

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: globalThis.MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (Math.abs(dx) > DRAG_CLICK_SUPPRESS_PX || Math.abs(dy) > DRAG_CLICK_SUPPRESS_PX) {
        dragMovedRef.current = true;
      }
      applyViewport({
        scale: viewportRef.current.scale,
        tx: start.tx + dx,
        ty: start.ty + dy,
      });
    };
    const onUp = () => {
      setIsDragging(false);
      dragStartRef.current = null;
      setTimeout(() => {
        dragMovedRef.current = false;
      }, 0);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [applyViewport, isDragging]);

  function handleImageDoubleClick(e: React.MouseEvent) {
    const current = viewportRef.current;
    if (current.scale !== 1) {
      resetViewport();
      return;
    }
    const overlay = overlayRef.current;
    if (!overlay) return;
    const rect = overlay.getBoundingClientRect();
    const point = {
      cx: e.clientX - rect.left - rect.width / 2,
      cy: e.clientY - rect.top - (rect.height - imageBottomInset) / 2,
    };
    applyViewport(
      zoomAtPoint(current, point, IMAGE_DOUBLE_CLICK_SCALE, IMAGE_MIN_SCALE, LIGHTBOX_MAX_SCALE),
    );
  }

  const drawingPointerIdRef = useRef<number | null>(null);

  function annotatePointer(event: {
    clientX: number;
    clientY: number;
    pointerType?: string;
  }): { at: (clientX: number, clientY: number) => PixelPoint; point: PixelPoint; reach: PointerReach } | null {
    const rect = imgRef.current?.getBoundingClientRect();
    const size = imageSizeRef.current;
    if (!rect || !size || !(rect.width > 0) || !(rect.height > 0)) return null;
    const clamp = (value: number, limit: number) => Math.min(limit, Math.max(0, value));
    const at = (clientX: number, clientY: number) => ({
      x: clamp(((clientX - rect.left) / rect.width) * size.width, size.width),
      y: clamp(((clientY - rect.top) / rect.height) * size.height, size.height),
    });
    const unit = (size.width / rect.width) * (event.pointerType === 'touch' ? 2 : 1);
    return {
      at,
      point: at(event.clientX, event.clientY),
      reach: {
        tolerance: 7 * unit,
        handle: 9 * unit,
        slop: 3 * unit,
        minMiddleHandleEdge: MIDDLE_HANDLE_MIN_EDGE_PX * (size.width / rect.width),
      },
    };
  }

  function handleAnnotateMouseDown(e: React.MouseEvent) {
    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      e.preventDefault();
      startPan(e.clientX, e.clientY);
      return;
    }
    if (e.button === 0) e.preventDefault();
  }

  function handleAnnotatePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || spaceHeldRef.current) return;
    if (drawingPointerIdRef.current !== null) return;
    const pointer = annotatePointer(e);
    if (!pointer) return;
    const result = editor.press(pointer.point, pointer.reach, {
      shift: e.shiftKey,
      canPan: viewportRef.current.scale > 1,
    });
    if (result === 'pan') {
      startPan(e.clientX, e.clientY);
      return;
    }
    if (result !== 'capture') return;
    drawingPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      return;
    }
  }

  function handleAnnotatePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const pointer = annotatePointer(e);
    if (!pointer) return;
    if (drawingPointerIdRef.current === null) {
      if (!isDragging && !spaceHeldRef.current) {
        editor.hover(pointer.point, pointer.reach, e.shiftKey);
      }
      return;
    }
    if (e.pointerId !== drawingPointerIdRef.current) return;
    const steps =
      editor.getState().tool === 'pen' ? (e.nativeEvent.getCoalescedEvents?.() ?? []) : [];
    for (const step of steps.slice(0, -1)) {
      editor.drag(pointer.at(step.clientX, step.clientY), e.shiftKey);
    }
    editor.drag(pointer.point, e.shiftKey);
  }

  function handleAnnotatePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerId !== drawingPointerIdRef.current) return;
    drawingPointerIdRef.current = null;
    editor.release();
  }

  function handleAnnotatePointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerId !== drawingPointerIdRef.current) return;
    drawingPointerIdRef.current = null;
    const rect = imgRef.current?.getBoundingClientRect();
    const size = imageSizeRef.current;
    editor.cancel(rect && size ? rect.width / size.width : 1);
  }

  function handleAnnotateDoubleClick(e: React.MouseEvent) {
    const pointer = annotatePointer(e);
    if (pointer) editor.doublePress(pointer.point, pointer.reach);
  }

  function visibleMarks(): readonly AnnotationStroke[] {
    editor.finishPending();
    const { hidden, marks } = editor.getState();
    return hidden ? EMPTY_STROKES : marks;
  }

  function completeAnnotation() {
    void (annotationEdit ? handleAnnotationSave() : handleSendToChat());
  }

  function handleAnnotateShortcut(e: KeyboardEvent): boolean {
    const mod = e.metaKey || e.ctrlKey;
    const letter = keyboardLetter(e);
    if (mod) {
      if (e.altKey) return false;
      if (letter === 'z') {
        if (e.shiftKey) editor.redo();
        else editor.undo();
        return true;
      }
      if (letter === 'y' && !isMacPlatform() && !e.metaKey && !e.shiftKey) {
        editor.redo();
        return true;
      }
      if (e.key === 'Enter' && !e.repeat) {
        completeAnnotation();
        return true;
      }
      if (letter === 'c' && !e.shiftKey && canCopy && (getSelection()?.isCollapsed ?? true)) {
        if (!e.repeat) void handleCopyImage();
        return true;
      }
      return false;
    }
    if (e.altKey) return false;
    if (e.key === 'Shift') {
      editor.refreshConstraint(true);
      return false;
    }
    const nudge = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[e.key];
    if (nudge) {
      const rect = imgRef.current?.getBoundingClientRect();
      const size = imageSizeRef.current;
      const distance = (rect && size ? size.width / rect.width : 1) * (e.shiftKey ? 10 : 1);
      return editor.nudge(nudge[0]! * distance, nudge[1]! * distance);
    }
    if (e.key === 'Delete' || e.key === 'Backspace') return editor.deleteSelected();
    if (e.key === 'Enter') {
      if (e.repeat || isSpacePanExemptTarget(e.target)) return false;
      return editor.finishPolygon() || editor.editSelectedText();
    }
    if (e.repeat || e.shiftKey) return false;
    const state = editor.getState();
    const ink = ANNOTATION_MARK_INKS[Number(e.key) - 1];
    if (ink) {
      editor.setStyle({ ink });
      return true;
    }
    if (e.key === '[' || e.key === ']') {
      const size = annotationTargetStyle(state).size + (e.key === ']' ? 1 : -1);
      if (size === 0 || size === 1 || size === 2) editor.setStyle({ size });
      return true;
    }
    if (letter === 'f') {
      if (canFillAnnotation(annotationTargetKind(state))) {
        editor.setStyle({ filled: !annotationTargetStyle(state).filled });
      }
      return true;
    }
    const tool = TOOL_BY_KEY.get(letter);
    if (!tool) return false;
    editor.setTool(tool);
    return true;
  }
  const annotateShortcutRef = useRef(handleAnnotateShortcut);
  annotateShortcutRef.current = handleAnnotateShortcut;

  async function materializeAnnotatedImage(sourceUrl: string): Promise<{ blob: Blob; mimeType: string }> {
    const source = await loadImageSourceBase64(toRequestedRemoteMediaUrl(sourceUrl));
    return burnInAnnotations(source, visibleMarks());
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (confirmPendingRef.current || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (e.repeat || e.isComposing || e.keyCode === 229) return;
        const overlay = overlayRef.current;
        if (overlay && isLightboxCovered(overlay)) return;
        if (performance.now() - lastMenuCloseAt.current < 150) return;
        if (
          e.target instanceof Element &&
          !overlay?.contains(e.target) &&
          e.target.closest(
            '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
          )
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (isAnnotatingRef.current) {
          if (editor.escape()) return;
          if (!hasUnsavedStrokeChanges()) performDiscardAnnotation();
          else void requestCloseRef.current();
          return;
        }
        handleClose();
        return;
      }
      if (isEditableKeyboardTarget(e.target)) return;
      if (e.code === 'Space' || e.key === ' ') {
        if (isAnnotatingRef.current && !isSpacePanExemptTarget(e.target)) {
          e.preventDefault();
          if (!spaceHeldRef.current) {
            spaceHeldRef.current = true;
            setSpaceHeld(true);
          }
        }
        return;
      }
      if (isAnnotatingRef.current && annotateShortcutRef.current(e)) {
        e.preventDefault();
        return;
      }
      if (
        keyboardLetter(e) === 'h' &&
        !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
        editor.marks.length > 0
      ) {
        e.preventDefault();
        if (!e.repeat) editor.startPeek();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomBy(LIGHTBOX_ZOOM_STEP);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(1 / LIGHTBOX_ZOOM_STEP);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        resetViewport();
        return;
      }
      if (isAnnotatingRef.current) return;
      if (galleryItems.length <= 1) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIndex((i) => previewAdjacentIndex(i, 1, galleryItems.length));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIndex((i) => previewAdjacentIndex(i, -1, galleryItems.length));
      }
    };
    const keyUpHandler = (e: KeyboardEvent) => {
      if (e.key === 'Shift' && isAnnotatingRef.current) editor.refreshConstraint(false);
      if (keyboardLetter(e) === 'h') editor.endPeek(HIDE_HOLD_MS);
      if ((e.code === 'Space' || e.key === ' ') && spaceHeldRef.current) {
        e.preventDefault();
        spaceHeldRef.current = false;
        setSpaceHeld(false);
      }
    };
    const blurHandler = () => {
      editor.endPeek(0);
      if (!spaceHeldRef.current) return;
      spaceHeldRef.current = false;
      setSpaceHeld(false);
    };
    document.addEventListener('keydown', handler);
    document.addEventListener('keyup', keyUpHandler);
    window.addEventListener('blur', blurHandler);
    return () => {
      document.removeEventListener('keydown', handler);
      document.removeEventListener('keyup', keyUpHandler);
      window.removeEventListener('blur', blurHandler);
    };
  }, []);

  useEffect(() => {
    const container = document.querySelector('[data-scroll-container]') as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

  function handleClose() {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(() => onClose(), 200);
  }

  const actionCancelled = () => !mountedRef.current || isClosingRef.current;
  const resolveSource = currentItem.resolveActionSource
    ?? (index === gallery.start && baseSrc === src ? resolveOpeningSource : undefined);
  const resolveActionSrc = resolveSource
    ? async () => {
        if (actionCancelled()) return undefined;
        try {
          const resolved = await resolveSource(currentSrc);
          return actionCancelled() ? undefined : resolved;
        } catch (error) {
          if (!actionCancelled()) throw error;
          return undefined;
        }
      }
    : undefined;
  async function retryPreviewImage() {
    if (actionCancelled() || previewRetryRef.current !== null) return;
    let targetSrc = currentSrc;
    if (resolveActionSrc) {
      const attempt = Symbol();
      const owner = getDataOwnerGeneration();
      previewRetryRef.current = attempt;
      try {
        const recoveredSrc = await resolveActionSrc();
        if (
          !recoveredSrc || previewRetryRef.current !== attempt || actionCancelled() ||
          !isDataOwnerGenerationCurrent(owner)
        ) return;
        if (recoveredSrc !== currentSrc) {
          setRecoveredImage({ index, baseLoad, src: recoveredSrc });
          targetSrc = recoveredSrc;
        }
      } catch {
        return;
      } finally {
        if (previewRetryRef.current === attempt) previewRetryRef.current = null;
      }
    }
    const targetLoad = `${itemImage.revision}:${targetSrc}`;
    setManualRetry(
      isRemoteMediaUrl(targetSrc)
        ? { load: targetLoad, token: nextRemoteMediaManualRetryToken() }
        : null,
    );
    setLoadFailed(null);
    setRetryVersion((value) => value + 1);
  }

  const { copyImage } = useImageClipboard(currentSrc, resolveActionSrc);

  const { canCopy, canReveal, canOpenWith, canSaveAs, canSendToChat, canOpenInBrowser } =
    mediaActionCapabilities(currentSrc, Boolean(chatSessionId));
  const remoteWorkdirRelPath = (() => {
    if (!currentSrc.startsWith('cindy-remote-media://') || !workingDir) return null;
    const parsed = parseRemoteMediaUrl(currentSrc);
    const origPath = parsed ? xdtFileUrlToPath(parsed.origUrl) : null;
    return origPath ? toWorkdirRel(workingDir, origPath) : null;
  })();
  const canRevealRemote = Boolean(chatSessionId && remoteWorkdirRelPath);
  const hasAnyAction =
    canCopy ||
    canReveal ||
    canRevealRemote ||
    canOpenWith ||
    canSaveAs ||
    canSendToChat ||
    canOpenInBrowser;

  const canAnnotate =
    (annotationEdit ? true : canSendToChat) &&
    currentNaturalSize !== null &&
    dimensions !== 'failed' &&
    isImageBytesReachable(currentSrc);

  async function handleRevealInFolder(): Promise<void> {
    setMenuPos(null);
    try {
      const actionSrc = resolveActionSrc ? await resolveActionSrc() : currentSrc;
      if (actionSrc === undefined) return;
      const res = await window.electronAPI.showItemInFolder(legacyMediaIpcParams(actionSrc));
      if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
    } catch (error) {
      toast.error(extractIpcError(error)?.message ?? t('chat.media.openFolderFailed'));
    }
  }

  async function handleRevealRemote(): Promise<void> {
    setMenuPos(null);
    if (!sidebarTargetSessionId || !remoteWorkdirRelPath) return;
    try {
      await openFileInSidebarFileBrowser(sidebarTargetSessionId, remoteWorkdirRelPath);
    } catch {
      toast.error(t('chat.media.openFolderFailed'));
    }
  }

  async function handleOpenInBrowser(): Promise<void> {
    setMenuPos(null);
    try {
      await window.electronAPI.openExternal(currentSrc);
    } catch {
      toast.error(t('chat.media.openWithAppFailed'));
    }
  }

  async function handleCopyImage(): Promise<void> {
    setMenuPos(null);
    await copyImage(visibleMarks());
  }

  async function handleOpenWithApp(): Promise<void> {
    setMenuPos(null);
    try {
      const actionSrc = resolveActionSrc ? await resolveActionSrc() : currentSrc;
      if (actionSrc === undefined) return;
      await window.electronAPI.openMediaWithDefaultApp({ url: actionSrc });
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.openWithAppFailed'));
    }
  }

  async function handleSaveAs(): Promise<void> {
    setMenuPos(null);
    try {
      let saveUrl = resolveActionSrc ? await resolveActionSrc() : currentSrc;
      if (saveUrl === undefined) return;
      if (visibleMarks().length > 0) {
        const { blob } = await materializeAnnotatedImage(saveUrl);
        saveUrl = await blobToDataUrl(blob);
      }
      const res = await saveImageAs(saveUrl);
      if (!res.canceled) toast.success(t('chat.media.imageSaved'));
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.saveFailed'));
    }
  }

  async function handleSendToChat(afterSave = handleClose): Promise<void> {
    if (!chatSessionId) return;
    if (isSendingToChatRef.current || isClosingRef.current) return;
    const composerDraftKey = composerDraftKeyForRightSidebarSession(chatSessionId);
    const pending = trackPendingDraftAttachment(composerDraftKey);
    isSendingToChatRef.current = true;
    setIsSendingToChat(true);
    let sent = false;
    setMenuPos(null);
    try {
      const actionSrc = resolveActionSrc ? await resolveActionSrc() : currentSrc;
      if (actionSrc === undefined) return;
      editor.finishPending();
      const strokes = editor.marks.map(cloneAnnotationMark);
      let attached: AttachedFile;
      if (
        strokes.length > 0 &&
        (actionSrc.startsWith('xdt-image://') || actionSrc.startsWith('cindy-media://'))
      ) {
        const ext = extractExt(actionSrc) || '.png';
        const name = `annotated-${Date.now()}${ext}`;
        attached = {
          id: crypto.randomUUID(),
          name,
          path: `clipboard://lightbox-annotated-${Date.now()}`,
          ext,
          size: 0,
          category: 'image',
          mimeType: getMimeType(ext, 'image'),
          url: actionSrc,
          originalName: name,
          cacheUrlShared: true,
          annotationStrokes: strokes,
        };
      } else {
        const rasterizeToAttachment = async (): Promise<AttachedFile> => {
          const source = await loadImageSourceBase64(toRequestedRemoteMediaUrl(actionSrc));
          const { blob, mimeType } = await burnInAnnotations(source, [], 'image/png');
          const name = `image-${Date.now()}.png`;
          const cached = await window.electronAPI.cacheImageFromBuffer({
            sessionId: composerDraftKey,
            buffer: new Uint8Array(await blob.arrayBuffer()),
            mimeType,
            suggestedName: name,
          });
          return {
            id: crypto.randomUUID(),
            name,
            path: `clipboard://lightbox-send-${Date.now()}`,
            ext: '.png',
            size: blob.size,
            category: 'image',
            mimeType,
            url: cached.url,
            originalName: name,
            ...(strokes.length > 0 ? { annotationStrokes: strokes } : {}),
          };
        };
        if (!isDirectCacheable(actionSrc)) {
          attached = await rasterizeToAttachment();
        } else {
          try {
            const meta = await window.electronAPI.cacheMediaForSession({
              url: actionSrc,
              sessionId: composerDraftKey,
            });
            attached = {
              id: crypto.randomUUID(),
              name: meta.name,
              path: `clipboard://lightbox-send-${Date.now()}`,
              ext: meta.ext,
              size: meta.size,
              category: 'image',
              mimeType: meta.mimeType,
              url: meta.url,
              originalName: meta.name,
              ...(strokes.length > 0 ? { annotationStrokes: strokes } : {}),
            };
          } catch (err) {
            if (extractIpcError(err)?.code !== 'INVALID_PARAMS') throw err;
            attached = await rasterizeToAttachment();
          }
        }
      }
      if (
        currentItem.annotationSourceUrl &&
        currentItem.annotationStrokes?.length &&
        failedAnnotationSources.has(currentItem.annotationSourceUrl)
      ) {
        attached = { ...attached, baseAnnotated: true };
      }
      const destination = pending.destination();
      if (destination === undefined) return;
      const existing = getDraft(destination) ?? { text: null, attachments: [] };
      saveDraft(
        destination,
        { ...existing, attachments: [...existing.attachments, attached] },
        { preserveRemoteOptimisticRecovery: true },
      );
      toast.success(t('chat.media.sentToChat'));
      afterSave();
      sent = true;
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.sendToChatFailed'));
    } finally {
      if (!sent) {
        isSendingToChatRef.current = false;
        setIsSendingToChat(false);
      }
      pending.release();
    }
  }

  async function handleAnnotationSave(afterSave = handleClose): Promise<void> {
    if (!annotationEdit) return;
    try {
      editor.finishPending();
      await annotationEdit.onSave({ strokes: editor.marks.map(cloneAnnotationMark), imageSize: imageSizeRef.current ?? undefined });
      afterSave();
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.annotateSaveFailed'));
    }
  }

  const closeFromBackdrop = () => {
    if (performance.now() - lastMenuCloseAt.current < 150) return;
    if (isAnnotating) return;
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    handleClose();
  };

  const previewName = (index === gallery.start ? filename : undefined) ||
    currentItem.name || previewSourceName(currentSrc, t('attachmentPreview.image'));
  const overlay = (
    <>
    <PreviewScrim onClose={closeFromBackdrop} />
    <FocusScope
      onUnmountAutoFocus={restorePreviewFocus}
      asChild
      trapped
      loop
      onMountAutoFocus={(event) => {
        event.preventDefault();
        overlayRef.current?.focus();
      }}
    >
    <div
      ref={overlayRef}
      data-lightbox-layer
      className={PREVIEW_PANEL_CLASS}
      style={{
        ...PREVIEW_PANEL_STYLE,
        zIndex: Z_INDEX_LAYERS.fullscreen,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: imageBottomInset || undefined,
        transition: 'opacity 200ms ease',
        opacity: isVisible ? 1 : 0,
        cursor: 'default',
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        closeFromBackdrop();
      }}
    >
        <PreviewHeader
          name={previewName}
          detail={
            currentNaturalSize ? `${currentNaturalSize.w} × ${currentNaturalSize.h}` : undefined
          }
          onClose={() => {
            void requestClose();
          }}
          onSave={canSaveAs ? handleSaveAs : undefined}
          actions={
            isAnnotating ? (
              canCopy ? (
                <LightboxToolbarButton
                  label={t('chat.media.copyImage')}
                  shortcut={isMacPlatform() ? '⌘C' : 'Ctrl+C'}
                  onClick={() => void handleCopyImage()}
                  keepPointerFocus
                >
                  <Copy className="h-4 w-4" />
                </LightboxToolbarButton>
              ) : undefined
            ) : !annotationEdit ? (
              <MediaSidebarAction
                kind="image"
                src={hasMarks && currentItem.annotationSourceUrl ? currentItem.src : currentSrc}
                filename={previewName}
                sessionId={chatSessionId}
                resolveSrc={hasMarks ? undefined : resolveActionSrc}
                onOpened={() => void requestClose()}
              />
            ) : undefined
          }
          onMenuClose={() => {
            lastMenuCloseAt.current = performance.now();
          }}
          menu={
            <>
              {canCopy ? (
                <DropdownMenuItem onClick={handleCopyImage}>
                  <Copy className="mr-2 h-4 w-4" />
                  {t('chat.media.copyImage')}
                </DropdownMenuItem>
              ) : null}
              {canOpenWith ? (
                <DropdownMenuItem onClick={handleOpenWithApp}>
                  <ExternalLink className="mr-2 h-4 w-4" />
                  {t('chat.media.openWithApp')}
                </DropdownMenuItem>
              ) : null}
              {canOpenInBrowser ? (
                <DropdownMenuItem onClick={handleOpenInBrowser}>
                  <Globe className="mr-2 h-4 w-4" />
                  {t('chat.media.openInBrowser')}
                </DropdownMenuItem>
              ) : null}
              {canSendToChat ? (
                <DropdownMenuItem onClick={() => void handleSendToChat()}>
                  <MessageSquarePlus className="mr-2 h-4 w-4" />
                  {t('chat.media.sendToChat')}
                </DropdownMenuItem>
              ) : null}
            </>
          }
        />
        {loadFailed === currentLoad ? (
          <div
            className="absolute z-[2] flex flex-col items-center gap-3 rounded-xl bg-[var(--surface)] p-6 text-[var(--text-secondary)]"
            role="status"
          >
            <p>{largeSize || dimensions === 'failed'
              ? t('ccAgent.workdirBrowse.imagePreview.loadFailed') : t('chat.media.imageMissing')}</p>
            <button
              type="button"
              className="rounded-full border border-[var(--border-default)] px-4 py-2 text-sm"
              onClick={() => void retryPreviewImage()}
            >
              {t('attachmentPreview.retry')}
            </button>
          </div>
        ) : null}
      <div
        style={{
          position: 'relative',
          width: thumbnailFrame?.width,
          height: thumbnailFrame?.height,
          transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
          transformOrigin: 'center center',
          transition: isDragging || isWheeling ? 'none' : 'transform 80ms ease-out',
          cursor: isAnnotating
            ? isDragging
              ? 'grabbing'
              : spaceHeld
                ? scale > 1
                  ? 'grab'
                  : 'default'
                : annotateCursor === 'default' && scale > 1
                  ? 'grab'
                  : annotateCursor
            : scale > 1
              ? isDragging
                ? 'grabbing'
                : 'grab'
              : 'default',
          touchAction: isAnnotating ? 'none' : undefined,
        }}
        onMouseDown={isAnnotating ? handleAnnotateMouseDown : handleImageMouseDown}
        onPointerDown={isAnnotating ? handleAnnotatePointerDown : undefined}
        onPointerMove={isAnnotating ? handleAnnotatePointerMove : undefined}
        onPointerUp={isAnnotating ? handleAnnotatePointerUp : undefined}
        onPointerCancel={isAnnotating ? handleAnnotatePointerCancel : undefined}
        onLostPointerCapture={isAnnotating ? handleAnnotatePointerUp : undefined}
        onDoubleClick={isAnnotating ? handleAnnotateDoubleClick : handleImageDoubleClick}
        onContextMenu={(e) => {
          if (!hasAnyAction || isAnnotating) return;
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
      >
        <img
          key={`${retryVersion}:${itemImage.revision}:${previewImgSrc === undefined}`}
          ref={imgRef}
          src={previewImgSrc && toRequestedRemoteMediaUrl(previewImgSrc)}
          alt=""
          draggable={false}
          style={{
            display: 'block',
            width: fittedImageSize?.width,
            height: fittedImageSize?.height,
            maxWidth: 'calc(var(--preview-width) - 80px)',
            maxHeight: `calc(var(--preview-height) - ${160 + imageBottomInset}px)`,
            objectFit: 'contain',
            userSelect: 'none',
            visibility: thumbnailFrame ? 'hidden' : undefined,
          }}
          onLoad={(e) => {
            const natural = { width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight };
            const size = largeSize ? orientedSize(largeSize, natural) : natural;
            setLoadFailed(null);
            setNaturalSize({ src: currentSrc, w: size.width, h: size.height });
            thumbnail.onFullImageLoad(e.currentTarget);
          }}
          onError={() => {
            const sourceUrl = currentItem.annotationSourceUrl;
            if (sourceUrl && currentSrc === sourceUrl && currentItem.src !== sourceUrl) {
              log.info('annotation source missing, falling back to burned image');
              setFailedAnnotationSources((prev) => new Set(prev).add(sourceUrl));
              drawingPointerIdRef.current = null;
              editor.reset(EMPTY_STROKES);
              return;
            }
              setLoadFailed(currentLoad);
          }}
        />
        {thumbnail.url ? (
          <img
            key={thumbnail.url}
            data-image-thumbnail
            src={thumbnail.url}
            alt=""
            aria-hidden
            draggable={false}
            className="absolute inset-0 h-full w-full max-w-none select-none object-contain"
            style={{ visibility: thumbnailFrame ? 'visible' : 'hidden' }}
            onLoad={(e) => thumbnail.onThumbnailLoad(e.currentTarget)}
          />
        ) : null}
        {largeSize && imageSize && fittedImageSize ? (
          <LargeImageDetail
            key={currentSrc}
            source={currentSrc}
            size={imageSize}
            image={imgRef}
            overlay={overlayRef}
            scale={scale}
            translate={translate}
            viewport={viewportSize}
            dragging={isDragging}
          />
        ) : null}
        {imageSize && fittedImageSize && (hasMarks || isAnnotating) ? (
          <AnnotationLayer
            editor={editor}
            size={imageSize}
            fit={fittedImageSize.width / imageSize.width}
            scale={scale}
            annotating={isAnnotating}
          />
        ) : null}
      </div>
      {hasAnyAction ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) {
              setMenuPos(null);
              lastMenuCloseAt.current = performance.now();
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              style={{
                position: 'fixed',
                left: menuPos?.x ?? 0,
                top: menuPos?.y ?? 0,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={2}
          >
            {canAnnotate && !isAnnotating ? (
              <DropdownMenuItem
                onClick={() => {
                  setIsAnnotating(true);
                  setMenuPos(null);
                }}
              >
                <Pen className="mr-2 h-4 w-4" />
                {t('chat.media.annotate')}
              </DropdownMenuItem>
            ) : null}
            {canCopy ? (
              <DropdownMenuItem onClick={handleCopyImage}>
                <Copy className="mr-2 h-4 w-4" />
                {t('chat.media.copyImage')}
              </DropdownMenuItem>
            ) : null}
            {canReveal ? (
              <DropdownMenuItem onClick={handleRevealInFolder}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImage')}
              </DropdownMenuItem>
            ) : null}
            {canRevealRemote ? (
              <DropdownMenuItem onClick={handleRevealRemote}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImageSidebar')}
              </DropdownMenuItem>
            ) : null}
            {canOpenInBrowser ? (
              <DropdownMenuItem onClick={handleOpenInBrowser}>
                <Globe className="mr-2 h-4 w-4" />
                {t('chat.media.openInBrowser')}
              </DropdownMenuItem>
            ) : null}
            {canOpenWith ? (
              <DropdownMenuItem onClick={handleOpenWithApp}>
                <ExternalLink className="mr-2 h-4 w-4" />
                {t('chat.media.openWithApp')}
              </DropdownMenuItem>
            ) : null}
            {canSaveAs ? (
              <DropdownMenuItem onClick={handleSaveAs}>
                <Download className="mr-2 h-4 w-4" />
                {t('chat.media.saveAs')}
              </DropdownMenuItem>
            ) : null}
            {canSendToChat ? (
              <DropdownMenuItem onClick={() => void handleSendToChat()}>
                <MessageSquarePlus className="mr-2 h-4 w-4" />
                {t('chat.media.sendToChat')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
        <PreviewFooter ref={footerRef} hideCollection={isAnnotating}>
          {currentItem.caption && !isAnnotating && (
            <p
              key={index}
              ref={captionRef}
              className="max-h-[min(5rem,20vh)] basis-full overflow-y-auto overscroll-contain whitespace-pre-wrap px-2 text-center text-sm text-[var(--text-secondary)] [overflow-wrap:anywhere]"
            >
              {currentItem.caption}
            </p>
          )}
          {isAnnotating ? <AnnotationStyleBar editor={editor} /> : null}
          <div data-annotation-toolbar-group="zoom" className="flex shrink-0 items-center gap-1">
          <LightboxToolbarButton
            label={t('chat.mermaidLightbox.zoomOut')}
            disabled={scale <= IMAGE_MIN_SCALE}
            onClick={() => zoomBy(1 / LIGHTBOX_ZOOM_STEP)}
          >
            <Minus className="h-4 w-4" />
          </LightboxToolbarButton>
          <DropdownMenu
            onOpenChange={(open) => {
              if (!open) lastMenuCloseAt.current = performance.now();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="min-w-16 rounded-full px-3 py-2 text-xs tabular-nums hover:bg-[var(--surface-hover)]"
              >
                {Math.round(
                  scale *
                    (fittedImageSize && currentNaturalSize
                      ? fittedImageSize.width / currentNaturalSize.w
                      : 1) *
                    100,
                )}
                %
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onClick={resetViewport}>
                {t('attachmentPreview.fit')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  if (fittedImageSize && currentNaturalSize)
                    applyViewport({
                      scale: Math.max(1, currentNaturalSize.w / fittedImageSize.width),
                      tx: 0,
                      ty: 0,
                    });
                }}
              >
                {t('attachmentPreview.actualSize')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <LightboxToolbarButton
            label={t('chat.mermaidLightbox.zoomIn')}
            disabled={scale >= LIGHTBOX_MAX_SCALE}
            onClick={() => zoomBy(LIGHTBOX_ZOOM_STEP)}
          >
            <Plus className="h-4 w-4" />
          </LightboxToolbarButton>
          {isAnnotating ? null : (
            <LightboxToolbarButton label={t('attachmentPreview.fit')} onClick={resetViewport}>
              <Maximize className="h-4 w-4" />
            </LightboxToolbarButton>
          )}
          </div>
          <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
          {isAnnotating ? (
            <>
              <div className={cn('flex justify-center', toolsStacked && '-order-1 basis-full')}>
                <AnnotationTools editor={editor} mac={isMacPlatform()} />
              </div>
              {toolsStacked ? null : (
                <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
              )}
              <div
                data-annotation-toolbar-group="actions"
                className="flex shrink-0 items-center gap-1"
              >
                <AnnotationCropToggle
                  editor={editor}
                  size={imageSize}
                  compact={toolbarLayout === 'compact'}
                />
                <LightboxToolbarButton
                  onClick={() => void discardAnnotation()}
                  label={t('chat.media.annotateDiscard')}
                  shortcut="Esc"
                  keepPointerFocus
                >
                  <X className="h-4 w-4" />
                </LightboxToolbarButton>
                <Button
                  variant="cta"
                  size="md"
                  compact
                  className="ml-1"
                  disabled={isSendingToChat}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={completeAnnotation}
                >
                  {t(annotationEdit ? 'chat.media.annotateSave' : 'chat.media.sendToChat')}
                </Button>
              </div>
            </>
          ) : (
            <>
              {hasMarks ? <AnnotationVisibilityButton editor={editor} /> : null}
              {canAnnotate ? (
                <LightboxToolbarButton
                  onClick={() => setIsAnnotating(true)}
                  label={t('chat.media.annotate')}
                >
                  <Pen className="h-4 w-4" />
                </LightboxToolbarButton>
              ) : null}
              {canSendToChat ? (
                <LightboxToolbarButton
                  onClick={() => void handleSendToChat()}
                  label={t('chat.media.sendToChat')}
                  disabled={isSendingToChat}
                >
                  <MessageSquarePlus className="h-4 w-4" />
                </LightboxToolbarButton>
              ) : null}
            </>
          )}
      {hasMultiple && !isAnnotating ? (
        <>
          <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
              <LightboxToolbarButton
                label={t('chat.media.prevImage')}
                disabled={index === 0}
                onClick={() =>
                  setIndex((value) => previewAdjacentIndex(value, -1, galleryItems.length))}
          >
            <ChevronLeft className="h-4 w-4" />
          </LightboxToolbarButton>
              <DropdownMenu
                onOpenChange={(open) => {
                  if (!open) lastMenuCloseAt.current = performance.now();
                }}
              >
                <DropdownMenuTrigger asChild>
          <button
            type="button"
                    className="rounded-full px-3 py-2 text-xs tabular-nums hover:bg-[var(--surface-hover)]"
                  >
            {index + 1} / {galleryItems.length}
          </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="max-h-72 overflow-auto">
                  {galleryItems.map((item, itemIndex) => (
                    <DropdownMenuItem
                      key={item.galleryId ?? `${itemIndex}:${item.src}`}
                      onClick={() => setIndex(itemIndex)}
                    >
                      {itemIndex + 1}.{' '}
                      {item.name || previewSourceName(item.src, t('attachmentPreview.image'))}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <LightboxToolbarButton
                label={t('chat.media.nextImage')}
                disabled={index === galleryItems.length - 1}
                onClick={() =>
                  setIndex((value) => previewAdjacentIndex(value, 1, galleryItems.length))
                }
              >
                <ChevronRight className="h-4 w-4" />
              </LightboxToolbarButton>
        </>
      ) : null}
        </PreviewFooter>
      </div>
    </FocusScope>
    </>
  );

  return createPortal(overlay, document.body);
}
