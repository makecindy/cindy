import { usePreviewFocusReturn } from './PreviewChrome';

import { saveImageAs } from './DownloadImageMenuItem';
import { useImageClipboard } from './useImageClipboard';
import {
  useImagePreviewWindow,
  type PreviewDockMode,
  type PreviewResizeDirection,
  type PreviewWindowMode,
} from './imagePreviewWindow';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  Minus,
  Plus,
  Maximize,
  Maximize2,
  Grip,
  PanelLeft,
  PanelRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  MessageSquarePlus,
  Pen,
  Redo2,
  Undo2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import {
  activateLightboxLayer,
  isLightboxCovered,
  lightboxOwnsShortcutTarget,
  useLightboxLayerPresence,
} from '@/lib/lightboxLayer';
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
} from '../../../shared/remoteMediaUrl';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { openFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import {
  extendDraftSvgPath,
  normalizePoint,
  shouldAppendPoint,
  type AnnotationStroke,
  type DraftSvgPathCache,
} from './lightboxAnnotations';
import {
  INTERRUPTED_STROKE_DISCARD_SCREEN_PX,
  annotationStrokeScreenLength,
} from '@cindy/maker-shared/image-annotation';
import { AnnotationStrokesSvg, type AnnotationDraftPathRefs } from './AnnotationStrokesSvg';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { flushDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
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
import { useWorkspaceMediaPath } from './useWorkspaceMediaPath';
import {
  ActivePreviewCollection,
  AttachmentCollectionPreview,
  type CollectionImageProps,
  type PreviewLeaveGuard,
  type PreviewLeaveOutcome,
} from './AttachmentCollection';
import {
  AttachmentCollectionContext,
  MessageStreamPreviewRowScope,
  MessageStreamPreviewScope,
  PersistentWorkGroupPreviewScope,
  PreviewHostScope,
  WorkGroupPreviewAncestors,
  WorkGroupPreviewScope,
  normalizedLiveCollectionItem,
  readOnlyCollectionItem,
  type AttachmentCollectionItem,
} from './AttachmentCollectionContext';
import {
  PREVIEW_PANEL_CLASS,
  PreviewHeader,
  PreviewFooter,
  PreviewButton as LightboxToolbarButton,
} from './PreviewChrome';
import { previewAdjacentIndex, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const IMAGE_MIN_SCALE = 1;
const IMAGE_DOUBLE_CLICK_SCALE = 2;
const DRAG_CLICK_SUPPRESS_PX = 4;
const FIT_VIEWPORT: LightboxViewport = { scale: 1, tx: 0, ty: 0 };

const log = createLogger('ImageLightbox');

const DOCK_ACTIONS = [
  {
    mode: 'left',
    key: 'chat.lightbox.dockLeft',
    defaultValue: 'Dock preview left',
    Icon: PanelLeft,
  },
  {
    mode: 'right',
    key: 'chat.lightbox.dockRight',
    defaultValue: 'Dock preview right',
    Icon: PanelRight,
  },
  {
    mode: 'center',
    key: 'chat.lightbox.expandPreview',
    defaultValue: 'Expand preview',
    Icon: Maximize2,
  },
] as const satisfies ReadonlyArray<{
  mode: PreviewDockMode;
  key: string;
  defaultValue: string;
  Icon: typeof PanelLeft;
}>;

function ImagePreviewWindowActions({
  mode,
  onDock,
}: {
  mode: PreviewWindowMode;
  onDock: (mode: PreviewDockMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {DOCK_ACTIONS.map(({ mode: actionMode, key, defaultValue, Icon }) => {
        const label = t(key, { defaultValue });
        const active = mode === actionMode;
        return (
          <Tip key={key} text={label}>
            <Button
              type="button"
              size="md"
              variant={active ? 'primary' : 'secondary'}
              tone={active ? 'default' : 'quiet'}
              aria-label={label}
              aria-pressed={active}
              data-preview-dock={actionMode}
              className="w-8 px-0"
              style={WINDOW_NO_DRAG_STYLE}
              onClick={() => onDock(actionMode)}
            >
              <Icon className="h-4 w-4" />
            </Button>
          </Tip>
        );
      })}
    </>
  );
}

type AnnotationSaveOutcome = 'applied' | 'failed' | 'resettle';

function ImagePreviewResizeHandle({
  onResizeStart,
}: {
  onResizeStart: (
    clientX: number,
    clientY: number,
    pointerId: number,
    direction: PreviewResizeDirection,
    target: EventTarget | null,
  ) => void;
}) {
  return (
    <div
      aria-hidden
      data-preview-resize-handle="se"
      style={{
        position: 'absolute',
        right: 0,
        bottom: 0,
        zIndex: 20,
        width: 20,
        height: 20,
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'flex-end',
        padding: 2,
        color: 'var(--text-tertiary)',
        cursor: 'nwse-resize',
        touchAction: 'none',
        ...WINDOW_NO_DRAG_STYLE,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        onResizeStart(event.clientX, event.clientY, event.pointerId, 'se', event.currentTarget);
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <Grip className="h-3 w-3" />
    </div>
  );
}

const ANNOTATION_OVERLAY_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  pointerEvents: 'none',
};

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

function isPreviewHeaderInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'button, a[href], input, textarea, select, [role="button"], [role="menuitem"], [data-preview-drag-handle-ignore]',
    ) !== null
  );
}

function isMacPlatform(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
}

interface ImageLightboxProps {
  trackPresence?: boolean;
  src: string;
  resolveOpeningSource?: () => Promise<string>;
  filename?: string;
  onClose: () => void;
  galleryId?: string;
  galleryTarget?: string;
  galleryOccurrence?: GalleryOccurrence;
  enableGallery?: boolean;
  sessionId?: string;
  annotationEdit?: {
    initialStrokes?: readonly AnnotationStroke[];
    onDraftChange?: (result: { strokes: AnnotationStroke[] }) => void;
    onSave: (result: { strokes: AnnotationStroke[] }) => void | Promise<void>;
  };
  initialStrokes?: readonly AnnotationStroke[];
  annotationFallbackSrc?: string;
  autoAnnotate?: boolean;
  annotationDisabled?: boolean;
  initialItemId?: string;
  requestId?: number;
  onSourceChangeCancelled?: (displayed: ImageSourceSnapshot) => void;
  leaveGuardRef?: { current: PreviewLeaveGuard | null };
  pendingSourceRef?: { current: ImageSourceSnapshot | null };
  onLeaveSettled?: () => void;
}

export type ImageSourceSnapshot = Omit<
  ImageLightboxProps,
  | 'onClose'
  | 'onSourceChangeCancelled'
  | 'leaveGuardRef'
  | 'initialItemId'
  | 'pendingSourceRef'
  | 'onLeaveSettled'
  | 'trackPresence'
>;

function sourceSnapshotFromProps({
  onClose,
  onSourceChangeCancelled,
  leaveGuardRef,
  initialItemId,
  pendingSourceRef,
  onLeaveSettled,
  trackPresence,
  ...source
}: ImageLightboxProps): ImageSourceSnapshot {
  void onClose;
  void onSourceChangeCancelled;
  void leaveGuardRef;
  void initialItemId;
  void pendingSourceRef;
  void onLeaveSettled;
  void trackPresence;
  return source;
}

function imageSourceKey(source: ImageSourceSnapshot): string {
  return JSON.stringify([
    source.src,
    source.requestId ?? null,
    source.sessionId ?? null,
    source.filename ?? null,
    source.galleryId ?? null,
    source.galleryTarget ?? null,
    source.galleryOccurrence ?? null,
    source.enableGallery ?? false,
    source.annotationFallbackSrc ?? null,
    source.autoAnnotate ?? false,
  ]);
}

function collectionForSource(
  source: ImageSourceSnapshot,
  collection: readonly AttachmentCollectionItem[] | null,
): readonly AttachmentCollectionItem[] | null {
  const openingSource = source.annotationFallbackSrc ?? source.src;
  return collection &&
    collection.length > 1 &&
    collection.some((item) => item.source === openingSource)
    ? collection
    : null;
}

export function imageSourceSnapshotFields(displayed: ImageSourceSnapshot): {
  src: string;
  requestId?: number;
  sessionId?: string;
  filename?: string;
  galleryId?: string;
  galleryTarget?: string;
  galleryOccurrence?: GalleryOccurrence;
  enableGallery?: boolean;
  annotationFallbackSrc?: string;
  autoAnnotate?: boolean;
  annotationDisabled?: boolean;
} {
  return {
    src: displayed.src,
    requestId: displayed.requestId,
    sessionId: displayed.sessionId,
    filename: displayed.filename,
    galleryId: displayed.galleryId,
    galleryTarget: displayed.galleryTarget,
    galleryOccurrence: displayed.galleryOccurrence,
    enableGallery: displayed.enableGallery,
    annotationFallbackSrc: displayed.annotationFallbackSrc,
    autoAnnotate: displayed.autoAnnotate,
    annotationDisabled: displayed.annotationDisabled,
  };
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

type ImageLightboxContentProps = Omit<ImageLightboxProps, 'onSourceChangeCancelled'> & {
  onLeaveSettled?: () => void;
  pendingSourceRef?: { current: ImageSourceSnapshot | null };
  cancelPendingSource?: () => void;
  draftOwnedByParent?: boolean;
};

export function ImageLightbox(props: ImageLightboxProps) {
  const requestedSourceRef = useRef(sourceSnapshotFromProps(props));
  requestedSourceRef.current = sourceSnapshotFromProps(props);
  const requestedKey = imageSourceKey(requestedSourceRef.current);
  const [activeSource, setActiveSource] = useState(() => sourceSnapshotFromProps(props));
  const draftOwnedByParentRef = useRef(
    Boolean(activeSource.annotationEdit?.onDraftChange),
  );
  const activeSourceRef = useRef(activeSource);
  const ownPendingSourceRef = useRef<ImageSourceSnapshot | null>(null);
  const pendingSourceRef = props.pendingSourceRef ?? ownPendingSourceRef;
  const sourceGuardInFlightRef = useRef(false);
  const settleSourceRef = useRef<(() => void) | null>(null);
  const sourceSettlementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelledSourceKeyRef = useRef<string | null>(null);
  const onLeaveSettledRef = useRef(props.onLeaveSettled);
  onLeaveSettledRef.current = props.onLeaveSettled;
  const requestSettleAfterLeave = useCallback(() => {
    settleSourceRef.current?.();
    onLeaveSettledRef.current?.();
  }, []);
  const ownContentLeaveGuardRef = useRef<PreviewLeaveGuard | null>(null);
  const contentLeaveGuardRef = props.leaveGuardRef ?? ownContentLeaveGuardRef;
  const liveCollection = useContext(AttachmentCollectionContext);
  const liveCollectionRef = useRef(liveCollection);
  liveCollectionRef.current = liveCollection;
  const sessionImages = useContext(ImageGalleryContext);
  const galleryScope = useContext(ImageGalleryScopeContext);
  const [browsesSession] = useState(
    () =>
      activeSource.enableGallery === true &&
      galleryOpeningIndex(sessionImages, {
        src: activeSource.annotationFallbackSrc ?? activeSource.src,
        galleryId: activeSource.galleryId,
        target: activeSource.galleryTarget,
        occurrence: activeSource.galleryOccurrence,
        scope: galleryScope,
      }) >= 0,
  );
  const [openingCollection, setOpeningCollection] = useState<
    readonly AttachmentCollectionItem[] | null
  >(() => collectionForSource(activeSource, liveCollection));
  const items: readonly AttachmentCollectionItem[] | null = useMemo(() => {
    if (!openingCollection) return null;
    return openingCollection.map((item): AttachmentCollectionItem => {
      const live = liveCollection?.find((next) => next.id === item.id);
      return live
        ? normalizedLiveCollectionItem({ ...item, image: live.image })
        : readOnlyCollectionItem(item);
    });
  }, [openingCollection, liveCollection]);
  const activeLeaveGuardRef = contentLeaveGuardRef;
  const [sourceToken, setSourceToken] = useState(0);
  const onSourceChangeCancelledRef = useRef(props.onSourceChangeCancelled);
  onSourceChangeCancelledRef.current = props.onSourceChangeCancelled;
  const cancelPendingSource = useCallback(() => {
    const requestedKey = imageSourceKey(requestedSourceRef.current);
    pendingSourceRef.current = null;
    if (requestedKey !== imageSourceKey(activeSourceRef.current)) {
      cancelledSourceKeyRef.current = requestedKey;
    }
    onSourceChangeCancelledRef.current?.(activeSourceRef.current);
  }, [pendingSourceRef]);
  useEffect(
    () => () => {
      if (sourceSettlementTimerRef.current) clearTimeout(sourceSettlementTimerRef.current);
    },
    [],
  );
  useEffect(() => {
    let disposed = false;
    const scheduleSettle = () => {
      if (sourceSettlementTimerRef.current) clearTimeout(sourceSettlementTimerRef.current);
      sourceSettlementTimerRef.current = setTimeout(() => {
        sourceSettlementTimerRef.current = null;
        settleSourceRef.current?.();
      }, 0);
    };
    const applySource = (next: ImageSourceSnapshot) => {
      pendingSourceRef.current = null;
      if (imageSourceKey(next) === imageSourceKey(activeSourceRef.current)) return;
      activeSourceRef.current = next;
      draftOwnedByParentRef.current = Boolean(next.annotationEdit?.onDraftChange);
      setOpeningCollection(collectionForSource(next, liveCollectionRef.current));
      setActiveSource(next);
      setSourceToken((token) => token + 1);
    };
    const settle = () => {
      if (disposed) return;
      const requested = requestedSourceRef.current;
      const nextKey = imageSourceKey(requested);
      if (cancelledSourceKeyRef.current && cancelledSourceKeyRef.current !== nextKey) {
        cancelledSourceKeyRef.current = null;
      }
      if (cancelledSourceKeyRef.current === nextKey) {
        pendingSourceRef.current = null;
        return;
      }
      pendingSourceRef.current = requested;
      if (sourceGuardInFlightRef.current) return;
      if (imageSourceKey(requested) === imageSourceKey(activeSourceRef.current)) {
        pendingSourceRef.current = null;
        cancelledSourceKeyRef.current = null;
        return;
      }
      const leave = () => {
        applySource(requestedSourceRef.current);
      };
      const guard = activeLeaveGuardRef.current;
      if (!guard) {
        leave();
        return;
      }
      sourceGuardInFlightRef.current = true;
      void guard(leave).then((outcome) => {
        sourceGuardInFlightRef.current = false;
        if (disposed) {
          scheduleSettle();
          return;
        }
        if (outcome === 'applied') {
          if (pendingSourceRef.current) scheduleSettle();
          return;
        }
        if (outcome === 'busy') return;
        cancelledSourceKeyRef.current = imageSourceKey(requestedSourceRef.current);
        pendingSourceRef.current = null;
        onSourceChangeCancelledRef.current?.(activeSourceRef.current);
      });
    };
    settleSourceRef.current = settle;
    settle();
    return () => {
      disposed = true;
      if (settleSourceRef.current === settle) settleSourceRef.current = null;
    };
  }, [requestedKey, activeLeaveGuardRef, pendingSourceRef]);

  const annotationDisabled = Boolean(requestedSourceRef.current.annotationDisabled);
  const latestAnnotationEdit = requestedSourceRef.current.annotationEdit;
  const acceptedAnnotationEdit = activeSource.annotationEdit ?? latestAnnotationEdit;
  if (acceptedAnnotationEdit?.onDraftChange || latestAnnotationEdit?.onDraftChange) {
    draftOwnedByParentRef.current = true;
  }
  const hasLiveParentDraft = Boolean(
    latestAnnotationEdit?.onDraftChange || acceptedAnnotationEdit?.onDraftChange,
  );
  const latestInitialStrokes =
    requestedSourceRef.current.initialStrokes ??
    (hasLiveParentDraft ? latestAnnotationEdit?.initialStrokes ?? EMPTY_STROKES : undefined);
  const contentProps: ImageLightboxContentProps = {
    ...activeSource,
    trackPresence: props.trackPresence,
    onClose: props.onClose,
    onLeaveSettled: requestSettleAfterLeave,
    pendingSourceRef,
    cancelPendingSource,
    leaveGuardRef: contentLeaveGuardRef,
    draftOwnedByParent:
      draftOwnedByParentRef.current || Boolean(acceptedAnnotationEdit?.onDraftChange),
    annotationDisabled,
    initialStrokes:
      latestInitialStrokes ??
      (hasLiveParentDraft
        ? EMPTY_STROKES
        : activeSource.initialStrokes ?? acceptedAnnotationEdit?.initialStrokes),
    annotationEdit:
      !annotationDisabled && acceptedAnnotationEdit
        ? {
            ...acceptedAnnotationEdit,
            initialStrokes:
              latestAnnotationEdit?.initialStrokes ??
              latestInitialStrokes ??
              (hasLiveParentDraft
                ? EMPTY_STROKES
                : activeSource.annotationEdit?.initialStrokes ??
                  activeSource.initialStrokes ??
                  acceptedAnnotationEdit.initialStrokes),
            onDraftChange:
              latestAnnotationEdit?.onDraftChange ??
              acceptedAnnotationEdit.onDraftChange,
            onSave:
              latestAnnotationEdit?.onSave ??
              acceptedAnnotationEdit.onSave,
          }
        : undefined,
  };
  const mergeCollectionImageProps = (
    imageProps: CollectionImageProps | undefined,
  ): ImageLightboxContentProps => {
    const collectionAnnotationDisabled = Boolean(
      annotationDisabled || imageProps?.annotationDisabled,
    );
    const hasLiveImageProps = imageProps !== undefined;
    const baseAnnotationEdit = hasLiveImageProps ? undefined : contentProps.annotationEdit;
    const collectionAnnotationEdit = imageProps?.annotationEdit;
    const annotationEditSource =
      collectionAnnotationEdit ?? baseAnnotationEdit ?? latestAnnotationEdit;
    const liveInitialStrokes = hasLiveImageProps
      ? imageProps.initialStrokes ?? collectionAnnotationEdit?.initialStrokes ?? []
      : undefined;
    const annotationEdit =
      !collectionAnnotationDisabled && annotationEditSource
        ? {
            ...(baseAnnotationEdit ?? {}),
            ...(collectionAnnotationEdit ?? {}),
            ...(latestAnnotationEdit ?? {}),
            initialStrokes:
              liveInitialStrokes ??
              baseAnnotationEdit?.initialStrokes ??
              latestAnnotationEdit?.initialStrokes ??
              latestInitialStrokes,
            onDraftChange:
              collectionAnnotationEdit?.onDraftChange ??
              latestAnnotationEdit?.onDraftChange ??
              baseAnnotationEdit?.onDraftChange,
            onSave:
              collectionAnnotationEdit?.onSave ??
              latestAnnotationEdit?.onSave ??
              baseAnnotationEdit?.onSave,
          }
        : undefined;
    return {
      ...contentProps,
      ...imageProps,
      trackPresence: contentProps.trackPresence,
      onLeaveSettled: requestSettleAfterLeave,
      pendingSourceRef,
      cancelPendingSource,
      draftOwnedByParent: Boolean(
        contentProps.draftOwnedByParent || annotationEditSource?.onDraftChange,
      ),
      annotationDisabled: collectionAnnotationDisabled,
      initialStrokes: liveInitialStrokes ?? contentProps.initialStrokes,
      annotationEdit,
    } as ImageLightboxContentProps;
  };
  const contentKey = `${sourceToken}:${imageSourceKey(activeSource)}`;
  return items && !browsesSession ? (
    <AttachmentCollectionPreview
      key={contentKey}
      items={items}
      source={activeSource.annotationFallbackSrc ?? activeSource.src}
      initialItemId={props.initialItemId}
      onClose={props.onClose}
      leaveGuardRef={contentLeaveGuardRef}
      pendingSourceRef={pendingSourceRef}
      onLeaveSettled={requestSettleAfterLeave}
      initial={(imageProps) => (
        <ImageLightboxContent
          key={contentKey}
          {...mergeCollectionImageProps(imageProps)}
          enableGallery={false}
          trackPresence={false}
        />
      )}
    />
  ) : (
    <ImageLightboxContent
      key={contentKey}
      {...contentProps}
      leaveGuardRef={contentLeaveGuardRef}
    />
  );
}

function ImageLightboxContent({
  src,
  resolveOpeningSource,
  filename,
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
  annotationDisabled = false,
  leaveGuardRef,
  onLeaveSettled,
  pendingSourceRef,
  cancelPendingSource,
  draftOwnedByParent = false,
  trackPresence = true,
}: ImageLightboxContentProps) {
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
        : { src };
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
  const [failedAnnotationSources, setFailedAnnotationSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const failedAnnotationSourcesRef = useRef(failedAnnotationSources);
  failedAnnotationSourcesRef.current = failedAnnotationSources;
  const itemImage = useGalleryImageSrc(currentItem);
  const baseSrc =
    currentItem.annotationSourceUrl &&
    currentItem.annotationStrokes?.length &&
    !failedAnnotationSources.has(currentItem.annotationSourceUrl)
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
  const previewImgSrc =
    manualRetry?.load === currentLoad && isRemoteMediaUrl(currentSrc)
      ? toRemoteMediaManualRetryUrl(currentSrc, manualRetry.token)
      : currentSrc;
  const previewRetryRef = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { previewRetryRef.current = null; }, [index, baseLoad]);
  const isClosingRef = useRef(false);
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
  const panPointerIdRef = useRef<number | null>(null);
  const panCaptureTargetRef = useRef<HTMLElement | null>(null);
  const dragMovedRef = useRef(false);
  const suppressPanelGestureClick = useCallback(() => {
    dragMovedRef.current = true;
    setTimeout(() => {
      dragMovedRef.current = false;
    }, 0);
  }, []);
  const {
    rect: panelRect,
    mode: panelMode,
    dock,
    startDrag,
    startResize,
  } = useImagePreviewWindow({ onGestureEnd: suppressPanelGestureClick });
  const activatePreviewPanel = useCallback(() => {
    const panel = overlayRef.current;
    if (panel) activateLightboxLayer(panel);
  }, []);
  const focusPreviewPanel = useCallback(() => {
    const panel = overlayRef.current;
    if (!panel) return;
    activateLightboxLayer(panel);
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  }, []);
  const handleHeaderPointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || isPreviewHeaderInteractiveTarget(event.target)) return;
      event.preventDefault();
      focusPreviewPanel();
      startDrag(event.clientX, event.clientY, event.pointerId, event.currentTarget);
    },
    [focusPreviewPanel, startDrag],
  );
  const isWheelingRef = useRef(false);
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isAnnotating, setIsAnnotating] = useState(!annotationDisabled && autoAnnotate);
  const baselineStrokesRef = useRef<readonly AnnotationStroke[]>(
    annotationEdit?.initialStrokes ??
      initialStrokes ??
      gallery.items[gallery.start]?.annotationStrokes ??
      [],
  );
  const [strokes, setStrokes] = useState<AnnotationStroke[]>(() => [...baselineStrokesRef.current]);
  const redoStackRef = useRef<AnnotationStroke[]>([]);
  const [canRedo, setCanRedo] = useState(false);
  const setRedoStack = useCallback((next: AnnotationStroke[]) => {
    redoStackRef.current = next;
    setCanRedo(next.length > 0);
  }, []);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceHeldRef = useRef(false);
  const confirmPendingRef = useRef(false);
  const onLeaveSettledRef = useRef(onLeaveSettled);
  onLeaveSettledRef.current = onLeaveSettled;
  const cancelPendingSourceRef = useRef(cancelPendingSource);
  cancelPendingSourceRef.current = cancelPendingSource;
  type BusyLeaveIntent = 'navigation' | 'close';
  const busyLeaveIntentRef = useRef<BusyLeaveIntent | null>(null);
  const busyLeaveSettledRef = useRef(false);
  const requestCloseRef = useRef<(leave?: () => void) => Promise<PreviewLeaveOutcome>>(
    () => Promise.resolve('cancelled'),
  );
  const activeCollectionRef = useRef<{ onLeaveSettled?(): void } | null>(null);
  const settleBusyLeave = useCallback(() => {
    const intent = busyLeaveIntentRef.current;
    busyLeaveIntentRef.current = null;
    if (intent === 'close') {
      busyLeaveSettledRef.current = true;
      cancelPendingSourceRef.current?.();
      void requestCloseRef.current();
      busyLeaveSettledRef.current = true;
      return;
    }
    if (intent === 'navigation') {
      busyLeaveSettledRef.current = true;
      activeCollectionRef.current?.onLeaveSettled?.();
      onLeaveSettledRef.current?.();
      return;
    }
    if (busyLeaveSettledRef.current) return;
    activeCollectionRef.current?.onLeaveSettled?.();
    onLeaveSettledRef.current?.();
  }, []);
  const [annotationOperationInFlight, setAnnotationOperationInFlightState] = useState(false);
  const annotationOperationInFlightRef = useRef(false);
  const setAnnotationOperationInFlight = useCallback((inFlight: boolean) => {
    annotationOperationInFlightRef.current = inFlight;
    setAnnotationOperationInFlightState(inFlight);
    if (!inFlight && !confirmPendingRef.current && busyLeaveIntentRef.current !== null) {
      settleBusyLeave();
    }
  }, [settleBusyLeave]);
  const annotationEditorLocked = useCallback(
    (): boolean => annotationOperationInFlightRef.current,
    [],
  );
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
  const viewportSize = { width: panelRect.width, height: panelRect.height };
  const imgRef = useRef<HTMLImageElement>(null);
  const isAnnotatingRef = useRef(false);
  const annotationDisabledRef = useRef(false);
  const annotationEditRef = useRef(annotationEdit);
  const strokesRef = useRef<AnnotationStroke[]>([]);
  const liveParentStrokes = annotationEdit?.initialStrokes ?? initialStrokes ?? [];
  const sameStrokePoints = (a: AnnotationStroke, b: AnnotationStroke): boolean =>
    a.points.length === b.points.length &&
    a.points.every((point, i) => point.x === b.points[i].x && point.y === b.points[i].y);
  const sameStrokeArray = (
    current: readonly AnnotationStroke[],
    snapshot: readonly AnnotationStroke[],
  ): boolean =>
    current.length === snapshot.length &&
    current.every((stroke, i) => sameStrokePoints(stroke, snapshot[i]));
  const parentDraftStrokesRef = useRef<readonly AnnotationStroke[]>(liveParentStrokes);
  const parentRevisionRef = useRef(0);
  const publishedStrokesRef = useRef<readonly AnnotationStroke[]>([
    ...baselineStrokesRef.current,
  ]);
  const publishedParentRevisionRef = useRef(0);
  if (!sameStrokeArray(liveParentStrokes, parentDraftStrokesRef.current)) {
    parentDraftStrokesRef.current = liveParentStrokes;
    parentRevisionRef.current += 1;
  }
  isAnnotatingRef.current = isAnnotating;
  annotationDisabledRef.current = annotationDisabled;
  annotationEditRef.current = annotationEdit;
  strokesRef.current = strokes;

  useEffect(() => {
    if (!annotationDisabled) return;
    setIsAnnotating(false);
    resetDraftStroke();
  }, [annotationDisabled]);

  useEffect(() => {
    if (isAnnotating || !spaceHeldRef.current) return;
    spaceHeldRef.current = false;
    setSpaceHeld(false);
  }, [isAnnotating]);

  const currentNaturalSize = naturalSize?.src === currentSrc ? naturalSize : null;
  const fittedImageSize = currentNaturalSize
    ? containImageSize(
        { width: currentNaturalSize.w, height: currentNaturalSize.h },
        viewportSize.width - 80,
        viewportSize.height - 160,
      )
    : null;

  const syncAnnotationDraft = useCallback((
    next: AnnotationStroke[],
    programmatic = false,
    preserveRedoStack = false,
  ) => {
    if (!programmatic && annotationEditorLocked()) return;
    const currentParentStrokes = parentDraftStrokesRef.current;
    const previousPublished = publishedStrokesRef.current;
    const previousLocalStrokes = strokesRef.current;
    let reconciled = next;
    if (
      parentRevisionRef.current !== publishedParentRevisionRef.current &&
      !sameStrokeArray(currentParentStrokes, previousPublished)
    ) {
      const added = next.filter(
        (stroke) => !previousLocalStrokes.some((local) => sameStrokePoints(local, stroke)),
      );
      const removed = previousLocalStrokes.filter(
        (stroke) => !next.some((entry) => sameStrokePoints(entry, stroke)),
      );
      const parentBase = currentParentStrokes.filter(
        (stroke) => !removed.some((entry) => sameStrokePoints(entry, stroke)),
      );
      const externalAdded = currentParentStrokes.filter(
        (stroke) =>
          !previousPublished.some((published) => sameStrokePoints(published, stroke)),
      );
      const externalRemoved = previousPublished.filter(
        (stroke) =>
          !currentParentStrokes.some((parent) => sameStrokePoints(parent, stroke)),
      );
      const savedBaseline = [
        ...baselineStrokesRef.current.filter(
          (stroke) =>
            !externalRemoved.some((entry) => sameStrokePoints(entry, stroke)),
        ),
        ...externalAdded.filter(
          (stroke) =>
            !externalRemoved.some((entry) => sameStrokePoints(entry, stroke)) &&
            !baselineStrokesRef.current.some((saved) => sameStrokePoints(saved, stroke)),
        ),
      ];
      reconciled = [
        ...parentBase,
        ...added.filter(
          (stroke) => !parentBase.some((base) => sameStrokePoints(base, stroke)),
        ),
      ];
      baselineStrokesRef.current = savedBaseline;
      if (!preserveRedoStack) setRedoStack([]);
    }
    strokesRef.current = reconciled;
    setStrokes(reconciled);
    publishedStrokesRef.current = reconciled;
    publishedParentRevisionRef.current = parentRevisionRef.current;
    if (annotationDisabledRef.current) return;
    annotationEditRef.current?.onDraftChange?.({
      strokes: reconciled.map((stroke) => ({ points: [...stroke.points] })),
    });
  }, [annotationEditorLocked, setRedoStack]);
  const syncAnnotationDraftRef = useRef(syncAnnotationDraft);
  syncAnnotationDraftRef.current = syncAnnotationDraft;

  const undoLastStroke = useCallback(() => {
    if (annotationEditorLocked()) return;
    const current = strokesRef.current;
    if (current.length === 0) return;
    setRedoStack([...redoStackRef.current, current[current.length - 1]]);
    syncAnnotationDraftRef.current(current.slice(0, -1), false, true);
  }, [annotationEditorLocked, setRedoStack]);

  const redoStroke = useCallback(() => {
    if (annotationEditorLocked()) return;
    const redo = redoStackRef.current;
    if (redo.length === 0) return;
    setRedoStack(redo.slice(0, -1));
    syncAnnotationDraftRef.current([...strokesRef.current, redo[redo.length - 1]], false, true);
  }, [annotationEditorLocked, setRedoStack]);

  const performDiscardAnnotation = () => {
    if (annotationEditorLocked()) return;
    if (autoAnnotate) {
      handleClose();
      return;
    }
    resetDraftStroke();
    setRedoStack([]);
    syncAnnotationDraftRef.current([...baselineStrokesRef.current]);
    setIsAnnotating(false);
  };
  const annotationWriterRef = useRef({
    undo: undoLastStroke,
    redo: redoStroke,
    discard: performDiscardAnnotation,
  });
  annotationWriterRef.current = {
    undo: undoLastStroke,
    redo: redoStroke,
    discard: performDiscardAnnotation,
  };

  const hasUnsavedStrokeChanges = (): boolean => {
    if (draftStrokeRef.current) return true;
    const current = strokesRef.current;
    const baseline = baselineStrokesRef.current;
    return current.length !== baseline.length || current.some((s, i) => s !== baseline[i]);
  };
  const sameStrokeSnapshot = (
    current: readonly AnnotationStroke[],
    snapshot: readonly AnnotationStroke[],
  ): boolean =>
    draftStrokeRef.current === null &&
    current.length === snapshot.length &&
    current.every((s, i) => s === snapshot[i]);

  const confirmDialog = useOptionalConfirmDialog();
  const discardAnnotation = async (): Promise<void> => {
    if (confirmPendingRef.current || isClosingRef.current) return;
    busyLeaveSettledRef.current = false;
    if (!confirmDialog || !hasUnsavedStrokeChanges()) {
      annotationWriterRef.current.discard();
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
        settleBusyLeave();
      }, 0);
    }
    if (confirmed && mountedRef.current) annotationWriterRef.current.discard();
  };
  const activeCollection = useContext(ActivePreviewCollection);
  activeCollectionRef.current = activeCollection;
  const messageStreamTrimHost = useContext(MessageStreamPreviewScope);
  const messageStreamRowKey = useContext(MessageStreamPreviewRowScope);
  const workGroupPreviewId = useContext(WorkGroupPreviewScope);
  const workGroupAncestors = useContext(WorkGroupPreviewAncestors);
  const persistentWorkGroupPreviewHost = useContext(PersistentWorkGroupPreviewScope);
  const previewHostId = useContext(PreviewHostScope);
  const previewAncestorHosts = useMemo(
    () =>
      Array.from(
        new Set(
          [...workGroupAncestors, previewHostId, workGroupPreviewId].filter(
            (id): id is string => typeof id === 'string',
          ),
        ),
      ),
    [workGroupAncestors, previewHostId, workGroupPreviewId],
  );
  const requestClose = async (leave = handleClose): Promise<PreviewLeaveOutcome> => {
    if (isClosingRef.current) {
      leave();
      return 'applied';
    }
    busyLeaveSettledRef.current = false;
    if (confirmPendingRef.current || annotationEditorLocked()) {
      const closeIntent = leave === handleClose;
      busyLeaveIntentRef.current = closeIntent ? 'close' : 'navigation';
      return 'busy';
    }
    const unsaved = hasUnsavedStrokeChanges();
    if (!unsaved) {
      leave();
      return 'applied';
    }
    if (annotationDisabledRef.current || !confirmDialog) {
      if (draftOwnedByParent && leave === handleClose) {
        leave();
        return 'applied';
      }
      return 'cancelled';
    }
    confirmPendingRef.current = true;
    try {
      const canSave =
        !annotationDisabledRef.current &&
        Boolean(annotationEditRef.current || chatSessionId);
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
      if (!mountedRef.current) return 'cancelled';
      if (choice === 'tertiary') {
        syncAnnotationDraftRef.current([...baselineStrokesRef.current]);
        if (busyLeaveIntentRef.current !== null) return 'busy';
        leave();
        return 'applied';
      }
      if (choice === 'confirm') {
        if (annotationDisabledRef.current) return 'cancelled';
        const saved: AnnotationSaveOutcome = annotationEditRef.current
          ? await handleAnnotationSave(leave)
          : await handleSendToChat(leave);
        if (saved === 'resettle') return 'busy';
        return saved === 'applied' ? 'applied' : 'cancelled';
      }
      return 'cancelled';
    } finally {
      setTimeout(() => {
        confirmPendingRef.current = false;
        settleBusyLeave();
      }, 0);
    }
  };
  requestCloseRef.current = requestClose;
  useEffect(() => {
    const scope = activeCollection?.scopeRef;
    const panel = overlayRef.current;
    if (!scope || !panel) return;
    scope.current = panel;
    return () => {
      if (scope.current === panel) scope.current = null;
    };
  }, [activeCollection?.scopeRef]);
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = (leave) => requestCloseRef.current(leave);
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef]);
  useEffect(() => {
    if (!activeCollection) return;
    activeCollection.beforeLeave.current = (leave) => requestCloseRef.current(leave);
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
    baselineStrokesRef.current = editableItemStrokes(
      galleryItems[index],
      failedAnnotationSourcesRef.current,
    );
    resetDraftStroke();
    setRedoStack([]);
    syncAnnotationDraftRef.current([...baselineStrokesRef.current], true);
    setNaturalSize(null);
  }, [index, resetViewport]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const trackWheelSource = createWheelSourceTracker();
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      focusPreviewPanel();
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
        cy: e.clientY - rect.top - rect.height / 2,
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
  }, [applyViewport, focusPreviewPanel, markWheeling]);

  const endPan = useCallback(() => {
    const target = panCaptureTargetRef.current;
    const pointerId = panPointerIdRef.current;
    if (target && pointerId !== null) {
      try {
        if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture?.(pointerId);
        }
      } catch {
      }
    }
    panCaptureTargetRef.current = null;
    panPointerIdRef.current = null;
    setIsDragging(false);
    dragStartRef.current = null;
    setTimeout(() => {
      dragMovedRef.current = false;
    }, 0);
  }, []);

  function startPan(
    clientX: number,
    clientY: number,
    pointerId?: number,
    target?: HTMLElement | null,
  ) {
    if (viewportRef.current.scale <= 1) return;
    dragMovedRef.current = false;
    setIsDragging(true);
    const current = viewportRef.current;
    dragStartRef.current = { x: clientX, y: clientY, tx: current.tx, ty: current.ty };
    panPointerIdRef.current = pointerId ?? null;
    panCaptureTargetRef.current = target ?? null;
    if (pointerId !== undefined && target && typeof target.setPointerCapture === 'function') {
      try {
        target.setPointerCapture(pointerId);
      } catch {
      }
    }
  }

  function handleImagePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    focusPreviewPanel();
    startPan(e.clientX, e.clientY, e.pointerId, e.currentTarget);
  }

  function handleImageMouseDown(e: React.MouseEvent) {
    if (panPointerIdRef.current !== null || e.button !== 0) return;
    e.preventDefault();
    focusPreviewPanel();
    startPan(e.clientX, e.clientY);
  }

  function handlePanLostPointerCapture(e: React.PointerEvent<HTMLDivElement>) {
    if (panPointerIdRef.current === e.pointerId) endPan();
  }

  useEffect(() => {
    if (!isDragging) return;
    const applyMove = (clientX: number, clientY: number) => {
      const start = dragStartRef.current;
      if (!start) return;
      const dx = clientX - start.x;
      const dy = clientY - start.y;
      if (Math.abs(dx) > DRAG_CLICK_SUPPRESS_PX || Math.abs(dy) > DRAG_CLICK_SUPPRESS_PX) {
        dragMovedRef.current = true;
      }
      applyViewport({
        scale: viewportRef.current.scale,
        tx: start.tx + dx,
        ty: start.ty + dy,
      });
    };
    const onPointerMove = (e: globalThis.PointerEvent) => {
      const pointerId = panPointerIdRef.current;
      if (pointerId !== null && e.pointerId !== pointerId) return;
      if (e.buttons === 0) {
        endPan();
        return;
      }
      applyMove(e.clientX, e.clientY);
    };
    const onMouseMove = (e: globalThis.MouseEvent) => {
      if (panPointerIdRef.current !== null) return;
      applyMove(e.clientX, e.clientY);
    };
    const onPointerUp = (e: globalThis.PointerEvent) => {
      if (panPointerIdRef.current === null || e.pointerId === panPointerIdRef.current) endPan();
    };
    const onMouseUp = () => {
      if (panPointerIdRef.current === null) endPan();
    };
    const onLostPointerCapture = (e: Event) => {
      const pointerId = (e as PointerEvent).pointerId;
      if (panPointerIdRef.current === null || pointerId === panPointerIdRef.current) endPan();
    };
    const onBlur = () => endPan();
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('lostpointercapture', onLostPointerCapture);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('lostpointercapture', onLostPointerCapture);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [applyViewport, endPan, isDragging]);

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
      cy: e.clientY - rect.top - rect.height / 2,
    };
    applyViewport(
      zoomAtPoint(current, point, IMAGE_DOUBLE_CLICK_SCALE, IMAGE_MIN_SCALE, LIGHTBOX_MAX_SCALE),
    );
  }

  const draftStrokeRef = useRef<AnnotationStroke | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const draftPathCacheRef = useRef<DraftSvgPathCache | null>(null);
  const draftRafRef = useRef<number | null>(null);
  const draftOutlinePathRef = useRef<SVGPathElement>(null);
  const draftStrokePathRef = useRef<SVGPathElement>(null);
  const draftPathRefs = useRef<AnnotationDraftPathRefs>({
    outline: draftOutlinePathRef,
    stroke: draftStrokePathRef,
  }).current;
  const naturalSizeRef = useRef<{ w: number; h: number } | null>(null);
  naturalSizeRef.current = currentNaturalSize;

  function writeDraftPath(d: string) {
    draftOutlinePathRef.current?.setAttribute('d', d);
    draftStrokePathRef.current?.setAttribute('d', d);
  }

  function paintDraftStroke() {
    draftRafRef.current = null;
    const draft = draftStrokeRef.current;
    const size = naturalSizeRef.current;
    if (!draft || !size) return;
    draftPathCacheRef.current = extendDraftSvgPath(
      draft.points,
      size.w,
      size.h,
      draftPathCacheRef.current,
    );
    writeDraftPath(draftPathCacheRef.current.d);
  }

  function scheduleDraftPaint() {
    if (draftRafRef.current !== null) return;
    draftRafRef.current = requestAnimationFrame(paintDraftStroke);
  }

  function resetDraftStroke() {
    if (draftRafRef.current !== null) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = null;
    }
    draftStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    draftPathCacheRef.current = null;
    writeDraftPath('');
  }

  useEffect(
    () => () => {
      if (draftRafRef.current !== null) cancelAnimationFrame(draftRafRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (drawingPointerIdRef.current === null && draftStrokeRef.current === null) {
      draftPathCacheRef.current = null;
      writeDraftPath('');
    }
  }, [strokes]);

  function pointFromClient(clientX: number, clientY: number) {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return normalizePoint(clientX, clientY, rect);
  }

  function handleAnnotateMouseDown(e: React.MouseEvent) {
    if (panPointerIdRef.current !== null || annotationDisabled || (e.button !== 0 && e.button !== 1)) return;
    focusPreviewPanel();
    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      e.preventDefault();
      startPan(e.clientX, e.clientY);
      return;
    }
    if (e.button === 0) e.preventDefault();
  }

  function handleAnnotatePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (
      annotationDisabled ||
      annotationEditorLocked() ||
      (e.button !== 0 && e.button !== 1)
    )
      return;
    focusPreviewPanel();
    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      e.preventDefault();
      startPan(e.clientX, e.clientY, e.pointerId, e.currentTarget);
      return;
    }
    if (e.button !== 0 || spaceHeldRef.current) return;
    if (drawingPointerIdRef.current !== null) return;
    const point = pointFromClient(e.clientX, e.clientY);
    if (!point) return;
    draftStrokeRef.current = { points: [point] };
    draftPathCacheRef.current = null;
    drawingPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
    }
    scheduleDraftPaint();
  }

  function handleAnnotatePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    const draft = draftStrokeRef.current;
    if (!draft) return;
    const point = pointFromClient(e.clientX, e.clientY);
    if (!point || !shouldAppendPoint(draft, point)) return;
    draft.points.push(point);
    scheduleDraftPaint();
  }

  function commitDraftStroke(draft: AnnotationStroke | null) {
    drawingPointerIdRef.current = null;
    draftStrokeRef.current = null;
    if (draftRafRef.current !== null) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = null;
    }
    if (draft && draft.points.length > 0) {
      setRedoStack([]);
      syncAnnotationDraftRef.current([...strokesRef.current, draft], true);
    } else {
      draftPathCacheRef.current = null;
      writeDraftPath('');
    }
  }

  function finishAnnotateStroke(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    commitDraftStroke(draftStrokeRef.current);
  }

  function freezeStrokeSnapshot(): AnnotationStroke[] {
    if (draftStrokeRef.current) commitDraftStroke(draftStrokeRef.current);
    return [...strokesRef.current];
  }

  function cancelAnnotateStroke(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    const draft = draftStrokeRef.current;
    const rect = imgRef.current?.getBoundingClientRect();
    if (
      draft &&
      rect &&
      annotationStrokeScreenLength(draft.points, rect.width, rect.height) <
        INTERRUPTED_STROKE_DISCARD_SCREEN_PX
    ) {
      resetDraftStroke();
      return;
    }
    finishAnnotateStroke(e);
  }

  async function materializeAnnotatedImage(sourceUrl: string): Promise<{ blob: Blob; mimeType: string }> {
    const source = await loadImageSourceBase64(sourceUrl);
    return burnInAnnotations(source, strokesRef.current);
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (confirmPendingRef.current || e.defaultPrevented) return;
      const annotationShortcutsEnabled =
        !annotationDisabledRef.current && isAnnotatingRef.current;
      if (e.key === 'Escape') {
        if (e.repeat || e.isComposing || e.keyCode === 229) return;
        const overlay = overlayRef.current;
        if (!overlay || isLightboxCovered(overlay)) return;
        if (performance.now() - lastMenuCloseAt.current < 150) return;
        if (
          e.target instanceof Element &&
          !overlay.contains(e.target) &&
          e.target.closest(
            '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
          )
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (annotationShortcutsEnabled && lightboxOwnsShortcutTarget(e.target, overlay)) {
          if (!hasUnsavedStrokeChanges()) annotationWriterRef.current.discard();
          else void requestCloseRef.current();
          return;
        }
        void requestCloseRef.current();
        return;
      }
      if (isEditableKeyboardTarget(e.target)) return;
      if (e.target instanceof Element && e.target.closest('[role="menu"]')) return;
      if (!lightboxOwnsShortcutTarget(e.target, overlayRef.current)) return;
      if (e.code === 'Space' || e.key === ' ') {
        if (annotationShortcutsEnabled && !isSpacePanExemptTarget(e.target)) {
          e.preventDefault();
          if (!spaceHeldRef.current) {
            spaceHeldRef.current = true;
            setSpaceHeld(true);
          }
        }
        return;
      }
      if (annotationShortcutsEnabled && (e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) annotationWriterRef.current.redo();
        else annotationWriterRef.current.undo();
        return;
      }
      if (
        annotationShortcutsEnabled &&
        !isMacPlatform() &&
        e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === 'y' || e.key === 'Y')
      ) {
        e.preventDefault();
        annotationWriterRef.current.redo();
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
      if (annotationShortcutsEnabled) return;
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
      if ((e.code === 'Space' || e.key === ' ') && spaceHeldRef.current) {
        e.preventDefault();
        spaceHeldRef.current = false;
        setSpaceHeld(false);
      }
    };
    const blurHandler = () => {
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

  function handleClose() {
    if (isClosingRef.current || pendingSourceRef?.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(() => {
      if (mountedRef.current) onClose();
    }, 200);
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
    !annotationDisabled &&
    (annotationEditRef.current ? true : canSendToChat) &&
    naturalSize !== null &&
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
    await copyImage(strokesRef.current);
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
      if (strokesRef.current.length > 0) {
        const { blob } = await materializeAnnotatedImage(saveUrl);
        saveUrl = await blobToDataUrl(blob);
      }
      const res = await saveImageAs(saveUrl);
      if (!res.canceled) toast.success(t('chat.media.imageSaved'));
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.saveFailed'));
    }
  }

  function finishAnnotationSave(
    strokes: readonly AnnotationStroke[],
    afterSave: () => void,
  ): AnnotationSaveOutcome {
    if (!mountedRef.current) return 'failed';
    if (!sameStrokeSnapshot(strokesRef.current, strokes)) return 'resettle';
    baselineStrokesRef.current = strokes;
    if (busyLeaveIntentRef.current !== null) return 'resettle';
    afterSave();
    return 'applied';
  }

  async function handleSendToChat(afterSave = handleClose): Promise<AnnotationSaveOutcome> {
    if (!chatSessionId || annotationEditorLocked()) return 'failed';
    syncAnnotationDraftRef.current(strokesRef.current);
    const strokes = freezeStrokeSnapshot();
    setAnnotationOperationInFlight(true);
    setMenuPos(null);
    try {
      const actionSrc = resolveActionSrc ? await resolveActionSrc() : currentSrc;
      if (actionSrc === undefined) return 'failed';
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
          annotationStrokes: strokes.map((stroke) => ({ points: [...stroke.points] })),
        };
      } else {
        const rasterizeToAttachment = async (): Promise<AttachedFile> => {
          const source = await loadImageSourceBase64(actionSrc);
          const { blob, mimeType } = await burnInAnnotations(source, [], 'image/png');
          const name = `image-${Date.now()}.png`;
          const cached = await window.electronAPI.cacheImageFromBuffer({
            sessionId: chatSessionId,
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
            ...(strokes.length > 0
              ? {
                  annotationStrokes: strokes.map((stroke) => ({
                    points: [...stroke.points],
                  })),
                }
              : {}),
          };
        };
        if (!isDirectCacheable(actionSrc)) {
          attached = await rasterizeToAttachment();
        } else {
          try {
            const meta = await window.electronAPI.cacheMediaForSession({
              url: actionSrc,
              sessionId: chatSessionId,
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
              ...(strokes.length > 0
                ? {
                    annotationStrokes: strokes.map((stroke) => ({
                      points: [...stroke.points],
                    })),
                  }
                : {}),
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
      flushDraft(chatSessionId);
      const existing = getDraft(chatSessionId);
      saveDraft(
        chatSessionId,
        {
          text: existing?.text ?? null,
          attachments: [...(existing?.attachments ?? []), attached],
          quotes: existing?.quotes ?? [],
          browserComments: existing?.browserComments ?? [],
        },
        { preserveRemoteOptimisticRecovery: true },
      );
      toast.success(t('chat.media.sentToChat'));
      return finishAnnotationSave(strokes, afterSave);
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.sendToChatFailed'));
      return 'failed';
    } finally {
      setAnnotationOperationInFlight(false);
    }
  }

  async function handleAnnotationSave(afterSave = handleClose): Promise<AnnotationSaveOutcome> {
    const writer = annotationEditRef.current;
    if (
      annotationDisabledRef.current ||
      !writer ||
      annotationEditorLocked()
    )
      return 'failed';
    syncAnnotationDraftRef.current(strokesRef.current);
    const savedStrokes = freezeStrokeSnapshot();
    setAnnotationOperationInFlight(true);
    try {
      await writer.onSave({
        strokes: savedStrokes.map((stroke) => ({ points: [...stroke.points] })),
      });
      return finishAnnotationSave(savedStrokes, afterSave);
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.annotateSaveFailed'));
      return 'failed';
    } finally {
      setAnnotationOperationInFlight(false);
    }
  }

  const closeFromBackdrop = () => {
    if (performance.now() - lastMenuCloseAt.current < 150) return;
    if (isAnnotating) return;
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    void requestClose();
  };

  const panelStyle = {
    position: 'fixed',
    left: panelRect.x,
    top: panelRect.y,
    width: panelRect.width,
    height: panelRect.height,
    overflow: 'hidden',
    zIndex: Z_INDEX_LAYERS.fullscreen,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transition: 'opacity 200ms ease',
    opacity: isVisible ? 1 : 0,
    cursor: 'default',
    '--preview-width': `${panelRect.width}px`,
    '--preview-height': `${panelRect.height}px`,
    ...WINDOW_NO_DRAG_STYLE,
  } as React.CSSProperties;

  const viewerLocalAnnotationPending =
    !draftOwnedByParent &&
    (hasUnsavedStrokeChanges() || annotationOperationInFlight);

  const overlay = (
    <FocusScope
      onUnmountAutoFocus={restorePreviewFocus}
      asChild
      onMountAutoFocus={(event) => {
        event.preventDefault();
        focusPreviewPanel();
      }}
    >
    <div
      ref={overlayRef}
      data-lightbox-layer
      data-preview-window-mode={panelMode}
      data-preview-annotation-unsaved={viewerLocalAnnotationPending ? 'true' : undefined}
      data-preview-annotation-trim-host={
        viewerLocalAnnotationPending && messageStreamTrimHost ? messageStreamTrimHost : undefined
      }
      data-preview-annotation-row-key={
        viewerLocalAnnotationPending && messageStreamRowKey ? messageStreamRowKey : undefined
      }
      data-work-group-preview={workGroupPreviewId ?? undefined}
      data-preview-host={previewHostId ?? workGroupPreviewId ?? undefined}
      data-preview-ancestor-hosts={
        previewAncestorHosts.length ? JSON.stringify(previewAncestorHosts) : undefined
      }
      data-preview-persistent-narration={persistentWorkGroupPreviewHost ?? undefined}
      role="dialog"
      aria-modal={false}
      tabIndex={-1}
      aria-label={filename ?? t('attachmentPreview.image')}
      className={PREVIEW_PANEL_CLASS}
      style={panelStyle}
      onPointerDownCapture={focusPreviewPanel}
      onFocusCapture={activatePreviewPanel}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        closeFromBackdrop();
      }}
    >
        <PreviewHeader
          name={
            (index === gallery.start ? filename : undefined) ||
            currentItem.name ||
            previewSourceName(currentSrc, t('attachmentPreview.image'))
          }
          detail={
            currentNaturalSize ? `${currentNaturalSize.w} × ${currentNaturalSize.h}` : undefined
          }
          onClose={() => {
            void requestClose();
          }}
          onSave={canSaveAs ? handleSaveAs : undefined}
          actions={<ImagePreviewWindowActions mode={panelMode} onDock={dock} />}
          isDraggable
          onPointerDown={handleHeaderPointerDown}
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
            <p>{t('chat.media.imageMissing')}</p>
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
                : 'crosshair'
            : scale > 1
              ? isDragging
                ? 'grabbing'
                : 'grab'
              : 'default',
          touchAction: isAnnotating ? 'none' : undefined,
        }}
        onMouseDown={isAnnotating ? handleAnnotateMouseDown : handleImageMouseDown}
        onPointerDown={isAnnotating ? handleAnnotatePointerDown : handleImagePointerDown}
        onPointerMove={isAnnotating ? handleAnnotatePointerMove : undefined}
        onPointerUp={isAnnotating ? finishAnnotateStroke : undefined}
        onPointerCancel={isAnnotating ? cancelAnnotateStroke : undefined}
        onLostPointerCapture={isAnnotating ? finishAnnotateStroke : handlePanLostPointerCapture}
        onDoubleClick={isAnnotating ? undefined : handleImageDoubleClick}
      >
        <img
            key={`${retryVersion}:${itemImage.revision}`}
            ref={imgRef}
          src={previewImgSrc}
          alt=""
          draggable={false}
          style={{
            display: 'block',
            width: fittedImageSize?.width,
            height: fittedImageSize?.height,
            maxWidth: 'calc(var(--preview-width) - 80px)',
            maxHeight: 'calc(var(--preview-height) - 160px)',
            objectFit: 'contain',
            userSelect: 'none',
          }}
          onLoad={(e) => {
              setLoadFailed(null);
              setNaturalSize({
              src: currentSrc,
              w: e.currentTarget.naturalWidth,
              h: e.currentTarget.naturalHeight,
            });
          }}
          onContextMenu={(e) => {
            if (!hasAnyAction || isAnnotating) return;
            e.preventDefault();
            e.stopPropagation();
            setMenuPos({ x: e.clientX, y: e.clientY });
          }}
          onError={() => {
            const sourceUrl = currentItem.annotationSourceUrl;
            if (sourceUrl && currentSrc === sourceUrl && currentItem.src !== sourceUrl) {
              log.info('annotation source missing, falling back to burned image');
              setFailedAnnotationSources((prev) => new Set(prev).add(sourceUrl));
              baselineStrokesRef.current = EMPTY_STROKES;
              resetDraftStroke();
              setRedoStack([]);
              syncAnnotationDraftRef.current([], true);
              return;
            }
              setLoadFailed(currentLoad);
          }}
        />
        {currentNaturalSize && (strokes.length > 0 || isAnnotating) ? (
          <AnnotationStrokesSvg
            strokes={strokes}
            naturalWidth={currentNaturalSize.w}
            naturalHeight={currentNaturalSize.h}
            style={ANNOTATION_OVERLAY_STYLE}
            draftRefs={draftPathRefs}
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
        <PreviewFooter>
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
          <LightboxToolbarButton label={t('attachmentPreview.fit')}
          onClick={resetViewport}>
            <Maximize className="h-4 w-4" />
          </LightboxToolbarButton>
          <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
          {isAnnotating ? (
            <>
          <LightboxToolbarButton
            onClick={() => void discardAnnotation()}
            label={t('chat.media.annotateDiscard')}
            keepPointerFocus
          >
            <X className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
            onClick={undoLastStroke}
            label={t('chat.media.annotateUndo')}
            disabled={strokes.length === 0}
            keepPointerFocus
          >
            <Undo2 className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
            onClick={redoStroke}
            label={t('chat.media.annotateRedo')}
            disabled={!canRedo}
            keepPointerFocus
          >
            <Redo2 className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
              onClick={() =>
                void (annotationEditRef.current
                  ? handleAnnotationSave()
                  : handleSendToChat())
              }
              label={t(
                annotationEditRef.current
                  ? 'chat.media.annotateSave'
                  : 'chat.media.sendToChat',
              )}
              keepPointerFocus
            >
              <Check className="h-4 w-4" />
            </LightboxToolbarButton>
            </>
          ) : (
            <>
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
        <ImagePreviewResizeHandle onResizeStart={startResize} />
      </div>
    </FocusScope>
  );

  return createPortal(overlay, document.body);
}
