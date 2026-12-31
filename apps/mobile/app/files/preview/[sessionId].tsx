import { PagedTextDocument } from '@/session/PagedTextDocument';
import { isBinaryPreviewText, localTextPages, openTextPages, type TextPreviewPages } from '@/session/textPreviewPages';
import { TextDocumentPreview } from "@/session/TextDocumentPreview";
import { ModelDocumentPreview } from "@/session/ModelDocumentPreview";
import { DiagramDocumentPreview } from "@/session/DiagramDocumentPreview";
import { File } from "expo-file-system";
import { PdfDocumentPreview } from "@/session/PdfDocumentPreview";
import * as Clipboard from 'expo-clipboard';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { Image } from 'expo-image';
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import type { NativeStackNavigationProp } from 'expo-router/native-stack';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, Database, Download, File as FileIcon, Info } from 'lucide-react-native';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import type { WebViewNavigation } from 'react-native-webview/lib/WebViewTypes';
import { Text } from '@/components/AppText';
import { goBackGuarded } from '@/utils/backGuard';
import { errorText, resolvedUrlKind, sanitizeDiagnosticText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { filePreviewFailureText } from '@/session/filePreviewFailure';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import type { FileBrowserReadFileResult, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isAbsolutePathShape, pathDisplayName } from '@/session/chatPathCandidate';
import type { FilePeerVideoCompat } from '@cindy/device-link';
import { adaptTextFilePreviewResult, fetchRemoteAbsFileToMedia, fetchRemoteAbsFileToUrl } from '@/session/remoteAbsFileFetch';
import { pdfPreviewsInline } from '@/session/pdfSystemOpen';
import { formatByteSize, isHtmlFilePreviewCandidate } from '@/session/filePreview';
import { joinRemotePath } from '@/session/htmlLocalResources';
import { decodeGzipBase64Text, mergePathIntoComposerDraftAfterSyncLoad, shareMimeForFileName } from '@/session/fileBrowserActions';
import { appendQuote, truncateQuoteText } from '@/session/chatQuoteStore';
import { getCachedListingSync, storeCachedListing, getCachedPreviewText, storeCachedPreviewText } from '@/session/fileBrowserCache';
import { exportRemoteFile, exportRemoteFileToUrl, type ExportedRemoteFile } from '@/session/fileBrowserExport';
import type { RemoteMediaSshContext } from '@/session/fileBrowserGallery';
import { HtmlSnapshotReader } from '@/session/HtmlFileReader';
import { HtmlPreviewLoading } from '@/session/HtmlPreviewLoading';
import { HtmlBrowserChrome } from '@/session/HtmlBrowserChrome';
import { HtmlWebsiteBrowser, type WebsiteVisit } from '@/session/HtmlWebsiteBrowser';
import { normalizeBrowserAddress } from '@/session/browserAddress';
import { HTML_BROWSER_CONTROL_SIZE, type HtmlBrowserChromeProps } from '@/session/HtmlBrowserChrome.types';
import { usePreviewChromeFrame } from '@/session/usePreviewChromeFrame';
import type { MobileHtmlPreview } from '@/session/mobileHtmlPreview';
import { prepareMobileHtmlPreview, type PrepareMobileHtmlPreview } from '@/session/mobileHtmlPreview';
import { useHtmlSnapshot } from '@/session/useHtmlSnapshot';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';
import { ReaderAppearance, useReaderPageColor } from '@/session/ReaderAppearance';
import { ReaderDisplayPanel } from '@/session/ReaderDisplayPanel';
import {
  useMarkdownDocumentImages,
  type MarkdownLightboxSession,
} from '@/session/useMarkdownDocumentImages';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';
import type { MobileMediaPlayerStatus } from '@/session/mediaPlayerWebViewHtml';
import { PreviewNavigationContext } from '@/session/PreviewNavigation';
import { PreviewPager, usePreviewPager } from '@/session/PreviewPager';
import { NativeVideoPlayer } from '@/session/NativeVideoPlayer';
import { useVideoPreviewChrome } from '@/session/useVideoPreviewChrome';
import type { VideoPreviewOptions } from '@/session/VideoPreviewControls';
import { isIosUnplayableWebm, videoCompatForPlatform } from '@/session/videoCompat';
import {
  createTransferProgressMeter,
  formatTransferProgress,
  transferPercent,
  type TransferProgress,
} from '@/session/transferProgress';
import {
  buildFileBrowserGridItems,
  normalizeRemoteOpDirEntries,
  parentRelPath,
  type FileBrowserGridItem,
  type FileBrowserRemoteOpEntry,
  type FileBrowserSortMode,
} from '@/session/fileBrowserGrid';
import { useFileThumbnail } from '@/session/fileThumbnails';
import { ImageLightbox } from '@/session/ImageLightbox';
import { buildMediaPayload } from '@/session/messagePayload';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import type { MobileRemoteMediaPresignResult } from '@/session/remoteMedia';
import { downloadRemoteMediaShareTemp, retainRemoteFilePreview, withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';
import { nativeFileSave, safeSaveFileName } from '@/session/nativeFileSave';
import { removeShareTempFile, saveMediaUrlToPhone } from '@/session/saveFileToPhone';
import { remoteSessionStore, useRemoteSessions } from '@/session/remoteSessionStore';
import { CindyMakeSessionGate } from '@/session/CindyMakeSessionGate';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { RemoteSession } from '@/session/types';
import { fontWeight, lineHeight, monoFont, useTheme, useThemedStyles, type ThemeColors, type ThemeMode } from '@/theme';
import { iconSize, iconStroke, radius, spacing, typeScale } from '@/theme/tokens';

const MAX_RENDERED_LINES = 5000;
const NOTICE_DISMISS_MS = 2500;
const PDF_PREVIEWS_INLINE = pdfPreviewsInline(Platform.OS);
const MARKDOWN_BACK_GESTURE_DISTANCE = { end: 44 };

type TextPreviewState =
  | { status: 'loading' }
  | { status: 'paged'; pages: TextPreviewPages }
  | { status: 'ready'; lines: string[]; truncated: boolean; totalLines: number; content?: string;
    }
  | { status: 'unavailable'; reason: string; oversize?: boolean; retryable?: boolean;
    };

type RichTextKind = 'markdown' | 'html' | "diagram";

type HtmlBrowserActions = Pick<HtmlBrowserChromeProps,
  | 'meta' | 'busy' | 'notice' | 'onCancelNotice' | 'onClose' | 'onShare' | 'onSave' | 'onCopyPath' | 'onAddToTask'>;

interface SiblingListing {
  key: string;
  entries: FileBrowserRemoteOpEntry[];
}

interface ExportToUrlOptions {
  stream?: boolean;
  latest?: boolean;
  onProgress?: (uploaded: number, total: number) => void;
  isCancelled?: () => boolean;
}
type ExportToUrl = (relPath: string, mtimeMs: number, options?: ExportToUrlOptions) => Promise<string>;

interface ExportToMediaOptions extends ExportToUrlOptions {
  mediaKind?: 'video' | 'audio';
  playback?: boolean;
  videoCompat?: FilePeerVideoCompat;
  skipCache?: boolean;
}
type ExportToMedia = (
  relPath: string,
  mtimeMs: number,
  options?: ExportToMediaOptions,
) => Promise<ExportedRemoteFile>;

function isResolvedMediaStillUsable(media: ExportedRemoteFile | null): boolean {
  if (!media) return false;
  if (media.isAvailable?.() === false) return false;
  if (media.expiresAt) {
    const expiresAtMs = Date.parse(media.expiresAt);
    if (Number.isFinite(expiresAtMs) && expiresAtMs - Date.now() <= 60_000) return false;
  }
  return true;
}

function concreteAvMime(mimeType: string | undefined, fileName: string): string | undefined {
  if (mimeType && /^(?:audio|video)\//i.test(mimeType)) return mimeType;
  const guessed = shareMimeForFileName(fileName);
  return /^(?:audio|video)\//i.test(guessed) ? guessed : undefined;
}

function richTextKindOf(pathOrName: string): RichTextKind | null {
  if (/\.(mmd|mermaid|drawio(?:\.svg)?|dio)$/i.test(pathOrName))
    return "diagram";
  if (/\.(md|mdx|markdown)$/i.test(pathOrName)) return 'markdown';
  if (isHtmlFilePreviewCandidate(pathOrName)) return 'html';
  return null;
}

function avKindFor(pathOrName: string): 'video' | 'audio' | null {
  if (/\.(mp4|mov|m4v|webm)$/i.test(pathOrName)) return 'video';
  if (/\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(pathOrName)) return 'audio';
  return null;
}

function blocksFullScreenPopGesture(pathOrName: string, previewKind?: FileBrowserGridItem['previewKind']): boolean {
  return richTextKindOf(pathOrName) === 'html'
    || richTextKindOf(pathOrName) === 'diagram'
    || /\.(glb|gltf)$/i.test(pathOrName)
    || (previewKind === 'pdf' && PDF_PREVIEWS_INLINE);
}

type PreviewRouteParams = {
  sessionId: string;
  deviceId?: string;
  deviceName?: string;
  relPath?: string;
  absPath?: string;
  sort?: string;
  line?: string;
};

export default function RemoteFilePreviewScreen() {
  const params = useLocalSearchParams<PreviewRouteParams>();
  const { sessionId, deviceId, relPath, absPath } = params;
  const previewKey = JSON.stringify([sessionId, deviceId, relPath, absPath]);
  return (
    <CindyMakeSessionGate sessionId={String(sessionId ?? '')} deviceId={readRouteString(deviceId) ?? undefined}>
      <RemoteFilePreviewContent key={previewKey} params={params} />
    </CindyMakeSessionGate>
  );
}

function RemoteFilePreviewContent({ params }: { params: PreviewRouteParams }) {
  const styles = useThemedStyles(makeStyles);
  const { colors, mode } = useTheme();
  const [readerMode, setReaderMode] = useState<ThemeMode | null>();
  const { t, i18n: i18nInstance } = useTranslation();
  const sessionId = String(params.sessionId ?? '');
  const routeDeviceId = readRouteString(params.deviceId);
  const deviceId = routeDeviceId ?? remoteSessionStore.getSessionDeviceId(sessionId) ?? '';
  const initialRelPath = readRouteString(params.relPath) ?? '';
  const singleAbsPath = initialRelPath ? null : readRouteString(params.absPath);
  const sortParam = readRouteString(params.sort);
  const sortMode: FileBrowserSortMode = sortParam === 'mtime' || sortParam === 'size' ? sortParam : 'name';
  const targetLineRaw = Number(readRouteString(params.line) ?? '');
  const targetLine = Number.isInteger(targetLineRaw) && targetLineRaw > 0 ? targetLineRaw : null;
  const router = useRouter();
  const previewWindow = useAdaptiveWindow();
  const chromeFrame = usePreviewChromeFrame();
  const [measuredPageWidth, setMeasuredPageWidth] = useState<number | null>(null);
  const pageWidth = measuredPageWidth ?? Math.max(1, previewWindow.width - previewWindow.insets.left - previewWindow.insets.right);
  const { openLink } = useDeviceLinkActions();
  const { apiFetch } = useAuth();
  const maker = useMobileMakerTransport(deviceId);
  const sessions = useRemoteSessions();
  const knownSession = useMemo(
    () => sessions.find((item) => item.id === sessionId) ?? null,
    [sessionId, sessions],
  );
  const [session, setSession] = useState<RemoteSession | null>(knownSession);
  const workdir = session?.workingDir ?? '';

  const [initialSiblings] = useState(() => initialRelPath && workdir
    ? previewSiblings(getCachedListingSync(maker.fileBrowser.cacheScope, workdir, parentRelPath(initialRelPath) ?? '') ?? [], sortMode, initialRelPath)
    : null);
  const [siblings, setSiblings] = useState<FileBrowserGridItem[] | null>(() =>
      initialSiblings ?? (singleAbsPath ? [absPathItem(singleAbsPath)] : null));
  const [siblingListing, setSiblingListing] = useState<SiblingListing | null>(null);
  const [pageIndex, setPageIndex] = useState(() => Math.max(0, initialSiblings?.findIndex((item) => item.relPath === initialRelPath) ?? 0));
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const [leaving, setLeaving] = useState(false);
  useLayoutEffect(() => {
    if (Platform.OS !== 'android') return;
    const unsubscribeTransition = navigation.addListener('transitionStart', ({ data }) => setLeaving(data.closing));
    const unsubscribeFocus = navigation.addListener('focus', () => setLeaving(false));
    return () => {
      unsubscribeTransition();
      unsubscribeFocus();
    };
  }, [navigation]);
  const screenFocused = useIsFocused() && !leaving;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const saveAvailable = !!nativeFileSave();
  const [imageZoomed, setImageZoomed] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [markdownLightbox, setMarkdownLightbox] = useState<MarkdownLightboxSession | null>(null);

  const activeCloseRef = useRef<(() => void) | null>(null);
  const closePreview = useCallback(() => {
    if (!screenFocused || activeCloseRef.current !== closePreview) return;
    activeCloseRef.current = null;
    setLightboxUrl(null);
    goBackGuarded(router);
  }, [router, screenFocused]);

  useLayoutEffect(() => {
    activeCloseRef.current = screenFocused ? closePreview : null;
    if (!screenFocused) {
      setLightboxUrl(null);
      setMarkdownLightbox(null);
    }
    return () => { activeCloseRef.current = null; };
  }, [closePreview, screenFocused]);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [htmlPanPageKey, setHtmlPanPageKey] = useState<string | null>(null);
  const [markdownPagerPageKey, setMarkdownPagerPageKey] = useState<string | null>(null);
  const reportHtmlPan = useCallback((key: string, wants: boolean) => {
    setHtmlPanPageKey((prev) => (wants ? key : (prev === key ? null : prev)));
  }, []);
  const reportMarkdownPager = useCallback((key: string, wants: boolean) => {
    setMarkdownPagerPageKey((prev) =>
      wants ? key : prev === key ? null : prev,
    );
  }, []);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), NOTICE_DISMISS_MS);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);

  const unresponsiveDevices = useUnresponsiveDevices();
  const deviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  const [recoveryEpoch, setRecoveryEpoch] = useState(0);
  const prevBreakerStateRef = useRef({ deviceId, unresponsive: deviceUnresponsive });
  useEffect(() => {
    const prev = prevBreakerStateRef.current;
    prevBreakerStateRef.current = { deviceId, unresponsive: deviceUnresponsive };
    if (prev.deviceId !== deviceId) return;
    if (prev.unresponsive && !deviceUnresponsive) setRecoveryEpoch((epoch) => epoch + 1);
  }, [deviceId, deviceUnresponsive]);
  useEffect(() => {
    if (knownSession) {
      setSession(knownSession);
      return;
    }
    if (!deviceId || !sessionId) return;
    let cancelled = false;
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      return maker.getSession(sessionId);
    })
      .then((loaded) => {
        if (cancelled) return;
        if (!CINDY_MAKE_ENABLED && isCindyMakeSource(loaded?.source)) {
          router.replace('/');
          return;
        }
        setSession(loaded);
        setError(null);
      })
      .catch((err) => { if (!cancelled) setError(formatRemoteError(err)); });
    return () => { cancelled = true; };
  }, [deviceId, deviceUnresponsive, knownSession, maker, openLink, recoveryEpoch, router, sessionId]);

  useEffect(() => {
    if (!singleAbsPath) return;
    setSiblings([absPathItem(singleAbsPath)]);
    setPageIndex(0);
  }, [singleAbsPath]);

  useEffect(() => {
    if (!deviceId || !workdir || !initialRelPath) return undefined;
    setSiblings((previous) => previous ?? [fallbackItem(initialRelPath)]);
    let cancelled = false;
    const dirRel = parentRelPath(initialRelPath) ?? '';
    const listingKey = `${deviceId}\u0000${workdir}\u0000${dirRel}`;
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      return maker.fileBrowser.listDir(workdir, dirRel);
    })
      .then((raw) => {
        if (cancelled) return;
        const entries = normalizeRemoteOpDirEntries(raw);
        storeCachedListing(maker.fileBrowser.cacheScope, workdir, dirRel, entries);
        setSiblingListing({ key: listingKey, entries });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [deviceId, initialRelPath, maker, openLink, recoveryEpoch, workdir]);

  useEffect(() => {
    if (!deviceId || !workdir || !initialRelPath || !siblingListing) return undefined;
    const dirRel = parentRelPath(initialRelPath) ?? '';
    const listingKey = `${deviceId}\u0000${workdir}\u0000${dirRel}`;
    if (siblingListing.key !== listingKey) return undefined;
    let cancelled = false;
    const anchorRelPath = currentRelPathRef.current ?? initialRelPath;
    const anchorTo = (index: number): void => {
      if (index === pageIndexRef.current) return;
      setPageIndex(index);
      requestAnimationFrame(() => {
        if (!cancelled) {
          pagerRef.current?.scrollToOffset({ animated: false, offset: index * pageWidthRef.current });
        }
      });
    };
    const files = previewSiblings(siblingListing.entries, sortMode, initialRelPath, anchorRelPath);
    let index = files.findIndex((item) => item.relPath === anchorRelPath);
    if (index < 0) index = files.findIndex((item) => item.relPath === initialRelPath);
    if (files.length === 0 || index < 0) {
      setSiblings([fallbackItem(initialRelPath)]);
      anchorTo(0);
    } else {
      setSiblings(files);
      anchorTo(index);
    }
    return () => {
      cancelled = true;
    };
  }, [deviceId, i18nInstance.language, initialRelPath, siblingListing, sortMode, workdir]);

  const current = siblings?.[pageIndex] ?? null;
  const pageIndexRef = useRef(pageIndex);
  pageIndexRef.current = pageIndex;
  const pagerRef = useRef<FlatList<FileBrowserGridItem>>(null);
  const pager = usePreviewPager(pagerRef, pageIndex, pageWidth);
  const selectPage = (next: number) => {
    if (imageZoomed || next === pageIndex || !siblings?.[next]) return;
    setLightboxUrl(null);
    setPageIndex(next);
  };
  const moveMarkdownPager = useCallback((key: string, direction: 'previous' | 'next') => {
    if (key !== current?.key || !siblings) return;
    const next = pageIndex + (direction === 'next' ? 1 : -1);
    if (next < 0 || next >= siblings.length) return;
    pager.beginPaging();
    pagerRef.current?.scrollToOffset({ animated: true, offset: next * pageWidth });
  }, [current?.key, pageIndex, pageWidth, siblings, pager]);
  const currentRelPathRef = useRef<string | null>(null);
  useEffect(() => {
    currentRelPathRef.current = current?.relPath ?? null;
  }, [current]);
  const pageWidthRef = useRef(pageWidth);
  useEffect(() => {
    pageWidthRef.current = pageWidth;
  }, [pageWidth]);

  const absolutePathOf = useCallback((itemRelPath: string) => {
    if (isAbsolutePathShape(itemRelPath)) return itemRelPath;
    if (!workdir) return itemRelPath;
    return joinRemotePath(workdir, itemRelPath);
  }, [workdir]);

  const presignGet = useCallback(async (ossKey: string) => {
    return apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'POST',
      body: { key: ossKey },
    });
  }, [apiFetch]);

  const deleteResourceOssObject = useCallback((ossKey: string) => {
    if (!ossKey) return;
    void apiFetch('/api/device-link/media', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'DELETE',
      body: { key: ossKey },
    }).catch(() => undefined);
  }, [apiFetch]);

  const sshMediaContext = useMemo((): RemoteMediaSshContext | null => {
    const remoteHostId = session?.remoteHostId?.trim();
    if (!remoteHostId || !sessionId || !workdir) return null;
    return { sessionId, remoteHostId, workdir };
  }, [session?.remoteHostId, sessionId, workdir]);

  const exportToUrl = useCallback(
    (relPath: string, mtimeMs: number, options?: ExportToUrlOptions): Promise<string> => {
      const stream = options?.stream ?? true;
      const isCancelled = () => unmountedRef.current || options?.isCancelled?.() === true;
      if (singleAbsPath || sshMediaContext) {
        const absPath =
          singleAbsPath ??
          `${workdir.replace(/\/$/, '')}/${relPath.replace(/^\//, '')}`;
        return fetchRemoteAbsFileToUrl(
          {
            maker,
            deviceId,
            openLink,
            presignGet,
            stream,
            latest: options?.latest,
            isCancelled,
            onProgress: options?.onProgress,
            deleteOssObject: deleteResourceOssObject,
          },
          absPath,
          sshMediaContext,
        );
      }
      return exportRemoteFileToUrl(
        {
          maker,
          deviceId,
          openLink,
          presignGet,
          stream,
          latest: options?.latest,
          isCancelled,
          onProgress: options?.onProgress,
          deleteOssObject: deleteResourceOssObject,
        },
        workdir,
        relPath,
        mtimeMs,
      );
    },
    [deleteResourceOssObject, deviceId, maker, openLink, presignGet, singleAbsPath, sshMediaContext, workdir],
  );

  const exportToMedia = useCallback(
    (relPath: string, mtimeMs: number, options?: ExportToMediaOptions): Promise<ExportedRemoteFile> => {
      const stream = options?.stream ?? true;
      const isCancelled = () => unmountedRef.current || options?.isCancelled?.() === true;
      if (singleAbsPath || sshMediaContext) {
        const absPath =
          singleAbsPath ??
          `${workdir.replace(/\/$/, '')}/${relPath.replace(/^\//, '')}`;
        return fetchRemoteAbsFileToMedia(
          {
            maker,
            deviceId,
            openLink,
            presignGet,
            stream,
            mediaKind: options?.mediaKind,
            videoCompat: options?.videoCompat,
            skipCache: options?.skipCache,
            onProgress: options?.onProgress,
            isCancelled,
            deleteOssObject: deleteResourceOssObject,
          },
          absPath,
          sshMediaContext,
        );
      }
      return exportRemoteFile(
        {
          maker,
          deviceId,
          openLink,
          presignGet,
          stream,
          playback: options?.playback,
          videoCompat: options?.videoCompat,
          skipCache: options?.skipCache,
          isCancelled,
          onProgress: options?.onProgress,
          deleteOssObject: deleteResourceOssObject,
        },
        workdir,
        relPath,
        mtimeMs,
      );
    },
    [deleteResourceOssObject, deviceId, maker, openLink, presignGet, singleAbsPath, sshMediaContext, workdir],
  );

  const prepareHtmlPreview = useCallback<PrepareMobileHtmlPreview>(
    (absPath, signal, onProgress, preferCache) => prepareMobileHtmlPreview(absPath, {
      maker, deviceId, openLink, presignGet, ssh: sshMediaContext,
      deleteOssObject: deleteResourceOssObject,
    }, signal, onProgress, preferCache),
    [deleteResourceOssObject, deviceId, maker, openLink, presignGet, sshMediaContext],
  );

  const readTextFile = useCallback(
    (relPath: string, signal?: AbortSignal): Promise<FileBrowserReadFileResult> =>
      withTransientRemoteRetry(async () => {
        if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
        await openLink(deviceId);
        if (signal?.aborted) throw new Error('PREVIEW_CANCELLED');
        const startedAt = Date.now();
        const channel = singleAbsPath ? 'text-preview' : 'read-file';
        try {
          const res = singleAbsPath
            ? adaptTextFilePreviewResult(
                singleAbsPath,
                await maker.fs.readTextFilePreview(singleAbsPath, { signal, ssh: sshMediaContext }),
              )
            : await maker.fileBrowser.readFile(workdir, relPath, { acceptGzip: true });
          mobileDebugLog('debug', 'files', 'preview text read', {
            channel,
            ms: Date.now() - startedAt,
            ...(res.ok
              ? res.data.contentEncoding === 'gzip'
                ? { gzip: true, base64Chars: res.data.content.length }
                : { chars: res.data.content.length }
              : { code: res.code }),
          });
          if (!singleAbsPath && signal && (res.ok ? res.data.truncated : res.code === 'OVERSIZE')) {
            const stat = res.ok ? res.data : res.stat;
            if (signal.aborted) throw new Error('PREVIEW_CANCELLED');
            try {
              const url = await exportToUrl(relPath, stat?.mtimeMs ?? 0, { stream: false, isCancelled: () => signal.aborted });
              const pages = await withDownloadedRemoteMediaFile(
                url, 'text/plain', undefined, openTextPages, signal, undefined,
                { expectedBytes: stat?.size, retainUntil: value => isBinaryPreviewText(value.first) ? undefined : signal },
              );
              if (signal.aborted) throw new Error('PREVIEW_CANCELLED');
              if (pages && isBinaryPreviewText(pages.first)) return { ok: false as const, code: 'BINARY_FILE' as const };
              if (pages) return {
                ok: true as const,
                data: { relPath, size: pages.file.size, mtimeMs: stat?.mtimeMs ?? 0,
                  content: pages.first, [localTextPages]: pages },
              };
              if (!res.ok) throw new Error('PREVIEW_READ_FAILED');
            } catch (error) {
              if (signal.aborted || !res.ok) throw error;
            }
          }
          return res;
        } catch (error) {
          mobileDebugLog('debug', 'files', 'preview text read failed', {
            channel,
            ms: Date.now() - startedAt,
            error: errorText(error),
          });
          throw error;
        }
      }),
    [deviceId, exportToUrl, maker, openLink, singleAbsPath, sshMediaContext, workdir],
  );

  const exportRunRef = useRef<{ cancelled: boolean; abort: AbortController;
  } | null>(null);
  const cancelExport = useCallback(() => {
    const run = exportRunRef.current;
    if (!run) return;
    run.cancelled = true;
    run.abort.abort();
    exportRunRef.current = null;
    setBusyLabel(null);
  }, []);
  useFocusEffect(useCallback(() => cancelExport, [cancelExport]));

  const downloadAndShare = useCallback(async (item: FileBrowserGridItem, preview?: ExportedRemoteFile) => {
    if (busyLabel) return;
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    setBusyLabel(t('files.preview.exporting'));
    let release: (() => void) | undefined;
    try {
      if (preview?.isAvailable?.()) release = preview.protectLocalFile?.();
      const url = preview && release ? preview.url : await exportToUrl(item.relPath, item.mtimeMs, {
        stream: false,
        latest: true,
        isCancelled: () => run.cancelled,
      });
      const mime = shareMimeForFileName(item.name);
      const localUri = await downloadRemoteMediaShareTemp(url, mime, item.name, run.abort.signal);
      if (run.cancelled) return;
      if (!localUri) throw new Error(t('files.preview.downloadFailed'));
      const sharing = await import('expo-sharing');
      if (run.cancelled) return;
      await sharing.shareAsync(localUri, { mimeType: mime });
    } catch (err) {
      if (!run.cancelled) showNotice(filePreviewFailureText(err));
    } finally {
      release?.();
      if (exportRunRef.current === run) {
        exportRunRef.current = null;
        setBusyLabel(null);
      }
    }
  }, [busyLabel, exportToUrl, showNotice, t]);

  const saveOriginalToPhone = useCallback(async (
    item: FileBrowserGridItem,
    preview: ExportedRemoteFile | undefined,
    run: { cancelled: boolean; abort: AbortController },
  ) => {
    const saveMethod = nativeFileSave();
    if (!saveMethod) throw new Error('FILE_SAVE_UNAVAILABLE');
    const owner = getMobileAuthOwner();
    const checkOwner = () => {
      if (owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('FILE_SAVE_CANCELLED');
    };
    let release: (() => void) | undefined;
    let localUri: string | null = null;
    try {
      checkOwner();
      if (preview?.isAvailable?.()) release = preview.protectLocalFile?.();
      const url = preview && release ? preview.url : await exportToUrl(item.relPath, item.mtimeMs, {
        stream: false,
        latest: true,
        isCancelled: () => run.cancelled,
      });
      if (run.cancelled) return;
      checkOwner();
      const mime = shareMimeForFileName(item.name);
      const name = safeSaveFileName(item.name);
      localUri = await downloadRemoteMediaShareTemp(url, mime, name, run.abort.signal);
      if (run.cancelled) return;
      if (!localUri) throw new Error('FILE_DOWNLOAD_FAILED');
      checkOwner();
      try {
        const outcome = await saveMethod(localUri, name, mime);
        if (outcome !== 'saved' && outcome !== 'cancelled') throw new Error('FILE_SAVE_FAILED');
      } catch (saveError) {
        throw saveError instanceof Error && saveError.message === 'FILE_SAVE_FAILED'
          ? saveError
          : new Error('FILE_SAVE_FAILED');
      }
    } finally {
      removeShareTempFile(localUri);
      release?.();
    }
  }, [exportToUrl]);

  const downloadAndSave = useCallback(async (item: FileBrowserGridItem, preview?: ExportedRemoteFile) => {
    if (busyLabel || !nativeFileSave()) return;
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    setBusyLabel(t('files.preview.exporting'));
    try {
      await saveOriginalToPhone(item, preview, run);
    } catch (error) {
      if (run.cancelled || (error instanceof Error && error.message === 'FILE_SAVE_CANCELLED')) return;
      if (error instanceof Error && error.message === 'FILE_DOWNLOAD_FAILED') showNotice(t('files.preview.downloadFailed'));
      else if (error instanceof Error && error.message === 'FILE_SAVE_FAILED') showNotice(t('files.preview.saveFailed'));
      else showNotice(filePreviewFailureText(error));
    } finally {
      if (exportRunRef.current === run) {
        exportRunRef.current = null;
        setBusyLabel(null);
      }
    }
  }, [busyLabel, saveOriginalToPhone, showNotice, t]);

  const downloadAndSaveFromLightbox = useCallback(async (item: FileBrowserGridItem, signal: AbortSignal) => {
    if (signal.aborted) return;
    if (exportRunRef.current) throw new Error('FILE_SAVE_FAILED');
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    const cancel = () => {
      run.cancelled = true;
      run.abort.abort();
      if (exportRunRef.current === run) exportRunRef.current = null;
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await saveOriginalToPhone(item, undefined, run);
    } catch (error) {
      if (run.cancelled || (error instanceof Error && error.message === 'FILE_SAVE_CANCELLED')) return;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (exportRunRef.current === run) exportRunRef.current = null;
    }
  }, [saveOriginalToPhone]);

  const copyPath = useCallback(async (item: FileBrowserGridItem) => {
    await Clipboard.setStringAsync(absolutePathOf(item.relPath));
    showNotice(t('files.preview.copiedPath'));
  }, [absolutePathOf, showNotice, t]);

  const shareMarkdownLightboxImage = useCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType?: string,
  ) => {
    const fileName = media.title || pathDisplayName(media.url.split('?')[0]) || 'image.png';
    const mime = mimeType || media.mimeType || shareMimeForFileName(fileName);
    const localUri = await downloadRemoteMediaShareTemp(displayUri, mime, fileName);
    if (!localUri) {
      showNotice(t('files.preview.downloadFailed'));
      return;
    }
    const sharing = await import('expo-sharing');
    await sharing.shareAsync(localUri, { mimeType: mime });
  }, [showNotice, t]);
  const saveMarkdownLightboxImage = useCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType: string | undefined,
    signal: AbortSignal,
  ) => {
    const fileName = media.title || pathDisplayName(media.url.split('?')[0]) || 'image.png';
    const mime = mimeType || media.mimeType || shareMimeForFileName(fileName);
    await saveMediaUrlToPhone(displayUri, mime, fileName, signal);
  }, []);

  const sendToSessionScopeRef = useRef({ sessionId, deviceId, focused: screenFocused, seq: 0 });
  sendToSessionScopeRef.current.sessionId = sessionId;
  sendToSessionScopeRef.current.deviceId = deviceId;
  sendToSessionScopeRef.current.focused = screenFocused;
  useFocusEffect(useCallback(() => () => {
    sendToSessionScopeRef.current.focused = false;
    sendToSessionScopeRef.current.seq += 1;
  }, []));

  const sendToSession = useCallback((item: FileBrowserGridItem) => {
    const seq = ++sendToSessionScopeRef.current.seq;
    const targetSessionId = sessionId;
    const targetDeviceId = deviceId;
    const shouldContinue = () => (
      sendToSessionScopeRef.current.seq === seq
      && sendToSessionScopeRef.current.focused
      && sendToSessionScopeRef.current.sessionId === targetSessionId
      && sendToSessionScopeRef.current.deviceId === targetDeviceId
    );
    void mergePathIntoComposerDraftAfterSyncLoad(
      targetSessionId,
      item.relPath,
      'file',
      targetDeviceId,
      shouldContinue,
    ).then((merged) => {
      if (merged === null || !shouldContinue()) return;
      router.navigate({
        pathname: '/sessions/[sessionId]',
        params: {
          sessionId: targetSessionId,
          deviceId: targetDeviceId,
          draft: merged,
          focusComposerRequestKey: String(Date.now()),
        },
      });
    });
  }, [deviceId, router, sessionId]);

  const lightboxImages = useMemo((): readonly MobileMessageGalleryImage[] => {
    if (!lightboxUrl || current?.thumb !== 'image') return [];
    const payload = buildMediaPayload({ kind: 'image', url: lightboxUrl, previewable: true }, current.name);
    if (payload.kind !== 'media') return [];
    return [{
      key: `file:${current.relPath}`,
      title: current.name,
      url: lightboxUrl,
      payload,
    }];
  }, [current, lightboxUrl]);

  const disableFullScreenPopGesture = current
    ? blocksFullScreenPopGesture(current.relPath, current.previewKind)
    : blocksFullScreenPopGesture(
        singleAbsPath ?? initialRelPath,
        /\.pdf$/i.test(singleAbsPath ?? initialRelPath) ? 'pdf' : undefined,
      );
  const markdownOwnsSwipe = Platform.OS === 'ios' && markdownPagerPageKey === current?.key;
  const statusBarStyle: 'light' | 'dark' | undefined =
    readerMode === undefined ? undefined : (readerMode ?? mode) === 'dark' ? 'light' : 'dark';
  const previewScreenOptions = useMemo(
    () => ({
      ...(statusBarStyle ? { statusBarStyle } : null),
      fullScreenGestureEnabled: disableFullScreenPopGesture ? false : undefined,
      gestureResponseDistance: markdownOwnsSwipe ? MARKDOWN_BACK_GESTURE_DISTANCE : undefined,
    }),
    [disableFullScreenPopGesture, markdownOwnsSwipe, statusBarStyle],
  );

  if (!current || !siblings) {
    if (!screenFocused) return <Stack.Screen options={previewScreenOptions} />;
    const pendingPath = singleAbsPath ?? initialRelPath;
    if (richTextKindOf(pendingPath) === 'html') {
      const retry = () => { setError(null); setRecoveryEpoch((epoch) => epoch + 1); };
      const noop = () => {};
      return (
        <SafeAreaView edges={[]} style={styles.safeArea} testID="filePreview.screen">
          <Stack.Screen options={previewScreenOptions} />
          <View style={styles.centerFill}>
            {error ? (
              <>
              <Text style={styles.hintText}>{t('files.preview.readFailed')}</Text>
              <MainWindowActionButton action={{ label: t('files.preview.retry'), onPress: retry }} />
            </>
            ) : (
              <ActivityIndicator color={colors.textTertiary} />
            )}
          </View>
          <HtmlBrowserChrome
            title={pathDisplayName(pendingPath)}
            path={absolutePathOf(pendingPath)}
            address={absolutePathOf(pendingPath)}
            onNavigate={() => true}
            top={chromeFrame.top}
            bottom={chromeFrame.bottom}
            left={chromeFrame.left}
            right={chromeFrame.right}
            bottomRight={chromeFrame.bottomRight}
            canGoBack={false}
            canGoForward={false}
            source={false}
            busy
            pending
            loading={!error}
            onClose={closePreview}
            onBack={noop}
            onForward={noop}
            onReload={retry}
            onShare={noop}
            onCopyPath={noop}
            onAddToTask={noop}
            onToggleSource={noop}
          />
        </SafeAreaView>
      );
    }
    return (
      <SafeAreaView edges={[]} style={styles.safeArea} testID="filePreview.screen">
        <Stack.Screen options={previewScreenOptions} />
        <View style={styles.centerFill}>
          {error ? (
            <>
            <Text style={styles.hintText}>{t('files.preview.readFailed')}</Text>
            <MainWindowActionButton action={{ label: t('files.preview.retry'), onPress: () => {
              setError(null);
              setRecoveryEpoch((epoch) => epoch + 1);
            } }} />
          </>
          ) : (
            <ActivityIndicator color={colors.textTertiary} />
          )}
        </View>
        <HtmlBrowserChrome
          document
          title={pathDisplayName(pendingPath)}
          path={absolutePathOf(pendingPath)}
          top={chromeFrame.top}
          bottom={chromeFrame.bottom}
          left={chromeFrame.left}
          right={chromeFrame.right}
          bottomRight={chromeFrame.bottomRight}
          busy
          pending
          onClose={closePreview}
          onShare={() => {}}
          onCopyPath={() => {}}
          onAddToTask={() => {}}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={[]} style={styles.safeArea} testID="filePreview.screen">
      <Stack.Screen options={previewScreenOptions} />
      <PreviewNavigationContext.Provider value={{ index: pageIndex, count: siblings.length, select: next => {
        if (!siblings[next] || imageZoomed || next === pageIndex) return;
        pagerRef.current?.scrollToOffset({ animated: false, offset: next * pageWidth });
        selectPage(next);
      } }}>
      <PreviewPager
        pageWidth={pageWidth}
        pageIndex={pageIndex}
        isVideo={item => avKindFor(item.relPath) === 'video'}
        style={{ flex: 1 }}
        onLayout={(event) => setMeasuredPageWidth(Math.max(1, event.nativeEvent.layout.width))}
        data={siblings}
        getItemLayout={(_, index) => ({ index, length: pageWidth, offset: pageWidth * index })}
        listRef={pagerRef}
        horizontal
        initialScrollIndex={pageIndex}
        keyExtractor={(item) =>
          item.previewKind === 'pdf' ? item.key : `${item.key}:${recoveryEpoch}`
        }
        onContentSizeChange={pager.onContentSizeChange}
        onScrollBeginDrag={pager.beginPaging}
        onMomentumScrollEnd={(event) => {
          if (!pager.accepts(event.nativeEvent)) return;
          const next = Math.round(event.nativeEvent.contentOffset.x / pageWidth);
          selectPage(next);
        }}
        pagingEnabled
        renderItem={({ item, index }) => (
          <View style={{ width: pageWidth }}>
            <FilePreviewPage
              deviceId={deviceId}
              absolutePathOf={absolutePathOf}
              retainPlayer={index === pageIndex}
              active={screenFocused && Math.abs(index - pageIndex) <= 1}
              visible={screenFocused && index === pageIndex}
              onHtmlPanChange={reportHtmlPan}
              onMarkdownPagerChange={reportMarkdownPager}
              onReaderModeChange={setReaderMode}
              onMarkdownPageSwipe={moveMarkdownPager}
              exportToMedia={exportToMedia}
              exportToUrl={exportToUrl}
              prepareHtmlPreview={prepareHtmlPreview}
              item={item}
              maker={maker}
              openLink={openLink}
              presignGet={presignGet}
              deleteResourceOssObject={deleteResourceOssObject}
              sshMediaContext={sshMediaContext}
              onDownload={preview => void downloadAndShare(item, preview)}
              onSave={saveAvailable ? preview => void downloadAndSave(item, preview) : undefined}
              htmlBrowserActions={{
                meta: [
                  ...(item.sizeBytes > 0 ? [formatByteSize(item.sizeBytes)] : []),
                ].join(' · '),
                busy: !!busyLabel,
                notice: busyLabel ?? notice,
                ...(busyLabel ? { onCancelNotice: cancelExport } : {}),
                onClose: closePreview,
                onShare: () => void downloadAndShare(item),
                ...(saveAvailable ? { onSave: () => void downloadAndSave(item) } : {}),
                onCopyPath: () => void copyPath(item),
                onAddToTask: () => sendToSession(item),
              }}
              onQuoteSelection={(text) => {
                appendQuote(sessionId, {
                  text: truncateQuoteText(text),
                  sourcePath: item.relPath,
                });
                router.navigate({
                  pathname: '/sessions/[sessionId]',
                  params: {
                    sessionId,
                    deviceId,
                    focusComposerRequestKey: String(Date.now()),
                  },
                });
              }}
              readTextFile={readTextFile}
              onOpenLightbox={setLightboxUrl}
              imageOverlay={screenFocused && index === pageIndex && lightboxImages.length > 0 ? (
                <ImageLightbox
                  embedded={{ onZoomChange: setImageZoomed, width: pageWidth }}
                  images={lightboxImages}
                  initialUrl={lightboxImages[0].url}
                  onShareImage={() => downloadAndShare(current)}
                  onSaveFile={saveAvailable ? (_media, _uri, _mime, signal) => downloadAndSaveFromLightbox(current, signal) : undefined}
                  onClose={closePreview}
                />
              ) : null}
              onOpenMarkdownLightbox={setMarkdownLightbox}
              recoveryEpoch={recoveryEpoch}
              targetLine={item.relPath === (singleAbsPath ?? initialRelPath) ? targetLine : null}
              workdir={workdir}
            />
          </View>
        )}
        scrollEnabled={!imageZoomed && !/\.(glb|gltf|mmd|mermaid|drawio|dio)$/i.test(current.relPath) &&
          !(current.previewKind === 'pdf' && PDF_PREVIEWS_INLINE) && htmlPanPageKey !== current.key && markdownPagerPageKey !== current.key}
        showsHorizontalScrollIndicator={false}
        windowSize={3}
      />

      </PreviewNavigationContext.Provider>

      {screenFocused && markdownLightbox ? (
        <ImageLightbox
          images={markdownLightbox.images}
          initialUrl={markdownLightbox.initialUrl}
          initialImageKey={markdownLightbox.initialImageKey}
          onResolveRemoteMedia={markdownLightbox.onResolveRemoteMedia}
          onShareImage={shareMarkdownLightboxImage}
          onSaveFile={saveAvailable ? saveMarkdownLightboxImage : undefined}
          onClose={() => setMarkdownLightbox(null)}
        />
      ) : null}
    </SafeAreaView>
  );
}

