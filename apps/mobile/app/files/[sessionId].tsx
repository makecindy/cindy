import { deviceDisplayName } from '@/device-link/deviceName';
import { FileTypeIcon, pickFileIcon } from '@/components/FileTypeIcon';
import { FileTypeTile } from '@/components/FileTypeTile';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import * as Clipboard from 'expo-clipboard';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { fsWatchTopic } from '@cindy/device-link';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownAZ,
  ArrowDownWideNarrow,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Ellipsis,
  Eye,
  Folder,
  History,
  LayoutGrid,
  List as ListIcon,
  MessageSquarePlus,
  Search,
  Share as ShareIcon,
  X,
} from 'lucide-react-native';
import {
  AccessibilityInfo,
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text, TextInput } from '@/components/AppText';
import { navigationTitleMaxWidth } from '@/platform/chrome/navigationTitleWidth';
import { ScreenBackButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { simpleScreenSafeAreaEdges, usesNativeStackHeader } from '@/platform/chrome/SimpleStackHeader';
import { FileBrowserGridList } from '@/session/FileBrowserGridList';
import { FileBrowserSegmentedControl } from '@/session/FileBrowserSegmentedControl';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
import { resolveVisibleConnectionError } from '@/components/connectionBannerVisibility';
import { AgentNetRefusalBanner } from '@/device-link/AgentNetRefusalBanner';
import { FileBrowserEmptyState } from '@/components/FileBrowserEmptyState';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { goBackGuarded } from '@/utils/backGuard';
import { useAuth } from '@/auth/AuthContext';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { shouldShowCachedHistoryNotice } from '@/session/sessionEmptyState';
import { onFileBrowserWatchEvent } from '@/device-link/fileBrowserWatch';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { buildMobileRemoteFileAttachment } from '@/session/attachments';
import {
  queueComposerAnnotationSubmission,
  queueComposerAttachment,
} from '@/session/composerAttachmentInbox';
import { mergePathIntoComposerDraftAfterSyncLoad, shareMimeForFileName } from '@/session/fileBrowserActions';
import { exportRemoteFileToUrl } from '@/session/fileBrowserExport';
import { FileTransferBusyNotice } from '@/session/FileTransferBusyNotice';
import {
  getCachedListingSync,
  loadAllFilesIndex,
  readCachedListing,
  storeCachedListing,
  useDocSnippet,
} from '@/session/fileBrowserCache';
import {
  buildFileBrowserGridItems,
  buildWorkdirPathLevels,
  fileThumbKind,
  normalizeRemoteOpDirEntries,
  parentRelPath,
  summarizeFileBrowserGrid,
  type FileBrowserGridItem,
  type FileBrowserNameMatch,
  type FileBrowserSortMode,
  type FileBrowserViewMode,
} from '@/session/fileBrowserGrid';
import {
  readFileBrowserPrefs,
  readFileBrowserPrefsSync,
  saveFileBrowserPrefs,
} from '@/session/fileBrowserPrefs';
import {
  buildFileBrowserGalleryImages,
  remoteFileMediaUrl,
} from '@/session/fileBrowserGallery';
import { useFileBrowserMedia } from '@/session/useFileBrowserMedia';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useFileThumbnail } from '@/session/fileThumbnails';
import {
  ImageLightbox,
  type ImageLightboxAction,
  type ImageLightboxAnnotationConfig,
} from '@/session/ImageLightbox';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { isDesktopLocalMediaUrl, type MobileRemoteMediaPresignResult } from '@/session/remoteMedia';
import { imageMimeFromUrl } from '@/session/remoteMediaDiskCache';
import { downloadRemoteMediaShareTemp } from '@/session/remoteMediaDiskCacheExpo';
import { nativeFileSave } from '@/session/nativeFileSave';
import { saveMediaUrlToPhone } from '@/session/saveFileToPhone';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { FileBrowserSearchMatch, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore, useRemoteSessions } from '@/session/remoteSessionStore';
import { CindyMakeSessionGate } from '@/session/CindyMakeSessionGate';
import { lacksInlinePreview } from '@/session/pdfSystemOpen';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import {
  filterFileNameMatchesFromIndex,
  precomputeFileNameSearchIndex,
} from '@cindy/maker-shared/file-browser-grid';
import type { RemoteSession } from '@/session/types';
import { fontWeight, lineHeight, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { docThumbSnippetType, iconSize, iconStroke, radius, spacing, typeScale } from '@/theme/tokens';

const GRID_COLUMNS = 3;
const NOTICE_DISMISS_MS = 2500;
const REVALIDATE_MIN_INTERVAL_MS = 10_000;
const SEARCH_FILES_CAP = 20000;

async function resolveLatestLightboxImage(
  resolveFileMedia: ReturnType<typeof useFileBrowserMedia>,
  media: MobileMessageGalleryImage['payload']['media'],
  displayUri: string,
  mimeType?: string,
  signal?: AbortSignal,
) {
  if (!isDesktopLocalMediaUrl(media.url)) {
    return {
      url: displayUri,
      mime: mimeType ?? imageMimeFromUrl(displayUri) ?? 'image/jpeg',
    };
  }
  const resolved = await resolveFileMedia(media, { latest: true, ...(signal ? { signal } : {}) });
  const url = resolved.url;
  const mime = resolved.mimeType || mimeType || imageMimeFromUrl(url) || 'image/jpeg';
  return { url, mime };
}

export default function RemoteFileBrowserScreen() {
  const { sessionId, deviceId } = useLocalSearchParams<{ sessionId: string; deviceId?: string }>();
  return (
    <CindyMakeSessionGate sessionId={String(sessionId ?? '')} deviceId={readRouteString(deviceId) ?? undefined}>
      <RemoteFileBrowserContent />
    </CindyMakeSessionGate>
  );
}

function RemoteFileBrowserContent() {
  const screenFocused = useIsFocused();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const params = useLocalSearchParams<{
    sessionId: string;
    deviceId?: string;
    deviceName?: string;
    relPath?: string;
  }>();
  const sessionId = String(params.sessionId ?? '');
  const routeDeviceId = readRouteString(params.deviceId);
  const deviceId = routeDeviceId ?? remoteSessionStore.getSessionDeviceId(sessionId) ?? '';
  const deviceName = deviceDisplayName(deviceId, readRouteString(params.deviceName));
  const relPath = readRouteString(params.relPath) ?? '';
  const router = useRouter();
  const guardedPush = useGuardedPush();
  const systemBack = useSystemNavigationBack();
  const nativeHeader = usesNativeStackHeader() && !systemBack;
  const fileWindow = useAdaptiveWindow();
  const screenWidth = fileWindow.width - fileWindow.insets.left - fileWindow.insets.right;
  const auth = useAuth();
  const { connectionEpoch, connectionIssue, getPresenceAvailability, openLink, status, subscribe, unsubscribe } = useDeviceLink(deviceId);
  const localNetworkStatus = useLocalNetworkStatus();
  const maker = useMobileMakerTransport(deviceId);
  const sessions = useRemoteSessions();
  const knownSession = useMemo(
    () => sessions.find((item) => item.id === sessionId) ?? null,
    [sessionId, sessions],
  );
  const [session, setSession] = useState<RemoteSession | null>(knownSession);
  const workdir = session?.workingDir ?? '';
  const directoryConfirmationKey = JSON.stringify([auth.accountGeneration, maker.fileBrowser.cacheScope, deviceId, workdir, relPath]);

  const [items, setItems] = useState<FileBrowserGridItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unresponsiveDevices = useUnresponsiveDevices();
  const deviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  const showCachedHistoryNotice = localNetworkStatus !== 'unavailable'
    && shouldShowCachedHistoryNotice(status, getPresenceAvailability(deviceId));
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<FileBrowserViewMode>(() => readFileBrowserPrefsSync(workdir).view);
  const [sortMode, setSortMode] = useState<FileBrowserSortMode>(() => readFileBrowserPrefsSync(workdir).sort);
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [contextItem, setContextItem] = useState<FileBrowserGridItem | null>(null);

  const [lightbox, setLightbox] = useState<{
    images: readonly MobileMessageGalleryImage[];
    initialUrl: string;
  } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<'name' | 'content'>('name');
  const [query, setQuery] = useState('');
  const [fileIndex, setFileIndex] = useState<Awaited<ReturnType<typeof loadAllFilesIndex>> | null>(null);
  const [nameSearchFailed, setNameSearchFailed] = useState(false);
  const [contentSearch, setContentSearch] = useState<{
    key: string;
    result: Awaited<ReturnType<MobileMakerTransport['fileBrowser']['searchCollect']>> | null;
  } | null>(null);
  const searchQuery = query.trim();
  const contentKey = JSON.stringify([auth.accountGeneration, deviceId, workdir, searchQuery]);
  const currentContent = contentSearch?.key === contentKey ? contentSearch : null;
  const contentResult = currentContent?.result;
  const contentMatches = contentResult?.matches ?? [];
  const contentSummary = contentResult
    ? t('files.browser.contentSummary', { matches: contentResult.totalMatches, files: contentResult.totalFiles })
      + (contentResult.truncated ? t('files.browser.contentSummaryTruncated') : '')
    : null;
  const searchReady = Boolean(deviceId && workdir) && status === 'online' && localNetworkStatus !== 'unavailable'
    && !showCachedHistoryNotice && !deviceUnresponsive;
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetry, setSearchRetry] = useState(0);
  const visibleDirectoryError = resolveVisibleConnectionError(error, deviceUnresponsive);
  const visibleSearchError = searchOpen && searchReady
    ? resolveVisibleConnectionError(searchError, deviceUnresponsive)
    : null;
  const bannerError = visibleDirectoryError ?? visibleSearchError;
  const showConnectionBanner = useShowConnectionBanner(status, bannerError, connectionIssue, deviceUnresponsive);

  const loadSeqRef = useRef(0);
  const lastLoadStartedAtRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const confirmedListingKeyRef = useRef<string | null>(null);
  const rawEntriesRef = useRef<ReturnType<typeof normalizeRemoteOpDirEntries>>([]);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sortModeRef = useRef(sortMode);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), NOTICE_DISMISS_MS);
  }, []);

  const [lightboxCopied, setLightboxCopied] = useState(false);
  const lightboxCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showLightboxCopied = useCallback(() => {
    setLightboxCopied(true);
    AccessibilityInfo.announceForAccessibility(t('files.browser.copiedPath'));
    if (lightboxCopiedTimerRef.current) clearTimeout(lightboxCopiedTimerRef.current);
    lightboxCopiedTimerRef.current = setTimeout(() => setLightboxCopied(false), NOTICE_DISMISS_MS);
  }, [t]);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    if (lightboxCopiedTimerRef.current) clearTimeout(lightboxCopiedTimerRef.current);
  }, []);

  const unmountedRef = useRef(false);
  useEffect(() => () => {
    unmountedRef.current = true;
  }, []);

  const [sessionRetry, setSessionRetry] = useState(0);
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
  }, [deviceId, deviceUnresponsive, knownSession, maker, openLink, router, sessionId, sessionRetry]);

  useEffect(() => {
    if (!workdir) return undefined;
    let cancelled = false;
    void readFileBrowserPrefs(workdir).then((prefs) => {
      if (cancelled) return;
      setViewMode(prefs.view);
      setSortMode(prefs.sort);
    });
    return () => {
      cancelled = true;
    };
  }, [workdir]);

  const loadDirectory = useCallback(async (opts?: { refreshing?: boolean }) => {
    if (!deviceId || !workdir) return;
    const seq = ++loadSeqRef.current;
    lastLoadStartedAtRef.current = Date.now();
    const loadedBefore = hasLoadedRef.current || rawEntriesRef.current.length > 0;
    if (opts?.refreshing) setRefreshing(true);
    else if (!loadedBefore) setLoading(true);
    setError(null);
    try {
      const raw = await withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.fileBrowser.listDir(workdir, relPath);
      });
      if (seq !== loadSeqRef.current) return;
      hasLoadedRef.current = true;
      confirmedListingKeyRef.current = directoryConfirmationKey;
      rawEntriesRef.current = normalizeRemoteOpDirEntries(raw);
      storeCachedListing(maker.fileBrowser.cacheScope, workdir, relPath, rawEntriesRef.current);
      setItems(buildFileBrowserGridItems(rawEntriesRef.current, sortModeRef.current, Date.now()));
      setLastSyncedAt(Date.now());
    } catch (err) {
      if (seq === loadSeqRef.current) {
        confirmedListingKeyRef.current = null;
        setError(formatRemoteError(err));
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [deviceId, directoryConfirmationKey, maker, openLink, relPath, workdir]);

  useEffect(() => {
    sortModeRef.current = sortMode;
    setItems(buildFileBrowserGridItems(rawEntriesRef.current, sortMode, Date.now()));
  }, [i18nInstance.language, sortMode]);

  const prevDeviceUnresponsiveRef = useRef(deviceUnresponsive);
  useEffect(() => {
    const was = prevDeviceUnresponsiveRef.current;
    prevDeviceUnresponsiveRef.current = deviceUnresponsive;
    if (!was || deviceUnresponsive) return;
    void loadDirectory({ refreshing: true });
  }, [deviceUnresponsive, loadDirectory]);

  useEffect(() => {
    if (!workdir) return undefined;
    hasLoadedRef.current = false;
    let cancelled = false;
    const memoryCached = getCachedListingSync(maker.fileBrowser.cacheScope, workdir, relPath);
    if (memoryCached) {
      rawEntriesRef.current = memoryCached;
      setItems(buildFileBrowserGridItems(memoryCached, sortModeRef.current, Date.now()));
    } else {
      void readCachedListing(maker.fileBrowser.cacheScope, workdir, relPath).then((persisted) => {
        if (cancelled || !persisted || rawEntriesRef.current.length > 0) return;
        rawEntriesRef.current = persisted;
        setItems(buildFileBrowserGridItems(persisted, sortModeRef.current, Date.now()));
      });
    }
    void loadDirectory();
    return () => {
      cancelled = true;
    };
  }, [loadDirectory, relPath, workdir]);

  const absolutePathOf = useCallback((itemRelPath: string) => {
    if (!workdir) return itemRelPath;
    const sep = workdir.includes('\\') ? '\\' : '/';
    if (!itemRelPath) return workdir;
    const tail = sep === '\\' ? itemRelPath.replace(/\//g, '\\') : itemRelPath;
    return `${workdir}${workdir.endsWith(sep) ? '' : sep}${tail}`;
  }, [workdir]);

  const openDirectory = useCallback((target: string) => {
    guardedPush({
      pathname: '/files/[sessionId]',
      params: { sessionId, deviceId, deviceName, relPath: target },
    });
  }, [deviceId, deviceName, guardedPush, sessionId]);

  const openPreview = useCallback((target: string, line?: number) => {
    guardedPush({
      pathname: '/files/preview/[sessionId]',
      params: {
        sessionId,
        deviceId,
        deviceName,
        relPath: target,
        sort: sortMode,
        ...(line ? { line: String(line) } : {}),
      },
    });
  }, [deviceId, deviceName, guardedPush, sessionId, sortMode]);

  const presignGet = useCallback(async (ossKey: string) => {
    return auth.apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'POST',
      body: { key: ossKey },
    });
  }, [auth]);

  const deleteOssObject = useCallback((ossKey: string) => {
    void auth.apiFetch('/api/device-link/media', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey), method: 'DELETE', body: { key: ossKey },
    }).catch(() => undefined);
  }, [auth]);

  const resolveFileMedia = useFileBrowserMedia({
    fetchRemoteMedia: maker.fetchRemoteMedia,
    presignGet,
    deleteOssObject,
    openLink: () => openLink(deviceId),
  }, maker.fileBrowser.cacheScope);

  const galleryImages = useMemo(
    () => buildFileBrowserGalleryImages(items, absolutePathOf),
    [absolutePathOf, items],
  );

  const openImageLightbox = useCallback((item: FileBrowserGridItem, gallery = galleryImages) => {
    const url = remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs);
    const images = gallery.some((image) => image.url === url)
      ? gallery
      : buildFileBrowserGalleryImages([item], absolutePathOf);
    if (images.length === 0) return;
    setLightbox({ images, initialUrl: url });
  }, [absolutePathOf, galleryImages]);

  const shareLightboxImage = useStableCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType?: string,
  ) => {
    try {
      const { url, mime } = await resolveLatestLightboxImage(resolveFileMedia, media, displayUri, mimeType);
      const localUri = await downloadRemoteMediaShareTemp(url, mime, media.title);
      if (!localUri) throw new Error('failed to obtain local image file');
      if (unmountedRef.current) return;
      const sharing = await import('expo-sharing');
      if (unmountedRef.current) return;
      await sharing.shareAsync(localUri, { mimeType: mime });
    } catch {
      showNotice(t('files.browser.shareFailed'));
    }
  });
  const saveAvailable = !!nativeFileSave();
  const saveLightboxImage = useStableCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType: string | undefined,
    signal: AbortSignal,
  ) => {
    const { url, mime } = await resolveLatestLightboxImage(resolveFileMedia, media, displayUri, mimeType, signal);
    if (signal.aborted) return;
    await saveMediaUrlToPhone(url, mime, media.title || 'image', signal);
  });

  const openItem = useCallback((item: FileBrowserGridItem) => {
    if (item.kind === 'dir') {
      openDirectory(item.relPath);
      return;
    }
    if (item.thumb === 'image') {
      openImageLightbox(item);
      return;
    }
    openPreview(item.relPath);
  }, [openDirectory, openImageLightbox, openPreview]);


  const openSearchResult = useCallback((match: FileBrowserNameMatch) => {
    if (fileThumbKind(match.name) !== 'image') {
      openPreview(match.relPath);
      return;
    }
    void (async () => {
      let mtimeMs = Date.now();
      let sizeBytes = 0;
      let gallery: MobileMessageGalleryImage[] | undefined;
      try {
        const raw = await withTransientRemoteRetry(async () => {
          await openLink(deviceId);
          return maker.fileBrowser.listDir(workdir, parentRelPath(match.relPath) ?? '');
        });
        const entries = normalizeRemoteOpDirEntries(raw);
        gallery = buildFileBrowserGalleryImages(buildFileBrowserGridItems(entries, sortMode, Date.now()), absolutePathOf);
        const entry = entries.find((item) => item.relPath === match.relPath);
        if (entry) {
          mtimeMs = entry.mtimeMs;
          sizeBytes = entry.size;
        }
      } catch {
      }
      openImageLightbox({
        key: `file:${match.relPath}`,
        name: match.name,
        relPath: match.relPath,
        kind: 'file',
        thumb: 'image',
        metaLabel: '',
        sizeBytes,
        mtimeMs,
      }, gallery);
    })();
  }, [absolutePathOf, deviceId, maker, openImageLightbox, openLink, openPreview, sortMode, workdir]);

  const copyItemPath = useCallback(async (item: FileBrowserGridItem) => {
    await Clipboard.setStringAsync(absolutePathOf(item.relPath));
    setContextItem(null);
    showNotice(t('files.browser.copiedPath'));
  }, [absolutePathOf, showNotice, t]);

  const sendToSessionScopeRef = useRef({ sessionId, deviceId, focused: screenFocused, seq: 0 });
  sendToSessionScopeRef.current.sessionId = sessionId;
  sendToSessionScopeRef.current.deviceId = deviceId;
  sendToSessionScopeRef.current.focused = screenFocused;
  useFocusEffect(useCallback(() => () => {
    sendToSessionScopeRef.current.focused = false;
    sendToSessionScopeRef.current.seq += 1;
  }, []));

  const sendItemToSession = useCallback((item: FileBrowserGridItem) => {
    setContextItem(null);
    if (item.kind === 'file' && item.thumb === 'image') {
      const attachment = buildMobileRemoteFileAttachment(absolutePathOf(item.relPath), {
        size: item.sizeBytes,
      });
      if (attachment) {
        queueComposerAttachment(sessionId, attachment);
        router.navigate({
          pathname: '/sessions/[sessionId]',
          params: {
            sessionId,
            deviceId,
            focusComposerRequestKey: String(Date.now()),
          },
        });
        return;
      }
    }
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
      item.kind,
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
  }, [absolutePathOf, deviceId, router, sessionId]);

  const exportRunRef = useRef<{ cancelled: boolean; abort: AbortController } | null>(null);
  const [exporting, setExporting] = useState(false);
  const stopExportRun = useCallback(() => {
    const run = exportRunRef.current;
    if (!run) return;
    run.cancelled = true;
    run.abort.abort();
    exportRunRef.current = null;
  }, []);
  const cancelExport = useCallback(() => {
    stopExportRun();
    setExporting(false);
  }, [stopExportRun]);
  useFocusEffect(useCallback(() => cancelExport, [cancelExport]));

  const shareItem = useCallback((item: FileBrowserGridItem) => {
    setContextItem(null);
    if (item.kind !== 'file') return;
    stopExportRun();
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    setExporting(true);
    void (async () => {
      try {
        let url: string;
        let mime: string;
        if (item.thumb === 'image') {
          const resolved = await resolveFileMedia(
            {
              kind: 'image',
              url: remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs),
              previewable: false,
            },
            { signal: run.abort.signal, latest: true },
          );
          url = resolved.url;
          mime = resolved.mimeType;
        } else {
          url = await exportRemoteFileToUrl(
            {
              maker,
              deviceId,
              openLink,
              presignGet,
              deleteOssObject,
              latest: true,
              isCancelled: () => unmountedRef.current || run.cancelled,
            },
            workdir,
            item.relPath,
            item.mtimeMs,
          );
          mime = shareMimeForFileName(item.name);
        }
        const localUri = await downloadRemoteMediaShareTemp(url, mime, item.name, run.abort.signal);
        if (run.cancelled) return;
        if (!localUri) throw new Error(t('files.browser.downloadFailed'));
        const sharing = await import('expo-sharing');
        if (run.cancelled) return;
        await sharing.shareAsync(localUri, { mimeType: mime });
      } catch (err) {
        if (!run.cancelled) showNotice(formatRemoteError(err));
      } finally {
        if (exportRunRef.current === run) {
          exportRunRef.current = null;
          setExporting(false);
        }
      }
    })();
  }, [absolutePathOf, deleteOssObject, deviceId, maker, openLink, presignGet, resolveFileMedia, showNotice, stopExportRun, t, workdir]);

  const saveItem = useCallback((item: FileBrowserGridItem) => {
    setContextItem(null);
    if (item.kind !== 'file' || !nativeFileSave()) return;
    stopExportRun();
    const run = { cancelled: false, abort: new AbortController() };
    exportRunRef.current = run;
    setExporting(true);
    const owner = getMobileAuthOwner();
    const checkOwner = () => {
      if (owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('FILE_SAVE_CANCELLED');
    };
    void (async () => {
      try {
        checkOwner();
        let url: string;
        let mime: string;
        if (item.thumb === 'image') {
          const resolved = await resolveFileMedia(
            {
              kind: 'image',
              url: remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs),
              previewable: false,
            },
            { signal: run.abort.signal, latest: true },
          );
          url = resolved.url;
          mime = resolved.mimeType;
        } else {
          url = await exportRemoteFileToUrl(
            {
              maker,
              deviceId,
              openLink,
              presignGet,
              deleteOssObject,
              latest: true,
              isCancelled: () => unmountedRef.current || run.cancelled,
            },
            workdir,
            item.relPath,
            item.mtimeMs,
          );
          mime = shareMimeForFileName(item.name);
        }
        if (run.cancelled) return;
        checkOwner();
        await saveMediaUrlToPhone(url, mime, item.name, run.abort.signal);
      } catch (err) {
        if (!run.cancelled && !(err instanceof Error && err.message === 'FILE_SAVE_CANCELLED')) {
          const message = err instanceof Error && err.message === 'FILE_DOWNLOAD_FAILED'
            ? t('files.browser.downloadFailed')
            : t('files.browser.saveFailed');
          showNotice(message);
        }
      } finally {
        if (exportRunRef.current === run) {
          exportRunRef.current = null;
          setExporting(false);
        }
      }
    })();
  }, [absolutePathOf, deleteOssObject, deviceId, maker, openLink, presignGet, resolveFileMedia, showNotice, stopExportRun, t, workdir]);

  const lightboxActions = useMemo((): readonly ImageLightboxAction[] => [
    {
      key: 'copyPath',
      label: lightboxCopied ? t('files.browser.copiedPath') : t('files.browser.copyPath'),
      icon: lightboxCopied ? Check : Copy,
      onPress: (image) => {
        const rel = relPathFromGalleryKey(image.key);
        if (!rel) return;
        void Clipboard.setStringAsync(absolutePathOf(rel));
        showLightboxCopied();
      },
    },
    {
      key: 'sendToSession',
      label: t('files.browser.sendToSession'),
      icon: MessageSquarePlus,
      onPress: (image) => {
        const rel = relPathFromGalleryKey(image.key);
        if (!rel) return;
        setLightbox(null);
        sendItemToSession({
          key: image.key,
          name: image.title,
          relPath: rel,
          kind: 'file',
          thumb: fileThumbKind(image.title),
          metaLabel: '',
          sizeBytes: 0,
          mtimeMs: 0,
        });
      },
    },
  ], [absolutePathOf, lightboxCopied, sendItemToSession, showLightboxCopied, t]);

  const lightboxAnnotation = useMemo((): ImageLightboxAnnotationConfig => ({
    submitLabel: t('files.browser.sendToSession'),
    onSubmit: async (image, displayUri, strokes, context) => {
      const mime = context.mimeType ?? imageMimeFromUrl(displayUri) ?? 'image/jpeg';
      const copy = await downloadRemoteMediaShareTemp(displayUri, mime, image.title);
      if (!copy) {
        showNotice(t('files.browser.downloadFailed'));
        throw new Error('ANNOTATION_SOURCE_UNAVAILABLE');
      }
      queueComposerAnnotationSubmission(sessionId, {
        displayUri: copy,
        strokes,
        mimeType: context.mimeType,
        ...(context.naturalWidth && context.naturalHeight
          ? { naturalWidth: context.naturalWidth, naturalHeight: context.naturalHeight }
          : {}),
      });
      setLightbox(null);
      router.navigate({
        pathname: '/sessions/[sessionId]',
        params: {
          sessionId,
          deviceId,
          focusComposerRequestKey: String(Date.now()),
        },
      });
    },
  }), [deviceId, router, sessionId, showNotice, t]);

  const copyCurrentDirPath = useCallback(() => {
    setTitleMenuOpen(false);
    void Clipboard.setStringAsync(absolutePathOf(relPath));
    showNotice(t('files.browser.copiedPath'));
  }, [absolutePathOf, relPath, showNotice, t]);

  const sendCurrentDirToSession = useCallback(() => {
    setTitleMenuOpen(false);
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
      relPath,
      'dir',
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
  }, [deviceId, relPath, router, sessionId]);

  const setViewModePersist = useCallback((view: FileBrowserViewMode) => {
    setViewMode(view);
    setTitleMenuOpen(false);
    if (workdir) saveFileBrowserPrefs(workdir, { view, sort: sortModeRef.current });
  }, [workdir]);

  const setSortModePersist = useCallback((sort: FileBrowserSortMode) => {
    setSortMode(sort);
    setTitleMenuOpen(false);
    if (workdir) saveFileBrowserPrefs(workdir, { view: viewMode, sort });
  }, [viewMode, workdir]);

  const hasFileIndex = fileIndex !== null;
  const partialIndexSize = fileIndex?.truncated ? fileIndex.files.length.toLocaleString(i18nInstance.language) : null;

  const hasFileIndexRef = useRef(hasFileIndex);
  hasFileIndexRef.current = hasFileIndex;
  useFocusEffect(useCallback(() => {
    if (!searchOpen || searchMode !== 'name' || !searchReady) return;
    let cancelled = false;
    const silent = hasFileIndexRef.current;
    if (!silent) setNameSearchFailed(false);
    setSearchError(null);
    void withTransientRemoteRetry(async () => {
      if (cancelled) return null;
      await openLink(deviceId);
      return cancelled ? null : loadAllFilesIndex(maker, workdir, SEARCH_FILES_CAP);
    }).then((index) => {
      if (!cancelled && index) setFileIndex(index);
    }).catch((err) => {
      if (cancelled || silent) return;
      setNameSearchFailed(true);
      setSearchError(formatRemoteError(err));
    });
    return () => { cancelled = true; };
  }, [connectionEpoch, deviceId, lastSyncedAt, maker, openLink, searchMode, searchOpen, searchReady, searchRetry, workdir]));

  const nameSearchIndex = useMemo(
    () => (fileIndex ? precomputeFileNameSearchIndex(fileIndex.files) : null),
    [fileIndex],
  );
  const searchMatches = useMemo(
    () => (searchOpen && searchMode === 'name' && nameSearchIndex ? filterFileNameMatchesFromIndex(nameSearchIndex, query) : []),
    [nameSearchIndex, query, searchMode, searchOpen],
  );

  useFocusEffect(useCallback(() => {
    if (!searchOpen || searchMode !== 'content' || !searchReady || searchQuery.length < 2) return;
    let cancelled = false;
    setSearchError(null);
    setContentSearch((previous) => previous?.key === contentKey && previous.result ? previous : null);
    const timer = setTimeout(() => {
      void withTransientRemoteRetry(async () => {
        if (cancelled) return null;
        await openLink(deviceId);
        return cancelled ? null : maker.fileBrowser.searchCollect(workdir, searchQuery, { maxMatches: 200 });
      })
        .then((result) => {
          if (!cancelled && result) setContentSearch({ key: contentKey, result });
        })
        .catch((err) => {
          if (cancelled) return;
          setContentSearch((previous) => previous?.key === contentKey && previous.result ? previous : { key: contentKey, result: null });
          setSearchError(formatRemoteError(err));
        });
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connectionEpoch, contentKey, deviceId, maker, openLink, searchMode, searchOpen, searchQuery, searchReady, searchRetry, workdir]));

  const watchReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!deviceId || !workdir) return undefined;
      const owner = `files-watch:${sessionId}:${relPath}`;
      const topics = [fsWatchTopic(workdir), `session:${sessionId}`];
      void subscribe(owner, deviceId, topics).catch(() => undefined);
      if (
        (hasLoadedRef.current || rawEntriesRef.current.length > 0)
        && Date.now() - lastLoadStartedAtRef.current > REVALIDATE_MIN_INTERVAL_MS
      ) {
        void loadDirectory();
      }
      const off = onFileBrowserWatchEvent((event) => {
        if (event.workdir !== workdir) return;
        if (watchReloadTimerRef.current) clearTimeout(watchReloadTimerRef.current);
        watchReloadTimerRef.current = setTimeout(() => {
          void loadDirectory();
        }, 600);
      });
      return () => {
        off();
        if (watchReloadTimerRef.current) clearTimeout(watchReloadTimerRef.current);
        void unsubscribe(owner, deviceId, topics).catch(() => undefined);
      };
    }, [deviceId, loadDirectory, relPath, sessionId, subscribe, unsubscribe, workdir]),
  );

  const pathLevels = useMemo(
    () => (workdir ? buildWorkdirPathLevels(workdir, relPath) : []),
    [relPath, workdir],
  );
  const title = pathLevels.find((level) => level.current)?.label ?? t('files.browser.titleFallback');
  const emptyListingConfirmed = hasLoadedRef.current
    && confirmedListingKeyRef.current === directoryConfirmationKey
    && error === null && !loading;
  const directoryEmptyState = loading || emptyListingConfirmed
    ? <FileBrowserEmptyState loading={loading} hintStyle={styles.searchHint} />
    : undefined;
  const summary = items.length > 0 || emptyListingConfirmed ? summarizeFileBrowserGrid(items) : null;
  const isRoot = relPath === '';
  const noWorkdir = !!session && !workdir;
  const gridColumns = Math.min(6, Math.max(GRID_COLUMNS, Math.floor(screenWidth / 130)));

  const renderGridItem = useCallback(({ item }: { item: FileBrowserGridItem }) => (
    <GridCell
      screenFocused={screenFocused}
      item={item}
      maker={maker}
      onContext={setContextItem}
      onOpen={openItem}
      workdir={workdir}
    />
  ), [maker, openItem, workdir, screenFocused]);

  const syncing = localNetworkStatus !== 'unavailable' && !showConnectionBanner && !showCachedHistoryNotice && (loading || status === 'connecting');
  const { width: windowWidth } = useWindowDimensions();
  const titleButton = (
    <Pressable
      accessibilityLabel={t('files.browser.a11yTitleMenu')}
      accessibilityRole="button"
      onPress={() => setTitleMenuOpen(true)}
      style={({ pressed }) => [styles.titleGroup, nativeHeader && styles.titleGroupNative, pressed && styles.pressed]}
      testID="files.titleMenuButton"
    >
      <Text numberOfLines={1} style={[styles.title, nativeHeader && styles.titleNative]} testID="files.title">{title}</Text>
      <ChevronDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.medium} />
      <QuietSyncIndicator active={syncing} />
    </Pressable>
  );
  const nativeHeaderVisible = nativeHeader && !searchOpen;

  return (
    <SafeAreaView
      edges={nativeHeaderVisible ? simpleScreenSafeAreaEdges() : undefined}
      style={styles.safeArea}
      testID="files.screen"
    >
      {nativeHeader ? (
        <>
          <Stack.Screen
            options={{
              headerShown: nativeHeaderVisible,
              headerShadowVisible: false,
              headerBackVisible: false,
              headerStyle: { backgroundColor: colors.surface },
              headerTintColor: colors.textPrimary,
              headerTitle: () => (
                <View style={[styles.nativeTitleWrap, { maxWidth: navigationTitleMaxWidth(windowWidth) }]} testID="files.navRow">
                  {titleButton}
                </View>
              ),
            }}
          />
          {nativeHeaderVisible ? (
            <Stack.Toolbar placement="left">
              <Stack.Toolbar.Button icon="chevron.backward" accessibilityLabel={t('shared.back')} onPress={() => goBackGuarded(router)} />
            </Stack.Toolbar>
          ) : null}
          {nativeHeaderVisible ? (
            <Stack.Toolbar placement="right">
              <Stack.Toolbar.Button icon="magnifyingglass" accessibilityLabel={t('files.browser.a11ySearch')} onPress={() => setSearchOpen(true)} />
              <Stack.Toolbar.Button icon="ellipsis" accessibilityLabel={t('files.browser.a11yMore')} onPress={() => setTitleMenuOpen(true)} />
            </Stack.Toolbar>
          ) : null}
        </>
      ) : (
        <SystemNavigationBack label={t('shared.back')} onPress={() => goBackGuarded(router)} />
      )}
      {searchOpen ? (
        <SearchHeader
          loading={searchReady && (searchMode === 'content' ? searchQuery.length >= 2 && !currentContent : !hasFileIndex && !nameSearchFailed)}
          mode={searchMode}
          onCancel={() => {
            setSearchOpen(false);
            setQuery('');
            setContentSearch(null);
            setSearchError(null);
          }}
          onChangeMode={(mode) => {
            if (mode !== searchMode) setSearchError(null);
            setSearchMode(mode);
          }}
          onChangeQuery={(value) => {
            if (searchMode === 'content' && value.trim() !== searchQuery) setSearchError(null);
            setQuery(value);
          }}
          query={query}
          workdirLabel={pathLevels[pathLevels.length - 1]?.label ?? ''}
        />
      ) : nativeHeader ? null : (
        <View style={styles.navRow} testID="files.navRow">
          {!systemBack ? <ScreenBackButton
            onPress={() => goBackGuarded(router)}
            testID="files.backButton"
          /> : null}
          {titleButton}
          <Pressable
            accessibilityLabel={t('files.browser.a11ySearch')}
            accessibilityRole="button"
            onPress={() => setSearchOpen(true)}
            style={({ pressed }) => [styles.navActionBtn, pressed && styles.pressed]}
            testID="files.searchButton"
          >
            <Search color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </Pressable>
          <Pressable
            accessibilityLabel={t('files.browser.a11yMore')}
            accessibilityRole="button"
            onPress={() => setTitleMenuOpen(true)}
            style={({ pressed }) => [styles.navActionBtn, pressed && styles.pressed]}
            testID="files.moreButton"
          >
            <Ellipsis color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
      )}

      {!searchOpen ? (
        <View style={styles.sectionRow}>
          <Text numberOfLines={1} style={styles.sectionLabel}>
            {deviceName}{isRoot ? t('files.browser.workdirSuffix') : ''}
          </Text>
        </View>
      ) : null}

      {showConnectionBanner || showCachedHistoryNotice ? (
        <ConnectionBanner
          cachedOnly={showCachedHistoryNotice}
          density="compact"
          deviceUnresponsive={deviceUnresponsive}
          error={bannerError}
          issue={connectionIssue}
          lastSyncedAt={lastSyncedAt}
          loading={loading}
          onSync={() => {
            if (!workdir) {
              setError(null);
              setSessionRetry((attempt) => attempt + 1);
            } else if (!visibleDirectoryError && visibleSearchError) setSearchRetry((attempt) => attempt + 1);
            else void loadDirectory();
          }}
          status={status}
          variant="inline"
        />
      ) : null}
      <AgentNetRefusalBanner
        density="compact"
        suppressed={showConnectionBanner || showCachedHistoryNotice}
        variant="inline"
      />

      {searchOpen && searchMode === 'content' ? (
        <FlatList
          data={contentMatches}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(match, index) => `${match.relPath}:${match.lineNumber}:${index}`}
          ListEmptyComponent={searchReady || contentResult || searchQuery.length < 2 ? (
            <Text style={styles.searchHint} testID="files.contentSearchHint">
              {searchQuery.length < 2 ? t('files.browser.contentSearchMinChars')
                : contentResult ? t('files.browser.noContentMatch')
                : currentContent ? t('devices.resources.loadFailed')
                : t('files.browser.searchingContent')}
            </Text>
          ) : undefined}
          ListFooterComponent={
            (contentMatches.length > 0 && contentSummary ? (
              <Text style={styles.footerText}>{contentSummary}</Text>
            ) : null) ?? undefined
          }
          renderItem={({ item }) => (
            <ContentMatchRow
              match={item}
              onPress={() => openPreview(item.relPath, item.lineNumber)}
              query={query}
            />
          )}
          style={styles.list}
        />
      ) : searchOpen ? (
        <FlatList
          data={searchMatches}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(match) => match.relPath}
          ListHeaderComponent={partialIndexSize && searchMatches.length > 0 ? (
            <Text style={styles.searchHint}>{t('files.browser.partialNameSearch', { n: partialIndexSize })}</Text>
          ) : undefined}
          ListEmptyComponent={searchReady || hasFileIndex || !searchQuery ? (
            <Text style={styles.searchHint} testID="files.searchHint">
              {!searchQuery ? t('files.browser.nameSearchPrompt')
                : partialIndexSize ? t('files.browser.noPartialNameMatch', { n: partialIndexSize })
                : hasFileIndex ? t('files.browser.noNameMatch')
                : nameSearchFailed ? t('devices.resources.loadFailed')
                : t('files.browser.indexing')}
            </Text>
          ) : undefined}
          ListFooterComponent={
            (searchMatches.length > 0 ? (
              <Text style={styles.footerText}>{t('files.browser.nameResultSummary', { n: searchMatches.length })}</Text>
            ) : null) ?? undefined
          }
          renderItem={({ item }) => (
            <SearchResultRow match={item} onPress={() => openSearchResult(item)} />
          )}
          style={styles.list}
        />
      ) : noWorkdir ? (
        <Text style={styles.searchHint} testID="files.noWorkdir">
          {t('files.browser.noWorkdir')}
        </Text>
      ) : viewMode === 'grid' ? (
        <View style={styles.gridFrame}>
          <FileBrowserGridList
            contentContainerStyle={styles.gridContent}
            data={items}
            directoryKey={JSON.stringify([deviceId, sessionId, workdir, relPath])}
            ListEmptyComponent={directoryEmptyState}
            numColumns={gridColumns}
            refreshControl={
              <RefreshControl
                onRefresh={() => void loadDirectory({ refreshing: true })}
                refreshing={refreshing}
                tintColor={colors.textTertiary}
              />
            }
            renderItem={renderGridItem}
          />
        </View>
      ) : (
        <FlatList
          contentContainerStyle={styles.listContent}
          data={items}
          ItemSeparatorComponent={ListSeparator}
          key="list"
          keyExtractor={(item) => item.key}
          ListEmptyComponent={directoryEmptyState}
          refreshControl={
            <RefreshControl
              onRefresh={() => void loadDirectory({ refreshing: true })}
              refreshing={refreshing}
              tintColor={colors.textTertiary}
            />
          }
          renderItem={({ item }) => (
            <ListRow
              item={item}
              onLongPress={() => setContextItem(item)}
              onPress={() => openItem(item)}
            />
          )}
        />
      )}

      {!searchOpen || exporting ? (
        <View style={styles.footer}>
          {!searchOpen && summary !== null ? (
            <Text style={styles.footerStrong} testID="files.summary">{summary}</Text>
          ) : null}
          {exporting ? (
            <FileTransferBusyNotice
              label={t('files.browser.exporting')}
              onCancel={cancelExport}
              testID="files.exporting"
            />
          ) : (
            <Text style={styles.footerText}>
              {notice ?? (status === 'online' ? t('files.browser.footerOnline') : t('files.browser.footerConnecting'))}
            </Text>
          )}
        </View>
      ) : null}

      <TitleMenu
        levels={pathLevels}
        onClose={() => setTitleMenuOpen(false)}
        onCopyCurrentPath={copyCurrentDirPath}
        onJump={(target) => {
          setTitleMenuOpen(false);
          if (target !== relPath) openDirectory(target);
        }}
        onSendCurrentToSession={isRoot ? null : sendCurrentDirToSession}
        onSetSort={setSortModePersist}
        onSetView={setViewModePersist}
        open={titleMenuOpen}
        sortMode={sortMode}
        viewMode={viewMode}
      />

      <ContextMenu
        item={contextItem}
        onClose={() => setContextItem(null)}
        onCopyPath={(item) => void copyItemPath(item)}
        onPreview={(item) => {
          setContextItem(null);
          openItem(item);
        }}
        onSend={sendItemToSession}
        onShare={shareItem}
        onSave={saveAvailable ? saveItem : undefined}
      />

      {lightbox ? (
        <ImageLightbox
          annotation={lightboxAnnotation}
          extraActions={lightboxActions}
          images={lightbox.images}
          initialUrl={lightbox.initialUrl}
          onClose={() => setLightbox(null)}
          onResolveRemoteMedia={resolveFileMedia}
          onShareImage={shareLightboxImage}
          onSaveFile={saveAvailable ? saveLightboxImage : undefined}
          showFileHeader
        />
      ) : null}
    </SafeAreaView>
  );
}

