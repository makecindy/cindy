import { memo, useCallback, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, PanelRight, Users } from 'lucide-react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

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
import { finishSessionDrag, startSessionDrag } from '@/features/cc-agent/splitGroupDnd';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  clearSessionAttention,
  clearSystemSessionAttention,
  releaseManualUnreadHold,
} from '@/lib/sessionAttentionStore';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { cn } from '@/lib/utils';
import { BotAvatar } from './BotAvatar';
import { BotRelativeTimestamp } from './BotRelativeTimestamp';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';
import { botTaskStatusLabelKey } from './botTaskStatusLabel';
import { TeammateSessionMenu } from './TeammateSessionMenu';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary } from './useBotWorkspaceData';
import {
  useBotPendingTaskOpenTargetPreference,
  type BotPendingTaskOpenTarget,
} from './useBotPendingTaskOpenTargetPreference';
import { useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

export const MAX_NESTED_VISIBLE = 3;

export type BotNestedTaskAction = (
  id: string,
  action: 'archive' | 'delete' | 'unarchive',
  session: BotWorkspaceTaskItem['session'],
) => void;

export type CompletePartnerTask = (session: BotWorkspaceTaskItem['session']) => void | Promise<unknown>;

function NestedTaskRowActions({
  item,
  isActive,
  preferSplitAction,
  onCompleteTask,
  onOpen,
  onOpenPanel,
}: {
  item: BotWorkspaceTaskItem;
  isActive: boolean;
  preferSplitAction: boolean;
  onCompleteTask?: CompletePartnerTask;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
  onOpenPanel: () => void;
}) {
  const { t } = useTranslation();
  const canComplete =
    item.status !== 'running' &&
    item.session.status === 'active' &&
    !isSharedTaskPeer(item.session.deviceLinkDeviceId ?? '') &&
    Boolean(onCompleteTask) &&
    !isEmptyDraftSession(item.session);

  return (
    <div className="pointer-events-none flex w-0 shrink-0 items-center gap-0.5 overflow-visible opacity-0 transition-opacity group-hover/nested:pointer-events-auto group-hover/nested:w-auto group-hover/nested:pr-1 group-hover/nested:opacity-100 group-focus-within/nested:pointer-events-auto group-focus-within/nested:w-auto group-focus-within/nested:pr-1 group-focus-within/nested:opacity-100">
      {preferSplitAction ? (
        <SessionAction label={t('bots.workspace.openInSplit')} isActive={isActive} onClick={onOpenPanel}>
          <PanelRight size={12} aria-hidden />
        </SessionAction>
      ) : (
        <SessionAction label={t('bots.workspace.openInMain')} isActive={isActive} onClick={onOpen}>
          <ArrowUpRight size={12} aria-hidden />
        </SessionAction>
      )}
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
  defaultOpenTarget,
  canOpenPanel,
  onOpenPanel,
  onOpenMain,
  onContextMenu,
  onCompleteTask,
}: {
  item: BotWorkspaceTaskItem;
  isActive: boolean;
  now?: number;
  rowTestId: string;
  buttonPaddingClass: string;
  leading?: ReactNode;
  defaultOpenTarget: BotPendingTaskOpenTarget;
  canOpenPanel: boolean;
  onOpenPanel: () => void;
  onOpenMain: (newWindow: boolean) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  onCompleteTask?: CompletePartnerTask;
}) {
  const { t } = useTranslation();
  const preferSplitAction = defaultOpenTarget === 'main' && canOpenPanel;
  const task = item.session;
  const isDone = item.bucket === 'archived';
  const title = task.title?.trim() || t('bots.collab.backgroundTask');
  const [statusFocused, setStatusFocused] = useState(false);
  const statusLabelKey = botTaskStatusLabelKey(item.status, item.unreadDone);
  const statusLabel = statusLabelKey ? t(statusLabelKey) : undefined;

  const groupName = task.createdBySession?.botId ? task.createdBySession.groupName?.trim() : undefined;
  const taskTitle = (
    <span
      title={title}
      className={cn(
        'block min-w-0 flex-1 truncate text-13 leading-[1.38]',
        isActive
          ? 'font-medium text-[var(--text-primary)]'
          : isDone
            ? 'text-[var(--sidebar-list-muted)]'
            : 'text-[var(--sidebar-nav-text)]',
      )}
    >
      {title}
    </span>
  );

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
        groupName && '[container-type:inline-size]',
        isActive
          ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
          : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
      )}
    >
      <button
        type="button"
        aria-label={groupName ? `${title}, ${groupName}` : title}
        aria-description={statusLabel}
        onFocus={event => setStatusFocused(event.currentTarget.matches(':focus-visible'))}
        onBlur={() => setStatusFocused(false)}
        onMouseDown={preventMiddleClickAutoscroll}
        onClick={(event) => {
          if (isSidebarNewWindowActivation(event)) {
            event.preventDefault();
            onOpenMain(true);
            return;
          }
          if (defaultOpenTarget === 'main') {
            onOpenMain(false);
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
          'flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          buttonPaddingClass,
        )}
      >
        <Tip text={statusLabel} side="top" forceOpen={statusFocused} onEscapeKeyDown={() => setStatusFocused(false)}>
          <span className="inline-flex shrink-0">
            <BotTaskStatusIcon status={item.status} unread={item.unreadDone} size={12} label={statusLabel} />
          </span>
        </Tip>
        {leading}
        {groupName ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 [@container(max-width:216px)]:block [@container(max-width:216px)]:py-1">
            {taskTitle}
            <span
              title={groupName}
              className="flex min-w-0 max-w-[45%] items-center gap-1 text-11 text-[var(--sidebar-list-muted)] [@container(max-width:216px)]:max-w-full"
            >
              <Users size={11} className="shrink-0" aria-hidden />
              <span className="truncate">{groupName}</span>
            </span>
          </span>
        ) : taskTitle}
        <span className="flex shrink-0 items-center gap-1">
          <BotRelativeTimestamp
            timestampAt={item.activityAt}
            now={now}
            className="text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden group-focus-within/nested:hidden"
          />
        </span>
      </button>

      <NestedTaskRowActions
        item={item}
        isActive={isActive}
        preferSplitAction={preferSplitAction}
        onCompleteTask={onCompleteTask}
        onOpen={(event) => onOpenMain(isSidebarNewWindowActivation(event))}
        onOpenPanel={onOpenPanel}
      />
    </div>
  );
}