function FilePreviewPage({
  imageOverlay,
  retainPlayer,
  deviceId,
  absolutePathOf,
  active,
  exportToMedia,
  exportToUrl,
  prepareHtmlPreview,
  item,
  htmlBrowserActions,
  maker,
  openLink,
  presignGet,
  deleteResourceOssObject,
  sshMediaContext,
  onDownload,
  onSave,
  onHtmlPanChange,
  onMarkdownPagerChange,
  onReaderModeChange,
  onMarkdownPageSwipe,
  onOpenLightbox,
  onOpenMarkdownLightbox,
  onQuoteSelection,
  readTextFile,
  recoveryEpoch,
  targetLine,
  visible,
  workdir,
}: {
  deviceId: string;
  absolutePathOf(relPath: string): string;
  active: boolean;
  retainPlayer: boolean;
  imageOverlay?: React.ReactNode;
  exportToMedia: ExportToMedia;
  exportToUrl: ExportToUrl;
  prepareHtmlPreview: PrepareMobileHtmlPreview;
  item: FileBrowserGridItem;
  htmlBrowserActions: HtmlBrowserActions;
  maker: Pick<MobileMakerTransport, 'fileBrowser' | 'fetchRemoteMedia'>;
  openLink(deviceId: string): Promise<unknown>;
  presignGet(ossKey: string): Promise<MobileRemoteMediaPresignResult>;
  deleteResourceOssObject(ossKey: string): void;
  sshMediaContext: RemoteMediaSshContext | null;
  onDownload(preview?: ExportedRemoteFile): void;
  onSave?: (preview?: ExportedRemoteFile) => void;
  onHtmlPanChange?: (key: string, wants: boolean) => void;
  onMarkdownPagerChange?: (key: string, wants: boolean) => void;
  onReaderModeChange?: (mode: ThemeMode | null) => void;
  onMarkdownPageSwipe?: (key: string, direction: 'previous' | 'next') => void;
  onOpenLightbox(url: string): void;
  onOpenMarkdownLightbox(session: MarkdownLightboxSession): void;
  onQuoteSelection?: (text: string) => void;
  readTextFile(relPath: string, signal?: AbortSignal): Promise<FileBrowserReadFileResult>;
  recoveryEpoch: number;
  targetLine: number | null;
  visible: boolean;
  workdir: string;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const chromeFrame = usePreviewChromeFrame();
  const contentPadding = {
    paddingTop: chromeFrame.documentContentTop,
    paddingBottom: insets.bottom + spacing.xs,
    paddingLeft: insets.left,
    paddingRight: insets.right,
  };
  const videoChrome = useVideoPreviewChrome();
  const shareSource = useRef<ExportedRemoteFile | undefined>(undefined);
  const avKind = avKindFor(item.relPath);
  let content;
  if (item.thumb === 'image') {
    content = (
      <ImagePreviewPage
        visible={visible}
        active={active}
        exportToUrl={exportToUrl}
        item={item}
        maker={maker}
        onOpenLightbox={onOpenLightbox}
        workdir={workdir}
      />
    );
  } else if (item.previewKind === 'pdf' ||
    /\.(glb|gltf)$/i.test(item.relPath)
  ) {
    if (Platform.OS === 'android' && !retainPlayer) return null;
    content = (
      <PdfPreviewPage active={active} exportToUrl={exportToUrl} item={item} onDownload={onDownload} onSave={onSave} recoveryEpoch={recoveryEpoch} workdir={workdir} />
    );
  } else if (avKind) {
    if (!retainPlayer && (!active || avKind === 'video')) return null;
    content = (
      <AvPreviewPage shareSource={shareSource} videoPreview={videoChrome.preview} active={active} exportToMedia={exportToMedia} item={item} kind={avKind} onDownload={onDownload} onSave={onSave} visible={visible} workdir={workdir} />
    );
  } else if (item.thumb === 'doc' ||
    richTextKindOf(item.relPath) === "diagram"
  ) {
    return (
      <TextPreviewPage
        key={JSON.stringify([
          maker.fileBrowser.cacheScope, deviceId, sshMediaContext?.remoteHostId, sshMediaContext?.sessionId,
          workdir, item.relPath, item.mtimeMs, item.sizeBytes,
        ])}
        cacheScope={maker.fileBrowser.cacheScope}
        deviceId={deviceId}
        absolutePathOf={absolutePathOf}
        active={active}
        prepareHtmlPreview={prepareHtmlPreview}
        item={item}
        maker={maker}
        openLink={openLink}
        presignGet={presignGet}
        deleteResourceOssObject={deleteResourceOssObject}
        sshMediaContext={sshMediaContext}
        htmlBrowserActions={htmlBrowserActions}
        onDownload={onDownload}
        onSave={onSave}
        onHtmlPanChange={onHtmlPanChange}
        onMarkdownPagerChange={onMarkdownPagerChange}
        onReaderModeChange={onReaderModeChange}
        onMarkdownPageSwipe={onMarkdownPageSwipe}
        onOpenMarkdownLightbox={onOpenMarkdownLightbox}
        onQuoteSelection={onQuoteSelection}
        readTextFile={readTextFile}
        targetLine={targetLine}
        visible={visible}
        workdir={workdir}
      />
    );
  } else {
    content = (
      <UnsupportedPage item={item} onDownload={onDownload} onSave={onSave} reason={t('files.preview.unsupportedType')} />
    );
  }
  return (
    <View style={styles.textPage}>
      <View style={[styles.textPage, !(item.previewKind === 'pdf' && PDF_PREVIEWS_INLINE) && contentPadding]}>{content}</View>
      {imageOverlay ? <View style={StyleSheet.absoluteFill}>{imageOverlay}</View> : visible && (videoChrome.visible || htmlBrowserActions.notice) ? (
        <HtmlBrowserChrome
        document
        {...htmlBrowserActions}
        onMenuOpenChange={avKind === 'video' ? videoChrome.onMenuOpenChange : undefined}
        onShare={avKind === 'video' ? () => onDownload(shareSource.current) : htmlBrowserActions.onShare}
        onSave={avKind === 'video' && onSave ? () => onSave(shareSource.current) : htmlBrowserActions.onSave}
        title={item.name}
        path={absolutePathOf(item.relPath)}
        top={chromeFrame.top}
        bottom={chromeFrame.bottom}
        left={chromeFrame.left}
        right={chromeFrame.right}
        bottomRight={chromeFrame.bottomRight}
      />
      ) : null}
    </View>
  );
}

function AvPreviewPage({
  shareSource,
  videoPreview,
  active,
  exportToMedia,
  item,
  kind,
  onDownload,
  onSave,
  visible,
  workdir,
}: {
  active: boolean;
  exportToMedia: ExportToMedia;
  item: FileBrowserGridItem;
  kind: 'video' | 'audio';
  shareSource: React.RefObject<ExportedRemoteFile | undefined>;
  videoPreview: VideoPreviewOptions;
  onDownload(): void;
  onSave?: () => void;
  visible: boolean;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [resolved, setResolved] = useState<ExportedRemoteFile | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [nativeFailed, setNativeFailed] = useState(false);
  const [webFailed, setWebFailed] = useState(false);
  const [playbackEpoch, setPlaybackEpoch] = useState(0);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [requestEpoch, setRequestEpoch] = useState(0);
  const requestedRef = useRef(false);
  const skipCacheNextRef = useRef(false);
  const retryPhaseRef = useRef<'initial' | 'replayed' | 'refreshed_url'>('initial');
  const resolvedAtRef = useRef(0);
  const releaseSourceRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => releaseSourceRef.current?.(), []);
  const retryFetch = useCallback((forceRefresh = false) => {
    skipCacheNextRef.current = forceRefresh;
    requestedRef.current = false;
    setFetchError(null);
    setRequestEpoch((epoch) => epoch + 1);
  }, []);
  const retryPlayback = useCallback(() => {
    const usable = isResolvedMediaStillUsable(resolved);
    if (usable && retryPhaseRef.current === 'initial') {
      retryPhaseRef.current = 'replayed';
      setNativeFailed(false);
      setWebFailed(false);
      setPlaybackEpoch((epoch) => epoch + 1);
      return;
    }
    const canRefreshWithoutSkipCache =
      !usable && (retryPhaseRef.current !== 'refreshed_url' || Date.now() - resolvedAtRef.current > 30_000);
    releaseSourceRef.current?.();
    releaseSourceRef.current = undefined;
    setResolved(null);
    setNativeFailed(false);
    setWebFailed(false);
    if (canRefreshWithoutSkipCache) {
      retryPhaseRef.current = 'refreshed_url';
      retryFetch(false);
      return;
    }
    retryPhaseRef.current = 'initial';
    retryFetch(true);
  }, [resolved, retryFetch]);
  const handleNativePlaybackError = useCallback((detail: string) => {
    mobileDebugLog('warn', 'files', 'native video failed, falling back to web player', {
      error: sanitizeDiagnosticText(detail),
    });
    setNativeFailed(true);
  }, []);
  const handleWebPlaybackStatus = useCallback((status: MobileMediaPlayerStatus) => {
    if (status.state !== 'error') return;
    mobileDebugLog('warn', 'files', 'web media player failed', {
      kind,
      error: status.error ? sanitizeDiagnosticText(status.error) : null,
    });
    setWebFailed(true);
  }, [kind]);

  useEffect(() => {
    if (!active || requestedRef.current || !workdir) return undefined;
    requestedRef.current = true;
    const skipCache = skipCacheNextRef.current;
    skipCacheNextRef.current = false;
    let cancelled = false;
    let completed = false;
    const startedAt = Date.now();
    const measure = createTransferProgressMeter();
    const videoCompat = kind === 'video' ? videoCompatForPlatform(item.relPath, Platform.OS) : undefined;
    mobileDebugLog('debug', 'files', 'av preview fetch start', { kind, size: item.sizeBytes, videoCompat: videoCompat ?? null });
    setFetchError(null);
    setProgress(null);
    void exportToMedia(item.relPath, item.mtimeMs, {
      mediaKind: kind,
      playback: kind === 'video',
      videoCompat,
      skipCache,
      isCancelled: () => cancelled,
      onProgress: (uploaded, total) => {
        if (!cancelled) setProgress(measure(uploaded, total));
      },
    })
      .then((next) => {
        mobileDebugLog('debug', 'files', 'av preview fetch done', {
          kind, ms: Date.now() - startedAt, source: resolvedUrlKind(next.url), mimeType: next.mimeType ?? null, left: cancelled,
        });
        if (cancelled) {
          next.protectLocalFile?.()?.();
          return;
        }
        completed = true;
        resolvedAtRef.current = Date.now();
        if (skipCache || retryPhaseRef.current !== 'refreshed_url') {
          retryPhaseRef.current = 'initial';
        }
        releaseSourceRef.current?.();
        releaseSourceRef.current = next.protectLocalFile?.();
        setNativeFailed(false);
        setWebFailed(false);
        setFetchError(null);
        setResolved(next);
      })
      .catch((err) => {
        mobileDebugLog(cancelled ? 'debug' : 'warn', 'files', 'av preview fetch failed', {
          kind, ms: Date.now() - startedAt, left: cancelled, error: errorText(err),
        });
        if (cancelled) return;
        requestedRef.current = false;
        setFetchError(filePreviewFailureText(err));
      });
    return () => {
      cancelled = true;
      if (!completed) requestedRef.current = false;
    };
  }, [active, exportToMedia, item.mtimeMs, item.relPath, item.sizeBytes, kind, requestEpoch, workdir]);

  useLayoutEffect(() => {
    if (!visible || !resolved || kind !== 'video' || videoCompatForPlatform(item.relPath, Platform.OS)) return;
    shareSource.current = resolved;
    return () => { shareSource.current = undefined; };
  }, [visible, resolved, kind, item.relPath, shareSource]);
  const url = resolved?.url ?? null;
  if (fetchError) {
    return (
      <UnsupportedPage
        item={item}
        onDownload={onDownload}
        onSave={onSave}
        reason={t('files.preview.fetchAvFailed', { detail: fetchError })}
        onRetry={() => retryFetch(false)}
      />
    );
  }
  if (!url) {
    return (
      <View style={styles.centerFill} testID="filePreview.avLoading">
        <ActivityIndicator color={colors.textTertiary} />
        <Text style={styles.hintText}>{kind === 'video' ? t('files.preview.fetchingVideo') : t('files.preview.fetchingAudio')}</Text>
        {progress ? (
          <View style={styles.fetchProgress} testID="filePreview.avProgress">
            <View
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: 100, now: transferPercent(progress) }}
              style={styles.fetchProgressTrack}
            >
              <View style={[styles.fetchProgressFill, { width: `${transferPercent(progress)}%` }]} />
            </View>
            <Text style={styles.fetchProgressText}>{formatTransferProgress(progress)}</Text>
          </View>
        ) : null}
      </View>
    );
  }
  const mimeType = concreteAvMime(resolved?.mimeType, item.name);
  if (webFailed) {
    const unsupportedWebm = kind === 'video' && isIosUnplayableWebm(item.relPath, resolved?.mimeType, Platform.OS);
    return (
      <UnsupportedPage
        item={item}
        onDownload={onDownload}
        onSave={onSave}
        reason={t(unsupportedWebm ? 'files.preview.unsupportedVideoFormat' : 'files.preview.playbackFailed')}
        onRetry={unsupportedWebm ? undefined : retryPlayback}
      />
    );
  }
  if (kind === 'video' && !nativeFailed && !url.startsWith('data:')) {
    return (
      <NativeVideoPlayer
        key={`${url}:${playbackEpoch}`}
        style={StyleSheet.absoluteFill}
        preview={videoPreview}
        onError={handleNativePlaybackError}
        testID="filePreview.avPlayer"
        url={url}
        visible={visible}
      />
    );
  }
  return (
    <View style={styles.avPage}>
      <RemoteMediaPlayerWebView
        key={`${url}:${playbackEpoch}`}
        kind={kind}
        mimeType={mimeType}
        onStatusChange={handleWebPlaybackStatus}
        style={styles.avPlayer}
        testID="filePreview.avPlayer"
        title={item.name}
        url={url}
        visible={visible}
      />
    </View>
  );
}

