import { notificationSource } from '@/features/cc-agent/sidebar/localTaskMarks';
import { useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  AlignJustify,
  ChevronDown,
  ChevronRight,
  LayoutGrid,
  LayoutList,
  Check,
  Clock,
  GripVertical,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { SortableList } from '@/components/sidebar/SortableList';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useSidebarCardMode, type SidebarViewMode } from '@/hooks/useSidebarCardMode';
import { MENU_ITEM_CLASS } from '../menuStyles';
import { SectionCollapse } from '../SectionCollapse';
import { CardMasonry } from '../CardMasonry';
import { SessionItem } from '../SessionItem';
import type { SessionClickHandler } from '../SessionItem';
import { SessionCard } from '../SessionCard';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';
import { buildSessionSourceLabelMap } from '../../lib/sessionSourceLabel';
import type { Session } from '@/lib/ccAgent.types';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from '../sessionMoveTarget';
import {
  loadPinnedSectionCollapsed,
  persistPinnedSectionCollapsed,
} from '../../hooks/helpers/sidebarFilterCore';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  getSessionDeviceId,
  useRemoteUnreadScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import { useActionableAgentIslandActivities } from '@/state/agentIslandActivity';
import {
  useSessionAttentionKinds,
} from '@/lib/sessionAttentionStore';
import { sessionRowKey } from '../sessionRowKey';
import { SidebarSessionLocationContext } from '../useSidebarSessionLocator';
import { remoteLampOf } from '../../lib/sessionLampAggregation';
import { useRemoteSessionActivityRevision } from '@/features/device-link/remoteSessionActivityStore';
import { absorbSessionStarting } from '@/lib/sessionStartingStore';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import type { PinnedSidebarEntry } from '../../lib/pinnedSidebarOrder';
import { projectKeyComparisonKey } from '../../lib/projectGrouping';
import { projectKeyForDeepLink, type ProjectKeyComparisonScope } from '../../../../../shared/projectKeys';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { usePendingProjectFocus } from '@/state/pendingProjectFocus';
import type { PinnedSortBy } from '../../hooks/helpers/sidebarFilterCore';
import { SidebarScrollAnchorProbe, type SidebarScrollAnchorTracker } from '../SidebarScrollAnchor';
export type { PinnedSidebarEntry } from '../../lib/pinnedSidebarOrder';

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
  'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
);

const VIEW_STYLE_OPTIONS: ReadonlyArray<{
  value: SidebarViewMode;
  labelKey: string;
  Icon: LucideIcon;
}> = [
  { value: 'text', labelKey: 'ccAgent.sidebar.viewStyleList', Icon: AlignJustify },
  { value: 'card', labelKey: 'ccAgent.sidebar.viewStyleCard', Icon: LayoutGrid },
  { value: 'list', labelKey: 'ccAgent.sidebar.viewStyleListWide', Icon: LayoutList },
];

function viewStyleIcon(mode: SidebarViewMode): LucideIcon {
  return VIEW_STYLE_OPTIONS.find((opt) => opt.value === mode)?.Icon ?? AlignJustify;
}

