import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { usePointerNavigationFocus } from './usePointerNavigationFocus';
import { LIVE_TASK_PRIORITY } from '@cindy/maker-shared/live-task-priority';
import { ResolvedProjectIcon } from './ResolvedProjectIcon';
import { SessionSnoozeAction, useSessionSnooze } from './SessionSnoozeAction';
import { SessionTaskMenu, isUnlandedCreationPreview } from './SessionTaskMenu';
import {
  getSessionArchivedActivityAt,
  getSessionInboxActivityAt,
  getSessionListActivityAt,
} from '@cindy/maker-shared/session-activity';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { TaskTagMenuSection, TaskTagEditor, TaskTagDots } from '@/features/task-tags/TaskTags';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useStableCallback } from '@/hooks/useStableCallback';
import type {
  DragEvent as ReactDragEvent,
  HTMLAttributes,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from 'react';
import { Archive, Check, ChevronRight, Crown, EllipsisVertical, MessageSquare, Play, Undo } from 'lucide-react';
import { withSidebarNavigation, type SidebarNavigationProps } from './sidebarNavigation';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';

import { cn } from '@/lib/utils';
import { themeDecorRowProps } from '@/themes/decorationHooks';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionPrRef } from '@/lib/gitContext.types';
import { isArchivedOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { makerChatStore } from '@/lib/makerChatStore';
import { SessionStatusIcon } from './SessionStatusIcon';
import { SessionRenameInput } from '../SessionRenameInput';
import { usePrActions, usePrRefsForSession } from '@/contexts/PrRefsContext';
import { SessionTooltip, type SessionTooltipMeta } from './SessionTooltip';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { toast } from '@/lib/toast';
import { isUnknownRunNowOutcome } from '@/features/scheduler/lib/runNowOutcome';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { createLogger } from '@/lib/logger';
import { buildSessionInfoPieces, PluginTaskPrLink, SessionInfoMeta } from './SessionInfoMeta';
import { useTaskInfoWorktree } from './sessionWorktreeInfo';
import { useSessionUnmerged } from './useSessionUnmerged';
import { useTaskInfoFields } from '../hooks/useTaskInfoFields';
import { highlightSegments } from '../lib/highlightSegments';
import { useScrollActiveRowIntoView } from '../lib/scrollIntoNearestView';
import { sessionRowKey } from './sessionRowKey';
import { SIDEBAR_LOCATED_ROW_CLASS } from './listRowStyle';
import { isAutomationGeneratedSession } from '../lib/scheduledSessionGrouping';
import {
  canHighlightSessionDisplayTitle,
  getSessionDisplayTitle,
  isEmptyDraftSession,
} from '../lib/sessionDisplayTitle';
import { useSessionBoundSchedules } from '@/features/scheduler/lib/scheduleSessionBinding';
import {
  findLatestSidebarIndexRunForSession,
  loadScheduleSidebarIndexRuns,
  type ScheduleSidebarIndexRun,
} from '@/features/scheduler/lib/scheduleSidebarIndexRuns';
import { useScheduleExists } from '@/features/scheduler/lib/schedulesStore';
import { ScheduleBindingBadge } from './ScheduleBindingBadge';
import { SessionOrdinalBadgeKbd, useSessionOrdinalBadge } from './sessionOrdinalBadges';
import { SessionProjectMoveSubmenu } from './SessionProjectMoveSubmenu';
import type { SessionMoveTarget } from './sessionMoveTarget';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { RemoteProjectIcon } from './RemoteProjectIcon';
import { resolveSidebarRowIdentity } from './sidebarRowIdentity';
import { SessionOriginMark } from './SessionOriginMark';
import { BotFollowMark, useSessionFollowers } from '@/features/bots/BotFollowMark';
import { SessionShareExportDialog } from './SessionShareExportDialog';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { canQueueOfflineSessionArchive } from '../lib/offlineSessionArchive';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';
import {
  getSidebarNewWindowShortcutKey,
  isSidebarNewWindowActivation,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { useOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import { Tip } from '@/components/ui/tooltip';
import { prefetchDirtyWorktreeForRemoval } from '@/lib/worktreeRemovalWarning';
import { useSessionAttentionKind, type AttentionKind } from '@/lib/sessionAttentionStore';
import { useSessionQueuedInput } from '@/hooks/useSessionQueuedInput';
import {
  mergeOrcaLeadAttentionKind,
  useOrcaLeadWorkerAttentionKind,
} from '../lib/orcaLeadWorkerAttention';
import { useSessionAttentionUrgency } from '../contexts/SessionAttentionUrgencyContext';
import { capturePreviewDeletion, remoteProjectsStore, useRemoteSessionScheduleInfo } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useRemoteLeadWorkerRunning } from '../lib/sessionLampAggregation';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import {
  isSessionAutoContinueWaiting,
  isSidebarRightStatusUnreadOrBusy,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
} from './sidebarRightStatus';
import { useWorktreeCreation } from '@/lib/worktreeCreationStore';
import { useSidebarIssueConfirm } from './useSidebarIssueConfirm';
import { AutomationSessionButton } from './AutomationSessionButton';
import { SidebarRightStatusIndicator } from './SidebarRightStatusIndicator';
import { useReminderViewed } from '@/lib/sessionReminderSeen';
import { useSessionRowHighlight } from './useSessionRowHighlight';
import {
  finishSessionDrag,
  isSplitGroupDragSource,
  needsDedicatedSplitGroupDragHandle,
  startSessionDrag,
} from '../splitGroupDnd';
import { shouldPrefetchSessionOnPointerDown } from './sessionSwitchPrefetch';
import { useCindyMakeActivity } from './useCindyMakeActivity';
import { CINDY_MAKE_SESSION_SOURCE } from '../../../../shared/cindyMakeSession';
import { isRestoredAwaitingQuestion, useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';

let _scheduleIndexPromise: Promise<ScheduleSidebarIndexRun[]> | null = null;
function loadScheduleSidebarIndexRunsCached(): Promise<ScheduleSidebarIndexRun[]> {
  if (!_scheduleIndexPromise) {
    _scheduleIndexPromise = loadScheduleSidebarIndexRuns().finally(() => {
      setTimeout(() => {
        _scheduleIndexPromise = null;
      }, 1000);
    });
  }
  return _scheduleIndexPromise;
}

const SESSION_ROW_INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="button"]';

export function isNestedSessionRowAction(target: EventTarget | null, row: Element): boolean {
  if (!(target instanceof Element)) return false;
  if (!row.contains(target)) return true;
  const interactive = target.closest(SESSION_ROW_INTERACTIVE_SELECTOR);
  return interactive !== null && interactive !== row;
}

const log = createLogger('SessionItem');

interface SidebarTitleMarqueeProps {
  children: ReactNode;
  className?: string;
  title: string;
}

export function SidebarTitleMarquee({ children, className, title }: SidebarTitleMarqueeProps) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const isHoveredRef = useRef(false);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  const stopMarquee = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    delete container.dataset.titleOverflowing;
    container.style.removeProperty('--sidebar-title-marquee-shift');
    container.style.removeProperty('--sidebar-title-marquee-duration');
  }, []);

  const startMarquee = useCallback(() => {
    const container = containerRef.current;
    const track = trackRef.current;
    if (!container || !track) return;

    delete container.dataset.titleOverflowing;
    container.style.removeProperty('--sidebar-title-marquee-shift');
    container.style.removeProperty('--sidebar-title-marquee-duration');
    if (track.scrollWidth <= container.clientWidth + 1) return;

    const viewportCount = Math.max(
      1,
      Math.ceil(track.scrollWidth / Math.max(container.clientWidth, 1)),
    );
    container.style.setProperty(
      '--sidebar-title-marquee-shift',
      `${container.clientWidth - track.scrollWidth}px`,
    );
    container.style.setProperty(
      '--sidebar-title-marquee-duration',
      `calc(var(--motion-sidebar-title-marquee-per-viewport) * ${viewportCount})`,
    );
    container.dataset.titleOverflowing = 'true';
  }, []);

  const resizeRafRef = useRef<number | null>(null);

  const stopObserving = useCallback(() => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
  }, []);

  const startObserving = useCallback(() => {
    stopObserving();
    const container = containerRef.current;
    const track = trackRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      if (!isHoveredRef.current) return;
      if (typeof requestAnimationFrame === 'undefined') {
        startMarquee();
        return;
      }
      if (resizeRafRef.current !== null) return;
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        if (isHoveredRef.current) startMarquee();
      });
    });
    observer.observe(container);
    if (track) observer.observe(track);
    resizeObserverRef.current = observer;
  }, [startMarquee, stopObserving]);

  useLayoutEffect(() => {
    if (isHoveredRef.current) startMarquee();
  }, [startMarquee, title]);

  useEffect(() => {
    const row = containerRef.current?.closest('[data-sidebar-session-row="true"], [data-sidebar-navigation-row="true"]');
    if (!(row instanceof HTMLElement)) return undefined;

    const onEnter = () => {
      isHoveredRef.current = true;
      startMarquee();
      startObserving();
    };
    const onLeave = () => {
      isHoveredRef.current = false;
      stopObserving();
      stopMarquee();
    };

    row.addEventListener('mouseenter', onEnter);
    row.addEventListener('mouseleave', onLeave);
    if (row.matches(':hover')) onEnter();
    return () => {
      row.removeEventListener('mouseenter', onEnter);
      row.removeEventListener('mouseleave', onLeave);
      onLeave();
    };
  }, [startMarquee, startObserving, stopMarquee, stopObserving]);

  useEffect(() => () => stopObserving(), [stopObserving]);

  return (
    <span
      ref={containerRef}
      className="sidebar-title-marquee min-w-0 max-w-full shrink overflow-hidden"
      title={title}
    >
      <span className={cn('sidebar-title-marquee__ellipsis', className)}>{children}</span>
      <span
        ref={trackRef}
        aria-hidden="true"
        className={cn('sidebar-title-marquee__track', className)}
      >
        {children}
      </span>
    </span>
  );
}

