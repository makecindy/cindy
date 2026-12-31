import { foldProjectOrderKey, projectShortlist } from '@cindy/maker-shared/project-order-sync';
import { useAskRepositoryTrust } from '@/hooks/useAskRepositoryTrust';
import { ProjectIcon } from '@/features/cc-agent/sidebar/ProjectIcon';
import { useProjectInfo } from '@/features/cc-agent/hooks/useProjectInfo';
import { resolveProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import {
  Check,
  Pin,
  PinOff,
  Folder,
  FolderPlus,
  Globe,
  Loader2,
  MessageCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';

import { cn } from '@/lib/utils';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';

const RECENT_FOLDERS_KEY = 'cc-agent-recent-folders';
const MAX_RECENT = 5;

export interface RecentFolder {
  path: string;
  name: string;
}

export interface FolderPickerOption {
  key?: string;
  path: string;
  name: string;
  description?: string;
  missing?: boolean;
  remoteDevice?: {
    deviceId: string;
    deviceName: string;
  };
}

function PickerProjectIcon({ project }: { project: FolderPickerOption }) {
  const deviceId = project.remoteDevice?.deviceId ?? null;
  const info = useProjectInfo(deviceId);
  const projectKey = `local:${project.path}`;
  return <ProjectIcon value={resolveProjectIcon(info, projectKey)} projectKey={projectKey}
    projectName={project.name} deviceId={deviceId}
    automaticEnabled={(info?.settingsVersion ?? 0) >= 4} size={24} />;
}

export interface FolderPickerDeviceScope {
  deviceId: string;
  deviceName: string;
  status: 'loading' | 'ready' | 'error';
  error?: string | null;
  retry?: () => void;
}

export type FolderPickerSelectSource = 'project' | 'recent' | 'browse' | 'dialogue';

const WHEEL_LINE_HEIGHT = 16;

const PROJECT_SEARCH_MIN_COUNT = 5;

const PROJECT_LIST_MAX_HEIGHT_CLASS = 'max-h-[252px]';

const LIST_SHRINK_MIN_HEIGHT_CLASS = 'min-h-[66px]';

const DEFAULT_COLLISION_PADDING = 8;

export function filterFolderPickerOptions(
  options: readonly FolderPickerOption[],
  query: string,
): readonly FolderPickerOption[] {
  const needle = normalizeSearchText(query.trim());
  if (!needle) return options;
  return options.filter((option) =>
    [option.name, option.description, option.path].some(
      (field) =>
        !!field &&
        matchesSearchText(field, needle),
    ),
  );
}

export function getRecentFolders(): RecentFolder[] {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentFolder[];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function addRecentFolder(folderPath: string): void {
  const name = folderPath.split(/[\\/]/).pop() ?? folderPath;
  const current = getRecentFolders();
  const filtered = current.filter((f) => f.path !== folderPath);
  const updated = [{ path: folderPath, name }, ...filtered].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(updated));
  } catch {
  }
}

function normalizeWheelDeltaY(e: WheelEvent): number {
  if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) return e.deltaY * WHEEL_LINE_HEIGHT;
  if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) return e.deltaY * window.innerHeight;
  return e.deltaY;
}