function PdfPreviewPage({
  active,
  exportToUrl,
  item,
  onDownload,
  onSave,
  recoveryEpoch,
  workdir,
}: {
  active: boolean;
  exportToUrl(relPath: string, mtimeMs: number, options?: ExportToUrlOptions): Promise<string>;
  item: FileBrowserGridItem;
  onDownload(): void;
  onSave?: () => void;
  recoveryEpoch: number;
  workdir: string;
}) {
  const insets = useSafeAreaInsets();
  const chromeFrame = usePreviewChromeFrame();
  const model = /\.(glb|gltf)$/i.test(item.relPath);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [requestEpoch, setRequestEpoch] = useState(0);
  const requestedRef = useRef(false);
  const releaseSourceRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => releaseSourceRef.current?.(), []);
  const latestRecoveryEpochRef = useRef(recoveryEpoch);
  const requestedAtRecoveryEpochRef = useRef(recoveryEpoch);

  useEffect(() => {
    latestRecoveryEpochRef.current = recoveryEpoch;
  }, [recoveryEpoch]);

  useEffect(() => {
    if (!failure || requestedAtRecoveryEpochRef.current >= recoveryEpoch) return;
    requestedRef.current = false;
    setFailure(null);
    setRequestEpoch((epoch) => epoch + 1);
  }, [failure, recoveryEpoch]);

  useEffect(() => {
    if (!active || requestedRef.current || !workdir) return undefined;
    requestedRef.current = true;
    requestedAtRecoveryEpochRef.current = latestRecoveryEpochRef.current;
    const abort = new AbortController();
    let completed = false;
    setFailure(null);
    void exportToUrl(item.relPath, item.mtimeMs, {
      stream: false,
      latest: !model,
      isCancelled: () => abort.signal.aborted,
    })
      .then(async (url) => {
        if (abort.signal.aborted) return;
        if (!model) return { uri: url, release() {} };
        const uri = await downloadRemoteMediaShareTemp(
          url,
          shareMimeForFileName(item.name),
          item.name,
          abort.signal,
          undefined,
          { preview: true },
        );
        if (!uri) throw new Error("PREVIEW_DOWNLOAD_FAILED");
        return {
          uri,
          release() {
            try {
              const file = new File(uri);
              if (file.exists) file.delete();
            } catch {
            }
          },
        };
      })
      .then((source) => {
        if (!source) return;
        if (abort.signal.aborted) { source.release(); return; }
        completed = true;
        releaseSourceRef.current?.();
        releaseSourceRef.current = source.release;
        setUrl(source.uri);
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        completed = true;
        setFailure(formatRemoteError(err));
      });
    return () => {
      if (!completed) {
        requestedRef.current = false;
        abort.abort();
      }
    };
  }, [active, exportToUrl, item.mtimeMs, item.relPath, requestEpoch, workdir,
    model,
    item.name,
  ]);
  const pdfSource = useMemo(() => (url ? { uri: url } : null), [url]);

  if (failure) {
    return (
      <UnsupportedPage item={item} onDownload={onDownload} onSave={onSave} reason={t('files.preview.readFailed')}
      onRetry={() => { requestedRef.current = false; setRequestEpoch((epoch) => epoch + 1); }} />
    );
  }
  if (!pdfSource) {
    return (
      <View style={styles.centerFill} testID="filePreview.pdfLoading">
        <ActivityIndicator color={colors.textTertiary} />
        <Text style={styles.hintText}>{t('files.preview.fetchingPdf')}</Text>
      </View>
    );
  }
  return (
    <View
      style={[styles.pdfView,
        !model && { paddingTop: chromeFrame.documentContentTop, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right },
      ]}>
    <>
        {model ? (
          <ModelDocumentPreview uri={pdfSource.uri} name={item.name} />
        ) : (
          <PdfDocumentPreview uri={pdfSource.uri} />
        )}
      </>
  </View>
  );
}