const GridCell = memo(function GridCell({
  item,
  screenFocused,
  maker,
  onContext,
  onOpen,
  workdir,
}: {
  item: FileBrowserGridItem;
  screenFocused: boolean;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  onContext(item: FileBrowserGridItem): void;
  onOpen(item: FileBrowserGridItem): void;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityLabel={t(item.kind === 'dir' ? 'files.browser.a11yOpenFolder' : 'files.browser.a11yPreviewFile', { name: item.name })}
      onLongPress={() => onContext(item)}
      onPress={() => onOpen(item)}
      style={({ pressed }) => [styles.gridCell, pressed && styles.pressed]}
      testID={`files.cell.${sanitizeTestId(item.name)}`}
    >
      <View style={styles.thumbZone}>
        <FileThumb screenFocused={screenFocused} item={item} maker={maker} workdir={workdir} />
      </View>
      <Text numberOfLines={2} style={styles.cellName}>{item.name}</Text>
      <Text numberOfLines={1} style={styles.cellMeta}>{item.metaLabel}</Text>
    </Pressable>
  );
});

function FileThumb({
  item,
  screenFocused,
  maker,
  workdir,
}: {
  item: FileBrowserGridItem;
  screenFocused: boolean;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const thumbUri = useFileThumbnail(maker, workdir, item.relPath, item.mtimeMs, screenFocused && item.thumb === 'image');

  if (item.thumb === 'folder') {
    return <Folder color={colors.borderStrong} fill={colors.surfaceChip} size={iconSize.glyph} strokeWidth={iconStroke.thin} absoluteStrokeWidth />;
  }
  if (item.thumb === 'image' && thumbUri) {
    return <Image resizeMode="cover" source={{ uri: thumbUri }} style={styles.imageThumb} />;
  }
  if (item.thumb === 'doc') {
    return <RealDocThumb screenFocused={screenFocused} item={item} maker={maker} workdir={workdir} />;
  }
  if (item.thumb === 'image') {
    return <FileTypeTile name={item.name} />;
  }
  return <FileTypeTile name={item.name} />;
}

function RealDocThumb({
  item,
  screenFocused,
  maker,
  workdir,
}: {
  item: FileBrowserGridItem;
  screenFocused: boolean;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const snippet = useDocSnippet(maker, workdir, item.relPath, item.mtimeMs, item.sizeBytes, screenFocused);
  if (!snippet) {
    return <FileTypeTile name={item.name} />;
  }
  return (
    <View style={styles.docThumb}>
      <Text
        allowFontScaling={false}
        numberOfLines={14}
        style={styles.docSnippetText}
      >
        {snippet}
      </Text>
    </View>
  );
}

function ListSeparator() {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.listSepWrap}>
      <View style={styles.listSep} />
    </View>
  );
}

