import { usePointerNavigationFocus } from './usePointerNavigationFocus';
import { LIVE_TASK_PRIORITY } from '@cindy/maker-shared/live-task-priority';
import { ResolvedProjectIcon } from './ResolvedProjectIcon';
import { SessionSnoozeAction, useSessionSnooze, type SnoozeAction } from './SessionSnoozeAction';
import { SessionTaskMenu } from './SessionTaskMenu';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  getSessionArchivedActivityAt,
  getSessionListActivityAt,
} from '@cindy/maker-shared/session-activity';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { TaskTagMenuSection, TaskTagEditor, TaskTagDots } from '@/features/task-tags/TaskTags';
import { Button } from '@/components/ui/button';
/**
 * SessionCard — sidebar-card-mode 下的单条会话卡片（SessionItem 的瀑布流形态）
 * ---------------------------------------------------------------------------
 * 设计来源：用户 Claude design 稿（XDT-sidebar-redesign，xdtsb-card 系）。
 * 视觉：白底 Card + 1px Board 圆角 12；卡片等高：标题 1 行且保持纯文字（悬停跑马灯
 *   展示全名，同列表行），摘要 / 最近消息固定占 2 行位（不足留空）；SessionStatusIcon
 *   （agent 标识 + running 呼吸 + attention 状态点 + 草稿铅笔）、自动化 / 远程 / worktree
 *   标识与时间统一放在底部 metadata 槽。
 *
 * 交互 100% 对齐 SessionItem（props 签名完全一致，sections 内按 cardMode 二选一渲染）：
 *   - 单击导航 / 双击重命名（标题原位变 input）
 *   - 右键 coordinate-anchored DropdownMenu（Pin/Rename/移动到项目/复制任务链接/新窗口/导出/Archive/Delete，
 *     archived / draft 变体同款分支）
 *   - hover 右上角仅 More（⋮）快捷钮；存档收进 ⋮ / 右键展开菜单的 Archive 项
 *     （卡片不再出现独立的存档快捷钮）。已归档卡片保留"取消归档"快捷钮。
 *   - list 变体保留标题左侧 SessionStatusIcon / 自动化前缀；card 变体标题不带前缀，
 *     状态 / Agent / 自动化图标留在底部 meta 行
 *   - remote 会话标识复用 RemoteProjectIcon,继续区分 device-link / ssh
 *   - matchIndices 模糊搜索高亮沿用 highlightSegments
 *
 * 布局：CardMasonry 响应式分栏——单列走 SortableList,侧栏拉宽时 2/3 列走
 * DraggableCardColumns 错落瀑布(每列独立 SortableJS 实例 + 跨列 group,多列也可整卡拖拽)。
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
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
import { usePrActions, usePrRefsForSession } from '@/contexts/PrRefsContext';
import { buildSessionInfoPieces, SessionInfoMeta, type SessionInfoPiece } from './SessionInfoMeta';
import { useTaskInfoWorktree, type SessionWorktreeInfo } from './sessionWorktreeInfo';
import { useWorktreeCreation } from '@/lib/worktreeCreationStore';
import type { SessionPrRef } from '@/lib/gitContext.types';
import { useTaskInfoFields } from '../hooks/useTaskInfoFields';
import { highlightSegments } from '../lib/highlightSegments';
import { useScrollActiveRowIntoView } from '../lib/scrollIntoNearestView';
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
import { SessionTooltip } from './SessionTooltip';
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
import { useRemoteSessionScheduleInfo } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useRemoteLeadWorkerRunning } from '../lib/sessionLampAggregation';
import { useSessionBoundSchedules } from '@/features/scheduler/lib/scheduleSessionBinding';
import {
  isSessionAutoContinueWaiting,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
} from './sidebarRightStatus';
import { useSidebarIssueConfirm } from './useSidebarIssueConfirm';
import { Tip } from '@/components/ui/tooltip';
import { BotFollowMark, useSessionFollowers } from '@/features/bots/BotFollowMark';
import { SidebarRightStatusIndicator } from './SidebarRightStatusIndicator';
import { shouldPrefetchSessionOnPointerDown } from './sessionSwitchPrefetch';
import { useCindyMakeActivity } from './useCindyMakeActivity';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS, SIDEBAR_LIST_ROW_HEIGHT_CLASS } from './listRowStyle';
import { CINDY_MAKE_SESSION_SOURCE } from '../../../../shared/cindyMakeSession';
import {
  finishSessionDrag,
  isSplitGroupDragSource,
  needsDedicatedSplitGroupDragHandle,
  startSessionDrag,
} from '../splitGroupDnd';

const log = createLogger('SessionCard');

const CARD_TITLE_STATUS_SLOT_CLASS =
  'inline-flex h-[1em] w-3 items-center justify-center align-[-0.08em]';
/** 卡片归档确认胶囊的尺寸类:胶囊本体与标题行里的隐形占位共用,保证宽度一致。 */
const CARD_ARCHIVE_CONFIRM_CLASS = 'w-max min-w-14 whitespace-nowrap';
const CARD_TITLE_META_SLOT_CLASS =
  'ml-1 inline-flex h-[1em] w-3 items-center justify-center align-[-0.08em]';

/**
 * 平台中立的“待用户交互”判定:直接读 maker session 状态(makerChatStore),不依赖
 * 只在 macOS Sonoma+ 可用的 Agent Island。返回精确待交互类型,非待交互态返回
 * ''(基本类型,适配 useSyncExternalStore 的稳定比较)。
 */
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