export interface SessionItemProps {
  inboxMode?: boolean;
  pinnedRow?: boolean;
  inboxRemoteRank?: number;
  inboxAttention?: AttentionKind;
  taskInfoMode?: Parameters<typeof useTaskInfoFields>[0];
  hideInboxActions?: boolean;
  allowInboxActions?: boolean;
  navigationOnly?: boolean;
  navigationActions?: readonly ReactElement[];
  registerPrInfo?: boolean;
  sharedTaskRole?: 'owned' | 'joined';
  scrollAnchorKey?: string;
  session: Session;
  isActive: boolean;
  isNavigationActive?: boolean;
  isRunning: boolean;
  isAttached?: boolean;
  hasAttentionNotification: boolean;
  isSelected?: boolean;
  onClick: SessionClickHandler;
  onAction: (
    sessionId: string,
    action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive',
    sharedTaskId?: string,
    session?: Session,
  ) => void;
  onRename: (sessionId: string, newTitle: string) => void;
  onTogglePin: (sessionId: string, currentlyPinned: boolean) => void;
  onMoveSession?: (sessionId: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  matchIndices?: readonly number[];
  sourceLabel?: string;
  hideRemoteIcon?: boolean;
  insideAutomationGroup?: boolean;
}

export interface SessionClickModifiers {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  button?: number;
  session?: Session;
}

export type SessionClickHandler = (id: string, modifiers?: SessionClickModifiers) => void;

export function hasSessionSelectionModifier(modifiers?: SessionClickModifiers): boolean {
  return modifiers?.shiftKey === true || modifiers?.metaKey === true || modifiers?.ctrlKey === true;
}

function SessionRowTooltipSurface({
  sessionId,
  prRefs,
  isAutomationSession,
  hoverText,
  meta,
  suppressContent,
  rowRef,
  children,
  ...rowProps
}: Omit<HTMLAttributes<HTMLDivElement>, 'onPointerOver' | 'onPointerLeave'> & {
  [key: `data-${string}`]: string | undefined;
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  isAutomationSession?: boolean;
  hoverText?: string | null;
  meta: SessionTooltipMeta;
  suppressContent: boolean;
  rowRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const [rowTooltipOpen, setRowTooltipOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = rowTooltipOpen;
  return (
    <SessionTooltip
      sessionId={sessionId}
      prRefs={prRefs}
      isAutomationSession={isAutomationSession}
      hoverText={hoverText}
      meta={meta}
      controlledOpen={rowTooltipOpen}
      suppressContent={suppressContent}
      onOpenChange={setRowTooltipOpen}
    >
      <div
        ref={rowRef}
        {...rowProps}
        onPointerOver={(event) => {
          if (!isNestedSessionRowAction(event.target, event.currentTarget) === openRef.current) return;
          setRowTooltipOpen(!isNestedSessionRowAction(event.target, event.currentTarget));
        }}
        onPointerLeave={() => setRowTooltipOpen(false)}
      >
        {children}
      </div>
    </SessionTooltip>
  );
}

export const SessionItem = withSidebarNavigation<SessionItemProps>(function SessionItem({
  navigate,
  inboxMode = false,
  pinnedRow = false,
  inboxRemoteRank,
  inboxAttention,
  taskInfoMode,
  hideInboxActions = false,
  allowInboxActions = false,
  session,
  isActive,
  isNavigationActive = isActive,
  isRunning,
  isAttached = false,
  hasAttentionNotification,
  isSelected = false,
  onClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions = [],
  matchIndices,
  sourceLabel,
  hideRemoteIcon = false,
  insideAutomationGroup = false,
  navigationOnly = false,
  navigationActions,
  registerPrInfo = true,
  sharedTaskRole,
  scrollAnchorKey,
}: SessionItemProps & SidebarNavigationProps) {
  const { t } = useTranslation();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const followers = useSessionFollowers(session);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const cindyMakePreparing = cindyMakeActivity === 'building' ? undefined : cindyMakeActivity;
  const prRefs = usePrRefsForSession(session.id);
  const { fields: taskInfoFields } = useTaskInfoFields(taskInfoMode);
  const remoteIconKind = session.deviceLinkDeviceId
    ? 'device-link'
    : session.remoteHostId
      ? 'ssh'
      : null;
  const remoteIconConnectionStatus = session.deviceLinkDeviceId
    ? (session.deviceLinkConnectionStatus ?? 'connected')
    : null;
  const rowIdentity = resolveSidebarRowIdentity({
    session,
    taskInfoFields,
    pinnedRow,
    inboxMode,
    sourceLabel,
    hideRemoteIcon,
    isAttached,
    remoteIconKind,
    remoteIconConnectionStatus,
  });
  const {
    projectDir: rowProjectDir,
    showLeftProjectIcon,
    showLeftDialogueIcon,
    showInlineProjectIcon,
    showInlineProjectName,
    showHarness,
    showAutomation,
    showTeammate,
    showRemoteIcon,
    showTaskOriginMark,
  } = rowIdentity;
  const visibleFollowers = showTeammate
    ? followers
    : followers.filter((bot) => bot.taskRelation === 'created' || bot.taskRelation === 'owned');
  const { registerPrConsumer } = usePrActions();
  const wantsPrInfo = registerPrInfo && taskInfoFields.includes('pr');
  const remoteDeviceId = session.deviceLinkDeviceId;
  useEffect(() => {
    if (!wantsPrInfo) return undefined;
    return registerPrConsumer(session.id, remoteDeviceId);
  }, [wantsPrInfo, remoteDeviceId, session.id, registerPrConsumer]);
  const ordinalBadge = useSessionOrdinalBadge(session.id);
  const ordinalBadgeLabel = navigationOnly ? null : ordinalBadge;
  const snoozeAction = useSessionSnooze(session);
  const canOpenTaskMenu = !navigationOnly || isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const isPinned = session.pinnedAt != null;
  const isEmpty = isEmptyDraftSession(session);
  const activityIso = !inboxMode
    ? getSessionListActivityAt(session)
    : session.status === 'archived'
      ? getSessionArchivedActivityAt(session)
      : getSessionInboxActivityAt(session);
  const infoPrRef = taskInfoFields.includes('pr') ? prRefs[0] : undefined;
  const infoWorktree = useTaskInfoWorktree(session, taskInfoFields.includes('worktree'));
  const ownAttentionKind = useSessionAttentionKind(session.id, session.deviceLinkDeviceId);
  const orcaWorkerAttentionKind = useOrcaLeadWorkerAttentionKind(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, orcaWorkerAttentionKind);
  const isUrgentFromContext = useSessionAttentionUrgency(session.id);
  const islandActivity = useAgentIslandActivity(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, session.deviceLinkDeviceId);
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(session.id, session.orcaRole === 'lead' ? session.deviceLinkDeviceId : undefined);
  const remoteSchedule = useRemoteSessionScheduleInfo(session.id, inboxMode ? session.deviceLinkDeviceId ?? null : undefined);
  const worktreeCreation = useWorktreeCreation(session.deviceLinkDeviceId ? undefined : session.id);
  const pendingIssueConfirm = useSidebarIssueConfirm(
    session.deviceLinkDeviceId || session.remoteHostId || navigationOnly ? undefined : session.id,
  );
  const rowHasAttentionNotification = session.deviceLinkDeviceId
    ? ownAttentionKind !== undefined ||
      orcaWorkerAttentionKind !== undefined ||
      remoteSchedule?.hasUnreadRun === true
    : hasAttentionNotification ||
      orcaWorkerAttentionKind !== undefined ||
      remoteSchedule?.hasUnreadRun === true;
  useRestoredAwaitingQuestions();
  const sessionActivity = projectSidebarSessionActivity({
    interruption: session,
    pendingIssueConfirm,
    restoredAwaitingQuestion: !session.deviceLinkDeviceId && isRestoredAwaitingQuestion(session.id),
    sessionId: session.id,
    title: session.title,
    recordStatus: session.status,
    liveActivity: resolvePluginPageListActivity(session, session.deviceLinkDeviceId ? remoteActivity : islandActivity),
    attentionKind: inboxAttention ?? (inboxRemoteRank === undefined ? attentionKind : inboxRemoteRank === LIVE_TASK_PRIORITY.waiting ? 'awaiting' : undefined),
    isUrgentFromContext:
      (inboxRemoteRank === undefined && isUrgentFromContext) ||
      remoteSchedule?.hasUnreadFailedRun === true ||
      worktreeCreation?.status === 'failed',
    isRunning: session.deviceLinkDeviceId
      ? remoteActivity?.phase === 'running' || remoteWorkerRunning || inboxRemoteRank === LIVE_TASK_PRIORITY.running
      : isRunning || cindyMakeActivity != null || worktreeCreation?.status === 'creating',
    hasAttentionNotification: inboxRemoteRank === undefined
      ? rowHasAttentionNotification
      : inboxRemoteRank === LIVE_TASK_PRIORITY.waiting || inboxRemoteRank === LIVE_TASK_PRIORITY.unread,
  });
  const leftIconRunning = sessionActivity.currentTurnActive === true;
  const leftIdentityIconKind = showLeftProjectIcon && rowProjectDir
    ? 'project' as const
    : showLeftDialogueIcon
      ? 'dialogue' as const
      : undefined;
  const leftIdentityIcon = showLeftProjectIcon && rowProjectDir ? (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center',
        !isActive && !leftIconRunning && 'opacity-90 saturate-[0.88] group-hover:opacity-100 group-hover:saturate-100',
      )}
    >
      <ResolvedProjectIcon
        directory={rowProjectDir}
        remoteHostId={session.remoteHostId}
        deviceId={session.deviceLinkDeviceId}
        name={sourceLabel}
        size={16}
      />
    </span>
  ) : showLeftDialogueIcon ? (
    <MessageSquare size={14} strokeWidth={1.75} aria-hidden className="shrink-0" />
  ) : undefined;
  const hasQueuedInput = useSessionQueuedInput(session.id);
  const rightStatusKind = resolveSessionRowRightStatus(
    sessionActivity,
    hasQueuedInput,
    isSessionAutoContinueWaiting(session),
  );
  const showRightStatus = rightStatusKind !== 'time';
  const emphasizeTitle = isSidebarRightStatusUnreadOrBusy(rightStatusKind);
  useReminderViewed(session, rightStatusKind, isActive);
  const highlightProps = useSessionRowHighlight(
    sessionRowKey(session),
    rightStatusKind,
    isActive || isSelected,
    [session],
  );
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const renderTagMenu = (shortcut: string | undefined) => (
    <TaskTagMenuSection
      session={session}
      shortcut={shortcut}
      onMore={() => {
        setTagEditorOpen(true);
        closeMenu();
      }}
    />
  );
  const remoteWritesBlocked = isSharedTaskPeer(session.deviceLinkDeviceId ?? '') || isRemoteSessionWriteBlocked(session);
  const previewOnly = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => isUnlandedCreationPreview(session),
  );
  const isAutomationGenerated = isAutomationGeneratedSession(session);
  const boundSchedules = useSessionBoundSchedules(session.id, session.deviceLinkDeviceId);
  const hasAutomationMeta = showAutomation && (boundSchedules.length > 0 || isAutomationGenerated);
  const shouldResolveSchedule = isAutomationGenerated && !insideAutomationGroup;
  const [resolvedScheduleId, setResolvedScheduleId] = useState<string | null | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!shouldResolveSchedule) return;
    let cancelled = false;
    loadScheduleSidebarIndexRunsCached()
      .then((runs) => {
        if (cancelled) return;
        const hit = findLatestSidebarIndexRunForSession(runs, session.id);
        setResolvedScheduleId(hit?.scheduleId ?? null);
      })
      .catch(() => {
        if (!cancelled) setResolvedScheduleId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, shouldResolveSchedule]);
  const scheduleStillExists = useScheduleExists(resolvedScheduleId);
  const effectiveScheduleId = scheduleStillExists ? resolvedScheduleId : null;
  const handleAutomationRunClick = useStableCallback(async () => {
    if (!effectiveScheduleId) {
      toast.warning(t('scheduler.toast.runFailed', { error: 'schedule not found' }));
      return;
    }
    try {
      await window.electronAPI.maker.schedule.runNow(effectiveScheduleId);
    } catch (e) {
      if (isUnknownRunNowOutcome(e)) {
        toast.info(t('scheduler.toast.runOutcomeUnknown'));
      } else {
        toast.error(
          t('scheduler.toast.runFailed', {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    }
  });
  const displayTitle = getSessionDisplayTitle(
    session,
    t(
      session.source === CINDY_MAKE_SESSION_SOURCE
        ? 'cindyMake.code.taskName'
        : 'ccAgent.common.unnamedSession',
    ),
    t,
  );
  const canHighlightDisplayTitle = canHighlightSessionDisplayTitle(session, t);
  const titleContent =
    matchIndices && matchIndices.length > 0 && canHighlightDisplayTitle
      ? highlightSegments(session.title, matchIndices, {
          highlightClassName: cn(
            'bg-transparent font-semibold',
            isActive
              ? 'text-[var(--sidebar-item-active-foreground)]'
              : 'text-[var(--msg-assistant-text)]',
          ),
        })
      : displayTitle;
  const isArchived = session.status === 'archived' || (inboxMode && isHandledCompletedTask(session));
  const inboxActionsEnabled = inboxMode && (!navigationOnly || allowInboxActions);
  const offlineInboxIntent = useOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
  const canOfflineInboxQueue =
    inboxActionsEnabled &&
    Boolean(session.deviceLinkDeviceId) &&
    !isSharedTaskPeer(session.deviceLinkDeviceId ?? '') &&
    isRemoteSessionWriteBlocked(session);
  const canQueueOfflineArchive = (!navigationOnly || inboxActionsEnabled) && canQueueOfflineSessionArchive(session);
  const pendingOfflineArchive = isArchived && canQueueOfflineArchive && isOfflineArchiveIntent(offlineInboxIntent);
  const canQuickArchive =
    !navigationOnly && !isArchived && !isEmpty && !previewOnly && (!remoteWritesBlocked || canQueueOfflineArchive);
  const canInboxComplete =
    inboxActionsEnabled && !isArchived && !isEmpty && !previewOnly && (!remoteWritesBlocked || canOfflineInboxQueue);

  const [menuState, setMenuState] = useState<{
    pos: { x: number; y: number } | null;
    mounted: boolean;
  }>({ pos: null, mounted: false });
  const menuPos = menuState.pos;
  const openMenuAt = useStableCallback((pos: { x: number; y: number }) => {
    setMenuState({ pos, mounted: true });
  });
  const closeMenu = useStableCallback(() => {
    setMenuState((prev) => (prev.pos === null ? prev : { pos: null, mounted: prev.mounted }));
  });

  const [archivePending, setArchivePending] = useState(false);
  const confirmPillRef = useRef<HTMLButtonElement>(null);

  const prefetchRemovalPreflight = useStableCallback(() => {
    if (remoteWritesBlocked) return;
    prefetchDirtyWorktreeForRemoval(session.id, session.deviceLinkDeviceId);
  });

  const rowRef = useRef<HTMLDivElement>(null);
  const unmerged = useSessionUnmerged(session, rowRef, {
    enabled: taskInfoFields.includes('unmerged'),
    hasPrRef: prRefs.length > 0,
    isRunning: sessionActivity.currentTurnActive === true,
  });
  const infoPieces = buildSessionInfoPieces(
    session,
    taskInfoFields,
    activityIso,
    t,
    infoPrRef != null,
    infoWorktree != null,
    unmerged != null,
  );
  const { onClick: trackPointerNavigation, cancel: cancelPointerNavigation } =
    usePointerNavigationFocus(rowRef, isNavigationActive);
  const dragStartTargetRef = useRef<Element | null>(null);

  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(displayTitle);
  const committedRef = useRef(false);

  const commitTitle = useStableCallback((raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setIsEditing(false);
      if (trimmed && trimmed !== displayTitle) {
        if (previewOnly) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
          return;
        }
        onRename(session.id, trimmed);
      }
    });

  const handleClick = useStableCallback((e: ReactMouseEvent<HTMLDivElement>) => {
      if (isEditing) return;
      trackPointerNavigation(e);
      onClick(session.id, {
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        button: e.button,
        session,
      });
    });

  const handleAuxClick = useStableCallback((e: ReactMouseEvent<HTMLDivElement>) => {
      if (isEditing || e.button !== 1 || isNestedSessionRowAction(e.target, e.currentTarget)) return;
      e.preventDefault();
      e.stopPropagation();
      onClick(session.id, {
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        button: e.button,
        session,
      });
    });

  const handleDoubleClick = useStableCallback((e: React.MouseEvent) => {
      if (isEditing || navigationOnly || e.shiftKey || isSidebarNewWindowActivation(e)) return;
      e.stopPropagation();
      e.preventDefault();
      if (remoteWritesBlocked || previewOnly) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      setEditValue(displayTitle);
      committedRef.current = false;
      setIsEditing(true);
    });

  const [dragContainerState, setDragContainerState] = useState({
    inSortableContainer: true,
    sortableDragBlocked: true,
    nativeSortable: false,
  });
  useEffect(() => {
    const row = rowRef.current;
    const next = {
      inSortableContainer: Boolean(row?.closest('[data-sortable-id]')),
      sortableDragBlocked: Boolean(row?.closest('[data-no-drag]')),
      nativeSortable: Boolean(row?.closest('[data-sortable-native-dnd]')),
    };
    if (!needsDedicatedSplitGroupDragHandle(next)) return;
    setDragContainerState((prev) =>
      needsDedicatedSplitGroupDragHandle(prev) === needsDedicatedSplitGroupDragHandle(next) &&
      (prev.nativeSortable || !needsDedicatedSplitGroupDragHandle(prev)) ===
        (next.nativeSortable || !needsDedicatedSplitGroupDragHandle(next))
        ? prev
        : next,
    );
  }, []);
  const needsSplitDragHandle = needsDedicatedSplitGroupDragHandle(dragContainerState);
  const splitDragEnabled = !navigationOnly && isSplitGroupDragSource({
    editing: isEditing,
    orcaRole: session.orcaRole,
    ...dragContainerState,
    hasDedicatedHandle: true,
  });
  const splitDragHandleActive = splitDragEnabled && needsSplitDragHandle;

  const handleDragStart = useStableCallback((event: ReactDragEvent<HTMLDivElement>) => {
      startSessionDrag(event, {
        sessionId: session.id,
        deviceId: session.deviceLinkDeviceId,
        label: displayTitle,
        enabled: splitDragEnabled,
        needsDedicatedHandle: needsSplitDragHandle,
        dragStartTarget: dragStartTargetRef.current,
      });
      dragStartTargetRef.current = null;
    });

  useScrollActiveRowIntoView(rowRef, isActive, { navigationOnly, inboxMode });

  useEffect(() => {
    if (!archivePending) return;
    const dismiss = () => {
      setArchivePending(false);
    };
    const timer = setTimeout(dismiss, 4000);
    const onDocMouseDown = (e: MouseEvent) => {
      const pill = confirmPillRef.current;
      if (pill && e.target instanceof Node && pill.contains(e.target)) return;
      dismiss();
    };
    document.addEventListener('mousedown', onDocMouseDown, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', onDocMouseDown, true);
    };
  }, [archivePending]);

  useEffect(() => {
    if (isEditing) setArchivePending(false);
  }, [isEditing]);

  const handleRenameSelect = useStableCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    setEditValue(displayTitle);
    committedRef.current = false;
    setIsEditing(true);
  });

  const handleArchiveSelect = useStableCallback(() => {
    if (previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    if (remoteWritesBlocked && !canQueueOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'archive');
  });

  const handleUnarchiveSelect = useStableCallback(() => {
    if (isArchivedOrcaWorkerSession(session) || previewOnly) return;
    if (remoteWritesBlocked && !pendingOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'unarchive');
  });

  const handleDeleteSelect = useStableCallback(() => {
    if (remoteWritesBlocked && capturePreviewDeletion(session)?.kind !== 'discard') {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    if (remoteProjectsStore.getCreationPreview(session.id)) onAction(session.id, 'delete', undefined, session);
    else onAction(session.id, 'delete');
  });

  const handlePinSelect = useStableCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onTogglePin(session.id, isPinned);
  });

  const handleMoveToProjectSelect = useStableCallback((workingDir: string) => {
    onMoveSession?.(session.id, { kind: 'project', workingDir });
  });

  const handleMoveToProjectBrowse = useStableCallback(() => {
    onMoveSession?.(session.id, { kind: 'browseProject' });
  });
  const handleMoveToNewProject = useStableCallback(() => {
    onMoveSession?.(session.id, { kind: 'newProject' });
  });

  const handleMoveToDialogue = useStableCallback(() => {
    onMoveSession?.(session.id, { kind: 'dialogue' });
  });

  const [shareExportOpen, setShareExportOpen] = useState(false);
  const handleExportShareSelect = useStableCallback(() => {
    setShareExportOpen(true);
  });

  const handleOpenInNewWindowSelect = useStableCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void window.electronAPI.maker.openSessionInNewWindow(session.id, session.deviceLinkDeviceId);
  });

  const handleCopyDeepLinkSelect = useStableCallback(async () => {
    const link = buildSessionDeepLink(session.id, { deviceId: session.deviceLinkDeviceId });
    try {
      await navigator.clipboard.writeText(link);
      toast.success(t('ccAgent.sidebar.deepLink.copied'));
    } catch (err) {
      log.warn('clipboard write failed', err);
      toast.warning(t('ccAgent.sidebar.deepLink.copyFailed'));
    }
  });

  const renderCopySessionIdSubmenu = (copyShortcut: string | undefined) => (
    <DropdownMenuItem onSelect={() => void handleCopyDeepLinkSelect()} className={MENU_ITEM_CLASS}>
      {t('ccAgent.sidebar.sessionMenu.copySessionLink')}
      {copyShortcut ? <DropdownMenuShortcut aria-hidden>{copyShortcut}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  );
  const canMoveToProject =
    Boolean(onMoveSession) &&
    !isEmpty &&
    !session.remoteHostId &&
    !session.deviceLinkDeviceId &&
    session.status !== 'archived';

  const canExportShare =
    !isEmpty &&
    !session.remoteHostId &&
    session.orcaRole !== 'worker' &&
    !session.deviceLinkDeviceId;

  const exportShareMenuItem = canExportShare && menuPos !== null ? (
    <DropdownMenuItem onSelect={handleExportShareSelect} className={MENU_ITEM_CLASS}>
      {t('ccAgent.sidebar.sessionMenu.exportShare')}
    </DropdownMenuItem>
  ) : null;

  const moveToProjectSubmenu = canMoveToProject && menuPos !== null ? (
    <SessionProjectMoveSubmenu
      projectOptions={projectOptions}
      currentSession={session}
      isDialogue={session.workspaceKind === 'dialogue'}
      onSelectProject={handleMoveToProjectSelect}
      onBrowseProject={handleMoveToProjectBrowse}
      onNewProject={handleMoveToNewProject}
      onMoveToDialogue={handleMoveToDialogue}
    />
  ) : null;

  const canSnooze = inboxActionsEnabled && !hideInboxActions && !isArchived && !previewOnly && (!remoteWritesBlocked || canOfflineInboxQueue) && !!snoozeAction;
  const showUnarchiveAction = isArchived && !isArchivedOrcaWorkerSession(session) && !previewOnly && (!remoteWritesBlocked || pendingOfflineArchive);
  const showCompleteAction = canInboxComplete && inboxMode && !hideInboxActions;
  const showArchiveAction = canQuickArchive && !inboxMode;
  const showSessionActions =
    (!navigationOnly || inboxActionsEnabled) &&
    (!inboxMode || canSnooze || showUnarchiveAction || showCompleteAction);
  const hasHoverActions = Boolean(navigationActions?.length) || showSessionActions;
  const actionsOpen = menuPos !== null || snoozeOpen;
  const showAutomationRunAction =
    !inboxMode &&
    isAutomationGenerated &&
    !insideAutomationGroup &&
    !isArchived &&
    !isEmpty &&
    !remoteWritesBlocked &&
    Boolean(effectiveScheduleId);
  const sessionActionButtons = (
    <>
      {showAutomationRunAction && (
        <SessionAction
          label={t('ccAgent.sidebar.automationGroup.menu.runNow')}
          onClick={() => void handleAutomationRunClick()}
          isActive={isActive}
        >
          <Play size={14} strokeWidth={2} />
        </SessionAction>
      )}
      {inboxMode ? (
        canSnooze && (
          <SessionSnoozeAction
            action={snoozeAction}
            session={session}
            isActive={isActive}
            onOpenChange={setSnoozeOpen}
          />
        )
      ) : (
        <SessionAction
          label={t('ccAgent.sidebar.sessionMenu.moreActions')}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            prefetchRemovalPreflight();
            openMenuAt({ x: rect.left, y: rect.bottom + 2 });
          }}
          isActive={isActive}
        >
          <EllipsisVertical size={14} strokeWidth={2} />
        </SessionAction>
      )}
      {showUnarchiveAction ? (
        <SessionAction
          label={t(inboxMode && session.status === 'active' ? 'ccAgent.sidebar.inbox.restore' : 'ccAgent.sidebar.sessionMenu.unarchive')}
          onClick={() => handleUnarchiveSelect()}
          isActive={isActive}
        >
          <Undo size={14} strokeWidth={2} />
        </SessionAction>
      ) : showCompleteAction ? (
        <SessionAction
          inboxComplete
          label={t('ccAgent.sidebar.inbox.complete')}
          onClick={() => {
            if (!canOfflineInboxQueue) prefetchRemovalPreflight();
            onAction(session.id, 'complete');
          }}
          isActive={isActive}
        >
          <Check size={14} strokeWidth={2} />
        </SessionAction>
      ) : showArchiveAction ? (
        <SessionAction
          label={t('ccAgent.sidebar.sessionMenu.archived')}
          onClick={() => {
            prefetchRemovalPreflight();
            setArchivePending(true);
          }}
          isActive={isActive}
        >
          <Archive size={14} strokeWidth={2} />
        </SessionAction>
      ) : null}
    </>
  );

  const showAutomationTooltip = isAutomationGenerated && !insideAutomationGroup;
  const tooltipMeta = {
    session,
    sourceLabel,
    hasAutomation: boundSchedules.length > 0 || isAutomationGenerated,
    followerNames: followers.length > 0 ? followers.map((bot) => bot.name) : undefined,
    unmerged,
  };

  return (
    <SessionRowTooltipSurface
      sessionId={session.id}
      prRefs={prRefs}
      isAutomationSession={showAutomationTooltip}
      hoverText={
        session.source === 'plugin-page'
          ? session.pluginPageHoverText
          : pendingOfflineArchive && !inboxMode
            ? t('ccAgent.sidebar.inbox.pendingArchiveSync')
            : undefined
      }
      meta={tooltipMeta}
      suppressContent={menuPos !== null}
      rowRef={rowRef}
      data-session-id={session.id}
      data-sidebar-session-key={navigationOnly ? undefined : sessionRowKey(session)}
      data-sidebar-session-row={navigationOnly ? undefined : 'true'}
      data-scroll-key={scrollAnchorKey ?? (navigationOnly ? undefined : `t:${session.id}`)}
      data-sidebar-navigation-row={navigationOnly ? 'true' : undefined}
      data-split-group-drag-source={splitDragEnabled ? 'true' : undefined}
      draggable={splitDragEnabled && (dragContainerState.nativeSortable || !needsSplitDragHandle)}
      role="button"
      tabIndex={0}
      onPointerDownCapture={(event) => {
        dragStartTargetRef.current = event.target instanceof Element ? event.target : null;
      }}
      onPointerUpCapture={() => {
        dragStartTargetRef.current = null;
      }}
      onPointerCancelCapture={() => {
        dragStartTargetRef.current = null;
      }}
      onDragStart={handleDragStart}
      onDragEnd={(event) => {
        dragStartTargetRef.current = null;
        finishSessionDrag(event, session.id, session.deviceLinkDeviceId);
      }}
      onPointerDown={(e) => {
        if (!navigationOnly && shouldPrefetchSessionOnPointerDown(e, { isActive, isEditing })) {
          makerChatStore.ensureInitialMessages(session.id);
        }
      }}
      onMouseDown={(e) => {
        if (!isEditing && !isNestedSessionRowAction(e.target, e.currentTarget)) {
          preventMiddleClickAutoscroll(e);
        }
      }}
      onClick={handleClick}
      onBlur={cancelPointerNavigation}
      onAuxClick={handleAuxClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (!isEditing && (e.key === 'Enter' || e.key === ' ')) {
          cancelPointerNavigation();
          e.preventDefault();
          onClick(session.id, {
            shiftKey: e.shiftKey,
            metaKey: e.metaKey,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            session,
          });
        }
      }}
      onContextMenu={(e) => {
        if (isEditing) {
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!canOpenTaskMenu) return;
        if (!navigationOnly) prefetchRemovalPreflight();
        openMenuAt({ x: e.clientX, y: e.clientY });
      }}
      className={cn(
        'session-row-tint group relative flex h-8 w-full items-center rounded-full',
        !isEditing && hasAutomationMeta ? 'gap-1.5' : 'gap-2.5',
        'select-none',
        showInlineProjectIcon && infoPrRef
          ? 'pl-[clamp(3px,calc(100%_-_117px),12px)] pr-[clamp(2px,calc(100%_-_118px),8px)]'
          : 'pl-3 pr-2',
        'text-left text-sm font-medium',
        !isEditing && 'cursor-pointer',
        isActive
          ? 'bg-sidebar-item-active [--task-tag-ring-bg:hsl(var(--sidebar-item-active))] text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]'
          : isSelected
            ? 'bg-[var(--chat-input-chip-bg)] [--task-tag-ring-bg:var(--chat-input-chip-bg)] text-foreground'
            : cn(
                'text-foreground hover:bg-sidebar-item-hover',
                menuPos !== null && 'bg-sidebar-item-hover',
              ),
        isSelected && 'ring-1 ring-inset ring-[var(--focus-ring-soft)]',
        SIDEBAR_LOCATED_ROW_CLASS,
      )}
      aria-current={isActive ? 'page' : undefined}
      aria-pressed={isSelected || undefined}
      {...themeDecorRowProps(isActive)}
      {...highlightProps}
    >
      <span className="flex w-4 shrink-0 items-center justify-center empty:hidden">
        <SessionStatusIcon
          hasSeparateStatusIndicator={showRightStatus}
          hideHarness={!showHarness}
          hideArchivedIcon={inboxMode}
          identityIcon={leftIdentityIcon}
          identityIconKind={leftIdentityIconKind}
          session={session}
          isRunning={leftIconRunning}
          isAttached={isAttached}
          hasAttentionNotification={rowHasAttentionNotification}
          isActive={isActive}
          showAttentionDot={false}
        />
      </span>
      {sharedTaskRole === 'owned' ? (
        <span
          className="flex w-3 shrink-0 items-center justify-center"
          data-testid={`shared-task-role-slot-owned-${session.id}`}
        >
          <Crown
            size={12}
            strokeWidth={1.8}
            className="text-[var(--warning-fg)]"
            aria-label={t('sharedTask.roleHost')}
          />
        </span>
      ) : null}

      {isEditing ? (
        <SessionRenameInput
          sessionId={session.id}
          value={editValue}
          onValueChange={setEditValue}
          onCommit={commitTitle}
          onCancel={() => {
            committedRef.current = true;
            setIsEditing(false);
          }}
          containerClassName="min-w-0 flex-1"
          inputClassName="h-6 text-sm font-medium text-foreground"
          activeForeground={isActive}
        />
      ) : (
        <span
          data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
          data-no-drag={splitDragHandleActive ? 'true' : undefined}
          draggable={splitDragHandleActive}
          className={cn(
            'min-w-0 flex flex-1 items-center overflow-x-clip',
            showInlineProjectIcon && infoPrRef
              ? 'gap-x-[clamp(1px,calc(25%_-_5px),6px)]'
              : 'gap-1.5',
          )}
        >
          {!hasAutomationMeta ? null : boundSchedules.length > 0 ? (
            <ScheduleBindingBadge
              schedules={boundSchedules}
              deviceLinkDeviceId={session.deviceLinkDeviceId}
              activeForeground={isActive}
            />
          ) : isAutomationGenerated ? (
            <AutomationSessionButton
              sessionId={session.id}
              deviceLinkDeviceId={session.deviceLinkDeviceId}
              size={10}
              activeForeground={isActive}
            />
          ) : null}
          <SidebarTitleMarquee
            title={displayTitle}
            className={cn(
              isActive ? 'text-sidebar-item-active-foreground' : 'text-foreground',
              emphasizeTitle && 'font-semibold',
            )}
          >
            {titleContent}
          </SidebarTitleMarquee>
          <TaskTagDots tags={session.tags} />
          {visibleFollowers.length > 0 && <BotFollowMark followers={visibleFollowers} />}
          {showTaskOriginMark && (
            <SessionOriginMark
              session={session}
              isActive={isActive}
              suppressTaskOrigin={visibleFollowers.length > 0 && Boolean(session.createdBySession?.botId)}
            />
          )}
          {showRemoteIcon && remoteIconKind && (
            <RemoteProjectIcon
              kind={remoteIconKind}
              deviceId={session.deviceLinkDeviceId}
              deviceInfo={{ fallbackName: session.deviceLinkDeviceName }}
              size={12}
              strokeWidth={1.8}
              connectionStatus={remoteIconConnectionStatus}
              className={cn(
                isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
              )}
            />
          )}
          {showInlineProjectIcon || showInlineProjectName ? (
            <span
              title={sourceLabel}
              data-project-source
              className={cn(
                'inline-flex min-w-0 items-center gap-1 text-xs font-normal',
                showInlineProjectIcon && 'min-w-[14px]',
                isActive
                  ? 'text-sidebar-item-active-foreground/70'
                  : 'text-[var(--cmd-palette-item-meta)]',
              )}
            >
              {showInlineProjectIcon && rowProjectDir && (
                <ResolvedProjectIcon
                  directory={rowProjectDir}
                  remoteHostId={session.remoteHostId}
                  deviceId={session.deviceLinkDeviceId}
                  name={sourceLabel}
                  size={14}
                />
              )}
              {showInlineProjectName && sourceLabel && <span className="truncate">{sourceLabel}</span>}
            </span>
          ) : null}
        </span>
      )}

      {!isEditing && (
        <div className="group/slot relative ml-auto flex h-6 shrink-0 items-center justify-end">
          {wantsPrInfo && !infoPrRef && !remoteDeviceId && !showRightStatus && !archivePending && ordinalBadgeLabel == null && (
            <PluginTaskPrLink
              sessionId={session.id}
              isActive={isActive}
              className="mr-1"
              separator={infoPieces.length ? 'text' : undefined}
            />
          )}
          <div className="grid h-6 grid-cols-[max-content] items-center justify-items-end">
            <div
              className={cn(
                'col-start-1 row-start-1 flex items-center gap-1',
                'transition-opacity duration-[120ms]',
                hasHoverActions && !archivePending &&
                  'group-hover:opacity-0 group-hover:w-0 group-hover:overflow-hidden group-focus-within/slot:opacity-0 group-focus-within/slot:w-0 group-focus-within/slot:overflow-hidden',
                hasHoverActions && actionsOpen && 'opacity-0 w-0 overflow-hidden',
                archivePending && 'opacity-0 w-0 overflow-hidden',
                ordinalBadgeLabel != null && 'opacity-0 w-0 overflow-hidden',
              )}
            >
              {cindyMakePreparing && rightStatusKind === 'running' ? (
                <span
                  className={cn(
                    'max-w-[9rem] truncate text-xs font-normal',
                    isActive
                      ? 'text-sidebar-item-active-foreground/80'
                      : 'text-[var(--cmd-palette-item-meta)]',
                  )}
                >
                  {t('cindyMake.code.phases.' + cindyMakePreparing)}
                </span>
              ) : showRightStatus ? (
                <SidebarRightStatusIndicator kind={rightStatusKind} isActive={isActive} showLabel />
              ) : (
                <SessionInfoMeta
                  pieces={infoPieces}
                  prRef={infoPrRef}
                  worktree={infoWorktree ?? undefined}
                  isActive={isActive}
                />
              )}
            </div>

            {canQuickArchive && archivePending && (
              <span
                aria-hidden
                className="invisible col-start-1 row-start-1 inline-block h-6 w-14"
              />
            )}
            {ordinalBadgeLabel != null && (
              <span aria-hidden className="invisible col-start-1 row-start-1 inline-flex">
                <SessionOrdinalBadgeKbd label={ordinalBadgeLabel} />
              </span>
            )}
            {canQuickArchive && archivePending && (
              <Button
                variant="secondary"
                tone="danger-surface"
                size="xs"
                compact
                ref={confirmPillRef}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setArchivePending(false);
                  onAction(session.id, 'archive-now');
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                className="absolute right-0 top-0 w-14"
                aria-label={t('ccAgent.sidebar.sessionMenu.archived')}
              >
                {t('ccAgent.sidebar.sessionMenu.archived')}
              </Button>
            )}
            {hasHoverActions && !archivePending && (
              <>
                <div
                  aria-hidden
                  className={cn(
                    'invisible col-start-1 row-start-1 h-6 items-center gap-0.5',
                    actionsOpen
                      ? 'flex'
                      : 'hidden group-hover:flex group-focus-within/slot:flex',
                  )}
                >
                  {navigationActions?.map(action => <span key={action.key} className="size-5 shrink-0" />)}
                  {showSessionActions ? (
                    <>
                      {showAutomationRunAction ? <span className="size-5 shrink-0" /> : null}
                      {(!inboxMode || canSnooze) && <span className="size-5 shrink-0" />}
                      {showUnarchiveAction || showCompleteAction || showArchiveAction ? (
                        <span className="size-5 shrink-0" />
                      ) : null}
                    </>
                  ) : null}
                </div>
                <div
                  className={cn(
                    'absolute right-0 top-0 flex h-6 items-center gap-0.5',
                    actionsOpen
                      ? 'opacity-100'
                      : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100',
                  )}
                >
                  {navigationActions}
                  {showSessionActions ? sessionActionButtons : null}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {!isEditing && ordinalBadgeLabel != null && (
        <span
          className={cn(
            'pointer-events-none absolute inset-y-0 right-2 z-page-float flex items-center',
            isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
          )}
        >
          <SessionOrdinalBadgeKbd label={ordinalBadgeLabel} />
        </span>
      )}

      {canOpenTaskMenu && !isEditing && menuState.mounted && (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) closeMenu();
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              style={{
                position: 'fixed',
                left: menuPos?.x ?? 0,
                top: menuPos?.y ?? 0,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <SessionTaskMenu key={`${session.deviceLinkDeviceId ?? ''}:${session.id}`}
            snoozeAction={inboxMode && !hideInboxActions && !navigationOnly ? snoozeAction : undefined}
            allowSnoozeWhenWriteBlocked={canOfflineInboxQueue && !hideInboxActions}
            allowUnarchiveWhenWriteBlocked={pendingOfflineArchive}
            allowArchiveWhenWriteBlocked={canQueueOfflineArchive}
            allowDeleteWhenWriteBlocked={menuPos !== null && capturePreviewDeletion(session)?.kind === 'discard'}
            session={session} open={menuPos !== null} sideOffset={2} writeBlocked={remoteWritesBlocked}
            returnFocus={() => rowRef.current?.focus()}
            restoreFocusOnEscape
            onRename={handleRenameSelect} onPin={handlePinSelect}
            onArchive={handleArchiveSelect} onUnarchive={handleUnarchiveSelect} onDelete={handleDeleteSelect}
            onOpenInNewWindow={handleOpenInNewWindowSelect}
            openInNewWindowShortcut={t(getSidebarNewWindowShortcutKey())}
            showActiveTaskShortcuts={isActive}
            archiveShortcutEnabled={!inboxMode}
            hasUnreadOrBusyState={emphasizeTitle}
            move={moveToProjectSubmenu} tags={renderTagMenu} copy={renderCopySessionIdSubmenu} exportShare={exportShareMenuItem}
          />
        </DropdownMenu>
      )}

      {tagEditorOpen && !previewOnly && <TaskTagEditor session={session} onClose={() => setTagEditorOpen(false)} />}
      {shareExportOpen && (
        <SessionShareExportDialog
          open={shareExportOpen}
          sessionId={session.id}
          onOpenChange={setShareExportOpen}
        />
      )}
    </SessionRowTooltipSurface>
  );
});

export function SessionAction({
  inboxComplete,
  label,
  onClick,
  isActive,
  children,
}: {
  inboxComplete?: boolean;
  label: string;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  isActive: boolean;
  children: ReactNode;
}) {
  return (
    <Tip text={label}>
      <Button
        variant="secondary"
        tone="quiet"
        data-inbox-complete={inboxComplete}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={cn(
          'shrink-0 size-5 p-0 flex items-center justify-center',
          'focus:outline-none',
          isActive
            ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
            : 'text-sidebar-action-icon enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))] hover:text-foreground',
        )}
      >
        {children}
      </Button>
    </Tip>
  );
}
import { isSharedTaskPeer } from '@cindy/device-link';