function ListRow({
  item,
  onLongPress,
  onPress,
}: {
  item: FileBrowserGridItem;
  onLongPress(): void;
  onPress(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const Icon = listIconFor(item);
  return (
    <Pressable
      accessibilityLabel={t(item.kind === 'dir' ? 'files.browser.a11yOpenFolder' : 'files.browser.a11yPreviewFile', { name: item.name })}
      onLongPress={onLongPress}
      onPress={onPress}
      style={({ pressed }) => [styles.listRow, pressed && styles.pressed]}
      testID={`files.row.${sanitizeTestId(item.name)}`}
    >
      <View style={styles.listIconWrap}>
        <Icon color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.listTextCol}>
        <Text numberOfLines={1} style={styles.listName}>{item.name}</Text>
        <Text numberOfLines={1} style={styles.cellMeta}>{item.metaLabel}</Text>
      </View>
      {item.kind === 'dir' ? (
        <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
      ) : null}
    </Pressable>
  );
}

function SearchHeader({
  loading,
  mode,
  onCancel,
  onChangeMode,
  onChangeQuery,
  query,
  workdirLabel,
}: {
  loading: boolean;
  mode: 'name' | 'content';
  onCancel(): void;
  onChangeMode(next: 'name' | 'content'): void;
  onChangeQuery(next: string): void;
  query: string;
  workdirLabel: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const modes = (['name', 'content'] as const).map((value) => {
    const label = t(value === 'name' ? 'files.browser.searchModeName' : 'files.browser.searchModeContent');
    return {
      value,
      label,
      accessibilityLabel: t('files.browser.searchModeA11y', { mode: label }),
      testID: `files.searchMode.${value}`,
    };
  });
  return (
    <View>
      <View style={styles.searchRow}>
        <View style={styles.searchField}>
          <Search color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <TextInput
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            onChangeText={onChangeQuery}
            placeholder={t('files.browser.searchPlaceholder')}
            placeholderTextColor={colors.textPlaceholder}
            style={styles.searchInput}
            testID="files.searchInput"
            value={query}
          />
          {query ? (
            <Pressable
              accessibilityLabel={t('files.browser.a11yClear')}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => onChangeQuery('')}
              style={({ pressed }) => [styles.searchClearButton, pressed && styles.pressed]}
            >
              <X color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          accessibilityLabel={t('files.browser.a11yCancelSearch')}
          accessibilityRole="button"
          onPress={onCancel}
          style={({ pressed }) => [styles.searchCancelButton, pressed && styles.pressed]}
          testID="files.searchCancel"
        >
          <Text style={styles.cancelText}>{t('files.browser.cancel')}</Text>
        </Pressable>
      </View>
      <View style={styles.searchModeRow}>
        <FileBrowserSegmentedControl
          accessibilityLabel={t('files.browser.searchPlaceholder')}
          onChange={onChangeMode}
          options={modes}
          testID="files.searchMode"
          value={mode}
        />
      </View>
      <Text style={styles.scopeHint}>
        {t('files.browser.searchScope', { workdir: workdirLabel })}{loading ? t('files.browser.searching') : ''}
      </Text>
    </View>
  );
}

function ContentMatchRow({
  match,
  onPress,
  query,
}: {
  match: FileBrowserSearchMatch;
  onPress(): void;
  query: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const name = match.relPath.split('/').filter(Boolean).pop() ?? match.relPath;
  const dirPath = match.relPath.slice(0, Math.max(0, match.relPath.length - name.length - 1));
  const line = match.lineText.trim();
  const hit = highlightSpan(line, query);
  return (
    <Pressable
      accessibilityLabel={t('files.browser.a11yPreviewNameLine', { name, line: match.lineNumber })}
      onPress={onPress}
      style={({ pressed }) => [styles.contentMatchRow, pressed && styles.pressed]}
      testID={`files.contentResult.${sanitizeTestId(name)}`}
    >
      <View style={styles.listIconWrap}>
        <FileTypeIcon name={name} color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.listTextCol}>
        <Text numberOfLines={1} style={styles.listName}>
          {name}
          <Text style={styles.contentMatchLineNo}> :{match.lineNumber}</Text>
        </Text>
        <Text numberOfLines={1} style={styles.contentMatchLineText}>
          {hit ? (
            <>
              {hit.before}
              <Text style={styles.contentMatchHit}>{hit.matched}</Text>
              {hit.after}
            </>
          ) : line}
        </Text>
        <Text numberOfLines={1} style={styles.cellMeta}>{dirPath || t('files.browser.rootDir')}</Text>
      </View>
    </Pressable>
  );
}

function highlightSpan(line: string, query: string): { before: string; matched: string; after: string } | null {
  const q = query.trim();
  if (!q) return null;
  const index = line.toLowerCase().indexOf(q.toLowerCase());
  if (index < 0) return null;
  const start = index > 28 ? index - 20 : 0;
  return {
    before: (start > 0 ? '…' : '') + line.slice(start, index),
    matched: line.slice(index, index + q.length),
    after: line.slice(index + q.length),
  };
}

function SearchResultRow({ match, onPress }: { match: FileBrowserNameMatch; onPress(): void }) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityLabel={t('files.browser.a11yPreviewName', { name: match.name })}
      onPress={onPress}
      style={({ pressed }) => [styles.resultRow, pressed && styles.pressed]}
      testID={`files.result.${sanitizeTestId(match.name)}`}
    >
      <View style={styles.miniThumb}>
        {[0.8, 0.9, 0.7, 0.85].map((w, i) => (
          <View key={i} style={[styles.miniThumbLine, { width: `${Math.round(w * 100)}%` }]} />
        ))}
      </View>
      <View style={styles.listTextCol}>
        <Text numberOfLines={1} style={styles.listName}>{match.name}</Text>
        <Text numberOfLines={1} style={styles.cellMeta}>{match.dirRelPath || t('files.browser.rootDir')}</Text>
      </View>
    </Pressable>
  );
}

function TitleMenu({
  levels,
  onClose,
  onCopyCurrentPath,
  onJump,
  onSendCurrentToSession,
  onSetSort,
  onSetView,
  open,
  sortMode,
  viewMode,
}: {
  levels: Array<{ label: string; relPath: string; current: boolean }>;
  onClose(): void;
  onCopyCurrentPath(): void;
  onJump(relPath: string): void;
  onSendCurrentToSession: (() => void) | null;
  onSetSort(sort: FileBrowserSortMode): void;
  onSetView(view: FileBrowserViewMode): void;
  open: boolean;
  sortMode: FileBrowserSortMode;
  viewMode: FileBrowserViewMode;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  const row = (
    key: string,
    label: string,
    checked: boolean,
    onPress: () => void,
    trailing?: React.ReactNode,
    dim?: boolean,
  ) => (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected: checked }}
      key={key}
      onPress={onPress}
      style={({ pressed }) => [styles.menuRow, pressed && styles.pressed]}
      testID={`files.menu.${sanitizeTestId(key)}`}
    >
      <View style={styles.menuCheckSlot}>
        {checked ? <Check color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.medium} /> : null}
      </View>
      <Text numberOfLines={1} style={[styles.menuLabel, dim && styles.menuLabelDim]}>{label}</Text>
      {trailing}
    </Pressable>
  );

  return (
    <Modal supportedOrientations={['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']} animationType="fade" onRequestClose={onClose} transparent visible={open}>
      <Pressable onPress={onClose} style={styles.overlay} testID="files.titleMenuOverlay">
        <ModalContentArea>
        <Pressable onPress={() => undefined} style={styles.titleMenuCard}>
          {levels.map((level, index) => (
            <View key={`level:${level.relPath}`}>
              {index > 0 ? <View style={styles.menuSep} /> : null}
              {row(
                `level.${level.label}`,
                level.label,
                level.current,
                () => onJump(level.relPath),
                <Folder color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />,
                !level.current,
              )}
            </View>
          ))}
          <View style={styles.menuGroupSep} />
          {row('view.grid', t('files.browser.viewGrid'), viewMode === 'grid', () => onSetView('grid'),
            <LayoutGrid color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
          <View style={styles.menuSep} />
          {row('view.list', t('files.browser.viewList'), viewMode === 'list', () => onSetView('list'),
            <ListIcon color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
          <View style={styles.menuGroupSep} />
          {row('sort.name', t('files.browser.sortName'), sortMode === 'name', () => onSetSort('name'),
            <ArrowDownAZ color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
          <View style={styles.menuSep} />
          {row('sort.mtime', t('files.browser.sortMtime'), sortMode === 'mtime', () => onSetSort('mtime'),
            <History color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
          <View style={styles.menuSep} />
          {row('sort.size', t('files.browser.sortSize'), sortMode === 'size', () => onSetSort('size'),
            <ArrowDownWideNarrow color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
          <View style={styles.menuGroupSep} />
          {onSendCurrentToSession
            ? row('folder.send', t('files.browser.sendToSession'), false, onSendCurrentToSession,
              <MessageSquarePlus color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)
            : null}
          {onSendCurrentToSession ? <View style={styles.menuSep} /> : null}
          {row('folder.copy', t('files.browser.copyPath'), false, onCopyCurrentPath,
            <Copy color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
        </Pressable>
        </ModalContentArea>
      </Pressable>
    </Modal>
  );
}

function ContextMenu({
  item,
  onClose,
  onCopyPath,
  onPreview,
  onSend,
  onShare,
  onSave,
}: {
  item: FileBrowserGridItem | null;
  onClose(): void;
  onCopyPath(item: FileBrowserGridItem): void;
  onPreview(item: FileBrowserGridItem): void;
  onSend(item: FileBrowserGridItem): void;
  onShare(item: FileBrowserGridItem): void;
  onSave?: (item: FileBrowserGridItem) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (!item) return null;
  const isFile = item.kind === 'file';

  const actions = [
    ...(isFile && !lacksInlinePreview(item.name, Platform.OS)
      ? [{ key: 'preview', label: t('files.browser.preview'), Icon: Eye, onPress: () => onPreview(item) }]
      : []),
    { key: 'send', label: t('files.browser.sendToSession'), Icon: MessageSquarePlus, onPress: () => onSend(item) },
    { key: 'copy', label: t('files.browser.copyPath'), Icon: Copy, onPress: () => onCopyPath(item) },
    ...(isFile ? [{ key: 'share', label: t('files.browser.exportShare'), Icon: ShareIcon, onPress: () => onShare(item) }] : []),
    ...(isFile && onSave ? [{ key: 'save', label: t('files.browser.saveToPhone'), Icon: Download, onPress: () => onSave(item) }] : []),
  ];

  return (
    <Modal supportedOrientations={['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']} animationType="fade" onRequestClose={onClose} transparent visible>
      <Pressable onPress={onClose} style={styles.overlayCenter} testID="files.contextMenuOverlay">
        <ModalContentArea>
        <View style={styles.liftedCard}>
          <View style={styles.liftedThumbZone}>
            {item.kind === 'dir' ? (
              <Folder color={colors.borderStrong} fill={colors.surfaceChip} size={iconSize.glyph} strokeWidth={iconStroke.thin} absoluteStrokeWidth />
            ) : (
              <FileTypeTile name={item.name} />
            )}
          </View>
          <Text numberOfLines={1} style={styles.listName}>{item.name}</Text>
          <Text numberOfLines={1} style={styles.cellMeta}>{item.metaLabel}</Text>
        </View>
        <View style={styles.contextMenuCard}>
          {actions.map((action, index) => (
            <View key={action.key}>
              {index > 0 ? <View style={styles.menuSep} /> : null}
              <Pressable
                accessibilityLabel={action.label}
                accessibilityRole="button"
                onPress={action.onPress}
                style={({ pressed }) => [styles.contextMenuRow, pressed && styles.pressed]}
                testID={`files.context.${action.key}`}
              >
                <Text style={styles.menuLabel}>{action.label}</Text>
                <action.Icon color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
              </Pressable>
            </View>
          ))}
        </View>
        </ModalContentArea>
      </Pressable>
    </Modal>
  );
}

function listIconFor(item: FileBrowserGridItem) {
  return item.kind === 'dir' ? Folder : pickFileIcon(item.name);
}

function sanitizeTestId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function relPathFromGalleryKey(key: string): string | null {
  return key.startsWith('file:') ? key.slice('file:'.length) : null;
}

function readRouteString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0) return value[0];
  return null;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.surface },
  pressed: mobileInteractionStyles.pressed,
  navRow: {
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 72,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  navActionBtn: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  nativeTitleWrap: {
    alignItems: 'center',
    flexDirection: 'row',
  },
  titleGroup: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'flex-start',
    minHeight: 44,
    minWidth: 0,
  },
  titleGroupNative: {
    flex: 0,
    flexShrink: 1,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.semibold,
    maxWidth: '72%',
  },
  titleNative: { maxWidth: '100%' },
  sectionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  sectionLabel: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  list: { flex: 1 },
  gridFrame: { flex: 1, marginHorizontal: spacing.lg - spacing.md / 2 },
  gridContent: { paddingBottom: spacing.xl },
  gridCell: { alignItems: 'center', gap: spacing.sm, marginHorizontal: spacing.md / 2, marginBottom: spacing.lg },
  thumbZone: { alignItems: 'center', height: 112, justifyContent: 'center', width: '100%' },
  docThumb: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: 2,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    height: 104,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    width: 80,
  },
  docSnippetText: {
    color: colors.textSecondary,
    fontFamily: monoFont,
    fontSize: docThumbSnippetType.fontSize,
    lineHeight: docThumbSnippetType.lineHeight,
  },
  imageThumb: {
    borderColor: colors.border,
    borderRadius: 2,
    borderWidth: StyleSheet.hairlineWidth,
    height: 104,
    width: '92%',
  },
  cellName: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    textAlign: 'center',
  },
  cellMeta: {
    color: colors.textTertiary,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    textAlign: 'center',
  },
  listContent: { paddingBottom: spacing.xl, paddingHorizontal: spacing.lg },
  listRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, minHeight: 54 },
  listIconWrap: { alignItems: 'center', justifyContent: 'center', width: 30 },
  listTextCol: { flex: 1, gap: 2, minWidth: 0 },
  listName: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  listSepWrap: { paddingLeft: 30 + spacing.md },
  listSep: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth },
  footer: {
    alignItems: 'center',
    gap: 2,
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  footerStrong: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold },
  footerText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    paddingVertical: spacing.sm,
    textAlign: 'center',
  },
  searchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  searchField: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingLeft: spacing.lg,
    paddingRight: spacing.xs,
  },
  searchInput: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.bodySmall,
    minWidth: 0,
    paddingVertical: spacing.sm,
  },
  searchClearButton: {
    alignItems: 'center',
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  searchCancelButton: { justifyContent: 'center', minHeight: 44 },
  cancelText: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  searchModeRow: {
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  scopeHint: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  contentMatchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 64,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  contentMatchLineNo: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  contentMatchLineText: {
    color: colors.textSecondary,
    fontFamily: monoFont,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  contentMatchHit: { color: colors.textPrimary, fontWeight: fontWeight.semibold },
  searchHint: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    padding: spacing.lg,
    textAlign: 'center',
  },
  resultRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.lg,
  },
  miniThumb: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: 2,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    height: 36,
    padding: spacing.xs,
    width: 28,
  },
  miniThumbLine: { backgroundColor: colors.border, height: 1.5 },
  overlay: { backgroundColor: colors.overlay, flex: 1 },
  overlayCenter: {
    alignItems: 'center',
    backgroundColor: colors.overlay,
    flex: 1,
    gap: spacing.md,
    justifyContent: 'center',
  },
  titleMenuCard: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    width: '100%',
    maxWidth: 360,
    overflow: 'hidden',
  },
  menuRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  menuCheckSlot: { alignItems: 'center', justifyContent: 'center', width: 16 },
  menuLabel: { color: colors.textPrimary, flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  menuLabelDim: { color: colors.textSecondary },
  menuSep: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth },
  menuGroupSep: { backgroundColor: colors.surfaceChip, height: 6 },
  liftedCard: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    width: 180,
  },
  liftedThumbZone: { alignItems: 'center', height: 112, justifyContent: 'center' },
  contextMenuCard: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    width: 230,
  },
  contextMenuRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    minHeight: 46,
    paddingHorizontal: spacing.md,
  },
});
