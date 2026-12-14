import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Folder, Globe, Search, X, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useTaskListMode } from '@/hooks/useTaskListMode';
import { cn } from '@/lib/utils';
import { SearchInput } from '@/components/ui/search-input';
import { Tip } from '@/components/ui/tooltip';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { DeviceChipStrip } from './DeviceChipStrip';
import { useSidebarDeviceView } from './deviceViewPrefs';
import { MachineSwitcherMenu } from './MachineSwitcherMenu';
import { sidebarContentFilterCount } from '../hooks/helpers/sidebarFilterCore';
import { SidebarFilterPopover, type SidebarPluginHarness } from './SidebarFilterPopover';
import type { ProjectNode as ProjectNodeData } from '../lib/projectGrouping';
import {
  buildSidebarProjectSearchEntries,
  filterSidebarProjectSearchEntries,
  type SidebarProjectSearchEntry,
} from '../lib/sidebarProjectSearch';
import type { UseSidebarFilterReturn } from '../hooks/useSidebarFilter';

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  'group-has-[[data-state=open]]/sidebar-header:pointer-events-auto group-has-[[data-state=open]]/sidebar-header:opacity-100',
);

export interface MainListScopeHeaderProjectSearch {
  searchableProjects: readonly ProjectNodeData[];
  hiddenProjectKeys: ReadonlySet<string>;
  projectKeyScope: ProjectKeyComparisonScope;
  onLocateProject: (project: ProjectNodeData) => void;
  onRestoreAndLocateProject: (project: ProjectNodeData) => Promise<boolean>;
}

