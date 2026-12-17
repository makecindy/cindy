import { TextDocumentPreview } from "@/session/TextDocumentPreview";
import { ModelDocumentPreview } from "@/session/ModelDocumentPreview";
import { DiagramDocumentPreview } from "@/session/DiagramDocumentPreview";
import { File } from "expo-file-system";
import { PdfDocumentPreview } from "@/session/PdfDocumentPreview";
import * as Clipboard from 'expo-clipboard';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { Image } from 'expo-image';
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, Database, File as FileIcon, Info } from 'lucide-react-native';
import {
  ActivityIndicator,
  Alert,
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
import { decodeGzipBase64Text, mergePathIntoComposerDraft, shareMimeForFileName } from '@/session/fileBrowserActions';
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
import {
  useMarkdownDocumentImages,
  type MarkdownLightboxSession,
} from '@/session/useMarkdownDocumentImages';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';
import type { MobileMediaPlayerStatus } from '@/session/mediaPlayerWebViewHtml';
import { NativeVideoPlayer } from '@/session/NativeVideoPlayer';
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
import { downloadRemoteMediaShareTemp, retainRemoteFilePreview } from '@/session/remoteMediaDiskCacheExpo';
import { remoteSessionStore, useRemoteSessions } from '@/session/remoteSessionStore';
import { CindyMakeSessionGate } from '@/session/CindyMakeSessionGate';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { RemoteSession } from '@/session/types';
import { fontWeight, lineHeight, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, iconStroke, radius, spacing, typeScale } from '@/theme/tokens';

const MAX_RENDERED_LINES = 5000;
const NOTICE_DISMISS_MS = 2500;
const PDF_PREVIEWS_INLINE = pdfPreviewsInline(Platform.OS);
const MARKDOWN_BACK_GESTURE_DISTANCE = { end: 44 };

type TextPreviewState =
  | { status: 'loading' }
  | { status: 'ready'; lines: string[]; truncated: boolean; totalLines: number; content?: string;
    }
  | { status: 'unavailable'; reason: string; oversize?: boolean; retryable?: boolean;
    };

type RichTextKind = 'markdown' | 'html' | "diagram";

type HtmlBrowserActions = Pick<HtmlBrowserChromeProps,
  | 'meta' | 'busy' | 'notice' | 'onCancelNotice' | 'onClose' | 'onShare' | 'onCopyPath' | 'onAddToTask'>;

interface ImagePreviewScope { key: string }
type ImageAvailability = 'available' | 'waiting' | 'missing' | 'failed';
interface SiblingListing {
  key: string;
  entries: FileBrowserRemoteOpEntry[];
  imageScope: ImagePreviewScope;
}

interface ExportToUrlOptions {
  stream?: boolean;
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

type FileImagePreviewSource = { scope: ImagePreviewScope; relPath: string; mtimeMs: number; url: string };

function knownImageRevisionChanged(from: number, to: number): boolean {
  return Number.isFinite(from) && Number.isFinite(to) && from > 0 && to > 0 && from !== to;
}

function matchesFileImageSource(source: FileImagePreviewSource, scope: ImagePreviewScope, item: FileBrowserGridItem): boolean {
  return source.scope === scope && source.relPath === item.relPath
    && !knownImageRevisionChanged(source.mtimeMs, item.mtimeMs);
}

function blocksFullScreenPopGesture(pathOrName: string, previewKind?: FileBrowserGridItem['previewKind']): boolean {
  return richTextKindOf(pathOrName) === 'html'
    || richTextKindOf(pathOrName) === 'diagram'
    || /\.(glb|gltf)$/i.test(pathOrName)
    || (previewKind === 'pdf' && PDF_PREVIEWS_INLINE);
}

export default function RemoteFilePreviewScreen() {
  const { sessionId, deviceId } = useLocalSearchParams<{ sessionId: string; deviceId?: string;
  }>();
  return (
    <CindyMakeSessionGate sessionId={String(sessionId ?? '')} deviceId={readRouteString(deviceId) ?? undefined}>
      <RemoteFilePreviewContent />
    </CindyMakeSessionGate>
  );
}

function RemoteFilePreviewContent() {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const params = useLocalSearchParams<{
    sessionId: string;
    deviceId?: string;
    deviceName?: string;
    relPath?: string;
    absPath?: string;
    sort?: string;
    line?: string;
  }>();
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
  const auth = useAuth();
  const maker = useMobileMakerTransport(deviceId);
  const sessions = useRemoteSessions();
  const knownSession = useMemo(
    () => sessions.find((item) => item.id === sessionId) ?? null,
    [sessionId, sessions],
  );
  const [session, setSession] = useState<RemoteSession | null>(knownSession);
  const workdir = session?.workingDir ?? '';
  const cacheScope = maker.fileBrowser.cacheScope;
  const remotePreviewHost = session?.remoteHostId;
  const imageScope = useMemo((): ImagePreviewScope => ({
    key: JSON.stringify([cacheScope, sessionId, deviceId, workdir, remotePreviewHost]),
  }), [cacheScope, sessionId, deviceId, workdir, remotePreviewHost]);
  const imageScopeRef = useRef(imageScope);
  imageScopeRef.current = imageScope;
  const initialImageScopeRef = useRef<ImagePreviewScope | null>(null);
  if (workdir && !initialImageScopeRef.current) initialImageScopeRef.current = imageScope;
  const [listedImage, setListedImage] = useState<{
    scope: ImagePreviewScope;
    item: FileBrowserGridItem | null;
    failed?: true;
  } | null>(null);

  const [initialSiblings] = useState(() => initialRelPath && workdir
    ? previewSiblings(getCachedListingSync(maker.fileBrowser.cacheScope, workdir, parentRelPath(initialRelPath) ?? '') ?? [], sortMode, initialRelPath)
    : null);
  const [siblings, setSiblings] = useState<FileBrowserGridItem[] | null>(() =>
      initialSiblings ?? (singleAbsPath ? [absPathItem(singleAbsPath)] : null));
  const [siblingListing, setSiblingListing] = useState<SiblingListing | null>(null);
  const [pageIndex, setPageIndex] = useState(() => Math.max(0, initialSiblings?.findIndex((item) => item.relPath === initialRelPath) ?? 0));
  const screenFocused = useIsFocused();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [lightboxSource, setLightboxSource] = useState<FileImagePreviewSource | null>(null);
  const [markdownLightbox, setMarkdownLightbox] = useState<MarkdownLightboxSession | null>(null);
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
    const listingImageScope = imageScopeRef.current;
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      return maker.fileBrowser.listDir(workdir, dirRel);
    })
      .then((raw) => {
        if (cancelled) return;
        const entries = normalizeRemoteOpDirEntries(raw);
        storeCachedListing(maker.fileBrowser.cacheScope, workdir, dirRel, entries);
        setSiblingListing({ key: listingKey, entries, imageScope: listingImageScope });
      })
      .catch(() => {
        if (cancelled || imageScopeRef.current !== listingImageScope) return;
        setListedImage(previous => previous?.scope === listingImageScope && previous.item
          ? previous : { scope: listingImageScope, item: null, failed: true });
      });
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
      setListedImage({ scope: siblingListing.imageScope, item: null });
      anchorTo(0);
    } else {
      setSiblings(files);
      const image = files.find(file => file.relPath === initialRelPath && file.thumb === 'image');
      const listed = image && siblingListing.entries.some(entry => entry.relPath === image.relPath && entry.type === 'file');
      setListedImage({ scope: siblingListing.imageScope, item: listed ? image : null });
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
  const moveMarkdownPager = useCallback((key: string, direction: 'previous' | 'next') => {
    if (key !== current?.key || !siblings) return;
    const next = pageIndex + (direction === 'next' ? 1 : -1);
    if (next < 0 || next >= siblings.length) return;
    pagerRef.current?.scrollToOffset({ animated: true, offset: next * pageWidth });
  }, [current?.key, pageIndex, pageWidth, siblings]);
  const currentRelPathRef = useRef<string | null>(null);
  useEffect(() => {
    currentRelPathRef.current = current?.relPath ?? null;
  }, [current]);
  const pageWidthRef = useRef(pageWidth);
  useEffect(() => {
    pageWidthRef.current = pageWidth;
  }, [pageWidth]);

  useEffect(() => {
    pagerRef.current?.scrollToOffset({ animated: false, offset: pageIndex * pageWidth });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageWidth]);

  const absolutePathOf = useCallback((itemRelPath: string) => {
    if (isAbsolutePathShape(itemRelPath)) return itemRelPath;
    if (!workdir) return itemRelPath;
    return joinRemotePath(workdir, itemRelPath);
  }, [workdir]);

  const presignGet = useCallback(async (ossKey: string) => {
    return auth.apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'POST',
      body: { key: ossKey },
    });
  }, [auth]);

  const deleteResourceOssObject = useCallback((ossKey: string) => {
    if (!ossKey) return;
    void auth.apiFetch('/api/device-link/media', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'DELETE',
      body: { key: ossKey },
    }).catch(() => undefined);
  }, [auth]);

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
          { maker, deviceId, openLink, presignGet, stream, isCancelled, deleteOssObject: deleteResourceOssObject },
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
    [deviceId, maker, openLink, singleAbsPath, sshMediaContext, workdir],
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

  const downloadAndShare = useCallback(async (item: FileBrowserGridItem) => {
    if (busyLabel) return;
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    setBusyLabel(t('files.preview.exporting'));
    try {
      const url = await exportToUrl(item.relPath, item.mtimeMs, {
        stream: false,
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
      if (exportRunRef.current === run) {
        exportRunRef.current = null;
        setBusyLabel(null);
      }
    }
  }, [busyLabel, exportToUrl, showNotice, t]);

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

  const sendToSession = useCallback((item: FileBrowserGridItem) => {
    const merged = mergePathIntoComposerDraft(sessionId, item.relPath);
    router.navigate({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId,
        deviceId,
        draft: merged,
        focusComposerRequestKey: String(Date.now()),
      },
    });
  }, [deviceId, router, sessionId]);

  const imageAvailability = (item: FileBrowserGridItem): ImageAvailability => {
    if (!initialRelPath || imageScope === initialImageScopeRef.current) return 'available';
    if (listedImage?.scope !== imageScope) return 'waiting';
    if (listedImage.item === item) return 'available';
    return listedImage.failed ? 'failed' : 'missing';
  };
  const currentLightboxSource = lightboxSource && current && imageAvailability(current) === 'available'
    && matchesFileImageSource(lightboxSource, imageScope, current) ? lightboxSource : null;
  useEffect(() => {
    if (lightboxSource && !currentLightboxSource) {
      setLightboxSource(source => source === lightboxSource ? null : source);
    }
  }, [currentLightboxSource, lightboxSource]);

  const lightboxImages = useMemo((): readonly MobileMessageGalleryImage[] => {
    if (!currentLightboxSource || !current) return [];
    const { url } = currentLightboxSource;
    const payload = buildMediaPayload({ kind: 'image', url, previewable: true }, current.name);
    if (payload.kind !== 'media') return [];
    return [{
      key: `file:${current.relPath}`,
      title: current.name,
      url,
      payload,
    }];
  }, [current, currentLightboxSource]);

  const disableFullScreenPopGesture = current
    ? blocksFullScreenPopGesture(current.relPath, current.previewKind)
    : blocksFullScreenPopGesture(
        singleAbsPath ?? initialRelPath,
        /\.pdf$/i.test(singleAbsPath ?? initialRelPath) ? 'pdf' : undefined,
      );
  const markdownOwnsSwipe = Platform.OS === 'ios' && markdownPagerPageKey === current?.key;
  const previewScreenOptions = useMemo(
    () => ({
      fullScreenGestureEnabled: disableFullScreenPopGesture ? false : undefined,
      gestureResponseDistance: markdownOwnsSwipe ? MARKDOWN_BACK_GESTURE_DISTANCE : undefined,
    }),
    [disableFullScreenPopGesture, markdownOwnsSwipe],
  );

  if (!current || !siblings) {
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
            onClose={() => goBackGuarded(router)}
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
          onClose={() => goBackGuarded(router)}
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
      <FlatList
        style={{ flex: 1 }}
        onLayout={(event) => setMeasuredPageWidth(Math.max(1, event.nativeEvent.layout.width))}
        data={siblings}
        getItemLayout={(_, index) => ({ index, length: pageWidth, offset: pageWidth * index })}
        ref={pagerRef}
        horizontal
        initialScrollIndex={pageIndex}
        keyExtractor={(item) =>
          item.previewKind === 'pdf' ? item.key : `${item.key}:${recoveryEpoch}`
        }
        onMomentumScrollEnd={(event) => {
          const next = Math.round(event.nativeEvent.contentOffset.x / pageWidth);
          if (next !== pageIndex && next >= 0 && next < siblings.length) setPageIndex(next);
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
              onDownload={() => void downloadAndShare(item)}
              htmlBrowserActions={{
                meta: [
                  ...(item.sizeBytes > 0 ? [formatByteSize(item.sizeBytes)] : []),
                ].join(' · '),
                busy: !!busyLabel,
                notice: busyLabel ?? notice,
                ...(busyLabel ? { onCancelNotice: cancelExport } : {}),
                onClose: () => goBackGuarded(router),
                onShare: () => void downloadAndShare(item),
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
              imageScope={imageScope}
              relativeImage={!!initialRelPath}
              imageAvailability={imageAvailability(item)}
              onOpenLightbox={setLightboxSource}
              onOpenMarkdownLightbox={setMarkdownLightbox}
              recoveryEpoch={recoveryEpoch}
              targetLine={item.relPath === (singleAbsPath ?? initialRelPath) ? targetLine : null}
              workdir={workdir}
            />
          </View>
        )}
        scrollEnabled={!/\.(glb|gltf|mmd|mermaid|drawio|dio)$/i.test(current.relPath) &&
          !(current.previewKind === 'pdf' && PDF_PREVIEWS_INLINE) && htmlPanPageKey !== current.key && markdownPagerPageKey !== current.key}
        showsHorizontalScrollIndicator={false}
        windowSize={3}
      />

      {lightboxImages.length > 0 ? (
          <ImageLightbox
          images={lightboxImages}
          initialUrl={lightboxImages[0].url}
            onShareImage={() => downloadAndShare(current)}
            onClose={() => {
              setLightboxSource(null);
              goBackGuarded(router);
            }}
          />
      ) : null}

      {markdownLightbox ? (
        <ImageLightbox
          images={markdownLightbox.images}
          initialUrl={markdownLightbox.initialUrl}
          initialImageKey={markdownLightbox.initialImageKey}
          onResolveRemoteMedia={markdownLightbox.onResolveRemoteMedia}
          onShareImage={shareMarkdownLightboxImage}
          onClose={() => setMarkdownLightbox(null)}
        />
      ) : null}
    </SafeAreaView>
  );
}

function FilePreviewPage({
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
  onHtmlPanChange,
  onMarkdownPagerChange,
  onMarkdownPageSwipe,
  imageScope,
  relativeImage,
  imageAvailability,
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
  onDownload(): void;
  onHtmlPanChange?: (key: string, wants: boolean) => void;
  onMarkdownPagerChange?: (key: string, wants: boolean) => void;
  onMarkdownPageSwipe?: (key: string, direction: 'previous' | 'next') => void;
  imageScope: ImagePreviewScope;
  relativeImage: boolean;
  imageAvailability: ImageAvailability;
  onOpenLightbox(source: FileImagePreviewSource): void;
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
  const avKind = avKindFor(item.relPath);
  const imageUnavailable = item.thumb === 'image' && imageAvailability !== 'available';
  let content;
  if (item.thumb === 'image') {
    content = imageAvailability === 'missing' || imageAvailability === 'failed' ? (
      <View style={styles.imageStateWrap} testID="filePreview.imageError">
        <GenericGlyph name={item.name} />
        <Text style={styles.hintText}>{t(imageAvailability === 'missing'
          ? 'files.presentation.preview.failure.notFound' : 'files.preview.readFailed')}</Text>
      </View>
    ) : (
      <ImagePreviewPage
        key={relativeImage ? imageScope.key : undefined}
        visible={visible && !imageUnavailable}
        active={active && !imageUnavailable}
        exportToUrl={exportToUrl}
        item={item}
        maker={maker}
        imageScope={imageScope}
        onOpenLightbox={onOpenLightbox}
        workdir={workdir}
      />
    );
  } else if (item.previewKind === 'pdf' ||
    /\.(glb|gltf)$/i.test(item.relPath)
  ) {
    content = (
      <PdfPreviewPage active={active} exportToUrl={exportToUrl} item={item} onDownload={onDownload} recoveryEpoch={recoveryEpoch} workdir={workdir} />
    );
  } else if (avKind) {
    if (!active && !retainPlayer) return null;
    content = (
      <AvPreviewPage active={active} exportToMedia={exportToMedia} item={item} kind={avKind} onDownload={onDownload} visible={visible} workdir={workdir} />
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
        onHtmlPanChange={onHtmlPanChange}
        onMarkdownPagerChange={onMarkdownPagerChange}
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
      <UnsupportedPage item={item} onDownload={onDownload} reason={t('files.preview.unsupportedType')} />
    );
  }
  return (
    <View style={styles.textPage}>
      <View style={[styles.textPage, !(item.previewKind === 'pdf' && PDF_PREVIEWS_INLINE) && contentPadding]}>{content}</View>
      {visible ? (
        <HtmlBrowserChrome
        document
        {...htmlBrowserActions}
        busy={htmlBrowserActions.busy || imageUnavailable}
        pending={imageUnavailable}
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
  active,
  exportToMedia,
  item,
  kind,
  onDownload,
  visible,
  workdir,
}: {
  active: boolean;
  exportToMedia: ExportToMedia;
  item: FileBrowserGridItem;
  kind: 'video' | 'audio';
  onDownload(): void;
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

  const url = resolved?.url ?? null;
  if (fetchError) {
    return (
      <UnsupportedPage
        item={item}
        onDownload={onDownload}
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
        reason={t(unsupportedWebm ? 'files.preview.unsupportedVideoFormat' : 'files.preview.playbackFailed')}
        onRetry={unsupportedWebm ? undefined : retryPlayback}
      />
    );
  }
  if (kind === 'video' && !nativeFailed && !url.startsWith('data:')) {
    return (
      <NativeVideoPlayer
        key={`${url}:${playbackEpoch}`}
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
  recoveryEpoch,
  workdir,
}: {
  active: boolean;
  exportToUrl(relPath: string, mtimeMs: number, options?: ExportToUrlOptions): Promise<string>;
  item: FileBrowserGridItem;
  onDownload(): void;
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
    void exportToUrl(item.relPath, item.mtimeMs, { stream: false, isCancelled: () => abort.signal.aborted })
      .then(async (url) => {
        if (abort.signal.aborted) return;
        if (!model) return { uri: url, release() {} };
        const uri = await downloadRemoteMediaShareTemp(
          url,
          shareMimeForFileName(item.name),
          item.name,
          abort.signal,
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
      <UnsupportedPage item={item} onDownload={onDownload} reason={t('files.preview.readFailed')}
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
  onHtmlPanChange,
  onMarkdownPagerChange,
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
  onHtmlPanChange?: (key: string, wants: boolean) => void;
  onMarkdownPagerChange?: (key: string, wants: boolean) => void;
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
        if (cacheable) storeCachedPreviewText(cacheScope, workdir, item.relPath, res.data.mtimeMs, ready, deviceId, item.sizeBytes);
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
  const canRenderRich = richKind === 'html' || (richKind !== null && typeof ready?.content === 'string');
  const showRendered = canRenderRich && richView === 'rendered';
  const navigation = htmlPanWanted && browserNavigation && browserNavigation.preview === htmlSnapshot.preview ? browserNavigation.state : null;
  return (
    <View style={styles.textPage}>
      <View style={styles.textPage}>
      {clipped ? (
        <View style={[styles.truncBar, { marginTop: browserContentInset.top }]} testID="filePreview.truncBanner">
          <Info color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <Text style={styles.truncText}>
            {ready?.truncated ? t('files.preview.truncated2mb') : t('files.preview.truncatedLines', { lines: MAX_RENDERED_LINES })}
          </Text>
        </View>
      ) : null}
      {showRendered ? (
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
        <UnsupportedPage item={item} onDownload={onDownload} reason={state.reason}
          onRetry={state.retryable ? retryText : undefined} />
      ) : (
      <View style={{
              flex: 1,
              paddingTop: browserContentInset.top,
          paddingBottom: browserContentInset.bottom,
            }}
          >
            <TextDocumentPreview
              text={state.lines.join("\n")}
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
          onToggleSource={() => setRichView((value) => value === 'rendered' ? 'source' : 'rendered')}
        />
      ) : null}
    </View>
  );
}

function ImagePreviewPage({
  active,
  visible,
  exportToUrl,
  item,
  maker,
  imageScope,
  onOpenLightbox,
  workdir,
}: {
  active: boolean;
  visible: boolean;
  exportToUrl(relPath: string, mtimeMs: number, options?: ExportToUrlOptions): Promise<string>;
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  imageScope: ImagePreviewScope;
  onOpenLightbox(source: FileImagePreviewSource): void;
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
  const [original, setOriginal] = useState<FileImagePreviewSource | null>(null);
  const settledSourceRef = useRef<FileImagePreviewSource | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const requestedRef = useRef(false);
  const releaseSourceRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => releaseSourceRef.current?.(), []);

  useEffect(() => {
    const previous = settledSourceRef.current;
    const revisionChanged = previous?.scope === imageScope && previous.relPath === item.relPath
      && knownImageRevisionChanged(previous.mtimeMs, item.mtimeMs);
    if (!active || !workdir || (requestedRef.current && !revisionChanged)) return undefined;
    if (revisionChanged) {
      settledSourceRef.current = null;
      releaseSourceRef.current?.();
      releaseSourceRef.current = undefined;
      setOriginal(null);
    }
    requestedRef.current = true;
    let cancelled = false;
    let completed = false;
    setFailure(null);
    void exportToUrl(item.relPath, item.mtimeMs, { stream: false, isCancelled: () => cancelled })
      .then((url) => retainRemoteFilePreview(url, shareMimeForFileName(item.name), item.name))
      .then((source) => {
        if (cancelled) { source.release(); return; }
        completed = true;
        releaseSourceRef.current?.();
        releaseSourceRef.current = source.release;
        const ready = { scope: imageScope, relPath: item.relPath, mtimeMs: item.mtimeMs, url: source.uri };
        settledSourceRef.current = ready;
        setOriginal(ready);
      })
      .catch((err) => {
        if (cancelled) return;
        requestedRef.current = false;
        setFailure(filePreviewFailureText(err));
      });
    return () => {
      cancelled = true;
      if (!completed) requestedRef.current = false;
    };
  }, [active, attempt, exportToUrl, imageScope, item.mtimeMs, item.name, item.relPath, workdir,
  ]);

  const fullSource = original && matchesFileImageSource(original, imageScope, item) ? original : null;
  useEffect(() => {
    if (visible && fullSource) onOpenLightbox(fullSource);
  }, [visible, fullSource, onOpenLightbox]);

  const displaySource = fullSource ?? (thumbUri
    ? { scope: imageScope, relPath: item.relPath, mtimeMs: item.mtimeMs, url: thumbUri } : null);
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
      {displaySource ? (
        <Pressable
          accessibilityLabel={t('files.preview.a11yViewImage', { name: item.name })}
          accessibilityRole="button"
          onPress={() => onOpenLightbox(displaySource)}
          style={styles.imageFull}
        >
          <Image contentFit="contain" recyclingKey={displaySource.url} source={{ uri: displaySource.url }} style={styles.imageFull} />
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
        </View>
      )}
      {displaySource && !fullSource ? (
        <View pointerEvents="box-none" style={styles.imageUpgradeNotice}>
          <View pointerEvents="none">
            <Text style={styles.imageUpgradeHint}>
              {failure ? t('files.preview.originalFailedThumb') : t('files.preview.fetchingOriginalHint')}
            </Text>
          </View>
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
  onRetry,
  reason,
}: {
  item: FileBrowserGridItem;
  onDownload(): void;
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
        <Pressable
        accessibilityLabel={t('files.preview.a11yExportShareFile')}
        onPress={onDownload}
        style={({ pressed }) => [styles.ctaBtn, pressed && styles.pressed]}
        testID="filePreview.unsupportedDownload"
      >
        <ArrowDownToLine color={colors.ctaText} size={iconSize.md} strokeWidth={iconStroke.regular} />
        <Text style={styles.ctaLabel}>{t('files.preview.exportShare')}</Text>
      </Pressable>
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
    .filter((item) => item.kind === 'file')
    .filter(
      (item) => item.thumb !== 'image' || item.relPath === initialRelPath);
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
