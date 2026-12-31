import { usePreviewFocusReturn } from './PreviewChrome';
import { MarkdownMermaidBlock } from './MarkdownMermaidBlock';
import {
  FileSidebarAction,
  isDirectSidebarFileCandidate,
  openResolvedFileInSidebar,
  resolveSidebarFileTarget,
} from './FileSidebarAction';
import { useAutoOpenInSidebar, useAutoSidebarPreviewDisabled } from './SidebarPreviewAction';
import { openHtmlFileByPreference } from './messageLinkActions';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { DocSearchBar } from '@/features/cc-agent/workdir-browse/DocSearchBar';
import {
  AttachmentCollectionPreview,
  useOpeningCollection,
  ActivePreviewCollection,
} from './AttachmentCollection';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { isFileUrlHostHref, normalizeMarkdownImageSrc, toLocalFileUrl } from '@/lib/localPathResolver';
import { initialDownloadProgress } from '../../../shared/downloadProgress';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { RemoteFileWaiting } from './RemoteFileWaiting';
import { AttachmentCollectionContext } from './AttachmentCollectionContext';
import { ImageGalleryContext, ImageGalleryScopeContext, type GalleryImage } from './ImageGalleryContext';
import {
  assignMarkdownGalleryOccurrences,
  extractMarkdownGalleryImages,
} from './markdownImageTargets';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewHeader,
  PreviewFooter,
  PreviewButton,
  PreviewScrim,
  LoadingPreview,
} from './PreviewChrome';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { codeOriginalPath, shouldShowOpenPathError } from '../../../shared/openPathResult';
import { isRemoteFileOpenBlocked } from '../../../shared/remoteFileOpenSafety';
import { toWorkdirRel } from '../../../shared/workdirPath';
import type { DocumentGitOutcome, DocumentGitTarget } from './DocumentGitChanges';
import {
  lazy,
  Suspense,
  useCallback,
  useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { acquireFindInPage, isPreviewPopupKeyEvent } from '@/components/find-in-page/findInPageOwnership';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { ArrowLeft, Copy, Download, GitCompareArrows, Search, WrapText, ListOrdered, ExternalLink, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import { formatBytes } from './formatBytes';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { detectRenderable } from '@/lib/textPreview';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { createDownloadProgressTracker, observeFileTransferProgress } from '@/lib/fileTransferProgress';
import {
  chatFileErrorText,
  downloadRemoteChatEntry,
  fetchChatFileToCache,
} from '@/lib/remoteFileOpen';
import { useChatSessionFile } from './ChatSessionFileContext';
import { PlaintextEditor, type PlaintextEditorHandle } from '@/components/markdown/PlaintextEditor';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SpreadsheetTable } from '@/features/cc-agent/workdir-browse/SpreadsheetTable';
import { parseDelimitedPreview } from '@/features/cc-agent/workdir-browse/lib/csvParser';
import { delimiterForSpreadsheetPath, isCsvPath } from '@/features/cc-agent/workdir-browse/lib/spreadsheetExt';
import { MarkdownRenderer } from './MarkdownRenderer';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const FileLightbox = lazy(() =>
  import('./FileLightbox').then((module) => ({ default: module.FileLightbox })),
);

interface TextLightboxProps {
  trackPresence?: boolean;
  filePath: string;
  fileName?: string;
  initialLine?: number;
  initialFragment?: string;
  triggerRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  changedBadge?: ReactNode;
  refreshToken?: number;
  onRefreshed?: (fresh: boolean, token?: number) => void;
  forceModal?: boolean;
}

const DocumentGitChanges = lazy(() => import('./DocumentGitChanges'));
const OVERSIZE_LIMIT_MB = 10;
const OVERSIZE_LIMIT = OVERSIZE_LIMIT_MB * 1024 * 1024;
const TEXT_LIGHTBOX_OVERLAY_Z_INDEX = Z_INDEX_LAYERS.fullscreen;

export function pickSourceLineAnchor<T extends { line: number }>(
  entries: readonly T[],
  targetLine: number,
): T | null {
  let best: T | null = null;
  for (const entry of entries) {
    if (!Number.isFinite(entry.line) || entry.line > targetLine) continue;
    if (best === null || entry.line > best.line) best = entry;
  }
  return best;
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ready'; content: string; size: number }
  | { phase: 'oversize'; size: number; limitMb: number }
  | { phase: 'error'; message: string };

function hasInitialLineTarget(initialLine?: number): boolean {
  return initialLine != null && Number.isFinite(initialLine) && initialLine >= 1;
}

function isMermaidDocumentPath(filePath: string): boolean {
  return /\.(mmd|mermaid)$/i.test(filePath);
}

export function TextLightbox(props: TextLightboxProps) {
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const ctx = useChatSessionFile();
  const target = useSidebarTargetSessionId(ctx.disableFileSidebar ? undefined : ctx.sessionId);
  const kind = attachmentPreviewKind(props.filePath);
  const isMediaKind = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'model';
  const wantSidebar =
    !props.forceModal &&
    !disabled &&
    !collection &&
    !hasInitialLineTarget(props.initialLine) &&
    !props.initialFragment &&
    getMediaPreviewOpenPreference() === 'sidebar';
  const isMermaid = isMermaidDocumentPath(props.filePath);
  const directTarget = !isMermaid && isDirectSidebarFileCandidate(props.filePath)
    ? resolveSidebarFileTarget({
        target,
        ctx,
        filePath: props.filePath,
        name: props.fileName ?? basename(props.filePath),
        localPath: isRemoteFileOrigin(ctx.origin) ? null : props.filePath,
      })
    : null;
  const suppressModal = useAutoOpenInSidebar({
    enabled: wantSidebar && directTarget !== null,
    open: (isCurrent) => openResolvedFileInSidebar(directTarget!, isCurrent),
    onOpened: props.onClose,
    errorKey: 'chat.markdownRenderer.openInSidebarFileBrowserFailed',
  });
  const openingItems = useOpeningCollection(props.filePath);
  const items = wantSidebar && target && isMermaid ? null : openingItems;
  const directMediaRedirect = wantSidebar && isMediaKind && Boolean(target);
  useLightboxLayerPresence(!suppressModal && !directMediaRedirect && !items && props.trackPresence !== false);
  if (suppressModal) return null;
  if (directMediaRedirect)
    return (
      <Suspense fallback={null}>
        <FileLightbox {...props} trackPresence={false} />
      </Suspense>
    );
  if (items)
    return (
      <AttachmentCollectionPreview
        items={items}
        source={props.filePath}
        initialLine={props.initialLine}
        initial={props.initialFragment ? <TextDocumentLightbox {...props} /> : undefined}
        triggerRef={props.triggerRef}
        onClose={props.onClose}
      />
    );
  return kind === 'text' ||
    kind === 'markdown' ||
    kind === 'html' ||
    isMermaid ? (
    <TextDocumentLightbox {...props} />
  ) : (
    <Suspense
      fallback={<LoadingPreview name={props.fileName ?? basename(props.filePath)} onClose={props.onClose} />}
    >
      <FileLightbox {...props} trackPresence={false} />
    </Suspense>
  );
}

function TextDocumentLightbox({ filePath, fileName, initialLine, initialFragment, triggerRef, onClose, changedBadge, refreshToken = 0, onRefreshed, forceModal }: TextLightboxProps) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const [isVisible, setIsVisible] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ phase: 'loading' });
  const sessionFileCtx = useChatSessionFile();
  const sidebarTarget = useSidebarTargetSessionId(
    sessionFileCtx.disableFileSidebar ? undefined : sessionFileCtx.sessionId,
  );
  const remoteOrigin = isRemoteFileOrigin(sessionFileCtx.origin) ? sessionFileCtx.origin : null;
  const { sessionId, workingDir, localConfirmed } = sessionFileCtx;
  const currentRelPath = useMemo(() => {
    if (!localConfirmed || remoteOrigin || !sessionId) return null;
    return toWorkdirRel(workingDir, filePath);
  }, [localConfirmed, remoteOrigin, sessionId, workingDir, filePath]);
  const gitTarget = useMemo<DocumentGitTarget | null>(() => {
    if (!currentRelPath || !sessionId) return null;
    return { sessionId, workingDir, relPath: currentRelPath };
  }, [currentRelPath, sessionId, workingDir]);
  const [review, setReview] = useState<DocumentGitTarget | null>(null);
  useEffect(() => {
    setReview(null);
  }, [filePath, sessionId, workingDir, localConfirmed, remoteOrigin]);
  const showingChanges = review !== null && review.sessionId === sessionId
    && review.workingDir === workingDir && review.relPath === currentRelPath;
  const [refreshRead, setRefreshRead] = useState<{ token: number; fresh: boolean } | null>(null);
  const [diffOutcome, setDiffOutcome] = useState<DocumentGitOutcome | null>(null);
  const completedReadToken = refreshRead?.token;
  const changesTarget = useMemo(() => {
    if (!showingChanges || !review) return null;
    return completedReadToken ? { ...review } : review;
  }, [showingChanges, review, completedReadToken]);
  const previewRemoteMediaOrigin = useMemo(
    () => (remoteOrigin ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir) : undefined),
    [remoteOrigin, sessionFileCtx.origin, sessionFileCtx.workingDir],
  );
  const [remoteCopy, setRemoteCopy] = useState<{ cachePath: string; stale: boolean } | null>(null);
  const [fetchProgress, setFetchProgress] = useState(initialDownloadProgress);
  const isClosingRef = useRef(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<PlaintextEditorHandle>(null);
  const initialScrollKeyRef = useRef<string | null>(null);

  const displayName = useMemo(() => fileName ?? basename(filePath), [fileName, filePath]);
  const renderable = useMemo(() => detectRenderable(filePath), [filePath]);
  const isCsv = useMemo(() => isCsvPath(filePath), [filePath]);
  const fileParentDir = useMemo(() => {
    const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    if (idx < 0) return filePath;
    if (idx === 0) return filePath.startsWith('/') ? '/' : filePath.slice(0, 1);
    return filePath.slice(0, idx);
  }, [filePath]);

  const [showSpinner, setShowSpinner] = useState(false);
  const reportedRefresh = useRef<typeof refreshRead>(null);
  useEffect(() => {
    if (!refreshRead || refreshRead.token !== refreshToken) return;
    if (changesTarget && diffOutcome?.target !== changesTarget) return;
    const fresh = refreshRead.fresh && (!changesTarget || diffOutcome?.fresh === true);
    const reported = reportedRefresh.current;
    if (reported?.token === refreshToken && (reported.fresh || !fresh)) return;
    reportedRefresh.current = { token: refreshToken, fresh };
    onRefreshed?.(fresh, refreshToken);
  }, [refreshRead, refreshToken, changesTarget, diffOutcome, onRefreshed]);

  const targetLine = initialLine != null && Number.isFinite(initialLine) && initialLine >= 1
    ? Math.floor(initialLine)
    : null;
  const csvTargetLine = isCsv ? targetLine : null;
  const [showSource, setShowSource] = useState(csvTargetLine !== null);
  useEffect(() => {
    setShowSource(csvTargetLine !== null);
    setSearch(false);
  }, [filePath, csvTargetLine]);
  const showingCsvTable = isCsv && !showSource;
  const hasSearchableEditor =
    loadState.phase === 'ready' &&
    ((renderable.kind === 'text' && !isCsv) || renderable.kind === 'code' || showSource);
  const csvTable = useMemo(() => {
    if (!showingCsvTable || loadState.phase !== 'ready') return null;
    return parseDelimitedPreview(loadState.content, {
      delimiter: delimiterForSpreadsheetPath(filePath),
    });
  }, [filePath, loadState, showingCsvTable]);
  const [wordWrap, setWordWrap] = useState(true);
  const [lineNumbers, setLineNumbers] = useState(true);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState(0);
  const [match, setMatch] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const [retry, setRetry] = useState(0);
  const openSearch = () => {
    setShowSource(true);
    setSearch(true);
  };
  const updateSourceView = (next: boolean) => {
    if (!next) setSearch(false);
    setShowSource(next);
  };
  useEffect(() => {
    if (!search) {
      editorRef.current?.search.clear();
      return;
    }
    searchInput.current?.focus();
    const count = editorRef.current?.search.findAll(query) ?? 0;
    setMatches(count);
    setMatch(0);
    if (count) editorRef.current?.search.setActive(0);
  }, [search, query, showSource, loadState.phase]);
  const selectMatch = (delta: number) => {
    if (!matches) return;
    const next = (match + delta + matches) % matches;
    setMatch(next);
    editorRef.current?.search.setActive(next);
  };

  const contentReady =
    loadState.phase === 'oversize' ||
    loadState.phase === 'error' ||
    loadState.phase === 'ready';
  const localActionsReady = !remoteOrigin || remoteCopy !== null;
  const deferredSidebarTarget =
    !isMermaidDocumentPath(filePath) && loadState.phase === 'ready' && localActionsReady
      ? resolveSidebarFileTarget({
          target: sidebarTarget,
          ctx: sessionFileCtx,
          filePath,
          name: displayName,
          localPath: remoteCopy?.cachePath ?? filePath,
        })
      : null;
  useAutoOpenInSidebar({
    enabled:
      !forceModal &&
      !disabled &&
      !collection &&
      targetLine === null &&
      !initialFragment &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      deferredSidebarTarget !== null,
    open: (isCurrent) => openResolvedFileInSidebar(deferredSidebarTarget!, isCurrent),
    onOpened: onClose,
    errorKey: 'chat.markdownRenderer.openInSidebarFileBrowserFailed',
  });

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(() => {
      const trigger = triggerRef?.current;
      if (trigger && document.contains(trigger)) {
        try {
          trigger.focus({ preventScroll: true });
        } catch {
        }
      }
      onClose();
    }, 200);
  }, [onClose, triggerRef]);

  useEffect(() => {
    initialScrollKeyRef.current = null;
  }, [filePath, initialLine, initialFragment]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(acquireFindInPage, []);
  const isCovered = useCallback(() => !overlayRef.current || isLightboxCovered(overlayRef.current) ||
    overlayRef.current.contains(document.fullscreenElement), []);
  useAppShortcut('find-in-page', (event) => {
    if (event.defaultPrevented || event.keyCode === 229 || isCovered() || showingChanges ||
        (renderable.kind === 'markdown' && !showSource)) return false;
    setShowSource(true);
    setSearch(true);
    queueMicrotask(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
    return true;
  }, { stopImmediate: true });

  useEffect(() => {
    let fullscreen = Boolean(overlayRef.current?.contains(document.fullscreenElement));
    let exitedFullscreenAt = -Infinity;
    let handledFullscreenExit = false;
    const onFullscreenChange = () => {
      const next = Boolean(overlayRef.current?.contains(document.fullscreenElement));
      if (fullscreen && !next) {
        exitedFullscreenAt = handledFullscreenExit ? -Infinity : performance.now();
      }
      fullscreen = next;
      handledFullscreenExit = false;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Escape') exitedFullscreenAt = -Infinity;
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const overlay = overlayRef.current;
      if (!overlay || isLightboxCovered(overlay)) return;
      if (isPreviewPopupKeyEvent(e, overlay)) return;
      const ownsNativeFullscreen = overlay.contains(document.fullscreenElement);
      if (fullscreen || ownsNativeFullscreen || performance.now() - exitedFullscreenAt < 250) {
        exitedFullscreenAt = -Infinity;
        handledFullscreenExit = fullscreen || ownsNativeFullscreen;
        return;
      }
      if (search && hasSearchableEditor) {
        e.preventDefault();
        setSearch(false);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    document.addEventListener('keydown', onEscape);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      document.removeEventListener('keydown', onEscape);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [handleClose, search, hasSearchableEditor]);

  useEffect(() => {
    const container = document.querySelector('[data-scroll-container]') as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

  useEffect(() => {
    if (contentReady) return;
    const timer = setTimeout(() => setShowSpinner(true), 1000);
    return () => clearTimeout(timer);
  }, [contentReady]);

  useEffect(() => {
    let cancelled = false;
    if (refreshToken <= 0) {
      setRefreshRead(null);
      reportedRefresh.current = null;
    }
    setLoadState({ phase: 'loading' });
    setFetchProgress(initialDownloadProgress());
    const track = createDownloadProgressTracker();
    const progress = remoteOrigin ? observeFileTransferProgress((event) => setFetchProgress(track(event))) : null;
    let fetching = remoteOrigin !== null;
    const reportRefresh = (fresh: boolean) => {
      if (refreshToken <= 0) return;
      setRefreshRead((current) =>
        current?.token === refreshToken && current.fresh === fresh ? current : { token: refreshToken, fresh });
    };
    (async () => {
      try {
        if (remoteOrigin) {
          const fetched = await fetchChatFileToCache(
            remoteOrigin, sessionFileCtx.workingDir, filePath, progress?.requestId,
          );
          fetching = false;
          progress?.dispose();
          if (cancelled) return;
          if (!fetched.ok) {
            setLoadState({ phase: 'error', message: chatFileErrorText(fetched.code) });
            reportRefresh(false);
            return;
          }
          setRemoteCopy({ cachePath: fetched.cachePath, stale: fetched.stale });
          if (fetched.size > OVERSIZE_LIMIT) {
            setLoadState({ phase: 'oversize', size: fetched.size, limitMb: OVERSIZE_LIMIT_MB });
            reportRefresh(false);
            return;
          }
          const read = await window.electronAPI.fileBrowser.readCached({ cachePath: fetched.cachePath });
          if (cancelled) return;
          if (read.ok && read.kind === 'text') {
            const size = fetched.size >= 0 ? fetched.size : read.content.length;
            setLoadState({ phase: 'ready', content: read.content, size });
            reportRefresh(!fetched.stale);
            return;
          }
          setLoadState({
            phase: 'error',
            message: read.ok ? t('chat.textLightbox.unreadable') : read.message,
          });
          reportRefresh(false);
          return;
        }
        const res = await window.electronAPI.readTextFilePreview({ filePath });
        if (cancelled) return;
        if (res.success && typeof res.data === 'string') {
          setLoadState({ phase: 'ready', content: res.data, size: res.size });
          reportRefresh(true);
          return;
        }
        if (res.reason === 'oversize') {
          setLoadState({
            phase: 'oversize',
            size: res.size,
            limitMb: res.limitMb ?? OVERSIZE_LIMIT_MB,
          });
          reportRefresh(false);
          return;
        }
        setLoadState({
          phase: 'error',
          message: res.error || t('chat.textLightbox.unreadable'),
        });
        reportRefresh(false);
      } catch (err) {
        if (cancelled) return;
        setLoadState({
          phase: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
        reportRefresh(false);
      } finally {
        progress?.dispose();
      }
    })();
    return () => {
      cancelled = true;
      progress?.dispose();
      if (progress && fetching) void window.electronAPI.fileBrowser.chatCancel(progress.requestId).catch(() => {});
    };
  }, [filePath, remoteOrigin, sessionFileCtx.workingDir, t, retry, refreshToken]);


  useEffect(() => {
    if (loadState.phase !== 'ready' || showingCsvTable || (targetLine === null && !initialFragment)) return;

    const scrollKey = JSON.stringify([filePath, targetLine, initialFragment, renderable.kind]);
    if (initialScrollKeyRef.current === scrollKey) return;

    if (renderable.kind !== 'markdown') {
      if (targetLine === null) return;
      const raf = requestAnimationFrame(() => {
        const editor = editorRef.current;
        if (!editor) return;
        editor.scrollToLine(targetLine);
        initialScrollKeyRef.current = scrollKey;
      });
      return () => cancelAnimationFrame(raf);
    }

    const raf = requestAnimationFrame(() => {
      const scroller = bodyScrollRef.current;
      if (!scroller) return;

      let target: Element | undefined;
      const line = targetLine;
      if (line === null) {
        target = Array.from(scroller.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'))
          .find((heading) => heading.id === initialFragment);
      } else {
        const entries = Array.from(scroller.querySelectorAll('[data-source-line]'),
          (el) => ({ el, line: Number(el.getAttribute('data-source-line')) }));
        target = pickSourceLineAnchor(entries, line)?.el;
      }
      if (target) {
        const targetRect = target.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        scroller.scrollTop = targetRect.top - scrollerRect.top + scroller.scrollTop;
      }
      if (target || initialFragment) initialScrollKeyRef.current = scrollKey;
    });

    return () => cancelAnimationFrame(raf);
  }, [filePath, loadState.phase, renderable.kind, showingCsvTable, targetLine, initialFragment]);

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(filePath);
      toast.success(t('chat.lightbox.pathCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function copyContent() {
    if (loadState.phase !== 'ready') return;
    try {
      await navigator.clipboard.writeText(loadState.content);
      toast.success(t('chat.lightbox.contentCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  const originalPath = loadState.phase === 'ready' && renderable.kind === 'code'
    && localConfirmed && !remoteOrigin && !window.electronAPI.hostClientMode
    ? codeOriginalPath(filePath, window.electronAPI.platform) : null;

  async function openOriginal() {
    if (!originalPath) return;
    const res = await window.electronAPI.openPath(originalPath, 'preview-original');
    if (shouldShowOpenPathError(res)) toast.error(t('chat.textLightbox.openSystemFailed'));
  }

  async function openInSystem() {
    const target = remoteOrigin ? remoteCopy?.cachePath : filePath;
    if (!target) return;
    const res = await window.electronAPI.openPath(target);
    if (shouldShowOpenPathError(res)) {
      toast.error(res.error || t('chat.textLightbox.openSystemFailed'));
    }
  }

  async function showInFolder() {
    if (remoteOrigin) {
      await downloadRemoteChatEntry(remoteOrigin, sessionFileCtx.workingDir, filePath);
      return;
    }
    const res = await window.electronAPI.showItemInFolder({ filePath: originalPath ?? filePath });
    if (!res.success) {
      toast.error(res.error || t('chat.textLightbox.openSystemFailed'));
    }
  }

  const displaySize =
    loadState.phase === 'ready' || loadState.phase === 'oversize'
      ? formatBytes(loadState.size)
      : loadState.phase === 'loading'
        ? '—'
        : null;

  const showOversize = loadState.phase === 'oversize';
  const openBlocked =
    remoteOrigin !== null && [filePath, remoteCopy?.cachePath ?? ''].some(isRemoteFileOpenBlocked);
  const oversizeSizeText = showOversize ? formatBytes(loadState.size) : '';
  const oversizeLimitMb = showOversize ? loadState.limitMb : OVERSIZE_LIMIT_MB;

  const documentGalleryImages = useMemo<readonly GalleryImage[]>(() => {
    if (loadState.phase !== 'ready' || renderable.kind !== 'markdown' || showSource) return [];
    const extracted = extractMarkdownGalleryImages(loadState.content, {
      preserveLineCount: initialLine != null,
    });
    if (extracted.length === 0) return [];
    const out: GalleryImage[] = [];
    for (const { target, section, occurrence } of assignMarkdownGalleryOccurrences(extracted, filePath)) {
      const mediaOrigin = isFileUrlHostHref(target, fileParentDir)
        ? undefined
        : previewRemoteMediaOrigin;
      const normalized = normalizeMarkdownImageSrc(target, fileParentDir, true,
        mediaOrigin ?? (previewRemoteMediaOrigin ? null : undefined));
      if (!normalized) continue;
      const src = rewriteToRemoteMediaOrigin(normalized, mediaOrigin);
      out.push({
        src,
        scope: filePath,
        target,
        occurrence: { section, index: occurrence },
      });
    }
    return out;
  }, [loadState, renderable.kind, showSource, initialLine, fileParentDir, previewRemoteMediaOrigin, filePath]);

  const changesMenu = gitTarget && loadState.phase === 'ready' ? (
    <DropdownMenuItem onClick={() => { setSearch(false); setReview(gitTarget); }}>
      <GitCompareArrows className="mr-2 h-4 w-4" />
      {t('chat.agentActionRow.verb.gitDiff')}
    </DropdownMenuItem>
  ) : null;
  const overlay = (
    <div
      data-text-lightbox-overlay
      data-lightbox-layer
      ref={overlayRef}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: TEXT_LIGHTBOX_OVERLAY_Z_INDEX,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        transition: 'opacity 200ms ease',
        opacity: isVisible ? 1 : 0,
        cursor: 'default',
      }}
    >
      <PreviewScrim onClose={handleClose} zIndex={0} />
      <div
        data-text-lightbox-card
        data-text-lightbox-search-host={!showingChanges && renderable.kind === 'markdown' && !showSource ? '' : undefined}
        className={cn(
          'cursor-auto flex flex-col pt-16',
          collection && 'pb-16',
          PREVIEW_PANEL_CLASS,
        )}
        style={{ ...PREVIEW_PANEL_STYLE, zIndex: 1 }}
      >
        {changesTarget ? (
          <>
            <PreviewHeader
              name={displayName}
              detail={t('chat.agentActionRow.verb.gitDiff')}
              onClose={handleClose}
              actions={
                <>
                  {changedBadge}
                  <PreviewButton label={t('chat.ghostHook.viewOriginal')} onClick={() => setReview(null)}>
                    <ArrowLeft className="h-4 w-4" />
                  </PreviewButton>
                </>
              }
            />
            <Suspense fallback={null}>
              <DocumentGitChanges target={changesTarget} onSettled={setDiffOutcome} />
            </Suspense>
          </>
        ) : <>
        <PreviewHeader
          name={displayName}
          detail={[displaySize, remoteCopy?.stale ? t('chat.remoteFile.staleBadge') : null]
            .filter(Boolean)
            .join(' · ')}
          onClose={handleClose}
          onSave={
            localActionsReady
              ? () => {
                  void window.electronAPI
                    .saveMediaAs({ url: toLocalFileUrl(remoteCopy?.cachePath ?? filePath) })
                    .catch(() => toast.error(t('chat.media.saveFailed')));
                }
              : undefined
          }
          actions={
            <>
              {changedBadge}
              {loadState.phase === 'ready' && localActionsReady && (
                <FileSidebarAction filePath={filePath} name={displayName}
                  localPath={remoteCopy?.cachePath ?? filePath} onOpened={handleClose} />
              )}
              <PreviewButton
                label={t('attachmentPreview.find')}
                onClick={openSearch}
                disabled={loadState.phase !== 'ready'}
              >
                <Search className="h-4 w-4" />
              </PreviewButton>
              <PreviewButton
                label={t('chat.textLightbox.copyAll')}
                onClick={copyContent}
                disabled={loadState.phase !== 'ready'}
              >
                <Copy className="h-4 w-4" />
              </PreviewButton>
                  </>
          }
          menu={
            <>
              {changesMenu}
              {attachmentPreviewKind(filePath) === 'html' ? (
                <DropdownMenuItem
                  onClick={() => {
                    void openHtmlFileByPreference(
                      sessionFileCtx.sessionId ?? '',
                      filePath,
                      t,
                      sessionFileCtx,
                      'sidebar',
                    );
                  }}
                >
                  {t('attachmentPreview.rendered')}
                </DropdownMenuItem>
              ) : null}
              {renderable.kind === 'markdown' || isCsv ? (
                <DropdownMenuItem onClick={() => updateSourceView(!showSource)}>
                  {t(
                    isCsv
                      ? showSource
                        ? 'ccAgent.workdirBrowse.fileBody.spreadsheet.tableView'
                        : 'ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView'
                      : showSource
                        ? 'attachmentPreview.rendered'
                        : 'attachmentPreview.source',
                  )}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => setWordWrap((value) => !value)}>
                <WrapText className="mr-2 h-4 w-4" />
                {t('attachmentPreview.wrap')}
                {wordWrap ? ' ✓' : ''}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setLineNumbers((value) => !value)}>
                <ListOrdered className="mr-2 h-4 w-4" />
                {t('attachmentPreview.lineNumbers')}
                {lineNumbers ? ' ✓' : ''}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={copyPath}>
                {t('chat.lightbox.clickToCopyPath')}
              </DropdownMenuItem>
              {originalPath && (
                <DropdownMenuItem onClick={openOriginal}>
                  {t('chat.media.openWithApp')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={showInFolder}
                  disabled={!localActionsReady}>
                {remoteOrigin ? t('chat.remoteFile.downloadToLocal') : t('chat.lightbox.openInExplorer')}
              </DropdownMenuItem>
            </>
          }
        />

        {search && hasSearchableEditor ? (
          <div className="absolute right-4 top-[72px] z-page-float">
            <DocSearchBar
              ref={searchInput}
              query={query}
              total={matches}
              activeIndex={match}
              onChange={setQuery}
              onNext={() => selectMatch(1)}
              onPrev={() => selectMatch(-1)}
              onClose={() => setSearch(false)}
            />
          </div>
        ) : null}
        {!contentReady &&
          (remoteOrigin ? (
            <div className="min-h-0 flex-1">
              <RemoteFileWaiting name={displayName} progress={fetchProgress} />
            </div>
          ) : showSpinner ? (
            <div
              className={cn(
                'flex flex-1 flex-col items-center justify-center gap-3',
                'text-13 text-[var(--msg-tool-card-chevron)]',
              )}
            >
              <Spinner size={32} className="text-[var(--msg-tool-card-chevron)]" />
              <div>{t('chat.textLightbox.loading')}</div>
            </div>
          ) : (
            <div className="flex-1" />
          ))}

        {loadState.phase === 'error' && (
          <div
            className={cn(
              'flex flex-1 flex-col items-center justify-center gap-3 p-6',
              'text-center',
            )}
          >
            <TriangleAlert size={32} className="text-[var(--msg-tool-card-chevron)]" />
            <div className="text-14 font-medium text-[var(--msg-tool-card-text)]">
              {t('chat.textLightbox.cannotRead')}
            </div>
            <div className="text-13 text-[var(--msg-tool-card-chevron)]">
              {loadState.message}
            </div>
            <Button onClick={() => setRetry((value) => value + 1)}>
              {t('attachmentPreview.retry')}
            </Button>
          </div>
        )}

        {showOversize && (
          <div
            className={cn(
              'flex flex-1 flex-col items-center justify-center gap-4 p-6',
              'text-center',
            )}
          >
            <TriangleAlert size={40} className="text-[var(--msg-tool-card-chevron)]" />
            <div className="text-16 font-medium text-[var(--msg-tool-card-text)]">
              {t('chat.textLightbox.oversizeTitle')}
            </div>
            <div
              className="text-13 leading-[1.6] text-[var(--msg-tool-card-chevron)]"
              style={{ maxWidth: 480 }}
            >
              {openBlocked
                ? t('chat.textLightbox.oversizeDownloadBody', { size: oversizeSizeText, limit: oversizeLimitMb })
                : t('chat.textLightbox.oversizeBody', { size: oversizeSizeText, limit: oversizeLimitMb })}
            </div>
            {openBlocked ? (
              <Button
                variant="cta"
                size="lg"
                compact
                type="button"
                onClick={showInFolder}
                disabled={!localActionsReady}
                className="mt-2"
              >
                <Download size={14} />
                {t('chat.remoteFile.downloadToLocal')}
              </Button>
            ) : (
              <Button
                variant="cta"
                size="lg"
                compact
                type="button"
                onClick={openInSystem}
                disabled={!localActionsReady}
                className="mt-2"
              >
                <ExternalLink size={14} />
                {t('chat.textLightbox.openInSystem')}
              </Button>
            )}
          </div>
        )}

        {contentReady && loadState.phase === 'ready' && isCsv && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface)] px-4 py-1.5">
            <SegmentedControl
              density="sm"
              value={showSource ? 'source' : 'table'}
              onValueChange={(next) => updateSourceView(next === 'source')}
              aria-label={t('ccAgent.workdirBrowse.fileBody.spreadsheet.viewModeAria')}
              options={[
                {
                  value: 'table',
                  label: t('ccAgent.workdirBrowse.fileBody.spreadsheet.tableView'),
                },
                {
                  value: 'source',
                  label: t('ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView'),
                },
              ]}
            />
            {csvTable && (csvTable.totalRows > 0 || csvTable.totalColumns > 0) ? (
              <span className="shrink-0 select-none text-11 tabular-nums text-[var(--text-tertiary)]">
                {t('ccAgent.workdirBrowse.fileBody.spreadsheet.dimensions', {
                  rows: csvTable.totalRows.toLocaleString(),
                  cols: csvTable.totalColumns.toLocaleString(),
                })}
              </span>
            ) : null}
          </div>
        )}

        {contentReady &&
          loadState.phase === 'ready' &&
          showingCsvTable &&
          csvTable && (
            <div className="min-h-0 flex-1">
              <SpreadsheetTable
                rows={csvTable.rows}
                totalRows={csvTable.totalRows}
                totalColumns={csvTable.totalColumns}
                truncatedRows={csvTable.truncatedRows}
                truncatedColumns={csvTable.truncatedColumns}
                headerMode="first-row"
              />
            </div>
          )}

        {hasSearchableEditor && (
            <PlaintextEditor
              key={filePath}
              ref={editorRef}
              readOnly
              wordWrap={wordWrap}
              showLineNumbers={lineNumbers}
              initialValue={loadState.content}
              language={renderable.kind === 'code' ? renderable.lang : undefined}
              className="min-h-0 flex-1 text-[var(--msg-tool-card-text)]"
            />
          )}

        {contentReady &&
          loadState.phase === 'ready' &&
          renderable.kind === 'markdown' &&
          !showSource && (
            <div
              ref={bodyScrollRef}
              data-text-lightbox-search-root
              className={cn(
                'flex-1 overflow-y-auto overflow-x-hidden',
                'text-14 leading-[1.6]',
                'text-[var(--msg-tool-card-text)]',
                'select-text',
                '[&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_pre]:overflow-x-visible',
                '[scrollbar-gutter:stable_both-edges]',
              )}
            >
              <div className="mx-auto max-w-5xl px-6 py-5">
                <AttachmentCollectionContext.Provider value={null}>
                  <ImageGalleryContext.Provider value={documentGalleryImages}>
                    <ImageGalleryScopeContext.Provider value={filePath}>
                      <MarkdownRenderer
                        workingDir={fileParentDir}
                        content={loadState.content}
                        emitSourceLines={initialLine != null}
                        sourceLineAnchor={targetLine ?? undefined}
                        remoteMediaOrigin={previewRemoteMediaOrigin}
                        enableDocumentGallery
                        gallerySection={filePath}
                      />
                    </ImageGalleryScopeContext.Provider>
                  </ImageGalleryContext.Provider>
                </AttachmentCollectionContext.Provider>
              </div>
            </div>
          )}

        </>}
        {collection ? <PreviewFooter /> : null}
      </div>
    </div>
  );

  const documentView = createPortal(
    <FocusScope onUnmountAutoFocus={restorePreviewFocus} trapped loop asChild>
      {overlay}
    </FocusScope>, document.body);
  if (isMermaidDocumentPath(filePath) && loadState.phase === 'ready' && !showSource && !showingChanges)
    return (
      <MarkdownMermaidBlock
        raw={loadState.content}
        fullscreen
        fullscreenFallback={documentView}
        fullscreenMenu={changesMenu}
        forceModal={forceModal || targetLine !== null}
        onClose={handleClose}
      />
    );
  return documentView;
}

export const __test_internals = {
  OVERSIZE_LIMIT,
  OVERSIZE_LIMIT_MB,
};
