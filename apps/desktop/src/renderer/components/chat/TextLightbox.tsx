import { usePreviewFocusReturn } from './PreviewChrome';
import { MarkdownMermaidBlock } from './MarkdownMermaidBlock';
import { openHtmlFileByPreference } from './messageLinkActions';
import { DocSearchBar } from '@/features/cc-agent/workdir-browse/DocSearchBar';
import {
  AttachmentCollectionPreview,
  useOpeningCollection,
  ActivePreviewCollection,
} from './AttachmentCollection';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { isFileUrlHostHref, normalizeMarkdownImageSrc, toLocalFileUrl } from '@/lib/localPathResolver';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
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
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import {
  lazy,
  Suspense,
  useCallback,
  useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { acquireFindInPage, isPreviewPopupKeyEvent } from '@/components/find-in-page/findInPageOwnership';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { Copy, Search, WrapText, ListOrdered, ExternalLink, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import { formatBytes } from './formatBytes';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { detectRenderable } from '@/lib/textPreview';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { observeFileTransferProgressText } from '@/lib/fileTransferProgress';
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
import { absoluteToWorkdirRelative } from '@/features/right-sidebar/lib/lastTurnChangedFiles';
import { PlainUnifiedDiff } from '@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff';
import type { FileDiff, ReviewFileDiffData } from '@/lib/gitReview.types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const FileLightbox = lazy(() =>
  import('./FileLightbox').then((module) => ({ default: module.FileLightbox })),
);

interface TextLightboxProps {
  trackPresence?: boolean;
  sessionId?: string;
  filePath: string;
  fileName?: string;
  initialLine?: number;
  triggerRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  changedBadge?: ReactNode;
  refreshToken?: number;
  onRefreshed?: (fresh: boolean) => void;
}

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

interface PreviewGitDiffs {
  unstaged: FileDiff | null;
  staged: FileDiff | null;
}

const EMPTY_GIT_DIFFS: PreviewGitDiffs = { unstaged: null, staged: null };

function displayableGitDiff(diff: FileDiff | null | undefined): FileDiff | null {
  if (!diff) return null;
  if (diff.kind === 'text') return diff.hunks.length > 0 ? diff : null;
  return diff.kind === 'large-text' || diff.kind === 'too-large' ? diff : null;
}

function settledDiffResult(
  result: PromiseSettledResult<ReviewFileDiffData>,
): ReviewFileDiffData | null {
  return result.status === 'fulfilled' ? result.value : null;
}

export function TextLightbox({ sessionId, ...props }: TextLightboxProps) {
  const items = useOpeningCollection(props.filePath);
  useLightboxLayerPresence(!items && props.trackPresence !== false);
  if (items)
    return (
      <AttachmentCollectionPreview
        items={items}
        source={props.filePath}
        initialLine={props.initialLine}
        triggerRef={props.triggerRef}
        onClose={props.onClose}
      />
    );
  const kind = attachmentPreviewKind(props.filePath);
  return kind === 'text' ||
    kind === 'markdown' ||
    kind === 'html' ||
    /\.(mmd|mermaid)$/i.test(props.filePath) ? (
    <TextDocumentLightbox sessionId={sessionId} {...props} />
  ) : (
    <Suspense
      fallback={<LoadingPreview name={props.fileName ?? basename(props.filePath)} onClose={props.onClose} />}
    >
      <FileLightbox {...props} trackPresence={false} />
    </Suspense>
  );
}

function TextDocumentLightbox({ sessionId, filePath, fileName, initialLine, triggerRef, onClose, changedBadge, refreshToken = 0, onRefreshed }: TextLightboxProps) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  const collection = useContext(ActivePreviewCollection);
  const [isVisible, setIsVisible] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ phase: 'loading' });
  const sessionFileCtx = useChatSessionFile();
  const activeSessionId = sessionId ?? sessionFileCtx.sessionId;
  const remoteOrigin = isRemoteFileOrigin(sessionFileCtx.origin) ? sessionFileCtx.origin : null;
  const relativeGitPath = useMemo(
    () => (remoteOrigin ? null : absoluteToWorkdirRelative(filePath, sessionFileCtx.workingDir) || null),
    [filePath, remoteOrigin, sessionFileCtx.workingDir],
  );
  const [gitDiffs, setGitDiffs] = useState<PreviewGitDiffs>(EMPTY_GIT_DIFFS);
  const [previewMode, setPreviewMode] = useState<'file' | 'diff'>('file');
  const [diffSource, setDiffSource] = useState<'unstaged' | 'staged'>('unstaged');
  const hasUnstagedDiff = gitDiffs.unstaged !== null;
  const hasStagedDiff = gitDiffs.staged !== null;
  const hasGitDiff = hasUnstagedDiff || hasStagedDiff;
  const activeDiffSource: 'unstaged' | 'staged' =
    diffSource === 'staged'
      ? hasStagedDiff
        ? 'staged'
        : 'unstaged'
      : hasUnstagedDiff
        ? 'unstaged'
        : 'staged';
  const activeDiff = activeDiffSource === 'staged' ? gitDiffs.staged : gitDiffs.unstaged;
  const showingDiff = hasGitDiff && previewMode === 'diff' && activeDiff !== null;
  const previewRemoteMediaOrigin = useMemo(
    () => (remoteOrigin ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir) : undefined),
    [remoteOrigin, sessionFileCtx.origin, sessionFileCtx.workingDir],
  );
  const [remoteCopy, setRemoteCopy] = useState<{ cachePath: string; stale: boolean } | null>(null);
  const [fetchProgressText, setFetchProgressText] = useState<string | null>(null);
  const isClosingRef = useRef(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<PlaintextEditorHandle>(null);
  const initialLineScrollKeyRef = useRef<string | null>(null);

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
  const onRefreshedRef = useRef(onRefreshed);
  onRefreshedRef.current = onRefreshed;

  const targetLine = initialLine != null && Number.isFinite(initialLine) && initialLine >= 1
    ? Math.floor(initialLine)
    : null;
  const csvTargetLine = isCsv ? targetLine : null;
  const [showSource, setShowSource] = useState(csvTargetLine !== null);
  useEffect(() => {
    setShowSource(csvTargetLine !== null);
  }, [filePath, csvTargetLine]);
  const showingCsvTable = isCsv && !showSource;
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
    initialLineScrollKeyRef.current = null;
  }, [filePath, initialLine]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(acquireFindInPage, []);
  const isCovered = useCallback(() => !overlayRef.current || isLightboxCovered(overlayRef.current) ||
    overlayRef.current.contains(document.fullscreenElement), []);
  useAppShortcut('find-in-page', (event) => {
    if (event.defaultPrevented || event.keyCode === 229 || isCovered() || showingDiff ||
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
      if (search) {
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
  }, [handleClose, search, renderable.kind, showSource]);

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
    setLoadState({ phase: 'loading' });
    setFetchProgressText(null);
    const progress = remoteOrigin ? observeFileTransferProgressText(setFetchProgressText) : null;
    const reportRefresh = (fresh: boolean) => {
      if (refreshToken > 0) onRefreshedRef.current?.(fresh);
    };
    (async () => {
      try {
        if (remoteOrigin) {
          const fetched = await fetchChatFileToCache(
            remoteOrigin, sessionFileCtx.workingDir, filePath, progress?.requestId,
          );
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
    };
  }, [filePath, remoteOrigin, sessionFileCtx.workingDir, t, retry, refreshToken]);

  useEffect(() => {
    setPreviewMode('file');
    setDiffSource('unstaged');
    setGitDiffs(EMPTY_GIT_DIFFS);
  }, [filePath]);

  useEffect(() => {
    const readFileDiff = window.electronAPI?.gitReview?.fileDiff;
    if (!activeSessionId || remoteOrigin || !relativeGitPath || typeof readFileDiff !== 'function') {
      setGitDiffs(EMPTY_GIT_DIFFS);
      setPreviewMode('file');
      return;
    }
    let cancelled = false;
    const probePath = async (targetPath: string) => {
      const [unstagedRes, stagedRes] = await Promise.allSettled([
        readFileDiff({ sessionId: activeSessionId, source: 'unstaged', path: targetPath }),
        readFileDiff({ sessionId: activeSessionId, source: 'staged', path: targetPath }),
      ]);
      const unstagedData = settledDiffResult(unstagedRes);
      const stagedData = settledDiffResult(stagedRes);
      return {
        scope: unstagedData?.scope ?? stagedData?.scope ?? null,
        unstaged: displayableGitDiff(unstagedData?.diff),
        staged: displayableGitDiff(stagedData?.diff),
      };
    };
    const resolveRepoRelative = (scope: ReviewFileDiffData['scope'] | null) =>
      scope && !scope.disabledReason && scope.repoRoot
        ? absoluteToWorkdirRelative(filePath, scope.repoRoot) || null
        : null;
    void (async () => {
      let result = await probePath(relativeGitPath);
      if (cancelled) return;
      const repoRelativePath = resolveRepoRelative(result.scope);
      if (!repoRelativePath) {
        setGitDiffs(EMPTY_GIT_DIFFS);
        setPreviewMode('file');
        return;
      }
      if (repoRelativePath !== relativeGitPath) {
        result = await probePath(repoRelativePath);
        if (cancelled) return;
        if (resolveRepoRelative(result.scope) !== repoRelativePath) {
          setGitDiffs(EMPTY_GIT_DIFFS);
          setPreviewMode('file');
          return;
        }
      }
      setGitDiffs({ unstaged: result.unstaged, staged: result.staged });
      if (!result.unstaged && !result.staged) setPreviewMode('file');
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, filePath, relativeGitPath, remoteOrigin, refreshToken, retry]);


  useEffect(() => {
    if (loadState.phase !== 'ready' || targetLine === null || showingCsvTable) return;

    const line = targetLine;
    const scrollKey = `${filePath}:${line}:${renderable.kind}`;
    if (initialLineScrollKeyRef.current === scrollKey) return;

    if (renderable.kind !== 'markdown') {
      const raf = requestAnimationFrame(() => {
        const editor = editorRef.current;
        if (!editor) return;
        editor.scrollToLine(line);
        initialLineScrollKeyRef.current = scrollKey;
      });
      return () => cancelAnimationFrame(raf);
    }

    const raf = requestAnimationFrame(() => {
      const scroller = bodyScrollRef.current;
      if (!scroller) return;

      const entries = Array.from(
        scroller.querySelectorAll<HTMLElement>('[data-source-line]'),
      ).map((el) => ({ el, line: Number(el.getAttribute('data-source-line')) }));
      const target = pickSourceLineAnchor(entries, line)?.el;
      if (target) {
        const targetRect = target.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        scroller.scrollTop = targetRect.top - scrollerRect.top + scroller.scrollTop;
        initialLineScrollKeyRef.current = scrollKey;
      }
    });

    return () => cancelAnimationFrame(raf);
  }, [filePath, loadState.phase, renderable.kind, showingCsvTable, targetLine]);

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(filePath);
      toast.success(t('chat.lightbox.pathCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function copyContent() {
    const text = showingDiff
      ? (activeDiff?.rawPatch ?? '')
      : loadState.phase === 'ready'
        ? loadState.content
        : null;
    if (text === null || (showingDiff && !text)) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('chat.lightbox.contentCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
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
    const res = await window.electronAPI.showItemInFolder({ filePath });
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
      const normalized = normalizeMarkdownImageSrc(target, fileParentDir, true, mediaOrigin);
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
        data-text-lightbox-search-host={!showingDiff && renderable.kind === 'markdown' && !showSource ? '' : undefined}
        className={cn(
          'cursor-auto flex flex-col pt-16',
          collection && 'pb-16',
          PREVIEW_PANEL_CLASS,
        )}
        style={{ ...PREVIEW_PANEL_STYLE, zIndex: 1 }}
      >
        <PreviewHeader
          name={displayName}
          detail={[
            showingDiff ? t(`rightSidebar.review.source.${activeDiffSource}`) : displaySize,
            showingDiff && activeDiff?.kind === 'text'
              ? `+${activeDiff.additions} -${activeDiff.deletions}`
              : null,
            !showingDiff && remoteCopy?.stale ? t('chat.remoteFile.staleBadge') : null,
          ]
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
              {hasGitDiff ? (
                <SegmentedControl
                  density="sm"
                  value={previewMode}
                  onValueChange={(next) => {
                    setPreviewMode(next);
                    if (next === 'diff') setSearch(false);
                  }}
                  aria-label={t('chat.textLightbox.viewModeAria')}
                  options={[
                    { value: 'file', label: t('chat.textLightbox.currentFile') },
                    { value: 'diff', label: t('chat.textLightbox.gitDiff') },
                  ]}
                />
              ) : null}
              {showingDiff && hasUnstagedDiff && hasStagedDiff ? (
                <SegmentedControl
                  density="sm"
                  value={activeDiffSource}
                  onValueChange={setDiffSource}
                  aria-label={t('rightSidebar.review.sourceDropdownAria')}
                  options={[
                    { value: 'unstaged', label: t('rightSidebar.review.source.unstaged') },
                    { value: 'staged', label: t('rightSidebar.review.source.staged') },
                  ]}
                />
              ) : null}
              <PreviewButton
                label={t('attachmentPreview.find')}
                onClick={openSearch}
                disabled={loadState.phase !== 'ready' || showingDiff}
              >
                <Search className="h-4 w-4" />
              </PreviewButton>
              <PreviewButton
                label={t(showingDiff ? 'chat.lightbox.copyContent' : 'chat.textLightbox.copyAll')}
                onClick={copyContent}
                disabled={showingDiff ? !activeDiff?.rawPatch : loadState.phase !== 'ready'}
              >
                <Copy className="h-4 w-4" />
              </PreviewButton>
            </>
          }
          menu={
            <>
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
              {!showingDiff && (renderable.kind === 'markdown' || isCsv) ? (
                <DropdownMenuItem onClick={() => setShowSource((value) => !value)}>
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
              {!showingDiff ? (
                <DropdownMenuItem onClick={() => setLineNumbers((value) => !value)}>
                  <ListOrdered className="mr-2 h-4 w-4" />
                  {t('attachmentPreview.lineNumbers')}
                  {lineNumbers ? ' ✓' : ''}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={copyPath}>
              {t('chat.lightbox.clickToCopyPath')}
            </DropdownMenuItem>
              <DropdownMenuItem onClick={showInFolder}
                  disabled={!localActionsReady}>
                {remoteOrigin ? t('chat.remoteFile.downloadToLocal') : t('chat.lightbox.openInExplorer')}
              </DropdownMenuItem>
            </>
          }
        />

        {search && !showingDiff ? (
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
        {showingDiff && activeDiff ? (
          <div
            data-text-lightbox-git-diff={activeDiffSource}
            className="min-h-0 flex-1 overflow-auto p-4"
          >
            <PlainUnifiedDiff
              diff={activeDiff}
              wordWrap={wordWrap}
              onOpenFile={openInSystem}
            />
          </div>
        ) : (
          <>
        {!contentReady &&
          (showSpinner ? (
            <div
              className={cn(
                'flex flex-1 flex-col items-center justify-center gap-3',
                'text-13 text-[var(--msg-tool-card-chevron)]',
              )}
            >
              <Spinner size={32} className="text-[var(--msg-tool-card-chevron)]" />
              <div>
                {remoteOrigin
                  ? (fetchProgressText ?? t('chat.remoteFile.fetching'))
                  : t('chat.textLightbox.loading')}
              </div>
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
              {t('chat.textLightbox.oversizeBody', { size: oversizeSizeText, limit: oversizeLimitMb })}
            </div>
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
          </div>
        )}

        {contentReady && loadState.phase === 'ready' && isCsv && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface)] px-4 py-1.5">
            <SegmentedControl
              density="sm"
              value={showSource ? 'source' : 'table'}
              onValueChange={(next) => setShowSource(next === 'source')}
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

        {contentReady &&
          loadState.phase === 'ready' &&
          ((renderable.kind === 'text' && !isCsv) || renderable.kind === 'code' || showSource) && (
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
          </>
        )}

        {collection ? <PreviewFooter /> : null}
      </div>
    </div>
  );

  const documentView = createPortal(
    <FocusScope onUnmountAutoFocus={restorePreviewFocus} trapped loop asChild>
      {overlay}
    </FocusScope>, document.body);
  if (/\.(mmd|mermaid)$/i.test(filePath) && loadState.phase === 'ready' && !showSource && !showingDiff)
    return <MarkdownMermaidBlock raw={loadState.content} fullscreen fullscreenFallback={documentView} onClose={handleClose} />;
  return documentView;
}

export const __test_internals = {
  OVERSIZE_LIMIT,
  OVERSIZE_LIMIT_MB,
};
