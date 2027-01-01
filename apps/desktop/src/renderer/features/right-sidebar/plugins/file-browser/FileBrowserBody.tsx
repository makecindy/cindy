import { useAppShortcut, useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { Tip } from '@/components/ui/tooltip';
import { useDocumentVisible } from '@/hooks/useWindowVisible';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { Button } from '@/components/ui/button';

import { isHtmlFilePath, openHtmlFileByPreference } from '@/components/chat/messageLinkActions';
import { resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, FolderTree, FolderX, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { isGlobalDropIntercepted } from '@/lib/globalDropIntercept';
import { useFileBrowserPreference } from '@/hooks/useFileBrowserPreference';
import { toast } from '@/lib/toast';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { DisableAutoSidebarPreviewProvider } from '@/components/chat/SidebarPreviewAction';
import {
  useSessionScopedTreeWidth,
  TREE_MIN_WIDTH,
  TREE_MAX_WIDTH,
} from './useSessionScopedTreeWidth';
import {
  FileTreeView,
  type FileTreeViewHandle,
} from '@/features/cc-agent/workdir-browse/FileTreeView';
import { TreeLoadErrorPlaceholder } from '@/features/cc-agent/workdir-browse/TreeLoadErrorPlaceholder';
import { FileBodyView, type FileBodyHandle } from '@/features/cc-agent/workdir-browse/FileBodyView';
import {
  useFileTree,
  type DirEntry,
} from '@/features/cc-agent/workdir-browse/hooks/useFileTree';
import { useFileContent } from '@/features/cc-agent/workdir-browse/hooks/useFileContent';
import { useConfirmSwitchAwayIfDirty } from '@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty';
import { useProjectFileList } from '@/features/cc-agent/workdir-browse/hooks/useProjectFileList';
import { useRevealFileInTree } from '@/features/cc-agent/workdir-browse/hooks/useRevealFileInTree';
import { SearchPanel } from '@/features/cc-agent/workdir-browse/search/SearchPanel';
import { FileTreeHeaderActions } from '@/features/cc-agent/workdir-browse/FileTreeHeaderActions';
import { useProjectSearch } from '@/features/cc-agent/workdir-browse/search/hooks/useProjectSearch';
import { FileFilterInput } from '@/features/cc-agent/workdir-browse/FileFilterInput';
import { FilterResultList } from '@/features/cc-agent/workdir-browse/FilterResultList';
import {
  FILTER_RESULT_LIMIT,
  filterFiles,
} from '@/features/cc-agent/workdir-browse/lib/filterFiles';
import { basename, dirname, toOsAbsolutePath } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { isPdfPath } from '@/features/cc-agent/workdir-browse/lib/pdfExt';
import { normalizeRelFilePath } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { setFileTabUnsaved } from '@/features/right-sidebar/lib/unsavedFileTabs';
import { addTab, ensureHydrated } from '@/features/right-sidebar/store';
import { toWorkdirRel } from '../../../../../shared/workdirPath';

import {
  getSessionDeviceId,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';

import type { TabKindHostContext } from '../../types';
import type { FileBrowserState } from './index';
import { buildFileTreeImagePreviewUrl } from './fileTreeImagePreview';
import {
  countFileDragItems,
  hasFileDragPayload,
  isDroppedFilePreviewSupported,
  runExternalFileOpenRequest,
  splitExternalFilePath,
  type ExternalFileSelection,
} from './dropExternalFile';

const SEARCH_MAX_MATCHES = 1000;

type TreeMode = 'tree' | 'search';

import './FileBrowserBody.css';
import { InlineHtmlPreview } from './InlineHtmlPreview';
import { DirectoryContents } from './DirectoryContents';

const BODY_MIN_RESERVE = 280;

interface FileBrowserBodyProps {
  state: FileBrowserState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}

export function FileBrowserBody(props: FileBrowserBodyProps) {
  const { ctx } = props;
  const { workdir } = ctx;
  if (!workdir) {
    return <NoWorkdirPlaceholder />;
  }
  return (
    <FileBrowserBodyWithWorkdir key={JSON.stringify([ctx.sessionId, workdir, ctx.remoteHostId])} {...props} workdir={workdir} />
  );
}

function normalizePdfSelection(path: string | null): string | null {
  return path && isPdfPath(path) ? normalizeRelFilePath(path) : path;
}

function FileBrowserBodyWithWorkdir({
  state: tabState,
  ctx,
  workdir,
  active,
  shellVisible,
}: FileBrowserBodyProps & { workdir: string }) {
  const { t } = useTranslation();
  const selectedFilePath = normalizePdfSelection(tabState.selectedFilePath);
  const state = selectedFilePath === tabState.selectedFilePath ? tabState : { ...tabState, selectedFilePath };
  const registeredDeviceId = useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    ctx.sessionId ? getSessionDeviceId(ctx.sessionId) ?? null : null,
  );
  const deviceId = ctx.deviceLinkDeviceId !== undefined ? ctx.deviceLinkDeviceId : registeredDeviceId ?? undefined;
  const remoteHostId = deviceId ? null : ctx.remoteHostId;
  const isRemote = Boolean(remoteHostId) || Boolean(deviceId);
  const documentVisible = useDocumentVisible();
  const [windowHidden, setWindowHidden] = useState(isWindowHidden);
  useEffect(() => window.electronAPI?.onWindowHiddenChange?.(setWindowHidden), []);
  const visible = active !== false && shellVisible !== false && documentVisible && !windowHidden;
  const { showIgnoredDirs } = useFileBrowserPreference();
  const directory = state.currentDirectory ?? dirname(state.selectedFilePath ?? '');
  const tree = useFileTree({
    workdir, hideMetaFiles: true, remoteHostId, deviceId, showIgnoredDirs,
    displayedDirectory: state.selectedFilePath ? undefined : directory, enabled: visible,
  });
  const renderingHtml = !!state.selectedFilePath && state.previewHtmlPath === state.selectedFilePath
    && isHtmlFilePath(state.selectedFilePath);
  const fileContent = useFileContent(workdir, renderingHtml ? null : state.selectedFilePath, remoteHostId, deviceId, visible);
  const [treeOpen, setTreeOpen] = useState(false);
  const [previousEntry, setPreviousEntry] = useState<string | null>(null);
  const [directoryFilter, setDirectoryFilter] = useState('');
  const [grid, setGrid] = useState(false);
  const [externalFile, setExternalFile] = useState<ExternalFileSelection | null>(null);
  const [imageLightboxSrc, setImageLightboxSrc] = useState<string | null>(null);
  const externalFileContent = useFileContent(externalFile?.workdir ?? workdir, externalFile?.relPath ?? null, null, null, visible);
  const fileDragDepthRef = useRef(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const fileBodyRef = useRef<FileBodyHandle | null>(null);
  const attachFileBody = useCallback((handle: FileBodyHandle | null) => {
    fileBodyRef.current = handle;
    queueMicrotask(() => setFileTabUnsaved(ctx.tabId, fileBodyRef.current?.isDirty() ?? false));
  }, [ctx.tabId]);
  const confirmSwitchAway = useConfirmSwitchAwayIfDirty(fileBodyRef);
  useEffect(() => {
    if (!state.selectedFilePath || externalFile || renderingHtml) return;
    return ctx.setCloseInterceptor(() => confirmSwitchAway(state.selectedFilePath, null, 'close'));
  }, [ctx, confirmSwitchAway, state.selectedFilePath, externalFile, renderingHtml]);
  const [mode, setMode] = useState<TreeMode>('tree');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchJump, setSearchJump] = useState<{
    relPath: string;
    deviceId: typeof deviceId;
    query: string;
    line: number;
  } | null>(null);
  const pendingJump = searchJump && !externalFile && !renderingHtml
    && searchJump.relPath === state.selectedFilePath && searchJump.deviceId === deviceId ? searchJump : null;
  useEffect(() => {
    if (searchJump && (!pendingJump || (fileContent.content.kind !== 'loading' && fileContent.content.kind !== 'text'))) {
      setSearchJump(null);
    }
  }, [searchJump, pendingJump, fileContent.content.kind]);
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const projectFiles = useProjectFileList(workdir, remoteHostId, deviceId, {
    enabled: visible && filterQuery.trim() !== '',
  });
  const filteredFiles = useMemo(
    () => filterFiles(filterQuery, projectFiles.files),
    [filterQuery, projectFiles.files],
  );
  const search = useProjectSearch({
    sessionId: ctx.sessionId,
    workdir,
    remoteHostId,
    deviceId,
    query: visible ? searchQuery : '',
    caseSensitive: searchCaseSensitive,
    maxMatches: SEARCH_MAX_MATCHES,
  });

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setContainerWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const dynamicTreeMax =
    containerWidth > 0
      ? Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, containerWidth - 1 - BODY_MIN_RESERVE))
      : TREE_MAX_WIDTH;

  const {
    width: treeWidth,
    isDragging: isTreeDragging,
    handleDragStart: handleTreeDragStart,
    resetWidth: resetTreeWidth,
  } = useSessionScopedTreeWidth({
    sessionId: ctx.sessionId,
    dynamicTreeMax,
  });

  const handleSelectFile = useCallback(
    async (relPath: string) => {
      const ok = await confirmSwitchAway(state.selectedFilePath, isHtmlFilePath(relPath) ? null : relPath);
      if (!ok) return;
      setExternalFile(null);
      ctx.patchState({ selectedFilePath: relPath, currentDirectory: directory,
        previewHtmlPath: isHtmlFilePath(relPath) ? relPath : null });
    },
    [confirmSwitchAway, ctx, directory, state.selectedFilePath],
  );

  const handleOpenMatch = useCallback(
    async (relPath: string, line: number) => {
      const ok = await confirmSwitchAway(state.selectedFilePath, relPath);
      if (!ok) return;
      setExternalFile(null);
      setSearchJump({ relPath, deviceId, query: search.resultQuery, line });
      ctx.patchState({ selectedFilePath: relPath, currentDirectory: directory, previewHtmlPath: null });
      setMode('tree');
    },
    [confirmSwitchAway, ctx, deviceId, directory, search.resultQuery, state.selectedFilePath],
  );

  const fileTreeRef = useRef<FileTreeViewHandle>(null);
  const revealFileInTree = useRevealFileInTree(tree, fileTreeRef);

  const revealDirPath = state.revealDirPath ?? null;
  const revealDirNonce = state.revealDirNonce ?? 0;
  useEffect(() => {
    if (!visible || !revealDirPath) return;
    let cancelled = false;
    void (async () => {
      setMode('tree');
      setFilterQuery('');
      if (!(await confirmSwitchAway(state.selectedFilePath, null)) || cancelled) {
        if (!cancelled) ctx.patchState({ revealDirPath: null });
        return;
      }
      void tree.expandToPath(revealDirPath, 'directory');
      setExternalFile(null);
      setDirectoryFilter('');
      setPreviousEntry(null);
      ctx.patchState({ revealDirPath: null, selectedFilePath: null, currentDirectory: revealDirPath, previewHtmlPath: null });
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, revealDirPath, revealDirNonce]);

  const revealFilePath = normalizePdfSelection(state.revealFilePath ?? null);
  const revealFileNonce = state.revealFileNonce ?? 0;
  useEffect(() => {
    if (!visible || !revealFilePath) return;
    let cancelled = false;
    void (async () => {
      const ok = await confirmSwitchAway(state.selectedFilePath, revealFilePath);
      if (cancelled) return;
      if (!ok) {
        ctx.patchState({ revealFilePath: null });
        return;
      }
      setMode('tree');
      setFilterQuery('');
      setExternalFile(null);
      ctx.patchState({
        selectedFilePath: revealFilePath,
        currentDirectory: dirname(revealFilePath),
        previewHtmlPath: null,
      });
      await revealFileInTree(revealFilePath);
      if (cancelled) return;
      ctx.patchState({ revealFilePath: null });
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, revealFilePath, revealFileNonce]);

  const handleRefresh = useCallback(() => {
    void tree.refresh();
    projectFiles.refresh();
  }, [tree, projectFiles]);

  const handleCopyFilePath = useCallback(
    async (entry: DirEntry) => {
      const abs = toOsAbsolutePath(workdir, entry.relPath);
      try {
        await navigator.clipboard.writeText(abs);
        toast.success(t('ccAgent.workdirBrowse.pathCopied'));
      } catch {
        toast.warning(t('ccAgent.workdirBrowse.copyFailed'));
      }
    },
    [workdir, t],
  );

  const handlePreviewImage = useCallback(
    (entry: DirEntry) => {
      const src = buildFileTreeImagePreviewUrl({
        workdir,
        relPath: entry.relPath,
        remoteHostId,
        deviceId,
      });
      if (!src) {
        toast.warning(t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported'));
        return;
      }
      setImageLightboxSrc(src);
    },
    [deviceId, remoteHostId, t, workdir],
  );

  const handleRevealInFolder = useCallback(
    async (entry: DirEntry) => {
      const abs = toOsAbsolutePath(workdir, entry.relPath);
      const res = await window.electronAPI.showItemInFolder({ filePath: abs });
      if (!res.success) {
        toast.error(t('ccAgent.workdirBrowse.revealFailed', { error: res.error ?? t('ccAgent.common.unknownError') }));
      }
    },
    [workdir, t],
  );

  const handleOpenInSidebarBrowser = useCallback(
    async (entry: Pick<DirEntry, 'relPath'>, target: 'sidebar' | 'preference' = 'sidebar') => {
      await openHtmlFileByPreference(
        ctx.sessionId,
        toOsAbsolutePath(workdir, entry.relPath),
        t,
        {
          origin: resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId),
          workingDir: workdir,
        },
        target === 'sidebar' ? 'sidebar' : undefined,
      );
    },
    [ctx.sessionId, workdir, deviceId, remoteHostId, t],
  );

  const handleOpenInFileBrowser = useCallback(
    async (entry: DirEntry) => {
      if (entry.type !== 'file') return;
      if (!ctx.sessionId) return;
      try {
        await ensureHydrated(ctx.sessionId);
        await addTab(ctx.sessionId, 'file-browser', { selectedFilePath: entry.relPath });
      } catch {
        toast.error(t('rightSidebar.tabs.addFailed'));
      }
    },
    [ctx.sessionId, t],
  );

  const handleOpenInBrowser = useCallback(
    async (entry: DirEntry) => {
      await openHtmlFileByPreference(
        ctx.sessionId,
        toOsAbsolutePath(workdir, entry.relPath),
        t,
        {
          origin: resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId),
          workingDir: workdir,
        },
        'external',
      );
    },
    [ctx.sessionId, workdir, deviceId, remoteHostId, t],
  );

  const handleDroppedExternalFile = useCallback(
    async (absPath: string, isCancelled: () => boolean = () => false) => {
      if (!isDroppedFilePreviewSupported(absPath)) {
        toast.error(t('rightSidebar.fileBrowser.unsupportedDropFile'));
        return;
      }

      const localRelPath = !isRemote ? toWorkdirRel(workdir, absPath) : null;
      if (localRelPath) {
        const ok = await confirmSwitchAway(state.selectedFilePath, localRelPath);
        if (isCancelled() || !ok) return;
        setExternalFile(null);
        setMode('tree');
        setFilterQuery('');
        ctx.patchState({ selectedFilePath: localRelPath, currentDirectory: directory, previewHtmlPath: null });
        void revealFileInTree(localRelPath);
        return;
      }

      const external = splitExternalFilePath(absPath);
      if (!external) {
        toast.error(t('rightSidebar.fileBrowser.unsupportedDropFile'));
        return;
      }

      const ok = await confirmSwitchAway(state.selectedFilePath, null);
      if (isCancelled() || !ok) return;
      setMode('tree');
      setFilterQuery('');
      setExternalFile(external);
      ctx.patchState({ selectedFilePath: null, currentDirectory: directory, previewHtmlPath: null });
    },
    [confirmSwitchAway, ctx, directory, isRemote, revealFileInTree, state.selectedFilePath, t, workdir],
  );

  const externalFilePath = state.externalFilePath ?? null;
  const externalFileNonce = state.externalFileNonce ?? 0;
  useEffect(() => {
    if (!visible || !externalFilePath) return;
    let cancelled = false;
    void runExternalFileOpenRequest({
      absPath: externalFilePath,
      open: handleDroppedExternalFile,
      isCancelled: () => cancelled,
      clearRequest: () => ctx.patchState({ externalFilePath: null }),
    });
    return () => {
      cancelled = true;
    };
  }, [visible, externalFilePath, externalFileNonce]);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!hasFileDragPayload(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      fileDragDepthRef.current = 0;
      setIsDraggingFile(false);

      if (isGlobalDropIntercepted(event.nativeEvent)) return;

      if (countFileDragItems(event.dataTransfer) > 1) {
        toast.error(t('rightSidebar.fileBrowser.multipleDropFilesUnsupported'));
        return;
      }

      const items = event.dataTransfer.items;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          toast.error(t('rightSidebar.fileBrowser.unsupportedDropFile'));
          return;
        }
        const file = item.getAsFile();
        if (!file) continue;
        let absPath = '';
        try {
          absPath = window.electronAPI.getFilePath(file);
        } catch {
          absPath = '';
        }
        if (absPath) {
          void handleDroppedExternalFile(absPath);
          return;
        }
      }

      if (event.dataTransfer.files.length > 0) {
        let absPath = '';
        try {
          absPath = window.electronAPI.getFilePath(event.dataTransfer.files[0]);
        } catch {
          absPath = '';
        }
        if (absPath) {
          void handleDroppedExternalFile(absPath);
          return;
        }
      }

      toast.error(t('rightSidebar.fileBrowser.unsupportedDropFile'));
    },
    [handleDroppedExternalFile, t],
  );

  const handleFileDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current += 1;
    setIsDraggingFile(true);
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleFileDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingFile(true);
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleFileDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!hasFileDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) setIsDraggingFile(false);
  }, []);

  const handleFileDragEnd = useCallback(() => {
    fileDragDepthRef.current = 0;
    setIsDraggingFile(false);
  }, []);

  const activeWorkdir = externalFile?.workdir ?? workdir;
  const activeRelPath = externalFile?.relPath ?? state.selectedFilePath;
  const activeContent = externalFile ? externalFileContent.content : fileContent.content;

  useEffect(() => {
    if (!visible || !isRemote) return;
    const onFocus = () => {
      void tree.refresh();
      fileContent.refresh({ preserveEditor: true });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [visible, isRemote, tree, fileContent]);

  const searchShortcut = useAppShortcutDisplay('search-in-project');
  const [focusRequest, setFocusRequest] = useState(0);
  const openProjectSearch = useCallback(() => {
    if (!visible) return false;
    setTreeOpen(true);
    setMode('search');
    setFocusRequest(value => value + 1);
    return true;
  }, [visible]);
  const handleProjectSearchShortcut = useCallback(() => {
    const focusedBrowser = document.activeElement?.closest('[data-project-search-owner]');
    if (focusedBrowser && focusedBrowser !== containerRef.current) return false;
    return openProjectSearch();
  }, [openProjectSearch]);
  useAppShortcut('search-in-project', handleProjectSearchShortcut, {
    enabled: visible && (!activeRelPath || (renderingHtml && !externalFile)),
    stopImmediate: true,
  });

  const projectName = basename(workdir.replace(/[\\/]+$/, '')) || workdir;
  const directoryLabel = directory || projectName;
  const stackedTree = containerWidth > 0 && containerWidth < 540;
  const browseDirectory = useCallback(async (path: string) => {
    if (!(await confirmSwitchAway(state.selectedFilePath, null))) return;
    setPreviousEntry(activeRelPath ?? directory);
    if (directory !== path) setDirectoryFilter('');
    setExternalFile(null);
    if (state.selectedFilePath || directory !== path) ctx.patchState({ selectedFilePath: null, currentDirectory: path, previewHtmlPath: null });
    void tree.expandToPath(path, 'directory', !!activeRelPath);
  }, [activeRelPath, confirmSwitchAway, ctx, directory, state.selectedFilePath, tree.expandToPath]);

  const openFile = useCallback((relPath: string) => {
    setPreviousEntry(relPath);
    void handleSelectFile(relPath);
  }, [handleSelectFile]);
  const parentPath = activeRelPath ? directory : dirname(directory);

  return (
    <div
      ref={containerRef}
      data-project-search-owner={visible ? '' : undefined}
      className={cn(
        'relative flex h-full min-h-0 w-full flex-col overflow-hidden',
        isTreeDragging && 'cursor-col-resize select-none',
      )}
      onDragEnter={handleFileDragEnter}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDragEnd={handleFileDragEnd}
      onDrop={handleDrop}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-default)] px-3 py-1.5">
        <Button type="button" size="sm" compact variant={treeOpen ? 'primary' : 'secondary'}
          aria-expanded={treeOpen} onClick={() => {
            setTreeOpen(!treeOpen);
            if (!treeOpen) {
              setMode('tree');
              void revealFileInTree((externalFile ? null : activeRelPath) ?? directory);
            }
          }}>
          <FolderTree size={15} />
          {t('ccAgent.workdirBrowse.projectTree')}
        </Button>
        <Tip text={t('ccAgent.workdirBrowse.searchPanel.searchFiles')}>
          <Button type="button" size="sm" compact variant={treeOpen && mode === 'search' ? 'primary' : 'secondary'}
            onClick={openProjectSearch}>
            <Search size={15} />
            {t('ccAgent.workdirBrowse.searchPanel.placeholderSearch')}
            {searchShortcut && <kbd className="text-xs">{searchShortcut}</kbd>}
          </Button>
        </Tip>
        {(directory || activeRelPath) && (
          <Button type="button" size="xs" variant="secondary" tone="quiet" compact className="min-w-0 shrink"
            title={parentPath || projectName} onClick={() => void browseDirectory(parentPath)}>
            <ArrowLeft size={14} />
            <span className="truncate">{basename(parentPath) || projectName}</span>
          </Button>
        )}
        {!externalFile && activeRelPath && isHtmlFilePath(activeRelPath) && (
          <Button size="xs" compact variant="secondary" className="ml-auto"
            onClick={() => renderingHtml ? ctx.patchState({ previewHtmlPath: null }) : void handleSelectFile(activeRelPath)}>
            {t(renderingHtml ? 'chat.markdownRenderer.viewSourceFile' : 'ccAgent.workdirBrowse.previewFile')}
          </Button>
        )}
      </div>
      <div className={cn('flex min-h-0 min-w-0 flex-1', stackedTree && 'flex-col')}>
        {!activeRelPath ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {tree.loadError || (!tree.entries.has(directory) && !tree.initialLoading && !tree.loadingPaths.has(directory)) ? (
              <TreeLoadErrorPlaceholder kind={tree.loadError ?? 'load-failed'} onRetry={tree.refresh} />
            ) : (
              <DirectoryContents
                key={directory}
                directory={directoryLabel}
                entries={tree.entries.get(directory)}
                loading={tree.loadingPaths.has(directory) || tree.initialLoading}
                grid={grid}
                setGrid={setGrid}
                filter={directoryFilter}
                setFilter={setDirectoryFilter}
                previousEntry={previousEntry}
                localWorkdir={isRemote ? undefined : workdir}
                onOpen={(entry) => entry.type === 'directory'
                  ? void browseDirectory(entry.relPath) : openFile(entry.relPath)}
              />
            )}
          </div>
        ) : (
          <div className="rsb-fbody-compact flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {renderingHtml && !externalFile ? <InlineHtmlPreview
              key={JSON.stringify([activeRelPath, deviceId, remoteHostId])}
              workdir={workdir} relPath={activeRelPath} remoteHostId={remoteHostId}
              deviceId={deviceId}
              sessionId={ctx.sessionId} tabId={ctx.tabId} active={visible}
            /> : <DisableAutoSidebarPreviewProvider>
              <FileBodyView
                ref={attachFileBody}
                key={externalFile?.absPath ?? 'project-file-browser'}
                visible={visible}
                autosaveReady={fileContent.autosaveReady}
                workdir={activeWorkdir}
                remoteHostId={externalFile ? null : remoteHostId}
                deviceId={externalFile ? null : deviceId}
                sessionId={externalFile ? undefined : ctx.sessionId}
                relPath={activeRelPath}
                content={activeContent}
                jumpQuery={pendingJump?.query}
                jumpLine={pendingJump?.line}
                onOpenProjectSearch={handleProjectSearchShortcut}
                onSearchJumpConsumed={() => setSearchJump(null)}
                allowEdit={!externalFile}
                onSaved={externalFile ? undefined : fileContent.setLocal}
                onPdfRenderStateChange={externalFile ? externalFileContent.setPreviewFailed : fileContent.setPreviewFailed}
              />
            </DisableAutoSidebarPreviewProvider>}
          </div>
        )}
        <div
          className={cn("relative h-full w-px shrink-0 cursor-col-resize bg-[var(--border-default)]", (!treeOpen || stackedTree) && "hidden")}
          onPointerDown={handleTreeDragStart}
          onDoubleClick={resetTreeWidth}
          role="separator"
          aria-orientation="vertical"
        >
          <div className="absolute -left-1 top-0 h-full w-1 group/handle">
            <div
              className={cn(
                'absolute left-1 top-0 h-full w-px transition-colors',
                isTreeDragging
                  ? 'bg-sidebar-action-icon'
                  : 'bg-transparent group-hover/handle:bg-sidebar-action-icon',
              )}
            />
          </div>
        </div>
        <div
          className={cn('rsb-fbody-tree-pane flex min-h-0 shrink-0 flex-col overflow-hidden',
            stackedTree && 'order-first border-b border-[var(--border-default)]', !treeOpen && 'hidden')}
          style={stackedTree ? { height: '38%' } : { width: treeWidth }}
        >
          <TreeHeader
            workdir={workdir}
            onOpenRoot={() => void browseDirectory('')}
            mode={mode}
            onToggleSearch={mode === 'search' ? () => setMode('tree') : openProjectSearch}
            onCollapseAll={tree.collapseAll}
            onRefresh={handleRefresh}
            ignoredDirsUnsupported={tree.showIgnoredDirsSupported === false}
          />
          <div className={cn('flex min-h-0 flex-1 flex-col', mode !== 'tree' && 'hidden')}>
            <FileFilterInput value={filterQuery} onChange={setFilterQuery} />
            {filterQuery ? (
              <FilterResultList
                files={filteredFiles}
                truncated={
                  projectFiles.truncated || filteredFiles.length >= FILTER_RESULT_LIMIT
                }
                isLoading={projectFiles.isLoading}
                indexError={projectFiles.error}
                selectedPath={state.selectedFilePath}
                onSelectFile={(path) => {
                  setFilterQuery('');
                  openFile(path);
                  void revealFileInTree(path);
                }}
              />
            ) : (
              <div className="rsb-fbody-tree-scroll min-h-0 flex-1">
                <FileTreeView
                  ref={fileTreeRef}
                  tree={tree}
                  scrollScope={ctx.tabId}
                  active={visible && treeOpen}
                  selectedPath={state.selectedFilePath ?? directory}
                  onSelectFolder={browseDirectory}
                  onSelectFile={openFile}
                  onRetry={handleRefresh}
                  onPreviewImage={handlePreviewImage}
                  onCopyFilePath={!isRemote ? handleCopyFilePath : undefined}
                  onRevealInFolder={!isRemote ? handleRevealInFolder : undefined}
                  onOpenInFileBrowser={ctx.sessionId ? handleOpenInFileBrowser : undefined}
                  onOpenInSidebarBrowser={ctx.sessionId ? handleOpenInSidebarBrowser : undefined}
                  onOpenInBrowser={handleOpenInBrowser}
                />
              </div>
            )}
          </div>
          <div className={cn('min-h-0 flex-1', mode === 'search' ? 'block' : 'hidden')}>
            <SearchPanel
              focusRequest={focusRequest}
              query={searchQuery}
              onQueryChange={setSearchQuery}
              caseSensitive={searchCaseSensitive}
              onCaseSensitiveChange={setSearchCaseSensitive}
              results={search.results}
              totalMatches={search.totalMatches}
              totalFiles={search.totalFiles}
              status={search.status}
              errorMessage={search.errorMessage}
              errorCode={search.errorCode}
              onOpenMatch={handleOpenMatch}
            />
          </div>
        </div>
      </div>
      {isDraggingFile && (
        <div
          className="pointer-events-none absolute inset-2 z-page-float rounded-xl border border-dashed border-[var(--drop-overlay-border)] bg-[var(--drop-overlay-bg)]"
          aria-hidden="true"
        />
      )}
      {imageLightboxSrc ? (
        <ImageLightbox
          src={imageLightboxSrc}
          sessionId={ctx.sessionId}
          forceModal
          onClose={() => setImageLightboxSrc(null)}
        />
      ) : null}
    </div>
  );
}

