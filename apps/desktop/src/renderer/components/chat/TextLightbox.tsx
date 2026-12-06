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
import { AttachmentCollectionContext, PreviewHostScope } from './AttachmentCollectionContext';
import { focusAnnotationPreviewForHost } from './messageStreamAnnotationGuard';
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
import { MarkdownRenderer } from './MarkdownRenderer';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

const FileLightbox = lazy(() =>
  import('./FileLightbox').then((module) => ({ default: module.FileLightbox })),
);

interface TextLightboxProps {
  trackPresence?: boolean;
  /** Absolute path of the file being previewed. */
  filePath: string;
  /** Display name shown in the toolbar. Defaults to the path's basename. */
  fileName?: string;
  /** Optional 1-based line number parsed from markdown file references. */
  initialLine?: number;
  /**
   * F6 — focus return target. The lightbox restores keyboard focus to this
   * element when closed (Esc / backdrop click), per spec "关闭后焦点回到入口
   * 元素". Pass the chip <button> ref so the user's tab stop survives the
   * round-trip. Optional: when omitted, focus falls back to document.body.
   */
  triggerRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  /**
   * 「文件已变更」提示(issue #12851):预览期间文件被 Agent 改动时给出,
   * 用户点一下才按 refreshToken 重新读内容。渲染在预览窗右上角。
   */
  changedBadge?: ReactNode;
  /**
   * 递增即重新读一次文件内容。0 = 不额外触发。
   */
  refreshToken?: number;
  /**
   * 刷新结果回报:真的换成了最新内容时回调 true;只拿到历史副本(远端不可达)或读取
   * 失败时回调 false —— 调用方据此决定要不要收起「文件已变更」提示(issue #12851)。
   */
  onRefreshed?: (fresh: boolean) => void;
}

// Renderer-side bytes cap. Mirrors the main-process MAX_PREVIEW_MB; the
// IPC response also carries `limitMb` so dynamic copy stays single-sourced.
const OVERSIZE_LIMIT_MB = 10;
const OVERSIZE_LIMIT = OVERSIZE_LIMIT_MB * 1024 * 1024;
const TEXT_LIGHTBOX_OVERLAY_Z_INDEX = Z_INDEX_LAYERS.fullscreen;

/**
 * Markdown line-scroll anchor selection (pure, unit-tested).
 *
 * Given the `[data-source-line]` markers MarkdownRenderer emits (each carrying
 * the 1-based source line of the block it renders) and a target line, pick the
 * marker to scroll to: the one whose source line is the LARGEST value still
 * `<= targetLine`. That's the block that contains — or most closely precedes —
 * the requested line, since a block starting at line N covers lines until the
 * next marker. Entries with a non-finite line or a line past the target are
 * ignored. Returns null when nothing qualifies (e.g. target is above the first
 * marker), letting the caller fall back to height-based estimation.
 */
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

export function TextLightbox(props: TextLightboxProps) {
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
    <TextDocumentLightbox {...props} />
  ) : (
    <Suspense
      fallback={<LoadingPreview name={props.fileName ?? basename(props.filePath)} onClose={props.onClose} />}
    >
      <FileLightbox {...props} trackPresence={false} />
    </Suspense>
  );
}

