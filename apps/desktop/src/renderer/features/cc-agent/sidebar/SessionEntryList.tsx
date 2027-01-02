import { useCallback, useMemo } from 'react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';

import { cn } from '@/lib/utils';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import type { Session } from '@/lib/ccAgent.types';
import type {
  AutomationScheduleAction,
  AutomationScheduleSessionInfo,
  AutomationSessionGroup,
  SidebarSessionEntry,
} from '../lib/automationSidebarGrouping';
import {
  getEntryActivityMs,
  groupAutomationSidebarEntries,
} from '../lib/automationSidebarGrouping';
import { getSessionListCollapseView } from '../lib/sessionListCollapse';
import { AutomationSessionGroupItem } from './AutomationSessionGroupItem';
import { SessionItem } from './SessionItem';
import type { SessionClickHandler } from './SessionItem';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from './sessionMoveTarget';
import { useCollapsibleShowAll } from './hooks/useCollapsibleShowAll';
import { SessionCard } from './SessionCard';
import { sessionRowKey } from './sessionRowKey';
import {
  mergedSessionOrderFromEntryIds,
  sidebarSessionEntrySortId,
} from '../lib/sidebarSessionOrder';

const MANUAL_SESSION_SORT_SCOPE = 'project-sessions';

function entryIsActive(entry: SidebarSessionEntry, activeSessionId?: string): boolean {
  if (!activeSessionId) return false;
  if (entry.kind === 'session') return entry.session.id === activeSessionId;
  return entry.group.sessions.some((s) => s.id === activeSessionId);
}
function entryHasAttention(
  entry: SidebarSessionEntry,
  notifications: ReadonlySet<string>,
): boolean {
  if (entry.kind === 'session') return notifications.has(entry.session.id);
  return entry.group.sessions.some((s) => notifications.has(s.id));
}

export interface SessionEntryListProps {
  sessions: readonly Session[];
  inboxMode?: boolean;
  inboxRemoteRank?: number;
  hideInboxActions?: boolean;
  activeSessionId?: string;
  navigationActiveSessionId?: string | null;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void | 'marked-read' | 'handled' | Promise<void | 'marked-read' | 'handled'>;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  matchMap?: ReadonlyMap<string, readonly number[]>;
  sourceLabelMap?: ReadonlyMap<string, string>;
  hideRemoteIcon?: boolean;
  collapsible?: boolean;
  collapseLimit?: number;
  disableCollapse?: boolean;
  foldExemptSessionIds?: ReadonlySet<string>;
  sectionCollapsed?: boolean;
  sessionVariant?: 'text' | 'list';
  showFirstDivider?: boolean;
  manualReorder?: (
    visibleSessionOrder: readonly string[],
    activeSessionKeys: readonly string[],
    sessionGroupKeys?: ReadonlyMap<string, string>,
  ) => void;
  sessionGroupKeys?: ReadonlyMap<string, string>;
}

export interface SessionEntryRowsProps extends Omit<
  SessionEntryListProps,
  'sessions' | 'scheduleSessionIndex' | 'sectionCollapsed'
> {
  entries: readonly SidebarSessionEntry[];
  automationGroupCollapsed?: (groupKey: string) => boolean;
  onAutomationGroupCollapsedChange?: (groupKey: string, collapsed: boolean) => void;
}

