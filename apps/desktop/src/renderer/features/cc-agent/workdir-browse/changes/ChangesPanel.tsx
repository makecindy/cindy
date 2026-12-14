import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { FILE_LIST_VIRTUAL_THRESHOLD } from '@/features/right-sidebar/plugins/review/DiffViewer/diffRows';
import { reviewGitErrorText } from '@/features/right-sidebar/plugins/review/reviewGitErrorCopy';
import { useReviewGitState } from '@/features/right-sidebar/plugins/review/useReviewGitState';

import { FileFilterInput } from '../FileFilterInput';
import { useDelayedFlag } from '../hooks/useDelayedFlag';
import { pickFileIcon } from '../lib/fileIcon';
import {
  buildChangeGroups,
  buildChangeListEntries,
  changeGroupKey,
  changeStatusLetter,
  changeStatusTone,
  countChangeRows,
  driftedScopeDir,
  filterChangeRows,
  findChangeRow,
  splitChangePath,
  stepChangeEntryKey,
  type ChangeGroups,
  type ChangeListEntry,
  type ChangeRow,
  type ChangeStatusTone,
} from './changeRows';
import {
  changeSelectionKey,
  type ChangeSelection,
  type ChangeSource,
} from './changesParams';

export interface ChangesPanelProps {
  sessionId: string;
  deviceId: string | null;
  workdir: string;
  selection: ChangeSelection | null;
  onSelect: (selection: ChangeSelection | null) => void;
}

const CHANGE_ROW_HEIGHT = 28;

const EMPTY_GROUPS: ChangeGroups = { unstaged: [], staged: [] };

const STATUS_TONE_CLASS: Readonly<Record<ChangeStatusTone, string>> = {
  modified: 'text-[var(--warning-fg)]',
  added: 'text-[var(--diff-add-fg)]',
  deleted: 'text-[var(--diff-del-fg)]',
  neutral: 'text-sidebar-muted',
};