function canScrollBy(el: HTMLElement | null, deltaY: number): el is HTMLElement {
  if (!el || el.scrollHeight <= el.clientHeight) return false;
  if (deltaY > 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  if (deltaY < 0) return el.scrollTop > 0;
  return false;
}

function handleFolderPickerWheel(e: WheelEvent) {
  e.stopPropagation();

  const current = e.currentTarget;
  if (!(current instanceof HTMLElement)) return;
  const target = e.target instanceof Element ? e.target : null;
  const deltaY = normalizeWheelDeltaY(e);
  const list = current.querySelector<HTMLElement>('[data-folder-picker-scroll="true"]');
  const section = current.querySelector<HTMLElement>('[data-folder-picker-section="true"]');
  const rowList = target?.closest<HTMLElement>('[data-folder-picker-scroll="true"]') ?? null;
  if (rowList && (canScrollBy(rowList, deltaY) || !canScrollBy(section, deltaY))) return;

  if (!e.cancelable || e.defaultPrevented) return;
  e.preventDefault();
  const scrollRoot = rowList
    ? section
    : canScrollBy(list, deltaY)
      ? list
      : canScrollBy(section, deltaY)
        ? section
        : null;
  if (!scrollRoot) return;

  scrollRoot.scrollTop += deltaY;
}

interface FolderPickerPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (
    folderPath: string,
    source: FolderPickerSelectSource,
    option?: FolderPickerOption,
  ) => void | Promise<void>;
  projectOptions?: readonly FolderPickerOption[];
  allowDialogue?: boolean;
  allowRemove?: boolean;
  staticProjectIcons?: boolean;
  alwaysShowProjectSearch?: boolean;
  quick?: { path: string | null; disabled: boolean };
  pins?: { isPinned(path: string): boolean; toggle?: (path: string) => Promise<void> };
  deviceScope?: FolderPickerDeviceScope;
  onRemoveRemoteProject?: (option: FolderPickerOption) => void | Promise<void>;
  onAddRemoteProject?: (deviceId?: string) => void;
  onCreateProject?: () => void;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  collisionPadding?: number;
  children: React.ReactNode;
}

