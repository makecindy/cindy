import { notificationSource, useVisibleTaskKind, useVisibleTaskKinds } from '@/features/cc-agent/sidebar/localTaskMarks';
import { MountedMenuContent } from './MountedMenuContent';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { ChevronDown, ChevronRight, EllipsisVertical, Play } from 'lucide-react';
import { withSidebarNavigation, type SidebarNavigationProps } from './sidebarNavigation';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useTaskInfoFields } from '../hooks/useTaskInfoFields';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import type { Session } from '@/lib/ccAgent.types';
import type {
  AutomationScheduleAction,
  AutomationSessionGroup,
} from '../lib/automationSidebarGrouping';
import {
  getAutomationGroupChildView,
  getAutomationGroupLatestSession,
} from '../lib/automationSidebarGrouping';
import { useAutomationGroupCollapsed } from '../hooks/useAutomationGroupCollapsed';
import { formatSidebarFutureTime, formatSidebarTime } from '../lib/formatSidebarTime';
import { scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';
import { BotFollowMark, useSessionFollowers } from '@/features/bots/BotFollowMark';
import { SessionItem } from './SessionItem';
import type { SessionClickHandler, SessionClickModifiers } from './SessionItem';
import {
  isSidebarNewWindowActivation,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { MENU_ITEM_CLASS } from './menuStyles';
import {
  useSessionAttentionUrgency,
  useSessionsAttentionUrgencyIdSet,
} from '../contexts/SessionAttentionUrgencyContext';
import { useSessionAttentionKind, useSessionsAttentionKindMap } from '@/lib/sessionAttentionStore';
import {
  useRemoteSessionActivity,
  useRemoteSessionsPhaseMap,
} from '@/features/device-link/remoteSessionActivityStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import {
  isSidebarRightStatusUnreadOrBusy,
  projectSidebarSessionActivity,
  resolveSidebarRightStatus,
  type SidebarRightStatusKind,
} from './sidebarRightStatus';
import {
  resolveCollapsedAttention,
  resolveCollapsedGroupHeaderSessionId,
  resolveCollapsedGroupRightStatus,
} from './projectCollapsedAttention';
import { AutomationTimerIcon } from './AutomationTimerIcon';
import { openRemoteScheduleSettings } from './remoteScheduleNavigation';
import { SessionCard } from './SessionCard';
import { useRemoteFailedScheduleRows, useRemoteUnreadScheduleRows } from '@/features/device-link/remoteProjectsStore';
import { sessionRowKey } from './sessionRowKey';
import { useExpandLocatedGroup } from './useSidebarSessionLocator';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from './sessionMoveTarget';

export interface AutomationSessionGroupItemProps {
  group: AutomationSessionGroup;
  inboxMode?: boolean;
  hideInboxActions?: boolean;
  activeSessionId?: string;
  navigationActiveSessionId?: string | null;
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
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  foldExemptSessionIds?: ReadonlySet<string>;
  sourceLabelMap?: ReadonlyMap<string, string>;
  matchMap?: ReadonlyMap<string, readonly number[]>;
  hideRemoteIcon?: boolean;
  sessionVariant?: 'text' | 'list';
}

interface FrozenGroupState {
  sessionId: string;
  originActiveSessionId: string | null;
  hasBeenActive: boolean;
  visibleSessionIds: string[];
}

function TeammateRoutineOwnerMark({ session }: { session: Session }) {
  return <BotFollowMark followers={useSessionFollowers(session)} />;
}

const AUTOMATION_GROUP_INLINE_ACTION_SELECTOR = '[data-automation-group-inline-action="true"]';

function isAutomationGroupInlineAction(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest(AUTOMATION_GROUP_INLINE_ACTION_SELECTOR) !== null
  );
}

