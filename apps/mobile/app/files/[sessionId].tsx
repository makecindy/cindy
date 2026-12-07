import { deviceDisplayName } from '@/device-link/deviceName';
import { FileTypeIcon, pickFileIcon } from '@/components/FileTypeIcon';
import { FileTypeTile } from '@/components/FileTypeTile';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
/**
 * 远程文件浏览(网格为主视图,对标 iOS Files)。
 *
 * 数据链路:被控端 `file-browser:remote-op` 聚合通道(与桌面 workdir-browse 同源),
 * workdir 相对路径语义,浏览范围收敛在会话工作目录内(被控端 workdir guard 决定)。
 * 目录下钻 = push 本路由新实例(relPath 参数),换取原生返回手势;文件点按 = push
 * Quick Look 预览路由。缩略图经 thumbnail op 懒加载(fileThumbnails 内存缓存)。
 */
import * as Clipboard from 'expo-clipboard';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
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
  Ellipsis,
  Eye,
  Folder,
  FolderPlus,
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
import { FileBrowserSegmentedControl } from '@/session/FileBrowserSegmentedControl';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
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
import { mergePathIntoComposerDraft, shareMimeForFileName } from '@/session/fileBrowserActions';
import { exportRemoteFileToUrl } from '@/session/fileBrowserExport';
import { FileTransferBusyNotice } from '@/session/FileTransferBusyNotice';
import { CreateFolderModal } from '@/session/CreateFolderModal';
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
  filterFileNameMatches,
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
  createFileBrowserMediaResolver,
  remoteFileMediaUrl,
} from '@/session/fileBrowserGallery';
import { useFileThumbnail } from '@/session/fileThumbnails';
import {
  ImageLightbox,
  type ImageLightboxAction,
  type ImageLightboxAnnotationConfig,
} from '@/session/ImageLightbox';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import type { MobileRemoteMediaPresignResult } from '@/session/remoteMedia';
import { imageMimeFromUrl } from '@/session/remoteMediaDiskCache';
import { downloadRemoteMediaShareTemp } from '@/session/remoteMediaDiskCacheExpo';
import type { FileBrowserSearchMatch, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore, useRemoteSessions } from '@/session/remoteSessionStore';
import { CindyMakeSessionGate } from '@/session/CindyMakeSessionGate';
import { lacksInlinePreview } from '@/session/pdfSystemOpen';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { RemoteSession } from '@/session/types';
import { fontWeight, lineHeight, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { docThumbSnippetType, iconSize, iconStroke, radius, spacing, typeScale } from '@/theme/tokens';

const GRID_COLUMNS = 3;
const NOTICE_DISMISS_MS = 2500;
const SEARCH_FILES_CAP = 20000;

export default function RemoteFileBrowserScreen() {
  const { sessionId, deviceId } = useLocalSearchParams<{ sessionId: string; deviceId?: string }>();
  return (
    <CindyMakeSessionGate sessionId={String(sessionId ?? '')} deviceId={readRouteString(deviceId) ?? undefined}>
      <RemoteFileBrowserContent />
    </CindyMakeSessionGate>
  );
}

function RemoteFileBrowserContent() {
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
  // iOS 普通窗口用系统导航栏(与设置、设备管理等简单页同一顶栏);Duo 侧栏窗口
  // 继续由 SystemNavigationBack 管返回,标题留在页内 navRow;Android 自绘 navRow。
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

  const [items, setItems] = useState<FileBrowserGridItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unresponsiveDevices = useUnresponsiveDevices();
  const deviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  const showConnectionBanner = useShowConnectionBanner(status, error, connectionIssue, deviceUnresponsive);
  const showCachedHistoryNotice = localNetworkStatus !== 'unavailable'
    && shouldShowCachedHistoryNotice(status, getPresenceAvailability(deviceId));
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<FileBrowserViewMode>(() => readFileBrowserPrefsSync(workdir).view);
  const [sortMode, setSortMode] = useState<FileBrowserSortMode>(() => readFileBrowserPrefsSync(workdir).sort);
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [createFolderDraft, setCreateFolderDraft] = useState('');
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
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

  const loadSeqRef = useRef(0);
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

  // 卸载标记:长按「导出/分享」的导出轮询最长 2 分钟,退出本屏后必须中止。
  const unmountedRef = useRef(false);
  useEffect(() => () => {
    unmountedRef.current = true;
  }, []);

  // 会话兜底拉取(直接经 deep link 进入时 store 里可能还没有)。
  // deviceUnresponsive 进依赖(review P1,同 preview 页):深链进入且无缓存
  // 会话时,首次 getSession 撞上熔断 open 会永久失败——本页不注册 reseed
  // handler,fs-watch 重订阅也不会主动发事件,恢复后必须自动重跑。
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
  }, [deviceId, deviceUnresponsive, knownSession, maker, openLink, router, sessionId]);

  // workdir 就绪后加载偏好(异步存储可能比同步内存新)。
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
    // 缓存命中时静默刷新(不出 spinner,不清列表),远端结果回来原位更新——
    // 规则 7:获取期间界面不变化,避免"每次进目录都白屏重读"。
    const hasCached = rawEntriesRef.current.length > 0;
    if (opts?.refreshing) setRefreshing(true);
    else if (!hasCached) setLoading(true);
    setError(null);
    try {
      const raw = await withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.fileBrowser.listDir(workdir, relPath);
      });
      if (seq !== loadSeqRef.current) return;
      rawEntriesRef.current = normalizeRemoteOpDirEntries(raw);
      storeCachedListing(maker.fileBrowser.cacheScope, workdir, relPath, rawEntriesRef.current);
      setItems(buildFileBrowserGridItems(rawEntriesRef.current, sortModeRef.current, Date.now()));
      setLastSyncedAt(Date.now());
    } catch (err) {
      if (seq === loadSeqRef.current) setError(formatRemoteError(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [deviceId, maker, openLink, relPath, workdir]);

  // 排序切换只做本地重排,不重新拉取;ref 让 loadDirectory 不依赖 sortMode。
  useEffect(() => {
    sortModeRef.current = sortMode;
    setItems(buildFileBrowserGridItems(rawEntriesRef.current, sortMode, Date.now()));
  }, [i18nInstance.language, sortMode]);

  // 熔断恢复:目录静默刷新(缓存保留不清列表,规则 7)。首次 listDir 撞上
  // 熔断快速失败、或 open 期间目录停更时,恢复不会有任何文件事件来救——
  // 只在 open→closed 翻转沿触发一次;workdir 尚未就绪时 loadDirectory 自身
  // no-op(session bootstrap 的恢复重跑会先把 workdir 补回来)。
  const prevDeviceUnresponsiveRef = useRef(deviceUnresponsive);
  useEffect(() => {
    const was = prevDeviceUnresponsiveRef.current;
    prevDeviceUnresponsiveRef.current = deviceUnresponsive;
    if (!was || deviceUnresponsive) return;
    void loadDirectory({ refreshing: true });
  }, [deviceUnresponsive, loadDirectory]);

  // 缓存优先:内存同步命中立即上屏;miss 再试 AsyncStorage 快照(跨启动);
  // 无论命中与否都发一次静默刷新拿最新。
  useEffect(() => {
    if (!workdir) return undefined;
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

  // —— 图片统一走聊天同款 ImageLightbox(目录内全部图片为一个图集)——
  const presignGet = useCallback(async (ossKey: string) => {
    return auth.apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
      baseUrl: deviceLinkMediaApiBaseUrl(ossKey),
      method: 'POST',
      body: { key: ossKey },
    });
  }, [auth]);

  const resolveFileMedia = useMemo(
    () => createFileBrowserMediaResolver({ fetchRemoteMedia: maker.fetchRemoteMedia, presignGet }),
    [maker, presignGet],
  );

  const galleryImages = useMemo(
    () => buildFileBrowserGalleryImages(items, absolutePathOf),
    [absolutePathOf, items],
  );

  const openImageLightbox = useCallback((item: FileBrowserGridItem) => {
    const url = remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs);
    const images = galleryImages.some((image) => image.url === url)
      ? galleryImages
      : buildFileBrowserGalleryImages([item], absolutePathOf);
    if (images.length === 0) return;
    setLightbox({ images, initialUrl: url });
  }, [absolutePathOf, galleryImages]);

  const shareLightboxImage = useCallback(async (
    _media: unknown,
    displayUri: string,
    mimeType?: string,
  ) => {
    try {
      const mime = mimeType ?? imageMimeFromUrl(displayUri) ?? 'image/jpeg';
      const localUri = displayUri.startsWith('file://')
        ? displayUri
        : await downloadRemoteMediaShareTemp(displayUri, mime);
      if (!localUri) throw new Error('failed to obtain local image file');
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(localUri, { mimeType: mime });
    } catch {
      showNotice(t('files.browser.shareFailed'));
    }
  }, [showNotice, t]);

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


  /** 文件名搜索命中:图片直开 lightbox(单图,无目录上下文),其余进预览。 */
  const openSearchResult = useCallback((match: FileBrowserNameMatch) => {
    if (fileThumbKind(match.name) !== 'image') {
      openPreview(match.relPath);
      return;
    }
    // 搜索结果没有 stat 信息,先列一拍父目录拿真实 mtime——媒体 URL 的
    // v=<mtime> 版本参数依赖它(全版本被控端兼容);拿不到时用当前时间兜底,
    // 宁可多导出一次也不复用同路径被覆写前的旧图。
    void (async () => {
      let mtimeMs = Date.now();
      let sizeBytes = 0;
      try {
        const raw = await withTransientRemoteRetry(async () => {
          await openLink(deviceId);
          return maker.fileBrowser.listDir(workdir, parentRelPath(match.relPath) ?? '');
        });
        const entry = normalizeRemoteOpDirEntries(raw).find((item) => item.relPath === match.relPath);
        if (entry) {
          mtimeMs = entry.mtimeMs;
          sizeBytes = entry.size;
        }
      } catch {
        // 兜底见上:Date.now() 版本参数强制走新鲜导出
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
      });
    })();
  }, [deviceId, maker, openImageLightbox, openLink, openPreview, workdir]);

  const copyItemPath = useCallback(async (item: FileBrowserGridItem) => {
    await Clipboard.setStringAsync(absolutePathOf(item.relPath));
    setContextItem(null);
    showNotice(t('files.browser.copiedPath'));
  }, [absolutePathOf, showNotice, t]);

  const sendItemToSession = useCallback((item: FileBrowserGridItem) => {
    setContextItem(null);
    // 图片以图片附件形式进 composer(agent 直接收图);其余文件仍以 @路径
    // 引用进草稿(agent 自己读文件,对代码/文档更合适)。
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
    const merged = mergePathIntoComposerDraft(sessionId, item.relPath, item.kind);
    router.navigate({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId,
        deviceId,
        draft: merged,
        focusComposerRequestKey: String(Date.now()),
      },
    });
  }, [absolutePathOf, deviceId, router, sessionId]);

  // 进行中的长按「导出/分享」:底栏一直显示到结束并带「取消」;取消或新的导出
  // 接替后,旧一次的结果(含失败)一律丢弃,不再弹分享单。cancelled 给导出轮询与
  // 结果检查用,abort 中止图片取件。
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
  // 离开本屏即取消(含点进下一层目录:Expo Router 把本屏留在栈中不卸载,只失焦);
  // 与点「取消」同一出口,一并复位底栏,回到本屏时不残留忙碌状态。
  useFocusEffect(useCallback(() => cancelExport, [cancelExport]));

  const shareItem = useCallback((item: FileBrowserGridItem) => {
    // 导出/分享 = 系统分享单一步到位(iOS 分享单自带「存储图像」,不再单设保存)。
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
          // 图片走媒体取件管线(与 lightbox 同源,命中它的解析缓存)。
          const resolved = await resolveFileMedia(
            {
              kind: 'image',
              url: remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs),
              previewable: false,
            },
            { signal: run.abort.signal },
          );
          url = resolved.url;
          mime = resolved.mimeType;
        } else {
          // 非图片同样一步到系统分享单(两段式导出,与预览页分享同链路),
          // 不再折跳预览页多一步操作。
          url = await exportRemoteFileToUrl(
            {
              maker,
              deviceId,
              openLink,
              presignGet,
              deleteOssObject: (key) => {
                void auth.apiFetch('/api/device-link/media', {
                  baseUrl: deviceLinkMediaApiBaseUrl(key), method: 'DELETE', body: { key },
                }).catch(() => undefined);
              },
              isCancelled: () => unmountedRef.current || run.cancelled,
            },
            workdir,
            item.relPath,
            item.mtimeMs,
          );
          mime = shareMimeForFileName(item.name);
        }
        // Consume late staging results even after cancellation; the helper
        // releases them without starting another copy or download.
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
  }, [absolutePathOf, auth, deviceId, maker, openLink, presignGet, resolveFileMedia, showNotice, stopExportRun, t, workdir]);

  /** lightbox 底部显式操作(与预览页底栏同构):复制路径 / 发送到会话。 */
  const lightboxActions = useMemo((): readonly ImageLightboxAction[] => [
    {
      key: 'copyPath',
      label: lightboxCopied ? t('files.browser.copiedPath') : t('files.browser.copyPath'),
      icon: lightboxCopied ? Check : Copy,
      onPress: (image) => {
        const rel = relPathFromGalleryKey(image.key);
        if (!rel) return;
        void Clipboard.setStringAsync(absolutePathOf(rel));
        // lightbox 盖住了页脚 notice:复制反馈就地显示在这个按钮上(同一句「已复制路径」),
        // 与长按菜单 / 标题菜单的复制路径保持同一提示。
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
          thumb: 'image',
          metaLabel: '',
          sizeBytes: 0,
          mtimeMs: 0,
        });
      },
    },
  ], [absolutePathOf, lightboxCopied, sendItemToSession, showLightboxCopied, t]);

  /**
   * lightbox 圈点标注(与聊天/托盘同一套画笔):提交只投递「图源 + 矢量笔迹」
   * 进会话信箱并导航回会话页,烧录 / 上传 / annotated 标由会话页的标注管线
   * 统一执行——文件浏览器页没有附件托盘,不在本页做任何重活。
   */
  const lightboxAnnotation = useMemo((): ImageLightboxAnnotationConfig => ({
    submitLabel: t('files.browser.sendToSession'),
    onSubmit: (_image, displayUri, strokes, context) => {
      queueComposerAnnotationSubmission(sessionId, {
        displayUri,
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
  }), [deviceId, router, sessionId, t]);

  /** 标题菜单里的当前目录操作(显式入口,不依赖长按)。 */
  const copyCurrentDirPath = useCallback(() => {
    setTitleMenuOpen(false);
    void Clipboard.setStringAsync(absolutePathOf(relPath));
    showNotice(t('files.browser.copiedPath'));
  }, [absolutePathOf, relPath, showNotice, t]);

  const sendCurrentDirToSession = useCallback(() => {
    setTitleMenuOpen(false);
    const merged = mergePathIntoComposerDraft(sessionId, relPath, 'dir');
    router.navigate({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId,
        deviceId,
        draft: merged,
        focusComposerRequestKey: String(Date.now()),
      },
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

  const openCreateFolder = useCallback(() => {
    setTitleMenuOpen(false);
    setCreateFolderDraft('');
    setCreateFolderError(null);
    setCreateFolderOpen(true);
  }, []);

  const closeCreateFolder = useCallback(() => {
    if (creatingFolder) return;
    setCreateFolderOpen(false);
    setCreateFolderError(null);
  }, [creatingFolder]);

  const createFolder = useCallback(async () => {
    const name = createFolderDraft.trim();
    if (!name) return;
    if (name === '.' || name === '..' || /[\\/]/.test(name)) {
      setCreateFolderError(t('files.browser.createFolderInvalidName'));
      return;
    }
    if (!deviceId || !workdir) return;
    setCreatingFolder(true);
    setCreateFolderError(null);
    try {
      const targetRelPath = relPath ? relPath + '/' + name : name;
      const result = await withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.fileBrowser.createFolder(workdir, targetRelPath);
      });
      if (!result.ok) throw new Error(result.message ?? 'CREATE_FOLDER_FAILED');
      setCreateFolderOpen(false);
      showNotice(t('files.browser.createFolderSuccess'));
      await loadDirectory({ refreshing: true });
    } catch (err) {
      setCreateFolderError(formatRemoteError(err));
    } finally {
      setCreatingFolder(false);
    }
  }, [createFolderDraft, deviceId, formatRemoteError, loadDirectory, maker, openLink, relPath, showNotice, t, workdir]);

  // —— 搜索(listAllFiles 全量文件名:模块级按 workdir 缓存 + 本地过滤)——
  // 组件 state 只是过滤用的工作副本,不做长期缓存:新鲜度完全交给模块层
  // (60s TTL + storeCachedListing 时失效),否则首次装载后 fs-watch 刷新
  // 对文件名搜索永远无效——agent 刚建的文件搜不到、已删的还在结果里。
  const hasFileIndex = fileIndex !== null;
  const partialIndexSize = fileIndex?.truncated ? fileIndex.files.length.toLocaleString(i18nInstance.language) : null;

  // 打开搜索:无索引时带 loading 拉取;已有索引改静默复核(TTL 命中零网络
  // 开销,规则 7:界面不闪 loading,结果原位更新)。目录刷新(lastSyncedAt
  // 变化,含 fs-watch 驱动)同样静默复核,文件名搜索与网格始终同一份文件树。
  const hasFileIndexRef = useRef(hasFileIndex);
  hasFileIndexRef.current = hasFileIndex;
  useFocusEffect(useCallback(() => {
    if (!searchOpen || searchMode !== 'name' || !searchReady) return;
    let cancelled = false;
    const silent = hasFileIndexRef.current;
    if (!silent) setNameSearchFailed(false);
    void withTransientRemoteRetry(async () => {
      if (cancelled) return null;
      await openLink(deviceId);
      return cancelled ? null : loadAllFilesIndex(maker, workdir, SEARCH_FILES_CAP);
    }).then((index) => {
      if (!cancelled && index) setFileIndex(index);
    }).catch((err) => {
      if (cancelled || silent) return;
      setNameSearchFailed(true);
      setError(formatRemoteError(err));
    });
    return () => { cancelled = true; };
  }, [connectionEpoch, deviceId, lastSyncedAt, maker, openLink, searchMode, searchOpen, searchReady, workdir]));

  const searchMatches = useMemo(
    () => (searchOpen && searchMode === 'name' && fileIndex ? filterFileNameMatches(fileIndex.files, query) : []),
    [fileIndex, query, searchMode, searchOpen],
  );

  useFocusEffect(useCallback(() => {
    if (!searchOpen || searchMode !== 'content' || !searchReady || searchQuery.length < 2) return;
    let cancelled = false;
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
          setError(formatRemoteError(err));
        });
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connectionEpoch, contentKey, deviceId, maker, openLink, searchMode, searchOpen, searchQuery, searchReady, workdir]));

  // fs-watch:聚焦时订阅当前 workdir 的文件树变更,变更去抖后静默刷新;
  // 失焦/退出释放订阅(被控端 watch 引擎由订阅计数驱动启停)。
  const watchReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!deviceId || !workdir) return undefined;
      const owner = `files-watch:${sessionId}:${relPath}`;
      // session topic 一并挂在本屏 owner 下:随聚焦/失焦成对订阅与释放,
      // 不再有终身不释放的全局 owner(topic 按 owner 引用计数,同会话的
      // 上层目录屏 / 会话页各自持有,互不影响)。
      const topics = [fsWatchTopic(workdir), `session:${sessionId}`];
      void subscribe(owner, deviceId, topics).catch(() => undefined);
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
  const summary = summarizeFileBrowserGrid(items);
  const isRoot = relPath === '';
  const noWorkdir = !!session && !workdir;
  // iPad / 横屏按宽度自适应列数(手机竖屏 3 列,iPad 最多 6 列)。
  const gridColumns = Math.min(6, Math.max(GRID_COLUMNS, Math.floor(screenWidth / 130)));
  const cellWidth = Math.floor((screenWidth - spacing.lg * 2 - spacing.md * (gridColumns - 1)) / gridColumns);

  // 网格 renderItem 用 useCallback 固定身份,配合 GridCell 的 memo + 稳定回调
  // (openItem 已是 useCallback,setContextItem 是 React 保证稳定的 setter):
  // 父级高频 state 变化(notice / 搜索 / 连接态)re-render 时不再全网格重渲
  // (文件夹/文件 SVG glyph 单价高)。
  const renderGridItem = useCallback(({ item }: { item: FileBrowserGridItem }) => (
    <GridCell
      item={item}
      maker={maker}
      onContext={setContextItem}
      onOpen={openItem}
      width={cellWidth}
      workdir={workdir}
    />
  ), [cellWidth, maker, openItem, workdir]);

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
      {/* Same plain chevron as the home title: no chip behind it. */}
      <ChevronDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.medium} />
      <QuietSyncIndicator active={syncing} />
    </Pressable>
  );
  // 系统顶栏只在浏览态出现;搜索态由页内搜索头接管顶部(含取消),根容器补回顶部安全区。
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
          }}
          onChangeMode={setSearchMode}
          onChangeQuery={setQuery}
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

      {/* 仅在确认对方电脑离线、不可自动恢复的连接问题或确定性远端错误时展示内联卡片；
          手机自身网络波动与瞬时重连保持乐观静默。 */}
      {showConnectionBanner || showCachedHistoryNotice ? (
        <ConnectionBanner
          cachedOnly={showCachedHistoryNotice}
          density="compact"
          deviceUnresponsive={deviceUnresponsive}
          error={error}
          issue={connectionIssue}
          lastSyncedAt={lastSyncedAt}
          loading={loading}
          onSync={() => void loadDirectory()}
          status={status}
          variant="inline"
        />
      ) : null}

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
        <FlatList
          columnWrapperStyle={styles.gridRow}
          contentContainerStyle={styles.gridContent}
          data={items}
          key={`grid-${gridColumns}`}
          keyExtractor={(item) => item.key}
          ListEmptyComponent={(!loading ? <Text style={styles.searchHint}>{t('files.browser.folderEmpty')}</Text> : null) ?? undefined}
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
      ) : (
        <FlatList
          contentContainerStyle={styles.listContent}
          data={items}
          ItemSeparatorComponent={ListSeparator}
          key="list"
          keyExtractor={(item) => item.key}
          ListEmptyComponent={(!loading ? <Text style={styles.searchHint}>{t('files.browser.folderEmpty')}</Text> : null) ?? undefined}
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

      {/* 导出进行中的提示与「取消」不随搜索隐藏:搜索期间导出仍在继续。 */}
      {!searchOpen || exporting ? (
        <View style={styles.footer}>
          {!searchOpen ? (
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
        onCreateFolder={openCreateFolder}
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

      <CreateFolderModal
        draft={createFolderDraft}
        error={createFolderError}
        onCancel={closeCreateFolder}
        onChangeDraft={setCreateFolderDraft}
        onConfirm={() => void createFolder()}
        saving={creatingFolder}
        visible={createFolderOpen}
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
          showFileHeader
        />
      ) : null}
    </SafeAreaView>
  );
}

/* ------------------------------ 子组件 ------------------------------ */

/** 网格单元:memo + 回调收 item 参(见 renderGridItem 注释),父级 re-render 时按 props 短路。 */
const GridCell = memo(function GridCell({
  item,
  maker,
  onContext,
  onOpen,
  width,
  workdir,
}: {
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  onContext(item: FileBrowserGridItem): void;
  onOpen(item: FileBrowserGridItem): void;
  width: number;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityLabel={t(item.kind === 'dir' ? 'files.browser.a11yOpenFolder' : 'files.browser.a11yPreviewFile', { name: item.name })}
      onLongPress={() => onContext(item)}
      onPress={() => onOpen(item)}
      style={({ pressed }) => [styles.gridCell, { width }, pressed && styles.pressed]}
      testID={`files.cell.${sanitizeTestId(item.name)}`}
    >
      <View style={styles.thumbZone}>
        <FileThumb item={item} maker={maker} workdir={workdir} />
      </View>
      <Text numberOfLines={2} style={styles.cellName}>{item.name}</Text>
      <Text numberOfLines={1} style={styles.cellMeta}>{item.metaLabel}</Text>
    </Pressable>
  );
});

/** 缩略图分派:folder 描边 glyph / image 远程缩略图 / doc 迷你文档页 / generic 类型占位。 */
function FileThumb({
  item,
  maker,
  workdir,
}: {
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const thumbUri = useFileThumbnail(maker, workdir, item.relPath, item.mtimeMs, item.thumb === 'image');

  if (item.thumb === 'folder') {
    return <Folder color={colors.borderStrong} fill={colors.surfaceChip} size={iconSize.glyph} strokeWidth={iconStroke.thin} absoluteStrokeWidth />;
  }
  if (item.thumb === 'image' && thumbUri) {
    return <Image resizeMode="cover" source={{ uri: thumbUri }} style={styles.imageThumb} />;
  }
  if (item.thumb === 'doc') {
    return <RealDocThumb item={item} maker={maker} workdir={workdir} />;
  }
  if (item.thumb === 'image') {
    // 缩略图未就绪/失败(如老版本被控端)回退统一文件类型图标(静默,不出 loading 态)。
    return <FileTypeTile name={item.name} />;
  }
  return <FileTypeTile name={item.name} />;
}

/** 真实内容迷你页:小文件拉首块渲成微缩文本(缓存见 fileBrowserCache);
 *  过大/失败/加载中回退统一文件类型卡片,不出 loading 态。 */
function RealDocThumb({
  item,
  maker,
  workdir,
}: {
  item: FileBrowserGridItem;
  maker: Pick<MobileMakerTransport, 'fileBrowser'>;
  workdir: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const snippet = useDocSnippet(maker, workdir, item.relPath, item.mtimeMs, item.sizeBytes, true);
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

/** 内容搜索结果行:文件名:行号 + 命中行文本(关键字加粗)+ 所在目录。 */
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

/** 命中行内关键字定位(大小写不敏感首个命中;超长行把命中段挪进可视窗口)。 */
function highlightSpan(line: string, query: string): { before: string; matched: string; after: string } | null {
  const q = query.trim();
  if (!q) return null;
  const index = line.toLowerCase().indexOf(q.toLowerCase());
  if (index < 0) return null;
  // 命中太靠后时截掉前缀,保证命中段出现在单行可视范围内。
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
  onCreateFolder,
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
  onCreateFolder(): void;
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
          {row('folder.create', t('files.browser.createFolder'), false, onCreateFolder,
            <FolderPlus color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />)}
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
}: {
  item: FileBrowserGridItem | null;
  onClose(): void;
  onCopyPath(item: FileBrowserGridItem): void;
  onPreview(item: FileBrowserGridItem): void;
  onSend(item: FileBrowserGridItem): void;
  onShare(item: FileBrowserGridItem): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (!item) return null;
  const isFile = item.kind === 'file';

  const actions = [
    // 安卓 WebView 不渲染 PDF,「快速预览」只会进占位页:直接隐藏,用下方「导出 / 分享」。
    ...(isFile && !lacksInlinePreview(item.name, Platform.OS)
      ? [{ key: 'preview', label: t('files.browser.preview'), Icon: Eye, onPress: () => onPreview(item) }]
      : []),
    { key: 'send', label: t('files.browser.sendToSession'), Icon: MessageSquarePlus, onPress: () => onSend(item) },
    { key: 'copy', label: t('files.browser.copyPath'), Icon: Copy, onPress: () => onCopyPath(item) },
    ...(isFile ? [{ key: 'share', label: t('files.browser.exportShare'), Icon: ShareIcon, onPress: () => onShare(item) }] : []),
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

/* ------------------------------ 工具 ------------------------------ */

function listIconFor(item: FileBrowserGridItem) {
  return item.kind === 'dir' ? Folder : pickFileIcon(item.name);
}

function sanitizeTestId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

/** gallery key(`file:<relPath>`)→ relPath;非文件 key 返回 null。 */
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
  // 自绘顶栏(Android / Duo)与共享 ScreenHeader 同高同内边距,返回键落在同一位置。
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
    // 标题居左贴返回箭头(与页面式头的左对齐语义一致),不再居中。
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
  gridContent: { paddingBottom: spacing.xl, paddingHorizontal: spacing.lg },
  gridRow: { gap: spacing.md, marginBottom: spacing.lg },
  gridCell: { alignItems: 'center', gap: spacing.sm },
  thumbZone: { alignItems: 'center', height: 112, justifyContent: 'center', width: '100%' },
  docThumb: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: 2, // 文档缩略卡刻意 2px 锐角(iOS Files 风格,ALLOWLIST 登记豁免)
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    height: 104,
    paddingHorizontal: spacing.sm,
    // 14 行 × 6 = 84 的微缩文本顶端对齐,底部余 4pt 留白,不裁行。
    paddingVertical: spacing.sm,
    width: 80,
  },
  // 微缩真实文本:模拟 iOS Files 的文档首屏缩略;禁用系统字号缩放。
  docSnippetText: {
    color: colors.textSecondary,
    fontFamily: monoFont,
    fontSize: docThumbSnippetType.fontSize,
    lineHeight: docThumbSnippetType.lineHeight,
  },
  imageThumb: {
    borderColor: colors.border,
    borderRadius: 2, // 图片缩略同文档卡的刻意 2px 锐角(iOS Files 风格,ALLOWLIST 登记豁免)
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
  // 与首页搜索条同一外观:胶囊 + 抬层底 + 1px 描边,44 高;输入字号走次级正文 15。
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
    borderRadius: 2, // 搜索结果迷你缩略卡同款刻意 2px 锐角(iOS Files 风格,ALLOWLIST 登记豁免)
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