export function FolderPickerPopover({
  open,
  onOpenChange,
  onSelect,
  projectOptions,
  allowDialogue = true,
  allowRemove = true,
  staticProjectIcons = false,
  alwaysShowProjectSearch = false,
  quick,
  pins,
  deviceScope,
  onRemoveRemoteProject,
  onAddRemoteProject,
  onCreateProject,
  side,
  align = 'end',
  sideOffset = 4,
  collisionPadding,
  children,
}: FolderPickerPopoverProps) {
  const { t } = useTranslation();
  const isProjectPicker = projectOptions !== undefined;
  const effectiveProjectOptions = useMemo(
    () => (projectOptions ?? []).filter((option) => !isTeammateProjectPath(option.path)),
    [projectOptions],
  );
  const recentFolders = (open && !isProjectPicker ? getRecentFolders() : [])
    .filter((folder) => !isTeammateProjectPath(folder.path));
  const selectionPendingRef = useRef(false);
  const [selectionPending, setSelectionPending] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const [browseFailed, setBrowseFailed] = useState(false);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const [popoverEl, setPopoverEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!popoverEl) return;
    popoverEl.addEventListener('wheel', handleFolderPickerWheel, { passive: false });
    return () => popoverEl.removeEventListener('wheel', handleFolderPickerWheel);
  }, [popoverEl]);
  const [projectScrollEl, setProjectScrollEl] = useState<HTMLDivElement | null>(null);
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });
  const showProjectSearch =
    isProjectPicker && (alwaysShowProjectSearch || effectiveProjectOptions.length >= PROJECT_SEARCH_MIN_COUNT);
  const activeProjectQuery = showProjectSearch ? projectQuery.trim() : '';
  const visibleProjectOptions = useMemo(
    () => filterFolderPickerOptions(effectiveProjectOptions, activeProjectQuery),
    [effectiveProjectOptions, activeProjectQuery],
  );
  const [highlight, setHighlight] = useState<{ query: string; index: number | null }>({
    query: '',
    index: null,
  });
  const resetHighlight = () => setHighlight({ query: '', index: null });
  const highlightIndex = Math.min(
    highlight.index !== null && highlight.query === activeProjectQuery
      ? highlight.index
      : activeProjectQuery
        ? 0
        : -1,
    visibleProjectOptions.length - 1,
  );
  const setHighlightIndex = (index: number) => {
    if (index === highlightIndex) return;
    setHighlight({ query: activeProjectQuery, index });
  };

  useEffect(() => {
    if (!open) {
      setProjectQuery('');
      setHighlight({ query: '', index: null });
      setBrowseFailed(false);
    }
  }, [open]);

  const searchAutoFocusedRef = useRef(false);
  useEffect(() => {
    if (!open) {
      searchAutoFocusedRef.current = false;
      return;
    }
    const input = projectSearchRef.current;
    if (!showProjectSearch || !input || searchAutoFocusedRef.current) return;
    searchAutoFocusedRef.current = true;
    const active = document.activeElement;
    if (active === input) return;
    const content = input.closest('[role="dialog"]');
    if (!active || active === document.body || content?.contains(active)) input.focus();
  }, [open, showProjectSearch]);

  const updateScrollFade = useCallback(() => {
    const el = projectScrollEl;
    const next = el
      ? {
          top: el.scrollTop > 1,
          bottom: el.scrollTop + el.clientHeight < el.scrollHeight - 1,
        }
      : { top: false, bottom: false };
    setScrollFade((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
  }, [projectScrollEl]);

  useLayoutEffect(() => {
    updateScrollFade();
  }, [visibleProjectOptions, deviceScope?.status, updateScrollFade]);

  const askTrust = useAskRepositoryTrust();
  const handleSelectPath = async (
    folderPath: string,
    source: FolderPickerSelectSource,
    option?: FolderPickerOption,
  ): Promise<void> => {
    if (selectionPendingRef.current) return;
    selectionPendingRef.current = true;
    setSelectionPending(true);
    try {
      if (folderPath && source !== 'dialogue' && !deviceScope && !option?.remoteDevice) {
        const current = askTrust(folderPath, () => onOpenChange(false));
        if (current !== true && !(await current)) return;
      }
      await onSelect(folderPath, source, option);
    } finally {
      selectionPendingRef.current = false;
      setSelectionPending(false);
      onOpenChange(false);
    }
  };

  const handleRemoveProject = (project: FolderPickerOption) => {
    if (project.remoteDevice) {
      void onRemoveRemoteProject?.(project);
      return;
    }
    void recentWorkdirsStore.remove(project.path);
  };

  const renderProject = (project: FolderPickerOption, index: number) => {
    const canRemove = allowRemove && (!project.remoteDevice || onRemoveRemoteProject !== undefined);
    const isHighlighted = index === highlightIndex;
    return (
      <div
        key={project.key ?? project.path}
        data-folder-picker-index={index}
        data-highlighted={isHighlighted || undefined}
        onMouseMove={(e) => {
          if (e.movementX === 0 && e.movementY === 0) return;
          setHighlightIndex(index);
        }}
        className={cn(
          'group flex w-full scroll-my-6 items-center gap-3 rounded-lg px-3 py-2.5',
          'transition-colors',
          isHighlighted && 'bg-[var(--folder-item-hover)]',
        )}
      >
        <button
          type="button"
          disabled={selectionPending}
          onClick={() => handleSelectPath(project.path, 'project', project)}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left',
            'outline-none',
          )}
        >
          <span aria-hidden="true" className={cn('shrink-0', project.missing && 'opacity-50')}>
            {staticProjectIcons ? <ProjectIcon value={null} projectKey={project.path} projectName={project.name} automaticEnabled={false} size={24} /> : <PickerProjectIcon project={project} />}
          </span>
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <span
              className={cn(
                'w-full truncate text-sm font-medium text-[var(--folder-item-name)]',
                project.missing && 'opacity-50',
              )}
            >
              {project.name}
            </span>
            {(project.description || project.missing) && (
              <span
                className={cn(
                  'w-full truncate text-xs text-[var(--folder-item-path)]',
                  project.missing && 'opacity-50',
                )}
              >
                {project.missing && (
                  <span className="text-[var(--error-fg)]">
                    {t('newChat.folderPicker.missingDir')}
                    {project.description ? ' · ' : ''}
                  </span>
                )}
                {project.description}
              </span>
            )}
          </div>
        </button>
        {pins?.toggle && !project.missing && (
          <button type="button" disabled={selectionPending}
            aria-label={t(pins.isPinned(project.path) ? 'ccAgent.sidebar.sessionMenu.unpin' : 'ccAgent.sidebar.sessionMenu.pin')}
            className={cn('rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
              !pins.isPinned(project.path) && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
            onClick={() => void pins.toggle?.(project.path)}>
            <Pin size={14} fill={pins.isPinned(project.path) ? 'currentColor' : 'none'} />
          </button>
        )}
        {canRemove && (
          <button
            type="button"
            disabled={selectionPending}
            aria-label={t('newChat.folderPicker.removeFromList')}
            onClick={() => handleRemoveProject(project)}
            className={cn(
              'flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
              'text-[var(--folder-item-path)] opacity-0 transition-opacity',
              'group-hover:opacity-100 focus-visible:opacity-100',
              'hover:bg-[var(--surface-hover)] hover:text-[var(--folder-item-name)]',
              'outline-none',
            )}
          >
            <X size={14} />
          </button>
        )}
      </div>
    );
  };

  const handleChooseDifferent = async () => {
    if (onCreateProject) {
      onOpenChange(false);
      onCreateProject();
      return;
    }
    if (deviceScope) {
      onAddRemoteProject?.(deviceScope.deviceId);
      onOpenChange(false);
      return;
    }
    setBrowseFailed(false);
    const result = await window.electronAPI.showOpenDirectoryDialog().catch(() => {
      setBrowseFailed(true);
      return undefined;
    });
    if (!result) return;
    if (!result.canceled && result.path) {
      await handleSelectPath(result.path, 'browse');
    }
  };

  const projectSearch = showProjectSearch ? (
    <div className="sticky top-0 z-10 bg-[var(--folder-picker-bg)] px-1 pb-1">
      <SearchInput
        surface="panel"
        inputRef={projectSearchRef}
        value={projectQuery}
        onChange={(value) => {
          setProjectQuery(value);
          resetHighlight();
          if (projectScrollEl) projectScrollEl.scrollTop = 0;
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const last = visibleProjectOptions.length - 1;
            if (last < 0) return;
            e.preventDefault();
            const next =
              e.key === 'ArrowDown'
                ? Math.min(highlightIndex + 1, last)
                : highlightIndex < 0
                  ? last
                  : Math.max(highlightIndex - 1, 0);
            setHighlightIndex(next);
            projectScrollEl
              ?.querySelector<HTMLElement>(`[data-folder-picker-index="${next}"]`)
              ?.scrollIntoView?.({ block: 'nearest' });
            return;
          }
          if (e.key !== 'Enter') return;
          const target = visibleProjectOptions[highlightIndex];
          if (!target) return;
          e.preventDefault();
          void handleSelectPath(target.path, 'project', target);
        }}
        placeholder={t('newChat.folderPicker.searchProjects')}
        aria-label={t('newChat.folderPicker.searchProjects')}
      />
    </div>
  ) : null;

  const [contextPath, setContextPath] = useState<string>();
  const picker = (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        ref={setPopoverEl}
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding ?? DEFAULT_COLLISION_PADDING}
        className={cn(
          'flex max-h-[var(--radix-popover-content-available-height)] w-[320px] flex-col rounded-xl p-2',
          'bg-[var(--folder-picker-bg)]',
          'border border-[var(--folder-picker-border)]',
        )}
        onOpenAutoFocus={(e) => {
          const input = projectSearchRef.current;
          if (!input) return;
          e.preventDefault();
          input.focus();
        }}
        onEscapeKeyDown={(e) => {
          if (e.isComposing) {
            e.preventDefault();
            return;
          }
          if (!projectQuery) return;
          e.preventDefault();
          setProjectQuery('');
          resetHighlight();
        }}
        aria-busy={selectionPending}
      >
        <div
          data-folder-picker-section="true"
          className="-mr-2 flex min-h-0 shrink flex-col overflow-y-auto overflow-x-hidden overscroll-contain pr-2"
        >
          {isProjectPicker && (
            <>
              {alwaysShowProjectSearch && projectSearch}
              {allowDialogue && (
                <>
                  <div className="px-3 py-2">
                    <span className="text-xs font-normal text-[var(--folder-label)]">
                      {t('newChat.folderPicker.dialogueOrSelectProject')}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={selectionPending}
                    onClick={() => handleSelectPath('', 'dialogue')}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                      'transition-colors outline-none',
                      'hover:bg-[var(--folder-item-hover)]',
                    )}
                  >
                    <MessageCircle size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
                    <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
                      {t('newChat.folderPicker.dialogue')}
                    </span>
                  </button>
                </>
              )}
              <div className="px-3 pb-1 pt-3">
                <span className="text-xs font-normal text-[var(--folder-label)]">
                  {t('newChat.folderPicker.projects')}
                </span>
              </div>
              {!alwaysShowProjectSearch && projectSearch}
              <div
                ref={setProjectScrollEl}
                data-folder-picker-scroll="true"
                onScroll={updateScrollFade}
                onMouseLeave={() => {
                  if (!activeProjectQuery) setHighlightIndex(-1);
                }}
                className={cn(
                  'pending-queue-scroll -mr-2 overflow-x-hidden overflow-y-auto overscroll-contain pr-2',
                  scrollFade.top && 'folder-picker-fade-top',
                  scrollFade.bottom && 'folder-picker-fade-bottom',
                  PROJECT_LIST_MAX_HEIGHT_CLASS,
                  visibleProjectOptions.length > 1 && LIST_SHRINK_MIN_HEIGHT_CLASS,
                )}
              >
                {deviceScope?.status === 'loading' ? (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-sm text-[var(--folder-item-path)]">
                    <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
                      <Loader2 size={14} />
                    </span>
                    <span>{t('newChat.addRemoteProject.existingLoading')}</span>
                  </div>
                ) : deviceScope?.status === 'error' ? (
                  <>
                    <ErrorNotice
                      role="alert"
                      className="mx-1"
                      message={t('newChat.folderPicker.remoteProjectsLoadFailed', {
                        device: deviceScope.deviceName,
                      })}
                      actions={
                        deviceScope.retry && (
                          <Button
                            size="sm"
                            compact
                            disabled={selectionPending}
                            onClick={deviceScope.retry}
                          >
                            <RefreshCw size={12} />
                            {t('newChat.folderPicker.retryRemoteProjects')}
                          </Button>
                        )
                      }
                    />
                    {visibleProjectOptions.map(renderProject)}
                  </>
                ) : visibleProjectOptions.length > 0 ? (
                  visibleProjectOptions.map(renderProject)
                ) : activeProjectQuery ? (
                  <div
                    role="status"
                    className="px-3 py-2.5 text-sm text-[var(--folder-item-path)]"
                  >
                    {t('newChat.folderPicker.noMatchingProjects')}
                  </div>
                ) : deviceScope && onAddRemoteProject ? (
                  <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <span className="min-w-0 text-xs text-[var(--folder-item-path)]">
                      {t('newChat.addRemoteProject.existingEmpty')}
                    </span>
                    <button
                      type="button"
                      disabled={selectionPending}
                      onClick={() => {
                        onAddRemoteProject(deviceScope.deviceId);
                        onOpenChange(false);
                      }}
                      className="shrink-0 text-xs font-medium text-[var(--folder-item-name)] hover:underline"
                    >
                      {t('newChat.addRemoteProject.tabBrowse')}
                    </button>
                  </div>
                ) : (
                  <div className="px-3 py-2.5 text-sm text-[var(--folder-item-path)]">
                    {t('newChat.folderPicker.noProjects')}
                  </div>
                )}
              </div>
            </>
          )}

          {!isProjectPicker && recentFolders.length > 0 && (
            <>
              <div className="px-3 py-2">
                <span className="text-xs font-normal text-[var(--folder-label)]">
                  {t('newChat.folderPicker.recent')}
                </span>
              </div>
              <div
                data-folder-picker-scroll="true"
                className={cn(
                  'pending-queue-scroll -mr-2 overflow-x-hidden overflow-y-auto overscroll-contain pr-2',
                  PROJECT_LIST_MAX_HEIGHT_CLASS,
                  recentFolders.length > 1 && LIST_SHRINK_MIN_HEIGHT_CLASS,
                )}
              >
                {recentFolders.map((folder) => (
                  <button
                    key={folder.path}
                    type="button"
                    disabled={selectionPending}
                    onClick={() => handleSelectPath(folder.path, 'recent')}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                      'transition-colors outline-none',
                      'hover:bg-[var(--folder-item-hover)]',
                    )}
                  >
                    <Folder size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
                    <div className="flex min-w-0 flex-1 flex-col items-start">
                      <span className="w-full truncate text-sm font-medium text-[var(--folder-item-name)]">
                        {folder.name}
                      </span>
                      <span className="w-full truncate text-xs text-[var(--folder-item-path)]">
                        {folder.path}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="shrink-0">
          {(isProjectPicker || recentFolders.length > 0) && (
            <div className="mx-2 my-1 h-px bg-[var(--folder-picker-border)]" />
          )}
          {browseFailed && (
            <ErrorNotice
              role="alert"
              className="mx-1"
              message={t('newChat.folderPicker.browseFailed')}
            />
          )}
          <button
            type="button"
            disabled={selectionPending}
            onClick={handleChooseDifferent}
            className={cn(
              'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
              'transition-colors outline-none',
              'hover:bg-[var(--folder-item-hover)]',
            )}
          >
            <FolderPlus size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
            <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
              {onCreateProject
                ? t('projectSettings.createTitle')
                : isProjectPicker
                  ? t('newChat.folderPicker.browseProjectFolder')
                  : t('newChat.folderPicker.browseFolder')}
            </span>
          </button>

          {isProjectPicker && onAddRemoteProject && !deviceScope && (
            <button
              type="button"
              disabled={selectionPending}
              onClick={() => {
                onAddRemoteProject();
                onOpenChange(false);
              }}
              className={cn(
                'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                'transition-colors outline-none',
                'hover:bg-[var(--folder-item-hover)]',
              )}
            >
              <Globe size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
              <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
                {t('newChat.projectPicker.addRemoteProject')}
              </span>
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
  if (!quick) return picker;
  const selected = (option: FolderPickerOption) => !!quick.path &&
    foldProjectOrderKey('local:' + option.path) === foldProjectOrderKey('local:' + quick.path);
  const choices = projectShortlist(effectiveProjectOptions.filter(option => !option.missing), 9, selected);
  return <div className="w-full min-w-0">
    <div className="mb-2 flex items-center justify-between">
      <span className="text-13 font-medium text-[var(--text-secondary)]">{t('newChat.folderPicker.projects')}</span>
      {picker}
    </div>
    <div className="grid grid-cols-3 gap-2">
      {choices.map(project => {
        const active = selected(project);
        const pinned = pins?.isPinned(project.path);
        const disabled = quick.disabled || selectionPending;
        const button = <button type="button" disabled={disabled} title={project.description || project.path}
          aria-pressed={active}
          onContextMenu={event => {
            if (disabled || !pins?.toggle) return;
            event.preventDefault();
            setContextPath(project.path);
          }}
          onClick={() => { if (!active) void handleSelectPath(project.path, 'project', project); }}
          className={cn('flex h-11 w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 text-13 disabled:opacity-50',
            active ? 'border-[var(--bot-unread-bg)] bg-[color-mix(in_srgb,var(--bot-unread-bg)_10%,var(--surface))]'
              : 'border-transparent bg-[var(--surface-chip)] hover:bg-[var(--surface-hover)]')}>
          <PickerProjectIcon project={project} />
          <span className="min-w-0 flex-1 truncate text-left">{project.name}</span>
          {pinned && <Pin className="shrink-0 text-[var(--text-secondary)]" size={14} />}
          {active && <Check className="shrink-0 text-[var(--bot-unread-bg)]" size={16} />}
        </button>;
        return <Popover key={project.key ?? project.path} open={contextPath === project.path}
          onOpenChange={next => { if (!next) setContextPath(undefined); }}>
          <PopoverAnchor asChild>{button}</PopoverAnchor>
          <PopoverContent className="w-auto p-1" align="start" sideOffset={2}>
            <button type="button" className="flex items-center gap-2 rounded-md px-3 py-2 text-13 hover:bg-[var(--surface-hover)]"
              disabled={disabled || !pins?.toggle} onClick={() => {
                setContextPath(undefined);
                void pins?.toggle?.(project.path);
              }}>
              {pinned ? <PinOff size={15} /> : <Pin size={15} />}
              {t(pinned ? 'ccAgent.sidebar.sessionMenu.unpin' : 'ccAgent.sidebar.sessionMenu.pin')}
            </button>
          </PopoverContent>
        </Popover>;
      })}
    </div>
  </div>;
}