function AutomationGroupTooltipSurface({
  text,
  contentClassName,
  onOpenContextMenu,
  children,
  ...rowProps
}: Omit<
  HTMLAttributes<HTMLDivElement>,
  'onContextMenu' | 'onPointerOver' | 'onPointerLeave' | 'onFocusCapture' | 'onBlurCapture'
> & {
  text: ReactNode;
  contentClassName: string;
  onOpenContextMenu: (event: ReactMouseEvent<HTMLDivElement>, closeTooltip: () => void) => void;
  children: ReactNode;
}) {
  const [rowTooltipOpen, setRowTooltipOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = rowTooltipOpen;
  return (
    <Tip
      text={text}
      side="right"
      delay={0}
      controlledOpen={rowTooltipOpen}
      onOpenChange={setRowTooltipOpen}
      contentClassName={contentClassName}
    >
      <div
        {...rowProps}
        onContextMenu={(event) => {
          onOpenContextMenu(event, () => setRowTooltipOpen(false));
        }}
        onPointerOver={(event) => {
          if (!isAutomationGroupInlineAction(event.target) === openRef.current) return;
          setRowTooltipOpen(!isAutomationGroupInlineAction(event.target));
        }}
        onPointerLeave={() => setRowTooltipOpen(false)}
        onFocusCapture={(event) => {
          if (!isAutomationGroupInlineAction(event.target) === openRef.current) return;
          setRowTooltipOpen(!isAutomationGroupInlineAction(event.target));
        }}
        onBlurCapture={(event) => {
          const nextTarget = event.relatedTarget;
          const nextOpen =
            nextTarget instanceof Node &&
            event.currentTarget.contains(nextTarget) &&
            !isAutomationGroupInlineAction(nextTarget);
          if (nextOpen === openRef.current) return;
          setRowTooltipOpen(nextOpen);
        }}
      >
        {children}
      </div>
    </Tip>
  );
}

export const AutomationSessionGroupItem = withSidebarNavigation<AutomationSessionGroupItemProps>(
  function AutomationSessionGroupItem({
    navigate,
    group,
    inboxMode = false,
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
    collapsed: controlledCollapsed,
    onCollapsedChange,
    foldExemptSessionIds,
    sourceLabelMap,
    matchMap,
    hideRemoteIcon = false,
    sessionVariant = 'text',
  }: AutomationSessionGroupItemProps & SidebarNavigationProps) {
    const { t } = useTranslation();
    const { fields: taskInfoFields } = useTaskInfoFields();
    const [storedCollapsed, toggleStoredCollapsed] = useAutomationGroupCollapsed(
      group.id,
      group.legacyId,
    );
    const collapsed = controlledCollapsed ?? storedCollapsed;
    const toggleCollapsed = useCallback(() => {
      if (onCollapsedChange) {
        onCollapsedChange(!collapsed);
        return;
      }
      toggleStoredCollapsed();
    }, [collapsed, onCollapsedChange, toggleStoredCollapsed]);
    useExpandLocatedGroup(collapsed, group.sessions, toggleCollapsed);
    const [showAll, setShowAll] = useState(false);
    useLayoutEffect(() => {
      setShowAll(false);
    }, [collapsed]);
    const [frozen, setFrozen] = useState<FrozenGroupState | null>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    const [countdownNowMs, setCountdownNowMs] = useState(() => Date.now());
    const latestSession = useMemo(() => getAutomationGroupLatestSession(group), [group]);
    const latestSessionId = latestSession?.id;
    const groupSessionIds = useMemo(
      () => group.sessions.map((session) => session.id),
      [group.sessions],
    );
    const membership = notificationSource(notifications);
    const groupAttentionKinds = useSessionsAttentionKindMap(groupSessionIds);
    const visibleKinds = useVisibleTaskKinds(groupAttentionKinds);
    const groupUrgentSessionIds = useSessionsAttentionUrgencyIdSet(groupSessionIds);
    const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
    const remoteFailedScheduleRows = useRemoteFailedScheduleRows();
    const groupRemotePhases = useRemoteSessionsPhaseMap(group.sessions);
    const { collapsedAttention, actionAttention } = useMemo(() => {
      const input = {
        sessions: group.sessions,
        remoteUnreadScheduleRows,
        remoteFailedScheduleRows,
        runningSessionIds,
        notifications: membership,
        attentionKinds: groupAttentionKinds,
        urgentSessionIds: groupUrgentSessionIds,
        remotePhaseOf: (sessionId: string) => groupRemotePhases.get(sessionId),
      };
      const actionAttention = resolveCollapsedAttention(input);
      const collapsedAttention = membership === notifications ? actionAttention :
        resolveCollapsedAttention({ ...input, notifications, attentionKinds: visibleKinds });
      return { actionAttention, collapsedAttention };
    }, [group.sessions, remoteUnreadScheduleRows, remoteFailedScheduleRows, runningSessionIds,
      membership, groupAttentionKinds, groupUrgentSessionIds, groupRemotePhases, notifications, visibleKinds]);
    const collapsedAttentionSessionIds = useMemo(() => {
      const ids = new Set(actionAttention.errorSessionIds);
      for (const session of group.sessions) {
        const remotePhase = groupRemotePhases.get(session.id);
        if (
          remotePhase === 'needs-interaction' ||
          remotePhase === 'completed' ||
          (!remotePhase && (session.deviceLinkDeviceId ? remoteUnreadScheduleRows.has(sessionRowKey(session)) : membership.has(session.id)))
        ) {
          ids.add(session.id);
        }
      }
      return ids;
    }, [actionAttention, group.sessions, groupRemotePhases, membership, remoteUnreadScheduleRows]);
    const canMarkRead = actionAttention.tone != null;
    const isRemoteGroup = !!group.deviceLinkDeviceId;
    const teammateRoutine = group.teammateRoutine;
    const hasMoreMenuItems = teammateRoutine
      ? canMarkRead
      : !isRemoteGroup || canMarkRead || group.scheduleStatus !== 'expired';
    const headerSessionId = resolveCollapsedGroupHeaderSessionId({
      collapsed,
      latestSessionId,
      attention: actionAttention,
    });
    const childView = getAutomationGroupChildView(group, {
      notifications: membership,
      runningSessionIds,
      showAll,
      activeSessionId,
      frozenVisibleSessionIds: frozen?.visibleSessionIds ?? null,
      nowMs: Date.now(),
      collapsed,
      collapsedAttentionSessionIds,
      headerSessionId,
      foldExemptSessionIds,
    });
    const visibleSessions = childView.visibleSessions;
    const latestUrgentFromSchedule = useSessionAttentionUrgency(latestSessionId ?? '', latestSession?.deviceLinkDeviceId);
    const latestChatKind = useVisibleTaskKind(latestSessionId ?? '', useSessionAttentionKind(latestSessionId ?? '', latestSession?.deviceLinkDeviceId));
    const latestLocalActivity = useAgentIslandActivity(latestSessionId ?? '');
    const latestRemoteActivity = useRemoteSessionActivity(
      latestSessionId ?? '',
      latestSession?.deviceLinkDeviceId,
    );
    const latestLiveActivity = latestSession?.deviceLinkDeviceId
      ? latestRemoteActivity
      : latestLocalActivity;
    const scheduleId = group.scheduleId;
    const canArchiveGroupSessions = !isRemoteGroup && !teammateRoutine;
    const hasArchivableSessions =
      canArchiveGroupSessions && group.sessions.some((session) => session.status === 'active');
    const hasHoverActions = !!scheduleId || (!!teammateRoutine && hasMoreMenuItems) || hasArchivableSessions;
    const isScheduleStopped =
      group.scheduleStatus === 'paused' || group.scheduleStatus === 'expired';
    const hasVisibleChildren = visibleSessions.length > 0;
    const isRunning =
      latestSessionId != null && latestSession?.deviceLinkDeviceId
        ? latestRemoteActivity?.phase === 'running'
        : latestSessionId != null && runningSessionIds.has(latestSessionId);
    const primaryActivityIso = latestSession?.updatedAt;
    const hasActiveHidden =
      activeSessionId != null &&
      group.sessions.some((session) => session.id === activeSessionId) &&
      !visibleSessions.some((session) => session.id === activeSessionId);
    const shouldTickCountdown =
      group.scheduleStatus === 'active' &&
      typeof group.nextFireAt === 'number' &&
      Number.isFinite(group.nextFireAt) &&
      group.nextFireAt > countdownNowMs;
    const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
    const latestHasNotification = latestSession?.deviceLinkDeviceId
      ? remoteUnreadScheduleRows.has(sessionRowKey(latestSession))
      : latestSessionId != null && notifications.has(latestSessionId);
    const groupActivity = projectSidebarSessionActivity({
      interruption: latestSession,
      sessionId: latestSessionId ?? '',
      title: latestSession?.title,
      recordStatus: latestSession?.status,
      liveActivity: latestLiveActivity,
      attentionKind: latestChatKind,
      isUrgentFromContext: latestUrgentFromSchedule,
      isRunning,
      hasAttentionNotification: latestHasNotification,
    });
    const groupRightStatusKind: SidebarRightStatusKind = resolveCollapsedGroupRightStatus({
      collapsed,
      latestKind: resolveSidebarRightStatus(groupActivity),
      tone: collapsedAttention.tone,
    });
    const showRightStatus = groupRightStatusKind !== 'time';
    const emphasizeTitle = isSidebarRightStatusUnreadOrBusy(groupRightStatusKind);
    const actionButtonToneClassName = hasActiveHidden
      ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
      : 'text-sidebar-action-icon hover:bg-sidebar-item-hover hover:text-foreground';

    const freezeCurrentLayout = (sessionId: string): void => {
      setFrozen({
        sessionId,
        originActiveSessionId: activeSessionId ?? null,
        hasBeenActive: false,
        visibleSessionIds: visibleSessions.map((session) => session.id),
      });
    };

    const freezeCurrentLayoutRef = useRef(freezeCurrentLayout);
    freezeCurrentLayoutRef.current = freezeCurrentLayout;
    const showAllRef = useRef(showAll);
    showAllRef.current = showAll;
    const collapsedRef = useRef(collapsed);
    collapsedRef.current = collapsed;
    const hasSelectionRef = useRef(false);
    hasSelectionRef.current = (selectedSessionIds?.size ?? 0) > 0;
    const handleChildSessionClick = useCallback<SessionClickHandler>(
      (id, modifiers) => {
        const willNavigate =
          !modifiers ||
          (!modifiers.shiftKey &&
            !hasSelectionRef.current &&
            !isSidebarNewWindowActivation(modifiers));
        if (!collapsedRef.current && !showAllRef.current && willNavigate) {
          freezeCurrentLayoutRef.current(id);
        }
        onSessionClick(id, modifiers);
      },
      [onSessionClick],
    );

    useEffect(() => {
      if (!frozen) return;
      const stillInGroup = group.sessions.some((session) => session.id === frozen.sessionId);
      if (!stillInGroup) {
        setFrozen(null);
        return;
      }
      if (activeSessionId === frozen.sessionId) {
        if (!frozen.hasBeenActive) {
          setFrozen({ ...frozen, hasBeenActive: true });
        }
        return;
      }
      if (frozen.hasBeenActive || (activeSessionId ?? null) !== frozen.originActiveSessionId) {
        setFrozen(null);
      }
    }, [activeSessionId, frozen, group.sessions]);

    const prevShowAllRef = useRef(false);
    const expandAnchorRef = useRef<{
      originActiveSessionId: string | null;
      hasFocusedGroup: boolean;
    } | null>(null);
    useEffect(() => {
      if (showAll && !prevShowAllRef.current) {
        expandAnchorRef.current = {
          originActiveSessionId: activeSessionId ?? null,
          hasFocusedGroup: false,
        };
      } else if (!showAll) {
        expandAnchorRef.current = null;
      }
      prevShowAllRef.current = showAll;

      const anchor = expandAnchorRef.current;
      if (!showAll || !anchor) return;
      const activeInGroup =
        activeSessionId != null && group.sessions.some((session) => session.id === activeSessionId);
      if (activeInGroup) {
        anchor.hasFocusedGroup = true;
        return;
      }
      if (anchor.hasFocusedGroup || (activeSessionId ?? null) !== anchor.originActiveSessionId) {
        setShowAll(false);
        expandAnchorRef.current = null;
      }
    }, [activeSessionId, group.sessions, showAll]);

    useEffect(() => {
      if (!shouldTickCountdown) return;
      setCountdownNowMs(Date.now());
      const timer = window.setInterval(() => {
        setCountdownNowMs(Date.now());
      }, 1000);
      return () => window.clearInterval(timer);
    }, [group.nextFireAt, shouldTickCountdown]);

    const meta = useMemo(() => {
      const lastRunText = formatSidebarTime(primaryActivityIso, t);
      if (lastRunText) return lastRunText;
      return t('ccAgent.sidebar.automationGroup.runCount', { count: group.sessions.length });
    }, [group.sessions.length, primaryActivityIso, t]);

    const countdownText = shouldTickCountdown
      ? formatSidebarFutureTime(group.nextFireAt, t, new Date(countdownNowMs))
      : '';
    const stoppedText = isScheduleStopped ? t('ccAgent.sidebar.automationGroup.stopped') : '';
    const runCountText =
      group.sessions.length > 0
        ? t('ccAgent.sidebar.automationGroup.runCount', { count: group.sessions.length })
        : '';
    const scheduleBindingLabel = t('ccAgent.sidebar.scheduleBinding.viewTask');
    const toggleGroupLabel = t(
      collapsed
        ? 'ccAgent.sidebar.automationGroup.expand'
        : 'ccAgent.sidebar.automationGroup.collapse',
      { title: group.title },
    );
    const rowTooltip = useMemo(
      () =>
        countdownText || stoppedText || runCountText ? (
          <div className="flex flex-col gap-0.5">
            {countdownText && <span>{countdownText}</span>}
            {stoppedText && <span>{stoppedText}</span>}
            {runCountText && <span>{runCountText}</span>}
          </div>
        ) : null,
      [countdownText, runCountText, stoppedText],
    );

    const openLatestSession = (
      event?: Pick<MouseEvent, 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey' | 'button'>,
    ) => {
      const targetId = headerSessionId;
      if (!targetId) return;
      const targetSession = group.sessions.find((s) => s.id === targetId);
      const modifiers: SessionClickModifiers | undefined = event
        ? {
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            button: event.button,
            session: targetSession,
          }
        : targetSession
          ? { shiftKey: false, metaKey: false, ctrlKey: false, session: targetSession }
          : undefined;
      const willNavigate =
        !modifiers ||
        (!modifiers.shiftKey &&
          !(selectedSessionIds && selectedSessionIds.size > 0) &&
          !isSidebarNewWindowActivation(modifiers));
      if (!collapsed && !showAll && willNavigate) {
        freezeCurrentLayout(targetId);
      }
      onSessionClick(targetId, modifiers);
    };

    return (
      <div className="flex w-full flex-col gap-0.5">
        <AutomationGroupTooltipSurface
          text={rowTooltip}
          contentClassName={cn(
            'bg-[var(--surface-elevated)] text-[var(--text-primary)]',
            'border-[var(--border-default)] dark:border-[var(--border-default)] shadow-[shadow:var(--shadow-menu)]',
          )}
          onMouseDown={(event) => {
            if (!isAutomationGroupInlineAction(event.target)) {
              preventMiddleClickAutoscroll(event);
            }
          }}
          onClick={openLatestSession}
          onAuxClick={(event) => {
            if (event.button !== 1 || isAutomationGroupInlineAction(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            openLatestSession(event);
          }}
          onOpenContextMenu={(event, closeTooltip) => {
            event.preventDefault();
            event.stopPropagation();
            if (!hasHoverActions || !hasMoreMenuItems) return;
            closeTooltip();
            setMenuOpen(true);
          }}
          className={cn(
            'group relative flex h-8 w-full items-center gap-1.5 rounded-full',
            sessionVariant === 'list' ? 'px-2.5' : 'pl-3 pr-2',
            'text-left text-sm font-medium',
            hasActiveHidden
              ? 'bg-sidebar-item-active text-[var(--sidebar-item-active-foreground)]'
              : 'text-foreground hover:bg-sidebar-item-hover',
            latestSession && 'cursor-pointer',
          )}
        >
            <span className="flex min-w-0 items-center gap-1.5">
              {taskInfoFields.includes('harness') && (
                <span
                  className={cn(
                    'flex shrink-0 items-center justify-center',
                    sessionVariant === 'list' ? 'w-3' : 'w-[15px]',
                  )}
                >
                  <VendorIcon
                    vendor={agentKindToVendor(latestSession?.agentKind)}
                    size={agentKindToVendor(latestSession?.agentKind) === 'cc' ? 13 : 12}
                    running={isRunning}
                    colorClassName={
                      hasActiveHidden ? 'text-[var(--sidebar-item-active-foreground)]' : undefined
                    }
                  />
                </span>
              )}
              {teammateRoutine ? (
                <span
                  className={cn(
                    'relative inline-flex size-3 shrink-0 items-center justify-center',
                    sessionVariant === 'list' && 'order-2',
                  )}
                >
                  <AutomationTimerIcon
                    size={10}
                    activeForeground={hasActiveHidden}
                    running={isRunning}
                  />
                </span>
              ) : (
              <Tip text={scheduleBindingLabel} side="bottom">
                <button
                  type="button"
                  data-automation-group-inline-action="true"
                  aria-label={scheduleBindingLabel}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (group.deviceLinkDeviceId) {
                      openRemoteScheduleSettings(navigate, group.deviceLinkDeviceId, group.scheduleId);
                      return;
                    }
                    navigate(group.scheduleId ? scheduleFocusPath(group.scheduleId) : '/cc-agent/scheduled');
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  className={cn(
                    'relative inline-flex size-3 shrink-0 cursor-pointer items-center justify-center',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    sessionVariant === 'list' && 'order-2',
                  )}
                >
                  <AutomationTimerIcon
                    size={10}
                    paused={isScheduleStopped}
                    activeForeground={hasActiveHidden}
                    running={isRunning}
                  />
                </button>
              </Tip>
              )}
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  openLatestSession(event);
                }}
                disabled={!latestSession}
                className="min-w-0 truncate text-left disabled:cursor-default"
              >
                <span className={cn('min-w-0 truncate', emphasizeTitle && 'font-semibold')}>{group.title}</span>
              </button>
              {taskInfoFields.includes('teammate') && teammateRoutine && latestSession && (
                <TeammateRoutineOwnerMark session={latestSession} />
              )}
            </span>
            <Tip text={toggleGroupLabel} side="bottom">
              <button
                type="button"
                data-automation-group-inline-action="true"
                onClick={(event) => {
                  event.stopPropagation();
                  setFrozen(null);
                  toggleCollapsed();
                }}
                aria-expanded={!collapsed}
                aria-label={toggleGroupLabel}
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-lg',
                  hasActiveHidden
                    ? 'hover:bg-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
                    : 'hover:bg-sidebar-item-hover',
                )}
              >
                <ToggleIcon
                  size={12}
                  strokeWidth={2}
                  className={
                    hasActiveHidden
                      ? 'text-[var(--sidebar-item-active-foreground)]'
                      : 'text-[var(--cmd-palette-item-meta)]'
                  }
                />
              </button>
            </Tip>
            <div className="group/slot relative ml-auto flex h-6 max-w-[96px] shrink-0 items-center justify-end">
              <div className="grid h-6 max-w-[96px] grid-cols-[max-content] items-center justify-items-end">
                <div
                  className={cn(
                    'col-start-1 row-start-1 flex items-center gap-1 text-xs font-medium tabular-nums',
                    hasActiveHidden
                      ? 'text-[var(--sidebar-item-active-foreground)]'
                      : 'text-sidebar-action-icon',
                    hasHoverActions &&
                      !menuOpen &&
                      'group-hover:opacity-0 group-focus-within/slot:opacity-0',
                    menuOpen && 'opacity-0',
                  )}
                >
                  {showRightStatus ? (
                    groupRightStatusKind === 'error' ? (
                      <span
                        role="img"
                        className="inline-flex size-4 items-center justify-center"
                        aria-label={t('ccAgent.sidebar.status.error', 'Failed — click to view')}
                        title={t('ccAgent.sidebar.status.error', 'Failed — click to view')}
                      >
                        <span
                          className="size-2 rounded-full"
                          style={{
                            backgroundColor: hasActiveHidden
                              ? 'var(--sidebar-item-active-foreground)'
                              : 'var(--card-status-error)',
                          }}
                          aria-hidden
                        />
                      </span>
                    ) : groupRightStatusKind === 'awaiting' ? (
                      <span
                        role="img"
                        className="inline-flex size-4 items-center justify-center"
                        aria-label={t(
                          'ccAgent.sidebar.status.needsAttention',
                          'Awaiting your input',
                        )}
                        title={t('ccAgent.sidebar.status.needsAttention', 'Awaiting your input')}
                      >
                        <span
                          className="size-2 rounded-full"
                          style={{
                            backgroundColor: hasActiveHidden
                              ? 'var(--sidebar-item-active-foreground)'
                              : 'var(--card-status-awaiting)',
                          }}
                          aria-hidden
                        />
                      </span>
                    ) : groupRightStatusKind === 'running' ? (
                      <Spinner
                        role="img"
                        size={12}
                        strokeWidth={2}
                        className={cn(
                          'size-4',
                          hasActiveHidden
                            ? 'text-sidebar-item-active-foreground'
                            : 'text-sidebar-action-icon',
                        )}
                        aria-label={t('ccAgent.sidebar.status.running', 'Running')}
                        title={t('ccAgent.sidebar.status.running', 'Running')}
                      />
                    ) : (
                      <span
                        role="img"
                        className="inline-flex size-4 items-center justify-center"
                        aria-label={t('ccAgent.sidebar.status.done', 'Completed — click to view')}
                        title={t('ccAgent.sidebar.status.done', 'Completed — click to view')}
                      >
                        <span
                          className="size-2 rounded-full"
                          style={{
                            backgroundColor: hasActiveHidden
                              ? 'var(--sidebar-item-active-foreground)'
                              : 'var(--card-status-done)',
                          }}
                          aria-hidden
                        />
                      </span>
                    )
                  ) : (
                    <span className="min-w-0 truncate text-right">{meta}</span>
                  )}
                </div>
                {hasHoverActions && (
                  <>
                    <div
                      aria-hidden
                      className={cn(
                        'invisible col-start-1 row-start-1 h-6',
                        scheduleId ? 'w-[42px]' : 'w-5',
                        !menuOpen && 'hidden group-hover:block group-focus-within/slot:block',
                      )}
                    />
                    <div
                      className={cn(
                        'absolute right-0 top-0 flex h-6 items-center gap-0.5',
                        'transition-opacity',
                        menuOpen
                          ? 'opacity-100'
                          : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within/slot:pointer-events-auto group-focus-within/slot:opacity-100',
                      )}
                    >
                      {scheduleId && (
                        <Tip text={t('ccAgent.sidebar.automationGroup.menu.runNow')} side="bottom">
                          <button
                            type="button"
                            data-automation-group-inline-action="true"
                            onClick={(event) => {
                              event.stopPropagation();
                              event.currentTarget.blur();
                              onScheduleAction(group, 'run');
                            }}
                            aria-label={t('ccAgent.sidebar.automationGroup.menu.runNow')}
                            className={cn(
                              'flex size-5 shrink-0 items-center justify-center rounded-lg',
                              'transition-colors',
                              actionButtonToneClassName,
                            )}
                          >
                            <Play size={14} strokeWidth={2} />
                          </button>
                        </Tip>
                      )}
                      {hasMoreMenuItems && (
                        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                          <DropdownMenuTrigger asChild>
                            <Tip
                              text={t('ccAgent.sidebar.automationGroup.menu.more')}
                              side="bottom"
                            >
                              <button
                                type="button"
                                data-automation-group-inline-action="true"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  event.currentTarget.blur();
                                }}
                                onPointerDown={(event) => event.stopPropagation()}
                                aria-label={t('ccAgent.sidebar.automationGroup.menu.more')}
                                className={cn(
                                  'flex size-5 shrink-0 items-center justify-center rounded-lg',
                                  'transition-colors',
                                  actionButtonToneClassName,
                                )}
                              >
                                <EllipsisVertical size={14} strokeWidth={2} />
                              </button>
                            </Tip>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            sideOffset={2}
                            onClick={(event) => event.stopPropagation()}
                            className="min-w-36 overflow-hidden"
                          >
                            <MountedMenuContent>
                              {() => (
                                <>
                                  {canMarkRead && (
                                    <DropdownMenuItem
                                      onSelect={() => onScheduleAction(group, 'mark-read')}
                                      className={MENU_ITEM_CLASS}
                                    >
                                      {t('ccAgent.sidebar.automationGroup.menu.markAllAsRead')}
                                    </DropdownMenuItem>
                                  )}
                                  {scheduleId && !isRemoteGroup && (
                                    <DropdownMenuItem
                                      onSelect={() => onScheduleAction(group, 'edit')}
                                      className={MENU_ITEM_CLASS}
                                    >
                                      {t('ccAgent.sidebar.automationGroup.menu.edit')}
                                    </DropdownMenuItem>
                                  )}
                                  {scheduleId && group.scheduleStatus !== 'expired' && (
                                    <DropdownMenuItem
                                      onSelect={() => onScheduleAction(group, 'toggle-pause')}
                                      className={MENU_ITEM_CLASS}
                                    >
                                      {group.scheduleStatus === 'paused'
                                        ? t('ccAgent.sidebar.automationGroup.menu.resume')
                                        : t('ccAgent.sidebar.automationGroup.menu.pause')}
                                    </DropdownMenuItem>
                                  )}
                                  {canArchiveGroupSessions && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem
                                        onSelect={() => onScheduleAction(group, 'archive-all')}
                                        disabled={!hasArchivableSessions}
                                        className={MENU_ITEM_CLASS}
                                      >
                                        {t('ccAgent.sidebar.projectAction.archivedAll')}
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  {scheduleId && !isRemoteGroup && (
                                    <DropdownMenuItem
                                      onSelect={() => onScheduleAction(group, 'delete')}
                                      disabled={
                                        group.scheduleSource === 'project' &&
                                        (!group.workingDir || !group.projectConfigId)
                                      }
                                      variant="danger"
                                      className={MENU_ITEM_CLASS}
                                    >
                                      {t('ccAgent.sidebar.automationGroup.menu.delete')}
                                    </DropdownMenuItem>
                                  )}
                                </>
                              )}
                            </MountedMenuContent>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
        </AutomationGroupTooltipSurface>
        {hasVisibleChildren && (
          <div className="flex flex-col gap-0.5">
            {visibleSessions.map((session: Session, index) => {
              const nextSession = visibleSessions[index + 1];
              const nextHighlighted =
                nextSession != null &&
                (nextSession.id === activeSessionId ||
                  (selectedSessionIds?.has(nextSession.id) ?? false));
              const commonProps = {
                session,
                inboxMode,
                hideInboxActions,
                isActive: session.id === activeSessionId,
                isNavigationActive: session.id === navigationActiveSessionId,
                isRunning: runningSessionIds.has(session.id),
                isAttached: attachedSessionIds.has(session.id),
                hasAttentionNotification: notifications.has(session.id),
                isSelected: selectedSessionIds?.has(session.id) ?? false,
                onClick: handleChildSessionClick,
                onAction,
                onRename,
                onTogglePin,
                onMoveSession,
                projectOptions,
                matchIndices: matchMap?.get(session.id),
                sourceLabel: sourceLabelMap?.get(session.id),
                hideRemoteIcon,
              };

              return sessionVariant === 'list' ? (
                <SessionCard
                  key={sessionRowKey(session)}
                  {...commonProps}
                  insideAutomationGroup
                  variant="list"
                  isFirst={index === 0}
                  hideBottomDivider={nextHighlighted}
                />
              ) : (
                <SessionItem key={sessionRowKey(session)} {...commonProps} insideAutomationGroup />
              );
            })}
            {!showAll && childView.isOverflowing && (
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className={cn(
                  'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
                  'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
                  'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                {t('ccAgent.sidebar.showAllSessions', { count: childView.totalCount })}
              </button>
            )}
          </div>
        )}
      </div>
    );
  },
);