export function ChangesPanel({ sessionId, deviceId, workdir, selection, onSelect }: ChangesPanelProps) {
  const { t } = useTranslation();
  const listId = useId();
  const state = useReviewGitState(sessionId, false, deviceId, workdir, true);
  const data = state.data;
  const showReadingSpinner = useDelayedFlag(data === null && state.loading && state.error === null);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<ReadonlySet<ChangeSource>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setQuery('');
    setCollapsed(new Set());
    setFocusedKey(null);
  }, [workdir]);

  const allGroups = useMemo(() => (data ? buildChangeGroups(data) : EMPTY_GROUPS), [data]);
  const groups = useMemo(
    () => ({
      unstaged: filterChangeRows(allGroups.unstaged, query),
      staged: filterChangeRows(allGroups.staged, query),
    }),
    [allGroups, query],
  );
  const entries = useMemo(() => buildChangeListEntries(groups, collapsed), [groups, collapsed]);
  const virtualized = entries.length > FILE_LIST_VIRTUAL_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: virtualized ? entries.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CHANGE_ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => entries[index]?.key ?? index,
  });
  const renderedIndexes = virtualizer.getVirtualItems().map((item) => item.index);

  const disabledReason = data?.scope.disabledReason ?? null;
  const total = countChangeRows(allGroups);
  const listable = data !== null && disabledReason === null && total > 0;

  const driftDir = data ? driftedScopeDir(data.scope) : null;
  const staleSelection =
    data !== null &&
    !state.loading &&
    selection !== null &&
    (driftDir !== null || findChangeRow(allGroups, selection) === null);
  useEffect(() => {
    if (staleSelection) onSelect(null);
  }, [staleSelection, onSelect]);

  const selectedKey = selection ? changeSelectionKey(selection) : null;
  const selectedEntryIndex = selectedKey
    ? entries.findIndex((entry) => entry.type === 'row' && entry.key === selectedKey)
    : -1;
  const focusedIndex = focusedKey ? entries.findIndex((entry) => entry.key === focusedKey) : -1;
  const activeIndex = focusedIndex >= 0 ? focusedIndex : selectedEntryIndex;
  const activeId = `${listId}-${activeIndex}`;
  const activeRendered = activeIndex >= 0 && (!virtualized || renderedIndexes.includes(activeIndex));

  useEffect(() => {
    if (!listable || activeIndex < 0) return;
    if (virtualized) {
      virtualizer.scrollToIndex(activeIndex, { align: 'auto' });
      return;
    }
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [listId, listable, activeIndex, virtualized, virtualizer]);

  const activate = useCallback(
    (entry: ChangeListEntry) => {
      setFocusedKey(entry.key);
      if (entry.type === 'row') onSelect({ source: entry.row.source, path: entry.row.path });
    },
    [onSelect],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const active = activeIndex >= 0 ? entries[activeIndex] : null;
    const activeRow = active?.type === 'row' ? active.row : null;
    const activeGroup = active?.type === 'group' ? active : null;
    const jump = event.key === 'Home' ? 1 : event.key === 'End' ? -1 : 0;
    const step = jump || (event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0);
    if (step !== 0) {
      const targetKey = stepChangeEntryKey(entries, jump ? null : (active?.key ?? null), step);
      const target = entries.find((entry) => entry.key === targetKey);
      if (!target) return;
      event.preventDefault();
      activate(target);
      return;
    }
    if (!active) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (activeGroup) toggleGroup(activeGroup.source);
      else activate(active);
    } else if (event.key === 'ArrowRight' && activeGroup) {
      event.preventDefault();
      if (collapsed.has(activeGroup.source)) toggleGroup(activeGroup.source);
      else if (entries[activeIndex + 1]?.type === 'row') activate(entries[activeIndex + 1]);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (activeGroup) {
        if (!collapsed.has(activeGroup.source)) toggleGroup(activeGroup.source);
      } else if (activeRow) {
        setFocusedKey(changeGroupKey(activeRow.source));
      }
    }
  };

  const toggleGroup = useCallback((source: ChangeSource) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(source)) next.delete(source);
      else next.add(source);
      return next;
    });
  }, []);

  const focusList = () => scrollRef.current?.focus();

  const renderEntry = (entry: ChangeListEntry, index: number) =>
    entry.type === 'group' ? (
      <GroupHeader
        key={entry.key}
        id={`${listId}-${index}`}
        source={entry.source}
        count={entry.count}
        collapsed={collapsed.has(entry.source)}
        onFocusKey={() => {
          setFocusedKey(entry.key);
          focusList();
        }}
        onToggle={() => toggleGroup(entry.source)}
      />
    ) : (
      <ChangeRowItem
        key={entry.key}
        row={entry.row}
        id={`${listId}-${index}`}
        selected={entry.key === selectedKey}
        onSelect={() => {
          activate(entry);
          focusList();
        }}
      />
    );

  let body: ReactNode;
  if (state.error && data === null) {
    body = (
      <Notice
        title={t('ccAgent.workdirBrowse.changes.errorTitle')}
        desc={reviewGitErrorText(t, state.errorCode, state.error)}
        error
      />
    );
  } else if (driftDir) {
    body = (
      <Notice
        title={t('ccAgent.workdirBrowse.changes.scopeDriftTitle')}
        desc={t('ccAgent.workdirBrowse.changes.scopeDriftDesc')}
      >
        <div className="max-w-full text-center font-mono text-12 leading-relaxed text-sidebar-muted select-text break-all">
          {driftDir}
        </div>
      </Notice>
    );
  } else if (disabledReason) {
    body = (
      <Notice
        title={t(`rightSidebar.review.disabled.${disabledReason}.title`, {
          defaultValue: t('rightSidebar.review.disabled.default.title'),
        })}
        desc={t(`rightSidebar.review.disabled.${disabledReason}.desc`, {
          defaultValue: t('rightSidebar.review.disabled.default.desc'),
        })}
      />
    );
  } else if (data === null) {
    body = <Notice title={t('ccAgent.workdirBrowse.changes.loading')} spinner={showReadingSpinner} />;
  } else if (total === 0) {
    body = (
      <Notice
        title={t('ccAgent.workdirBrowse.changes.emptyTitle')}
        desc={
          data.scope.vcs === 'svn'
            ? t('rightSidebar.review.emptyDescSvn')
            : t('ccAgent.workdirBrowse.changes.emptyDesc')
        }
      />
    );
  } else {
    body = (
      <>
        <FileFilterInput
          value={query}
          onChange={setQuery}
          placeholder={t('ccAgent.workdirBrowse.changes.filterPlaceholder')}
        />
        {state.error && (
          <div className="px-3 py-1.5 text-11 text-[var(--error-fg)]">
            {t('ccAgent.workdirBrowse.changes.refreshError')}
          </div>
        )}
        {entries.length > 0 ? (
          <div
            ref={scrollRef}
            role="tree"
            tabIndex={0}
            aria-label={t('ccAgent.workdirBrowse.changes.title')}
            aria-activedescendant={activeRendered ? activeId : undefined}
            onKeyDown={handleKeyDown}
            className="min-h-0 flex-1 overflow-y-auto px-2 py-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
          >
            {virtualized ? (
              <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map((item) => {
                  const entry = entries[item.index];
                  if (!entry) return null;
                  return (
                    <div
                      key={item.key}
                      className="absolute left-0 top-0 w-full"
                      style={{ transform: `translateY(${item.start}px)`, height: CHANGE_ROW_HEIGHT }}
                    >
                      {renderEntry(entry, item.index)}
                    </div>
                  );
                })}
              </div>
            ) : (
              entries.map(renderEntry)
            )}
          </div>
        ) : (
          <Notice title={t('ccAgent.workdirBrowse.changes.filterEmpty')} />
        )}
      </>
    );
  }

  return <div className="flex h-full min-h-0 w-full flex-col">{body}</div>;
}

