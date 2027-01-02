import { ErrorNotice } from '@/components/ui/error-notice';
import { DownloadRing } from '@/components/ui/download-meter';

import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from 'react';
import { createPortal } from 'react-dom';
import { ListTree, Save, Table2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';
import { createFileTransferProgressValues } from '@/lib/fileTransferProgress';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  acquireFindInPage,
  getTextPreviewHost,
} from '@/components/find-in-page/findInPageOwnership';
import { useAppShortcut, useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import {
  PlaintextEditor,
  type PlaintextEditorHandle,
} from '@/components/markdown/PlaintextEditor';
import { MermaidLightboxHost } from '@/components/markdown/MermaidLightboxHost';
import { MermaidSourceEditorHost } from '@/components/markdown/MermaidSourceEditor';
import { MarkdownImageLightboxHost } from '@/components/markdown/MarkdownImageLightboxHost';
import { RemoteFileWaiting } from '@/components/chat/RemoteFileWaiting';
import { SelectionQuoteButton } from '@/components/chat/SelectionQuoteButton';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { resolveLocalPath, toLocalFileUrl } from '@/lib/localPathResolver';
import { freshMediaUrl } from '../../../../shared/mediaReload';
import { rewriteToRemoteMedia, type RemoteMediaOrigin } from '../../../../shared/remoteMediaUrl';
import { imageThumbnailUrl, remoteVideoCoverUrl } from '@/lib/mediaThumbnail';
import { FIRST_FRAME_TIMEOUT_MS, releaseMediaElement } from '@/lib/remoteVideoPlayback';
import { detectRenderable } from '@/lib/textPreview';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { FileContent, VideoStreamActions } from './hooks/useFileContent';
import { useDelayedFlag } from './hooks/useDelayedFlag';
import { DrawioPreview } from './DrawioPreview';
import { ImagePreview } from './ImagePreview';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';
import { DocSearchBar } from './DocSearchBar';
import { isProjectSearchEscape } from './search/projectSearchEscape';
import { getActiveFileBodyHandle, setActiveFileBodyHandle } from './lib/activeFileBodyHandle';
import { fileContentScope, invalidateCachedFile } from './lib/fileContentCache';
import { loadFileScroll, saveFileScroll } from './lib/fileScrollStore';
import { remoteVideoStreamUrl } from './lib/remoteVideoStream';
import { isVideoPath } from './lib/videoExt';
import { basename, formatBytes, formatMtime, joinPath, toOsAbsolutePath } from './lib/fileMeta';
import { OpenInSystemActions } from './OpenInSystemActions';
import { isDrawioPath } from './lib/drawioExt';
import { isImagePath } from './lib/imageExt';
import { isPdfPath } from './lib/pdfExt';
import { isDocxPath } from './lib/docxExt';
import {
  delimiterForSpreadsheetPath,
  isCsvPath,
  isXlsxPath,
} from './lib/spreadsheetExt';
import { parseDelimitedPreview } from './lib/csvParser';
import { SpreadsheetTable } from './SpreadsheetTable';
import { XlsxPreview } from './XlsxPreview';
import { DocxPreview } from './DocxPreview';
import { MarkdownOutlinePanel } from './MarkdownOutlinePanel';
import {
  AUTO_SHOW_OUTLINE_MIN_HEADINGS,
  OUTLINE_RAIL_MIN_CONTAINER_WIDTH,
  OUTLINE_TOGGLE_MIN_HEADINGS,
  extractMarkdownHeadings,
  findActiveHeadingLine,
  type MarkdownHeading,
} from './lib/markdownOutline';
import { shouldConsumeStaleSearchJump } from './lib/fileSelectionParams';
import {
  createMarkdownAutosave,
  normalizeBaseline,
  type MarkdownAutosaveHandle,
} from './lib/markdownAutosave';
import { registerUnsentWork } from '@/lib/unsentWork';

const LazyPdfPreview = lazy(() =>
  import('./PdfPreview').then((module) => ({ default: module.PdfPreview })),
);

function PdfPreview(props: ComponentProps<typeof LazyPdfPreview>) {
  return (
    <Suspense fallback={null}>
      <LazyPdfPreview {...props} />
    </Suspense>
  );
}

const MARKDOWN_AUTOSAVE_DELAY_MS = 900;
const MARKDOWN_AUTOSAVE_PAUSED_BADGE_DELAY_MS = 1_500;
const CONTEXT_MENU_VIEWPORT_PADDING = 8;
const CONTEXT_MENU_ESTIMATED_WIDTH = 168;
const CONTEXT_MENU_ESTIMATED_HEIGHT = 40;

function remoteSourceIdentity(
  remoteHostId: string | null | undefined,
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
  dataOwner: ReturnType<typeof getDataOwnerGeneration>,
): string | null {
  if (!remoteHostId && !deviceId) return null;
  return JSON.stringify([
    remoteHostId ?? null,
    deviceId ?? null,
    sessionId ?? null,
    dataOwner.dataOwnerId,
    dataOwner.generation,
  ]);
}

function remoteDocumentIdentity(
  workdir: string,
  relPath: string | null | undefined,
  cachedRelPath: string,
): string | null {
  if (!workdir || !cachedRelPath) return null;
  return JSON.stringify([workdir, relPath ?? null, cachedRelPath]);
}

function getContextMenuPosition(x: number, y: number): { x: number; y: number } {
  const maxX = Math.max(
    CONTEXT_MENU_VIEWPORT_PADDING,
    window.innerWidth - CONTEXT_MENU_ESTIMATED_WIDTH - CONTEXT_MENU_VIEWPORT_PADDING,
  );
  const maxY = Math.max(
    CONTEXT_MENU_VIEWPORT_PADDING,
    window.innerHeight - CONTEXT_MENU_ESTIMATED_HEIGHT - CONTEXT_MENU_VIEWPORT_PADDING,
  );
  return {
    x: Math.min(Math.max(CONTEXT_MENU_VIEWPORT_PADDING, x), maxX),
    y: Math.min(Math.max(CONTEXT_MENU_VIEWPORT_PADDING, y), maxY),
  };
}

export interface FileBodyViewProps {
  workdir: string;
  visible?: boolean;
  autosaveReady?: boolean;
  remoteHostId?: string | null;
  deviceId?: string | null;
  sessionId?: string;
  relPath: string | null;
  content: FileContent;
  allowEdit?: boolean;
  onSaved?: (data: {
    content: string;
    size: number;
    mtimeMs: number;
    truncated: boolean;
    resolvedPath?: string;
  }) => void;
  onPdfRenderStateChange?: (failed: boolean, target: { relPath: string; cachePath?: string }) => void;
  remoteCopyIdentity?: { sourceId: string; documentId: string } | null;
  videoStream?: VideoStreamActions;
  jumpQuery?: string | null;
  jumpLine?: number | null;
  onSearchJumpConsumed?: () => void;
}

export interface FileBodyHandle {
  isDirty(): boolean;
  save(): Promise<boolean>;
}

export const FileBodyView = forwardRef<FileBodyHandle, FileBodyViewProps>(function FileBodyView(
  {
    workdir,
    remoteHostId = null,
    deviceId = null,
    sessionId,
    relPath,
    content,
    onSaved,
    onPdfRenderStateChange,
    remoteCopyIdentity = null,
    videoStream,
    allowEdit = true,
    visible = true,
    autosaveReady = true,
    jumpQuery,
    jumpLine,
    onSearchJumpConsumed,
  },
  ref,
) {
  const { t } = useTranslation();
  const dataOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const saveFileShortcut = useAppShortcutDisplay('save-file');
  const bodyRootRef = useRef<HTMLDivElement>(null);
  const showContentSpinner = useDelayedFlag(content.kind === 'loading');
  const [editMode, setEditMode] = useState(false);
  const [svgSource, setSvgSource] = useState(false);
  const [svgDraft, setSvgDraft] = useState<string | null>(null);
  const [csvSource, setCsvSource] = useState(false);
  const [csvDraft, setCsvDraft] = useState<string | null>(null);
  const [markdownDraft, setMarkdownDraft] = useState<string | null>(null);
  const markdownOutlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [outlineRailPref, setOutlineRailPref] = useState<'auto' | 'open' | 'closed'>('auto');
  const [outlinePopoverOpen, setOutlinePopoverOpen] = useState(false);
  const [activeHeadingLine, setActiveHeadingLine] = useState<number | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);
  const headingsRef = useRef<readonly MarkdownHeading[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const saveTargetRef = useRef({});
  const saveInFlightRef = useRef<{
    target: object;
    promise: Promise<boolean>;
    queuedManualSave?: Promise<boolean>;
  } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const editorRef = useRef<PlaintextEditorHandle>(null);
  const getSelectedSourceText = useCallback(
    () => editorRef.current?.getSelectionText() ?? null,
    [],
  );
  const getSelectedSourceLineRange = useCallback(
    () => editorRef.current?.getSelectionLineRange() ?? null,
    [],
  );
  const initialContentRef = useRef('');
  const initialResolvedPathRef = useRef<string | undefined>(undefined);
  const initialContentNormalizedRef = useRef('');
  const latestDiskRef = useRef<Extract<FileContent, { kind: 'text' }> | null>(null);
  const confirmedExternalContentRef = useRef<{ content: string; fromPreSaveRead: boolean } | null>(null);
  const externalWarningActiveRef = useRef(false);
  const inFlightWriteContentRef = useRef<string | null>(null);

  const setBaseline = useCallback((raw: string, resolvedPath?: string, keepExternalWarning = false) => {
    initialResolvedPathRef.current = resolvedPath;
    initialContentRef.current = raw;
    initialContentNormalizedRef.current = normalizeBaseline(raw);
    confirmedExternalContentRef.current = null;
    if (!keepExternalWarning && externalWarningActiveRef.current) {
      externalWarningActiveRef.current = false;
      setSaveError(null);
    }
  }, []);

  useLayoutEffect(() => {
    saveTargetRef.current = {};
    savingRef.current = false;
    confirmedExternalContentRef.current = null;
    externalWarningActiveRef.current = false;
    inFlightWriteContentRef.current = null;
    setSaving(false);
    return () => { saveTargetRef.current = {}; };
  }, [workdir, remoteHostId, deviceId, relPath]);

  const hasUnsavedEdits = useCallback(() => {
    if (editorRef.current?.hasPendingChanges?.()) return true;
    const value = editorRef.current?.getValue();
    return value != null && normalizeBaseline(value) !== initialContentNormalizedRef.current;
  }, []);
  useEffect(() => registerUnsentWork('file-edit', () => savingRef.current || hasUnsavedEdits()), [hasUnsavedEdits]);

  const writeToDiskRef = useRef<((opts?: { silent?: boolean; guardExternalChange?: boolean; skipSaveRead?: boolean }) => Promise<boolean>) | null>(null);
  const saveReadRef = useRef<{ target: object; promise: Promise<boolean> } | null>(null);
  const autosaveRef = useRef<MarkdownAutosaveHandle | null>(null);
  if (autosaveRef.current === null) {
    autosaveRef.current = createMarkdownAutosave({
      delayMs: MARKDOWN_AUTOSAVE_DELAY_MS,
      isSaving: () => savingRef.current,
      save: () => {
        void writeToDiskRef.current?.({ silent: true, guardExternalChange: true });
      },
    });
  }
  const autosave = autosaveRef.current;
  useLayoutEffect(() => {
    autosave.setPaused(!visible || !autosaveReady);
  }, [autosave, autosaveReady, visible]);

  const [barVisible, setBarVisible] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchActive, setSearchActive] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchRunRef = useRef<{ query: string; total: number } | null>(null);
  const lastJumpKeyRef = useRef<string | null>(null);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const menuInsertPointRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (menuPos === null) return;

    const closeMenu = () => {
      setMenuPos(null);
      menuInsertPointRef.current = null;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };

    window.addEventListener('pointerdown', closeMenu);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', closeMenu);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuPos]);

  const lastInitRelPathRef = useRef<string | null>(null);

  useEffect(() => {
    setEditMode(false);
    setSvgSource(false);
    setSvgDraft(null);
    setCsvSource(false);
    setCsvDraft(null);
    setMarkdownDraft(null);
    if (markdownOutlineTimerRef.current !== null) {
      clearTimeout(markdownOutlineTimerRef.current);
      markdownOutlineTimerRef.current = null;
    }
    setOutlinePopoverOpen(false);
    setActiveHeadingLine(null);
    setDirty(false);
    setSaveError(null);
    confirmedExternalContentRef.current = null;
    externalWarningActiveRef.current = false;
    inFlightWriteContentRef.current = null;
    autosave.cancel();
    setBarVisible(false);
    setSearchQuery('');
    setSearchActive(0);
    setSearchTotal(0);
    setSearchTruncated(false);
    editorRef.current?.search.clear();
    searchRunRef.current = null;
    lastJumpKeyRef.current = null;
    setMenuPos(null);
    lastInitRelPathRef.current = null;
  }, [relPath, autosave]);

  const isSvg = !!relPath && /\.svg$/i.test(relPath) && !isDrawioPath(relPath);
  const showSvgPreview = isSvg && !svgSource;
  const isCsv = !!relPath && isCsvPath(relPath);
  const showCsvPreview = isCsv && !csvSource;
  const csvSourceText =
    showCsvPreview && content.kind === 'text'
      ? dirty && csvDraft !== null
        ? csvDraft
        : content.content
      : null;
  const [csvPreview, setCsvPreview] = useState<{
    workdir: string;
    relPath: string;
    text: string;
    table: ReturnType<typeof parseDelimitedPreview>;
  } | null>(null);
  const sameCsvFile = csvPreview?.workdir === workdir && csvPreview.relPath === relPath;
  if (visible && relPath && csvSourceText !== null && (!sameCsvFile || csvPreview.text !== csvSourceText)) {
    setCsvPreview({
      workdir,
      relPath,
      text: csvSourceText,
      table: parseDelimitedPreview(csvSourceText, { delimiter: delimiterForSpreadsheetPath(relPath) }),
    });
  } else if (csvPreview && !sameCsvFile) {
    setCsvPreview(null);
  }
  const csvTable = showCsvPreview && sameCsvFile ? csvPreview.table : null;
  const isText = content.kind === 'text';
  const isTruncated = content.kind === 'text' && content.truncated;
  const isNotUtf8 = content.kind === 'text' && content.notUtf8 === true;
  const canEdit = allowEdit && relPath !== null && isText && !isTruncated && !isNotUtf8;
  const isMarkdown =
    relPath !== null && detectRenderable(relPath).kind === 'markdown';
  const alwaysEdit = canEdit;
  const markdownAutosavePausedWithEdits = isMarkdown && canEdit && dirty && !autosaveReady;
  const markdownBadgeScope = `${workdir}\0${remoteHostId ?? ''}\0${deviceId ?? ''}\0${relPath ?? ''}`;
  const [markdownBadgeShownScope, setMarkdownBadgeShownScope] = useState<string | null>(null);

  useEffect(() => {
    setMarkdownBadgeShownScope(null);
    if (!markdownAutosavePausedWithEdits) return;
    const timer = window.setTimeout(() => {
      setMarkdownBadgeShownScope(markdownBadgeScope);
    }, MARKDOWN_AUTOSAVE_PAUSED_BADGE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [markdownAutosavePausedWithEdits, markdownBadgeScope]);

  const showMarkdownPausedUnsaved =
    markdownAutosavePausedWithEdits && markdownBadgeShownScope === markdownBadgeScope;

  const markdownOutlineSource =
    isMarkdown && content.kind === 'text' ? (markdownDraft ?? content.content) : '';
  const markdownHeadings = useMemo(
    () => (markdownOutlineSource ? extractMarkdownHeadings(markdownOutlineSource) : []),
    [markdownOutlineSource],
  );
  headingsRef.current = markdownHeadings;
  const hasOutline = isMarkdown && markdownHeadings.length >= OUTLINE_TOGGLE_MIN_HEADINGS;
  const isWideForOutline = bodyWidth >= OUTLINE_RAIL_MIN_CONTAINER_WIDTH;
  const showOutlineRail =
    hasOutline &&
    isWideForOutline &&
    (outlineRailPref === 'open' ||
      (outlineRailPref === 'auto' && markdownHeadings.length >= AUTO_SHOW_OUTLINE_MIN_HEADINGS));
  const showOutlineToggle = !barVisible && hasOutline && !showOutlineRail;
  const showOutlinePopover =
    visible && hasOutline && !isWideForOutline && outlinePopoverOpen && !barVisible;

  useLayoutEffect(() => {
    if (!hasOutline) {
      setBodyWidth(0);
      return;
    }
    if (!visible) return;
    const el = bodyRootRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth || el.getBoundingClientRect().width);
      if (next > 0) {
        setBodyWidth((prev) => (prev === next ? prev : next));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasOutline, visible, relPath, content.kind]);

  useEffect(() => {
    if (!visible || isWideForOutline || barVisible || !hasOutline) {
      setOutlinePopoverOpen(false);
    }
  }, [visible, isWideForOutline, barVisible, hasOutline]);

  const handleSelectOutlineHeading = useCallback((line: number) => {
    editorRef.current?.scrollToLine(line);
    setActiveHeadingLine(line);
    setOutlinePopoverOpen(false);
  }, []);

  useEffect(() => {
    return () => {
      autosave.cancel();
      if (markdownOutlineTimerRef.current !== null) {
        clearTimeout(markdownOutlineTimerRef.current);
        markdownOutlineTimerRef.current = null;
      }
    };
  }, [autosave]);

  useLayoutEffect(() => {
    if (content.kind === 'text') {
      latestDiskRef.current = content;
    }
  }, [content]);

  useEffect(() => {
    if (dirty || editorRef.current?.hasPendingChanges?.()) return;
    if (editMode && !alwaysEdit && !isNotUtf8) return;
    if (content.kind !== 'text') return;
    const editor = editorRef.current;
    if (!editor) return;
    const normalize = (s: string) => s.replace(/\r\n/g, '\n');
    if (normalize(editor.getValue()) === normalize(content.content)) {
      setBaseline(content.content, content.resolvedPath);
      return;
    }
    setBaseline(content.content, content.resolvedPath);
    if (isMarkdown) setMarkdownDraft(null);
    editor.setValue(content.content);
  }, [content, editMode, dirty, alwaysEdit, isNotUtf8, isMarkdown, setBaseline]);

  useEffect(() => {
    if (!alwaysEdit) return;
    if (content.kind !== 'text') return;
    if (lastInitRelPathRef.current === relPath) return;
    lastInitRelPathRef.current = relPath;
    setBaseline(content.content, content.resolvedPath);
    setDirty(false);
    setEditMode(true);
  }, [alwaysEdit, content, relPath, setBaseline]);

  useEffect(() => {
    const disk = latestDiskRef.current;
    if (content.kind !== 'text' || !disk || !relPath || disk.relPath !== relPath) return;
    if (lastInitRelPathRef.current !== relPath) return;
    const diskNormalized = normalizeBaseline(disk.content);
    const targetChanged =
      initialResolvedPathRef.current !== undefined &&
      disk.resolvedPath !== undefined &&
      initialResolvedPathRef.current !== disk.resolvedPath;
    if (
      !targetChanged &&
      inFlightWriteContentRef.current !== null &&
      diskNormalized === inFlightWriteContentRef.current
    ) {
      return;
    }
    if (
      confirmedExternalContentRef.current !== null &&
      confirmedExternalContentRef.current.content !== diskNormalized
    ) {
      confirmedExternalContentRef.current = null;
    }
    const externalChanged = diskNormalized !== initialContentNormalizedRef.current;
    if (!targetChanged && !externalChanged) {
      confirmedExternalContentRef.current = null;
      if (externalWarningActiveRef.current) {
        externalWarningActiveRef.current = false;
        setSaveError(null);
      }
      return;
    }
    if (!visible || !autosaveReady || !dirty || !allowEdit || !editMode || isNotUtf8) return;
    const msg = targetChanged
      ? t('ccAgent.workdirBrowse.fileBody.targetChanged')
      : isMarkdown
        ? t('ccAgent.workdirBrowse.fileBody.externalChangeBlocked')
        : t('ccAgent.workdirBrowse.fileBody.externalChangeManualBlocked');
    externalWarningActiveRef.current = true;
    setSaveError(msg);
  }, [allowEdit, autosaveReady, content, dirty, editMode, isMarkdown, isNotUtf8, relPath, t, visible]);

  const handleEditorScroll = useCallback(
    (top: number, line: number | null, offset: number | null) => {
      if (!relPath) return;
      saveFileScroll(workdir, relPath, { top, line, offset });
      if (headingsRef.current.length > 0) {
        const nextActive = findActiveHeadingLine(headingsRef.current, line);
        setActiveHeadingLine((prev) => (prev === nextActive ? prev : nextActive));
      }
    },
    [workdir, relPath],
  );

  const writeToDisk = useCallback(async (opts?: {
    silent?: boolean;
    guardExternalChange?: boolean;
    skipSaveRead?: boolean;
  }): Promise<boolean> => {
    if (!allowEdit) return true;
    if (!relPath) return true;
    const target = saveTargetRef.current;
    const pending = saveInFlightRef.current;
    if (pending?.target === target) {
      const afterWrite = async () => {
        await pending.promise.catch(() => false);
        if (saveTargetRef.current !== target) return false;
        const retryOpts = opts?.skipSaveRead ? { ...opts, skipSaveRead: false } : opts;
        return writeToDiskRef.current?.(retryOpts) ?? false;
      };
      if (opts?.silent) return afterWrite();
      pending.queuedManualSave ??= afterWrite();
      return pending.queuedManualSave;
    }
    if (!opts?.silent) editorRef.current?.flushPendingChanges?.();
    const editorValue = editorRef.current?.getValue();
    if (editorValue == null) return true;
    const original = initialContentRef.current;
    const originalNormalized = normalizeBaseline(original);
    if (!savingRef.current && normalizeBaseline(editorValue) === originalNormalized) {
      const stillDirty = hasUnsavedEdits();
      setDirty(stillDirty);
      return !stillDirty;
    }
    const needsFreshConfirmation = visible && !autosaveReady && confirmedExternalContentRef.current?.fromPreSaveRead;
    if (!opts?.silent && !opts?.skipSaveRead && (!visible || needsFreshConfirmation)) {
      if (saveReadRef.current?.target === target) return saveReadRef.current.promise;
      const entry = { target } as { target: object; promise: Promise<boolean> };
      const clear = () => {
        if (saveReadRef.current === entry) saveReadRef.current = null;
      };
      entry.promise = (async () => {
        const diskBeforeRead = latestDiskRef.current;
        const res = await fileBrowserApiFor(deviceId).readFile({ workdir, relPath, remoteHostId }).catch(() => null);
        const latest = latestDiskRef.current;
        const diskChanged = latest !== diskBeforeRead && (latest === null || diskBeforeRead === null ||
          latest.mtimeMs !== diskBeforeRead.mtimeMs || latest.content !== diskBeforeRead.content ||
          latest.resolvedPath !== diskBeforeRead.resolvedPath);
        if (saveTargetRef.current !== target || diskChanged) {
          clear();
          return false;
        }
        if (res?.ok && res.data.relPath === relPath && !res.data.truncated && !res.data.notUtf8) {
          latestDiskRef.current = { ...res.data, kind: 'text' };
          invalidateCachedFile(fileContentScope(workdir, remoteHostId, deviceId), relPath);
        } else if (confirmedExternalContentRef.current !== null) {
          clear();
          return false;
        }
        const writePromise = writeToDiskRef.current?.({ ...opts, skipSaveRead: true }) ?? Promise.resolve(false);
        clear();
        return await writePromise;
      })();
      saveReadRef.current = entry;
      void entry.promise.then(clear, clear);
      return entry.promise;
    }
    const diskAtStart = latestDiskRef.current;
    const targetChanged =
      initialResolvedPathRef.current !== undefined &&
      diskAtStart?.resolvedPath !== undefined &&
      initialResolvedPathRef.current !== diskAtStart.resolvedPath;
    const externalDiskNormalized = normalizeBaseline(diskAtStart?.content ?? '');
    const externalChanged = externalDiskNormalized !== originalNormalized;
    if (opts?.guardExternalChange && (targetChanged || externalChanged)) {
      const msg = targetChanged
        ? t('ccAgent.workdirBrowse.fileBody.targetChanged')
        : t('ccAgent.workdirBrowse.fileBody.externalChangeBlocked');
      externalWarningActiveRef.current = true;
      setSaveError(msg);
      toast.error(t('ccAgent.workdirBrowse.fileBody.saveFailed', { message: msg }));
      return false;
    }
    if (isNotUtf8) {
      const message = t('ccAgent.workdirBrowse.fileBody.notUtf8');
      externalWarningActiveRef.current = false;
      setSaveError(message);
      toast.error(t('ccAgent.workdirBrowse.fileBody.saveFailed', { message }));
      return false;
    }
    if (
      !opts?.guardExternalChange &&
      !targetChanged &&
      externalChanged &&
      confirmedExternalContentRef.current?.content !== externalDiskNormalized
    ) {
      confirmedExternalContentRef.current = {
        content: externalDiskNormalized,
        fromPreSaveRead: opts?.skipSaveRead === true,
      };
      const msg = t('ccAgent.workdirBrowse.fileBody.externalChangeManualBlocked');
      externalWarningActiveRef.current = true;
      setSaveError(msg);
      toast.error(t('ccAgent.workdirBrowse.fileBody.saveFailed', { message: msg }));
      return false;
    }
    const originalUsesCRLF = original.includes('\r\n');
    const next = originalUsesCRLF
      ? editorValue.replace(/\r?\n/g, '\r\n')
      : editorValue;
    const nextNormalized = normalizeBaseline(next);
    const isCurrent = () => saveTargetRef.current === target;
    const expectedResolvedPath = initialResolvedPathRef.current;
    setSaving(true);
    savingRef.current = true;
    inFlightWriteContentRef.current = nextNormalized;
    externalWarningActiveRef.current = false;
    setSaveError(null);
    const run = (async () => {
      try {
        const res = await fileBrowserApiFor(deviceId).writeFile({
          workdir,
          remoteHostId,
          relPath,
          content: next,
          expectedResolvedPath,
        });
        if (!res.ok) {
          const isTargetChangedError = res.message.includes('FILE_TARGET_CHANGED');
          const message = isTargetChangedError
            ? t('ccAgent.workdirBrowse.fileBody.targetChanged')
            : res.message.includes('FILE_NOT_UTF8')
              ? t('ccAgent.workdirBrowse.fileBody.notUtf8')
              : res.message.includes('FILE_ACCESS_ACL')
                ? t('ccAgent.workdirBrowse.fileBody.accessAcl') : res.message;
          if (isCurrent()) {
            externalWarningActiveRef.current = isTargetChangedError;
            setSaveError(message);
          }
          toast.error(t('ccAgent.workdirBrowse.fileBody.saveFailed', { message }));
          return false;
        }
        const resolvedPath = res.resolvedPath ?? expectedResolvedPath;
        const saved = {
          content: next,
          size: res.size,
          mtimeMs: res.mtimeMs,
          truncated: false,
          resolvedPath,
        };
        if (isCurrent()) {
          const latest = latestDiskRef.current;
          const superseded = latest !== null && latest !== diskAtStart && latest.relPath === relPath &&
            latest.mtimeMs > res.mtimeMs && normalizeBaseline(latest.content) !== nextNormalized;
          setBaseline(next, resolvedPath, superseded);
          if (superseded) return false;
          latestDiskRef.current = { kind: 'text', relPath, ...saved };
        }
        onSaved?.(saved);
        const fullySaved = isCurrent() && !hasUnsavedEdits();
        if (!opts?.silent && fullySaved) {
          toast.success(t('ccAgent.workdirBrowse.fileBody.saved'));
        }
        return fullySaved;
      } catch (err) {
        const msg = String(err);
        if (isCurrent()) {
          externalWarningActiveRef.current = false;
          setSaveError(msg);
        }
        toast.error(t('ccAgent.workdirBrowse.fileBody.saveFailed', { message: msg }));
        return false;
      } finally {
        if (isCurrent()) {
          if (inFlightWriteContentRef.current === nextNormalized) {
            inFlightWriteContentRef.current = null;
          }
          setDirty(hasUnsavedEdits());
          setSaving(false);
          savingRef.current = false;
        }
      }
    })();
    saveInFlightRef.current = { target, promise: run };
    try {
      return await run;
    } finally {
      if (saveInFlightRef.current?.promise === run) saveInFlightRef.current = null;
    }
  }, [allowEdit, autosaveReady, isNotUtf8, relPath, workdir, remoteHostId, deviceId, onSaved, t, setBaseline, hasUnsavedEdits, visible]);

  useLayoutEffect(() => {
    writeToDiskRef.current = writeToDisk;
  }, [writeToDisk]);

  useImperativeHandle(
    ref,
    () => ({
      isDirty: () => allowEdit && editMode && (dirty || Boolean(editorRef.current?.hasPendingChanges?.())),
      save: () => (allowEdit ? writeToDisk() : Promise.resolve(true)),
    }),
    [allowEdit, editMode, dirty, writeToDisk],
  );

  useEffect(() => {
    if (!visible) return;
    const handle: FileBodyHandle = {
      isDirty: () => allowEdit && editMode && (dirty || Boolean(editorRef.current?.hasPendingChanges?.())),
      save: () => (allowEdit ? writeToDisk() : Promise.resolve(true)),
    };
    setActiveFileBodyHandle(handle);
    return () => {
      if (getActiveFileBodyHandle() === handle) setActiveFileBodyHandle(null);
    };
  }, [allowEdit, editMode, dirty, visible, writeToDisk]);

  const ownsDocumentFind = visible && isText;
  useEffect(() => {
    if (!ownsDocumentFind) return;
    return acquireFindInPage();
  }, [ownsDocumentFind]);

  const mermaidModalOpen = (): boolean => document.body.dataset.mermaidEditorOpen === '1';

  useAppShortcut(
    'find-in-page',
    () => {
      if (mermaidModalOpen() || getTextPreviewHost()) return false;
      setSvgSource(true);
      setCsvSource(true);
      setBarVisible(true);
      queueMicrotask(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
      return true;
    },
    { enabled: ownsDocumentFind, stopImmediate: true },
  );

  useAppShortcut(
    'search-in-project',
    () => {
      if (mermaidModalOpen()) return false;
      window.dispatchEvent(new CustomEvent('workdir-open-project-search'));
      return true;
    },
    { enabled: visible, stopImmediate: true },
  );

  useAppShortcut(
    'save-file',
    () => {
      if (mermaidModalOpen() || hasOpenLightboxLayer(bodyRootRef.current)) return false;
      if (!canEdit || !editMode) return false;
      const focusedFileEditor = document.activeElement?.closest('[data-file-save-owner]');
      if (focusedFileEditor && focusedFileEditor !== bodyRootRef.current) return false;
      void writeToDisk();
      return true;
    },
    { enabled: visible, stopImmediate: true },
  );

  useLayoutEffect(() => {
    const query = searchQuery;

    if (!query) {
      searchRunRef.current = null;
      setSearchTotal(0);
      setSearchActive(0);
      setSearchTruncated(false);
      editorRef.current?.search.clear();
      return;
    }

    const total = editorRef.current?.search.findAll(query) ?? 0;
    searchRunRef.current = { query, total };

    let initialActive = total > 0 ? Math.min(searchActive, total - 1) : 0;
    if (
      total > 0 &&
      jumpQuery &&
      jumpQuery === query &&
      jumpLine != null &&
      content.kind === 'text'
    ) {
      const jumpKey = `${relPath}|${jumpQuery}|${jumpLine}`;
      if (lastJumpKeyRef.current !== jumpKey) {
        const idx = editorRef.current?.search.indexOfLine(jumpLine) ?? 0;
        initialActive = Math.min(idx, total - 1);
      }
    }

    setSearchTotal(total);
    setSearchTruncated(false);
    setSearchActive(initialActive);
    if (total > 0) editorRef.current?.search.setActive(initialActive);
  }, [searchQuery, content, jumpQuery, jumpLine, relPath]);

  const navigateSearch = useCallback(
    (delta: 1 | -1) => {
      if (searchTotal === 0) return;
      const next = (searchActive + delta + searchTotal) % searchTotal;
      setSearchActive(next);
      editorRef.current?.search.setActive(next);
    },
    [searchActive, searchTotal],
  );

  const closeSearch = useCallback(() => {
    setBarVisible(false);
    setSearchQuery('');
    setSearchActive(0);
    setSearchTotal(0);
    setSearchTruncated(false);
    editorRef.current?.search.clear();
  }, []);

  useEffect(() => {
    if (!ownsDocumentFind || !barVisible) return;
    const handler = (e: KeyboardEvent) => {
      if (!isProjectSearchEscape(e) || getTextPreviewHost()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      closeSearch();
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [barVisible, closeSearch, ownsDocumentFind]);

  useEffect(() => {
    if (!jumpQuery) {
      lastJumpKeyRef.current = null;
      return;
    }
    if (!relPath || content.kind !== 'text') return;
    const jumpKey = `${relPath}|${jumpQuery}|${jumpLine ?? ''}`;
    if (lastJumpKeyRef.current === jumpKey) return;
    setSvgSource(true);
    setCsvSource(true);

    if (searchQuery !== jumpQuery) {
      setSearchQuery(jumpQuery);
      return;
    }
    const lastRun = searchRunRef.current;
    if (!lastRun || lastRun.query !== jumpQuery) return;
    if (shouldConsumeStaleSearchJump(lastRun, jumpQuery)) {
      lastJumpKeyRef.current = jumpKey;
      onSearchJumpConsumed?.();
      return;
    }

    const targetLine = jumpLine ?? null;
    const idx = targetLine !== null ? (editorRef.current?.search.indexOfLine(targetLine) ?? 0) : 0;
    const active = Math.min(idx, lastRun.total - 1);
    setSearchActive(active);
    editorRef.current?.search.setActive(active);
    lastJumpKeyRef.current = jumpKey;
    onSearchJumpConsumed?.();
  }, [
    relPath,
    jumpQuery,
    jumpLine,
    content,
    searchQuery,
    searchTotal,
    onSearchJumpConsumed,
  ]);

  if (!relPath || content.kind === 'empty') {
    return (
      <div className="flex h-full w-full items-center justify-center px-8 text-13 text-[var(--cmd-palette-item-meta)]">
        {t('ccAgent.workdirBrowse.fileBody.selectFile')}
      </div>
    );
  }

  if (content.kind === 'loading') {
    return (
      <div className="flex h-full w-full items-center justify-center">
        {showContentSpinner && (
          <Spinner size={16} className="text-[var(--cmd-palette-item-meta)]" />
        )}
      </div>
    );
  }

  if (content.kind === 'error') {
    const code = /\[([A-Z0-9_]+)\]/.exec(content.message)?.[1];
    const friendly =
      code === 'DEVICE_LINK_NOT_CONNECTED' || code === 'DEVICE_LINK_DEVICE_OFFLINE'
        ? t('ccAgent.workdirBrowse.fileBody.readErrorOffline')
        : code === 'REMOTE_FS_UNAVAILABLE'
          ? t('ccAgent.workdirBrowse.fileBody.readErrorRemoteFsUnavailable')
          : null;
    return (
      <div
        className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-y-auto p-4 text-center text-13 text-[var(--cmd-palette-item-meta)]"
        title={content.message}
      >
        <div className="my-auto w-full shrink-0 select-text [overflow-wrap:anywhere]">
          {friendly ?? t('ccAgent.workdirBrowse.fileBody.readFailed', { message: content.message })}
        </div>
      </div>
    );
  }

  if (content.kind === 'fetching') {
    return (
      <FetchingProgress
        key={content.requestId}
        {...content}
        coverUrl={remoteFileCoverUrl(workdir, relPath, remoteHostId, deviceId)}
      />
    );
  }

  if (content.kind === 'stream') {
    if (!deviceId) return null;
    const url = remoteVideoStreamUrl(workdir, deviceId, content.stat);
    return (
      <div className="flex h-full min-h-0 w-full min-w-0 flex-col">
        {content.progress && (
          <FetchingProgress key={content.progress.requestId} {...content.progress} compact />
        )}
        <div className="min-h-0 flex-1">
          <StreamedVideoPreview
            key={url}
            url={url}
            coverUrl={remoteFileCoverUrl(workdir, content.stat.relPath, remoteHostId, deviceId)}
            stat={content.stat}
            visible={visible}
            actions={videoStream}
          />
        </div>
      </div>
    );
  }

  if (content.kind === 'cached') {
    return (
      <CachedFileView
        workdir={workdir}
        stat={content.stat}
        cachePath={content.cachePath}
        remoteSourceId={remoteSourceIdentity(remoteHostId, deviceId, sessionId, dataOwner)}
        remoteDocumentId={remoteDocumentIdentity(workdir, relPath, content.stat.relPath)}
        stale={content.stale === true}
        progress={content.progress}
        visible={visible}
        onPdfRenderStateChange={onPdfRenderStateChange}
      />
    );
  }

  if (content.kind === 'oversize') {
    return (
      <UnrenderablePlaceholder
        workdir={workdir}
        relPath={content.stat.relPath}
        size={content.stat.size}
        mtimeMs={content.stat.mtimeMs}
        remote
        oversize
      />
    );
  }

  if (content.kind === 'binary') {
    if (remoteHostId || deviceId) {
      return (
        <UnrenderablePlaceholder
          workdir={workdir}
          relPath={content.stat.relPath}
          size={content.stat.size}
          mtimeMs={content.stat.mtimeMs}
          remote
        />
      );
    }
    if (isVideoPath(content.stat.relPath)) {
      const filePath = toOsAbsolutePath(workdir, content.stat.relPath);
      return (
        <VideoFilePreview
          key={JSON.stringify([filePath, content.stat.size, content.stat.mtimeMs])}
          workdir={workdir} stat={content.stat} filePath={filePath} visible={visible}
        />
      );
    }
    if (isImagePath(content.stat.relPath)) {
      return (
        <ImagePreview
          workdir={workdir}
          relPath={content.stat.relPath}
          size={content.stat.size}
          mtimeMs={content.stat.mtimeMs}
          sessionId={sessionId}
        />
      );
    }

    if (isPdfPath(content.stat.relPath)) {
      return (
        <PdfPreview
          key={content.stat.relPath}
          workdir={workdir}
          relPath={content.stat.relPath}
          size={content.stat.size}
          mtimeMs={content.stat.mtimeMs}
          onRenderStateChange={
            onPdfRenderStateChange
              ? (renderState) =>
                  onPdfRenderStateChange(renderState === 'error', { relPath: content.stat.relPath })
              : undefined
          }
        />
      );
    }

    if (isXlsxPath(content.stat.relPath)) {
      return (
        <XlsxPreview
          workdir={workdir}
          relPath={content.stat.relPath}
          size={content.stat.size}
          mtimeMs={content.stat.mtimeMs}
          visible={visible}
        />
      );
    }

    if (isDocxPath(content.stat.relPath)) {
      return (
        <DocxPreview
          workdir={workdir}
          relPath={content.stat.relPath}
          size={content.stat.size}
          mtimeMs={content.stat.mtimeMs}
          visible={visible}
          remote={Boolean(remoteCopyIdentity?.sourceId && remoteCopyIdentity.documentId)}
          remoteSourceId={remoteCopyIdentity?.sourceId ?? null}
          remoteDocumentId={remoteCopyIdentity?.documentId ?? null}
          onRenderStateChange={
            onPdfRenderStateChange
              ? (renderState) =>
                  onPdfRenderStateChange(renderState === 'error', {
                    relPath: content.stat.relPath,
                  })
              : undefined
          }
        />
      );
    }

    return (
      <UnrenderablePlaceholder
        workdir={workdir}
        relPath={content.stat.relPath}
        size={content.stat.size}
        mtimeMs={content.stat.mtimeMs}
      />
    );
  }

  if (isDrawioPath(relPath)) {
    return (
      <DrawioPreview
        workdir={workdir}
        relPath={relPath}
        xmlContent={content.content}
        size={content.size}
        mtimeMs={content.mtimeMs}
      />
    );
  }

  const renderable = detectRenderable(relPath);
  const imageRemoteOrigin: RemoteMediaOrigin | null = deviceId
    ? { kind: 'device', deviceId }
    : remoteHostId
      ? { kind: 'ssh', remoteHostId, workdir }
      : null;
  const imageBaseDir = (() => {
    if (!relPath || renderable.kind !== 'markdown') return undefined;
    const abs = resolveLocalPath(relPath, workdir);
    const idx = Math.max(abs.lastIndexOf('/'), abs.lastIndexOf('\\'));
    if (idx < 0) return workdir;
    if (idx === 0) return abs.startsWith('/') ? '/' : abs.slice(0, 1);
    return abs.slice(0, idx);
  })();
  const hasSearchJump = Boolean(jumpQuery && jumpLine !== null);
  const scrollAnchor = relPath && !hasSearchJump ? loadFileScroll(workdir, relPath) : null;
  const resolvedActiveHeadingLine =
    markdownHeadings.length === 0
      ? null
      : activeHeadingLine !== null && markdownHeadings.some((h) => h.line === activeHeadingLine)
        ? activeHeadingLine
        : findActiveHeadingLine(markdownHeadings, scrollAnchor?.line ?? null);

  const editContainerCls = 'w-full flex-1 min-h-0 flex flex-col';

  return (
    <div
      ref={bodyRootRef}
      data-file-save-owner={visible && canEdit && editMode ? '' : undefined}
      data-outline-toggle={showOutlineToggle ? 'true' : undefined}
      className="relative flex h-full w-full min-h-0 flex-row overflow-hidden"
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {sessionId && relPath ? (
        <SelectionQuoteButton
          sessionId={sessionId}
          containerRef={bodyRootRef}
          sourcePath={relPath}
          getQuoteText={getSelectedSourceText}
          getQuoteMetadata={getSelectedSourceLineRange}
        />
      ) : null}
      <MermaidLightboxHost />
      <MermaidSourceEditorHost />
      <MarkdownImageLightboxHost sessionId={sessionId} />
      <div
        className={cn(
          'absolute right-[18px] z-raised flex items-center gap-2',
          isCsv ? 'top-[52px]' : 'top-[14px]',
        )}
      >
        {!barVisible &&
          canEdit &&
          (isMarkdown ? showMarkdownPausedUnsaved : alwaysEdit ? dirty || saving : editMode) && (
            <EditingChip dirty={dirty} compact={alwaysEdit} saving={saving} />
          )}
        {showOutlineToggle &&
          (isWideForOutline ? (
            <Tip text={t('ccAgent.workdirBrowse.fileBody.outline.showTooltip')}>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                compact
                aria-label={t('ccAgent.workdirBrowse.fileBody.outline.toggleAria')}
                aria-expanded={false}
                data-testid="markdown-outline-toggle"
                onClick={() => setOutlineRailPref('open')}
              >
                <ListTree className="h-3.5 w-3.5" />
              </Button>
            </Tip>
          ) : (
            <Popover open={showOutlinePopover} onOpenChange={setOutlinePopoverOpen}>
              <PopoverTrigger asChild>
                <Tip
                  text={t(
                    showOutlinePopover
                      ? 'ccAgent.workdirBrowse.fileBody.outline.hideTooltip'
                      : 'ccAgent.workdirBrowse.fileBody.outline.showTooltip',
                  )}
                >
                  <Button
                    type="button"
                    variant={showOutlinePopover ? 'primary' : 'secondary'}
                    size="xs"
                    compact
                    aria-label={t('ccAgent.workdirBrowse.fileBody.outline.toggleAria')}
                    data-testid="markdown-outline-toggle"
                  >
                    <ListTree className="h-3.5 w-3.5" />
                  </Button>
                </Tip>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                side="bottom"
                sideOffset={6}
                collisionPadding={8}
                className="w-60 overflow-hidden border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-0"
                onOpenAutoFocus={(event) => {
                  const container = event.currentTarget as HTMLElement | null;
                  const target =
                    container?.querySelector<HTMLElement>('nav button[aria-current="location"]') ??
                    container?.querySelector<HTMLElement>('nav button');
                  if (!target) return;
                  event.preventDefault();
                  target.focus();
                }}
                onEscapeKeyDown={(event) => {
                  const root = bodyRootRef.current;
                  if (
                    document.body.dataset.mermaidEditorOpen === '1' ||
                    getTextPreviewHost() ||
                    hasOpenLightboxLayer(root)
                  ) {
                    event.preventDefault();
                    return;
                  }
                  const blockingOverlay = document.querySelector(
                    '[role="dialog"][aria-modal="true"]:not([hidden]):not([aria-hidden="true"]), [role="alertdialog"]:not([hidden]):not([aria-hidden="true"]), [role="menu"]:not([hidden]):not([aria-hidden="true"]), [role="listbox"]:not([hidden]):not([aria-hidden="true"])',
                  );
                  if (blockingOverlay && (!root || !blockingOverlay.contains(root))) {
                    event.preventDefault();
                  }
                }}
              >
                <MarkdownOutlinePanel
                  headings={markdownHeadings}
                  activeLine={resolvedActiveHeadingLine}
                  variant="popover"
                  onSelectHeading={handleSelectOutlineHeading}
                  onClose={() => setOutlinePopoverOpen(false)}
                />
              </PopoverContent>
            </Popover>
          ))}
        {barVisible ? (
          <DocSearchBar
            ref={searchInputRef}
            query={searchQuery}
            total={searchTotal}
            activeIndex={searchActive}
            truncated={searchTruncated}
            onChange={(q) => {
              setSearchQuery(q);
              setSearchActive(0);
            }}
            onNext={() => navigateSearch(1)}
            onPrev={() => navigateSearch(-1)}
            onClose={closeSearch}
          />
        ) : null}
      </div>

      {isSvg && !content.truncated && (
        <div className="flex shrink-0 gap-2 px-4 py-2">
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              closeSearch();
              setSvgSource((value) => !value);
            }}
          >
            {t(svgSource ? 'attachmentPreview.rendered' : 'attachmentPreview.source')}
          </Button>
        </div>
      )}
      {isCsv && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface)] px-4 py-1.5">
          <SegmentedControl
            density="sm"
            value={csvSource ? 'source' : 'table'}
            onValueChange={(next) => {
              closeSearch();
              setCsvSource(next === 'source');
            }}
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
      {saveError && (
        <ErrorNotice
          role="alert"
          className={cn(
            'absolute right-[18px] z-raised max-w-[360px]',
            isCsv ? 'top-[92px]' : 'top-[54px]',
          )}
          message={t('ccAgent.workdirBrowse.fileBody.saveFailed', { message: saveError })}
        />
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)]">
        {showSvgPreview && !content.truncated && (
          <div className="col-start-1 row-start-1 min-h-0">
            <ImagePreview
              workdir={workdir}
              relPath={relPath}
              size={content.size}
              mtimeMs={content.mtimeMs}
              sessionId={sessionId}
              remote={!!remoteHostId || !!deviceId}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(dirty && svgDraft !== null ? svgDraft : content.content)}`}
            />
          </div>
        )}
        {showCsvPreview && csvTable && (
          <div className="col-start-1 row-start-1 flex min-h-0 flex-col">
            {content.truncated && (
              <div className="shrink-0 border-b border-[var(--border-default)] bg-[var(--surface-chip)] px-4 py-1.5 text-12 text-[var(--text-secondary)]">
                {t('ccAgent.workdirBrowse.fileBody.truncatedNotice')}
              </div>
            )}
            {content.notUtf8 && (
              <div className="shrink-0 border-b border-[var(--border-default)] bg-[var(--surface-chip)] px-4 py-1.5 text-12 text-[var(--text-secondary)]">
                {t('ccAgent.workdirBrowse.fileBody.notUtf8Notice')}
              </div>
            )}
            <div className="min-h-0 flex-1">
              <SpreadsheetTable
                rows={csvTable.rows}
                totalRows={csvTable.totalRows}
                totalColumns={csvTable.totalColumns}
                truncatedRows={csvTable.truncatedRows}
                truncatedColumns={csvTable.truncatedColumns}
                headerMode="first-row"
                visible={visible}
              />
            </div>
          </div>
        )}

        {
          <div
            className={cn(
              'col-start-1 row-start-1 flex min-h-0 flex-col',
              ((showSvgPreview && !content.truncated) || showCsvPreview) && 'invisible',
            )}
          >
            {(content.truncated || content.notUtf8) && (
              <div className="flex-none px-[30px] py-3">
                <div
                  className={cn(
                    'rounded-lg border px-3 py-2 text-xs',
                    'border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]',
                  )}
                >
                  {content.notUtf8 && <div>{t('ccAgent.workdirBrowse.fileBody.notUtf8Notice')}</div>}
                  {content.truncated && <div>{t('ccAgent.workdirBrowse.fileBody.truncatedNotice')}</div>}
                </div>
              </div>
            )}
            <div
              className={editContainerCls}
              onContextMenu={(e) => {
                if (!canEdit || !editMode) return;
                const target = e.target;
                if (
                  target instanceof HTMLElement &&
                  target.closest('.cm-md-table-widget')
                ) {
                  return;
                }
                e.preventDefault();
                menuInsertPointRef.current = { x: e.clientX, y: e.clientY };
                setMenuPos(getContextMenuPosition(e.clientX, e.clientY));
              }}
            >
              <PlaintextEditor
                ref={editorRef}
                key={relPath}
                initialValue={editMode ? initialContentRef.current : content.content}
                language={
                  renderable.kind === 'code'
                    ? renderable.lang
                    : renderable.kind === 'markdown'
                      ? 'markdown'
                      : undefined
                }
                readOnly={!editMode || isNotUtf8}
                initialScrollTop={scrollAnchor?.top}
                initialScrollLine={scrollAnchor?.line}
                initialScrollOffset={scrollAnchor?.offset}
                imageBaseDir={imageBaseDir}
                imageRemoteOrigin={imageRemoteOrigin}
                onScroll={handleEditorScroll}
                onPendingEditChange={
                  editMode
                    ? (pending) => {
                        const hasChange = savingRef.current || pending || hasUnsavedEdits();
                        setDirty(hasChange);
                      }
                    : undefined
                }
                onChange={
                  editMode
                    ? (val) => {
                        const hasChange =
                          savingRef.current ||
                          val !== initialContentNormalizedRef.current ||
                          Boolean(editorRef.current?.hasPendingChanges?.());
                        setDirty(hasChange);
                        if (isSvg) setSvgDraft(val);
                        if (isCsv) setCsvDraft(val);
                        if (isMarkdown) {
                          if (hasChange) autosave.schedule();
                          else autosave.cancel();
                          if (markdownOutlineTimerRef.current !== null) {
                            clearTimeout(markdownOutlineTimerRef.current);
                          }
                          if (!hasChange) {
                            markdownOutlineTimerRef.current = null;
                            setMarkdownDraft(null);
                          } else {
                            markdownOutlineTimerRef.current = setTimeout(() => {
                              markdownOutlineTimerRef.current = null;
                              setMarkdownDraft(val);
                            }, 150);
                          }
                        }
                      }
                    : undefined
                }
              />
            </div>
          </div>
        }
      </div>
      </div>

      {showOutlineRail && (
        <MarkdownOutlinePanel
          headings={markdownHeadings}
          activeLine={resolvedActiveHeadingLine}
          variant="rail"
          onSelectHeading={handleSelectOutlineHeading}
          onClose={() => setOutlineRailPref('closed')}
        />
      )}

      {menuPos !== null &&
        createPortal(
          <div
            role="menu"
            aria-orientation="vertical"
            onPointerDown={(e) => e.stopPropagation()}
            className={cn(
              'fixed z-fullscreen w-[168px] rounded-xl p-0.5 overflow-hidden',
              'bg-[var(--cmd-palette-bg)]',
              'border border-[var(--cmd-palette-border)]',
              'shadow-[shadow:var(--shadow-menu)]',
            )}
            style={{ left: menuPos.x, top: menuPos.y }}
          >
            {isMarkdown && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const pos = menuInsertPointRef.current;
                  setMenuPos(null);
                  menuInsertPointRef.current = null;
                  editorRef.current?.insertMarkdownTableAt(
                    pos ? { x: pos.x, y: pos.y } : undefined,
                  );
                }}
                className={cn(
                  'flex h-7 w-full items-center rounded-lg px-2.5 text-left',
                  'text-13 leading-none text-[var(--msg-assistant-text)]',
                  'hover:bg-[var(--cmd-palette-item-hover)] focus:bg-[var(--cmd-palette-item-hover)] focus:outline-none',
                )}
              >
                <Table2 className="mr-2 h-3.5 w-3.5 shrink-0" />
                <span className="relative top-px">
                  {t('ccAgent.workdirBrowse.fileBody.menuInsertTable')}
                </span>
              </button>
            )}
            {!isMarkdown && (
              <button
                type="button"
                role="menuitem"
                disabled={saving || !dirty}
                onClick={() => {
                  setMenuPos(null);
                  menuInsertPointRef.current = null;
                  void writeToDisk();
                }}
                className={cn(
                  'flex h-7 w-full items-center rounded-lg px-2.5 text-left',
                  'text-13 leading-none text-[var(--msg-assistant-text)]',
                  'hover:bg-[var(--cmd-palette-item-hover)] focus:bg-[var(--cmd-palette-item-hover)] focus:outline-none',
                  'disabled:pointer-events-none disabled:opacity-45',
                )}
              >
                <Save className="mr-2 h-3.5 w-3.5 shrink-0" />
                <span className="relative top-px">{t('ccAgent.workdirBrowse.fileBody.menuSave')}</span>
                {saveFileShortcut ? (
                  <span
                    aria-hidden="true"
                    className="ml-auto pl-4 text-11 text-[var(--cmd-palette-item-meta)]"
                  >
                    {saveFileShortcut}
                  </span>
                ) : null}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
});

function EditingChip({
  dirty,
  compact = false,
  saving = false,
}: {
  dirty: boolean;
  compact?: boolean;
  saving?: boolean;
}) {
  const { t } = useTranslation();
  const saveFileShortcut = useAppShortcutDisplay('save-file');
  const showSaving = useDelayedFlag(saving);
  const showAmber = (compact || dirty) && !showSaving;
  const text = showSaving
    ? t('ccAgent.workdirBrowse.fileBody.chip.saving')
    : compact
      ? t('ccAgent.workdirBrowse.fileBody.chip.unsaved')
      : dirty
        ? t('ccAgent.workdirBrowse.fileBody.chip.editingUnsaved')
        : t('ccAgent.workdirBrowse.fileBody.chip.editing');
  const chip = (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 h-7 text-12 font-medium',
        'shadow-[shadow:var(--shadow-menu)] backdrop-blur',
        showAmber
          ? 'border-[var(--upgrade-banner-border)] bg-[color-mix(in_srgb,var(--cmd-palette-bg)_95%,transparent)] text-[var(--upgrade-banner-fg)]'
          : 'border-[var(--cmd-palette-border)] bg-[color-mix(in_srgb,var(--cmd-palette-bg)_85%,transparent)] text-[var(--settings-section-desc)]',
      )}
    >
      {showSaving ? (
        <Spinner size={10} />
      ) : (
        <span
          aria-hidden
          className={cn(
            'inline-block size-1.5 rounded-full',
            showAmber ? 'bg-[var(--warning-fg)] animate-pulse' : 'bg-[var(--status-success)] animate-pulse',
          )}
        />
      )}
      {text}
    </div>
  );
  if (dirty && !showSaving && saveFileShortcut) {
    return (
      <Tip text={t('ccAgent.workdirBrowse.fileBody.menuSave')} shortcut={saveFileShortcut} side="bottom">
        {chip}
      </Tip>
    );
  }
  return chip;
}


function CachedFileView({
  workdir,
  stat,
  cachePath,
  remoteSourceId,
  remoteDocumentId,
  stale,
  progress,
  visible,
  onPdfRenderStateChange,
}: {
  workdir: string;
  stat: { relPath: string; size: number; mtimeMs: number };
  cachePath: string;
  remoteSourceId?: string | null;
  remoteDocumentId?: string | null;
  visible: boolean;
  stale?: boolean;
  progress?: Extract<FileContent, { kind: 'fetching' }>;
  onPdfRenderStateChange?: (failed: boolean, target: { relPath: string; cachePath?: string }) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col">
      {progress && <FetchingProgress key={progress.requestId} {...progress} compact />}
      {stale && (
        <div
          className={cn(
            'shrink-0 border-b px-4 py-1.5 text-center text-12',
            'border-[var(--upgrade-banner-border)] bg-[var(--upgrade-banner-bg)] text-[var(--upgrade-banner-fg)]',
          )}
        >
          {t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice')}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <CachedFileBody
          workdir={workdir}
          stat={stat}
          cachePath={cachePath}
          remoteSourceId={remoteSourceId}
          remoteDocumentId={remoteDocumentId}
          visible={visible}
          onPdfRenderStateChange={onPdfRenderStateChange}
        />
      </div>
    </div>
  );
}

function VideoFilePreview({ workdir, stat, filePath, visible, cached = false }: {
  workdir: string;
  stat: { relPath: string; size: number; mtimeMs: number };
  filePath: string;
  visible: boolean;
  cached?: boolean;
}) {
  const [videoFailed, setVideoFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video) return;
    return () => { if (!video.paused) video.pause(); };
  }, [visible, videoFailed]);
  if (videoFailed) {
    return (
      <UnrenderablePlaceholder
        workdir={workdir}
        relPath={stat.relPath}
        size={stat.size}
        mtimeMs={stat.mtimeMs}
        remote={cached}
        localCopyPath={cached ? filePath : null}
      />
    );
  }
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-8 py-6">
      <div className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
        <video
          ref={videoRef}
          controls
          className="min-h-0 min-w-0 max-h-full max-w-full rounded-lg bg-black"
          preload="metadata"
          src={toLocalFileUrl(filePath, `${stat.mtimeMs}-${stat.size}`)}
          onPlay={event => { if (!visible) event.currentTarget.pause(); }}
          onError={() => setVideoFailed(true)}
        />
      </div>
      <VideoFileMeta stat={stat} />
      <OpenInSystemActions absPath={filePath} systemPreview={!cached} className="shrink-0" />
    </div>
  );
}

function VideoFileMeta({ stat }: { stat: { relPath: string; size: number; mtimeMs: number } }) {
  const { t } = useTranslation();
  return (
    <div className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">
      {basename(stat.relPath)}
      {stat.size > 0 && (
        <>
          {' · '}
          {formatBytes(stat.size)}
          {' · '}
          {t('ccAgent.workdirBrowse.unrenderable.modifiedAt', { time: formatMtime(stat.mtimeMs) })}
        </>
      )}
    </div>
  );
}

function StreamedVideoPreview({ url, coverUrl, stat, visible, actions }: {
  url: string;
  coverUrl?: string;
  stat: { relPath: string; size: number; mtimeMs: number };
  visible: boolean;
  actions?: VideoStreamActions;
}) {
  const { t } = useTranslation();
  const [src, setSrc] = useState(url);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copying, setCopying] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const resumeAt = useRef(0);
  const downloadInstead = actions?.downloadInstead;
  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    video.setAttribute('src', src);
    return () => releaseMediaElement(video);
  }, [src, failed]);
  useEffect(() => {
    if (!visible) videoRef.current?.pause();
  }, [visible]);
  useEffect(() => {
    if (ready || failed || copying || !visible || !downloadInstead) return;
    const timer = setTimeout(downloadInstead, FIRST_FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready, failed, copying, visible, downloadInstead]);
  if (failed) {
    return (
      <div
        role="status"
        className="flex h-full w-full flex-col items-center justify-center gap-3 text-13 text-[var(--text-secondary)]"
      >
        {t('chat.media.videoUnavailable')}
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setSrc(freshMediaUrl(url));
            setReady(false);
            setFailed(false);
          }}
        >
          {t('attachmentPreview.retry')}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-8 py-6">
      <div className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
        {!ready && (
          <div className="pointer-events-none absolute inset-0">
            <RemoteFileWaiting name={basename(stat.relPath)} coverUrl={coverUrl} />
          </div>
        )}
        <video
          ref={videoRef}
          controls
          playsInline
          className={cn('min-h-0 min-w-0 max-h-full max-w-full rounded-lg bg-black', !ready && 'opacity-0')}
          preload="metadata"
          onLoadedMetadata={event => {
            if (resumeAt.current > 0) event.currentTarget.currentTime = resumeAt.current;
          }}
          onLoadedData={() => setReady(true)}
          onPlay={event => { if (!visible) event.currentTarget.pause(); }}
          onError={event => {
            if (!ready && downloadInstead) {
              downloadInstead();
              return;
            }
            resumeAt.current = event.currentTarget.currentTime;
            setFailed(true);
          }}
        />
      </div>
      <VideoFileMeta stat={stat} />
      {actions && (
        <OpenInSystemActions absPath={actions.fetchCopy} fileName={stat.relPath} className="shrink-0" onFetchingChange={setCopying} />
      )}
    </div>
  );
}

function CachedFileBody({
  workdir,
  stat,
  cachePath,
  remoteSourceId,
  remoteDocumentId,
  visible,
  onPdfRenderStateChange,
}: {
  workdir: string;
  stat: { relPath: string; size: number; mtimeMs: number };
  cachePath: string;
  remoteSourceId?: string | null;
  remoteDocumentId?: string | null;
  visible: boolean;
  onPdfRenderStateChange?: (failed: boolean, target: { relPath: string; cachePath?: string }) => void;
}) {
  const sep = Math.max(cachePath.lastIndexOf('/'), cachePath.lastIndexOf('\\'));
  const cacheDir = cachePath.slice(0, sep);
  const cacheBase = cachePath.slice(sep + 1);
  const isImg = isImagePath(stat.relPath);
  const isPdf = isPdfPath(stat.relPath);
  const isXlsx = isXlsxPath(stat.relPath);
  const isDocx = isDocxPath(stat.relPath);
  const isVideo = isVideoPath(stat.relPath);
  const textFallback = (
    <CachedTextBody
      key={JSON.stringify([cachePath, stat.size, stat.mtimeMs])}
      workdir={workdir}
      stat={stat}
      cachePath={cachePath}
      cacheDir={cacheDir}
      cacheBase={cacheBase}
      visible={visible}
    />
  );
  if (isImg) {
    return <ImagePreview workdir={cacheDir} relPath={cacheBase} size={stat.size} mtimeMs={stat.mtimeMs} />;
  }
  if (isPdf) {
    return (
      <PdfPreview
        key={cachePath}
        cached
        workdir={cacheDir}
        relPath={cacheBase}
        size={stat.size}
        mtimeMs={stat.mtimeMs}
        onRenderStateChange={
          onPdfRenderStateChange
            ? (renderState) =>
                onPdfRenderStateChange(renderState === 'error', { relPath: stat.relPath, cachePath })
            : undefined
        }
      />
    );
  }
  if (isXlsx) {
    return (
      <XlsxPreview
        workdir={cacheDir}
        relPath={cacheBase}
        size={stat.size}
        mtimeMs={stat.mtimeMs}
        visible={visible}
        remote
        localCopyPath={cachePath}
      />
    );
  }
  if (isDocx) {
    return (
      <DocxPreview
        invalidDocumentFallback={visible ? textFallback : null}
        workdir={cacheDir}
        relPath={cacheBase}
        size={stat.size}
        mtimeMs={stat.mtimeMs}
        visible={visible}
        remote
        remoteSourceId={remoteSourceId}
        remoteDocumentId={remoteDocumentId}
        localCopyPath={cachePath}
        onRenderStateChange={
          onPdfRenderStateChange
            ? (renderState) =>
                onPdfRenderStateChange(renderState === 'error', {
                  relPath: stat.relPath,
                  cachePath,
                })
            : undefined
        }
      />
    );
  }
  if (isVideo) {
    return (
      <VideoFilePreview
        key={JSON.stringify([cachePath, stat.size, stat.mtimeMs])}
        workdir={workdir} stat={stat} filePath={cachePath} visible={visible} cached
      />
    );
  }
  return textFallback;
}

function CachedTextBody({
  workdir, stat, cachePath, cacheDir, cacheBase, visible,
}: {
  workdir: string;
  stat: { relPath: string; size: number; mtimeMs: number };
  cachePath: string;
  cacheDir: string;
  cacheBase: string;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [probed, setProbed] = useState(false);
  const showLoading = useDelayedFlag(!probed);

  useEffect(() => {
    setText(null);
    setTextTruncated(false);
    setProbed(false);
    let cancelled = false;
    void window.electronAPI.fileBrowser.readCached({ cachePath }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.kind === 'text') {
        setText(res.content);
        setTextTruncated(res.truncated === true);
      }
      setProbed(true);
    }, () => {
      if (!cancelled) setProbed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [cachePath]);

  const isCachedSvg = /\.svg$/i.test(stat.relPath) && !isDrawioPath(stat.relPath);
  const isCachedCsv = isCsvPath(stat.relPath);
  if (text !== null && (isCachedSvg || isCachedCsv)) {
    const previewPath = isCachedCsv ? stat.relPath : cacheBase;
    return (
      <FileBodyView
        workdir={cacheDir}
        relPath={previewPath}
        visible={visible}
        allowEdit={false}
        content={{
          kind: 'text', relPath: previewPath, content: text,
          size: stat.size, mtimeMs: stat.mtimeMs, truncated: textTruncated,
        }}
      />
    );
  }
  if (text !== null) {
    return (
      <div className="h-full w-full overflow-auto">
        {textTruncated && (
          <div className="px-6 pt-4">
            <div
              className={cn(
                'rounded-lg border px-3 py-2 text-xs',
                'border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]',
              )}
            >
              {t('ccAgent.workdirBrowse.fileBody.cachedTruncatedNotice')}
            </div>
          </div>
        )}
        <pre className="whitespace-pre-wrap break-words px-6 py-4 font-mono text-12 leading-relaxed text-foreground">
          {text}
        </pre>
      </div>
    );
  }
  if (!probed) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        {showLoading && (
          <Spinner size={16} className="text-[var(--cmd-palette-item-meta)]" />
        )}
      </div>
    );
  }
  return (
    <UnrenderablePlaceholder
      workdir={workdir}
      relPath={stat.relPath}
      size={stat.size}
      mtimeMs={stat.mtimeMs}
      remote
      localCopyPath={cachePath}
    />
  );
}


function remoteFileCoverUrl(
  workdir: string,
  relPath: string | null,
  remoteHostId: string | null | undefined,
  deviceId: string | null | undefined,
): string | undefined {
  if (!relPath || !deviceId || remoteHostId || isSharedTaskPeer(deviceId)) return undefined;
  const url = rewriteToRemoteMedia(toLocalFileUrl(joinPath(workdir, relPath)), deviceId);
  return isImagePath(relPath) ? imageThumbnailUrl(url) : remoteVideoCoverUrl(url);
}

function FetchingProgress({
  received,
  total,
  phase,
  compact = false,
  coverUrl,
}: {
  received: number;
  total: number;
  phase?: 'upload' | 'download';
  compact?: boolean;
  coverUrl?: string;
}) {
  const { t } = useTranslation();
  const [coverShown, setCoverShown] = useState(false);
  const sample = useRef(createFileTransferProgressValues());
  const values = sample.current({ received, total, phase });
  const status = t(
    values.preparing
      ? 'chat.remoteFile.fetching'
      : total <= 0
        ? phase === 'upload'
          ? 'chat.remoteFile.uploadProgressUnknown'
          : 'chat.remoteFile.downloadProgressUnknown'
        : phase === 'upload'
          ? 'ccAgent.workdirBrowse.fileBody.fetchingRemoteUpload'
          : 'ccAgent.workdirBrowse.fileBody.fetchingRemote',
    values,
  );
  if (compact) {
    return (
      <div className="flex shrink-0 border-b border-[var(--cmd-palette-border)] px-3 py-1.5">
        <DownloadRing
          label={t('chat.remoteFile.fetching')}
          status={status}
          progress={{
            phase: values.preparing ? 'preparing' : 'downloading', loaded: received, total: total > 0 ? total : null,
            percent: values.percent ?? null, speedBps: 0, etaSeconds: null,
          }}
        />
      </div>
    );
  }
  return (
    <div className={cn('flex h-full w-full flex-col items-center justify-center', coverShown ? 'gap-4 px-8 py-6' : 'gap-3')}>
      {coverUrl && (
        <div
          className={cn(
            'min-h-0 w-full flex-1 items-center justify-center overflow-hidden',
            coverShown ? 'flex' : 'hidden',
          )}
        >
          <img
            src={coverUrl}
            alt=""
            draggable={false}
            className="min-h-0 min-w-0 max-h-full max-w-full rounded-lg object-contain"
            onLoad={() => setCoverShown(true)}
            onError={() => setCoverShown(false)}
          />
        </div>
      )}
      <div className={cn('flex shrink-0', coverShown ? 'h-16 items-start gap-2' : 'flex-col items-center gap-3')}>
        <Spinner size={coverShown ? 14 : 18} className={cn('text-[var(--cmd-palette-item-meta)]', coverShown && 'mt-[3px]')} />
        <span className="text-13 tabular-nums text-[var(--cmd-palette-item-meta)]">
          {status}
        </span>
      </div>
    </div>
  );
}