/** SessionCard 与 SessionItem 共用同一份 props 契约。
 *  variant:
 *    - 'card'(默认):白底描边卡片(瀑布流),标题 1 行 + 正文 2 行 + 右下角时间。
 *    - 'list':满宽扁平行(类 Telegram / 对话列表),无卡片描边底色;标题 + 右上角
 *      时间(hover 让位给操作按钮,逻辑同对话列表)+ 下方 2 行预览,更素雅。 */
export type SessionCardProps = SessionItemProps & {
  variant?: 'card' | 'list';
  /** list 变体:是否为列表首行——首行额外补一条顶部分割线(列表顶)。 */
  isFirst?: boolean;
  /** list 变体:下一行处于高亮(active/选中)时为 true——隐藏本行底部分割线,
   *  避免高亮圆角方块正上方露出这条线(它 = 高亮行的上沿)。 */
  hideBottomDivider?: boolean;
};

export const SessionCard = withSidebarNavigation<SessionCardProps>(function SessionCard({
  navigate,
  inboxMode = false,
  inboxRemoteRank,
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
  sharedTaskRole,
}: SessionCardProps & SidebarNavigationProps) {
  const { t } = useTranslation();
  const followers = useSessionFollowers(session);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const cindyMakePreparing = cindyMakeActivity === 'building' ? undefined : cindyMakeActivity;
  // mod+1..9 序号徽标:模块 store 按 sessionId 精准订阅,非按住态恒为 null。
  const ordinalBadge = useSessionOrdinalBadge(session.id);
  const ordinalBadgeLabel = navigationOnly ? null : ordinalBadge;
  const snoozeAction = useSessionSnooze(session);
  const canOpenTaskMenu = !navigationOnly || isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  // 灵动岛同源的 per-session 实时活动(执行中逐步活动 + 等待交互态)。
  const islandActivity = useAgentIslandActivity(session.id);
  // list 变体与文字模式共用右侧状态优先级:
  // error > awaiting > running > done > time。远程会话由被控端活动镜像覆盖
  // 本地 attention 链路，与 SessionItem 完全一致。
  // Orca Lead 另并入其 Worker 的出错 / 等待确认,见 lib/orcaLeadWorkerAttention.ts。
  const ownAttentionKind = useSessionAttentionKind(session.id);
  const orcaWorkerAttentionKind = useOrcaLeadWorkerAttentionKind(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, orcaWorkerAttentionKind);
  const isUrgentFromContext = useSessionAttentionUrgency(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, session.deviceLinkDeviceId);
  const remoteWorkerRunning = useRemoteLeadWorkerRunning(session.id, session.orcaRole === 'lead' ? session.deviceLinkDeviceId : undefined);
  const pluginPage = session.source === 'plugin-page';
  const [rowTooltipOpen, setRowTooltipOpen] = useState(false);
  const liveActivity = resolvePluginPageListActivity(session, session.deviceLinkDeviceId ? remoteActivity : islandActivity);
  const remoteSchedule = useRemoteSessionScheduleInfo(session.id, inboxMode ? session.deviceLinkDeviceId ?? null : undefined);
  const worktreeCreation = useWorktreeCreation(session.deviceLinkDeviceId ? undefined : session.id);
  const pendingIssueConfirm = useSidebarIssueConfirm(
    session.deviceLinkDeviceId || session.remoteHostId || navigationOnly ? undefined : session.id,
  );
  const sessionActivity = projectSidebarSessionActivity({
    interruption: session,
    pendingIssueConfirm,
    sessionId: session.id,
    title: session.title,
    recordStatus: session.status,
    liveActivity,
    attentionKind: inboxRemoteRank === undefined ? attentionKind : inboxRemoteRank === LIVE_TASK_PRIORITY.waiting ? 'awaiting' : undefined,
    isUrgentFromContext:
      (inboxRemoteRank === undefined && isUrgentFromContext) ||
      remoteSchedule?.hasUnreadFailedRun === true ||
      worktreeCreation?.status === 'failed',
    isRunning: session.deviceLinkDeviceId
      ? remoteActivity?.phase === 'running' || remoteWorkerRunning || inboxRemoteRank === LIVE_TASK_PRIORITY.running
      : isRunning || cindyMakeActivity != null || worktreeCreation?.status === 'creating',
    hasAttentionNotification: inboxRemoteRank === undefined
      ? hasAttentionNotification || orcaWorkerAttentionKind !== undefined || remoteSchedule?.hasUnreadRun === true
      : inboxRemoteRank === LIVE_TASK_PRIORITY.waiting || inboxRemoteRank === LIVE_TASK_PRIORITY.unread,
  });
  const leftIconRunning = sessionActivity.currentTurnActive === true;
  // 队列里还有没派发的消息 → 会话不是空闲：气泡已经标「排队中」，
  // 侧栏行不能按空闲渲染(同一个事实，两处一致)(#11299)。
  const hasQueuedInput = useSessionQueuedInput(session.id);
  const rightStatusKind = resolveSessionRowRightStatus(
    sessionActivity,
    hasQueuedInput,
    isSessionAutoContinueWaiting(session),
  );
  const isPinned = session.pinnedAt != null;
  const isEmpty = isEmptyDraftSession(session);
  const activityIso = inboxMode && session.status === 'archived'
    ? getSessionArchivedActivityAt(session)
    : getSessionListActivityAt(session);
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
        setMenuPos(null);
      }}
    />
  );
  const remoteWritesBlocked = isRemoteSessionWriteBlocked(session);
  const isAutomationGenerated = isAutomationGeneratedSession(session);
  const boundSchedules = useSessionBoundSchedules(session.id, session.deviceLinkDeviceId);
  const { fields: taskInfoFields } = useTaskInfoFields();
  const rowIdentity = resolveSidebarRowIdentity({
    session,
    taskInfoFields,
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
  // 自动化定时图标收进「任务信息 → 自动化图标」（默认关），普通列表与收件箱共用同一规则。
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
  const isArchived = session.status === 'archived';
  const offlineInboxIntent = useOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
  const canOfflineInboxQueue =
    inboxMode &&
    !navigationOnly &&
    Boolean(session.deviceLinkDeviceId) &&
    !isSharedTaskPeer(session.deviceLinkDeviceId ?? '') &&
    isRemoteSessionWriteBlocked(session);
  // Explicit archive of an offline computer's task is queued and replayed on reconnect.
  const canQueueOfflineArchive = !navigationOnly && canQueueOfflineSessionArchive(session);
  const pendingOfflineArchive = isArchived && canQueueOfflineArchive && isOfflineArchiveIntent(offlineInboxIntent);
  const hoverText = pluginPage
    ? session.pluginPageHoverText
    : pendingOfflineArchive && !inboxMode
      ? t('ccAgent.sidebar.inbox.pendingArchiveSync')
      : undefined;
  const canQuickArchive =
    !navigationOnly && !isArchived && !isEmpty && (!remoteWritesBlocked || canQueueOfflineArchive);
  const canInboxComplete =
    inboxMode && !navigationOnly && !isArchived && !isEmpty && (!remoteWritesBlocked || canOfflineInboxQueue);
  const showCardUnarchiveAction = isArchived && (!remoteWritesBlocked || pendingOfflineArchive);
  const showCardCompleteAction = canInboxComplete && inboxMode && !hideInboxActions;
  // 卡片/列表的正文固定给预览区域。list 保留实时执行文案,正文只用最近消息;
  // card + 置顶才用稳定任务摘要,完成后由 summary 更新。
  const bodyPreview = resolveSessionCardBody({
    variant,
    pinned: isPinned,
    summary: session.summary,
    preview: session.preview,
  });

  // awaiting 角标数据源:优先 Agent Island 的实时活动(mac);但 Agent Island 仅在
  // macOS Sonoma+ 可用(service 在其它平台 return null),故非 mac / 旧系统平台中立兜底
  // —— 直接读 maker session 的待交互态(makerChatStore,全平台同源),保证 awaiting
  // 角标不再只在 mac 显示(PR #246 review)。两边都给精确三态,沿用同一组 i18n。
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
  const runningDetail =
    previewActivity?.phase === 'running' && previewActivity.compactDetail
      ? previewActivity.compactDetail
      : null;
  const preparationText = cindyMakePreparing
    ? t('cindyMake.code.phases.' + cindyMakePreparing)
    : null;
  const listPreview = awaitingText ?? preparationText ?? runningDetail ?? bodyPreview;
  const cardPreview = awaitingText ?? preparationText ?? bodyPreview;
  // 任务信息复选(C / C' 期):卡片右下角信息槽内容,与整理菜单同源共享状态。
  const hasTitleMarks = !!session.tags?.length || (showTeammate && followers.length > 0);
  const cardPrRefs = usePrRefsForSession(session.id);
  const cardInfoPrRef = taskInfoFields.includes('pr') ? cardPrRefs[0] : undefined;
  const cardInfoWorktree = useTaskInfoWorktree(session, taskInfoFields.includes('worktree'));
  // 传 hasPrRef / hasWorktree 让它们参与「按勾选顺序」排列。
  const cardInfoPieces = buildSessionInfoPieces(
    session,
    taskInfoFields,
    activityIso,
    t,
    cardInfoPrRef != null,
    cardInfoWorktree != null,
  );
  // 勾选 pr 且行渲染时注册为 PR 消费者:注册即拉取(远程会话含引用补拉),
  // 此后 Provider 周期/聚焦统一刷新,失败自愈(与 SessionItem 同一条路径)。
  const { registerPrConsumer } = usePrActions();
  const wantsPrInfo = taskInfoFields.includes('pr');
  const remoteDeviceId = session.deviceLinkDeviceId;
  useEffect(() => {
    if (!wantsPrInfo) return undefined;
    return registerPrConsumer(session.id, remoteDeviceId);
  }, [wantsPrInfo, remoteDeviceId, session.id, registerPrConsumer]);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [archivePending, setArchivePending] = useState(false);
  const [shareExportOpen, setShareExportOpen] = useState(false);
  const confirmPillRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const { onClick: trackPointerNavigation, cancel: cancelPointerNavigation } =
    usePointerNavigationFocus(cardRef, isNavigationActive);
  const dragStartTargetRef = useRef<Element | null>(null);

  // 归档/删除前那次 dirty-worktree 预检要在 main 侧跑 git status,是"点了归档、
  // 卡片还没消失"里剩下的最大一块等待。亮出 Confirm 胶囊 / 打开菜单到用户点下去
  // 之间隔着一次反应时间,足够它跑完 —— 那一刻先发,执行时命中缓存。
  // 包在 setter 上而不是逐个 onClick:本卡片与下面的 compact 变体共用这个 setter。
  const prefetchRemovalPreflight = useCallback(() => {
    // The offline computer cannot answer; replay runs the real preflight on reconnect.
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

  // 运行结束:仅做一次卡片底色 settle 闪动作为完成提示。运行中的活动感由标题左侧
  // SessionStatusIcon 呼吸 + 底部短扫动进度条表达;完成提醒继续走 SessionStatusIcon 状态点(绿/蓝/红)。
  const prevRunningRef = useRef(isRunning);
  const [isSettling, setIsSettling] = useState(false);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;
    if (isRunning) {
      setIsSettling(false);
      return;
    }
    if (!wasRunning) return; // 本就空闲(初次挂载/未跑过)→ 不触发
    setIsSettling(true);
    const timer = setTimeout(() => setIsSettling(false), 900);
    return () => clearTimeout(timer);
  }, [isRunning]);
  // ── rename（与 SessionItem 同款防重复提交 ref） ──
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(displayTitle);
  const committedRef = useRef(false);

  // 置顶卡片/宽列表使用原生 Sortable DnD：同一整卡的 dragstart 同时写入分屏 MIME，
  // 由落点决定是侧栏内排序还是拖入右侧。普通 forceFallback 列表仍保留专用标题起手区；
  // ProjectNode 内的卡片已有 data-no-drag 祖先，因此子任务仍可整卡分屏拖拽。
  const [dragContainerState, setDragContainerState] = useState({
    inSortableContainer: true,
    sortableDragBlocked: false,
    nativeSortable: false,
  });
  useEffect(() => {
    const card = cardRef.current;
    setDragContainerState({
      inSortableContainer: Boolean(card?.closest('[data-sortable-id]')),
      sortableDragBlocked: Boolean(card?.closest('[data-no-drag]')),
      nativeSortable: Boolean(card?.closest('[data-sortable-native-dnd]')),
    });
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

  // raw 由 SessionRenameInput 传入:输入框当前文本(Magic 生成的标题也先填入输入框,用户 Enter 确认后才走到这里)。
  const commitTitle = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setIsEditing(false);
      if (remoteWritesBlocked) {
        if (trimmed && trimmed !== displayTitle) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        }
        return;
      }
      if (trimmed && trimmed !== displayTitle) {
        onRename(session.id, trimmed);
      }
    },
    [displayTitle, remoteWritesBlocked, session.id, onRename, t],
  );

  const handleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (isEditing) return;
      trackPointerNavigation(e);
      // 透传修饰键与按钮：常态主修饰键/中键新窗打开，Shift 或多选态下走多选，普通左键导航。
      onClick(session.id, {
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        button: e.button,
      });
    },
    [isEditing, onClick, session.id, trackPointerNavigation],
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
      });
    },
    [isEditing, onClick, session.id],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      // 已在编辑态时不重复进入:编辑器内部元素漏拦的 dblclick 冒泡到这里会
      // setEditValue 重置草稿(与 handleClick 的 isEditing 守卫对称)。
      if (isEditing || navigationOnly || e.shiftKey || isSidebarNewWindowActivation(e)) return;
      e.stopPropagation();
      e.preventDefault();
      if (remoteWritesBlocked) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      setEditValue(displayTitle);
      committedRef.current = false;
      setIsEditing(true);
    },
    [displayTitle, isEditing, navigationOnly, remoteWritesBlocked, t],
  );

  useScrollActiveRowIntoView(cardRef, isActive, { navigationOnly, inboxMode });

  // archive 两步确认生命周期（redesign 稿：3s 超时 + 点外面撤回）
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

  // ── menu handlers（与 SessionItem 等价） ──
  const handleRenameSelect = useCallback(() => {
    if (remoteWritesBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    setEditValue(displayTitle);
    committedRef.current = false;
    setIsEditing(true);
  }, [displayTitle, remoteWritesBlocked, t]);
  const handleArchiveSelect = useCallback(() => {
    if (remoteWritesBlocked && !canQueueOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'archive');
  }, [canQueueOfflineArchive, remoteWritesBlocked, session.id, onAction, t]);
  const handleUnarchiveSelect = useCallback(() => {
    if (remoteWritesBlocked && !pendingOfflineArchive) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'unarchive');
  }, [pendingOfflineArchive, remoteWritesBlocked, session.id, onAction, t]);
  const handleDeleteSelect = useCallback(() => {
    if (remoteWritesBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onAction(session.id, 'delete');
  }, [remoteWritesBlocked, session.id, onAction, t]);
  const handlePinSelect = useCallback(() => {
    if (remoteWritesBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onTogglePin(session.id, isPinned);
  }, [remoteWritesBlocked, session.id, isPinned, onTogglePin, t]);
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
    if (remoteWritesBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void window.electronAPI.maker.openSessionInNewWindow(session.id, session.deviceLinkDeviceId);
  }, [remoteWritesBlocked, session.deviceLinkDeviceId, session.id, t]);

  // 「导出会话…」——打成 .cshare 分享给同事。空草稿、remote / orca / device-link 会话不显示此入口
  // (转录在远端或协同关系不可移植，main 侧同样有双保险拒绝)。
  const handleExportShareSelect = useCallback(() => {
    setShareExportOpen(true);
  }, []);

  // 远程会话把归属设备冻进 `?device=`:发送时的引用解析不再依赖被控端此刻在线。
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

  // 单项「复制任务链接」:直接复制 cindy://session/<id> 深链。原「复制会话 ID」
  // 二级菜单(深度链接 / 仅 ID / Agent)已按产品决策收敛为这一项;不自带分隔线,
  // 分组由各使用点决定,避免菜单被切得过碎。
  const renderCopySessionIdSubmenu = (copyShortcut: string | undefined) => (
    <DropdownMenuItem onSelect={() => void handleCopyDeepLinkSelect()} className={MENU_ITEM_CLASS}>
      {t('ccAgent.sidebar.sessionMenu.copySessionLink')}
      {copyShortcut ? <DropdownMenuShortcut aria-hidden>{copyShortcut}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  );
  // Orca lead 可导出(整个协同随包);Worker 不进 sidebar,双保险仍排除。
  const canExportShare =
    !isEmpty &&
    !session.remoteHostId &&
    session.orcaRole !== 'worker' &&
    !session.deviceLinkDeviceId;

  const exportShareMenuItem = canExportShare ? (
    <DropdownMenuItem onSelect={handleExportShareSelect} className={MENU_ITEM_CLASS}>
      {t('ccAgent.sidebar.sessionMenu.exportShare')}
    </DropdownMenuItem>
  ) : null;

  // 「移动到项目」子菜单(main 既有功能;本次侧栏重设保留)。
  const canMoveToProject =
    Boolean(onMoveSession) &&
    !isEmpty &&
    !session.remoteHostId &&
    !session.deviceLinkDeviceId &&
    // Agent 在另一台电脑运行的任务也可移动：那台按任务 id 定址 Agent 工作区，与本机路径无关。
    session.status !== 'archived';

  const moveToProjectSubmenu = canMoveToProject ? (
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
        hasAttentionNotification={hasAttentionNotification}
        isActive={isActive}
        showAttentionDot={false}
      />
    </span>
  );

  // 自动化标识统一为 Timer；schedule 绑定态额外承载暂停等状态。card 变体移到
  // 底部 meta 行，list 变体沿用标题前缀。图标尺寸随所在行统一。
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

  // list 变体标题前缀:状态图标 + 自动化徽章 + 间隔(保持 main 既有行为不变)。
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

  const row = (
    <div
      ref={cardRef}
      data-session-id={session.id}
      // 多选范围选取靠 getVisibleSidebarSessionIds 扫 [data-sidebar-session-row][data-session-id];
      // 卡片也打这个标记,shift 范围选才能把卡片纳入"可见行"。
      data-sidebar-session-row={navigationOnly ? undefined : 'true'}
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
      onPointerOver={(event) => {
        setRowTooltipOpen(!isNestedSessionRowAction(event.target, event.currentTarget));
      }}
      onPointerLeave={() => setRowTooltipOpen(false)}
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
          });
        }
      }}
      onContextMenu={(e) => {
        if (isEditing) {
          // 同 SessionItem:编辑态放行系统可编辑菜单,但拦下冒泡,避免与滚动
          // 容器的空白处整理菜单叠弹(2026-08-13 实机回归)。
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!canOpenTaskMenu) return;
        if (!navigationOnly) prefetchRemovalPreflight();
        setMenuPos({ x: e.clientX, y: e.clientY });
      }}
      className={cn(
        // 侧栏任务本身是可点击导航。拖拽能力不改变 hover 光标；
        // grab 只在真正拖动中由 Sortable / 系统拖拽态负责。
        'group/card relative w-full overflow-hidden text-left cursor-pointer',
        variant === 'list'
          ? cn(
              // 扁平行(类 Telegram / 对话列表):无描边、无卡片底色,仅 hover/active 行底色。
              'rounded-lg',
              // active 描边用 inset shadow 而非真实 border(与 SessionItem 同款修法):
              // 列表行高由内容撑开,真实 border 只在选中时存在 → 该行凭空高 2px,
              // 把下方所有行整体推移,选中/取消时列表跳动(2026-08-12 用户反馈)。
              // inset shadow 画在盒内、不参与布局,行高与未选中时逐像素一致。
              isActive
                ? cn(SIDEBAR_LIST_ROW_ACTIVE_CLASS, '[--task-tag-ring-bg:hsl(var(--sidebar-item-active))]')
                : cn(
                    // 标签色球描边不随 hover 换色(同 SessionItem):半透明 hover 底
                    // 用作描边会透出色球本色,描边消失。
                    'hover:bg-sidebar-item-hover',
                    // 菜单开着时鼠标常会离开行,行底仍保持 hover 色。
                    menuPos !== null && 'bg-sidebar-item-hover',
                  ),
            )
          : cn(
              // 卡片:白底 + 描边 + 圆角。多列瀑布由 CardMasonry/DraggableCardColumns
              // 负责分配列;卡片等高:标题 1 行 + 正文固定 2 行位 + meta 行。
              'rounded-xl bg-[var(--surface-elevated)] border',
              isActive
                ? 'border-[var(--sidebar-item-active-border)] !bg-sidebar-item-active [--task-tag-ring-bg:hsl(var(--sidebar-item-active))] text-sidebar-item-active-foreground'
                : 'border-sidebar-border [--task-tag-ring-bg:var(--surface-elevated)] hover:!bg-sidebar-item-hover',
            ),
        // 多选选中态(与列表 SessionItem 同款):内描边软高亮,不与 active 互斥。
        isSelected && 'ring-1 ring-inset ring-[var(--focus-ring-soft)]',
        isSettling && !isActive && 'session-card--settle',
      )}
      aria-current={isActive ? 'page' : undefined}
      aria-selected={isSelected || undefined}
      {...themeDecorRowProps(isActive)}
    >
      {variant === 'list' ? (
        // ── list 变体:扁平 Telegram 风行 ── 第 1 行标题 + 右上角时间(hover 让位
        // 给 More/Archive 操作钮,逻辑同对话列表);下方最多 2 行预览。无卡片描边底色。
        <div className={cn('relative pl-3 pr-2.5 py-2', SIDEBAR_LIST_ROW_HEIGHT_CLASS)}>
          {/* 浅分割线:左右内缩,短于圆角高亮方块、不触其圆角。有左轨图标时左端对齐正文起点
              (34px = 12px pl-3 + 16px 图标 + 6px 间距),避免横线从左轨图标下穿过。本行高亮
              (active/选中/hover)时整条隐藏——不在圆角方块上/下方露出横线。 */}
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
            {/* 标题槽固定 22px，对齐文字模式 14px 标题的一行高。改名框本身是 24px，
                编辑时绝对定位居中覆盖文字槽位，不参与布局计算，避免整条任务被撑高。
                状态 / Agent / 自动化图标始终留在文字槽左侧，编辑态也不改变标题起点。 */}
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
                    // Esc 取消视为终态:置 committedRef 拦掉 input 卸载触发的 blur 提交
                    // 与生成中迟到的 AI 结果(Codex review P2:取消后不应再被 AI 改名)。
                    committedRef.current = true;
                    setIsEditing(false);
                  }}
                  containerClassName="relative min-w-0 flex-1 self-stretch"
                  inputClassName="absolute inset-x-0 top-1/2 h-6 -translate-y-1/2 text-sm font-medium text-foreground"
                  activeForeground={isActive}
                />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <SidebarTitleMarquee
                    title={displayTitle}
                    className={cn(
                      'text-sm font-medium leading-[1.3]',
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
                  {/* 任务标签常显、紧跟标题，不属于任务信息复选。 */}
                  <TaskTagDots tags={session.tags} />
                  {showTeammate && <BotFollowMark followers={followers} />}
                  {showTaskOriginMark && (
                    <SessionOriginMark
                      session={session}
                      isActive={isActive}
                      suppressTaskOrigin={showTeammate && followers.length > 0 && Boolean(session.createdBySession?.botId)}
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
                  {/* Agent 在另一台电脑运行(任务在本机)的标识在 Agent 图标上(信号波纹)。 */}
                  {showInlineProjectIcon || showInlineProjectName ? (
                    <span
                      title={sourceLabel}
                      data-project-source
                      className={cn(
                        'inline-flex min-w-0 items-center gap-1 text-xs font-normal',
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

            {/* 时间槽位:hover/菜单打开让位给 More/Archive(逻辑同对话列表)。
                Agent 身份图标留在标题左侧，状态指示器改由下方右下角承担。 */}
            {!isEditing && (
              <TimeActionsSlot
                snoozeAction={snoozeAction}
                session={session}
                inboxMode={inboxMode}
                hideInboxActions={hideInboxActions}
                navigationOnly={navigationOnly}
                pieces={cardInfoPieces}
                prRef={cardInfoPrRef}
                worktree={cardInfoWorktree ?? undefined}
                isActive={isActive}
                isArchived={isArchived}
                canQuickArchive={canQuickArchive}
                canInboxComplete={canInboxComplete}
                canSnoozeOverride={canOfflineInboxQueue}
                archivePending={archivePending}
                setArchivePending={beginArchivePending}
                confirmPillRef={confirmPillRef}
                menuOpen={menuPos !== null}
                onOpenMenu={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  prefetchRemovalPreflight();
                  setMenuPos({ x: rect.left, y: rect.bottom + 2 });
                }}
                onArchiveNow={() => onAction(session.id, 'archive-now')}
                onComplete={() => {
                  if (!canOfflineInboxQueue) prefetchRemovalPreflight();
                  onAction(session.id, 'complete');
                }}
                canUnarchive={!remoteWritesBlocked || pendingOfflineArchive}
                onUnarchive={handleUnarchiveSelect}
                yieldToOrdinalBadge={ordinalBadgeLabel != null}
                ordinalBadgeLabel={ordinalBadgeLabel}
              />
            )}
          </div>

          {/* 预览区——固定 1 行高度(标题 1 行 + 此 1 行 = 列表行统一两行高;运行 /
              非运行、内容长短都不变,始终渲染占位)。等待交互 TapTap 蓝高亮
              (--card-status-awaiting),其余状态统一走次级色。 */}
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
              className="absolute right-2.5 bottom-2"
            />
          )}
        </div>
      ) : (
        <div className="relative flex h-full flex-col px-2.5 pt-2 pb-2">
          {/* 右上角 hover 操作钮(More + Archive/Undo);archivePending 时换成红色确认胶囊。
            时间在右下角(见下),操作钮放右上角空位、不和时间挤在一起。
            收件箱模式下不显示 More / 归档；置顶区与进行中分区进一步隐藏稍后处理和完成，仅已归档项保留取消归档。 */}
          {showCardHoverActions && (
            <div
              className={cn(
                // peer:标题行按操作钮自身的 focus-within 让位,与其显隐条件一致。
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
                    setMenuPos({ x: rect.left, y: rect.bottom + 2 });
                  }}
                >
                  <EllipsisVertical size={13} strokeWidth={2} />
                </CardAction>
              )}
              {showCardUnarchiveAction ? (
                <CardAction
                  label={t('ccAgent.sidebar.sessionMenu.unarchive')}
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

          {/* 卡片标题始终保留原来的流式盒子；编辑时只把原标题隐藏，并以绝对定位的
            24px 输入框覆盖。这样标题行维持原高度，也不会凭空多出状态图标。 */}
          <div
            data-split-group-drag-handle={splitDragHandleActive ? 'true' : undefined}
            data-no-drag={splitDragHandleActive ? 'true' : undefined}
            draggable={splitDragHandleActive}
            className={cn(
              'relative flex items-start',
              // 右上操作钮浮在内容上方:浮出时标题行右侧让出操作钮宽度(两枚固定
              // 24px 图标钮),标题让位:跑马灯在让出的宽度内带完全名,紧跟标题的
              // 标签色球也不被盖住。让位条件与操作钮
              // 显隐同源(卡片 hover / 操作钮自身 focus-within / 菜单);卡片本身获得
              // 焦点时操作钮不显示,也不让位。确认胶囊宽度随语言变化,另由下方同款
              // 隐形占位按实际宽度让位。
              showCardHoverActions &&
                (menuPos !== null
                  ? (inboxMode ? 'pr-7' : 'pr-14')
                  : inboxMode
                    ? 'group-hover/card:pr-7 peer-focus-within/card-actions:pr-7'
                    : 'group-hover/card:pr-14 peer-focus-within/card-actions:pr-14'),
            )}
          >
            {/* 标题单行:与列表行同一个跑马灯,平时省略号,悬停卡片且溢出时横向带过全名。 */}
            <div
              className={cn('min-w-0', isEditing && 'invisible')}
              style={{ textIndent: 0, paddingLeft: 0 }}
            >
              {/* 编辑时换成同字号的纯文本占位:跑马灯轨道自带 visibility:visible,
                会穿透外层 invisible,从透明输入框下透出旧标题。 */}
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
            {/* 任务标签与「伙伴在跟进」常显、紧跟标题；标题单行截断时不被裁掉。 */}
            {!isEditing && hasTitleMarks ? (
              <span className="flex h-[1.22em] shrink-0 items-center gap-1.5 text-12">
                <TaskTagDots tags={session.tags} />
                {showTeammate && <BotFollowMark followers={followers} />}
              </span>
            ) : null}
            {/* 归档确认胶囊的隐形同款占位:与胶囊同文案同样式,按实际宽度让位。
                外包零高度容器只取宽度,不撑高单行标题,确认态卡片高度与瀑布流不动。 */}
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
                  // Esc 取消视为终态:置 committedRef 拦掉 input 卸载触发的 blur 提交
                  // 与生成中迟到的 AI 结果(Codex review P2:取消后不应再被 AI 改名)。
                  committedRef.current = true;
                  setIsEditing(false);
                }}
                containerClassName="absolute inset-x-0 top-1/2 -translate-y-1/2"
                inputClassName="h-6 text-12 font-semibold text-foreground"
                activeForeground={isActive}
              />
            )}
          </div>

          {/* 预览:等待交互文案优先,否则显示稳定任务总结 / 最近消息。图标全部下沉到底部 meta 行,
            此处只放正文文字。固定占 2 行高度(2 × leading 1.4 = 2.8em),不足 2 行或无正文时留空。 */}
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

          {/* 底部 meta 行(评审定稿):标题 / 正文之后另起整整一行。
            左侧图标簇——状态/agent 图标(含运行呼吸 + 需关注红点 + 草稿)、定时任务标识、
            远程业务标识、worktree;右下角业务时间。中间空位自然由图标簇与时间撑开。 */}
          <div
            className={cn(
              'mt-1.5 flex items-center gap-1.5',
              'text-11 font-medium leading-none tabular-nums',
              isActive ? 'text-sidebar-item-active-foreground' : 'text-[var(--text-tertiary)]',
            )}
          >
            <SessionStatusIcon
              hideHarness={!showHarness}
              identityIcon={cardIdentityIcon}
              identityIconKind={leftIdentityIconKind}
              session={session}
              isRunning={leftIconRunning}
              isAttached={isAttached}
              hasAttentionNotification={hasAttentionNotification}
              isActive={isActive}
              size={11}
            />
            {renderAutomationMeta(11)}
            {showTaskOriginMark && (
              <SessionOriginMark
                session={session}
                isActive={isActive}
                size={11}
                suppressTaskOrigin={showTeammate && followers.length > 0 && Boolean(session.createdBySession?.botId)}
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
            {/* 任务信息复选:卡片版右下角与 list/text 同源;默认仅 time 与旧渲染等价。 */}
            <SessionInfoMeta
              pieces={cardInfoPieces}
              prRef={cardInfoPrRef}
              worktree={cardInfoWorktree ?? undefined}
              isActive={isActive}
              className={cn(
                'ml-auto shrink-0 text-11 font-medium leading-none',
                !isActive && 'text-[var(--cmd-palette-item-meta)]',
              )}
            />
          </div>
        </div>
      )}

      {/* mod+1..9 序号徽标(按住修饰键浮现,见 sessionOrdinalBadges):贴右上
          时间槽位置(TimeActionsSlot 同步让位),卡片多行故不垂直居中;z-20
          压过 hover 操作钮,pointer-events-none 不挡点击。前景色与时间同色系,
          kbd 内 text-current + currentColor 底自动跟随。编辑态让位给重命名
          输入框。 */}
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

      {/* 右键菜单——与 SessionItem 同款 coordinate-anchored DropdownMenu */}
      {canOpenTaskMenu && !isEditing && (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) setMenuPos(null);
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
            session={session} open={menuPos !== null} sideOffset={2} writeBlocked={remoteWritesBlocked}
            returnFocus={() => cardRef.current?.focus()}
            onRename={handleRenameSelect} onPin={handlePinSelect}
            onArchive={handleArchiveSelect} onUnarchive={handleUnarchiveSelect} onDelete={handleDeleteSelect}
            onOpenInNewWindow={handleOpenInNewWindowSelect}
            openInNewWindowShortcut={t(getSidebarNewWindowShortcutKey())}
            showActiveTaskShortcuts={isActive}
            archiveShortcutEnabled={!inboxMode}
            move={moveToProjectSubmenu} tags={renderTagMenu} copy={renderCopySessionIdSubmenu} exportShare={exportShareMenuItem}
          />
        </DropdownMenu>
      )}

      {tagEditorOpen && <TaskTagEditor session={session} onClose={() => setTagEditorOpen(false)} />}

      {shareExportOpen && (
        <SessionShareExportDialog
          open={shareExportOpen}
          sessionId={session.id}
          onOpenChange={setShareExportOpen}
        />
      )}
    </div>
  );
  const tooltipMeta = {
    session,
    sourceLabel,
    hasAutomation: boundSchedules.length > 0 || isAutomationGenerated,
    followerNames: followers.length > 0 ? followers.map((bot) => bot.name) : undefined,
  };
  return (
    <SessionTooltip
      sessionId={session.id}
      prRefs={cardPrRefs}
      isAutomationSession={isAutomationGenerated && !insideAutomationGroup}
      hoverText={hoverText}
      meta={tooltipMeta}
      controlledOpen={rowTooltipOpen}
      onOpenChange={setRowTooltipOpen}
    >
      {row}
    </SessionTooltip>
  );
});