function TreeHeader({
  workdir,
  onOpenRoot,
  mode,
  onToggleSearch,
  onCollapseAll,
  onRefresh,
  ignoredDirsUnsupported,
}: {
  workdir: string;
  onOpenRoot: () => void;
  mode: TreeMode;
  onToggleSearch: () => void;
  onCollapseAll: () => void;
  onRefresh: () => void;
  ignoredDirsUnsupported: boolean;
}) {
  const displayName = workdir.split(/[/\\]/).filter(Boolean).pop() ?? '';

  return (
    <div className="flex shrink-0 items-center justify-between pt-2 pb-1 pl-3 pr-2">
      <Tip text={workdir}>
      <button type="button" onClick={onOpenRoot} className="truncate text-sm font-semibold text-foreground hover:underline">
        {displayName}
      </button>
      </Tip>
      <div className="flex shrink-0 items-center gap-1.5">
        <FileTreeHeaderActions
          mode={mode}
          onToggleSearch={onToggleSearch}
          onCollapseAll={onCollapseAll}
          onRefresh={onRefresh}
          ignoredDirsUnsupported={ignoredDirsUnsupported}
        />
      </div>
    </div>
  );
}

function NoWorkdirPlaceholder() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--surface-elevated)]">
        <FolderX size={20} strokeWidth={1.5} className="text-[var(--text-tertiary)]" />
      </div>
      <span className="text-12 text-[var(--text-tertiary)]">
        {t('rightSidebar.fileBrowser.noWorkdir')}
      </span>
    </div>
  );
}
