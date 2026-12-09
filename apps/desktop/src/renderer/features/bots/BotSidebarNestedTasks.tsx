import { useCallback, useLayoutEffect, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Users } from 'lucide-react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Tip } from '@/components/ui/tooltip';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { SessionAction } from '@/features/cc-agent/sidebar/SessionItem';
import { SessionSnoozeAction, useSessionSnooze } from '@/features/cc-agent/sidebar/SessionSnoozeAction';
import { finishSessionDrag, startSessionDrag } from '@/features/cc-agent/splitGroupDnd';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { useCCSessions } from '@/hooks/useCCSessions';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { clearSessionAttention, clearSystemSessionAttention } from '@/lib/sessionAttentionStore';
import * as sessionService from '@/lib/sessionService';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { BotAvatar } from './BotAvatar';
import { formatBotListTimestamp } from './botListDisplay';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary } from './useBotWorkspaceData';

export const MAX_NESTED_VISIBLE = 4;

export type CompletePartnerTask = (session: BotWorkspaceTaskItem['session']) => void | Promise<unknown>;

function NestedTaskRowActions({ item, isActive, onCompleteTask, onOpen }: {
  item: BotWorkspaceTaskItem;
  isActive: boolean;
  onCompleteTask?: CompletePartnerTask;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useTranslation();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const snoozeAction = useSessionSnooze(item.session);
  const canHandleInbox = item.bucket === 'inbox' && item.session.status === 'active' &&
    !isSharedTaskPeer(item.session.deviceLinkDeviceId ?? '');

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
      {canHandleInbox && onCompleteTask ? (
        <>
          <SessionSnoozeAction action={snoozeAction} session={item.session} isActive={isActive} onOpenChange={setSnoozeOpen} />
          {!isEmptyDraftSession(item.session) ? (
            <SessionAction label={t('ccAgent.sidebar.inbox.complete')} isActive={isActive} onClick={() => void onCompleteTask(item.session)}>
              <Check size={14} strokeWidth={2} aria-hidden />
            </SessionAction>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

interface NestedTaskContextMenuState {
  anchor: HTMLDivElement;
  item: BotWorkspaceTaskItem;
  x: number;
  y: number;
}

function isTaskMenuAnchorAvailable(anchor: HTMLDivElement): boolean {
  if (!anchor.isConnected || anchor.closest('[hidden], [aria-hidden="true"], [inert], [data-sidebar-peek-closing]')) {
    return false;
  }
  if (typeof anchor.checkVisibility === 'function' && !anchor.checkVisibility({ visibilityProperty: true })) {
    return false;
  }
  return anchor.ownerDocument.defaultView?.getComputedStyle(anchor).pointerEvents !== 'none';
}

function NestedTaskContextMenu({
  state,
  onClose,
  onOpenInMain,
  onOpenInNewWindow,
}: {
  state: NestedTaskContextMenuState | null;
  onClose: () => void;
  onOpenInMain: (item: BotWorkspaceTaskItem) => void;
  onOpenInNewWindow: (item: BotWorkspaceTaskItem) => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { patchLocal } = useCCSessions({ includeArchived: 'all' });
  const { runSessionAction } = useSessionLifecycleActions({ includeArchived: 'all' });
  useLayoutEffect(() => {
    if (!state) return;
    const { anchor } = state;
    if (!isTaskMenuAnchorAvailable(anchor)) {
      onClose();
      return;
    }
    const observer = new MutationObserver(() => {
      if (!isTaskMenuAnchorAvailable(anchor)) onClose();
    });
    for (let node: HTMLElement | null = anchor; node; node = node.parentElement) {
      observer.observe(node, {
        attributeFilter: ['hidden', 'aria-hidden', 'inert', 'data-sidebar-peek-closing', 'class', 'style'],
        childList: true,
      });
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-testid="bot-nested-task-context-menu"]')) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      observer.disconnect();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose, state]);

  if (!state) return null;
  const { anchor, item, x, y } = state;
  const session = item.session;
  const isPinned = Boolean(session.pinnedAt);
  const remoteBlocked = Boolean(
    session.deviceLinkDeviceId &&
      session.deviceLinkConnectionStatus &&
      session.deviceLinkConnectionStatus !== 'connected',
  );
  const canMarkRead = item.unreadDone && item.attention === 'done';

  const handlePin = async () => {
    onClose();
    if (remoteBlocked) return;
    const oldPinnedAt = session.pinnedAt;
    const nextPinnedAt = oldPinnedAt != null ? null : new Date().toISOString();
    patchLocal(session.id, { pinnedAt: nextPinnedAt });
    try {
      await sessionService.patchMeta(session.id, { pinnedAt: nextPinnedAt });
    } catch {
      toast.error(t('ccAgent.sidebar.pinFailed'));
      patchLocal(session.id, { pinnedAt: oldPinnedAt });
    }
  };

  const handleMarkRead = () => {
    onClose();
    if (!clearSessionAttention(session.id, { intent: 'passive' }) && session.deviceLinkDeviceId) {
      clearSystemSessionAttention(session.id);
    }
  };

  const handleArchive = async () => {
    onClose();
    if (remoteBlocked) return;
    await runSessionAction(session.id, 'archive', { activeSessionId: undefined });
  };

  const handleDelete = async () => {
    onClose();
    if (remoteBlocked) return;
    const confirmed = await confirm({
      title: t('ccAgent.sidebar.confirmDelete.title'),
      description: t('ccAgent.sidebar.confirmDelete.description'),
      confirmText: t('ccAgent.sidebar.confirmDelete.confirm'),
      cancelText: t('ccAgent.sidebar.confirmDelete.cancel'),
      confirmVariant: 'destructive',
    });
    if (!confirmed) return;
    await runSessionAction(session.id, 'delete', { activeSessionId: undefined });
  };

  const left = Math.max(8, Math.min(x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 208));
  const top = Math.max(8, Math.min(y, (typeof window !== 'undefined' ? window.innerHeight : 800) - 240));
  const itemClass =
    'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-12 text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)] focus-visible:outline-none disabled:opacity-40';

  return createPortal(
    <div
      role="menu"
      data-testid="bot-nested-task-context-menu"
      data-sidebar-peek-keepalive="true"
      onClickCapture={(event) => {
        if (isTaskMenuAnchorAvailable(anchor)) return;
        event.stopPropagation();
        onClose();
      }}
      style={{ left, top }}
      className="fixed z-dropdown w-48 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[shadow:var(--shadow-menu)]"
    >
      <button type="button" role="menuitem" className={itemClass} onClick={() => { onClose(); onOpenInMain(item); }}>
        {t('bots.workspace.openInMain')}
      </button>
      <button type="button" role="menuitem" className={itemClass} onClick={() => { onClose(); onOpenInNewWindow(item); }}>
        {t('ccAgent.sidebar.sessionMenu.openInNewWindow')}
      </button>
      {canMarkRead ? (
        <button type="button" role="menuitem" className={itemClass} onClick={handleMarkRead}>
          {t('agentIsland.native.markRead')}
        </button>
      ) : null}
      <div className="my-1 h-px bg-[var(--border-default)]" />
      <button type="button" role="menuitem" disabled={remoteBlocked} className={itemClass} onClick={() => void handlePin()}>
        {isPinned ? t('ccAgent.sidebar.sessionMenu.unpin') : t('ccAgent.sidebar.sessionMenu.pin')}
      </button>
      <button type="button" role="menuitem" disabled={remoteBlocked} className={itemClass} onClick={() => void handleArchive()}>
        {t('ccAgent.sidebar.sessionMenu.archived')}
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={remoteBlocked}
        className={cn(itemClass, 'text-[var(--status-error)]')}
        onClick={() => void handleDelete()}
      >
        {t('ccAgent.sidebar.sessionMenu.delete')}
      </button>
    </div>,
    document.body,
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
  onCompleteTask,
}: BotSidebarNestedTasksProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const rightSidebarHost = useRightSidebarHost();
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const [showAllInline, setShowAllInline] = useState(false);
  const closeMenu = useCallback(() => setContextMenu(null), []);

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

  const openOverview = () => {
    if (!bot || !partnerSessionId || !partnerRoute || rightSidebarHost?.isDetached?.()) {
      setShowAllInline((value) => !value);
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

  const handleRowContextMenu = (event: MouseEvent<HTMLDivElement>, item: BotWorkspaceTaskItem) => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ anchor: event.currentTarget, item, x: event.clientX, y: event.clientY });
  };

  const canOpenGlanceOverview = Boolean(bot && partnerSessionId && partnerRoute && !rightSidebarHost?.isDetached?.());
  const visibleTasks = !canOpenGlanceOverview && showAllInline
    ? activeTasks
    : activeTasks.slice(0, MAX_NESTED_VISIBLE);
  const hiddenCount = activeTasks.length - MAX_NESTED_VISIBLE;

  return (
    <div className="pl-2.5" data-testid="bot-nested-container">
      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-0.5 pt-1 pb-1">
        <div data-testid="bot-nested-tasks" className="flex flex-col gap-0.5">
          {visibleTasks.map((item) => {
            const task = item.session;
            const isActive = activeTaskId === task.id;
            const isDone = item.bucket === 'archived';
            const title = task.title?.trim() || t('bots.collab.backgroundTask');
            const age = formatBotListTimestamp(item.activityAt, now, t);

            return (
              <div
                key={`nested:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
                data-testid="bot-nested-task-row"
                data-task-bucket={item.bucket}
                data-task-status={item.status}
                draggable
                onContextMenu={(event) => handleRowContextMenu(event, item)}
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
                      void openTaskInMain(item, true);
                      return;
                    }
                    openTaskInPanel(item);
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void openTaskInMain(item, true);
                  }}
                  className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pl-3.5 pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <BotTaskStatusIcon status={item.status} unread={item.unreadDone} size={12} />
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
                      <span className="text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden group-focus-within/nested:hidden">
                        {age}
                      </span>
                    ) : null}
                  </span>
                </button>

                <NestedTaskRowActions item={item} isActive={isActive} onCompleteTask={onCompleteTask}
                  onOpen={(event) => void openTaskInMain(item, isSidebarNewWindowActivation(event))} />
              </div>
            );
          })}

          {hiddenCount > 0 && (partnerRoute || !canOpenGlanceOverview) ? (
            <button
              type="button"
              data-testid="bot-nested-view-all"
              aria-expanded={!canOpenGlanceOverview ? showAllInline : undefined}
              onClick={openOverview}
              className="flex h-7 items-center gap-1 rounded-lg px-2 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="tabular-nums">
                {!canOpenGlanceOverview && showAllInline
                  ? t('bots.list.showLess')
                  : t('bots.workspace.viewAllTasks', { count: activeTasks.length })}
              </span>
            </button>
          ) : null}
        </div>
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        onClose={closeMenu}
        onOpenInMain={(item) => void openTaskInMain(item, false)}
        onOpenInNewWindow={(item) => void openTaskInMain(item, true)}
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
  onCompleteTask,
}: {
  entries: readonly IconStripPartnerTaskEntry[];
  expanded: boolean;
  activeTaskId: string | null;
  now: number;
  onToggleExpand: () => void;
  onCompleteTask?: CompletePartnerTask;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const rightSidebarHost = useRightSidebarHost();
  const [showAll, setShowAll] = useState(false);
  const [contextMenu, setContextMenu] = useState<NestedTaskContextMenuState | null>(null);
  const closeMenu = useCallback(() => setContextMenu(null), []);

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.partnerKey)).size;
  const inboxCount = entries.filter((e) => e.item.bucket === 'inbox').length;
  const workingCount = entries.filter((e) => e.item.bucket === 'working').length;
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

  const visibleEntries = showAll ? entries : entries.slice(0, MAX_NESTED_VISIBLE);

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

      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-0.5 pt-0.5">
        {visibleEntries.map((entry) => {
          const { item, bot } = entry;
          const task = item.session;
          const isActive = activeTaskId === task.id;
          const title = task.title?.trim() || t('bots.collab.backgroundTask');
          const age = formatBotListTimestamp(item.activityAt, now, t);

          return (
            <div
              key={`icon-task:${entry.partnerKey}:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
              data-testid="bot-icons-task-row"
              data-task-bucket={item.bucket}
              data-task-status={item.status}
              draggable
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setContextMenu({ anchor: event.currentTarget, item, x: event.clientX, y: event.clientY });
              }}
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
                    void openTaskInMain(item, true);
                    return;
                  }
                  openEntryInPanel(entry);
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  void openTaskInMain(item, true);
                }}
                className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <BotTaskStatusIcon status={item.status} unread={item.unreadDone} size={12} />
                {uniquePartnerCount > 1 ? (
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
                ) : null}
                <span
                  title={title}
                  className={cn(
                    'min-w-0 flex-1 truncate text-13 leading-[1.38]',
                    isActive
                      ? 'font-medium text-[var(--text-primary)]'
                      : 'text-[var(--sidebar-nav-text)]',
                  )}
                >
                  {title}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {age ? (
                    <span className="text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden group-focus-within/nested:hidden">
                      {age}
                    </span>
                  ) : null}
                </span>
              </button>

              <NestedTaskRowActions item={item} isActive={isActive} onCompleteTask={onCompleteTask}
                onOpen={(event) => void openTaskInMain(item, isSidebarNewWindowActivation(event))} />
            </div>
          );
        })}

        {entries.length > MAX_NESTED_VISIBLE ? (
          <button
            type="button"
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
            className="flex h-7 items-center gap-1 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="tabular-nums">
              {showAll ? t('bots.list.showLess') : t('bots.workspace.viewAllTasks', { count: entries.length })}
            </span>
          </button>
        ) : null}
      </SectionCollapse>
      <NestedTaskContextMenu
        state={contextMenu}
        onClose={closeMenu}
        onOpenInMain={(item) => void openTaskInMain(item, false)}
        onOpenInNewWindow={(item) => void openTaskInMain(item, true)}
      />
    </div>
  );
}