/** 右上角时间槽位——card / list 变体共用。默认显示 [worktree + 时间];hover/菜单打开
 *  时整组让位给操作按钮(More + Archive/Undo),archivePending 时显示红色二次确认胶囊。
 *  交互逻辑与对话列表(SessionItem)一致。Agent 身份 / 草稿由左侧 SessionStatusIcon 承担；
 *  list 的右下状态指示器由 SidebarRightStatusIndicator 单独承担。 */
function TimeActionsSlot({
  snoozeAction,
  session,
  inboxMode = false,
  hideInboxActions = false,
  navigationOnly = false,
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
  navigationOnly?: boolean;
  snoozeAction?: SnoozeAction;
  pieces: readonly SessionInfoPiece[];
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
  /** Inbox: one-click Done (archives; the dirty-worktree confirmation still applies). */
  onComplete: () => void;
  onUnarchive: () => void;
  /** mod+1..9 序号徽标出现时让位:徽标独占右缘,不与时间/badge 并排。 */
  yieldToOrdinalBadge?: boolean;
  ordinalBadgeLabel?: string | null;
}) {
  const { t } = useTranslation();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const actionsOpen = menuOpen || snoozeOpen;
  const canSnooze = inboxMode && !hideInboxActions && !isArchived && (canUnarchive || canSnoozeOverride) && !!snoozeAction;
  const showUnarchiveAction = isArchived && canUnarchive;
  const showCompleteAction = canInboxComplete && inboxMode && !hideInboxActions;
  const showArchiveAction = canQuickArchive && !inboxMode;
  const hasHoverActions =
    !navigationOnly &&
    (!inboxMode || canSnooze || showUnarchiveAction || showCompleteAction);
  return (
    <div className="group/slot relative ml-auto flex h-[22px] shrink-0 items-center justify-end">
      <div className="grid h-[22px] grid-cols-[max-content] items-center justify-items-end">
        {/* 默认内容:worktree + 信息槽;hover / 菜单打开 / archivePending 时淡出让位给操作钮。 */}
        <div
          className={cn(
            // duration 与操作钮的渐显同拍(120ms),让位/回归一进一出同步。
            'col-start-1 row-start-1 flex items-center gap-1 transition-opacity duration-[120ms]',
            hasHoverActions && !archivePending &&
              'group-hover/card:opacity-0 group-hover/card:w-0 group-hover/card:overflow-hidden group-focus-within/slot:opacity-0 group-focus-within/slot:w-0 group-focus-within/slot:overflow-hidden',
            ((hasHoverActions && actionsOpen) || yieldToOrdinalBadge) && 'opacity-0 w-0 overflow-hidden',
            // 确认胶囊覆盖同一槽位时立即隐藏日期，避免 120ms 淡出期间文字叠在一起。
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
              {(!inboxMode || canSnooze) && <span className="size-5 shrink-0" />}
              {showUnarchiveAction || showCompleteAction || showArchiveAction ? (
                <span className="size-5 shrink-0" />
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
                  label={t('ccAgent.sidebar.sessionMenu.unarchive')}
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
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 卡片右上角 hover action 钮；list 变体复用文字模式的轻量行内按钮。 */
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