function TextPreviewPage({
  cacheScope,
  deviceId,
  absolutePathOf,
  active,
  prepareHtmlPreview,
  item,
  maker,
  openLink,
  presignGet,
  deleteResourceOssObject,
  sshMediaContext,
  htmlBrowserActions,
  onDownload,
  onSave,
  onHtmlPanChange,
  onMarkdownPagerChange,
  onReaderModeChange,
  onMarkdownPageSwipe,
  onOpenMarkdownLightbox,
  onQuoteSelection,
  readTextFile,
  targetLine,
  visible,
  workdir,
}: {
  cacheScope: string;
  deviceId: string;
  absolutePathOf(relPath: string): string;
  active: boolean;
  prepareHtmlPreview: PrepareMobileHtmlPreview;
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fetchRemoteMedia'>;
  openLink(deviceId: string): Promise<unknown>;
  presignGet(ossKey: string): Promise<MobileRemoteMediaPresignResult>;
  deleteResourceOssObject(ossKey: string): void;
  sshMediaContext: RemoteMediaSshContext | null;
  htmlBrowserActions: HtmlBrowserActions;
  onDownload(): void;
  onSave?: () => void;
  onHtmlPanChange?: (key: string, wants: boolean) => void;
  onMarkdownPagerChange?: (key: string, wants: boolean) => void;
  onReaderModeChange?: (mode: ThemeMode | null) => void;
  onMarkdownPageSwipe?: (key: string, direction: 'previous' | 'next') => void;
  onOpenMarkdownLightbox?: (session: MarkdownLightboxSession) => void;
  onQuoteSelection?: (text: string) => void;
  readTextFile(relPath: string, signal?: AbortSignal): Promise<FileBrowserReadFileResult>;
  targetLine: number | null;
  visible: boolean;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const richKind = richTextKindOf(item.relPath);
  const insets = useSafeAreaInsets();
  const chromeFrame = usePreviewChromeFrame();
  const browserTop = chromeFrame.top;
  const browserBottom = chromeFrame.bottom;
  const browserContentInset = { top: richKind === "html" ? chromeFrame.contentTop : chromeFrame.documentContentTop, bottom: browserBottom + (richKind === 'html' ? HTML_BROWSER_CONTROL_SIZE : 0) + spacing.xs };
  const browserRef = useRef<WebView>(null);
  const [website, setWebsite] = useState<WebsiteVisit | null>(null);
  const [browserNavigation, setBrowserNavigation] = useState<{
    preview: MobileHtmlPreview; state: WebViewNavigation;
  } | null>(null);
  const cacheable = !!workdir;
  const [state, setState] = useState<TextPreviewState>(() => {
    const cached = cacheable ? getCachedPreviewText(cacheScope, workdir, item.relPath, item.mtimeMs, deviceId, item.sizeBytes) : null;
    return cached
      ? {
          status: 'ready',
          lines: cached.lines,
          totalLines: cached.totalLines,
          truncated: cached.truncated,
          content: cached.content,
        }
      : { status: 'loading' };
  });
  const [richView, setRichView] = useState<'rendered' | 'source'>(richKind ? 'rendered' : 'source');
  const textVersion = JSON.stringify([item.mtimeMs, item.sizeBytes]);
  const completedTextVersion = useRef<string | null>(null);
  const [textReloadEpoch, setTextReloadEpoch] = useState(0);
  const codeListRef = useRef<FlatList<string>>(null);
  const scrolledToTargetRef = useRef(false);
  const wantsText = richKind !== 'html' || richView === 'source';

  useEffect(() => {
    if (!active || !wantsText || !workdir || completedTextVersion.current === textVersion) return;
    completedTextVersion.current = null;
    let cancelled = false;
    const abort = new AbortController();
    const unavailable = (value: TextPreviewState) => setState((previous) => (previous.status === 'ready' ? previous : value));
    void readTextFile(item.relPath, abort.signal)
      .then((res: FileBrowserReadFileResult) => {
        if (cancelled) return;
        if (!res.ok) {
          if (cacheable && (res.code === 'OVERSIZE' || res.code === 'BINARY_FILE')) {
            storeCachedPreviewText(cacheScope, workdir, item.relPath, item.mtimeMs, null, deviceId);
          }
          if (res.code === 'OVERSIZE') {
            unavailable({
              status: 'unavailable',
              oversize: true,
              reason: t('files.preview.oversize', {
                size: res.stat ? formatByteSize(res.stat.size) : t('files.preview.oversizeUnknown'),
              }),
            });
          } else if (res.code === 'BINARY_FILE') {
            unavailable({ status: 'unavailable', reason: t('files.preview.binaryFile') });
          } else {
            unavailable({ status: 'unavailable', reason: t('files.preview.readFailed'), retryable: true });
          }
          return;
        }
        const pages = res.data[localTextPages];
        if (pages) {
          setState({ status: 'paged', pages });
          return;
        }
        const content = res.data.contentEncoding === 'gzip'
          ? decodeGzipBase64Text(res.data.content)
          : res.data.content;
        const allLines = content.split('\n');
        const ready = {
          lines: allLines.slice(0, MAX_RENDERED_LINES),
          totalLines: allLines.length,
          truncated: res.data.truncated === true,
          content: richKind ? content : undefined,
        };
        if (cacheable && !ready.truncated) {
          const sizeBytes = isAbsolutePathShape(item.relPath) ? item.sizeBytes : res.data.size ?? item.sizeBytes;
          storeCachedPreviewText(cacheScope, workdir, item.relPath, res.data.mtimeMs, ready, deviceId, sizeBytes);
        }
        completedTextVersion.current = textVersion;
        setState({ status: 'ready', ...ready });
      })
      .catch((err) => {
        if (cancelled) return;
        setState((previous) => previous.status === 'ready' ? previous
          : { status: 'unavailable', reason: t('files.preview.readFailed'), retryable: true });
      });
    return () => {
      cancelled = true;
      abort.abort();
      setState(previous => previous.status === 'paged' ? { status: 'loading' } : previous);
    };
  }, [active, wantsText, cacheable, cacheScope, deviceId, item.relPath, item.mtimeMs, textVersion, richKind, readTextFile, t, workdir, textReloadEpoch]);

  const htmlSnapshot = useHtmlSnapshot(
    absolutePathOf(item.relPath),
    visible && richKind === 'html' && richView === 'rendered' && !website,
    prepareHtmlPreview,
  );
  const [htmlLoadError, setHtmlLoadError] = useState(false);
  useEffect(() => { setHtmlLoadError(false); }, [htmlSnapshot.preview]);
  const htmlError = htmlSnapshot.error || (htmlLoadError ? new Error('HTML_PREVIEW_LOAD_FAILED') : null);
  const htmlErrorCode = htmlError instanceof Error ? htmlError.message : '';
  const htmlErrorMessage = htmlErrorCode === 'HTML_PREVIEW_NATIVE_UNAVAILABLE'
    ? t('files.preview.htmlUpdateMobile')
    : htmlErrorCode === 'COMPLETE_DIRECTORY_LISTING_UNSUPPORTED'
      ? t('files.preview.htmlUpdateDesktop')
      : htmlErrorCode === 'PREVIEW_TOO_LARGE'
        ? t('files.preview.htmlSnapshotTooLarge')
        : t('files.preview.htmlSnapshotFailed');
  const htmlPanWanted = visible && richKind === 'html' && richView === 'rendered'
    && htmlSnapshot.foreground && (!!website || (!!htmlSnapshot.preview && !htmlError));
  useEffect(() => {
    onHtmlPanChange?.(item.key, htmlPanWanted);
    return () => onHtmlPanChange?.(item.key, false);
  }, [htmlPanWanted, item.key, onHtmlPanChange]);
  const markdownPagerWanted = visible && richKind === 'markdown' && richView === 'rendered'
    && state.status === 'ready';
  useEffect(() => {
    onMarkdownPagerChange?.(item.key, markdownPagerWanted);
    return () => onMarkdownPagerChange?.(item.key, false);
  }, [item.key, markdownPagerWanted, onMarkdownPagerChange]);

  const markdownImages = useMarkdownDocumentImages({
    enabled: markdownPagerWanted,
    markdown: state.status === 'ready' ? (state.content ?? '') : '',
    docAbsPath: absolutePathOf(item.relPath),
    versionMs: item.mtimeMs,
    deviceId,
    maker,
    openLink,
    presignGet,
    deleteOssObject: deleteResourceOssObject,
    ssh: sshMediaContext,
  });

  const previewLines = state.status === 'ready' ? state.lines : null;
  const previewText = useMemo(() => (previewLines ? previewLines.join('\n') : ''), [previewLines]);

  const [readingOptionsOpen, setReadingOptionsOpen] = useState(false);
  const closeReadingOptions = useCallback(() => setReadingOptionsOpen(false), []);
  const readerPageColor = useReaderPageColor();

  if (website) return visible ? (
      <HtmlWebsiteBrowser
    visit={website}
    insets={{ ...browserContentInset, left: insets.left, right: insets.right }}
    chrome={{ top: browserTop, bottom: browserBottom, left: chromeFrame.left, right: chromeFrame.right, bottomRight: chromeFrame.bottomRight, onClose: htmlBrowserActions.onClose }}
    onReturn={() => { setBrowserNavigation(null); setWebsite(null); }}
  />
    ) : (
      <View style={styles.textPage} />
    );

  const retryText = () => {
    completedTextVersion.current = null;
    setState({ status: 'loading' });
    setTextReloadEpoch((epoch) => epoch + 1);
  };
  const ready = state.status === 'ready' ? state : null;
  const targetIndex = targetLine !== null && targetLine <= (ready?.lines.length ?? 0) ? targetLine - 1 : null;
  const lineNumWidth = String(ready?.lines.length ?? 0).length;
  const clipped = ready && (ready.truncated || ready.totalLines > ready.lines.length) && !(richKind === 'html' && richView === 'rendered');
  const canRenderRich = richKind === 'html' || (richKind !== null && (state.status === 'paged' || typeof ready?.content === 'string'));
  const showRendered = canRenderRich && richView === 'rendered';
  const navigation = htmlPanWanted && browserNavigation && browserNavigation.preview === htmlSnapshot.preview ? browserNavigation.state : null;
  const readerActive = (state.status === 'ready' || state.status === 'paged')
    && (!showRendered || richKind === 'markdown');
  const openReadingOptions = () => setReadingOptionsOpen(true);
  return (
    <View style={[styles.textPage, readerActive && readerPageColor ? { backgroundColor: readerPageColor } : null]}>
      <ReaderAppearance active={readerActive} visible={visible} onModeChange={onReaderModeChange}>
      <View style={styles.textPage}>
      {clipped ? (
        <View style={[styles.truncBar, { marginTop: browserContentInset.top }]} testID="filePreview.truncBanner">
          <Info color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={styles.truncText}>
            {ready?.truncated ? t('files.preview.truncated2mb') : t('files.preview.truncatedLines', { lines: MAX_RENDERED_LINES })}
          </Text>
        </View>
      ) : null}
      {state.status === 'paged' && !(richKind === 'html' && showRendered) ? (
        <View style={{ flex: 1, paddingTop: browserContentInset.top, paddingBottom: browserContentInset.bottom }}>
          {active && wantsText ? <PagedTextDocument
            key={state.pages.file.uri}
            name={item.relPath}
            pages={state.pages}
            initialLine={targetLine}
            rendered={showRendered && richKind && richKind !== 'html' ? richKind : undefined}
            showSource={() => setRichView('source')}
            onFailure={() => setState({ status: 'unavailable', reason: t('files.preview.readFailed'), retryable: true })}
            testID={visible ? 'filePreview.sourceReady' : undefined}
          /> : null}
        </View>
      ) : showRendered ? (
        richKind === 'html' ? (
          !visible ? (
            <View style={styles.centerFill} testID="filePreview.htmlOffscreen" />
          ) : htmlError ? (
            <View style={styles.centerFill} testID="filePreview.htmlError">
              <Text style={styles.hintText}>{htmlErrorMessage}</Text>
              <MainWindowActionButton action={{ label: t('files.preview.htmlReload'), onPress: htmlSnapshot.retry }} />
            </View>
          ) : (
            <HtmlSnapshotReader preview={htmlSnapshot.preview} onError={() => setHtmlLoadError(true)}
              onReady={htmlSnapshot.onReady}
              loading={<HtmlPreviewLoading progress={htmlSnapshot.progress} />}
              webViewRef={browserRef}
              viewportInsets={{ ...browserContentInset, left: insets.left, right: insets.right }}
              onNavigationStateChange={(preview, state) => {
                htmlSnapshot.onNavigationStateChange(preview, state);
                setBrowserNavigation({ preview, state });
              }}
            />
          )
        ) : richKind === "diagram" ? (
            <View
              style={{
                flex: 1,
                paddingTop: browserContentInset.top,
                paddingBottom: browserContentInset.bottom,
              }}
            >
              <DiagramDocumentPreview
                source={ready?.content ?? ''}
                name={item.relPath}
              />
            </View>
          ) : (
          <MarkdownFileReader
            onFailure={() => setState({ status: 'unavailable', reason: t('files.preview.readFailed'), retryable: true })}
            markdown={ready?.content ?? ''}
            viewportInsets={{ ...browserContentInset, top: clipped ? 0 : browserContentInset.top, left: insets.left, right: insets.right }}
            onPageSwipe={onMarkdownPageSwipe ? (direction) => onMarkdownPageSwipe(item.key, direction) : undefined}
            onImagePress={onOpenMarkdownLightbox
              ? (imageIndex) => {
                  const lightboxSession = markdownImages.buildLightboxSession(imageIndex);
                  if (lightboxSession) onOpenMarkdownLightbox(lightboxSession);
                }
              : undefined}
            resolvedImages={markdownImages.resolvedImages}
            onQuoteSelection={onQuoteSelection}
            targetLine={targetLine}
            testID="filePreview.markdownRendered"
          />
        )
      ) : state.status === 'loading' ? (
        <View style={styles.centerFill}><ActivityIndicator color={colors.textTertiary} /></View>
      ) : state.status === 'unavailable' ? (
        <UnsupportedPage item={item} onDownload={onDownload} onSave={onSave} reason={state.reason}
          onRetry={state.retryable ? retryText : undefined} />
      ) : (
      <View style={{
              flex: 1,
              paddingTop: browserContentInset.top,
          paddingBottom: browserContentInset.bottom,
            }}
          >
            <TextDocumentPreview
              text={previewText}
              lines={previewLines ?? undefined}
              initialLine={targetLine}
              testID={visible ? 'filePreview.sourceReady' : undefined}
            />
          </View>
      )}
      </View>
      {richKind !== 'html' && visible ? (
        <HtmlBrowserChrome
        document
        {...htmlBrowserActions}
        title={item.name}
        path={absolutePathOf(item.relPath)}
        top={browserTop}
        bottom={browserBottom}
        left={chromeFrame.left}
        right={chromeFrame.right}
        bottomRight={chromeFrame.bottomRight}
        source={richView === 'source'}
        onReadingOptions={readerActive ? openReadingOptions : undefined}
        onToggleSource={canRenderRich ? () => setRichView((value) => value === 'rendered' ? 'source' : 'rendered') : undefined}
      />
      ) : null}
      {richKind === 'html' && visible ? (
        <HtmlBrowserChrome
          {...htmlBrowserActions}
          title={item.name}
          path={absolutePathOf(item.relPath)}
          address={absolutePathOf(item.relPath)}
          onNavigate={(input) => {
            if (input.trim() === absolutePathOf(item.relPath)) return true;
            const url = normalizeBrowserAddress(input);
            if (!url) { Alert.alert(t('files.preview.browserInvalidAddress')); return false; }
            const snapshotClosed = htmlSnapshot.preview?.close() ?? Promise.resolve();
            setRichView('rendered');
            setWebsite({ url, snapshotClosed });
            return true;
          }}
          top={browserTop}
          bottom={browserBottom}
          left={chromeFrame.left}
          right={chromeFrame.right}
          bottomRight={chromeFrame.bottomRight}
          source={richView === 'source'}
          loading={richView === 'rendered' && !htmlError && (!htmlSnapshot.preview || navigation?.loading === true)}
          canGoBack={richView === 'source' || navigation?.canGoBack === true}
          canGoForward={navigation?.canGoForward === true}
          onBack={() => { if (richView === 'source') setRichView('rendered'); else if (navigation?.canGoBack) browserRef.current?.goBack(); }}
          onForward={() => { if (navigation?.canGoForward) browserRef.current?.goForward(); }}
          onReload={() => {
            completedTextVersion.current = null;
            setState({ status: 'loading' });
            setTextReloadEpoch((value) => value + 1);
            htmlSnapshot.retry();
          }}
          onReadingOptions={readerActive ? openReadingOptions : undefined}
          onToggleSource={() => setRichView((value) => value === 'rendered' ? 'source' : 'rendered')}
        />
      ) : null}
      </ReaderAppearance>
      {readingOptionsOpen && readerActive && visible ? <ReaderDisplayPanel onClose={closeReadingOptions} /> : null}
    </View>
  );
}

function ImagePreviewPage({
  active,
  visible,
  exportToUrl,
  item,
  maker,
  onOpenLightbox,
  workdir,
}: {
  active: boolean;
  visible: boolean;
  exportToUrl(relPath: string, mtimeMs: number, options?: ExportToUrlOptions): Promise<string>;
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  onOpenLightbox(url: string): void;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const thumbUri = useFileThumbnail(
    maker,
    workdir,
    item.relPath,
    item.mtimeMs,
    active && !isAbsolutePathShape(item.relPath),
  );
  const [fullUrl, setFullUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const requestedRef = useRef(false);
  const releaseSourceRef = useRef<(() => void) | undefined>(undefined);
  const appStateRef = useRef(AppState.currentState);
  useEffect(() => () => releaseSourceRef.current?.(), []);

  useEffect(() => {
    if (!active || requestedRef.current || !workdir) return undefined;
    requestedRef.current = true;
    let cancelled = false;
    let completed = false;
    const measure = createTransferProgressMeter();
    setFailure(null);
    setProgress(null);
    void exportToUrl(item.relPath, item.mtimeMs, {
      stream: false,
      isCancelled: () => cancelled,
      onProgress: (uploaded, total) => {
        if (!cancelled) setProgress(measure(uploaded, total));
      },
    })
      .then((url) => retainRemoteFilePreview(url, shareMimeForFileName(item.name), item.name))
      .then((source) => {
        if (cancelled) { source.release(); return; }
        completed = true;
        releaseSourceRef.current?.();
        releaseSourceRef.current = source.release;
        setProgress(null);
        setFullUrl(source.uri);
      })
      .catch((err) => {
        if (cancelled) return;
        requestedRef.current = false;
        setProgress(null);
        setFailure(filePreviewFailureText(err));
      });
    return () => {
      cancelled = true;
      if (!completed) requestedRef.current = false;
    };
  }, [active, attempt, exportToUrl, item.mtimeMs, item.name, item.relPath, workdir,
  ]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      const previous = appStateRef.current;
      appStateRef.current = next;
      if (next !== 'active' || (previous !== 'background' && previous !== 'inactive')) return;
      if (!active || !visible || fullUrl || !workdir) return;
      if (!requestedRef.current && failure === null) return;
      setAttempt((value) => value + 1);
    });
    return () => subscription.remove();
  }, [active, visible, fullUrl, failure, workdir]);

  useEffect(() => {
    if (visible && fullUrl) onOpenLightbox(fullUrl);
  }, [visible, fullUrl, onOpenLightbox]);

  const displayUri = fullUrl ?? thumbUri;
  const progressView = progress ? (
    <View style={styles.fetchProgress} testID="filePreview.imageProgress">
      <View
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: transferPercent(progress) }}
        style={styles.fetchProgressTrack}
      >
        <View style={[styles.fetchProgressFill, { width: `${transferPercent(progress)}%` }]} />
      </View>
      <Text style={styles.fetchProgressText}>{formatTransferProgress(progress)}</Text>
    </View>
  ) : null;
  const retryAction = {
    accessibilityLabel: t('files.preview.a11yRetryOriginal'),
    label: t('files.preview.retry'),
    onPress: () => {
      setFailure(null);
      setAttempt(attempt + 1);
    },
    testID: 'filePreview.imageRetry',
  };
  return (
    <View style={styles.imagePage} testID="filePreview.imagePage">
      {displayUri ? (
        <Pressable
          accessibilityLabel={t('files.preview.a11yViewImage', { name: item.name })}
          accessibilityRole="button"
          onPress={() => onOpenLightbox(displayUri)}
          style={styles.imageFull}
        >
          <Image contentFit="contain" recyclingKey={displayUri} source={{ uri: displayUri }} style={styles.imageFull} />
        </Pressable>
      ) : failure ? (
        <View style={styles.imageStateWrap} testID="filePreview.imageError">
          <GenericGlyph name={item.name} />
          <Text style={styles.hintText}>{t('files.preview.fetchOriginalFailed', { detail: failure })}</Text>
          <MainWindowActionButton action={retryAction} />
        </View>
      ) : (
        <View style={styles.imageStateWrap} testID="filePreview.imageLoading">
          <ActivityIndicator color={colors.textTertiary} />
          <Text style={styles.hintText}>{t('files.preview.fetchingOriginal')}</Text>
          {progressView}
        </View>
      )}
      {displayUri && !fullUrl ? (
        <View pointerEvents="box-none" style={styles.imageUpgradeNotice}>
          <View pointerEvents="none">
            <Text style={styles.imageUpgradeHint}>
              {failure ? t('files.preview.originalFailedThumb') : t('files.preview.fetchingOriginalHint')}
            </Text>
          </View>
          {progressView}
          {failure || attempt > 0 ? (
            <View>
              <MainWindowActionButton action={{ ...retryAction, busy: !failure }} />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function UnsupportedPage({
  item,
  onDownload,
  onSave,
  onRetry,
  reason,
}: {
  item: FileBrowserGridItem;
  onDownload(): void;
  onSave?: () => void;
  onRetry?: () => void;
  reason: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View style={styles.centerFill} testID="filePreview.unsupported">
      <View style={styles.bigPage}>
        <GenericGlyph name={item.name} />
      </View>
      <Text style={styles.bigName}>{item.name}</Text>
      <Text style={styles.bigMeta}>{item.metaLabel}</Text>
      <Text style={styles.reasonText}>{reason}</Text>
      {onRetry ? (
        <MainWindowActionButton action={{ label: t('files.preview.retry'), onPress: onRetry }} />
      ) : (
        <>
          <Pressable
          accessibilityLabel={t('files.preview.a11yExportShareFile')}
          onPress={onDownload}
          style={({ pressed }) => [styles.ctaBtn, pressed && styles.pressed]}
          testID="filePreview.unsupportedDownload"
        >
          <ArrowDownToLine color={colors.ctaText} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <Text style={styles.ctaLabel}>{t('files.preview.exportShare')}</Text>
        </Pressable>
          {onSave ? (
            <Pressable
              accessibilityLabel={t('files.preview.saveToPhone')}
              onPress={onSave}
              style={({ pressed }) => [styles.ctaBtn, pressed && styles.pressed]}
              testID="filePreview.unsupportedSave"
            >
              <Download color={colors.ctaText} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text style={styles.ctaLabel}>{t('files.preview.saveToPhone')}</Text>
            </Pressable>
          ) : null}
        </>
      )}
    </View>
  );
}

function GenericGlyph({ name }: { name: string }) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const Icon = /\.(db|sqlite3?|realm)$/i.test(name) ? Database : FileIcon;
  return (
    <View style={styles.genericGlyphCard}>
      <Icon color={colors.borderStrong} size={iconSize.hero} strokeWidth={iconStroke.regular} />
    </View>
  );
}

function previewSiblings(entries: FileBrowserRemoteOpEntry[], sort: FileBrowserSortMode, initialRelPath: string, anchorRelPath = initialRelPath): FileBrowserGridItem[] {
  const files = buildFileBrowserGridItems(entries, sort, Date.now())
    .filter((item) => item.kind === 'file');
  return files.some(
    (item) => item.relPath === anchorRelPath || item.relPath === initialRelPath) ? files : [fallbackItem(initialRelPath)];
}

function fallbackItem(relPath: string): FileBrowserGridItem {
  const name = basename(relPath);
  return buildFileBrowserGridItems(
    [{ name, relPath, type: 'file', size: 0, mtimeMs: 0 }],
    'name',
    Date.now(),
  )[0];
}

function absPathItem(absPath: string): FileBrowserGridItem {
  return buildFileBrowserGridItems(
    [{ name: pathDisplayName(absPath), relPath: absPath, type: 'file', size: 0, mtimeMs: 0 }],
    'name',
    Date.now(),
  )[0];
}

function basename(relPath: string): string {
  return relPath.split('/').filter(Boolean).pop() ?? relPath;
}

function readRouteString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0) return value[0];
  return null;
}

const makeStyles = (colors: ThemeColors) => {
  return StyleSheet.create({
    safeArea: { flex: 1, backgroundColor: colors.surfaceElevated },
    pressed: { opacity: 0.72 },
    centerFill: {
      alignItems: 'center',
      flex: 1,
      gap: spacing.md,
      justifyContent: 'center',
      paddingHorizontal: spacing.xl,
    },
    truncBar: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      flexDirection: 'row',
      gap: spacing.sm - 2,
      justifyContent: 'center',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm - 1,
    },
    truncText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
    textPage: { flex: 1 },
    codeList: { flex: 1 },
    codeContent: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
    codeLine: { flexDirection: 'row', gap: spacing.sm + 2 },
    codeLineHit: { backgroundColor: colors.surfaceChip, borderRadius: radius.micro },
    codeLineNum: {
      color: colors.textTertiary,
      fontFamily: monoFont,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    codeText: {
      color: colors.textPrimary,
      flex: 1,
      fontFamily: monoFont,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    imagePage: {
      alignItems: 'center',
      flex: 1,
      justifyContent: 'center',
    },
    imageFull: { height: '100%', width: '100%' },
    imageStateWrap: { alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.xl },
    avPage: { flex: 1, justifyContent: 'center', padding: spacing.lg },
    fetchProgress: { alignItems: 'center', gap: spacing.sm, width: 200 },
    fetchProgressTrack: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 4,
      overflow: 'hidden',
      width: '100%',
    },
    fetchProgressFill: { backgroundColor: colors.textSecondary, borderRadius: radius.pill, height: '100%' },
    fetchProgressText: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontVariant: ['tabular-nums'],
      lineHeight: lineHeight.caption,
    },
    avPlayer: { flex: 1, width: '100%' },
    imageUpgradeNotice: {
      alignItems: 'center',
      bottom: spacing.md,
      gap: spacing.xs,
      position: 'absolute',
      width: '100%',
    },
    imageUpgradeHint: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    pdfView: { flex: 1 },
    bigPage: {
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: spacing.xs,
    },
    genericGlyphCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.micro,
      borderWidth: StyleSheet.hairlineWidth,
      height: 156,
      justifyContent: 'center',
      width: 122,
    },
    bigName: { color: colors.textPrimary, fontSize: typeScale.subtitle, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.semibold },
    bigMeta: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
    hintText: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    reasonText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    ctaBtn: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'center',
      marginTop: spacing.sm,
      minHeight: 44,
      paddingHorizontal: spacing.xl,
    },
    ctaLabel: { color: colors.ctaText, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  });
};
