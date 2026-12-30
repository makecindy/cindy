import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { usePointerNavigationFocus } from './usePointerNavigationFocus';
import { LIVE_TASK_PRIORITY } from '@cindy/maker-shared/live-task-priority';
import { ResolvedProjectIcon } from './ResolvedProjectIcon';
import { SessionSnoozeAction, useSessionSnooze, type SnoozeAction } from './SessionSnoozeAction';
import { SessionTaskMenu, isUnlandedCreationPreview } from './SessionTaskMenu';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  getSessionArchivedActivityAt,
  getSessionInboxActivityAt,
  getSessionListActivityAt,
} from '@cindy/maker-shared/session-activity';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { TaskTagMenuSection, TaskTagEditor, TaskTagDots } from '@/features/task-tags/TaskTags';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  DragEvent as ReactDragEvent,
  HTMLAttributes,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from 'react';
import { Archive, Check, ChevronRight, Crown, EllipsisVertical, MessageSquare, Undo } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { withSidebarNavigation, type SidebarNavigationProps } from './sidebarNavigation';

import { cn } from '@/lib/utils';
import { themeDecorRowProps } from '@/themes/decorationHooks';
import { SessionStatusIcon } from './SessionStatusIcon';
import { ScheduleBindingBadge } from './ScheduleBindingBadge';
import { AutomationSessionButton } from './AutomationSessionButton';
import { SessionOrdinalBadgeKbd, useSessionOrdinalBadge } from './sessionOrdinalBadges';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { makerChatStore } from '@/lib/makerChatStore';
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
import { buildSessionDeepLink } from '@/lib/deepLink';
import { createLogger } from '@/lib/logger';
import type { Session } from '@/lib/ccAgent.types';
import { isArchivedOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { usePrActions, usePrRefsForSession } from '@/contexts/PrRefsContext';
import { buildSessionInfoPieces, PluginTaskPrLink, SessionInfoMeta, type SessionInfoPiece } from './SessionInfoMeta';
import { useTaskInfoWorktree, type SessionWorktreeInfo } from './sessionWorktreeInfo';
import { useSessionUnmerged } from './useSessionUnmerged';
import { useWorktreeCreation } from '@/lib/worktreeCreationStore';
import type { SessionPrRef } from '@/lib/gitContext.types';
import { useTaskInfoFields } from '../hooks/useTaskInfoFields';
import { highlightSegments } from '../lib/highlightSegments';
import { useScrollActiveRowIntoView } from '../lib/scrollIntoNearestView';
import { sessionRowKey } from './sessionRowKey';
import { isAutomationGeneratedSession } from '../lib/scheduledSessionGrouping';
import {
  canHighlightSessionDisplayTitle,
  getSessionDisplayTitle,
  isEmptyDraftSession,
} from '../lib/sessionDisplayTitle';
import { SessionProjectMoveSubmenu } from './SessionProjectMoveSubmenu';
import { SessionShareExportDialog } from './SessionShareExportDialog';
import { SessionRenameInput } from '../SessionRenameInput';
import { isNestedSessionRowAction, SidebarTitleMarquee, type SessionItemProps } from './SessionItem';
import { SessionTooltip, type SessionTooltipMeta } from './SessionTooltip';
import { RemoteProjectIcon } from './RemoteProjectIcon';
import { resolveSidebarRowIdentity } from './sidebarRowIdentity';
import { SessionOriginMark } from './SessionOriginMark';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { canQueueOfflineSessionArchive } from '../lib/offlineSessionArchive';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';
import {
  getSidebarNewWindowShortcutKey,
  isSidebarNewWindowActivation,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { useOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import { prefetchDirtyWorktreeForRemoval } from '@/lib/worktreeRemovalWarning';
import { resolveSessionCardBody } from './sessionCardPreview';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { useSessionQueuedInput } from '@/hooks/useSessionQueuedInput';
import {
  mergeOrcaLeadAttentionKind,
  pendingOrcaWorkerQuestion,
  useOrcaLeadWorkerAttentionKind,
} from '../lib/orcaLeadWorkerAttention';
import { useSessionAttentionUrgency } from '../contexts/SessionAttentionUrgencyContext';
import { capturePreviewDeletion, remoteProjectsStore, useRemoteSessionScheduleInfo } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useRemoteLeadWorkerRunning } from '../lib/sessionLampAggregation';
import { useSessionBoundSchedules } from '@/features/scheduler/lib/scheduleSessionBinding';
import {
  isSessionAutoContinueWaiting,
  isSidebarRightStatusUnreadOrBusy,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
} from './sidebarRightStatus';
import { useSidebarIssueConfirm } from './useSidebarIssueConfirm';
import { Tip } from '@/components/ui/tooltip';
import { BotFollowMark, useSessionFollowers } from '@/features/bots/BotFollowMark';
import { SidebarRightStatusIndicator } from './SidebarRightStatusIndicator';
import { useReminderViewed } from '@/lib/sessionReminderSeen';
import { useSessionRowHighlight } from './useSessionRowHighlight';
import { shouldPrefetchSessionOnPointerDown } from './sessionSwitchPrefetch';
import { useCindyMakeActivity } from './useCindyMakeActivity';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS, SIDEBAR_LIST_ROW_HEIGHT_CLASS, SIDEBAR_LOCATED_ROW_CLASS } from './listRowStyle';
import { CINDY_MAKE_SESSION_SOURCE } from '../../../../shared/cindyMakeSession';
import { isRestoredAwaitingQuestion, useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
import {
  finishSessionDrag,
  isSplitGroupDragSource,
  needsDedicatedSplitGroupDragHandle,
  startSessionDrag,
} from '../splitGroupDnd';

const log = createLogger('SessionCard');

const CARD_TITLE_STATUS_SLOT_CLASS =
  'inline-flex h-[1em] w-3 items-center justify-center align-[-0.08em]';
const CARD_ARCHIVE_CONFIRM_CLASS = 'w-max min-w-14 whitespace-nowrap';
const CARD_TITLE_META_SLOT_CLASS =
  'ml-1 inline-flex h-[1em] w-3 items-center justify-center align-[-0.08em]';

function getNeutralAwaitingKind(
  sessionId: string,
): 'permission' | 'plan_review' | 'ask_user' | 'plugin_setup' | 'input_handoff' | '' {
  const info = makerChatStore.getRunningSnapshot().get(sessionId);
  if (info?.hasPendingPermission) return 'permission';
  if (info?.hasPendingPlanReview) return 'plan_review';
  if (info?.hasPendingAskUser) return 'ask_user';
  if (info?.hasPendingPluginSetup) return 'plugin_setup';
  if (info?.hasPendingInputHandoff) return 'input_handoff';
  return '';
}

export type SessionCardProps = SessionItemProps & {
  variant?: 'card' | 'list';
  isFirst?: boolean;
  hideBottomDivider?: boolean;
};

function SessionCardTooltipSurface({
  sessionId,
  prRefs,
  isAutomationSession,
  hoverText,
  meta,
  suppressContent,
  cardRef,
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
  cardRef: RefObject<HTMLDivElement | null>;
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
        ref={cardRef}
        {...rowProps}
        onPointerOver={(event) => {
          const nextOpen = !isNestedSessionRowAction(event.target, event.currentTarget);
          if (nextOpen === openRef.current) return;
          setRowTooltipOpen(nextOpen);
        }}
        onPointerLeave={() => {
          if (!openRef.current) return;
          setRowTooltipOpen(false);
        }}
      >
        {children}
      </div>
    </SessionTooltip>
  );
}

export const SessionCard = withSidebarNavigation<SessionCardProps>(function SessionCard({
  navigate,
  inboxMode = false,
  pinnedRow = false,
  inboxRemoteRank,
  inboxAttention,
  taskInfoMode,
  hideInboxActions = false,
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
  variant = 'card',
  isFirst = false,
  hideBottomDivider = false,
  navigationOnly = false,
  allowInboxActions = false,
  navigationActions,
  registerPrInfo = true,
  sharedTaskRole,
  scrollAnchorKey,
}: SessionCardProps & SidebarNavigationProps) {
  const { t } = useTranslation();
  const followers = useSessionFollowers(session);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const cindyMakePreparing = cindyMakeActivity === 'building' ? undefined : cindyMakeActivity;
  const ordinalBadge = useSessionOrdinalBadge(session.id);
  const ordinalBadgeLabel = navigationOnly ? null : ordinalBadge;
  const snoozeAction = useSessionSnooze(session);
  const canOpenTaskMenu = !navigationOnly || isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const islandActivity = useAgentIslandActivity(session.id);
  const ownAttentionKind = useSessionAttentionKind(session.id, session.deviceLinkDeviceId);
  const orcaWorkerAttentionKind = useOrcaLeadWorkerAttentionKind(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, orcaWorkerAttentionKind);
  const isUrgentFromContext = useSessionAttentionUrgency(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, session.deviceLinkDeviceId);
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(session.id, session.orcaRole === 'lead' ? session.deviceLinkDeviceId : undefined);
  const pluginPage = session.source === 'plugin-page';
  const liveActivity = resolvePluginPageListActivity(session, session.deviceLinkDeviceId ? remoteActivity : islandActivity);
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
    liveActivity,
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
  const hasQueuedInput = useSessionQueuedInput(session.id);
  const rightStatusKind = resolveSessionRowRightStatus(
    sessionActivity,
    hasQueuedInput,
    isSessionAutoContinueWaiting(session),
  );
  const emphasizeTitle = isSidebarRightStatusUnreadOrBusy(rightStatusKind);
  useReminderViewed(session, rightStatusKind, isActive);
  const highlightProps = useSessionRowHighlight(
    sessionRowKey(session),
    rightStatusKind,
    isActive || isSelected,
    [session],
  );
  const isPinned = session.pinnedAt != null;
  const inPinnedSection = isPinned || pinnedRow;
  const isEmpty = isEmptyDraftSession(session);
  const activityIso = !inboxMode
    ? getSessionListActivityAt(session)
    : session.status === 'archived'
      ? getSessionArchivedActivityAt(session)
      : getSessionInboxActivityAt(session);
  const remoteIconKind = session.deviceLinkDeviceId
    ? 'device-link'
    : session.remoteHostId
      ? 'ssh'
      : null;
  const remoteIconConnectionStatus = session.deviceLinkDeviceId
    ? (session.deviceLinkConnectionStatus ?? 'connected')
    : null;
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
  const remoteWritesBlocked = isRemoteSessionWriteBlocked(session);
  const previewOnly = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => isUnlandedCreationPreview(session),
  );
  const isAutomationGenerated = isAutomationGeneratedSession(session);
  const boundSchedules = useSessionBoundSchedules(session.id, session.deviceLinkDeviceId);
  const { fields: taskInfoFields } = useTaskInfoFields(taskInfoMode);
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
    hasLeftSlotIcon,
    showInlineProjectIcon,
    showInlineProjectName,
    showHarness,
    showAutomation,
    showTeammate,
    showRemoteIcon,
    showTaskOriginMark,
  } = rowIdentity;
  const showScheduleBindingBadge = showAutomation && boundSchedules.length > 0;
  const showAutomationTimer = showAutomation && !showScheduleBindingBadge && isAutomationGenerated;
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
  const hoverText = pluginPage
    ? session.pluginPageHoverText
    : pendingOfflineArchive && !inboxMode
      ? t('ccAgent.sidebar.inbox.pendingArchiveSync')
      : undefined;
  const canQuickArchive =
    !navigationOnly && !isArchived && !isEmpty && !previewOnly && (!remoteWritesBlocked || canQueueOfflineArchive);
  const canInboxComplete =
    inboxActionsEnabled && !isArchived && !isEmpty && !previewOnly && (!remoteWritesBlocked || canOfflineInboxQueue);
  const canUnarchive = !isArchivedOrcaWorkerSession(session) && !previewOnly && (!remoteWritesBlocked || pendingOfflineArchive);
  const showCardUnarchiveAction = isArchived && canUnarchive;
  const showCardCompleteAction = canInboxComplete && inboxMode && !hideInboxActions;
  const bodyPreview = resolveSessionCardBody({
    variant,
    pinned: isPinned,
    summary: session.summary,
    preview: session.preview,
  });

  const neutralAwaitingKind = useSyncExternalStore(makerChatStore.subscribeAll, () =>
    getNeutralAwaitingKind(session.id),
  );
  const previewActivity = pluginPage ? liveActivity : islandActivity;
  const awaitingKind =
    (previewActivity?.phase === 'needs-interaction' ? previewActivity.interactionKind : null) ??
    (neutralAwaitingKind || (orcaWorkerAttentionKind === 'awaiting' && pendingOrcaWorkerQuestion(session.id) ? 'ask_user' : null));
  const awaitingText =
    awaitingKind == null
      ? pluginPage && sessionActivity.phase === 'needs-interaction'
        ? t('ccAgent.sidebar.status.needsAttention')
        : null
      : awaitingKind === 'permission'
        ? t('ccAgent.sidebar.card.awaitingPermission')
        : awaitingKind === 'plan_review'
          ? t('ccAgent.sidebar.card.awaitingPlan')
          : awaitingKind === 'plugin_setup'
            ? t('ccAgent.sidebar.card.awaitingPluginSetup')
            : awaitingKind === 'input_handoff'
              ? t('ccAgent.sidebar.card.awaitingInputHandoff')
              : t('ccAgent.sidebar.card.awaitingQuestion');
  const previewNamesAwaitingDot =
    awaitingKind == null && awaitingText != null && rightStatusKind === 'awaiting';
  const runningDetail =
    previewActivity?.phase === 'running' && previewActivity.compactDetail
      ? previewActivity.compactDetail
      : null;
  const preparationText = cindyMakePreparing
    ? t('cindyMake.code.phases.' + cindyMakePreparing)
    : null;
  const listPreview = awaitingText ?? preparationText ?? runningDetail ?? bodyPreview;
  const cardPreview = awaitingText ?? preparationText ?? bodyPreview;
  const visibleFollowers = showTeammate
    ? followers
    : followers.filter((bot) => bot.taskRelation === 'created' || bot.taskRelation === 'owned');
  const hasTitleMarks = !!session.tags?.length || visibleFollowers.length > 0;
  const cardPrRefs = usePrRefsForSession(session.id);
  const cardInfoPrRef = taskInfoFields.includes('pr') ? cardPrRefs[0] : undefined;
  const cardInfoWorktree = useTaskInfoWorktree(session, taskInfoFields.includes('worktree'));
  const showCardRightStatus = inPinnedSection && rightStatusKind !== 'time';
  const { registerPrConsumer } = usePrActions();
  const wantsPrInfo = registerPrInfo && taskInfoFields.includes('pr');
  const remoteDeviceId = session.deviceLinkDeviceId;
  useEffect(() => {
    if (!wantsPrInfo) return undefined;
    return registerPrConsumer(session.id, remoteDeviceId);
  }, [wantsPrInfo, remoteDeviceId, session.id, registerPrConsumer]);

  const [menuState, setMenuState] = useState<{
    pos: { x: number; y: number } | null;
    mounted: boolean;
  }>({ pos: null, mounted: false });
  const menuPos = menuState.pos;
  const openMenuAt = useCallback((pos: { x: number; y: number }) => {
    setMenuState({ pos, mounted: true });
  }, []);
  const closeMenu = useCallback(() => {
    setMenuState((prev) => (prev.pos === null ? prev : { pos: null, mounted: prev.mounted }));
  }, []);
  const [archivePending, setArchivePending] = useState(false);
  const [shareExportOpen, setShareExportOpen] = useState(false);
  const confirmPillRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const unmerged = useSessionUnmerged(session, cardRef, {
    enabled: taskInfoFields.includes('unmerged'),
    hasPrRef: cardPrRefs.length > 0,
    isRunning: leftIconRunning,
  });
  const cardInfoPieces = buildSessionInfoPieces(
    session,
    taskInfoFields,
    activityIso,
    t,
    cardInfoPrRef != null,
    cardInfoWorktree != null,
    unmerged != null,
  );
  const pluginPr = wantsPrInfo && !cardInfoPrRef && !remoteDeviceId && !archivePending && ordinalBadgeLabel == null ? (
    <PluginTaskPrLink
      sessionId={session.id}
      isActive={isActive}
      className={variant === 'list' ? 'mr-1' : 'text-11'}
      separator={cardInfoPieces.length > 0 ? (variant === 'list' ? 'list' : 'card') : undefined}
    />
  ) : null;
  const hasCardInfoMeta =
    cardInfoPieces.length > 0 || cardInfoPrRef != null || cardInfoWorktree != null;
  const { onClick: trackPointerNavigation, cancel: cancelPointerNavigation } =
    usePointerNavigationFocus(cardRef, isNavigationActive);
  const dragStartTargetRef = useRef<Element | null>(null);

  const prefetchRemovalPreflight = useCallback(() => {
    if (remoteWritesBlocked) return;
    prefetchDirtyWorktreeForRemoval(session.id, session.deviceLinkDeviceId);
  }, [remoteWritesBlocked, session.id, session.deviceLinkDeviceId]);
  const beginArchivePending = useCallback(
    (pending: boolean) => {
      if (pending) prefetchRemovalPreflight();
      setArchivePending(pending);
    },
    [prefetchRemovalPreflight],
  );

  const prevRunningRef = useRef(isRunning);
  const [isSettling, setIsSettling] = useState(false);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;
    if (isRunning) {
      setIsSettling(false);
      return;
    }
    if (!wasRunning) return;
    setIsSettling(true);
    const timer = setTimeout(() => setIsSettling(false), 900);
    return () => clearTimeout(timer);
  }, [isRunning]);
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(displayTitle);
  const committedRef = useRef(false);

  const [dragContainerState, setDragContainerState] = useState({
    inSortableContainer: true,
    sortableDragBlocked: true,
    nativeSortable: false,
  });
  useEffect(() => {
    const card = cardRef.current;
    const next = {
      inSortableContainer: Boolean(card?.closest('[data-sortable-id]')),
      sortableDragBlocked: Boolean(card?.closest('[data-no-drag]')),
      nativeSortable: Boolean(card?.closest('[data-sortable-native-dnd]')),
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

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      startSessionDrag(event, {
        sessionId: session.id,
        deviceId: session.deviceLinkDeviceId,
        label: displayTitle,
        enabled: splitDragEnabled,
        needsDedicatedHandle: needsSplitDragHandle,
        dragStartTarget: dragStartTargetRef.current,
      });
      dragStartTargetRef.current = null;
    },
    [displayTitle, needsSplitDragHandle, session.deviceLinkDeviceId, session.id, splitDragEnabled],
  );

  const commitTitle = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setIsEditing(false);
      if (remoteWritesBlocked || previewOnly) {
        if (trimmed && trimmed !== displayTitle) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        }
        return;
      }
      if (trimmed && trimmed !== displayTitle) {
        onRename(session.id, trimmed);
      }
    },
    [displayTitle, previewOnly, remoteWritesBlocked, session.id, onRename, t],
  );

  const handleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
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
    },
    [isEditing, onClick, session, trackPointerNavigation],
  );

  const handleAuxClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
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
    },
    [isEditing, onClick, session],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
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
    },
    [displayTitle, isEditing, navigationOnly, previewOnly, remoteWritesBlocked, t],
  );

  useScrollActiveRowIntoView(cardRef, isActive, { navigationOnly, inboxMode });

  useEffect(() => {
    if (!archivePending) return;
    const dismiss = () => setArchivePending(false);
    const timer = setTimeout(dismiss, 3000);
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

  const handleRenameSelect = useCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    setEditValue(displayTitle);
    committedRef.current = false;
    setIsEditing(true);
  }, [displayTitle, previewOnly, remoteWritesBlocked, t]);
  const handleArchiveSelect = useCallback(() => {
    if (previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    if (remoteWritesBlocked && !canQueueOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'archive');
  }, [canQueueOfflineArchive, previewOnly, remoteWritesBlocked, session.id, onAction, t]);
  const handleUnarchiveSelect = useCallback(() => {
    if (!canUnarchive) return;
    if (remoteWritesBlocked && !pendingOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'unarchive');
  }, [canUnarchive, pendingOfflineArchive, remoteWritesBlocked, session.id, onAction, t]);
  const handleDeleteSelect = useCallback(() => {
    if (remoteWritesBlocked && capturePreviewDeletion(session)?.kind !== 'discard') {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    if (remoteProjectsStore.getCreationPreview(session.id)) onAction(session.id, 'delete', undefined, session);
    else onAction(session.id, 'delete');
  }, [remoteWritesBlocked, session, onAction, t]);
  const handlePinSelect = useCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onTogglePin(session.id, isPinned);
  }, [previewOnly, remoteWritesBlocked, session.id, isPinned, onTogglePin, t]);
  const handleMoveToProjectSelect = useCallback(
    (workingDir: string) => {
      onMoveSession?.(session.id, { kind: 'project', workingDir });
    },
    [onMoveSession, session.id],
  );
  const handleMoveToProjectBrowse = useCallback(() => {
    onMoveSession?.(session.id, { kind: 'browseProject' });
  }, [onMoveSession, session.id]);
  const handleMoveToNewProject = useCallback(() => {
    onMoveSession?.(session.id, { kind: 'newProject' });
  }, [onMoveSession, session.id]);
  const handleMoveToDialogue = useCallback(() => {
    onMoveSession?.(session.id, { kind: 'dialogue' });
  }, [onMoveSession, session.id]);
  const handleOpenInNewWindowSelect = useCallback(() => {
    if (remoteWritesBlocked || previewOnly) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void window.electronAPI.maker.openSessionInNewWindow(session.id, session.deviceLinkDeviceId);
  }, [previewOnly, remoteWritesBlocked, session.deviceLinkDeviceId, session.id, t]);

  const handleExportShareSelect = useCallback(() => {
    setShareExportOpen(true);
  }, []);

  const handleCopyDeepLinkSelect = useCallback(async () => {
    const link = buildSessionDeepLink(session.id, { deviceId: session.deviceLinkDeviceId });
    try {
      await navigator.clipboard.writeText(link);
      toast.success(t('ccAgent.sidebar.deepLink.copied'));
    } catch (err) {
      log.warn('clipboard write failed', err);
      toast.warning(t('ccAgent.sidebar.deepLink.copyFailed'));
    }
  }, [session.deviceLinkDeviceId, session.id, t]);

  const renderCopySessionIdSubmenu = (copyShortcut: string | undefined) => (
    <DropdownMenuItem onSelect={() => void handleCopyDeepLinkSelect()} className={MENU_ITEM_CLASS}>
      {t('ccAgent.sidebar.sessionMenu.copySessionLink')}
      {copyShortcut ? <DropdownMenuShortcut aria-hidden>{copyShortcut}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  );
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

  const canMoveToProject =
    Boolean(onMoveSession) &&
    !isEmpty &&
    !session.remoteHostId &&
    !session.deviceLinkDeviceId &&
    session.status !== 'archived';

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

  const leftIdentityIconKind = showLeftProjectIcon && rowProjectDir
    ? 'project' as const
    : showLeftDialogueIcon
      ? 'dialogue' as const
      : undefined;
  const renderLeftIdentityIcon = (iconSize: number) =>
    showLeftProjectIcon && rowProjectDir ? (
      <span
        className={cn(
          'inline-flex shrink-0 items-center justify-center',
          !isActive && !leftIconRunning && 'opacity-90 saturate-[0.88] group-hover/card:opacity-100 group-hover/card:saturate-100',
        )}
      >
        <ResolvedProjectIcon
          directory={rowProjectDir}
          remoteHostId={session.remoteHostId}
          deviceId={session.deviceLinkDeviceId}
          name={sourceLabel}
          size={iconSize}
        />
      </span>
    ) : showLeftDialogueIcon ? (
      <MessageSquare size={Math.max(12, iconSize - 2)} strokeWidth={1.75} aria-hidden className="shrink-0" />
    ) : undefined;
  const listIdentityIcon = renderLeftIdentityIcon(16);
  const cardIdentityIcon = renderLeftIdentityIcon(13);

  const alignListBodyToIconRail =
    hasLeftSlotIcon && !showScheduleBindingBadge && !showAutomationTimer;
  const statusIconNode = (
    <span className={cn(CARD_TITLE_STATUS_SLOT_CLASS, 'empty:hidden', hasLeftSlotIcon && '!w-4')}>
      <SessionStatusIcon
        hasSeparateStatusIndicator={rightStatusKind !== 'time'}
        hideHarness={!showHarness}
        hideArchivedIcon={inboxMode}
        identityIcon={listIdentityIcon}
        identityIconKind={leftIdentityIconKind}
        session={session}
        isRunning={leftIconRunning}
        isAttached={isAttached}
        hasAttentionNotification={rowHasAttentionNotification}
        isActive={isActive}
        showAttentionDot={false}
      />
    </span>
  );

  const renderAutomationMeta = (iconSize: number) =>
    showScheduleBindingBadge ? (
      <ScheduleBindingBadge
        schedules={boundSchedules}
        deviceLinkDeviceId={session.deviceLinkDeviceId}
        size={iconSize}
        activeForeground={isActive}
      />
    ) : showAutomationTimer ? (
      <AutomationSessionButton
        sessionId={session.id}
        deviceLinkDeviceId={session.deviceLinkDeviceId}
        size={iconSize}
        activeForeground={isActive}
        centered
      />
    ) : null;

  const titlePrefixNode = (
    <>
      {statusIconNode}
      {sharedTaskRole === 'owned' ? (
        <>
          <span className="inline-block w-1.5" aria-hidden />
          <span
            className="inline-flex h-[1em] w-3 items-center justify-center"
            data-testid={`shared-task-role-slot-owned-${session.id}`}
          >
            <Crown
              size={12}
              strokeWidth={1.8}
              className="text-[var(--warning-fg)]"
              aria-label={t('sharedTask.roleHost')}
            />
          </span>
        </>
      ) : null}
      {showScheduleBindingBadge || showAutomationTimer ? (
        <span className={CARD_TITLE_META_SLOT_CLASS}>{renderAutomationMeta(10)}</span>
      ) : null}
    </>
  );

  const showCardHoverActions =
    !navigationOnly &&
    !isEditing &&
    !archivePending &&
    (!inboxMode || showCardUnarchiveAction || showCardCompleteAction);

  const tooltipMeta = {
    session,
    sourceLabel,
    hasAutomation: boundSchedules.length > 0 || isAutomationGenerated,
    followerNames: followers.length > 0 ? followers.map((bot) => bot.name) : undefined,
    unmerged,
  };

  return (
    <SessionCardTooltipSurface
      sessionId={session.id}
      prRefs={cardPrRefs}
      isAutomationSession={isAutomationGenerated && !insideAutomationGroup}
      hoverText={hoverText}
      meta={tooltipMeta}
      suppressContent={menuPos !== null}
      cardRef={cardRef}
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
        'session-row-tint group/card relative w-full overflow-hidden text-left cursor-pointer',
        variant === 'list'
          ? cn(
              'rounded-lg',
              isActive
                ? cn(SIDEBAR_LIST_ROW_ACTIVE_CLASS, '[--task-tag-ring-bg:hsl(var(--sidebar-item-active))]')
                : cn(
                    'hover:bg-sidebar-item-hover',
                    menuPos !== null && 'bg-sidebar-item-hover',
                  ),
            )
          : cn(
              'rounded-xl bg-[var(--surface-elevated)] border',
              isActive
                ? 'border-[var(--sidebar-item-active-border)] !bg-sidebar-item-active [--task-tag-ring-bg:hsl(var(--sidebar-item-active))] text-sidebar-item-active-foreground'
                : 'border-sidebar-border [--task-tag-ring-bg:var(--surface-elevated)] hover:!bg-sidebar-item-hover',
            ),
        isSelected && 'ring-1 ring-inset ring-[var(--focus-ring-soft)]',
        SIDEBAR_LOCATED_ROW_CLASS,
        isSettling && !isActive && 'session-card--settle',
      )}
      aria-current={isActive ? 'page' : undefined}
      aria-selected={isSelected || undefined}
      {...themeDecorRowProps(isActive)}
      {...highlightProps}
    >
      {variant === 'list' ? (
        <div className={cn(
          'relative py-2',
          showInlineProjectIcon && cardInfoPrRef
            ? 'pl-[clamp(3px,calc(100%_-_117px),12px)] pr-[clamp(2px,calc(100%_-_118px),10px)]'
            : 'pl-3 pr-2.5',
          SIDEBAR_LIST_ROW_HEIGHT_CLASS,
        )}>
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute right-2.5 bottom-0 h-px bg-[color-mix(in_srgb,hsl(var(--sidebar-border))_50%,transparent)] transition-opacity',
              alignListBodyToIconRail ? 'left-[34px]' : 'left-3',
              isActive || isSelected || hideBottomDivider
                ? 'opacity-0'
                : 'group-hover/card:opacity-0',
            )}
          />
          {isFirst && (
            <span
              aria-hidden
              className={cn(
                'pointer-events-none absolute right-2.5 top-0 h-px bg-[color-mix(in_srgb,hsl(var(--sidebar-border))_50%,transparent)] transition-opacity',
                alignListBodyToIconRail ? 'left-[34px]' : 'left-3',
                isActive || isSelected ? 'opacity-0' : 'group-hover/card:opacity-0',
              )}
            />
          )}
          <div className="flex items-center gap-1.5">
            <div
              data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
              data-no-drag={splitDragHandleActive ? 'true' : undefined}
              draggable={splitDragHandleActive}
              className="relative flex h-[22px] min-w-0 flex-1 items-center gap-0"
            >
              <span className={cn(
                'flex shrink-0 items-center',
                showScheduleBindingBadge || showAutomationTimer ? 'mr-[7px]' : 'has-[>:not(:empty)]:mr-1.5',
              )}>{titlePrefixNode}</span>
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
                  containerClassName="relative min-w-0 flex-1 self-stretch"
                  inputClassName="absolute inset-x-0 top-1/2 h-6 -translate-y-1/2 text-sm font-medium text-foreground"
                  activeForeground={isActive}
                />
              ) : (
                <div className={cn(
                  'flex min-w-0 flex-1 items-center overflow-x-clip',
                  showInlineProjectIcon && cardInfoPrRef
                    ? 'gap-x-[clamp(1px,calc(25%_-_5px),4px)]'
                    : 'gap-1',
                )}>
                  <SidebarTitleMarquee
                    title={displayTitle}
                    className={cn(
                      'text-sm font-medium leading-[1.3]',
                      emphasizeTitle && 'font-semibold',
                      isActive ? 'text-sidebar-item-active-foreground' : 'text-foreground',
                    )}
                  >
                    {matchIndices && matchIndices.length > 0 && canHighlightDisplayTitle
                      ? highlightSegments(session.title, matchIndices, {
                          highlightClassName: cn(
                            'bg-transparent font-semibold',
                            isActive
                              ? 'text-[var(--sidebar-item-active-foreground)]'
                              : 'text-[var(--msg-assistant-text)]',
                          ),
                        })
                      : displayTitle}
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
                      className={
                        isActive
                          ? 'text-sidebar-item-active-foreground'
                          : 'text-sidebar-action-icon'
                      }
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
                </div>
              )}
            </div>

            {!isEditing && (
              <TimeActionsSlot
                pluginPr={pluginPr}
                snoozeAction={snoozeAction}
                session={session}
                inboxMode={inboxMode}
                hideInboxActions={hideInboxActions}
                allowInboxActions={allowInboxActions}
                navigationOnly={navigationOnly}
                navigationActions={navigationActions}
                pieces={cardInfoPieces}
                prRef={cardInfoPrRef}
                worktree={cardInfoWorktree ?? undefined}
                isActive={isActive}
                isArchived={isArchived}
                canQuickArchive={canQuickArchive}
                canInboxComplete={canInboxComplete}
                canSnoozeOverride={canOfflineInboxQueue && !previewOnly}
                archivePending={archivePending}
                setArchivePending={beginArchivePending}
                confirmPillRef={confirmPillRef}
                menuOpen={menuPos !== null}
                onOpenMenu={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  prefetchRemovalPreflight();
                  openMenuAt({ x: rect.left, y: rect.bottom + 2 });
                }}
                onArchiveNow={() => onAction(session.id, 'archive-now')}
                onComplete={() => {
                  if (!canOfflineInboxQueue) prefetchRemovalPreflight();
                  onAction(session.id, 'complete');
                }}
                canUnarchive={canUnarchive}
                onUnarchive={handleUnarchiveSelect}
                yieldToOrdinalBadge={ordinalBadgeLabel != null}
                ordinalBadgeLabel={ordinalBadgeLabel}
              />
            )}
          </div>

          <p
            data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
            data-no-drag={splitDragHandleActive ? 'true' : undefined}
            draggable={splitDragHandleActive}
            className={cn(
              'mt-1 overflow-hidden text-xs leading-[1.45]',
              '[display:-webkit-box] [-webkit-line-clamp:1] [-webkit-box-orient:vertical]',
              alignListBodyToIconRail && 'pl-[22px]',
              rightStatusKind !== 'time' && 'pr-5',
              awaitingText
                ? isActive
                  ? 'text-[var(--sidebar-item-active-foreground)] font-medium'
                  : 'text-[var(--card-status-awaiting)] font-medium'
                : isActive
                  ? 'text-[color-mix(in_srgb,currentColor_80%,transparent)]'
                  : 'text-[var(--text-secondary)]',
            )}
            style={{ height: '1.45em' }}
          >
            {listPreview}
          </p>
          {rightStatusKind !== 'time' && (
            <SidebarRightStatusIndicator
              kind={rightStatusKind}
              isActive={isActive}
              decorative={previewNamesAwaitingDot}
              className="absolute right-2.5 bottom-2"
            />
          )}
        </div>
      ) : (
        <div className="relative flex h-full flex-col px-2.5 pt-2 pb-2">
          {showCardHoverActions && (
            <div
              className={cn(
                'peer/card-actions absolute right-[6px] top-[6px] z-raised flex items-center gap-0.5',
                menuPos !== null
                  ? 'opacity-100'
                  : 'opacity-0 group-hover/card:opacity-100 focus-within:opacity-100',
              )}
            >
              {!inboxMode && (
                <CardAction
                  label={t('ccAgent.sidebar.sessionMenu.moreActions')}
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    prefetchRemovalPreflight();
                    openMenuAt({ x: rect.left, y: rect.bottom + 2 });
                  }}
                >
                  <EllipsisVertical size={13} strokeWidth={2} />
                </CardAction>
              )}
              {showCardUnarchiveAction ? (
                <CardAction
                  label={t(inboxMode && session.status === 'active' ? 'ccAgent.sidebar.inbox.restore' : 'ccAgent.sidebar.sessionMenu.unarchive')}
                  onClick={() => handleUnarchiveSelect()}
                >
                  <Undo size={13} strokeWidth={2} />
                </CardAction>
              ) : showCardCompleteAction ? (
                <CardAction
                  inboxComplete
                  label={t('ccAgent.sidebar.inbox.complete')}
                  onClick={() => {
                    if (!canOfflineInboxQueue) prefetchRemovalPreflight();
                    onAction(session.id, 'complete');
                  }}
                >
                  <Check size={13} strokeWidth={2} />
                </CardAction>
              ) : canQuickArchive ? (
                <CardAction
                  label={t('ccAgent.sidebar.sessionMenu.archived')}
                  onClick={() => beginArchivePending(true)}
                >
                  <Archive size={13} strokeWidth={2} />
                </CardAction>
              ) : null}
            </div>
          )}
          {canQuickArchive && archivePending && (
            <Button
              variant="secondary"
              tone="danger-surface"
              size="xxs"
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
              className={cn('absolute right-[6px] top-[6px] z-page-float', CARD_ARCHIVE_CONFIRM_CLASS)}
              aria-label={t('ccAgent.sidebar.sessionMenu.archived')}
            >
              {t('ccAgent.sidebar.sessionMenu.archived')}
            </Button>
          )}

          <div
            data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
            data-no-drag={splitDragHandleActive ? 'true' : undefined}
            draggable={splitDragHandleActive}
            className={cn(
              'relative flex items-start',
              showCardHoverActions &&
                (menuPos !== null
                  ? (inboxMode ? 'pr-7' : 'pr-14')
                  : inboxMode
                    ? 'group-hover/card:pr-7 peer-focus-within/card-actions:pr-7'
                    : 'group-hover/card:pr-14 peer-focus-within/card-actions:pr-14'),
            )}
          >
            <div
              className={cn('min-w-0', isEditing && 'invisible')}
              style={{ textIndent: 0, paddingLeft: 0 }}
            >
              {isEditing ? (
                <span className="block truncate text-12 font-semibold leading-[1.22] tracking-[-0.005em]">
                  {displayTitle}
                </span>
              ) : (
                <SidebarTitleMarquee
                  title={displayTitle}
                  className={cn(
                    'text-12 font-semibold leading-[1.22] tracking-[-0.005em]',
                    isActive ? 'text-sidebar-item-active-foreground' : 'text-foreground',
                  )}
                >
                  {matchIndices && matchIndices.length > 0 && canHighlightDisplayTitle
                    ? highlightSegments(session.title, matchIndices, {
                        highlightClassName: cn(
                          'bg-transparent font-semibold',
                          isActive
                            ? 'text-[var(--sidebar-item-active-foreground)]'
                            : 'text-[var(--msg-assistant-text)]',
                        ),
                      })
                    : displayTitle}
                </SidebarTitleMarquee>
              )}
            </div>
            {!isEditing && hasTitleMarks ? (
              <span className="flex h-[1.22em] shrink-0 items-center gap-1.5 text-12">
                <TaskTagDots tags={session.tags} />
                {visibleFollowers.length > 0 && <BotFollowMark followers={visibleFollowers} />}
              </span>
            ) : null}
            {!isEditing && canQuickArchive && archivePending ? (
              <span aria-hidden className="h-0 shrink-0 overflow-hidden">
                <Button
                  variant="secondary"
                  tone="danger-surface"
                  size="xxs"
                  compact
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  data-card-archive-confirm-spacer="true"
                  className={cn('invisible pointer-events-none shrink-0', CARD_ARCHIVE_CONFIRM_CLASS)}
                >
                  {t('ccAgent.sidebar.sessionMenu.archived')}
                </Button>
              </span>
            ) : null}
            {isEditing && (
              <SessionRenameInput
                sessionId={session.id}
                value={editValue}
                onValueChange={setEditValue}
                onCommit={commitTitle}
                onCancel={() => {
                  committedRef.current = true;
                  setIsEditing(false);
                }}
                containerClassName="absolute inset-x-0 top-1/2 -translate-y-1/2"
                inputClassName="h-6 text-12 font-semibold text-foreground"
                activeForeground={isActive}
              />
            )}
          </div>

          <p
            data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
            data-no-drag={splitDragHandleActive ? 'true' : undefined}
            draggable={splitDragHandleActive}
            className={cn(
              'mt-1 h-[2.8em] text-11 leading-[1.4]',
              '[display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden',
              isActive
                ? 'text-[color-mix(in_srgb,currentColor_80%,transparent)]'
                : 'text-[var(--text-secondary)]',
            )}
          >
            {cardPreview}
          </p>

          <div
            className={cn(
              'mt-1.5 flex items-center gap-1.5',
              'text-11 font-medium leading-none tabular-nums',
              inPinnedSection && 'h-4',
              isActive ? 'text-sidebar-item-active-foreground' : 'text-[var(--text-tertiary)]',
            )}
          >
            <SessionStatusIcon
              hasSeparateStatusIndicator={showCardRightStatus}
              hideHarness={!showHarness}
              identityIcon={cardIdentityIcon}
              identityIconKind={leftIdentityIconKind}
              session={session}
              isRunning={leftIconRunning}
              isAttached={isAttached}
              hasAttentionNotification={rowHasAttentionNotification}
              isActive={isActive}
              size={11}
              showAttentionDot={!inPinnedSection}
            />
            {renderAutomationMeta(11)}
            {showTaskOriginMark && (
              <SessionOriginMark
                session={session}
                isActive={isActive}
                size={11}
                suppressTaskOrigin={visibleFollowers.length > 0 && Boolean(session.createdBySession?.botId)}
              />
            )}
            {showRemoteIcon && remoteIconKind && (
              <RemoteProjectIcon
                kind={remoteIconKind}
                deviceId={session.deviceLinkDeviceId}
                deviceInfo={{ fallbackName: session.deviceLinkDeviceName }}
                size={11}
                strokeWidth={1.8}
                connectionStatus={remoteIconConnectionStatus}
                className={
                  isActive ? 'text-sidebar-item-active-foreground' : 'text-[var(--text-tertiary)]'
                }
              />
            )}
            <SessionInfoMeta
              pieces={cardInfoPieces}
              prRef={cardInfoPrRef}
              pluginPr={pluginPr}
              worktree={cardInfoWorktree ?? undefined}
              isActive={isActive}
              className={cn(
                'ml-auto text-11 font-medium leading-none',
                inPinnedSection ? 'min-w-0' : 'shrink-0',
                !isActive && 'text-[var(--cmd-palette-item-meta)]',
              )}
            />
            {showCardRightStatus && (
              <SidebarRightStatusIndicator
                kind={rightStatusKind}
                isActive={isActive}
                decorative={previewNamesAwaitingDot}
                className={cn('shrink-0', !hasCardInfoMeta && 'ml-auto')}
              />
            )}
          </div>
        </div>
      )}

      {!isEditing && !archivePending && ordinalBadgeLabel != null && (
        <span
          className={cn(
            'pointer-events-none absolute right-2 top-2 z-page-float flex',
            isActive ? 'text-sidebar-item-active-foreground' : 'text-[var(--text-tertiary)]',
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
            returnFocus={() => cardRef.current?.focus()}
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
    </SessionCardTooltipSurface>
  );
});

function TimeActionsSlot({
  pluginPr,
  snoozeAction,
  session,
  inboxMode = false,
  hideInboxActions = false,
  allowInboxActions = false,
  navigationOnly = false,
  navigationActions,
  pieces,
  prRef,
  worktree,
  isActive,
  isArchived,
  canQuickArchive,
  canInboxComplete = false,
  canSnoozeOverride = false,
  canUnarchive,
  archivePending,
  setArchivePending,
  confirmPillRef,
  menuOpen,
  onOpenMenu,
  onArchiveNow,
  onComplete,
  onUnarchive,
  yieldToOrdinalBadge = false,
  ordinalBadgeLabel,
}: {
  session: Session;
  inboxMode?: boolean;
  hideInboxActions?: boolean;
  allowInboxActions?: boolean;
  navigationOnly?: boolean;
  navigationActions?: readonly ReactElement[];
  snoozeAction?: SnoozeAction;
  pieces: readonly SessionInfoPiece[];
  pluginPr: ReactElement | null;
  prRef?: SessionPrRef;
  worktree?: SessionWorktreeInfo;
  isActive: boolean;
  isArchived: boolean;
  canQuickArchive: boolean;
  canInboxComplete?: boolean;
  canSnoozeOverride?: boolean;
  canUnarchive: boolean;
  archivePending: boolean;
  setArchivePending: (v: boolean) => void;
  confirmPillRef: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onOpenMenu: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onArchiveNow: () => void;
  onComplete: () => void;
  onUnarchive: () => void;
  yieldToOrdinalBadge?: boolean;
  ordinalBadgeLabel?: string | null;
}) {
  const { t } = useTranslation();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const actionsOpen = menuOpen || snoozeOpen;
  const inboxActionsEnabled = inboxMode && (!navigationOnly || allowInboxActions);
  const canSnooze = inboxActionsEnabled && !hideInboxActions && !isArchived && (canUnarchive || canSnoozeOverride) && !!snoozeAction;
  const showUnarchiveAction = isArchived && canUnarchive;
  const showCompleteAction = canInboxComplete && inboxMode && !hideInboxActions;
  const showArchiveAction = canQuickArchive && !inboxMode;
  const showSessionActions =
    (!navigationOnly || inboxActionsEnabled) &&
    (!inboxMode || canSnooze || showUnarchiveAction || showCompleteAction);
  const hasHoverActions = Boolean(navigationActions?.length) || showSessionActions;
  return (
    <div className="group/slot relative ml-auto flex h-[22px] shrink-0 items-center justify-end">
      {pluginPr}
      <div className="grid h-[22px] grid-cols-[max-content] items-center justify-items-end">
        <div
          className={cn(
            'col-start-1 row-start-1 flex items-center gap-1 transition-opacity duration-[120ms]',
            hasHoverActions && !archivePending &&
              'group-hover/card:opacity-0 group-hover/card:w-0 group-hover/card:overflow-hidden group-focus-within/slot:opacity-0 group-focus-within/slot:w-0 group-focus-within/slot:overflow-hidden',
            ((hasHoverActions && actionsOpen) || yieldToOrdinalBadge) && 'opacity-0 w-0 overflow-hidden',
            archivePending && 'invisible opacity-0 w-0 overflow-hidden',
          )}
        >
          <SessionInfoMeta
            pieces={pieces}
            prRef={prRef}
            worktree={worktree}
            isActive={isActive}
            className="leading-none"
          />
        </div>

        {canQuickArchive && archivePending && (
          <Button
            variant="secondary"
            tone="danger-surface"
            size="xxs"
            compact
            aria-hidden
            disabled
            tabIndex={-1}
            className="invisible col-start-1 row-start-1 w-max min-w-14 whitespace-nowrap"
          >
            {t('ccAgent.sidebar.sessionMenu.archived')}
          </Button>
        )}
        {yieldToOrdinalBadge && ordinalBadgeLabel ? (
          <span aria-hidden className="invisible col-start-1 row-start-1 inline-flex">
            <SessionOrdinalBadgeKbd label={ordinalBadgeLabel} />
          </span>
        ) : null}
        {canQuickArchive && archivePending && (
          <Button
            variant="secondary"
            tone="danger-surface"
            size="xxs"
            compact
            ref={confirmPillRef}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setArchivePending(false);
              onArchiveNow();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute right-0 top-1/2 z-page-float w-max min-w-14 -translate-y-1/2 whitespace-nowrap"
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
                'invisible col-start-1 row-start-1 h-[22px] items-center gap-0.5',
                actionsOpen ? 'flex' : 'hidden group-hover/card:flex group-focus-within/slot:flex',
              )}
            >
              {navigationActions?.map(action => <span key={action.key} className="size-5 shrink-0" />)}
              {showSessionActions ? (
                <>
                  {(!inboxMode || canSnooze) && <span className="size-5 shrink-0" />}
                  {showUnarchiveAction || showCompleteAction || showArchiveAction ? (
                    <span className="size-5 shrink-0" />
                  ) : null}
                </>
              ) : null}
            </div>
            <div
              className={cn(
                'absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-0.5',
                actionsOpen
                  ? 'opacity-100'
                  : 'pointer-events-none opacity-0 group-hover/card:pointer-events-auto group-hover/card:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100',
              )}
            >
              {navigationActions}
              {showSessionActions ? (
                <>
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
                    <CardAction
                      variant="list"
                      isActive={isActive}
                      label={t('ccAgent.sidebar.sessionMenu.moreActions')}
                      onClick={onOpenMenu}
                    >
                      <EllipsisVertical size={14} strokeWidth={2} />
                    </CardAction>
                  )}
                  {showUnarchiveAction ? (
                    <CardAction
                      variant="list"
                      isActive={isActive}
                      label={t(inboxMode && session.status === 'active' ? 'ccAgent.sidebar.inbox.restore' : 'ccAgent.sidebar.sessionMenu.unarchive')}
                      onClick={() => onUnarchive()}
                    >
                      <Undo size={14} strokeWidth={2} />
                    </CardAction>
                  ) : showCompleteAction ? (
                    <CardAction
                      variant="list"
                      isActive={isActive}
                      inboxComplete
                      label={t('ccAgent.sidebar.inbox.complete')}
                      onClick={() => onComplete()}
                    >
                      <Check size={14} strokeWidth={2} />
                    </CardAction>
                  ) : showArchiveAction ? (
                    <CardAction
                      variant="list"
                      isActive={isActive}
                      label={t('ccAgent.sidebar.sessionMenu.archived')}
                      onClick={() => setArchivePending(true)}
                    >
                      <Archive size={14} strokeWidth={2} />
                    </CardAction>
                  ) : null}
                </>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function CardAction({
  variant = 'card',
  isActive = false,
  inboxComplete,
  label,
  onClick,
  children,
}: {
  variant?: 'card' | 'list';
  isActive?: boolean;
  inboxComplete?: boolean;
  label: string;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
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
          variant === 'list'
            ? cn(
                'shrink-0 size-5 p-0 flex items-center justify-center',
                'focus:outline-none',
                isActive
                  ? 'text-sidebar-item-active-foreground hover:text-sidebar-item-active-foreground enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]'
                  : 'text-sidebar-action-icon enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))] hover:text-foreground',
              )
            : cn(
                'flex size-6 p-0 items-center justify-center',
                '[--button-face-bg:var(--cmd-palette-bg)] text-[var(--text-tertiary)]',
                '[--button-face-border:hsl(var(--sidebar-border))]',
                'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))] hover:text-foreground focus:outline-none',
              ),
        )}
      >
        {children}
      </Button>
    </Tip>
  );
}