export function SessionEntryRows({
  entries,
  inboxMode = false,
  inboxRemoteRank,
  hideInboxActions = false,
  activeSessionId,
  navigationActiveSessionId = activeSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  selectedSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  matchMap,
  sourceLabelMap,
  hideRemoteIcon = false,
  sessionVariant = 'text',
  showFirstDivider = true,
  automationGroupCollapsed,
  onAutomationGroupCollapsedChange,
  foldExemptSessionIds,
}: SessionEntryRowsProps) {
  return (
    <>
      {entries.map((entry, index) => {
        if (entry.kind === 'session') {
          const nextEntry = entries[index + 1];
          const nextHighlighted =
            nextEntry?.kind === 'session' &&
            (nextEntry.session.id === activeSessionId ||
              (selectedSessionIds?.has(nextEntry.session.id) ?? false));
          const commonProps = {
            session: entry.session,
            inboxMode,
            inboxRemoteRank,
            hideInboxActions,
            isActive: entry.session.id === activeSessionId,
            isNavigationActive: entry.session.id === navigationActiveSessionId,
            isRunning: runningSessionIds.has(entry.session.id),
            isAttached: attachedSessionIds.has(entry.session.id),
            hasAttentionNotification: notifications.has(entry.session.id),
            isSelected: selectedSessionIds?.has(entry.session.id) ?? false,
            onClick: onSessionClick,
            onAction,
            onRename,
            onTogglePin,
            onMoveSession,
            projectOptions,
            matchIndices: matchMap?.get(entry.session.id),
            hideRemoteIcon,
          };

          return sessionVariant === 'list' ? (
            <SessionCard
              key={sessionRowKey(entry.session)}
              {...commonProps}
              variant="list"
              isFirst={showFirstDivider && index === 0}
              hideBottomDivider={nextHighlighted}
              sourceLabel={sourceLabelMap?.get(entry.session.id)}
            />
          ) : (
            <SessionItem
              key={sessionRowKey(entry.session)}
              {...commonProps}
              sourceLabel={sourceLabelMap?.get(entry.session.id)}
            />
          );
        }

        return (
          <AutomationSessionGroupItem
            key={entry.group.id}
            group={entry.group}
            inboxMode={inboxMode}
            hideInboxActions={hideInboxActions}
            activeSessionId={activeSessionId}
            navigationActiveSessionId={navigationActiveSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            selectedSessionIds={selectedSessionIds}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            collapsed={automationGroupCollapsed?.(entry.group.id)}
            foldExemptSessionIds={foldExemptSessionIds}
            onCollapsedChange={
              onAutomationGroupCollapsedChange
                ? (collapsed) => onAutomationGroupCollapsedChange(entry.group.id, collapsed)
                : undefined
            }
            matchMap={matchMap}
            sourceLabelMap={sourceLabelMap}
            hideRemoteIcon={hideRemoteIcon}
            sessionVariant={sessionVariant}
          />
        );
      })}
    </>
  );
}

export function SessionEntryList({
  sessions,
  notifications,
  scheduleSessionIndex,
  collapsible = false,
  collapseLimit,
  disableCollapse = false,
  sectionCollapsed = false,
  foldExemptSessionIds,
  manualReorder,
  sessionGroupKeys,
  ...props
}: SessionEntryListProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [showAll, setShowAll] = useCollapsibleShowAll(sectionCollapsed);
  const entries = useMemo(
    () => groupAutomationSidebarEntries(sessions, { notifications, scheduleSessionIndex }),
    [notifications, scheduleSessionIndex, sessions],
  );
  const activeSessionKeys = useMemo(() => sessions.map(sessionRowKey), [sessions]);
  const handleManualReorder = useCallback(
    (newOrderIds: readonly string[]) => {
      if (!manualReorder) return;
      const orderedSessionKeys = mergedSessionOrderFromEntryIds(entries, newOrderIds);
      if (orderedSessionKeys.length === 0) return;
      if (sessionGroupKeys) {
        manualReorder(orderedSessionKeys, activeSessionKeys, sessionGroupKeys);
      } else {
        manualReorder(orderedSessionKeys, activeSessionKeys);
      }
    },
    [activeSessionKeys, entries, manualReorder, sessionGroupKeys],
  );
  const renderRows = (rows: readonly SidebarSessionEntry[]) => (
    <SessionEntryRows
      entries={rows}
      notifications={notifications}
      foldExemptSessionIds={foldExemptSessionIds}
      {...props}
    />
  );
  const renderSortable = (rows: readonly SidebarSessionEntry[]) => (
    <SortableList
      items={rows}
      getId={sidebarSessionEntrySortId}
      onReorder={handleManualReorder}
      reducedMotion={reducedMotion}
      sortScope={MANUAL_SESSION_SORT_SCOPE}
      forceFallback={false}
      className="flex flex-col gap-0.5"
      renderChildren={renderRows}
    />
  );

  if (!collapsible) {
    return manualReorder ? renderSortable(entries) : renderRows(entries);
  }

  const { visibleEntries, isOverflowing, totalCount } = getSessionListCollapseView({
    entries,
    minVisibleCount: collapseLimit,
    showAll,
    disableCollapse,
    isFiltering: false,
    nowMs: Date.now(),
    getActivityMs: getEntryActivityMs,
    isActiveEntry: (entry) => entryIsActive(entry, props.activeSessionId),
    hasAttentionEntry: (entry) =>
      entryHasAttention(entry, notifications) ||
      entryHasAttention(entry, props.runningSessionIds) ||
      (foldExemptSessionIds != null && entryHasAttention(entry, foldExemptSessionIds)),
  });

  return (
    <>
      {manualReorder ? renderSortable(visibleEntries) : renderRows(visibleEntries)}
      {isOverflowing && (
        <button
          type="button"
          className={cn(
            'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
            'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
            'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
          )}
          onClick={() => setShowAll(true)}
        >
          {t('ccAgent.sidebar.showAllSessions', { count: totalCount })}
        </button>
      )}
    </>
  );
}