function ViewStyleMenu({
  mode,
  setMode,
  sortBy,
  setSortBy,
  children,
}: {
  mode: SidebarViewMode;
  setMode: (next: SidebarViewMode) => void;
  sortBy: PinnedSortBy;
  setSortBy: (next: PinnedSortBy) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const OPTIONS = VIEW_STYLE_OPTIONS;
  const sortHeadingId = useId();
  const displayHeadingId = useId();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[128px]">
        <DropdownMenuGroup aria-labelledby={sortHeadingId}>
          <DropdownMenuLabel id={sortHeadingId}>{t('ccAgent.sidebar.filterSortByHeading')}</DropdownMenuLabel>
          {(
            [
              {
                value: 'manual',
                labelKey: 'ccAgent.sidebar.filterSortBy.manual',
                Icon: GripVertical,
              },
              { value: 'recency', labelKey: 'ccAgent.sidebar.filterSortBy.activity', Icon: Clock },
            ] as const
          ).map((opt) => (
            <DropdownMenuItem
              key={opt.value}
              role="menuitemradio"
              aria-checked={sortBy === opt.value}
              onSelect={() => setSortBy(opt.value)}
              className={MENU_ITEM_CLASS}
            >
              <opt.Icon
                size={15}
                strokeWidth={1.75}
                className="shrink-0 text-[var(--cmd-palette-item-meta)]"
              />
              <span className="truncate">{t(opt.labelKey)}</span>
              {sortBy === opt.value && <Check size={15} className="ml-auto shrink-0" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup aria-labelledby={displayHeadingId}>
          <DropdownMenuLabel id={displayHeadingId}>{t('ccAgent.sidebar.displayHeading')}</DropdownMenuLabel>
          {OPTIONS.map((opt) => (
            <DropdownMenuItem
              key={opt.value}
              role="menuitemradio"
              aria-checked={mode === opt.value}
              onSelect={() => setMode(opt.value)}
              className={MENU_ITEM_CLASS}
            >
              <opt.Icon
                size={15}
                strokeWidth={1.75}
                className="shrink-0 text-[var(--cmd-palette-item-meta)]"
              />
              <span className="truncate">{t(opt.labelKey)}</span>
              {mode === opt.value && <Check size={15} className="ml-auto shrink-0" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface PinnedSectionProps {
  scrollAnchor?: SidebarScrollAnchorTracker;
  projectKeyScope?: ProjectKeyComparisonScope;
  inboxMode?: boolean;
  sortBy: PinnedSortBy;
  onSortByChange: (next: PinnedSortBy) => void;
  entries: PinnedSidebarEntry[];
  allKnownProjects: readonly ProjectNodeData[];
  renderProject: (
    project: ProjectNodeData,
    displaySessions: ProjectNodeData['sessions'],
    parentSectionCollapsed: boolean,
    sessionVariant: 'text' | 'list',
  ) => ReactNode;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onReorder: (newOrderIds: string[]) => void;
}

export function PinnedSection({
  scrollAnchor,
  projectKeyScope,
  inboxMode = false,
  sortBy,
  onSortByChange,
  entries,
  allKnownProjects,
  renderProject,
  activeSessionId,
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
  onReorder,
}: PinnedSectionProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { mode, setMode } = useSidebarCardMode();
  const ViewStyleTriggerIcon = viewStyleIcon(mode);
  const [collapsed, setCollapsed] = useState(loadPinnedSectionCollapsed);
  useEffect(() => {
    persistPinnedSectionCollapsed(collapsed);
  }, [collapsed]);
  const [instantReveal, setInstantReveal] = useState(false);
  const toggleCollapsed = useCallback(() => {
    setInstantReveal(false);
    setCollapsed(!collapsed);
  }, [collapsed]);

  const activities = useActionableAgentIslandActivities();
  const attentionKinds = useSessionAttentionKinds();
  const membership = notificationSource(notifications);
  const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
  useRemoteSessionActivityRevision('phase');
  const needsAttention = (session: Session) => hasPendingSessionInterruption(session)
    || (session.deviceLinkDeviceId
      ? remoteUnreadScheduleRows.has(sessionRowKey(session))
      : membership.has(session.id)
        || attentionKinds.has(session.id)
        || activities.get(session.id)?.phase === 'needs-interaction')
    || remoteLampOf(session.id, session.deviceLinkDeviceId)?.tone != null;
  const visibleEntries: PinnedSidebarEntry[] = collapsed ? entries.flatMap((entry): PinnedSidebarEntry[] => {
    if (entry.kind === 'session') return needsAttention(entry.session) ? [entry] : [];
    const displaySessions = entry.displaySessions.filter(needsAttention);
    return displaySessions.map(session => ({ kind: 'session' as const, id: session.id, session }));
  }) : entries;
  const pendingFocus = usePendingProjectFocus();
  const locating = useContext(SidebarSessionLocationContext);
  if (collapsed && locating?.pinned) {
    setInstantReveal(true);
    setCollapsed(false);
  }
  const selfDeviceId = useOptionalAuthDeviceId();
  const [revealNonce, setRevealNonce] = useState<number | null>(null);
  if (collapsed && pendingFocus && pendingFocus.nonce !== revealNonce) {
    const platform = projectKeyScope ?? window.electronAPI.platform;
    const comparisonKey = (projectKey: string) =>
      projectKeyComparisonKey(projectKey, platform) ?? projectKey;
    const target = comparisonKey(
      projectKeyForDeepLink(pendingFocus.workingDir, selfDeviceId) ?? `local:${pendingFocus.workingDir}`,
    );
    const isTarget = (entry: PinnedSidebarEntry) =>
      entry.kind === 'project'
        ? comparisonKey(entry.project.projectKey) === target
        : entry.session.id === pendingFocus.sessionId;
    if (entries.some(isTarget) && !visibleEntries.some(isTarget)) {
      setRevealNonce(pendingFocus.nonce);
      setInstantReveal(true);
      setCollapsed(false);
    }
  }
  const pinnedSessions = useMemo(
    () =>
      entries.flatMap((entry) =>
        entry.kind === 'session' ? [entry.session] : entry.displaySessions,
      ),
    [entries],
  );
  useEffect(
    () =>
      subscribeRemoteSessionActivity((deviceId, sessionId) => {
        if (!deviceId || !sessionId || getSessionDeviceId(sessionId) !== deviceId) return;
        if (
          !pinnedSessions.some(
            (session) => session.id === sessionId && session.deviceLinkDeviceId === deviceId,
          )
        )
          return;
        if (isRemoteSessionActivityActive(getRemoteSessionActivity(sessionId, deviceId))) {
          absorbSessionStarting([sessionId]);
        }
      }),
    [pinnedSessions],
  );
  const visibleSessions = useMemo(
    () => visibleEntries.flatMap((entry) => (entry.kind === 'session' ? [entry.session] : [])),
    [visibleEntries],
  );

  const slicedEntries = visibleEntries;

  const sourceLabelMap = useMemo(
    () =>
      buildSessionSourceLabelMap(
        visibleSessions,
        allKnownProjects,
        t('ccAgent.sidebar.dialogues'),
        t('settings.cindyMake.title'),
      ),
    [visibleSessions, allKnownProjects, t],
  );

  const getEntryId = useCallback((entry: PinnedSidebarEntry) => entry.id, []);

  const renderCard = useCallback(
    (entry: PinnedSidebarEntry, index: number) => {
      if (entry.kind === 'project') {
        return (
          <div
            className={cn(
              mode === 'card' &&
                'rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--surface-elevated)] p-1',
              mode === 'list' && 'border-b border-[var(--cmd-palette-border)] py-0.5',
            )}
          >
            {renderProject(
              entry.project,
              entry.displaySessions,
              collapsed,
              mode === 'list' ? 'list' : 'text',
            )}
          </div>
        );
      }
      const session = entry.session;
      const next = slicedEntries[index + 1];
      const nextHighlighted =
        next?.kind === 'session' &&
        (next.session.id === activeSessionId ||
          (selectedSessionIds?.has(next.session.id) ?? false));
      return (
        <SessionCard
          session={session}
          pinnedRow
          inboxMode={inboxMode}
          hideInboxActions={inboxMode}
          variant={mode === 'list' ? 'list' : 'card'}
          isFirst={index === 0}
          hideBottomDivider={nextHighlighted}
          isActive={session.id === activeSessionId}
          isRunning={runningSessionIds.has(session.id)}
          isAttached={attachedSessionIds.has(session.id)}
          hasAttentionNotification={notifications.has(session.id)}
          isSelected={selectedSessionIds?.has(session.id) ?? false}
          onClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          sourceLabel={sourceLabelMap.get(session.id)}
        />
      );
    },
    [
      inboxMode,
      mode,
      slicedEntries,
      renderProject,
      collapsed,
      activeSessionId,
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
      sourceLabelMap,
    ],
  );

  const renderText = (entry: PinnedSidebarEntry) =>
    entry.kind === 'project' ? (
      renderProject(entry.project, entry.displaySessions, collapsed, 'text')
    ) : (
      <SessionItem
        session={entry.session}
        pinnedRow
        inboxMode={inboxMode}
        hideInboxActions={inboxMode}
        isActive={entry.session.id === activeSessionId}
        isRunning={runningSessionIds.has(entry.session.id)}
        isAttached={attachedSessionIds.has(entry.session.id)}
        hasAttentionNotification={notifications.has(entry.session.id)}
        isSelected={selectedSessionIds?.has(entry.session.id) ?? false}
        onClick={onSessionClick}
        onAction={onAction}
        onRename={onRename}
        onTogglePin={onTogglePin}
        onMoveSession={onMoveSession}
        projectOptions={projectOptions}
        sourceLabel={sourceLabelMap.get(entry.session.id)}
      />
    );

  const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
  const toggleLabel = collapsed
    ? t('ccAgent.sidebar.pinnedToggleExpand')
    : t('ccAgent.sidebar.pinnedToggleCollapse');

  if (entries.length === 0) return null;

  return (
    <div data-sortable-scope="pinned" className="flex flex-col w-full">
      <SidebarScrollAnchorProbe tracker={scrollAnchor} />
      <div data-scroll-key="s:pinned" className="group/sidebar-header flex h-6 items-center justify-between pr-3 pl-6">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="text-sm leading-5 font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
          >
            {t('ccAgent.sidebar.pinned')}
          </button>
          <div className={cn(HEADER_HOVER_ACTION_CLASS, 'flex items-center gap-0.5')}>
            <Tip text={toggleLabel} side="bottom">
              <button
                type="button"
                onClick={toggleCollapsed}
                aria-label={toggleLabel}
                aria-expanded={!collapsed}
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg',
                  'text-[var(--sidebar-list-muted)]',
                  'transition-colors hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                <ToggleIcon size={13} strokeWidth={2} />
              </button>
            </Tip>
          </div>
        </div>
        <div className={cn(HEADER_HOVER_ACTION_CLASS, 'flex items-center gap-0.5')}>
          <ViewStyleMenu mode={mode} setMode={setMode} sortBy={sortBy} setSortBy={onSortByChange}>
            <Tip text={t('ccAgent.sidebar.viewStyle')} side="bottom">
              <button
                type="button"
                aria-label={t('ccAgent.sidebar.viewStyle')}
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg',
                  'text-[var(--sidebar-list-muted)]',
                  'transition-colors hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                <ViewStyleTriggerIcon size={13} strokeWidth={2} />
              </button>
            </Tip>
          </ViewStyleMenu>
        </div>
      </div>

      <SectionCollapse
        collapsed={collapsed && visibleEntries.length === 0}
        className={instantReveal ? 'duration-0' : undefined}
        innerClassName={instantReveal ? 'duration-0' : undefined}
      >
        <div
          className={cn(
            'flex flex-col gap-0.5 pr-0 pl-3',
            mode === 'text' ? 'pt-1.5' : mode === 'list' ? 'pt-1' : 'pt-0.5',
          )}
        >
          {collapsed ? (
            <div className={mode === 'card' ? 'grid grid-cols-1 gap-2' : 'flex flex-col gap-0.5'}>
              {slicedEntries.map((entry, index) => (
                <div key={entry.id}>{mode === 'text' ? renderText(entry) : renderCard(entry, index)}</div>
              ))}
            </div>
          ) : mode === 'card' ? (
            <CardMasonry
              items={slicedEntries}
              disabled={sortBy !== 'manual'}
              getId={getEntryId}
              onReorder={onReorder}
              reducedMotion={reducedMotion}
              forceFallback={false}
              renderItem={renderCard}
            />
          ) : mode === 'list' ? (
            <SortableList
              items={slicedEntries}
              disabled={sortBy !== 'manual'}
              getId={getEntryId}
              onReorder={onReorder}
              reducedMotion={reducedMotion}
              forceFallback={false}
              className="flex flex-col gap-0.5"
              renderItem={renderCard}
            />
          ) : (
            <SortableList
              items={slicedEntries}
              disabled={sortBy !== 'manual'}
              getId={getEntryId}
              onReorder={onReorder}
              reducedMotion={reducedMotion}
              forceFallback={false}
              className="flex flex-col gap-0.5"
              renderItem={renderText}
            />
          )}
        </div>
      </SectionCollapse>
    </div>
  );
}
