import { openHtmlFileByPreference } from '@/components/chat/messageLinkActions';
import { resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

import { useFileTree, type DirEntry } from './hooks/useFileTree';
import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';
import { useConfirmSwitchAwayIfDirty } from './hooks/useConfirmSwitchAwayIfDirty';
import { useProjectFileList } from './hooks/useProjectFileList';
import { useFileBrowserPreference } from '@/hooks/useFileBrowserPreference';
import { FileTreeView, type FileTreeViewHandle, type PendingCreate } from './FileTreeView';
import { FileTreeHeaderActions } from './FileTreeHeaderActions';
import { useRevealFileInTree } from './hooks/useRevealFileInTree';
import { FileFilterInput } from './FileFilterInput';
import { FilterResultList } from './FilterResultList';
import { FILTER_RESULT_LIMIT, filterFiles } from './lib/filterFiles';
import { loadSelectedFile, saveSelectedFile } from './lib/selectedFileStore';
import { loadExpandedSet, saveExpandedSet } from './lib/expandedStore';
import { clearFileScroll } from './lib/fileScrollStore';
import {
  addTab as storeAddTab,
  removeTab as storeRemoveTab,
  renameTabPrefix as storeRenameTabPrefix,
} from './lib/openTabsStore';
import {
  hasSwitchableDocModeProject,
  shouldIgnoreDocModeProjectSwitch,
  type DocModeSwitchProject,
} from './lib/docModeSwitchProjects';
import { buildNormalFileSelectionParams } from './lib/fileSelectionParams';
import { toOsAbsolutePath } from './lib/fileMeta';
import { SearchPanel } from './search/SearchPanel';
import { registerProjectSearchEscape } from './search/projectSearchEscape';
import { useProjectSearch } from './search/hooks/useProjectSearch';
import { ChangesPanel } from './changes/ChangesPanel';
import { ChangesToggleButton } from './changes/ChangesToggleButton';
import {
  clearChangeSelection,
  enterChangesView,
  exitChangesView,
  isChangesView,
  readChangeSelection,
  selectChange,
  type ChangeSelection,
} from './changes/changesParams';

const log = createLogger('cc-agent.workdir-browse.sidebar');

const SEARCH_MAX_MATCHES = 1000;

type SidebarMode = 'tree' | 'search';

function findEntryByRelPath(
  entries: ReadonlyMap<string, readonly DirEntry[]>,
  relPath: string,
): DirEntry | null {
  const slashIdx = relPath.lastIndexOf('/');
  const parent = slashIdx < 0 ? '' : relPath.slice(0, slashIdx);
  const list = entries.get(parent);
  if (!list) return null;
  return list.find((e) => e.relPath === relPath) ?? null;
}

export interface WorkdirBrowseSidebarProps {
  sessionId: string;
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
  displayName: string;
  projectKey: string | null;
  switchProjects: readonly DocModeSwitchProject[];
}

export function WorkdirBrowseSidebar({
  sessionId,
  workdir,
  remoteHostId = null,
  deviceId = null,
  displayName,
  projectKey,
  switchProjects,
}: WorkdirBrowseSidebarProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { confirm: confirmDialog } = useConfirmDialog();
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);

  const [mode, setMode] = useState<SidebarMode>('tree');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const lastResetWorkdirRef = useRef<string | null>(null);
  const lastRestoredWorkdirRef = useRef<string | null>(null);
  const search = useProjectSearch({
    sessionId,
    workdir,
    remoteHostId,
    deviceId,
    query: searchQuery,
    caseSensitive: searchCaseSensitive,
    maxMatches: SEARCH_MAX_MATCHES,
  });

  useEffect(() => {
    if (lastResetWorkdirRef.current === workdir) return;
    lastResetWorkdirRef.current = workdir;
    setMode('tree');
    setSearchQuery('');
    setSearchCaseSensitive(false);
    setFilterQuery('');
  }, [workdir]);

  useEffect(() => {
    const onOpen = () => {
      setMode('search');
      setTimeout(() => {
        const input = document.querySelector<HTMLInputElement>(
          'input[data-workdir-search-input]',
        );
        input?.focus();
        input?.select();
      }, 0);
    };
    window.addEventListener('workdir-open-project-search', onOpen);
    return () => window.removeEventListener('workdir-open-project-search', onOpen);
  }, []);

  useEffect(() => {
    if (mode !== 'search') return;
    return registerProjectSearchEscape(() => setMode('tree'));
  }, [mode]);

  const { showIgnoredDirs } = useFileBrowserPreference();
  const tree = useFileTree({
    workdir,
    remoteHostId,
    deviceId,
    hideMetaFiles: true,
    docMode: false,
    showIgnoredDirs,
  });

  const [filterQuery, setFilterQuery] = useState('');
  const projectFiles = useProjectFileList(workdir, remoteHostId, deviceId, {
    enabled: filterQuery.trim() !== '',
  });
  const filteredFiles = useMemo(
    () => filterFiles(filterQuery, projectFiles.files),
    [filterQuery, projectFiles.files],
  );

  const selectedPath = searchParams.get('file');
  const changesActive = isChangesView(searchParams);
  const changesVisible = changesActive && mode !== 'search';
  const changeSelection = readChangeSelection(searchParams);

  useEffect(() => {
    if (lastRestoredWorkdirRef.current === workdir) return;
    lastRestoredWorkdirRef.current = workdir;
    if (selectedPath) return;
    const remembered = loadSelectedFile(workdir);
    if (!remembered) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('file', remembered);
        return next;
      },
      { replace: true },
    );
    storeAddTab(workdir, remembered);
  }, [selectedPath, setSearchParams, workdir]);

  const confirmSwitchAway = useConfirmSwitchAwayIfDirty();
  const currentSelectedFile = searchParams.get('file');
  const canSwitchProject = hasSwitchableDocModeProject(
    switchProjects,
    projectKey,
    sessionId,
  );

  const handleBack = useCallback(async () => {
    if (!(await confirmSwitchAway(currentSelectedFile, null))) return;
    navigate('/cc-agent');
  }, [navigate, confirmSwitchAway, currentSelectedFile]);

  const handleSwitchProject = useCallback(
    async (project: DocModeSwitchProject) => {
      if (shouldIgnoreDocModeProjectSwitch(project, projectKey, sessionId)) return;
      if (!(await confirmSwitchAway(currentSelectedFile, null))) return;
      navigate(`/cc-agent/files/${project.sessionId}`, { replace: true });
    },
    [confirmSwitchAway, currentSelectedFile, navigate, projectKey, sessionId],
  );

  const handleSelectFile = useCallback(
    async (relPath: string) => {
      if (!(await confirmSwitchAway(currentSelectedFile, relPath))) return;
      setSearchParams(
        (prev) => buildNormalFileSelectionParams(prev, relPath),
        { replace: true },
      );
      saveSelectedFile(workdir, relPath);
      const openedNow = storeAddTab(workdir, relPath);
      if (openedNow) clearFileScroll(workdir, relPath);
    },
    [setSearchParams, workdir, confirmSwitchAway, currentSelectedFile],
  );

  const handleOpenMatch = useCallback(
    async (relPath: string, lineNumber: number) => {
      if (!(await confirmSwitchAway(currentSelectedFile, relPath))) return;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('file', relPath);
          next.set('search', searchQuery);
          next.set('line', String(lineNumber));
          return next;
        },
        { replace: true },
      );
      saveSelectedFile(workdir, relPath);
      storeAddTab(workdir, relPath);
    },
    [setSearchParams, workdir, searchQuery, confirmSwitchAway, currentSelectedFile],
  );

  const handleToggleSearchMode = useCallback(() => {
    setMode((m) => (m === 'search' ? 'tree' : 'search'));
  }, []);

  const handleToggleChanges = useCallback(async () => {
    if (!(await confirmSwitchAway(currentSelectedFile, null))) return;
    setSearchParams((prev) => enterChangesView(prev), { replace: true });
  }, [confirmSwitchAway, currentSelectedFile, setSearchParams]);

  const handleExitChanges = useCallback(() => {
    setSearchParams((prev) => exitChangesView(prev), { replace: true });
  }, [setSearchParams]);

  const changesToggleRef = useRef<HTMLButtonElement | null>(null);
  const changesWereActive = useRef(false);
  useEffect(() => {
    if (changesActive) {
      changesWereActive.current = true;
      return;
    }
    if (!changesWereActive.current) return;
    changesWereActive.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      changesToggleRef.current?.focus();
    }
  }, [changesActive]);

  const handleChangeSelect = useCallback(
    (selection: ChangeSelection | null) => {
      setSearchParams((prev) => (selection ? selectChange(prev, selection) : clearChangeSelection(prev)), {
        replace: true,
      });
    },
    [setSearchParams],
  );

  const handleCollapseAll = useCallback(() => {
    tree.collapseAll();
  }, [tree]);

  const handleRefresh = useCallback(() => {
    void tree.refresh();
    projectFiles.refresh();
  }, [tree, projectFiles]);

  const fileTreeRef = useRef<FileTreeViewHandle>(null);
  const revealFileInTree = useRevealFileInTree(tree, fileTreeRef);

  const handleSelectFromFilter = useCallback(
    async (relPath: string) => {
      const ok = await confirmSwitchAway(currentSelectedFile, relPath);
      if (!ok) return;
      setSearchParams(
        (prev) => buildNormalFileSelectionParams(prev, relPath),
        { replace: true },
      );
      saveSelectedFile(workdir, relPath);
      const openedNow = storeAddTab(workdir, relPath);
      if (openedNow) clearFileScroll(workdir, relPath);
      setFilterQuery('');
      void revealFileInTree(relPath);
    },
    [confirmSwitchAway, currentSelectedFile, revealFileInTree, setSearchParams, workdir],
  );

  const startInlineCreate = useCallback(
    (kind: 'file' | 'folder', parentRel: string) => {
      if (parentRel !== '' && !tree.expanded.has(parentRel)) {
        tree.toggleFolder(parentRel);
      }
      setPendingCreate({ kind, parentRel });
    },
    [tree],
  );
  const handleNewFile = useCallback(
    (parentRel: string) => startInlineCreate('file', parentRel),
    [startInlineCreate],
  );
  const handleNewFolder = useCallback(
    (parentRel: string) => startInlineCreate('folder', parentRel),
    [startInlineCreate],
  );

  const handlePendingSubmit = useCallback(
    async (name: string) => {
      if (!pendingCreate) return;
      const { kind, parentRel } = pendingCreate;
      if (name === '.' || name === '..' || /[\\/]/.test(name)) {
        toast.warning(t('ccAgent.workdirBrowse.invalidName'));
        setPendingCreate(null);
        return;
      }
      const newRel = parentRel === '' ? name : `${parentRel}/${name}`;
      setPendingCreate(null);
      const api = fileBrowserApiFor(deviceId);
      const res = kind === 'file'
        ? await api.createFile({ workdir, remoteHostId, relPath: newRel })
        : await api.createFolder({ workdir, remoteHostId, relPath: newRel });
      if (!res.ok) {
        log.warn(`create ${kind} failed`, { newRel, message: res.message });
        toast.error(t('ccAgent.workdirBrowse.createFailed', { message: res.message }));
        return;
      }
      if (kind === 'file') {
        handleSelectFile(newRel);
      }
    },
    [pendingCreate, workdir, handleSelectFile, t],
  );

  const handlePendingCancel = useCallback(() => {
    setPendingCreate(null);
  }, []);

  const handleDeleteFile = useCallback(
    async (entry: DirEntry) => {
      const ok = await confirmDialog({
        title: t('ccAgent.workdirBrowse.deleteFile.title'),
        description: t('ccAgent.workdirBrowse.deleteFile.description', { name: entry.name }),
        confirmText: t('ccAgent.workdirBrowse.deleteFile.confirm'),
        cancelText: t('ccAgent.workdirBrowse.deleteFile.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      const res = await fileBrowserApiFor(deviceId).deleteEntry({
        workdir,
        remoteHostId,
        relPath: entry.relPath,
      });
      if (!res.ok) {
        log.warn('delete failed', { relPath: entry.relPath, message: res.message });
        toast.error(t('ccAgent.workdirBrowse.deleteFailed', { message: res.message }));
        return;
      }
      storeRemoveTab(workdir, entry.relPath);
      if (selectedPath === entry.relPath) {
        saveSelectedFile(workdir, null);
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete('file');
            return next;
          },
          { replace: true },
        );
      }
    },
    [confirmDialog, selectedPath, setSearchParams, workdir, t],
  );

  const handleRevealInFolder = useCallback(
    async (entry: DirEntry) => {
      const abs = toOsAbsolutePath(workdir, entry.relPath);
      const res = await window.electronAPI.showItemInFolder({ filePath: abs });
      if (!res.success) {
        log.warn('reveal in folder failed', { relPath: entry.relPath, error: res.error });
        toast.error(t('ccAgent.workdirBrowse.revealFailed', { error: res.error ?? t('ccAgent.common.unknownError') }));
      }
    },
    [workdir, t],
  );

  const handleOpenInSidebarBrowser = useCallback(
    async (entry: DirEntry) => {
      await openHtmlFileByPreference(
        sessionId,
        toOsAbsolutePath(workdir, entry.relPath),
        t,
        {
          origin: resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId),
          workingDir: workdir,
        },
        'sidebar',
      );
    },
    [sessionId, workdir, deviceId, remoteHostId, t],
  );

  const handleOpenInBrowser = useCallback(
    async (entry: DirEntry) => {
      await openHtmlFileByPreference(
        sessionId,
        toOsAbsolutePath(workdir, entry.relPath),
        t,
        {
          origin: resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId),
          workingDir: workdir,
        },
        'external',
      );
    },
    [sessionId, workdir, deviceId, remoteHostId, t],
  );

  const handleRename = useCallback((entry: DirEntry) => {
    setPendingCreate(null);
    setRenamingPath(entry.relPath);
  }, []);

  const handleRenameCancel = useCallback(() => {
    setRenamingPath(null);
  }, []);

  const handleRenameSubmit = useCallback(
    async (newName: string) => {
      const entry = renamingPath
        ? findEntryByRelPath(tree.entries, renamingPath)
        : null;
      if (!renamingPath || !entry) {
        setRenamingPath(null);
        return;
      }
      if (newName === '.' || newName === '..' || /[\\/]/.test(newName)) {
        toast.warning(t('ccAgent.workdirBrowse.invalidName'));
        setRenamingPath(null);
        return;
      }
      const oldRel = entry.relPath;
      const slashIdx = oldRel.lastIndexOf('/');
      const parentRel = slashIdx < 0 ? '' : oldRel.slice(0, slashIdx);
      const newRel = parentRel === '' ? newName : `${parentRel}/${newName}`;
      if (newRel === oldRel) {
        setRenamingPath(null);
        return;
      }
      setRenamingPath(null);

      const res = await fileBrowserApiFor(deviceId).renameEntry({
        workdir,
        remoteHostId,
        fromRel: oldRel,
        toRel: newRel,
      });
      if (!res.ok) {
        log.warn('rename failed', { oldRel, newRel, message: res.message });
        toast.error(t('ccAgent.workdirBrowse.renameFailed', { message: res.message }));
        return;
      }

      storeRenameTabPrefix(workdir, oldRel, newRel);

      const isActiveHit =
        selectedPath !== null &&
        (selectedPath === oldRel || selectedPath.startsWith(`${oldRel}/`));
      if (isActiveHit) {
        const newSelected =
          selectedPath === oldRel
            ? newRel
            : `${newRel}/${selectedPath.slice(oldRel.length + 1)}`;
        saveSelectedFile(workdir, newSelected);
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set('file', newSelected);
            return next;
          },
          { replace: true },
        );
      }

      if (entry.type === 'directory') {
        const scopedShowIgnoredDirs = showIgnoredDirs && tree.showIgnoredDirsSupported !== false;
        const persisted = loadExpandedSet(workdir, { showIgnoredDirs: scopedShowIgnoredDirs });
        let dirty = false;
        const next = new Set<string>();
        for (const p of persisted) {
          if (p === oldRel) {
            next.add(newRel);
            dirty = true;
          } else if (p.startsWith(`${oldRel}/`)) {
            next.add(`${newRel}/${p.slice(oldRel.length + 1)}`);
            dirty = true;
          } else {
            next.add(p);
          }
        }
        if (dirty) saveExpandedSet(workdir, next, { showIgnoredDirs: scopedShowIgnoredDirs });
      }
    },
    [
      renamingPath,
      tree.entries,
      tree.showIgnoredDirsSupported,
      workdir,
      showIgnoredDirs,
      selectedPath,
      setSearchParams,
      t,
    ],
  );

  const handleCopyFilePath = useCallback(
    async (entry: DirEntry) => {
      const abs = toOsAbsolutePath(workdir, entry.relPath);
      try {
        await navigator.clipboard.writeText(abs);
        toast.success(t('ccAgent.workdirBrowse.pathCopied'));
      } catch (err) {
        log.warn('clipboard write failed', err);
        toast.warning(t('ccAgent.workdirBrowse.copyFailed'));
      }
    },
    [workdir, t],
  );

  return (
    <div className="flex h-full w-full min-h-0 flex-col">
      <div className="flex flex-col gap-0.5 pt-4 pr-3 pb-3.5 pl-3">
        <button
          type="button"
          onClick={handleBack}
          aria-label={t('ccAgent.workdirBrowse.backToProjects')}
          className={cn(
            'flex h-9 w-full items-center gap-2.5 rounded-full px-3',
            'text-foreground text-sm font-normal transition-colors',
            'hover:bg-sidebar-item-hover',
          )}
        >
          <ArrowLeft size={18} className="shrink-0" />
          <span className="leading-none mt-0.5">{t('ccAgent.workdirBrowse.backToProjects')}</span>
        </button>
      </div>

      <div className="flex items-center justify-between pt-2 pb-1 pl-6 pr-3">
        {changesActive || mode === 'search' ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-sm font-medium text-foreground">
              {changesVisible
                ? t('ccAgent.workdirBrowse.changes.title')
                : t('ccAgent.workdirBrowse.searchPanel.headingSearch')}
            </span>
            <span className="min-w-0 truncate text-11 text-sidebar-muted">
              {displayName}
            </span>
          </div>
        ) : canSwitchProject ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('ccAgent.workdirBrowse.switchProject')}>
                <button
                  type="button"
                  aria-label={t('ccAgent.workdirBrowse.switchProject')}
                  className={cn(
                    'flex min-w-0 items-center gap-1.5 rounded-full px-1.5 py-1 -ml-1.5',
                    'text-sm font-semibold text-foreground transition-colors',
                    'hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
                    'data-[state=open]:bg-sidebar-item-active data-[state=open]:text-sidebar-item-active-foreground',
                  )}
                >
                  <span className="min-w-0 truncate">{displayName}</span>
                  <ChevronDown size={14} strokeWidth={2} className="shrink-0 text-sidebar-action-icon" />
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              sideOffset={4}
              className="min-w-[180px] max-w-[260px]"
            >
              {switchProjects.map((project) => {
                const active = project.projectKey === projectKey;
                return (
                  <DropdownMenuItem
                    key={project.projectKey}
                    onSelect={() => handleSwitchProject(project)}
                  >
                    <span className="min-w-0 flex-1 truncate">{project.displayName}</span>
                    <span className="ml-2 shrink-0 text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                      {t('ccAgent.workdirBrowse.activeSessionCount', {
                        count: project.activeSessionCount,
                      })}
                    </span>
                    {active && <Check size={14} strokeWidth={2} className="ml-2 shrink-0 text-foreground" />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="truncate text-sm font-semibold text-foreground">
            {displayName}
          </span>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          <FileTreeHeaderActions
            mode={changesVisible ? 'changes' : mode}
            onToggleSearch={handleToggleSearchMode}
            onCollapseAll={handleCollapseAll}
            onRefresh={handleRefresh}
            ignoredDirsUnsupported={tree.showIgnoredDirsSupported === false}
            changesToggle={
              <ChangesToggleButton
                sessionId={sessionId}
                deviceId={deviceId}
                onToggle={() => void handleToggleChanges()}
                buttonRef={changesToggleRef}
              />
            }
            onExitChanges={handleExitChanges}
          />
        </div>
      </div>

      <div className="min-h-0 flex-1">
        <div className={cn('flex h-full flex-col', (changesActive || mode !== 'tree') && 'hidden')}>
          <FileFilterInput value={filterQuery} onChange={setFilterQuery} />
          {filterQuery ? (
            <FilterResultList
              files={filteredFiles}
              truncated={
                projectFiles.truncated || filteredFiles.length >= FILTER_RESULT_LIMIT
              }
              isLoading={projectFiles.isLoading}
              indexError={projectFiles.error}
              selectedPath={selectedPath}
              onSelectFile={handleSelectFromFilter}
            />
          ) : (
            <FileTreeView
              ref={fileTreeRef}
              tree={tree}
              scrollScope="doc"
              selectedPath={selectedPath}
              onSelectFile={handleSelectFile}
              onNewFile={handleNewFile}
              onNewFolder={handleNewFolder}
              onDeleteFile={handleDeleteFile}
              onCopyFilePath={handleCopyFilePath}
              onRevealInFolder={remoteHostId || deviceId ? undefined : handleRevealInFolder}
              onOpenInSidebarBrowser={handleOpenInSidebarBrowser}
              onOpenInBrowser={handleOpenInBrowser}
              onRename={handleRename}
              pendingCreate={pendingCreate}
              onPendingSubmit={handlePendingSubmit}
              onPendingCancel={handlePendingCancel}
              renamingPath={renamingPath}
              onRenameSubmit={handleRenameSubmit}
              onRenameCancel={handleRenameCancel}
            />
          )}
        </div>
        <div className={cn('h-full', changesVisible ? 'block' : 'hidden')}>
          {changesActive && (
            <ChangesPanel
              sessionId={sessionId}
              deviceId={deviceId}
              workdir={workdir}
              selection={changeSelection}
              onSelect={handleChangeSelect}
            />
          )}
        </div>
        <div className={cn('h-full', mode === 'search' ? 'block' : 'hidden')}>
          <SearchPanel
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
            maxMatches={SEARCH_MAX_MATCHES}
            onOpenMatch={handleOpenMatch}
          />
        </div>
      </div>
    </div>
  );
}