function TextDocumentLightbox({ filePath, fileName, initialLine, triggerRef, onClose, changedBadge, refreshToken = 0, onRefreshed }: TextLightboxProps) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  const collection = useContext(ActivePreviewCollection);
  const [isVisible, setIsVisible] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ phase: 'loading' });
  // 远程会话(device-link / SSH):filePath 是远端绝对路径,内容经 chat-file:fetch
  // 取回缓存副本后 READ_CACHED 读取;本机操作(打开 / 定位)一律对副本进行。
  // 聊天流外(文件浏览器等)context 是 local 默认值 → 走原有本机读取,零变化。
  const sessionFileCtx = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(sessionFileCtx.origin) ? sessionFileCtx.origin : null;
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
  // text-lightbox-trigger-extension F1: links in the previewed markdown
  // resolve relative to the previewed file's own directory, not the chat
  // session cwd. Pure-string parent-dir derivation so we don't need IPC.
  const fileParentDir = useMemo(() => {
    const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    if (idx < 0) return filePath;
    // POSIX root case: '/x.md' → idx=0, slice(0,0)='' loses the root.
    // Preserve '/' so resolveLocalPath keeps cwd semantics correct.
    if (idx === 0) return filePath.startsWith('/') ? '/' : filePath.slice(0, 1);
    return filePath.slice(0, idx);
  }, [filePath]);

  const [showSpinner, setShowSpinner] = useState(false);
  // onRefreshed 用 ref 往下传:调用方给的是内联函数时不会把取回流程重跑一遍。
  const onRefreshedRef = useRef(onRefreshed);
  onRefreshedRef.current = onRefreshed;

  const targetLine = initialLine != null && Number.isFinite(initialLine) && initialLine >= 1
    ? Math.floor(initialLine)
    : null;
  // Citation line numbers refer to physical source lines, not parsed table rows.
  const csvTargetLine = isCsv ? targetLine : null;
  const [showSource, setShowSource] = useState(csvTargetLine !== null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the view when opening another file.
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
  const textHostGuardActive =
    !showSource &&
    (renderable.kind === 'markdown' || /\.(mmd|mermaid)$/i.test(filePath));
  const leaveMarkdownView = useCallback((leave: () => void) => {
    if (textHostGuardActive && focusAnnotationPreviewForHost(filePath)) return;
    leave();
  }, [filePath, textHostGuardActive]);
  const openSearch = () => {
    leaveMarkdownView(() => {
      setShowSource(true);
      setSearch(true);
    });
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
  // 远端会话:「定位 / 系统打开」操作的是缓存副本,副本未取回前按钮置灰,
  // 避免点击静默无响应(本地会话恒可用,行为不变)。
  const localActionsReady = !remoteOrigin || remoteCopy !== null;

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    if (textHostGuardActive && focusAnnotationPreviewForHost(filePath)) return;
    isClosingRef.current = true;
    setIsVisible(false);
    // F6 focus return: restore focus to the trigger chip BEFORE the parent
    // unmounts the lightbox. Wrapping in setTimeout (matched to the fade-out
    // duration) keeps the visual close + focus return in lockstep, mirroring
    // ImageLightbox's pattern. Guard against the trigger having been removed
    // from the DOM in the interim (e.g. message stream re-rendered).
    setTimeout(() => {
      const trigger = triggerRef?.current;
      if (trigger && document.contains(trigger)) {
        try {
          trigger.focus({ preventScroll: true });
        } catch {
          /* noop */
        }
      }
      onClose();
    }, 200);
  }, [filePath, onClose, textHostGuardActive, triggerRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: filePath/initialLine 需要触发滚动状态重置。
  useEffect(() => {
    initialLineScrollKeyRef.current = null;
  }, [filePath, initialLine]);

  // Trigger fade-in on mount (mirrors ImageLightbox)
  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Rendered Markdown delegates to the shared search host. Source/plain text
  // owns editor search; the claim makes global window-capture find yield first.
  useEffect(acquireFindInPage, []);
  const isCovered = useCallback(() => !overlayRef.current || isLightboxCovered(overlayRef.current) ||
    overlayRef.current.contains(document.fullscreenElement), []);
  useAppShortcut('find-in-page', (event) => {
    if (event.defaultPrevented || event.keyCode === 229 || isCovered() ||
        (renderable.kind === 'markdown' && !showSource)) return false;
    leaveMarkdownView(() => {
      setShowSource(true);
      setSearch(true);
      queueMicrotask(() => {
        searchInput.current?.focus();
        searchInput.current?.select();
      });
    });
    return true;
  }, { stopImmediate: true });

  // Escape runs after menus/tooltips have claimed it.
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
      // Chromium may exit fullscreen before delivering this same keydown,
      // even with find closed. Preserve the document in either event order.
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
  }, [handleClose, search]);

  // F6: Scroll lock on the message stream's scroll container.
  // Same selector ImageLightbox uses; keeping it in sync prevents the page
  // behind the overlay from scrolling under wheel/touchpad input.
  useEffect(() => {
    const container = document.querySelector('[data-scroll-container]') as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

  // 1-second grace period before showing the loading spinner. If content
  // becomes ready within 1s the user sees it directly ("instant open").
  // Otherwise the spinner appears to communicate work is still in progress.
  useEffect(() => {
    if (contentReady) return;
    const timer = setTimeout(() => setShowSpinner(true), 1000);
    return () => clearTimeout(timer);
  }, [contentReady]);

  // F4 / F5: load file on mount. Threshold + limit value come from the IPC
  // response so we don't have to re-statically encode the MB number in two places.
  useEffect(() => {
    let cancelled = false;
    setLoadState({ phase: 'loading' });
    setFetchProgressText(null);
    const progress = remoteOrigin ? observeFileTransferProgressText(setFetchProgressText) : null;
    // 只有刷新才回报结果:首次打开时提示本来就没出现,回报没有意义。
    const reportRefresh = (fresh: boolean) => {
      if (refreshToken > 0) onRefreshedRef.current?.(fresh);
    };
    (async () => {
      try {
        // 远程:先取回缓存副本(同 identity 与侧边栏共享,命中秒回),再读副本。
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
            // stale 兜底副本 size 未知(-1):以内容长度近似,只影响工具栏展示。
            const size = fetched.size >= 0 ? fetched.size : read.content.length;
            setLoadState({ phase: 'ready', content: read.content, size });
            // stale = 远端不可达,手上只有历史副本:不算刷新成功。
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

  // F3 toolbar：点击文件名复制完整路径；F4：点击右侧 Copy 复制全文。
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

  // 远程会话:系统打开对**本地缓存副本**进行(远端路径在本机无意义,直呼
  // openPath 是误开本机同路径文件的隐患),定位改为「下载到本地」(落到系统下载
  // 文件夹);copyPath 仍复制远端原始路径(用户要的是"这个文件在远端哪里")。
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

  // Determine displayed size for toolbar — prefer the latest known size.
  // During the Loading phase we render an em-dash ("—") as a stable
  // placeholder so the Toolbar size slot doesn't shift width when the read
  // resolves. Matches design node `PSTiX` in the Loading frame.
  const displaySize =
    loadState.phase === 'ready' || loadState.phase === 'oversize'
      ? formatBytes(loadState.size)
      : loadState.phase === 'loading'
        ? '—'
        : null;

  const showOversize = loadState.phase === 'oversize';
  const oversizeSizeText = showOversize ? formatBytes(loadState.size) : '';
  const oversizeLimitMb = showOversize ? loadState.limitMb : OVERSIZE_LIMIT_MB;

  // Derive document-level image gallery for Markdown preview so clicking any
  // image (including carousel slides) opens ImageLightbox with ←/→ navigation
  // across the document's images.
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
      {/* 遮罩在根节点的层叠上下文里,压在预览窗(zIndex 1)之下。 */}
      <PreviewScrim onClose={handleClose} zIndex={0} />
      {/* F3: Doc Card — clicks inside MUST NOT close (per F6 异常流). */}
      <div
        data-text-lightbox-card
        data-text-lightbox-search-host={renderable.kind === 'markdown' && !showSource ? '' : undefined}
        className={cn(
          'cursor-auto flex flex-col pt-16',
          collection && 'pb-16',
          PREVIEW_PANEL_CLASS,
        )}
        style={{ ...PREVIEW_PANEL_STYLE, zIndex: 1 }}
      >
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
                <DropdownMenuItem
                  onClick={() =>
                    isCsv
                      ? setShowSource((value) => !value)
                      : leaveMarkdownView(() => setShowSource((value) => !value))
                  }
                >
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
              <DropdownMenuItem onClick={showInFolder}
                  disabled={!localActionsReady}>
                {remoteOrigin ? t('chat.remoteFile.downloadToLocal') : t('chat.lightbox.openInExplorer')}
              </DropdownMenuItem>
            </>
          }
        />

        {search ? (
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
        {/* Body */}
        {!contentReady &&
          (showSpinner ? (
            // 1 秒宽限期后再显示 spinner：快速打开保持即时感，慢加载仍能反馈进度。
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
            // Grace period — card is open but body is empty; keeps the
            // toolbar visible so the user knows the window responded.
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
          // F5: 超限状态包含警告图标、标题、动态容量说明和单个 CTA。
          // 文案统一走 i18n，CTA 继续使用 --lightbox-cta-* token，确保各主题对比度稳定。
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
            // Markdown body — same MarkdownRenderer used by chat bubbles, so the
            // visual (headings, tables, fenced code, GFM checklists) stays in
            // lockstep. Wrapper owns scroll + padding because MarkdownRenderer
            // emits flow content with its own margins.
            <div
              ref={bodyScrollRef}
              data-text-lightbox-search-root
              className={cn(
                'flex-1 overflow-y-auto overflow-x-hidden',
                'text-14 leading-[1.6]',
                'text-[var(--msg-tool-card-text)]',
                'select-text',
                // 文稿弹窗是阅读视图,代码块横向滚动条不利于阅读 —
                // 覆写 MarkdownRenderer 默认的 overflow-x-auto,改为软换行。
                // 仅作用于本弹窗作用域,聊天气泡仍保持原行为。
                '[&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_pre]:overflow-x-visible',
                // 两侧 gutter 常驻,避免滚动条出现时 mx-auto 居中相对
                // "扣掉滚动条后的可用宽度"导致整列偏左。
                '[scrollbar-gutter:stable_both-edges]',
              )}
            >
              <div className="mx-auto max-w-5xl px-6 py-5">
                <AttachmentCollectionContext.Provider value={null}>
                  <ImageGalleryContext.Provider value={documentGalleryImages}>
                    <ImageGalleryScopeContext.Provider value={filePath}>
                      <PreviewHostScope.Provider value={filePath}>
                        <MarkdownRenderer
                        workingDir={fileParentDir}
                        content={loadState.content}
                        emitSourceLines={initialLine != null}
                        remoteMediaOrigin={previewRemoteMediaOrigin}
                        enableDocumentGallery
                        gallerySection={filePath}
                        />
                      </PreviewHostScope.Provider>
                    </ImageGalleryScopeContext.Provider>
                  </ImageGalleryContext.Provider>
                </AttachmentCollectionContext.Provider>
              </div>
            </div>
          )}

        {collection ? <PreviewFooter /> : null}
      </div>
    </div>
  );

  const documentView = createPortal(
    <FocusScope onUnmountAutoFocus={restorePreviewFocus} trapped loop asChild>
      {overlay}
    </FocusScope>, document.body);
  if (/\.(mmd|mermaid)$/i.test(filePath) && loadState.phase === 'ready' && !showSource)
    return (
      <PreviewHostScope.Provider value={filePath}>
        <MarkdownMermaidBlock
          raw={loadState.content}
          fullscreen
          fullscreenFallback={documentView}
          onClose={handleClose}
        />
      </PreviewHostScope.Provider>
    );
  return documentView;
}

export const __test_internals = {
  OVERSIZE_LIMIT,
  OVERSIZE_LIMIT_MB,
};
