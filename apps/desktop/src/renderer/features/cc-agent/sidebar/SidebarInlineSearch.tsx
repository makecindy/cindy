import { useEffect, useRef, useState } from 'react';
import { Folder, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { requestConversationSearch } from '@/state/conversationSearchRequest';
import { cn } from '@/lib/utils';
import {
  isSearchProjectOption,
  PinnedSearchChip,
  SearchFilterMenu,
  type useConversationSearch,
} from './ConversationSearchBox';
import { projectSearchSessionIds, type ProjectNode as ProjectNodeData } from '../lib/projectGrouping';
import { projectDisplayLabelWithMachine } from '../lib/remoteProjectIdentity';

export interface SidebarInlineSearchProps {
  search: ReturnType<typeof useConversationSearch>;
  allKnownProjects: ProjectNodeData[];
  openSignal: number;
  onSearchActive?: () => void;
  onFocusLeave?: () => void;
}

export function SidebarInlineSearch({
  search,
  allKnownProjects,
  openSignal,
  onSearchActive,
  onFocusLeave,
}: SidebarInlineSearchProps) {
  const { t } = useTranslation();
  const searchShortcut = useAppShortcutDisplay('search-tasks');
  const inputRef = useRef<HTMLInputElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [forceOpen, setForceOpen] = useState(false);

  const expanded = hovered || focusWithin || menuOpen || forceOpen || search.pinnedOnly || search.query.length > 0;

  const recentProjects: ProjectNodeData[] = [];
  if (
    focusWithin &&
    !menuOpen &&
    !search.query.trim() &&
    search.projectSelection === 'all' &&
    search.lockedSessionGroupName == null
  ) {
    for (const project of allKnownProjects) {
      if (!isSearchProjectOption(project)) continue;
      recentProjects.push(project);
      if (recentProjects.length === 3) break;
    }
  }

  const lockedProject = search.lockedProjectKey
    ? (allKnownProjects.find((project) => project.projectKey === search.lockedProjectKey) ?? null)
    : null;
  const lockedProjectLabel = lockedProject
    ? projectDisplayLabelWithMachine(lockedProject)
    : search.lockedSessionGroupName ?? search.lockedProjectName;

  useEffect(() => {
    if (!openSignal) return;
    setForceOpen(true);
    const id = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(id);
  }, [openSignal]);

  const onSearchActiveRef = useRef(onSearchActive);
  useEffect(() => {
    onSearchActiveRef.current = onSearchActive;
  });
  useEffect(() => {
    if (search.trimmed) onSearchActiveRef.current?.();
  }, [search.trimmed]);

  const activate = () => {
    search.resume();
    setForceOpen(true);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  return (
    <div
      data-conversation-search-surface
      data-sidebar-icon-motion="trigger"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocusWithin(true)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !recentProjects.length || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        if (event.target instanceof HTMLElement) event.target.blur();
      }}
      onBlurCapture={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setFocusWithin(false);
        setForceOpen(false);
        if (!menuOpen) onFocusLeave?.();
      }}
      className={cn(
        'relative flex h-8 w-full items-center gap-2.5 rounded-full border pl-3 transition-colors',
        expanded
          ? 'border-[var(--border-default)] bg-[var(--sidebar-search-input-bg)] pr-1.5'
          : 'border-transparent pr-3',
      )}
    >
      {search.pinnedOnly ? (
        <PinnedSearchChip onRemove={() => {
          search.setProjectSelection('all');
          inputRef.current?.focus();
        }} />
      ) : (
        <Search size={15} strokeWidth={1.8} className="shrink-0 text-[var(--sidebar-nav-text)]" />
      )}
      {expanded ? (
        <>
          {(search.lockedProjectKey || search.lockedSessionGroupName) && (
            <span className="flex min-w-0 max-w-[48%] shrink items-center gap-1 rounded-full bg-[var(--surface-chip)] py-0.5 pl-2 pr-0.5 text-xs text-[var(--text-secondary)]">
              <span className="min-w-0 truncate">{lockedProjectLabel}</span>
              <Tip text={t('ccAgent.search.filter.reset')} side="bottom">
                <button
                  type="button"
                  onClick={(event) => {
                    search.clearLock();
                    event.currentTarget.blur();
                  }}
                  aria-label={t('ccAgent.search.filter.reset')}
                  className={cn(
                    'flex size-4 shrink-0 items-center justify-center rounded-full',
                    'text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-primary)]',
                  )}
                >
                  <X size={11} />
                </button>
              </Tip>
            </span>
          )}
          <input
            ref={inputRef}
            onFocus={search.resume}
            onClick={search.resume}
            value={search.query}
            onChange={(event) => search.setQuery(event.target.value)}
            placeholder={t('ccAgent.search.placeholder')}
            aria-label={t('ccAgent.search.placeholder')}
            className="min-w-0 flex-1 bg-transparent text-sm leading-none text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
          />
          {search.query && (
            <Tip text={t('ccAgent.search.clear')} side="bottom">
              <button
                type="button"
                onClick={(event) => {
                  search.setQuery('');
                  event.currentTarget.blur();
                }}
                aria-label={t('ccAgent.search.clear')}
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-full',
                  'text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-primary)]',
                )}
              >
                <X size={13} />
              </button>
            </Tip>
          )}
          {!search.query && searchShortcut ? (
            <span
              aria-hidden="true"
              className="shrink-0 text-11 font-normal tracking-wider text-[var(--cmd-palette-item-meta)]"
            >
              {searchShortcut}
            </span>
          ) : null}
          <SearchFilterMenu
            matchAll={search.matchAll}
            onMatchAllChange={search.setMatchAll}
            status={search.statusFilter}
            agentKind={search.agentFilter}
            lastActivity={search.lastActivityFilter}
            projects={search.projectSelection}
            sortBy={search.sortBy}
            allKnownProjects={allKnownProjects}
            activeCount={search.activeFilterCount}
            lockedProjectKey={search.lockedProjectKey}
            lockedProjectName={search.lockedProjectName}
            lockedSessionGroupName={search.lockedSessionGroupName}
            onStatusChange={search.setStatusFilter}
            onAgentKindChange={search.setAgentFilter}
            onLastActivityChange={search.setLastActivityFilter}
            onProjectsChange={search.setProjectSelection}
            onSortChange={search.setSortBy}
            onReset={search.resetFilters}
            onOpenChange={setMenuOpen}
            compact
          />
        </>
      ) : (
        <button
          type="button"
          onClick={activate}
          onFocus={activate}
          aria-label={t('ccAgent.search.open')}
          className="min-w-0 flex-1 truncate text-left text-sm font-normal leading-none text-[var(--sidebar-nav-text)]"
        >
          {t('ccAgent.search.open')}
        </button>
      )}
      {recentProjects.length > 0 && (
        <div
          role="group"
          aria-label={t('ccAgent.sidebar.projects')}
          className="absolute inset-x-0 top-full z-dropdown mt-1 rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 shadow-[shadow:var(--shadow-menu)]"
        >
          <div className="px-2 py-1 text-xs text-[var(--text-secondary)]">
            {t('newChat.folderPicker.recent')}
          </div>
          {recentProjects.map((project) => {
            const label = projectDisplayLabelWithMachine(project);
            return (
              <button
                key={project.projectKey}
                type="button"
                title={label}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  inputRef.current?.focus({ preventScroll: true });
                  requestConversationSearch({
                    projectKey: project.projectKey,
                    projectName: label,
                    sessionIds: projectSearchSessionIds(project),
                    workingDir: project.workingDir,
                    deviceLinkDeviceId: project.deviceLinkDeviceId,
                  });
                }}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-13 text-[var(--cmd-palette-item-text)] hover:bg-sidebar-item-hover focus-visible:bg-sidebar-item-hover"
              >
                <Folder size={14} aria-hidden="true" className="shrink-0 text-[var(--cmd-palette-item-icon)]" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