interface NestedTaskContextMenuState {
  open: boolean;
  item: BotWorkspaceTaskItem;
  canOpenPanel: boolean;
  onOpenInPanel?: () => void;
  x: number;
  y: number;
  trigger: HTMLButtonElement | null;
}

function nestedTaskContextMenuFromEvent(
  event: MouseEvent<HTMLElement>,
  item: BotWorkspaceTaskItem,
  canOpenPanel: boolean,
  onOpenInPanel?: () => void,
): NestedTaskContextMenuState {
  event.preventDefault();
  event.stopPropagation();
  const clickedButton = event.target instanceof Element ? event.target.closest('button') : null;
  return {
    open: true,
    item,
    canOpenPanel,
    onOpenInPanel,
    x: event.clientX,
    y: event.clientY,
    trigger: clickedButton ?? event.currentTarget.querySelector('button'),
  };
}

function NestedTaskContextMenu({
  state,
  defaultOpenTarget,
  onClose,
  onOpenInMain,
  onTaskAction,
}: {
  state: NestedTaskContextMenuState | null;
  defaultOpenTarget: BotPendingTaskOpenTarget;
  onClose: () => void;
  onOpenInMain: (item: BotWorkspaceTaskItem) => void;
  onTaskAction?: BotNestedTaskAction;
}) {
  const { t } = useTranslation();
  const pointerGuard = useTeammateMenuPointerGuard(state?.open ? state : null);

  if (!state) return null;
  const { item, canOpenPanel, onOpenInPanel, x, y, trigger, open } = state;
  const session = item.session;
  const canMarkRead = item.unreadDone && item.attention === 'done';
  const returnFocus = () => {
    if (trigger?.isConnected && document.activeElement === document.body) {
      trigger.focus({ preventScroll: true });
    }
  };

  const handleMarkRead = () => {
    const deviceId = session.deviceLinkDeviceId ?? undefined;
    releaseManualUnreadHold(session.id, deviceId);
    if (!clearSessionAttention(session.id, { intent: 'passive', deviceId }) && deviceId) {
      clearSystemSessionAttention(session.id, 'passive', deviceId);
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
          {defaultOpenTarget === 'main' && canOpenPanel && onOpenInPanel ? (
            <DropdownMenuItem onSelect={onOpenInPanel}>
              {t('bots.workspace.openInSplit')}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => onOpenInMain(item)}>
              {t('bots.workspace.openInMain')}
            </DropdownMenuItem>
          )}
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
  hasNestedTasks = false,
}: {
  expanded: boolean;
  count: number;
  onToggle: () => void;
  hasNestedTasks?: boolean;
}) {
  const { t } = useTranslation();
  if (!hasNestedTasks && count <= 0) return null;
  const label = expanded
    ? t('bots.workspace.collapseNested')
    : count > 0
      ? t('bots.workspace.needsResponse', { count })
      : t('bots.workspace.expandNested');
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
  now?: number;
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
  const { target: defaultOpenTarget } = useBotPendingTaskOpenTargetPreference();
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const [showAllInline, setShowAllInline] = useState(false);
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

  const canOpenTaskPanel = Boolean(bot && partnerSessionId && partnerRoute && !rightSidebarHost?.isDetached?.());
  const openTaskInPanel = (item: BotWorkspaceTaskItem) => {
    if (!bot || !partnerSessionId || !partnerRoute || rightSidebarHost?.isDetached?.()) {
      void openTaskInMain(item, false);
      return;
    }
    ensureOnPartnerRoute();
    void settleUserSidebarOpen(openBotGlanceTab({
      sessionId: partnerSessionId,
      bot,
      cloudHome,
      selectedTaskId: item.session.id,
      selectedTaskDeviceId: item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    }));
  };

  const visibleTasks = showAllInline ? activeTasks : activeTasks.slice(0, MAX_NESTED_VISIBLE);
  const hasMoreTasks = activeTasks.length > MAX_NESTED_VISIBLE;

  return (
    <div className="pl-2.5" data-testid="bot-nested-container">
      <SectionCollapse collapsed={!expanded}>
        <div data-testid="bot-nested-tasks" className="flex flex-col gap-0.5 pt-1 pb-1">
          {visibleTasks.map((item) => (
            <NestedTaskRow
              key={`nested:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
              item={item}
              isActive={activeTaskId === item.session.id}
              now={now}
              rowTestId="bot-nested-task-row"
              buttonPaddingClass="pl-3.5 pr-2"
              defaultOpenTarget={defaultOpenTarget}
              canOpenPanel={canOpenTaskPanel}
              onOpenPanel={() => openTaskInPanel(item)}
              onOpenMain={(newWindow) => void openTaskInMain(item, newWindow)}
              onContextMenu={(event) => setContextMenu(nestedTaskContextMenuFromEvent(event, item, canOpenTaskPanel, () => openTaskInPanel(item)))}
              onCompleteTask={onCompleteTask}
            />
          ))}
          {hasMoreTasks ? (
            <button
              type="button"
              data-testid="bot-nested-view-all"
              aria-expanded={showAllInline}
              onClick={() => setShowAllInline((value) => !value)}
              className="flex h-7 items-center gap-1 rounded-lg px-3.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="tabular-nums">
                {showAllInline
                  ? t('bots.list.showLess')
                  : bot
                    ? t('bots.workspace.viewAllTasks', { count: activeTasks.length })
                    : t('bots.workspace.showMoreCount', { count: activeTasks.length - MAX_NESTED_VISIBLE })}
              </span>
            </button>
          ) : null}
        </div>
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        defaultOpenTarget={defaultOpenTarget}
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

function sameShallowRecord(left: object | null | undefined, right: object | null | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  if (keys.length !== Object.keys(rightRecord).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key) && Object.is(leftRecord[key], rightRecord[key]));
}

function sameIconStripEntry(left: IconStripPartnerTaskEntry, right: IconStripPartnerTaskEntry): boolean {
  return left.partnerKey === right.partnerKey
    && left.groupName === right.groupName
    && left.partnerRoute === right.partnerRoute
    && left.partnerRouteState === right.partnerRouteState
    && left.partnerSelected === right.partnerSelected
    && left.cloudHome === right.cloudHome
    && sameShallowRecord(left.bot, right.bot)
    && sameShallowRecord(left.item, right.item);
}

export function sameIconStripEntries(
  left: readonly IconStripPartnerTaskEntry[],
  right: readonly IconStripPartnerTaskEntry[],
): boolean {
  return left === right
    || (left.length === right.length && left.every((entry, index) => sameIconStripEntry(entry, right[index]!)));
}

export function useStableIconStripEntries(
  entries: readonly IconStripPartnerTaskEntry[],
): readonly IconStripPartnerTaskEntry[] {
  const stable = useRef(entries);
  if (!sameIconStripEntries(stable.current, entries)) stable.current = entries;
  return stable.current;
}

export const BotIconStripActiveTasks = memo(function BotIconStripActiveTasks({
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
  now?: number;
  onToggleExpand: () => void;
  onTaskAction?: BotNestedTaskAction;
  onCompleteTask?: CompletePartnerTask;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const rightSidebarHost = useRightSidebarHost();
  const { target: defaultOpenTarget } = useBotPendingTaskOpenTargetPreference();
  const [showAllInline, setShowAllInline] = useState(false);
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const closeMenu = useCallback(() => setContextMenu((menu) => menu?.open ? { ...menu, open: false } : menu), []);

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.partnerKey)).size;
  const workingCount = entries.filter((entry) => entry.item.status === 'running').length;
  const awaitingCount = entries.filter((entry) => entry.item.status === 'awaiting').length;
  const hasError = entries.some((e) => e.item.status === 'error');
  const hasAwaiting = awaitingCount > 0;
  const hasUnreadDone = entries.some((e) => e.item.unreadDone);

  const summaryLabel = awaitingCount > 0
    ? t('bots.workspace.needsResponse', { count: awaitingCount })
    : '';
  const toggleLabel = summaryLabel || (expanded
    ? t('bots.workspace.collapseNested')
    : t('bots.workspace.expandNested'));

  const visibleEntries = showAllInline ? entries : entries.slice(0, MAX_NESTED_VISIBLE);
  const hasMoreEntries = entries.length > MAX_NESTED_VISIBLE;
  const inlineHiddenCount = entries.length - MAX_NESTED_VISIBLE;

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
    void settleUserSidebarOpen(openBotGlanceTab({
      sessionId: partnerSessionId,
      bot: entry.bot,
      cloudHome: entry.cloudHome,
      selectedTaskId: entry.item.session.id,
      selectedTaskDeviceId: entry.item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    }));
  };

  const errorLabel = t(botTaskStatusLabelKey('error'));
  const awaitingLabel = t(botTaskStatusLabelKey('awaiting'));
  const runningLabel = t(botTaskStatusLabelKey('running'));
  const unreadLabel = t(botTaskStatusLabelKey('pending', true));
  const summaryStatusLabels = [
    ...(hasError ? [errorLabel] : []),
    ...(hasAwaiting ? [awaitingLabel] : []),
    ...(workingCount > 0 ? [runningLabel] : []),
    ...(hasUnreadDone ? [unreadLabel] : []),
  ];
  const collapsedStatusTip = summaryStatusLabels.length > 0
    ? summaryStatusLabels.join(' · ')
    : toggleLabel;

  return (
    <div data-testid="bot-icons-active-tasks" className="pr-0 pl-3 pb-1">
      <Tip
        text={collapsedStatusTip}
        side="right"
        controlledOpen={expanded || summaryStatusLabels.length === 0 ? false : undefined}
        resetHoverOnControlChange
      >
        <button
          type="button"
          data-testid="bot-icons-active-toggle"
          aria-label={toggleLabel}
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
              {hasError ? <BotTaskStatusIcon status="error" size={11} label={errorLabel} /> : null}
              {hasAwaiting ? <BotTaskStatusIcon status="awaiting" size={11} label={awaitingLabel} /> : null}
              {workingCount > 0 ? <BotTaskStatusIcon status="running" size={11} label={runningLabel} /> : null}
              {hasUnreadDone ? <BotTaskStatusIcon status="pending" unread size={11} label={unreadLabel} /> : null}
            </span>
          ) : null}
        </button>
      </Tip>

      <SectionCollapse collapsed={!expanded}>
        <div className="flex flex-col gap-0.5 pt-0.5">
        {visibleEntries.map((entry) => {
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
          const canOpenEntryPanel = Boolean(entry.bot && entry.bot.sessionId && entry.partnerRoute && !rightSidebarHost?.isDetached?.());
          return (
            <NestedTaskRow
              key={`icon-task:${entry.partnerKey}:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
              item={item}
              isActive={activeTaskId === task.id}
              now={now}
              rowTestId="bot-icons-task-row"
              buttonPaddingClass="px-2.5"
              leading={leading}
              defaultOpenTarget={defaultOpenTarget}
              canOpenPanel={canOpenEntryPanel}
              onOpenPanel={() => openEntryInPanel(entry)}
              onOpenMain={(newWindow) => void openTaskInMain(item, newWindow)}
              onContextMenu={(event) => setContextMenu(nestedTaskContextMenuFromEvent(event, item, canOpenEntryPanel, () => openEntryInPanel(entry)))}
              onCompleteTask={onCompleteTask}
            />
          );
        })}
        {hasMoreEntries ? (
          <button
            type="button"
            data-testid="bot-icons-view-all"
            aria-expanded={showAllInline}
            onClick={() => setShowAllInline((value) => !value)}
            className="flex h-7 items-center gap-1 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="tabular-nums">
              {showAllInline
                ? t('bots.list.showLess')
                : t('bots.workspace.showMoreCount', { count: inlineHiddenCount })}
            </span>
          </button>
        ) : null}
        </div>
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        defaultOpenTarget={defaultOpenTarget}
        onClose={closeMenu}
        onTaskAction={onTaskAction}
        onOpenInMain={(item) => void openTaskInMain(item, false)}
      />
    </div>
  );
});