function Notice({
  title,
  desc,
  spinner = false,
  error = false,
  children,
}: {
  title: string;
  desc?: string;
  spinner?: boolean;
  error?: boolean;
  children?: ReactNode;
}) {
  return (
    <div role="status" className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
      {spinner && <Spinner size={14} className="text-sidebar-action-icon" />}
      <div className="text-13 font-medium text-foreground">{title}</div>
      {desc && (
        <div className={cn('text-12 leading-relaxed', error ? 'text-[var(--error-fg)]' : 'text-sidebar-muted')}>
          {desc}
        </div>
      )}
      {children}
    </div>
  );
}

function GroupHeader({
  id,
  source,
  count,
  collapsed,
  onFocusKey,
  onToggle,
}: {
  id: string;
  source: ChangeSource;
  count: number;
  collapsed: boolean;
  onFocusKey: () => void;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="treeitem"
      id={id}
      aria-level={1}
      aria-expanded={!collapsed}
      onClick={() => {
        onFocusKey();
        onToggle();
      }}
      className="flex h-7 w-full min-w-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-left text-12 text-sidebar-muted transition-colors hover:bg-sidebar-item-hover hover:text-foreground"
    >
      {collapsed ? <ChevronRight size={12} className="shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
      <span className="min-w-0 flex-1 truncate font-medium">
        {t(source === 'staged' ? 'ccAgent.workdirBrowse.changes.groupStaged' : 'ccAgent.workdirBrowse.changes.groupChanges')}
      </span>
      <span className="shrink-0 tabular-nums">{count}</span>
    </div>
  );
}

function ChangeRowItem({
  row,
  id,
  selected,
  onSelect,
}: {
  row: ChangeRow;
  id: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const Icon = pickFileIcon(row.path);
  const { name, dir } = splitChangePath(row.path);
  const statusLabel = t(`ccAgent.workdirBrowse.changes.status.${row.status}`, {
    defaultValue: t('ccAgent.workdirBrowse.changes.status.unknown'),
  });
  return (
    <Tip text={row.oldPath ? `${row.oldPath} → ${row.path}` : row.path} mono>
      <div
        role="treeitem"
        id={id}
        aria-level={2}
        aria-selected={selected}
        data-change-key={row.key}
        onClick={onSelect}
        className={cn(
          'flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-13 transition-colors',
          selected
            ? 'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground'
            : 'text-foreground hover:bg-sidebar-item-hover',
        )}
      >
        <Icon
          size={14}
          strokeWidth={1.75}
          className={cn(
            'shrink-0',
            selected ? 'text-sidebar-item-active-foreground' : 'text-[var(--cmd-palette-item-meta)]',
          )}
        />
        <span className="min-w-0 truncate">{name}</span>
        {dir !== '' && (
          <span className="min-w-0 shrink-[999] truncate text-sidebar-muted">{dir}</span>
        )}
        <span className="sr-only">{statusLabel}</span>
        <span
          aria-hidden
          className={cn(
            'w-3 shrink-0 text-center font-mono text-11',
            selected ? 'text-sidebar-item-active-foreground' : STATUS_TONE_CLASS[changeStatusTone(row.status)],
          )}
        >
          {changeStatusLetter(row.status)}
        </span>
      </div>
    </Tip>
  );
}
