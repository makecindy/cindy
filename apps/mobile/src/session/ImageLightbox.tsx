import type { MessageImageOpen } from './messageImageOpen';
import { useNavigation } from 'expo-router';
import { NativePreviewModal } from './NativePreviewModal';
import { Image } from 'expo-image';
import { memo, useCallback,
  useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Platform,
  Pressable,
  StatusBar,
  ToastAndroid,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from '@/components/AppText';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { Download, Maximize, MessageSquarePlus, Pen, Share as ShareIcon, Undo2,
  Redo2,
  X,
} from 'lucide-react-native';
import Svg, { Path } from 'react-native-svg';
import { fontWeight, iconSize, iconStroke, lineHeight, motionDuration, radius, spacing, typeScale } from '@/theme';
import { useStableCallback } from '@/hooks/useStableCallback';
import { Gesture, GestureDetector, GestureHandlerRootView } from '@/platform/gestureHandler';
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';
import type { MobileMediaPlayerStatus } from '@/session/mediaPlayerWebViewHtml';
import { NativeVideoPlayer, type SlowVideoStart } from '@/session/NativeVideoPlayer';
import { useVideoPreviewChrome } from './useVideoPreviewChrome';
import type { VideoPreviewOptions } from './VideoPreviewControls';
import { PreviewNavigationContext } from './PreviewNavigation';
import { videoCompatForPlatform } from './videoCompat';
import { PreviewPager, usePreviewPager } from './PreviewPager';
import { VideoDownloadButton } from '@/session/VideoDownloadButton';
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import {
  PreviewGlassGroup,
  PreviewHeader,
  PreviewFooter,
  PreviewIconButton,
  PREVIEW_FOOTER_ROW_HEIGHT,
} from "./PreviewChrome";
import { previewSourceName } from "@cindy/maker-shared/attachment-preview";
import { useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  isDesktopLocalMediaUrl,
  isResolvedRemoteMediaFresh,
  mediaLoadFailureKey,
  type MobileResolvedRemoteMedia,
  type ResolveRemoteMediaFn,
} from '@/session/remoteMedia';
import { retainProtectedRemoteMediaFile } from '@/session/remoteMediaDiskCache';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { ImageQrResolution } from '@cindy/maker-shared/image-qr-code';
import { ImageQrActionSheet } from '@/session/ImageQrActionSheet';
import {
  formatMobileImageQrCopyLabel,
  formatMobileImageQrOpenLabel,
  performMobileImageQrCopy,
  performMobileImageQrOpen,
  scanMobileImageQrResult,
} from '@/session/imageQrScanner';
import {
  bakeLightboxOrigin,
  canShareLightboxImage,
  compensateLightboxOrigin,
  clampLightboxTranslation,
  dragLightboxVisualPan,
  isLightboxZoomed,
  lightboxBackgroundOpacity,
  lightboxContainedSize,
  lightboxDoubleTapTranslate,
  lightboxImageLayers,
  lightboxInitialIndex,
  lightboxPageIndex,
  lightboxPanRelease,
  lightboxPinchAnchor,
  lightboxPinchOrigin,
  lightboxPinchSettle,
  lightboxPinchTranslation,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_TAP_MAX_DISTANCE,
  nextDoubleTapScale,
  reclampLightboxPan,
  rubberBandLightboxScale,
  shouldDismissLightbox,
  unrubberLightboxScale,
} from '@/session/imageLightboxModel';
import {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_STROKE_COLOR,
  annotationBaseRect,
  annotationDisplayRect,
  annotationMinPointDistanceForRect,
  annotationOutlineWidth,
  annotationStrokesEqual,
  annotationStrokeToSvgPath,
  annotationStrokeWidth,
  canAnnotateImageMime,
  normalizeAnnotationPoint,
  shouldAppendAnnotationPoint,
  shouldDiscardInterruptedStroke,
  type AnnotationStroke,
} from '@/session/imageAnnotationModel';

const LIGHTBOX_SETTLE_SPRING = { damping: 30, stiffness: 260, mass: 1 } as const;

type PageResolveState = (
  | { status: 'loading'; media?: MobileResolvedRemoteMedia }
  | { status: 'ready'; media: MobileResolvedRemoteMedia }
  | { status: 'error'; error?: unknown; media?: MobileResolvedRemoteMedia }
) & { sourceUnavailable?: boolean; autoPlay?: boolean; startAt?: number };

export interface ImageLightboxAction {
  key: string;
  label: string;
  icon: React.ComponentType<{ color?: string; size?: number; strokeWidth?: number;
  }>;
  onPress: (image: MobileMessageGalleryImage) => void;
}

export interface ImageLightboxAnnotationConfig {
  submitLabel: string;
  allowDirectSubmit?: boolean;
  onSubmit: (
    image: MobileMessageGalleryImage,
    displayUri: string,
    strokes: AnnotationStroke[],
    context: { mimeType?: string; naturalWidth?: number; naturalHeight?: number;
    },
  ) => void | Promise<void>;
  initialStrokesFor?: (image: MobileMessageGalleryImage) => readonly AnnotationStroke[] | undefined;
  annotationBlockedReason?: (image: MobileMessageGalleryImage) => string | undefined;
  prewarm?: () => () => void;
}

export type LightboxEntry = MobileMessageGalleryImage | {
  key: string;
  title: string;
  url: string;
  payload?: never;
  ownsHorizontalPan: boolean;
  video?: boolean;
  renderDocument(): React.ReactNode;
};

function visual(entry: LightboxEntry | undefined) {
  return entry?.payload ? entry : undefined;
}

export interface ImageLightboxProps<T extends LightboxEntry = MobileMessageGalleryImage> {
  imageOpen?: MessageImageOpen;
  images: readonly T[];
  embedded?: { onZoomChange(zoomed: boolean): void; width: number };
  initialUrl: string;
  initialImageKey?: string;
  onClose(): void;
  resolveOpaqueSource?: boolean;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  onReleaseRemoteMedia?: (sourceUrl: string, media: MobileResolvedRemoteMedia) => void;
  onShareImage?: (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType?: string,
    sizeBytes?: number,
  ) => void | Promise<void>;
  extraActions?: readonly ImageLightboxAction[];
  showFileHeader?: boolean;
  annotation?: ImageLightboxAnnotationConfig;
  autoAnnotate?: boolean;
}

export const ImageLightbox = memo(function ImageLightbox({
  images,
  initialUrl,
  initialImageKey,
  embedded,
  imageOpen,
  onClose,
  onResolveRemoteMedia,
  resolveOpaqueSource = false,
  onReleaseRemoteMedia,
  onShareImage,
  extraActions,
  annotation: imageAnnotation,
  autoAnnotate = false,
}: ImageLightboxProps<LightboxEntry>) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { width: windowWidth, height } = useWindowDimensions();
  const width = embedded?.width ?? windowWidth;
  const chrome = usePreviewChromeFrame();
  const chromeTop = chrome.documentContentTop;
  const chromeBottom = chrome.bottom + PREVIEW_FOOTER_ROW_HEIGHT;
  const [zoomCommand, setZoomCommand] = useState<{
    id: number;
    action: "fit" | "actual";
    imageKey?: string;
  }>({ id: 0, action: "fit" });
  const requestZoom = (action: "fit" | "actual") =>
    setZoomCommand((previous) => ({
      id: previous.id + 1,
      action,
      imageKey: images[activeIndex]?.key,
    }));
  const urls = useMemo(() => images.map((image) => image.url), [images]);
  useEffect(() => () => imageOpen?.record('left'), [imageOpen]);
  const initialKeyIndex = initialImageKey ? images.findIndex((image) => image.key === initialImageKey) : -1;
  const initialIndex = initialKeyIndex >= 0 ? initialKeyIndex : lightboxInitialIndex(urls, initialUrl);
  const [activePage, setActivePage] = useState(() => {
    const image = images[initialIndex];
    return { key: image?.key, url: image?.url, galleryImageKey: image?.payload?.galleryImageKey,
      galleryImageSlot: image?.payload?.galleryImageSlot, index: initialIndex };
  });
  const keyIndex = images.findIndex((image) => image.key === activePage.key);
  const slotIndex = keyIndex < 0 && activePage.galleryImageKey && activePage.galleryImageSlot !== undefined
    ? images.findIndex((image) => image.payload?.galleryImageSlot === activePage.galleryImageSlot) : -1;
  const urlIndex = keyIndex < 0 && !activePage.galleryImageKey
    ? images.findIndex((image) => image.url === activePage.url) : -1;
  const activeIndex = keyIndex >= 0 ? keyIndex : slotIndex >= 0 ? slotIndex : urlIndex >= 0 ? urlIndex
    : Math.max(0, Math.min(activePage.index, images.length - 1));
  const activePageKey = images[activeIndex]?.key;
  const activePageUrl = images[activeIndex]?.url;
  const selectedUrlRef = useRef(activePageUrl);
  useLayoutEffect(() => { selectedUrlRef.current = activePageUrl; }, [activePageUrl]);
  const activeGalleryImageKey = images[activeIndex]?.payload?.galleryImageKey;
  const activeGalleryImageSlot = images[activeIndex]?.payload?.galleryImageSlot;
  useLayoutEffect(() => {
    if (activePageKey === undefined || activePageUrl === undefined) return;
    setActivePage((previous) => previous.key === activePageKey
      && previous.url === activePageUrl && previous.index === activeIndex
      && previous.galleryImageKey === activeGalleryImageKey
      && previous.galleryImageSlot === activeGalleryImageSlot
      ? previous
      : { key: activePageKey, url: activePageUrl, galleryImageKey: activeGalleryImageKey,
        galleryImageSlot: activeGalleryImageSlot, index: activeIndex });
  }, [activePageKey, activePageUrl, activeGalleryImageKey, activeGalleryImageSlot, activeIndex]);
  const [zoomed, setZoomed] = useState(false);
  const [chromeInteractive, setChromeInteractive] = useState(true);
  const [resolveMap, setResolveMap] = useState<Record<string, PageResolveState>>({});
  const [loadedImageKeys, setLoadedImageKeys] = useState<ReadonlySet<string>>(new Set());
  const [previewMap, setPreviewMap] = useState<Record<string, string>>({});
  const dismissY = useSharedValue(0);
  const chromeHidden = useSharedValue(0);
  const handleChromeBusy = useCallback((busy: boolean) => {
    setChromeInteractive(!busy);
  }, []);
  const [chromeToggledVisible, setChromeToggledVisible] = useState(true);
  const toggleChrome = useCallback(() => {
    setChromeToggledVisible((visible) => !visible);
  }, []);

  const activeEntry = images[activeIndex];
  const activeImageForDraw = visual(activeEntry);
  const annotation = activeImageForDraw && !activeImageForDraw.pendingUpload ? imageAnnotation : undefined;
  const autoAnnotateActive = autoAnnotate && !!annotation;
  const [isAnnotating, setIsAnnotating] = useState(autoAnnotateActive);
  const [annotationSubmitting, setAnnotationSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const sharingRef = useRef(false);
  const sharePageEpoch = useRef(0);
  useLayoutEffect(() => () => { sharePageEpoch.current += 1; }, [activePageKey, activePageUrl]);
  const [sharing, setSharing] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (images.length === 0) onCloseRef.current();
  }, [images.length]);
  const [strokes, setStrokes] = useState<AnnotationStroke[]>([]);
  const [redoStrokes, setRedoStrokes] = useState<AnnotationStroke[]>([]);
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const tRef = useRef(t);
  tRef.current = t;
  const [draftStroke, setDraftStroke] = useState<AnnotationStroke | null>(null);
  const [naturalSizes, setNaturalSizes] = useState<Record<string, { width: number; height: number }>>({});
  const draftStrokeRef = useRef<AnnotationStroke | null>(null);
  const draftScreenLengthRef = useRef(0);
  const draftLastScreenPointRef = useRef<{ x: number; y: number } | null>(null);
  const discardConfirmOpenRef = useRef(false);
  const activeNaturalSize = activeImageForDraw ? (naturalSizes[activeImageForDraw.key] ?? null)
    : null;

  const handleNaturalSize = useCallback((imageKey: string, size: { width: number; height: number }) => {
    setNaturalSizes((prev) => {
      const existing = prev[imageKey];
      if (existing && existing.width === size.width && existing.height === size.height) return prev;
      return { ...prev, [imageKey]: size };
    });
  }, []);

  const activeImageKeyForStrokes = images[activeIndex]?.key ?? null;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  useEffect(() => {
    const image = visual(imagesRef.current.find((entry) => entry.key === activeImageKeyForStrokes));
    const initial = image ? annotation?.initialStrokesFor?.(image) : undefined;
    setStrokes(initial ? [...initial] : []);
    setRedoStrokes([]);
    draftStrokeRef.current = null;
    draftLastScreenPointRef.current = null;
    draftScreenLengthRef.current = 0;
    setDraftStroke(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeImageKeyForStrokes]);

  const handleDrawPoint = useCallback((
    phase: 'start' | 'move' | 'end',
    pointX: number,
    pointY: number,
    translateX: number,
    translateY: number,
    scale: number,
    gestureSucceeded = true,
  ) => {
    if (submittingRef.current) return;
    if (phase === 'end') {
      const draft = draftStrokeRef.current;
      const screenLength = draftScreenLengthRef.current;
      draftStrokeRef.current = null;
      draftLastScreenPointRef.current = null;
      draftScreenLengthRef.current = 0;
      setDraftStroke(null);
      if (draft && draft.points.length > 0 && !shouldDiscardInterruptedStroke(gestureSucceeded, screenLength)) {
          setRedoStrokes([]);
          setStrokes((prev) => [...prev, draft]);
      }
      return;
    }
    if (!activeNaturalSize) return;
    const base = annotationBaseRect(width, height, activeNaturalSize.width, activeNaturalSize.height);
    if (!base) return;
    const rect = annotationDisplayRect(base, width, height, translateX, translateY, scale);
    const point = normalizeAnnotationPoint(pointX, pointY, rect);
    if (!point) return;
    if (phase === 'start') {
      draftStrokeRef.current = { points: [point] };
      draftLastScreenPointRef.current = { x: pointX, y: pointY };
      draftScreenLengthRef.current = 0;
      setDraftStroke(draftStrokeRef.current);
      return;
    }
    const draft = draftStrokeRef.current;
    if (!draft) return;
    const lastScreen = draftLastScreenPointRef.current;
    if (lastScreen) draftScreenLengthRef.current += Math.hypot(pointX - lastScreen.x, pointY - lastScreen.y);
    draftLastScreenPointRef.current = { x: pointX, y: pointY };
    if (!shouldAppendAnnotationPoint(draft, point, annotationMinPointDistanceForRect(rect))) return;
    draft.points.push(point);
    draftStrokeRef.current = { points: draft.points };
    setDraftStroke(draftStrokeRef.current);
  }, [activeNaturalSize, width, height]);

  const undoLastStroke = useCallback(() => {
    const last = strokesRef.current.at(-1);
    if (last) {
      setRedoStrokes((previous) => [...previous, last]);
      setStrokes(strokesRef.current.slice(0, -1));
    }
    draftStrokeRef.current = null;
    draftLastScreenPointRef.current = null;
    draftScreenLengthRef.current = 0;
    setDraftStroke(null);
  }, []);

  const discardAnnotation = useCallback(() => {
    if (autoAnnotateActive) {
      onCloseRef.current();
      return;
    }
    const image = visual(images[activeIndex]);
    const initial = image ? annotation?.initialStrokesFor?.(image) : undefined;
    setStrokes(initial ? [...initial] : []);
    setRedoStrokes([]);
    draftStrokeRef.current = null;
    draftLastScreenPointRef.current = null;
    draftScreenLengthRef.current = 0;
    setDraftStroke(null);
    setIsAnnotating(false);
  }, [activeIndex, images, annotation, autoAnnotateActive]);

  const exitAnnotationMode = useCallback(() => {
    if (submittingRef.current) return;
    const image = visual(images[activeIndex]);
    const baseline = (image ? annotation?.initialStrokesFor?.(image) : undefined) ?? EMPTY_STROKES;
    const changed = !!draftStrokeRef.current?.points.length
      || !annotationStrokesEqual(strokesRef.current, baseline);
    if (!changed) {
      discardAnnotation();
      return;
    }
    if (discardConfirmOpenRef.current) return;
    discardConfirmOpenRef.current = true;
    const settle = () => { discardConfirmOpenRef.current = false; };
    const t = tRef.current;
    Alert.alert(
      t('message.lightbox.discardAnnotationTitle'),
      t('message.lightbox.discardAnnotationBody'),
      [
        { text: t('message.lightbox.continueAnnotating'), style: 'cancel', onPress: settle },
        {
          text: t('message.lightbox.discardAnnotation'),
          style: 'destructive',
          onPress: () => {
            settle();
            discardAnnotation();
          },
        },
      ],
      { cancelable: true, onDismiss: settle },
    );
  }, [activeIndex, images, annotation, discardAnnotation]);

  const prewarmAnnotation = annotation?.prewarm;
  useEffect(() => {
    if (!isAnnotating || !prewarmAnnotation) return undefined;
    return prewarmAnnotation();
  }, [isAnnotating, prewarmAnnotation]);

  const imageErrorRetryUsedRef = useRef<Set<string>>(new Set());
  const resolvingImagesRef = useRef(new Map<string, {
    request: AbortController;
    kind: MobileMessageGalleryImage['payload']['media']['kind'];
  }>());
  useEffect(() => {
    const requests = resolvingImagesRef.current;
    return () => {
      for (const { request } of requests.values()) request.abort();
      requests.clear();
    };
  }, []);
  const smallerVideosRef = useRef(new Map<string, { original: MobileResolvedRemoteMedia; request: AbortController; slow: SlowVideoStart }>());
  const originalVideosRef = useRef(new Set<string>());
  useEffect(() => {
    const requests = smallerVideosRef.current;
    return () => { for (const { request } of requests.values()) request.abort(); };
  }, []);
  const resolveMapRef = useRef(resolveMap);
  resolveMapRef.current = resolveMap;
  const listRef = useRef<FlatList<LightboxEntry>>(null);

  const pager = usePreviewPager(listRef, activeIndex, width, true);

  const resolveImage = useCallback((
    image: MobileMessageGalleryImage,
    front: boolean,
    forceRefresh = false,
  ) => {
    if (!onResolveRemoteMedia) return;
    const media = image.payload.media;
    if (media.previewable ||
        (!resolveOpaqueSource && !isDesktopLocalMediaUrl(media.url))) return;
    const key = image.url;
    const current = resolveMapRef.current[key];
    const videoCompat = media.kind === 'video'
      ? videoCompatForPlatform(media.url, Platform.OS) ?? videoCompatForPlatform(image.title, Platform.OS)
      : undefined;
    const adaptivePlayback = media.kind === 'video' && !videoCompat && !resolveOpaqueSource
      && Platform.OS === 'ios' && !originalVideosRef.current.has(key);
    if (resolvingImagesRef.current.has(key)) {
      if (front && !forceRefresh && !resolveOpaqueSource) {
        void onResolveRemoteMedia(
          { kind: media.kind, url: media.url, previewable: media.previewable,
            ...(videoCompat ? { videoCompat } : adaptivePlayback ? { adaptivePlayback: true } : {}) },
          { front: true, cachedOnly: true },
        ).catch(() => undefined);
      }
      return;
    }
    const leavingSmallerVideo = !!current?.media?.playbackPreview && originalVideosRef.current.has(key);
    if (!forceRefresh && !leavingSmallerVideo && current?.status === 'ready' && current.media.isAvailable?.() !== false) return;
    const timing = front && key === initialUrl ? imageOpen : undefined;
    timing?.request();
    const request = new AbortController();
    resolvingImagesRef.current.set(key, { request, kind: media.kind });
    setResolveMap((prev) => {
      return { ...prev, [key]: { status: 'loading', media: leavingSmallerVideo ? undefined : prev[key]?.media,
        sourceUnavailable: prev[key]?.sourceUnavailable } };
    });
    void onResolveRemoteMedia(
      { kind: media.kind, url: media.url, previewable: media.previewable,
        ...(videoCompat ? { videoCompat } : adaptivePlayback ? { adaptivePlayback: true } : {}) },
      { front, ...(!front && { prefetch: true }), forceRefresh, signal: request.signal, imageOpen: timing },
    )
      .then((resolved) => {
        if (request.signal.aborted || (resolved.closeUnusedStream && selectedUrlRef.current !== key)) {
          resolved.closeUnusedStream?.();
          return;
        }
        timing?.ready();
        setResolveMap((prev) => ({ ...prev, [key]: { status: 'ready', media: resolved,
          ...(leavingSmallerVideo ? { autoPlay: true } : {}) } }));
      })
      .catch((error: unknown) => {
        if (request.signal.aborted) return;
        timing?.record('failed');
        setResolveMap((prev) => ({ ...prev, [key]: { status: 'error', error, media: prev[key]?.media,
          sourceUnavailable: prev[key]?.sourceUnavailable } }));
      })
      .finally(() => {
        if (resolvingImagesRef.current.get(key)?.request === request) resolvingImagesRef.current.delete(key);
      });
    if (!forceRefresh && !resolveOpaqueSource) {
      void onResolveRemoteMedia(
        { kind: media.kind, url: media.url, previewable: media.previewable, thumbnail: true },
        { front: false, cachedOnly: true, signal: request.signal },
      )
        .then((thumb) => {
          if (request.signal.aborted || !thumb.previewable || !thumb.url) return;
          setPreviewMap((prev) =>
              prev[key] ? prev : { ...prev, [key]: thumb.url });
        })
        .catch(() => undefined);
    }
  }, [imageOpen, initialUrl, onResolveRemoteMedia, resolveOpaqueSource]);

  const handleRetryPage = useCallback((image: MobileMessageGalleryImage) => {
    resolveImage(image, true, true);
  }, [resolveImage]);

  const handleSlowVideo = useCallback((image: MobileMessageGalleryImage, slow: SlowVideoStart) => {
    const key = image.url;
    const { kind, url, previewable } = image.payload.media;
    const waiting = resolveMapRef.current[key]?.media;
    if (!onResolveRemoteMedia || resolveOpaqueSource || previewable || !waiting || waiting.playbackPreview || Platform.OS !== 'ios'
      || originalVideosRef.current.has(key)
      || videoCompatForPlatform(url, Platform.OS) || videoCompatForPlatform(image.title, Platform.OS)) return;
    const inFlight = smallerVideosRef.current.get(key);
    if (inFlight?.original === waiting) {
      inFlight.slow = slow;
      return;
    }
    const request = new AbortController();
    inFlight?.request.abort();
    const pending = { original: waiting, request, slow };
    smallerVideosRef.current.set(key, pending);
    return onResolveRemoteMedia({ kind, url, previewable, adaptivePlayback: 'stalled' }, { front: true, signal: request.signal })
      .then((smaller) => {
        const current = smallerVideosRef.current.get(key)?.request === request ? smallerVideosRef.current.get(key)!.slow : slow;
        if (request.signal.aborted || selectedUrlRef.current !== key || resolveMapRef.current[key]?.media !== waiting
          || !smaller.playbackPreview || !smaller.previewable || !current.needed()) {
          smaller.closeUnusedStream?.();
          if (smaller.playbackPreview && smallerVideosRef.current.get(key)?.request === request) smallerVideosRef.current.delete(key);
          return;
        }
        setResolveMap((prev) => ({ ...prev, [key]: { status: 'ready', media: smaller,
          autoPlay: current.playRequested(), startAt: current.startAt() } }));
      })
      .catch(() => undefined);
  }, [onResolveRemoteMedia, resolveOpaqueSource]);

  const handleResumeUsed = useCallback((image: MobileMessageGalleryImage) => {
    setResolveMap((prev) => {
      const current = prev[image.url];
      return current?.startAt ? { ...prev, [image.url]: { ...current, startAt: undefined } } : prev;
    });
  }, []);

  const playOriginalVideo = useCallback((image: MobileMessageGalleryImage) => {
    originalVideosRef.current.add(image.url);
    smallerVideosRef.current.get(image.url)?.request.abort();
    resolveImage(image, true);
  }, [resolveImage]);

  const handleVideoSourceUnavailable = useCallback((
    image: MobileMessageGalleryImage, source: MobileResolvedRemoteMedia, error: unknown,
  ) => {
    setResolveMap((prev) => {
      const current = prev[image.url];
      if (current?.media !== source || current.sourceUnavailable) return prev;
      return { ...prev, [image.url]: { status: 'error', error, media: source, sourceUnavailable: true } };
    });
  }, []);

  const handleImageLoadError = useCallback((image: MobileMessageGalleryImage) => {
    const key = image.url;
    setLoadedImageKeys((prev) => {
      if (!prev.has(image.key)) return prev;
      const next = new Set(prev);
      next.delete(image.key);
      return next;
    });
    if (imageErrorRetryUsedRef.current.has(key)) {
      setResolveMap((prev) => ({ ...prev, [key]: { status: 'error' } }));
      return;
    }
    imageErrorRetryUsedRef.current.add(key);
    resolveImage(image, true, true);
  }, [resolveImage]);

  const handleImageLoaded = useCallback((image: MobileMessageGalleryImage, media?: MobileResolvedRemoteMedia) => {
    if (media && resolveMapRef.current[image.url]?.media !== media) return;
    if (!media && !image.payload.media.previewable) return;
    setLoadedImageKeys((prev) => prev.has(image.key) ? prev : new Set(prev).add(image.key));
  }, []);

  useEffect(() => {
    const active = visual(images[activeIndex]);
    if (!resolveOpaqueSource) {
      for (const [url, { request, kind }] of resolvingImagesRef.current) {
        if (url === active?.url) continue;
        if (url === images[activeIndex - 1]?.url || url === images[activeIndex + 1]?.url) continue;
        if ((images.find(item => item.url === url)?.payload?.media.kind ?? kind) !== 'image') continue;
        request.abort();
        resolvingImagesRef.current.delete(url);
      }
    }
    if (active) resolveImage(active, true);
  }, [activeIndex, images, resolveImage, resolveOpaqueSource]);

  useEffect(() => {
    const active = visual(images[activeIndex]);
    if (active?.payload.media.kind === 'image' && !active.payload.media.previewable &&
        !loadedImageKeys.has(active.key)) return;
    if (resolveOpaqueSource || !active) return;
    const prev = visual(images[activeIndex - 1]);
    if (prev && prev.payload.media.kind === 'image') resolveImage(prev, false);
    const next = visual(images[activeIndex + 1]);
    if (next && next.payload.media.kind === 'image') resolveImage(next, false);
  }, [activeIndex, images, loadedImageKeys, resolveImage, resolveOpaqueSource]);

  const onReleaseRemoteMediaRef = useRef(onReleaseRemoteMedia);
  onReleaseRemoteMediaRef.current = onReleaseRemoteMedia;
  useEffect(() => () => {
    const release = onReleaseRemoteMediaRef.current;
    if (!release) return;
    for (const image of imagesRef.current) {
      const state = resolveMapRef.current[image.url];
      if (image.payload?.media.kind === 'video' && state?.media) {
        release(image.payload.media.url, state.media);
      }
    }
  }, []);

  const displayUriFor = useCallback((image: MobileMessageGalleryImage): string | null => {
    const media = image.payload.media;
    if (media.previewable && media.url) return media.url;
    const state = resolveMap[image.url];
    if (state?.media?.previewable && state.media.isAvailable?.() !== false) return state.media.url;
    return null;
  }, [resolveMap]);

  const previewUriFor = useCallback((image: MobileMessageGalleryImage): string | null => {
    const preview = image.previewUri ?? previewMap[image.url];
    if (!preview) return null;
    return preview === displayUriFor(image) ? null : preview;
  }, [previewMap, displayUriFor]);

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: lightboxBackgroundOpacity(dismissY.value, height),
  }));
  const activeImage = activeImageForDraw ?? null;
  const activeIsVideo = activeImage?.payload.media.kind === 'video';
  const videoChrome = useVideoPreviewChrome();
  const chromeShown = chromeToggledVisible || isAnnotating || activeIsVideo;
  const videoControlsHidden = activeIsVideo && !videoChrome.visible;
  const activeUri = activeImage ? displayUriFor(activeImage) : null;
  const activeResolveState = activeImage ? resolveMap[activeImage.url] : undefined;
  const activeVideoSource = activeResolveState?.sourceUnavailable
    || (activeResolveState && activeResolveState.status !== 'ready' && activeResolveState.media
      && !activeResolveState.media.protectLocalFile && !isResolvedRemoteMediaFresh(activeResolveState.media))
    ? null : activeUri;
  const activeIsSmallerVideo = activeIsVideo && !!activeResolveState?.media?.playbackPreview;
  const resolveOriginalVideo = async (signal: AbortSignal) => {
    const media = activeImage?.payload.media;
    if (!media || !onResolveRemoteMedia) throw new Error('REMOTE_MEDIA_UNAVAILABLE');
    const file = await onResolveRemoteMedia({ kind: media.kind, url: media.url, previewable: media.previewable }, { signal, front: true });
    if (signal.aborted || file.playbackPreview || !file.previewable || !file.mimeType.startsWith('video/')) {
      file.closeUnusedStream?.();
      throw new Error('REMOTE_MEDIA_UNAVAILABLE');
    }
    return { url: file.url, release: file.protectLocalFile?.() };
  };
  const activeActionsReady = !!activeUri && !/^(?:ph|content|assets-library):\/\//.test(activeUri)
    && (activeImage?.payload.media.previewable
      || (activeResolveState?.status === 'ready' && !!activeImage && loadedImageKeys.has(activeImage.key)));
  const activeMedia = activeImage?.payload.media;
  const activeLoading = !!activeMedia && !activeIsVideo && !activeActionsReady
    && !!onResolveRemoteMedia && !activeMedia.previewable &&
    (resolveOpaqueSource || isDesktopLocalMediaUrl(activeMedia.url))
    && activeResolveState?.status !== 'error'
    && !(activeResolveState?.status === 'ready' && !activeResolveState.media.previewable);
  const shareVisible = !!onShareImage && !!activeImage && !activeIsVideo
    && (!activeUri || canShareLightboxImage(activeUri));
  const shareEnabled = shareVisible && activeActionsReady;

  const [qrMap, setQrMap] = useState<Record<string, ImageQrResolution | null>>({});
  const [qrSheetOpen, setQrSheetOpen] = useState(false);
  const qrAbortRef = useRef<AbortController | null>(null);
  const activePreviewUri = activeImage ? previewUriFor(activeImage) : null;
  const qrOwner = getMobileAuthOwner();
  const activeQrKey = useMemo(() =>
    [activePageKey, activePageUrl, activeUri, activePreviewUri, activeMedia?.cacheKey].join('\0'),
    [activePageKey, activePageUrl, activeUri, activePreviewUri, activeMedia?.cacheKey]);
  const activeQr = activeImage && !activeIsVideo ? (qrMap[activeQrKey] ?? null) : null;

  useLayoutEffect(() => {
    setQrSheetOpen(false);
    qrAbortRef.current?.abort();
    qrAbortRef.current = null;
  }, [activeQrKey, isAnnotating]);

  useEffect(() => {
    const unsubscribe = subscribeMobileAuthOwner(() => {
      qrAbortRef.current?.abort();
      setQrMap({});
      setQrSheetOpen(false);
    });
    return () => {
      unsubscribe();
      qrAbortRef.current?.abort();
    };
  }, []);

  const detectActiveImageQr = useCallback(async (openSheetOnFound: boolean) => {
    if (!activeImage || activeIsVideo || isAnnotating || qrOwner.switching || !isMobileAuthOwnerCurrent(qrOwner)) return;
    const existing = qrMap[activeQrKey];
    if (existing !== undefined) {
      if (existing && openSheetOnFound) setQrSheetOpen(true);
      return;
    }
    const candidates = [activeUri, activePreviewUri];
    const media = activeImage.payload.media;
    if (!candidates.some(Boolean) && !onResolveRemoteMedia) return;
    qrAbortRef.current?.abort();
    const controller = new AbortController();
    qrAbortRef.current = controller;
    const { resolution: found, attempted } = await scanMobileImageQrResult({
      candidates,
      diskCacheKey: media.cacheKey,
      accountScope: `${qrOwner.accountKey}:${qrOwner.generation}`,
      signal: controller.signal,
      resolveOriginal: !activeUri
        ? async (sig) => {
            if (!onResolveRemoteMedia) return null;
            const resolved = await onResolveRemoteMedia(
              { kind: 'image', url: media.url, previewable: media.previewable },
              { front: true, signal: sig },
            );
            return resolved.previewable ? resolved.url : null;
          }
        : undefined,
    });
    if (controller.signal.aborted || !attempted || !isMobileAuthOwnerCurrent(qrOwner)) return;
    setQrMap((prev) => ({ ...prev, [activeQrKey]: found }));
    if (found && openSheetOnFound) setQrSheetOpen(true);
  }, [activeImage, activeIsVideo, activePreviewUri, activeQrKey, activeUri, isAnnotating, onResolveRemoteMedia, qrMap, qrOwner]);

  const handleLongPressPage = useCallback(() => {
    void detectActiveImageQr(true);
  }, [detectActiveImageQr]);

  const handleHeaderMenuOpenChange = useCallback((open: boolean) => {
    if (activeIsVideo) {
      videoChrome.onMenuOpenChange(open);
      return;
    }
    if (open) void detectActiveImageQr(false);
  }, [activeIsVideo, detectActiveImageQr, videoChrome]);

  const activeQrOpenLabel = activeQr ? formatMobileImageQrOpenLabel(activeQr, t) : null;
  const activeQrCopyLabel = activeQr ? formatMobileImageQrCopyLabel(activeQr, t) : null;

  const handleShare = useCallback(() => {
    if (!activeImage || !activeUri || !activeActionsReady || !onShareImage || sharingRef.current || submittingRef.current) return;
    const state = resolveMap[activeImage.url];
    const mimeType = (state?.status === 'ready' ? state.media.mimeType : undefined)
      ?? activeImage.payload.media.mimeType;
    const sizeBytes = state?.status === 'ready' ? state.media.size : undefined;
    const releaseFile = retainProtectedRemoteMediaFile(activeUri);
    const page = sharePageEpoch.current;
    sharingRef.current = true;
    setSharing(true);
    void Promise.resolve()
      .then(() =>
        onShareImage(activeImage.payload.media, activeUri, mimeType, sizeBytes),
      )
      .catch(() => {
        if (sharePageEpoch.current === page) Alert.alert(t('files.browser.shareFailed'));
      })
      .finally(() => {
        releaseFile?.();
        sharingRef.current = false;
        setSharing(false);
      });
  }, [activeImage, activeUri, activeActionsReady, onShareImage, resolveMap, t]);

  const activeMimeType = ((activeResolveState?.status === 'ready'
    ? activeResolveState.media.mimeType
    : undefined) ?? activeImage?.payload.media.mimeType)?.split(';', 1)[0].trim().toLowerCase();
  const saveVisible = Platform.OS === 'android' && !!activeImage && !activeIsVideo && !isAnnotating;
  const saveEnabled = !!activeImage && loadedImageKeys.has(activeImage.key)
    && activeActionsReady && !sharing && !annotationSubmitting;
  const handleSave = async () => {
    if (!activeUri || !saveEnabled || sharingRef.current || submittingRef.current) return;
    const releaseFile = retainProtectedRemoteMediaFile(activeUri);
    sharingRef.current = true;
    setSharing(true);
    try {
      const { savePreviewImage } = await import('./savePreviewImage');
      if (await savePreviewImage(activeUri, activeMimeType, activeImage?.title)) {
        ToastAndroid.show(t('message.lightbox.imageSaved'), ToastAndroid.SHORT);
      }
    } catch {
      Alert.alert(t('message.lightbox.saveFailed'));
    } finally {
      releaseFile?.();
      sharingRef.current = false;
      setSharing(false);
    }
  };
  const activeFormatUri = activeUri ?? activeImage?.payload.media.url ?? '';
  const activeLooksGif = /\.gif(?:[?#]|$)/i.test(activeFormatUri.split('?')[0] ?? activeFormatUri);
  const activeLooksSvg = /\.svg(?:[?#]|$)/i.test(activeFormatUri) || /^data:image\/svg\+xml[;,]/i.test(activeFormatUri);
  const annotateVisible = !!annotation
    && !!activeImage
    && !activeIsVideo
    && canAnnotateImageMime(activeMimeType)
    && !activeLooksGif
    && !activeLooksSvg;
  const annotateReady = annotateVisible && activeActionsReady && !!activeNaturalSize;
  const annotateBlockedReason = annotateReady && activeImage
    ? annotation?.annotationBlockedReason?.(activeImage)
    : undefined;
  const annotateEnabled = annotateReady && !annotateBlockedReason;
  const enterAnnotationMode = useCallback(() => {
    if (!annotateReady || submittingRef.current || sharingRef.current) return;
    const blockedReason = activeImage ? annotation?.annotationBlockedReason?.(activeImage) : undefined;
    if (blockedReason) {
      Alert.alert(t('message.lightbox.annotateUnavailableTitle'), blockedReason);
      return;
    }
    setIsAnnotating(true);
  }, [annotateReady, activeImage, annotation, t]);
  const directSubmitVisible = !!annotation?.allowDirectSubmit && !!activeImage && !activeIsVideo;
  const directSubmitEnabled = directSubmitVisible && activeActionsReady;

  const handleSubmitAnnotation = useCallback(() => {
    if (!annotation || !activeImage || !activeUri || !activeActionsReady || submittingRef.current || sharingRef.current) return;
    if (imagesRef.current[activeIndex]?.key !== activeImage.key) return;
    const releaseFile = retainProtectedRemoteMediaFile(activeUri);
    submittingRef.current = true;
    setAnnotationSubmitting(true);
    const visibleStrokes = draftStrokeRef.current ? [...strokes, draftStrokeRef.current] : strokes;
    setStrokes(visibleStrokes);
    draftStrokeRef.current = null;
    setDraftStroke(null);
    const submittedStrokes = visibleStrokes.map((s) => ({ points: [...s.points] }));
    void Promise.resolve()
      .then(() => annotation.onSubmit(activeImage, activeUri, submittedStrokes, {
        mimeType: activeMimeType,
        ...(activeNaturalSize
          ? { naturalWidth: activeNaturalSize.width, naturalHeight: activeNaturalSize.height }
          : {}),
      }))
      .then(() => onCloseRef.current())
      .catch(() => {
      })
      .finally(() => {
        releaseFile?.();
        submittingRef.current = false;
        setAnnotationSubmitting(false);
      });
  }, [annotation, activeIndex, activeImage, activeUri, activeActionsReady, activeMimeType, activeNaturalSize, strokes]);

  const requestCloseImpl = () => {
    if (submittingRef.current || discardConfirmOpenRef.current) return;
    const baseline =
      (activeImage
        ? annotation?.initialStrokesFor?.(activeImage)
        : undefined) ?? EMPTY_STROKES;
    const changed =
      !!draftStrokeRef.current?.points.length ||
      !annotationStrokesEqual(strokesRef.current, baseline);
    if (!changed) {
      onCloseRef.current();
      return;
    }
    discardConfirmOpenRef.current = true;
    const settle = () => {
      discardConfirmOpenRef.current = false;
    };
    Alert.alert(
      t("message.lightbox.discardAnnotationTitle"),
      t("message.lightbox.discardAnnotationBody"),
      [
        {
          text: t("message.lightbox.continueAnnotating"),
          style: "cancel",
          onPress: settle,
        },
        {
          text: t("message.lightbox.discardAnnotation"),
          style: "destructive",
          onPress: () => {
            settle();
            discardAnnotation();
            if (!autoAnnotateActive) onCloseRef.current();
  },
        },
        ...(annotation
          ? [
              {
                text: annotation.submitLabel,
                onPress: () => {
                  settle();
                  handleSubmitAnnotation();
                },
              },
            ]
          : []),
      ],
      { cancelable: true, onDismiss: settle },
    );
  };
  const requestCloseRef = useRef(requestCloseImpl);
  requestCloseRef.current = requestCloseImpl;
  const handleRequestClose = useCallback(() => requestCloseRef.current(), []);

  const outerNavigation = useContext(PreviewNavigationContext);
  const locked = zoomed || isAnnotating || annotationSubmitting || sharing;
  const [nearPageKey, setNearPageKey] = useState(images[initialIndex]?.key);
  const select = (index: number) => {
    if (locked || !images[index]) return;
    const image = images[index];
    setNearPageKey(image.key);
    if (index === activeIndex) return;
    if (index !== initialIndex) imageOpen?.record('left');
    videoChrome.reset();
    setChromeToggledVisible(true);
    setActivePage({ key: image.key, url: image.url, galleryImageKey: image.payload?.galleryImageKey,
      galleryImageSlot: image.payload?.galleryImageSlot, index });
  };
  const pageNavigation = locked ? null : embedded ? outerNavigation : { index: activeIndex, count: images.length, select };
  const pageCount = embedded ? outerNavigation?.count ?? 1 : images.length;
  const shareInHeader = Platform.OS === 'ios' && pageCount > 1 && shareVisible && !isAnnotating;
  const reportZoom = embedded?.onZoomChange;
  useLayoutEffect(() => {
    reportZoom?.(locked);
    return () => reportZoom?.(false);
  }, [reportZoom, locked]);

  const navigation = useNavigation<{
    setOptions: (options: { statusBarHidden: boolean }) => void;
  }>();
  useEffect(() => {
    if (Platform.OS !== 'ios' || reportZoom) return;
    navigation.setOptions({ statusBarHidden: true });
    return () => navigation.setOptions({ statusBarHidden: false });
  }, [navigation, reportZoom]);

  const content = (
    <PreviewNavigationContext.Provider value={pageNavigation}>
      <GestureHandlerRootView
        onAccessibilityEscape={handleRequestClose}
        style={styles.root}
        testID="message.imageLightbox"
      >
        <Animated.View pointerEvents="none" style={[styles.backdrop, backdropStyle]} />
        <PreviewPager
          embedded={!!embedded}
          pageIndex={activeIndex}
          pageWidth={width}
          isVideo={item => item.payload ? item.payload.media.kind === 'video' : !!item.video}
          style={{ width, height, flexGrow: 0 }}
          data={images}
          decelerationRate="fast"
          getItemLayout={(_, index) => ({ length: width, offset: width * index, index })}
          horizontal
          initialScrollIndex={initialIndex}
          keyExtractor={(image) => image.key}
          onContentSizeChange={pager.onContentSizeChange}
          onScrollBeginDrag={pager.beginPaging}
          onScroll={(event) => {
            if (!pager.accepts(event.nativeEvent)) return;
            const key = images[lightboxPageIndex(event.nativeEvent.contentOffset.x, width, images.length)]?.key;
            setNearPageKey((previous) => previous === key ? previous : key);
          }}
          onMomentumScrollEnd={(event) => {
            if (!pager.accepts(event.nativeEvent)) return;
            const index = lightboxPageIndex(event.nativeEvent.contentOffset.x, width, images.length);
            select(index);
          }}
          pagingEnabled
          listRef={listRef}
          renderItem={({ item, index }) =>
            !item.payload ? (
              <View style={{ width, height }} testID="preview.documentPage">
                {index === activeIndex || item.key === nearPageKey ? item.renderDocument() : null}
              </View>
            ) : item.payload.media.kind === 'video' ? (
            <LightboxVideoPage
              active={index === activeIndex}
              timing={index === activeIndex && index === initialIndex ? imageOpen : undefined}
              height={height}
              image={item}
              insetBottom={chromeBottom}
              insetTop={chromeTop}
              onPlayOriginal={playOriginalVideo}
              onResumeUsed={handleResumeUsed}
              onRetry={handleRetryPage}
              onSlowStart={handleSlowVideo}
              onSourceUnavailable={handleVideoSourceUnavailable}
              videoPreview={videoChrome.preview}
              onToggleChrome={toggleChrome}
              previewUri={previewUriFor(item)}
                resolveOpaqueSource={resolveOpaqueSource}
              resolveState={item.payload.media.previewable ? null : (resolveMap[item.url] ?? null)
                }
              uri={displayUriFor(item)}
              width={width}
            />
          ) : (
            <LightboxPage
              active={index === activeIndex}
              annotating={index === activeIndex && isAnnotating}
              annotationDraftStroke={index === activeIndex ? draftStroke : null}
              annotationStrokes={index === activeIndex
                ? strokes
                : (annotation?.initialStrokesFor?.(item) ?? EMPTY_STROKES)
                }
              chromeHidden={chromeHidden}
              chromeVisible={chromeShown && chromeInteractive}
              dismissY={dismissY}
              height={height}
              image={item}
              interactionDisabled={annotationSubmitting || index !== activeIndex}
              naturalSize={naturalSizes[item.key] ?? null}
              onChromeBusy={handleChromeBusy}
              onDrawPoint={handleDrawPoint}
              imageOpen={index === activeIndex && index === initialIndex ? imageOpen : undefined}
              onImageError={handleImageLoadError}
              onImageLoaded={handleImageLoaded}
              onLongPress={handleLongPressPage}
              onNaturalSize={handleNaturalSize}
              onRequestClose={handleRequestClose}
              onRetry={handleRetryPage}
              onToggleChrome={toggleChrome}
              onZoomChange={setZoomed}
                zoomCommand={
                  index === activeIndex && item.key === zoomCommand.imageKey
                    ? zoomCommand
                    : undefined
                }
                previewUri={previewUriFor(item)}
                resolveOpaqueSource={resolveOpaqueSource}
              resolveState={item.payload.media.previewable ? null : (resolveMap[item.url] ?? null)
                }
              uri={displayUriFor(item)}
              width={width}
            />
            )}
          scrollEnabled={!locked && !(activeEntry && !activeEntry.payload && activeEntry.ownsHorizontalPan)}
          showsHorizontalScrollIndicator={false}
          windowSize={3}
        />
        {activeImage && chromeShown ? (
          <View pointerEvents={videoControlsHidden ? 'none' : 'box-none'}
            accessibilityElementsHidden={videoControlsHidden}
            importantForAccessibility={videoControlsHidden ? 'no-hide-descendants' : 'auto'}
            style={[StyleSheet.absoluteFill, videoControlsHidden && styles.hidden]}>
          <PreviewHeader
            accessory={activeIsVideo ? (
              <VideoDownloadButton key={activeImage?.key} source={activeVideoSource} mimeType={activeMimeType}
                resolveOriginal={activeIsSmallerVideo ? resolveOriginalVideo : undefined}
                render={({ busy, progress, disabled, download }) => (
                  <PreviewGlassGroup>
                    <PreviewIconButton icon={Download} systemImage="arrow.down.to.line"
                      label={t('message.richAnswer.downloadVideo')}
                      title={busy ? progress || t('message.renderer.loading') : undefined}
                      disabled={disabled} onPress={() => { void download(); }} testID="message.videoDownload" />
                  </PreviewGlassGroup>
                )} />
            ) : shareInHeader ? (
              <PreviewGlassGroup>
                <PreviewIconButton testID="message.imageLightboxShareButton" label={t("message.attachmentPreview.share")}
                  icon={ShareIcon} systemImage="square.and.arrow.up" onPress={handleShare} disabled={!shareEnabled || sharing} />
              </PreviewGlassGroup>
            ) : null}
            sheetMenu={Platform.OS === "android"}
            onMenuOpenChange={handleHeaderMenuOpenChange}
            name={
              activeImage?.title ||
              previewSourceName(
                activeImage?.url ?? "",
                t(
                  activeIsVideo
                    ? "message.attachmentPreview.video"
                    : "message.attachmentPreview.image",
                ),
              )
            }
            detail={activeImage?.subtitle}
            onClose={handleRequestClose}
            closeDisabled={annotationSubmitting}
            closeTestID="message.imageLightboxCloseButton"
            actions={[
              ...(activeQr && activeQrOpenLabel
                ? [
                    {
                      key: "qr.open",
                      label: activeQrOpenLabel,
                      onPress: () => { if (isMobileAuthOwnerCurrent(qrOwner)) performMobileImageQrOpen(activeQr, t); },
                    },
                  ]
                : []),
              ...(activeQr && activeQrCopyLabel
                ? [
                    {
                      key: "qr.copy",
                      label: activeQrCopyLabel,
                      onPress: () => { if (isMobileAuthOwnerCurrent(qrOwner)) performMobileImageQrCopy(activeQr, t); },
                    },
                  ]
                : []),
              ...(activeIsSmallerVideo && activeImage
                ? [
                    {
                      key: "original",
                      label: t("message.richAnswer.switchToOriginalVideo"),
                      onPress: () => playOriginalVideo(activeImage),
                    },
                  ]
                : []),
              ...(!activeIsVideo
                ? [
                    {
                      key: "actual",
                      label: t("message.attachmentPreview.actualSize"),
                      onPress: () => requestZoom("actual"),
                    },
                  ]
                : []),
              ...(saveVisible ? [{
                key: "save",
                label: t("message.lightbox.saveImage"),
                onPress: handleSave,
                disabled: !saveEnabled,
              }] : []),
              ...(shareVisible
                ? [
                    {
                      key: "share",
                      label: t("message.attachmentPreview.share"),
                      onPress: handleShare,
                      disabled: !shareEnabled || sharing,
                    },
                  ]
                : []),
              ...(directSubmitVisible
                ? [
                    {
                      key: "draft",
                      label:
                        annotation?.submitLabel ??
                        t("message.lightbox.sendToChat"),
                      onPress: handleSubmitAnnotation,
                      disabled: !directSubmitEnabled || annotationSubmitting,
                    },
                  ]
                : []),
              ...(extraActions ?? []).map((action) => ({
                key: action.key,
                label: action.label,
                onPress: () => {
                  if (activeImage) action.onPress(activeImage);
                },
              })),
            ]}
          />
        </View>
        ) : null}
        {activeImage && chromeShown && !activeIsVideo ? (
          <PreviewFooter
            loading={activeLoading ? t("message.lightbox.loadingOriginal") : undefined}
            loadingTestID="message.imageLightboxLoadingBar"
          >
                {isAnnotating ? (
              <>
                <PreviewIconButton
                  testID="message.imageLightboxAnnotationCancel"
                  label={t("message.lightbox.cancelAnnotation")}
                  icon={X}
                  systemImage="xmark"
                  onPress={exitAnnotationMode}
                    disabled={annotationSubmitting}
                />
                <PreviewIconButton
                  testID="message.imageLightboxAnnotationUndo"
                  label={t("message.lightbox.undoLastStroke")}
                  icon={Undo2}
                  systemImage="arrow.uturn.backward"
                  onPress={undoLastStroke}
                  disabled={!strokes.length || annotationSubmitting}
                />
                <PreviewIconButton
                  label={t("message.attachmentPreview.redo")}
                  icon={Redo2}
                  systemImage="arrow.uturn.forward"
                    onPress={() => {
                    const last = redoStrokes.at(-1);
                    if (last) {
                      setStrokes((previous) => [...previous, last]);
                      setRedoStrokes((previous) => previous.slice(0, -1));
                    }
                  }}
                    disabled={!redoStrokes.length || annotationSubmitting}
                />
                <PreviewIconButton
                  testID="message.imageLightboxAnnotationSubmit"
                  label={annotation?.submitLabel ?? t("message.lightbox.done")}
                  icon={MessageSquarePlus}
                  systemImage="plus.bubble"
                    onPress={handleSubmitAnnotation}
                  disabled={annotationSubmitting}
                />
              </>
                    ) : (
                      <>
                {saveVisible ? (
                  <PreviewIconButton
                    testID="message.imageLightboxSave"
                    label={t("message.lightbox.saveImage")}
                    title={t("message.lightbox.saveImage")}
                    icon={Download}
                    systemImage="arrow.down.to.line"
                    onPress={handleSave}
                    disabled={!saveEnabled}
                  />
                ) : null}
                {annotateVisible ? (
                  <PreviewIconButton
                    testID="message.imageLightboxAnnotateButton"
                    label={t(
                      annotateBlockedReason
                        ? "message.lightbox.annotateImageUnavailable"
                        : "message.lightbox.annotateImage",
                    )}
                    hint={annotateBlockedReason}
                    icon={Pen}
                    systemImage="pencil"
                    onPress={enterAnnotationMode}
                    disabled={!annotateReady || sharing}
                  />
                ) : null}
                {directSubmitVisible ? (
                  <PreviewIconButton
                    testID="message.imageLightboxSendToChatButton"
                    label={annotation?.submitLabel ?? t('message.lightbox.sendToChat')}
                    icon={MessageSquarePlus}
                    systemImage="plus.bubble"
                    onPress={handleSubmitAnnotation}
                    disabled={!directSubmitEnabled || annotationSubmitting} />
                ) : null}
                {activeNaturalSize && activeActionsReady && (zoomed || activeNaturalSize.width > width || activeNaturalSize.height > height) ? (
                  <PreviewIconButton
                    testID="message.imageLightboxZoom"
                    icon={Maximize}
                    label={t(zoomed ? "message.attachmentPreview.reset" : "message.attachmentPreview.actualSize")}
                    systemImage={zoomed ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"}
                    onPress={() => requestZoom(zoomed ? "fit" : "actual")}
                  />
                ) : null}
                {shareVisible && !shareInHeader ? (
                  <PreviewIconButton
                    testID="message.imageLightboxShareButton"
                    label={t("message.attachmentPreview.share")}
                    icon={ShareIcon}
                    systemImage="square.and.arrow.up"
                    onPress={handleShare}
                    disabled={!shareEnabled || sharing}
                  />
                ) : null}
              </>
            )}
        </PreviewFooter>
        ) : null}
        <ImageQrActionSheet
          qr={activeQr}
          visible={qrSheetOpen && !!activeQr && !isAnnotating}
          onClose={() => setQrSheetOpen(false)}
        />
      </GestureHandlerRootView>
    </PreviewNavigationContext.Provider>
  );
  if (embedded) return content;
  return (
    <NativePreviewModal
      animationType="fade"
      onRequestClose={handleRequestClose}
      statusBarTranslucent
      supportedOrientations={['portrait', 'landscape']}
      transparent
      visible
    >
      {Platform.OS === 'android' ? <StatusBar hidden /> : null}
      <SafeAreaProvider>{content}</SafeAreaProvider>
    </NativePreviewModal>
  );
});

const EMPTY_STROKES: readonly AnnotationStroke[] = [];

const LightboxPage = memo(function LightboxPage({
  active,
  annotating,
  annotationDraftStroke,
  annotationStrokes,
  chromeHidden,
  chromeVisible,
  dismissY,
  height,
  image,
  interactionDisabled,
  naturalSize,
  onChromeBusy,
  onDrawPoint,
  imageOpen,
  onImageError,
  onImageLoaded,
  onLongPress,
  onNaturalSize,
  onRequestClose,
  onRetry,
  onToggleChrome,
  onZoomChange,
  zoomCommand,
  previewUri,
  resolveState,
  resolveOpaqueSource,
  uri,
  width,
}: {
  active: boolean;
  interactionDisabled: boolean;
  annotating: boolean;
  annotationDraftStroke: AnnotationStroke | null;
  annotationStrokes: readonly AnnotationStroke[];
  chromeHidden: SharedValue<number>;
  chromeVisible: boolean;
  dismissY: SharedValue<number>;
  height: number;
  image: MobileMessageGalleryImage;
  naturalSize: { width: number; height: number } | null;
  onChromeBusy(busy: boolean): void;
  onDrawPoint: (
    phase: 'start' | 'move' | 'end',
    pointX: number,
    pointY: number,
    translateX: number,
    translateY: number,
    scale: number,
    gestureSucceeded?: boolean,
  ) => void;
  imageOpen?: MessageImageOpen;
  onImageError?: (image: MobileMessageGalleryImage) => void;
  onImageLoaded(image: MobileMessageGalleryImage, media?: MobileResolvedRemoteMedia): void;
  onLongPress?: () => void;
  onNaturalSize(imageKey: string, size: { width: number; height: number }): void;
  onRequestClose(): void;
  onRetry(image: MobileMessageGalleryImage): void;
  onToggleChrome(): void;
  onZoomChange(zoomed: boolean): void;
  zoomCommand?: {
    id: number;
    action: "fit" | "actual";
    imageKey?: string;
  };
  previewUri: string | null;
  resolveState: PageResolveState | null;
  resolveOpaqueSource?: boolean;
  uri: string | null;
  width: number;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const originX = useSharedValue(0);
  const originY = useSharedValue(0);
  const startFocalX = useSharedValue(0);
  const startFocalY = useSharedValue(0);
  const pinchStartScale = useSharedValue(1);
  const pinchPointers = useSharedValue(2);
  const displayedW = useSharedValue(width);
  const displayedH = useSharedValue(height);
  const lastFocalX = useSharedValue(0);
  const lastFocalY = useSharedValue(0);
  const pinchBusy = useSharedValue(0);
  const panBusy = useSharedValue(0);
  const doubleTapBusy = useSharedValue(0);
  const panSettling = useSharedValue(0);
  const panCaught = useSharedValue(0);
  const zoomSettling = useSharedValue(0);
  const dragY = useSharedValue(0);
  const [loadedUri, setLoadedUri] = useState<string | null>(null);
  const [failedPreviewUri, setFailedPreviewUri] = useState<string | null>(null);
  const [failedFullUri, setFailedFullUri] = useState<string | null>(null);
  const [failedFullMedia, setFailedFullMedia] = useState<MobileResolvedRemoteMedia | undefined>();
  const [retryRequested, setRetryRequested] = useState(false);
  const insets = useSafeAreaInsets();
  const [previewSize, setPreviewSize] = useState<{ uri: string; width: number; height: number;
  } | null>(null);
  const layoutSize = naturalSize ?? (previewSize && previewSize.uri === previewUri ? previewSize : null);
  const media = image.payload.media;
  const retryable = !media.previewable &&
    (resolveOpaqueSource || isDesktopLocalMediaUrl(media.url));
  const fullFailed = !!uri && failedFullUri === uri
    && (!retryable || failedFullMedia === resolveState?.media);
  const resolvedUnsupported = resolveState?.status === 'ready' && !resolveState.media.previewable;
  const originalFailed = resolveState?.status === 'error' || resolvedUnsupported
    || (!retryable && fullFailed) || (!uri && !retryable && !media.previewable);
  const fullLoaded = !!uri && loadedUri === uri && !fullFailed;
  const layers = lightboxImageLayers({
    fullUri: uri,
    previewUri,
    fullLoaded,
    previewFailed: !!previewUri && failedPreviewUri === previewUri,
    fullFailedTerminally: originalFailed,
  });
  const pageFailed = layers.showFailure;
  const showOriginalNotice = active && chromeVisible && layers.showPreview && (originalFailed || retryRequested);
  const retryOriginal = () => {
    if (retryRequested && !originalFailed) return;
    setRetryRequested(true);
    if (retryable) onRetry(image);
    else {
      setFailedFullUri(null);
      setLoadedUri(null);
    }
  };

  const reportZoomed = useStableCallback(onZoomChange);

  const springToTransform = useCallback((target: { scale: number; x: number; y: number }) => {
    'worklet';
    savedScale.value = target.scale;
    savedTranslateX.value = target.x;
    savedTranslateY.value = target.y;
    const scaleMoves = scale.value !== target.scale;
    const xMoves = translateX.value !== target.x;
    const yMoves = translateY.value !== target.y;
    if (!scaleMoves && !xMoves && !yMoves) {
      zoomSettling.value = 0;
      runOnJS(reportZoomed)(isLightboxZoomed(target.scale));
      return;
    }
    zoomSettling.value = 1;
    runOnJS(reportZoomed)(true);
    const onSettled = (finished?: boolean) => {
      'worklet';
      if (!finished) return;
      zoomSettling.value = 0;
      runOnJS(reportZoomed)(isLightboxZoomed(savedScale.value));
    };
    if (scaleMoves) scale.value = withSpring(target.scale, LIGHTBOX_SETTLE_SPRING, onSettled);
    if (xMoves) {
      translateX.value = withSpring(target.x, LIGHTBOX_SETTLE_SPRING, scaleMoves ? undefined : onSettled);
    }
    if (yMoves) {
      translateY.value = withSpring(
        target.y,
        LIGHTBOX_SETTLE_SPRING,
        scaleMoves || xMoves ? undefined : onSettled,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportZoomed],
  );

  useEffect(() => {
    if (!active || !zoomCommand?.id) return;
    cancelAnimation(scale);
    cancelAnimation(translateX);
    cancelAnimation(translateY);
    originX.value = 0;
    originY.value = 0;
    const target =
      zoomCommand.action === "actual" && naturalSize
        ? Math.max(
            1,
            naturalSize.width /
              Math.max(
                1,
                annotationBaseRect(
                  width,
                  height,
                  naturalSize.width,
                  naturalSize.height,
                )?.width ?? width,
              ),
          )
        : 1;
    springToTransform({
      scale: target,
      x: target === 1 ? 0 : translateX.value,
      y: target === 1 ? 0 : translateY.value,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomCommand?.id]);

  useEffect(() => {
    const size = lightboxContainedSize(
      width,
      height,
      layoutSize?.width ?? 0,
      layoutSize?.height ?? 0,
    );
    displayedW.value = size.width;
    displayedH.value = size.height;
    if (pinchBusy.value) return;
    if (doubleTapBusy.value) {
      const next = reclampLightboxPan(
        savedTranslateX.value,
        savedTranslateY.value,
        width,
        height,
        savedScale.value,
        size.width,
        size.height,
      );
      savedTranslateX.value = next.x;
      savedTranslateY.value = next.y;
      return;
    }
    if (zoomSettling.value) {
      const next = reclampLightboxPan(
        savedTranslateX.value,
        savedTranslateY.value,
        width,
        height,
        savedScale.value,
        size.width,
        size.height,
      );
      springToTransform({ scale: savedScale.value, x: next.x, y: next.y });
      return;
    }
    const next = reclampLightboxPan(
      translateX.value,
      translateY.value,
      width,
      height,
      scale.value,
      size.width,
      size.height,
    );
    translateX.value = next.x;
    translateY.value = next.y;
    savedTranslateX.value = next.x;
    savedTranslateY.value = next.y;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSize?.width, layoutSize?.height, width, height]);

  const transformReset = !active || pageFailed;
  useEffect(() => {
    if (!transformReset) return;
    scale.value = 1;
    savedScale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
    originX.value = 0;
    originY.value = 0;
    pinchBusy.value = 0;
    panBusy.value = 0;
    doubleTapBusy.value = 0;
    panSettling.value = 0;
    panCaught.value = 0;
    zoomSettling.value = 0;
    dragY.value = 0;
    chromeHidden.value = 0;
    onChromeBusy(false);
    if (active) onZoomChange(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transformReset]);

  const gesture = useMemo(() => {
    const stopTransformAnimation = () => {
      'worklet';
      doubleTapBusy.value = 0;
      panSettling.value = 0;
      panCaught.value = 0;
      zoomSettling.value = 0;
      cancelAnimation(scale);
      cancelAnimation(translateX);
      cancelAnimation(translateY);
    };
    const hideChrome = () => {
      'worklet';
      chromeHidden.value = withTiming(1, { duration: motionDuration.instant });
      runOnJS(onChromeBusy)(true);
    };
    const maybeShowChrome = () => {
      'worklet';
      if (pinchBusy.value || panBusy.value) return;
      chromeHidden.value = withTiming(0, { duration: motionDuration.fast });
      runOnJS(onChromeBusy)(false);
    };
    const settlePinch = () => {
      'worklet';
      const bakedX = bakeLightboxOrigin(translateX.value, originX.value, scale.value);
      const bakedY = bakeLightboxOrigin(translateY.value, originY.value, scale.value);
      originX.value = 0;
      originY.value = 0;
      translateX.value = bakedX;
      translateY.value = bakedY;
      springToTransform(lightboxPinchSettle({
        scale: scale.value,
        translateX: bakedX,
        translateY: bakedY,
        focalX: lightboxPinchOrigin(lastFocalX.value, width),
        focalY: lightboxPinchOrigin(lastFocalY.value, height),
        containerWidth: width,
        containerHeight: height,
        displayedWidth: displayedW.value,
        displayedHeight: displayedH.value,
      }));
    };
    const releasePanAxis = (
      value: SharedValue<number>,
      velocity: number,
      containerSize: number,
      displayedSize: number,
    ) => {
      'worklet';
      const release = lightboxPanRelease(value.value, velocity, containerSize, scale.value, displayedSize);
      if (release.kind === 'settle') {
        value.value = withSpring(release.to, { ...LIGHTBOX_SETTLE_SPRING, velocity });
      } else if (release.kind === 'fling') {
        value.value = withDecay({ velocity, clamp: [release.min, release.max], rubberBandEffect: true });
      }
    };
    const settlePan = (velocityX: number, velocityY: number) => {
      'worklet';
      if (scale.value > LIGHTBOX_MAX_SCALE || scale.value < LIGHTBOX_MIN_SCALE) {
        springToTransform(lightboxPinchSettle({
          scale: scale.value,
          translateX: translateX.value,
          translateY: translateY.value,
          focalX: 0,
          focalY: 0,
          containerWidth: width,
          containerHeight: height,
          displayedWidth: displayedW.value,
          displayedHeight: displayedH.value,
        }));
        return;
      }
      releasePanAxis(translateX, velocityX, width, displayedW.value);
      releasePanAxis(translateY, velocityY, height, displayedH.value);
      panSettling.value = 1;
    };

    const anchorPinch = (focalX: number, focalY: number, eventScale: number) => {
      'worklet';
      savedScale.value = unrubberLightboxScale(scale.value) / (eventScale > 0 ? eventScale : 1);
      const bakedX = bakeLightboxOrigin(translateX.value, originX.value, scale.value);
      const bakedY = bakeLightboxOrigin(translateY.value, originY.value, scale.value);
      originX.value = lightboxPinchAnchor(focalX, width, bakedX, scale.value);
      originY.value = lightboxPinchAnchor(focalY, height, bakedY, scale.value);
      translateX.value = compensateLightboxOrigin(bakedX, originX.value, scale.value);
      translateY.value = compensateLightboxOrigin(bakedY, originY.value, scale.value);
      savedTranslateX.value = bakedX;
      savedTranslateY.value = bakedY;
      pinchStartScale.value = scale.value;
      startFocalX.value = focalX;
      startFocalY.value = focalY;
    };

    const pinch = Gesture.Pinch()
      .enabled(!interactionDisabled)
      .onStart((event) => {
        pinchBusy.value = 1;
        stopTransformAnimation();
        hideChrome();
        runOnJS(reportZoomed)(true);
        dragY.value = 0;
        dismissY.value = 0;
        anchorPinch(event.focalX, event.focalY, 1);
        pinchPointers.value = event.numberOfPointers ?? 2;
        lastFocalX.value = event.focalX;
        lastFocalY.value = event.focalY;
      })
      .onChange((event) => {
        const pointers = event.numberOfPointers ?? pinchPointers.value;
        if (pointers !== pinchPointers.value) {
          pinchPointers.value = pointers;
          anchorPinch(event.focalX, event.focalY, event.scale);
        }
        scale.value = rubberBandLightboxScale(savedScale.value * event.scale);
        if (pointers >= 2) {
          lastFocalX.value = event.focalX;
          lastFocalY.value = event.focalY;
        }
        if (annotating) return;
        const next = {
          x: lightboxPinchTranslation(
            savedTranslateX.value,
            originX.value,
            pinchStartScale.value,
            scale.value,
            event.focalX - startFocalX.value,
            width,
            displayedW.value,
          ),
          y: lightboxPinchTranslation(
            savedTranslateY.value,
            originY.value,
            pinchStartScale.value,
            scale.value,
            event.focalY - startFocalY.value,
            height,
            displayedH.value,
          ),
        };
        translateX.value = next.x;
        translateY.value = next.y;
      })
      .onFinalize(() => {
        if (!pinchBusy.value) return;
        settlePinch();
        pinchBusy.value = 0;
        maybeShowChrome();
      });

    const panZoomed = Gesture.Pan()
      .enabled(!interactionDisabled)
      .minPointers(annotating ? 2 : 1)
      .maxPointers(annotating ? 2 : 1)
      .onTouchesDown((_event, state) => {
        if (!annotating && !isLightboxZoomed(scale.value)) {
          state.fail();
          return;
        }
        if (panSettling.value) {
          cancelAnimation(translateX);
          cancelAnimation(translateY);
          panSettling.value = 0;
          panCaught.value = 1;
        }
      })
      .onStart(() => {
        if (!annotating && pinchBusy.value) return;
        panBusy.value = 1;
        stopTransformAnimation();
        hideChrome();
        savedTranslateX.value = translateX.value;
        savedTranslateY.value = translateY.value;
      })
      .onChange((event) => {
        if (!panBusy.value || (!annotating && pinchBusy.value)) return;
        const next = dragLightboxVisualPan(
          translateX.value,
          translateY.value,
          event.changeX,
          event.changeY,
          originX.value,
          originY.value,
          width,
          height,
          scale.value,
          displayedW.value,
          displayedH.value,
        );
        translateX.value = next.x;
        translateY.value = next.y;
      })
      .onFinalize((event) => {
        if (!panBusy.value) {
          if (panCaught.value && !pinchBusy.value && !doubleTapBusy.value) {
            panCaught.value = 0;
            settlePan(0, 0);
          }
          return;
        }
        if (!annotating && pinchBusy.value) {
          panBusy.value = 0;
          maybeShowChrome();
          return;
        }
        savedTranslateX.value = translateX.value;
        savedTranslateY.value = translateY.value;
        panBusy.value = 0;
        if (!pinchBusy.value) {
          if (!zoomSettling.value) settlePan(event.velocityX ?? 0, event.velocityY ?? 0);
          if (!zoomSettling.value) runOnJS(reportZoomed)(isLightboxZoomed(scale.value));
        }
        maybeShowChrome();
      });

    const panDismiss = Gesture.Pan()
      .enabled(!annotating && !interactionDisabled)
      .maxPointers(1)
      .onTouchesDown((_event, state) => {
        if (isLightboxZoomed(scale.value)) state.fail();
      })
      .onTouchesMove((_event, state) => {
        if (isLightboxZoomed(scale.value)) state.fail();
      })
      .activeOffsetY([-16, 16])
      .failOffsetX([-12, 12])
      .onUpdate((event) => {
        if (isLightboxZoomed(scale.value)) {
          dragY.value = 0;
          dismissY.value = 0;
          return;
        }
        dragY.value = event.translationY;
        dismissY.value = event.translationY;
      })
      .onEnd((event) => {
        if (shouldDismissLightbox(event.translationY, event.velocityY, scale.value)) {
          runOnJS(onRequestClose)();
          return;
        }
        dragY.value = withSpring(0, { damping: 20, stiffness: 240 });
        dismissY.value = withSpring(0, { damping: 20, stiffness: 240 });
      })
      .onFinalize((_event, success) => {
        if (success) return;
        dragY.value = 0;
        dismissY.value = 0;
      });

    const doubleTap = Gesture.Tap()
      .enabled(!annotating && !interactionDisabled)
      .numberOfTaps(2)
      .maxDistance(LIGHTBOX_TAP_MAX_DISTANCE)
      .onEnd((event, success) => {
        if (!success || pinchBusy.value || panBusy.value) return;
        const next = nextDoubleTapScale(
          doubleTapBusy.value ? savedScale.value : scale.value,
        );
        stopTransformAnimation();
        originX.value = 0;
        originY.value = 0;
        dragY.value = 0;
        dismissY.value = 0;
        doubleTapBusy.value = 1;
        const tx = clampLightboxTranslation(
          lightboxDoubleTapTranslate(event.x, width, next),
          width,
          next,
          displayedW.value,
        );
        const ty = clampLightboxTranslation(
          lightboxDoubleTapTranslate(event.y, height, next),
          height,
          next,
          displayedH.value,
        );
        savedScale.value = next;
        savedTranslateX.value = tx;
        savedTranslateY.value = ty;
        if (isLightboxZoomed(next)) runOnJS(reportZoomed)(true);
        translateX.value = withTiming(tx);
        translateY.value = withTiming(ty);
        scale.value = withTiming(next, undefined, (finished) => {
          'worklet';
          if (!finished || !doubleTapBusy.value) return;
          doubleTapBusy.value = 0;
          if (savedTranslateX.value !== tx) translateX.value = savedTranslateX.value;
          if (savedTranslateY.value !== ty) translateY.value = savedTranslateY.value;
          runOnJS(reportZoomed)(isLightboxZoomed(next));
        });
      });

    const singleTap = Gesture.Tap()
      .enabled(!annotating && !interactionDisabled)
      .numberOfTaps(1)
      .maxDistance(LIGHTBOX_TAP_MAX_DISTANCE)
      .onEnd((_event, success) => {
        if (success) runOnJS(onToggleChrome)();
      });

    const longPress = typeof Gesture.LongPress === 'function' && onLongPress
      ? Gesture.LongPress()
          .enabled(!annotating && !interactionDisabled)
          .minDuration(380)
          .maxDistance(LIGHTBOX_TAP_MAX_DISTANCE)
          .onStart(() => {
            if (!pinchBusy.value && !panBusy.value) runOnJS(onLongPress)();
          })
      : null;

    const panDraw = Gesture.Pan()
      .enabled(annotating && !interactionDisabled)
      .maxPointers(1)
      .minDistance(0)
      .onStart((event) => {
        runOnJS(onDrawPoint)('start', event.x, event.y, translateX.value, translateY.value, scale.value);
      })
      .onUpdate((event) => {
        runOnJS(onDrawPoint)('move', event.x, event.y, translateX.value, translateY.value, scale.value);
      })
      .onFinalize((_event, success) => {
        runOnJS(onDrawPoint)('end', 0, 0, 0, 0, 1, success);
      });

    return Gesture.Simultaneous(
      longPress ? Gesture.Exclusive(longPress, doubleTap, singleTap) : Gesture.Exclusive(doubleTap, singleTap),
      pinch,
      panZoomed,
      panDismiss,
      panDraw,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    annotating,
    interactionDisabled,
    width,
    height,
    onLongPress,
    onRequestClose,
    reportZoomed,
    onDrawPoint,
    onChromeBusy,
    onToggleChrome,
    springToTransform,
  ]);

  const imageStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value + dragY.value },
      { translateX: originX.value },
      { translateY: originY.value },
      { scale: scale.value },
      { translateX: -originX.value },
      { translateY: -originY.value },
    ],
  }));


  const annotationBase = useMemo(
    () =>
      naturalSize ? annotationBaseRect(width, height, naturalSize.width, naturalSize.height) : null,
    [naturalSize, width, height],
  );
  const overlayVisible = !!uri && !!annotationBase && !!naturalSize
    && (annotationStrokes.length > 0 || !!annotationDraftStroke);
  const overlayStrokeWidth = naturalSize
    ? annotationStrokeWidth(naturalSize.width, naturalSize.height)
    : 0;
  const overlayOutlineWidth = annotationOutlineWidth(overlayStrokeWidth);
  const committedOutlinePaths = useMemo(() =>
      naturalSize
    ? annotationStrokes.map((stroke, index) => (
      <Path
        d={annotationStrokeToSvgPath(stroke, naturalSize.width, naturalSize.height)}
        fill="none"
        key={`outline-${index}`}
        stroke={ANNOTATION_OUTLINE_COLOR}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={overlayOutlineWidth}
      />
    ))
    : null, [annotationStrokes, naturalSize, overlayOutlineWidth]);
  const committedStrokePaths = useMemo(() =>
      naturalSize
    ? annotationStrokes.map((stroke, index) => (
      <Path
        d={annotationStrokeToSvgPath(stroke, naturalSize.width, naturalSize.height)}
        fill="none"
        key={`stroke-${index}`}
        stroke={ANNOTATION_STROKE_COLOR}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={overlayStrokeWidth}
      />
    ))
    : null, [annotationStrokes, naturalSize, overlayStrokeWidth]);
  const draftPathD = naturalSize && annotationDraftStroke
    ? annotationStrokeToSvgPath(annotationDraftStroke, naturalSize.width, naturalSize.height)
    : null;

  return (
    <View style={{ height, width }}>
      {!pageFailed ? (
        <GestureDetector gesture={gesture}>
          <Animated.View collapsable={false} style={styles.pageFill}>
            <Animated.View style={[styles.pageFill, imageStyle]} testID="message.imageLightboxTransformLayer">
              {layers.showPreview && previewUri ? (
                <Image
                  onDisplay={() => imageOpen?.record('preview')}
                  onError={() => setFailedPreviewUri(previewUri)}
                  onLoad={(event) => {
                    const source = event.source;
                    if (source && source.width > 0 && source.height > 0) {
                      setPreviewSize({ uri: previewUri, width: source.width, height: source.height });
                    }
                  }}
                  contentFit="contain"
                  recyclingKey={previewUri}
                  source={{ uri: previewUri }}
                  style={styles.pagePreviewLayer}
                  testID="message.imageLightboxPreviewLayer"
                />
              ) : null}
              {uri && !fullFailed ? (
                <Image
                  onDisplay={() => imageOpen?.record('full')}
                  onError={() => {
                    imageOpen?.record('failed');
                    setFailedFullUri(uri);
                    setFailedFullMedia(resolveState?.media);
                    setLoadedUri(null);
                    if (onImageError && retryable) onImageError(image);
                  }}
                  onLoad={(event) => {
                    setLoadedUri(uri);
                    onImageLoaded(image, resolveState?.status === 'ready' ? resolveState.media : undefined);
                    const source = event.source;
                    if (source && source.width > 0 && source.height > 0) {
                      onNaturalSize(image.key, { width: source.width, height: source.height });
                    }
                  }}
                  contentFit="contain"
                  recyclingKey={uri}
                  source={{ uri }}
                  style={styles.pageFill}
                />
              ) : null}
            </Animated.View>
            {layers.showSpinner ? (
              <View pointerEvents="none" style={styles.pageSpinnerLayer}>
                <ActivityIndicator color={colors.textSecondary}
                  testID="message.imageLightboxLoading" />
              </View>
            ) : null}
            {overlayVisible ? (
              <Animated.View
                pointerEvents="none"
                style={[
                  {
                    height: annotationBase.height,
                    left: annotationBase.left,
                    position: 'absolute',
                    top: annotationBase.top,
                    width: annotationBase.width,
                  },
                  imageStyle,
                ]}
              >
                <Svg
                  height="100%"
                  viewBox={`0 0 ${naturalSize.width} ${naturalSize.height}`}
                  width="100%"
                >
                  {committedOutlinePaths}
                  {draftPathD ? (
                    <Path
                      d={draftPathD}
                      fill="none"
                      key="outline-draft"
                      stroke={ANNOTATION_OUTLINE_COLOR}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={overlayOutlineWidth}
                    />
                  ) : null}
                  {committedStrokePaths}
                  {draftPathD ? (
                    <Path
                      d={draftPathD}
                      fill="none"
                      key="stroke-draft"
                      stroke={ANNOTATION_STROKE_COLOR}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={overlayStrokeWidth}
                    />
                  ) : null}
                </Svg>
              </Animated.View>
            ) : null}
          </Animated.View>
        </GestureDetector>
      ) : (
        <Pressable
          accessible={false}
          onPress={onToggleChrome}
          style={[styles.pageFill, styles.pageCenter]}
        >
          <Text style={styles.stateText}>
            {t(mediaLoadFailureKey(resolveState?.status === 'error' ? resolveState.error : undefined))}
          </Text>
          {retryable || fullFailed ? (
            <Pressable
              accessibilityLabel={t('message.lightbox.retryLoadImage')}
              accessibilityRole="button"
              onPress={(event) => {
                event.stopPropagation();
                if (retryable) onRetry(image);
                else {
                  setFailedFullUri(null);
                  setLoadedUri(null);
                }
              }}
              style={styles.retryButton}
              testID="message.imageLightboxRetryButton"
            >
              <Text style={styles.retryText}>
                {t('message.lightbox.retry')}
              </Text>
            </Pressable>
          ) : null}
        </Pressable>
      )}
      {active && chromeVisible && fullLoaded && resolveState?.media?.cachedOriginalFallback ? (
        <View pointerEvents="none" style={[styles.originalNotice, styles.cachedNotice, {
          top: insets.top + 64, left: insets.left + 16, right: insets.right + 16,
        }]}>
          <Text accessibilityLiveRegion="polite" style={styles.stateText}>{t('message.lightbox.cachedOriginal')}</Text>
        </View>
      ) : null}
      {showOriginalNotice ? (
        <View pointerEvents="box-none" style={[styles.originalNotice, {
          top: insets.top + 64, left: insets.left + 16, right: insets.right + 16,
        }]}>
          <ErrorNotice
            message={t(originalFailed ? 'message.lightbox.originalUnavailable' : 'message.lightbox.loadingOriginal')}
            description={originalFailed ? t(mediaLoadFailureKey(resolveState?.status === 'error' ? resolveState.error : undefined)) : undefined}
            testID="message.imageLightboxOriginalNotice"
            actions={retryable || fullFailed ? (
              <ErrorNoticeAction
                label={t('message.lightbox.retryOriginal')}
                busy={!originalFailed}
                disabled={!originalFailed}
                onPress={retryOriginal}
                testID="message.imageLightboxRetryButton"
              />
            ) : undefined}
          />
        </View>
      ) : null}
    </View>
  );
});

function videoFailureKey(state: PageResolveState | null) {
  if (state?.status !== 'error') return 'files.presentation.preview.failure.default';
  const key = mediaLoadFailureKey(state.error);
  if (key === 'message.lightbox.sourceMissing') return 'files.presentation.preview.failure.notFound';
  return key === 'message.lightbox.loadFailed' ? 'deviceLink.remoteError.mediaFetchFailed' : key;
}

const LightboxVideoPage = memo(function LightboxVideoPage({
  active,
  timing,
  height,
  image,
  insetBottom,
  insetTop,
  onPlayOriginal,
  onResumeUsed,
  onRetry,
  onSlowStart,
  onSourceUnavailable,
  videoPreview,
  onToggleChrome,
  previewUri,
  resolveState,
  resolveOpaqueSource,
  uri,
  width,
}: {
  active: boolean;
  height: number;
  image: MobileMessageGalleryImage;
  insetBottom: number;
  insetTop: number;
  onPlayOriginal(image: MobileMessageGalleryImage): void;
  onResumeUsed(image: MobileMessageGalleryImage): void;
  onRetry(image: MobileMessageGalleryImage): void;
  onSlowStart(image: MobileMessageGalleryImage, slow: SlowVideoStart): Promise<void> | void;
  timing?: MessageImageOpen;
  videoPreview: VideoPreviewOptions;
  onSourceUnavailable(image: MobileMessageGalleryImage, source: MobileResolvedRemoteMedia, error: unknown): void;
  onToggleChrome(): void;
  previewUri: string | null;
  resolveState: PageResolveState | null;
  resolveOpaqueSource?: boolean;
  uri: string | null;
  width: number;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [nativeFailedUri, setNativeFailedUri] = useState<string | null>(null);
  const [webFailedUri, setWebFailedUri] = useState<string | null>(null);
  const media = image.payload.media;
  const retryable = !media.previewable &&
    (resolveOpaqueSource || isDesktopLocalMediaUrl(media.url));
  const resolvedUnsupported = resolveState?.status === 'ready' && !resolveState.media.previewable;
  const playbackFailed = !!uri && webFailedUri === uri;
  const failed = playbackFailed || resolveState?.status === 'error' || (!uri && (
    resolvedUnsupported || (!retryable && !media.previewable)
  ));
  const protectLocalFile = resolveState?.media?.protectLocalFile;
  const retainSource = !resolveState?.sourceUnavailable;
  const leaseRefreshUsed = useRef(false);
  const leaseRetry = useRef({ image, onRetry, onSourceUnavailable });
  leaseRetry.current = { image, onRetry, onSourceUnavailable };
  useEffect(() => {
    if (!active) { leaseRefreshUsed.current = false; return; }
    if (!uri || !retainSource) return;
    try {
      return protectLocalFile?.();
    } catch (error) {
      if (resolveState?.media) {
        leaseRetry.current.onSourceUnavailable(leaseRetry.current.image, resolveState.media, error);
      }
      if (!leaseRefreshUsed.current) {
        leaseRefreshUsed.current = true;
        leaseRetry.current.onRetry(leaseRetry.current.image);
      }
    }
  }, [active, protectLocalFile, retainSource, uri]);
  const smallerVideo = !!resolveState?.media?.playbackPreview;
  const resumeAt = resolveState?.startAt;
  useEffect(() => {
    if (active && uri && resumeAt) onResumeUsed(image);
  }, [active, image, onResumeUsed, resumeAt, uri]);
  const handleNativeError = useCallback(() => {
    if (smallerVideo) onPlayOriginal(image);
    else if (uri) setNativeFailedUri(uri);
  }, [image, onPlayOriginal, smallerVideo, uri]);
  const handleWebStatus = useCallback((status: MobileMediaPlayerStatus) => {
    if (status.state === 'error' && uri) setWebFailedUri(uri);
  }, [uri]);
  const retry = useCallback(() => {
    setNativeFailedUri(null);
    setWebFailedUri(null);
    if (retryable) onRetry(image);
  }, [image, onRetry, retryable]);

  let body: React.ReactNode;
  if (failed) {
    body = (
      <Pressable accessible={false} onPress={onToggleChrome} style={[styles.pageFill, styles.pageCenter]}>
        <Text style={styles.stateText}>
          {t(videoFailureKey(resolveState))}
        </Text>
        {retryable || playbackFailed ? (
          <Pressable
            accessibilityLabel={t('message.lightbox.retry')}
            accessibilityRole="button"
            onPress={(event) => {
              event.stopPropagation();
              retry();
            }}
            style={styles.retryButton}
            testID="message.imageLightboxRetryButton"
          >
            <Text style={styles.retryText}>{t('message.lightbox.retry')}</Text>
          </Pressable>
        ) : null}
      </Pressable>
    );
  } else if (active && uri) {
    body = nativeFailedUri === uri || uri.startsWith('data:') ? (
      <RemoteMediaPlayerWebView
        kind="video"
        mimeType={resolveState?.status === 'ready' ? resolveState.media.mimeType : media.mimeType}
        onStatusChange={handleWebStatus}
        style={styles.pageFill}
        testID="message.imageLightboxVideoWebPlayer"
        title={image.title}
        url={uri}
        visible={active}
      />
    ) : (
      <NativeVideoPlayer
        key={uri}
        timing={timing}
        style={StyleSheet.absoluteFill}
        preview={videoPreview}
        autoPlay={resolveState?.autoPlay}
        startAt={resumeAt}
        onSlowStart={(slow) => onSlowStart(image, slow)}
        onError={handleNativeError}
        testID="message.imageLightboxVideoPlayer"
        url={uri}
        visible={active}
      />
    );
  } else {
    body = (
      <View style={[styles.pageFill, styles.pageCenter]}>
        {previewUri ? (
          <Image contentFit="contain" source={{ uri: previewUri }} style={StyleSheet.absoluteFill} />
        ) : null}
        {active ? (
          <ActivityIndicator color={colors.textSecondary}
            testID="message.imageLightboxLoading" />
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ height, paddingBottom: insetBottom, paddingTop: insetTop, width }} testID="message.imageLightboxVideoPage">
      {body}
    </View>
  );
});

const absoluteFill = { bottom: 0, left: 0, position: 'absolute', right: 0, top: 0 } as const;

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
  root: { flex: 1 },
  hidden: { opacity: 0 },
  backdrop: { backgroundColor: colors.surface, ...absoluteFill },
  pageFill: { flex: 1, height: '100%', width: '100%' },
  pageCenter: { alignItems: 'center', gap: 16, justifyContent: 'center' },
  pagePreviewLayer: { ...absoluteFill },
  pageSpinnerLayer: { ...absoluteFill, alignItems: 'center', justifyContent: 'center' },
  originalNotice: { position: 'absolute' },
  cachedNotice: { backgroundColor: colors.surface, paddingVertical: spacing.sm, borderRadius: radius.container },
  stateText: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    paddingHorizontal: spacing.xl,
    textAlign: 'center',
  },
  retryButton: {
    borderColor: colors.border,
    borderRadius: radius.pill,

    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingVertical: 8,
  },
  retryText: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
});