function InlineProjectSearchPanel({
  entries,
  onLocateProject,
  onRestoreAndLocateProject,
  onClose,
}: {
  entries: readonly SidebarProjectSearchEntry[];
  onLocateProject: (project: ProjectNodeData) => void;
  onRestoreAndLocateProject: (project: ProjectNodeData) => Promise<boolean>;
  onClose: (restoreFocus: boolean) => void;
}): ReactNode {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const matches = useMemo(() => filterSidebarProjectSearchEntries(entries, query), [entries, query]);
  const visibleMatches = useMemo(() => matches.filter((entry) => !entry.hidden), [matches]);
  const visibleIndexByKey = useMemo(
    () => new Map(visibleMatches.map((entry, index) => [entry.project.projectKey, index])),
    [visibleMatches],
  );
  const clampedActiveIndex = visibleMatches.length > 0 ? Math.min(activeIndex, visibleMatches.length - 1) : 0;

  const selectVisible = (project: ProjectNodeData) => { onLocateProject(project); onClose(false); };
  const restoreHidden = async (project: ProjectNodeData) => {
    if (restoringKey !== null) return;
    setRestoringKey(project.projectKey);
    try {
      if (await onRestoreAndLocateProject(project) && mountedRef.current) onClose(false);
    } finally {
      if (mountedRef.current) setRestoringKey(null);
    }
  };

  return (
    <>
      <div className="flex items-center px-3">
        <SearchInput
          surface="panel"
          autoFocus
          value={query}
          onChange={(next) => { setQuery(next); setActiveIndex(0); }}
          placeholder={t('ccAgent.sidebar.projectSearch.placeholder')}
          aria-label={t('ccAgent.sidebar.projectSearch.placeholder')}
          className="w-full"
          inputClassName="h-7 text-12"
          trailing={query.length === 0 ? (
            <Tip text={t('ccAgent.sidebar.projectSearch.close')} side="bottom">
              <button
                type="button"
                onClick={() => onClose(true)}
                aria-label={t('ccAgent.sidebar.projectSearch.close')}
                className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] transition-colors hover:text-[var(--text-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={13} aria-hidden />
              </button>
            </Tip>
          ) : undefined}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); onClose(true); return; }
            if (visibleMatches.length === 0) return;
            if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex((prev) => (prev + 1) % visibleMatches.length); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex((prev) => (prev - 1 + visibleMatches.length) % visibleMatches.length); }
            else if (event.key === 'Enter') { event.preventDefault(); const target = visibleMatches[clampedActiveIndex]; if (target) selectVisible(target.project); }
          }}
        />
      </div>
      {query.trim().length > 0 ? (
        <div
          role="region"
          aria-label={t('ccAgent.sidebar.projectSearch.resultsAria')}
          className="mx-3 mt-1 mb-1 max-h-[260px] overflow-y-auto rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--surface-elevated)] p-1"
        >
          {matches.length === 0 ? (
            <p className="px-2 py-2 text-center text-12 text-[var(--cmd-palette-item-meta)]">{t('ccAgent.sidebar.projectSearch.empty')}</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {matches.map(({ project, hidden, subtitle }) => {
                const ProjectIcon = project.scope === 'remote' ? Globe : Folder;
                const subtitleEl = subtitle !== project.displayName
                  ? <span className="block truncate text-11 text-[var(--cmd-palette-item-meta)]">{subtitle}</span>
                  : null;
                if (!hidden) {
                  const visibleIndex = visibleIndexByKey.get(project.projectKey) ?? -1;
                  return (
                    <button
                      key={project.projectKey}
                      type="button"
                      onMouseEnter={() => { if (visibleIndex >= 0) setActiveIndex(visibleIndex); }}
                      onClick={() => selectVisible(project)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors',
                        'hover:bg-sidebar-item-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        visibleIndex === clampedActiveIndex && 'bg-sidebar-item-hover',
                      )}
                    >
                      <ProjectIcon size={14} strokeWidth={1.8} className="shrink-0 text-[var(--sidebar-list-muted)]" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-12 font-medium text-[var(--text-primary)]">{project.displayName}</span>
                        {subtitleEl}
                      </span>
                    </button>
                  );
                }
                return (
                  <div key={project.projectKey} className="flex items-center gap-2 rounded-lg px-2 py-1.5">
                    <ProjectIcon size={14} strokeWidth={1.8} className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-60" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate text-12 font-medium text-[var(--text-secondary)]">{project.displayName}</span>
                        <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-px text-10 font-medium text-[var(--cmd-palette-item-meta)]">
                          {t('ccAgent.sidebar.projectSearch.hiddenBadge')}
                        </span>
                      </span>
                      {subtitleEl}
                    </span>
                    <button
                      type="button"
                      disabled={restoringKey !== null}
                      onClick={() => void restoreHidden(project)}
                      className={cn(
                        'shrink-0 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 font-medium text-[var(--text-primary)]',
                        'transition-colors hover:bg-sidebar-item-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50',
                      )}
                    >
                      {t('ccAgent.sidebar.projectSearch.restoreAndLocate')}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}

export function MainListScopeHeader({
  filter,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses,
  hasRemoteDevices,
  fold = null,
  projectSearch = null,
}: {
  filter: UseSidebarFilterReturn;
  allKnownProjects: ProjectNodeData[];
  dialogueCount?: number;
  pluginHarnesses?: readonly SidebarPluginHarness[];
  hasRemoteDevices: boolean;
  fold?: {
    label: string;
    Icon: LucideIcon;
    onClick: () => void;
    disabled: boolean;
  } | null;
  projectSearch?: MainListScopeHeaderProjectSearch | null;
}): ReactNode {
  const { t } = useTranslation();
  const { mode } = useTaskListMode();
  const showReminder = mode === 'inbox' && sidebarContentFilterCount(filter) > 0;
  const [displaySettingsOpen, setDisplaySettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const triggerButtonRef = useRef<HTMLButtonElement>(null);
  const multipleDevices = useMachineSwitcher().devices.length > 0;
  const showDeviceChips = useSidebarDeviceView() === 'devices' && multipleDevices;
  const searchEntries = useMemo(
    () => projectSearch ? buildSidebarProjectSearchEntries(projectSearch.searchableProjects, projectSearch.hiddenProjectKeys, projectSearch.projectKeyScope) : [],
    [projectSearch],
  );
  const canSearchProjects = mode === 'tasks' && projectSearch !== null && searchEntries.length > 0;
  useEffect(() => { if (!canSearchProjects) setSearchOpen(false); }, [canSearchProjects]);

  if (searchOpen && canSearchProjects && projectSearch) {
    return (
      <div className="flex flex-col">
        <InlineProjectSearchPanel
          entries={searchEntries}
          onLocateProject={projectSearch.onLocateProject}
          onRestoreAndLocateProject={projectSearch.onRestoreAndLocateProject}
          onClose={(restoreFocus) => {
            setSearchOpen(false);
            if (restoreFocus) requestAnimationFrame(() => triggerButtonRef.current?.focus());
          }}
        />
        {showDeviceChips ? <DeviceChipStrip /> : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="group/sidebar-header flex h-6 items-center justify-between pr-0 pl-6">
        <div className="flex min-w-0 items-center gap-1">
          <MachineSwitcherMenu />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 -mt-px">
          <div className="flex items-center gap-0.5 -mt-px">
            {canSearchProjects ? (
              <div className={HEADER_HOVER_ACTION_CLASS}>
                <Tip text={t('ccAgent.sidebar.projectSearch.trigger')} side="bottom">
                  <button
                    ref={triggerButtonRef}
                    type="button"
                    onClick={() => setSearchOpen(true)}
                    aria-label={t('ccAgent.sidebar.projectSearch.trigger')}
                    aria-expanded={false}
                    className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <Search size={14} strokeWidth={2} aria-hidden />
                  </button>
                </Tip>
              </div>
            ) : null}
            {fold ? (
              <div className={HEADER_HOVER_ACTION_CLASS}>
                <Tip text={fold.label} side="bottom">
                  <button
                    type="button"
                    onClick={fold.onClick}
                    disabled={fold.disabled}
                    aria-label={fold.label}
                    className={cn(
                      'flex h-7 w-7 items-center justify-center rounded-lg',
                      'text-[var(--sidebar-list-muted)]',
                      'transition-colors hover:text-[var(--sidebar-nav-text)]',
                      'disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent',
                    )}
                  >
                    <fold.Icon size={14} strokeWidth={2} />
                  </button>
                </Tip>
              </div>
            ) : null}
            <div className={showReminder ? undefined : HEADER_HOVER_ACTION_CLASS}>
              <SidebarFilterPopover
                filter={filter}
                allKnownProjects={allKnownProjects}
                dialogueCount={dialogueCount}
                pluginHarnesses={pluginHarnesses}
                hasRemoteDevices={hasRemoteDevices}
                open={displaySettingsOpen}
                onOpenChange={setDisplaySettingsOpen}
              />
            </div>
          </div>
        </div>
      </div>
      {showDeviceChips ? <DeviceChipStrip /> : null}
    </div>
  );
}
