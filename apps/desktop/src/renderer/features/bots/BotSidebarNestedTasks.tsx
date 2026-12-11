import { useCallback, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Users } from 'lucide-react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  DropdownMenu,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { SessionAction } from '@/features/cc-agent/sidebar/SessionItem';
import { SessionSnoozeAction, useSessionSnooze } from '@/features/cc-agent/sidebar/SessionSnoozeAction';
import { finishSessionDrag, startSessionDrag } from '@/features/cc-agent/splitGroupDnd';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { clearSessionAttention, clearSystemSessionAttention } from '@/lib/sessionAttentionStore';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { cn } from '@/lib/utils';
import { BotAvatar } from './BotAvatar';
import { formatBotListTimestamp } from './botListDisplay';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';
import { TeammateSessionMenu } from './TeammateSessionMenu';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary } from './useBotWorkspaceData';
import { useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';

export const MAX_NESTED_VISIBLE = 4;

export type BotNestedTaskAction = (
  id: string,
  action: 'archive' | 'delete' | 'unarchive',
  session: BotWorkspaceTaskItem['session'],
) => void;

const PARTNER_NESTED_BUCKETS = ['inbox', 'working'] as const;
type PartnerNestedBucket = (typeof PARTNER_NESTED_BUCKETS)[number];

function resolvePartnerNestedBucket(item: Pick<BotWorkspaceTaskItem, 'bucket' | 'status'>): PartnerNestedBucket {
  if (item.bucket === 'working') return 'working';
  if (item.bucket === 'inbox') return 'inbox';
  return item.status === 'running' ? 'working' : 'inbox';
}

export type CompletePartnerTask = (session: BotWorkspaceTaskItem['session']) => void | Promise<unknown>;

function NestedTaskRowActions({
  item,
  isActive,
  snoozeOpen,
  onSnoozeOpenChange,
  onCompleteTask,
  onOpen,
}: {
  item: BotWorkspaceTaskItem;
  isActive: boolean;
  snoozeOpen: boolean;
  onSnoozeOpenChange: (open: boolean) => void;
  onCompleteTask?: CompletePartnerTask;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useTranslation();
  const snoozeAction = useSessionSnooze(item.session);
  const canHandleInbox = item.bucket === 'inbox' && item.session.status === 'active' &&
    !isSharedTaskPeer(item.session.deviceLinkDeviceId ?? '');
  const canComplete = canHandleInbox && Boolean(onCompleteTask) && !isEmptyDraftSession(item.session);

  return (
    <div className={cn(
      'flex shrink-0 items-center gap-0.5 overflow-visible transition-opacity',
      snoozeOpen
        ? 'w-auto pr-1 opacity-100'
        : 'pointer-events-none w-0 opacity-0 group-hover/nested:pointer-events-auto group-hover/nested:w-auto group-hover/nested:pr-1 group-hover/nested:opacity-100 group-focus-within/nested:pointer-events-auto group-focus-within/nested:w-auto group-focus-within/nested:pr-1 group-focus-within/nested:opacity-100',
    )}>
      <SessionAction label={t('bots.workspace.openInMain')} isActive={isActive} onClick={onOpen}>
        <ArrowUpRight size={12} aria-hidden />
      </SessionAction>
      {canHandleInbox ? (
        <SessionSnoozeAction
          action={snoozeAction}
          session={item.session}
          isActive={isActive}
          onOpenChange={onSnoozeOpenChange}
        />
      ) : null}
      {canComplete && onCompleteTask ? (
        <SessionAction
          inboxComplete
          label={t('ccAgent.sidebar.inbox.complete')}
          isActive={isActive}
          onClick={() => void onCompleteTask(item.session)}
        >
          <Check size={14} strokeWidth={2} aria-hidden />
        </SessionAction>
      ) : null}
    </div>
  );
}

function NestedTaskRow({
  item,
  isActive,
  now,
  rowTestId,
  buttonPaddingClass,
  leading,
  onOpenPanel,
  onOpenMain,
  onContextMenu,
  onCompleteTask,
}: {
  item: BotWorkspaceTaskItem;
  isActive: boolean;
  now: number;
  rowTestId: string;
  buttonPaddingClass: string;
  leading?: ReactNode;
  onOpenPanel: () => void;
  onOpenMain: (newWindow: boolean) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  onCompleteTask?: CompletePartnerTask;
}) {
  const { t } = useTranslation();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const task = item.session;
  const isDone = item.bucket === 'archived';
  const title = task.title?.trim() || t('bots.collab.backgroundTask');
  const age = formatBotListTimestamp(item.activityAt, now, t);

  return (
    <div
      data-testid={rowTestId}
      data-task-bucket={item.bucket}
      data-task-status={item.status}
      draggable
      onContextMenu={onContextMenu}
      onDragStart={(event) =>
        startSessionDrag(event, {
          sessionId: task.id,
          deviceId: task.deviceLinkDeviceId,
          label: title,
          enabled: true,
          needsDedicatedHandle: false,
          dragStartTarget: null,
        })
      }
      onDragEnd={(event) => finishSessionDrag(event, task.id, task.deviceLinkDeviceId)}
      className={cn(
        'group/nested relative flex min-w-0 items-center rounded-lg transition-colors',
        isActive
          ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
          : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
      )}
    >
      <button
        type="button"
        onMouseDown={preventMiddleClickAutoscroll}
        onClick={(event) => {
          if (isSidebarNewWindowActivation(event)) {
            event.preventDefault();
            onOpenMain(true);
            return;
          }
          onOpenPanel();
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenMain(true);
        }}
        className={cn(
          'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          buttonPaddingClass,
        )}
      >
        <BotTaskStatusIcon status={item.status} unread={item.unreadDone} size={12} />
        {leading}
        <span
          title={title}
          className={cn(
            'min-w-0 flex-1 truncate text-13 leading-[1.38]',
            isActive
              ? 'font-medium text-[var(--text-primary)]'
              : isDone
                ? 'text-[var(--sidebar-list-muted)]'
                : 'text-[var(--sidebar-nav-text)]',
          )}
        >
          {title}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {age ? (
            <span
              className={cn(
                'text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden group-focus-within/nested:hidden',
                snoozeOpen && 'hidden',
              )}
            >
              {age}
            </span>
          ) : null}
        </span>
      </button>

      <NestedTaskRowActions
        item={item}
        isActive={isActive}
        snoozeOpen={snoozeOpen}
        onSnoozeOpenChange={setSnoozeOpen}
        onCompleteTask={onCompleteTask}
        onOpen={(event) => onOpenMain(isSidebarNewWindowActivation(event))}
      />
    </div>
  );
}

function PartnerNestedBucketGroup<T>({
  bucket,
  items,
  testId,
  headerPaddingClass,
  moreButtonClass,
  moreTestId,
  canShowMore,
  isInlineExpandable,
  showAllInline,
  onToggleShowMore,
  renderItem,
}: {
  bucket: PartnerNestedBucket;
  items: readonly T[];
  testId: string;
  headerPaddingClass: string;
  moreButtonClass: string;
  moreTestId?: string;
  canShowMore: boolean;
  isInlineExpandable: boolean;
  showAllInline: boolean;
  onToggleShowMore: () => void;
  renderItem: (item: T) => ReactNode;
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);

  if (items.length === 0) return null;

  const visibleItems = isInlineExpandable && showAllInline ? items : items.slice(0, MAX_NESTED_VISIBLE);
  const hiddenCount = items.length - MAX_NESTED_VISIBLE;

  return (
    <section
      data-partner-task-section={bucket}
      data-testid={testId}
      className="flex flex-col gap-0.5"
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
        className={cn(
          'flex h-6 w-full min-w-0 items-center gap-1 rounded-full text-11 font-medium tracking-[0.01em] text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          headerPaddingClass,
        )}
      >
        <span className="truncate">{t(`ccAgent.sidebar.inbox.${bucket}`)}</span>
        {collapsed ? (
          <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
        ) : (
          <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
        )}
        <span className="ml-auto font-medium tabular-nums">{items.length}</span>
      </button>
      <SectionCollapse collapsed={collapsed} innerClassName="flex flex-col gap-0.5 pt-0.5">
        {visibleItems.map(renderItem)}
        {hiddenCount > 0 && canShowMore ? (
          <button
            type="button"
            data-testid={moreTestId}
            aria-expanded={isInlineExpandable ? showAllInline : undefined}
            onClick={onToggleShowMore}
            className={moreButtonClass}
          >
            <span className="tabular-nums">
              {isInlineExpandable && showAllInline
                ? t('bots.list.showLess')
                : t('bots.workspace.viewAllTasks', { count: items.length })}
            </span>
          </button>
        ) : null}
      </SectionCollapse>
    </section>
  );
}

interface NestedTaskContextMenuState {
  open: boolean;
  item: BotWorkspaceTaskItem;
  x: number;
  y: number;
  trigger: HTMLButtonElement | null;
}

function nestedTaskContextMenuFromEvent(
  event: MouseEvent<HTMLElement>,
  item: BotWorkspaceTaskItem,
): NestedTaskContextMenuState {
  event.preventDefault();
  event.stopPropagation();
  const clickedButton = event.target instanceof Element ? event.target.closest('button') : null;
  return {
    open: true,
    item,
    x: event.clientX,
    y: event.clientY,
    trigger: clickedButton ?? event.currentTarget.querySelector('button'),
  };
}

function NestedTaskContextMenu({
  state,
  onClose,
  onOpenInMain,
  onTaskAction,
}: {
  state: NestedTaskContextMenuState | null;
  onClose: () => void;
  onOpenInMain: (item: BotWorkspaceTaskItem) => void;
  onTaskAction?: BotNestedTaskAction;
}) {
  const { t } = useTranslation();
  const pointerGuard = useTeammateMenuPointerGuard(state?.open ? state : null);

  if (!state) return null;
  const { item, x, y, trigger, open } = state;
  const session = item.session;
  const canMarkRead = item.unreadDone && item.attention === 'done';
  const returnFocus = () => {
    if (trigger?.isConnected && document.activeElement === document.body) {
      trigger.focus({ preventScroll: true });
    }
  };

  const handleMarkRead = () => {
    if (!clearSessionAttention(session.id, { intent: 'passive' }) && session.deviceLinkDeviceId) {
      clearSystemSessionAttention(session.id);
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DropdownMenuFixedAnchor x={x} y={y} />
      <TeammateSessionMenu
        key={`${session.deviceLinkDeviceId ?? ''}:${session.id}`}
        session={session}
        open={open}
        onCloseMenu={onClose}
        returnFocus={returnFocus}
        fallbackAction={(id, action) => onTaskAction?.(id, action, session)}
        contextMenuEvents={{
          ...pointerGuard,
          onCloseAutoFocus: (event) => {
            event.preventDefault();
            returnFocus();
          },
        }}
        contextItems={<>
          <DropdownMenuItem onSelect={() => onOpenInMain(item)}>
            {t('bots.workspace.openInMain')}
          </DropdownMenuItem>
          {canMarkRead && (
            <DropdownMenuItem onSelect={handleMarkRead}>
              {t('agentIsland.native.markRead')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
        </>}
      />
    </DropdownMenu>
  );
}

export function BotNestedExpandToggle({
  expanded,
  count,
  onToggle,
}: {
  expanded: boolean;
  count: number;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  if (count <= 0) return null;
  const label = expanded ? t('bots.workspace.collapseNested') : t('bots.workspace.nestedCount', { count });
  return (
    <Tip text={label} side="right">
      <button
        type="button"
        data-testid="bot-nested-toggle"
        aria-expanded={expanded}
        aria-label={label}
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className="pointer-events-auto relative z-10 -mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronDown
          size={12}
          className={cn('transition-transform', !expanded && '-rotate-90')}
          aria-hidden
        />
      </button>
    </Tip>
  );
}

export interface BotSidebarNestedTasksProps {
  bot?: BotChatIdentity | null;
  partnerRoute: string | null;
  partnerRouteState?: unknown;
  partnerSelected: boolean;
  cloudHome: boolean;
  summary: BotWorkspaceTasksSummary;
  expanded: boolean;
  activeTaskId: string | null;
  now: number;
  onTaskAction?: BotNestedTaskAction;
  onCompleteTask?: CompletePartnerTask;
}

export function BotSidebarNestedTasks({
  bot,
  partnerRoute,
  partnerRouteState,
  partnerSelected,
  cloudHome,
  summary,
  expanded,
  activeTaskId,
  now,
  onTaskAction,
  onCompleteTask,
}: BotSidebarNestedTasksProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const rightSidebarHost = useRightSidebarHost();
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const [showAllByBucket, setShowAllByBucket] = useState<Record<PartnerNestedBucket, boolean>>({
    inbox: false,
    working: false,
  });
  const closeMenu = useCallback(() => setContextMenu((menu) => menu?.open ? { ...menu, open: false } : menu), []);

  const activeTasks = summary.sidebarTasks;
  if (activeTasks.length === 0) return null;

  const partnerSessionId = bot?.sessionId ?? null;

  const ensureOnPartnerRoute = () => {
    const settingsOpen = new URLSearchParams(location.search).get('settings') === '1';
    if ((partnerSelected && !settingsOpen) || !partnerRoute) return;
    if (partnerRouteState !== undefined) {
      navigate(partnerRoute, { state: partnerRouteState });
    } else {
      navigate(partnerRoute);
    }
  };

  const openTaskInMain = async (item: BotWorkspaceTaskItem, newWindow = false) => {
    const task = item.session;
    if (task.deviceLinkDeviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(task.id);
      if (origin && origin !== task.deviceLinkDeviceId) return;
      remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
    }
    const route = await resolveSessionRoute(task.id, task);
    if (newWindow) {
      void openTargetInNewWindow(route);
      return;
    }
    navigate(route);
  };

  const openTaskInPanel = (item: BotWorkspaceTaskItem) => {
    if (!bot || !partnerSessionId || !partnerRoute || rightSidebarHost?.isDetached?.()) {
      void openTaskInMain(item, false);
      return;
    }
    ensureOnPartnerRoute();
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot,
      cloudHome,
      selectedTaskId: item.session.id,
      selectedTaskDeviceId: item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    });
  };

  const openOverview = (bucket: PartnerNestedBucket) => {
    if (!bot || !partnerSessionId || !partnerRoute || rightSidebarHost?.isDetached?.()) {
      setShowAllByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
      return;
    }
    ensureOnPartnerRoute();
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot,
      cloudHome,
      selectedTaskId: null,
      userInitiated: true,
    });
  };

  const canOpenGlanceOverview = Boolean(bot && partnerSessionId && partnerRoute && !rightSidebarHost?.isDetached?.());
  const bucketedTasks: Record<PartnerNestedBucket, BotWorkspaceTaskItem[]> = {
    inbox: activeTasks.filter((item) => resolvePartnerNestedBucket(item) === 'inbox'),
    working: activeTasks.filter((item) => resolvePartnerNestedBucket(item) === 'working'),
  };

  return (
    <div className="pl-2.5" data-testid="bot-nested-container">
      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-1 pt-1 pb-1">
        <div data-testid="bot-nested-tasks" className="flex flex-col gap-1">
          {PARTNER_NESTED_BUCKETS.map((bucket) => (
            <PartnerNestedBucketGroup
              key={bucket}
              bucket={bucket}
              items={bucketedTasks[bucket]}
              testId={`bot-nested-section-${bucket}`}
              headerPaddingClass="pl-3.5 pr-2"
              moreButtonClass="flex h-7 items-center gap-1 rounded-lg px-3.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              moreTestId="bot-nested-view-all"
              canShowMore={Boolean(partnerRoute || !canOpenGlanceOverview)}
              isInlineExpandable={!canOpenGlanceOverview}
              showAllInline={showAllByBucket[bucket]}
              onToggleShowMore={() => openOverview(bucket)}
              renderItem={(item) => (
                <NestedTaskRow
                  key={`nested:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                  item={item}
                  isActive={activeTaskId === item.session.id}
                  now={now}
                  rowTestId="bot-nested-task-row"
                  buttonPaddingClass="pl-3.5 pr-2"
                  onOpenPanel={() => openTaskInPanel(item)}
                  onOpenMain={(newWindow) => void openTaskInMain(item, newWindow)}
                  onContextMenu={(event) => setContextMenu(nestedTaskContextMenuFromEvent(event, item))}
                  onCompleteTask={onCompleteTask}
                />
              )}
            />
          ))}
        </div>
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        onClose={closeMenu}
        onTaskAction={onTaskAction}
        onOpenInMain={(item) => void openTaskInMain(item, false)}
      />
    </div>
  );
}

export interface IconStripPartnerTaskEntry {
  partnerKey: string;
  bot?: BotChatIdentity | null;
  groupName?: string;
  partnerRoute: string | null;
  partnerRouteState?: unknown;
  partnerSelected: boolean;
  cloudHome: boolean;
  item: BotWorkspaceTaskItem;
}

export function BotIconStripActiveTasks({
  entries,
  expanded,
  activeTaskId,
  now,
  onToggleExpand,
  onTaskAction,
  onCompleteTask,
}: {
  entries: readonly IconStripPartnerTaskEntry[];
  expanded: boolean;
  activeTaskId: string | null;
  now: number;
  onToggleExpand: () => void;
  onTaskAction?: BotNestedTaskAction;
  onCompleteTask?: CompletePartnerTask;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const rightSidebarHost = useRightSidebarHost();
  const [showAllByBucket, setShowAllByBucket] = useState<Record<PartnerNestedBucket, boolean>>({
    inbox: false,
    working: false,
  });
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const closeMenu = useCallback(() => setContextMenu((menu) => menu?.open ? { ...menu, open: false } : menu), []);

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.partnerKey)).size;
  const bucketedEntries: Record<PartnerNestedBucket, IconStripPartnerTaskEntry[]> = {
    inbox: entries.filter((entry) => resolvePartnerNestedBucket(entry.item) === 'inbox'),
    working: entries.filter((entry) => resolvePartnerNestedBucket(entry.item) === 'working'),
  };
  const inboxCount = bucketedEntries.inbox.length;
  const workingCount = bucketedEntries.working.length;
  const hasError = entries.some((e) => e.item.status === 'error');
  const hasAwaiting = entries.some((e) => e.item.status === 'awaiting');
  const hasUnreadDone = entries.some((e) => e.item.unreadDone);

  const summaryParts: string[] = [];
  if (inboxCount > 0) summaryParts.push(`${t('ccAgent.sidebar.inbox.inbox')} ${inboxCount}`);
  if (workingCount > 0) summaryParts.push(`${t('ccAgent.sidebar.inbox.working')} ${workingCount}`);
  const summaryLabel =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : t('bots.workspace.nestedCount', { count: entries.length });

  const openTaskInMain = async (item: BotWorkspaceTaskItem, newWindow = false) => {
    const task = item.session;
    if (task.deviceLinkDeviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(task.id);
      if (origin && origin !== task.deviceLinkDeviceId) return;
      remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
    }
    const route = await resolveSessionRoute(task.id, task);
    if (newWindow) {
      void openTargetInNewWindow(route);
      return;
    }
    navigate(route);
  };

  const openEntryInPanel = (entry: IconStripPartnerTaskEntry) => {
    const partnerSessionId = entry.bot?.sessionId ?? null;
    if (!entry.bot || !partnerSessionId || !entry.partnerRoute || rightSidebarHost?.isDetached?.()) {
      void openTaskInMain(entry.item, false);
      return;
    }
    const settingsOpen = new URLSearchParams(location.search).get('settings') === '1';
    if (!entry.partnerSelected || settingsOpen) {
      if (entry.partnerRouteState !== undefined) {
        navigate(entry.partnerRoute, { state: entry.partnerRouteState });
      } else {
        navigate(entry.partnerRoute);
      }
    }
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot: entry.bot,
      cloudHome: entry.cloudHome,
      selectedTaskId: entry.item.session.id,
      selectedTaskDeviceId: entry.item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    });
  };

  return (
    <div data-testid="bot-icons-active-tasks" className="pr-0 pl-3 pb-1">
      <button
        type="button"
        data-testid="bot-icons-active-toggle"
        aria-expanded={expanded}
        onClick={onToggleExpand}
        className="flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {expanded ? (
          <ChevronDown size={11} className="shrink-0" aria-hidden />
        ) : (
          <ChevronRight size={11} className="shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate tabular-nums">{summaryLabel}</span>
        {!expanded ? (
          <span className="flex shrink-0 items-center gap-1.5">
            {hasError ? <BotTaskStatusIcon status="error" size={11} /> : null}
            {hasAwaiting ? <BotTaskStatusIcon status="awaiting" size={11} /> : null}
            {workingCount > 0 ? <BotTaskStatusIcon status="running" size={11} /> : null}
            {hasUnreadDone ? <AttentionDot tone="done" size={5} /> : null}
          </span>
        ) : null}
      </button>

      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-1 pt-0.5">
        {PARTNER_NESTED_BUCKETS.map((bucket) => (
          <PartnerNestedBucketGroup
            key={bucket}
            bucket={bucket}
            items={bucketedEntries[bucket]}
            testId={`bot-icons-section-${bucket}`}
            headerPaddingClass="px-2.5"
            moreButtonClass="flex h-7 items-center gap-1 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            canShowMore
            isInlineExpandable
            showAllInline={showAllByBucket[bucket]}
            onToggleShowMore={() =>
              setShowAllByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }))
            }
            renderItem={(entry) => {
              const { item, bot } = entry;
              const task = item.session;
              const leading = uniquePartnerCount > 1 ? (
                bot ? (
                  <BotAvatar bot={bot} size="xs" />
                ) : (
                  <span
                    aria-hidden
                    title={entry.groupName}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-tertiary)]"
                  >
                    <Users size={10} />
                  </span>
                )
              ) : null;
              return (
                <NestedTaskRow
                  key={`icon-task:${entry.partnerKey}:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
                  item={item}
                  isActive={activeTaskId === task.id}
                  now={now}
                  rowTestId="bot-icons-task-row"
                  buttonPaddingClass="px-2.5"
                  leading={leading}
                  onOpenPanel={() => openEntryInPanel(entry)}
                  onOpenMain={(newWindow) => void openTaskInMain(item, newWindow)}
                  onContextMenu={(event) => setContextMenu(nestedTaskContextMenuFromEvent(event, item))}
                  onCompleteTask={onCompleteTask}
                />
              );
            }}
          />
        ))}
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        onClose={closeMenu}
        onTaskAction={onTaskAction}
        onOpenInMain={(item) => void openTaskInMain(item, false)}
      />
    </div>
  );
}
