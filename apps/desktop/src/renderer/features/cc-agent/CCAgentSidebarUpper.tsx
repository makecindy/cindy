import { readBindingActionState } from './lib/sessionBindingAction';
import { projectKeyForDeepLink } from '../../../shared/projectKeys';
import { isUnknownRunNowOutcome } from '@/features/scheduler/lib/runNowOutcome';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useHeaderProjectMenu, useProjectSettings, setProjectSettings } from '@/state/headerProjectMenu';
import { rememberDeviceTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { HeaderProjectDropdown } from './sidebar/HeaderProjectDropdown';
import { InboxUnreadReporter, useTaskListMode } from '@/hooks/useTaskListMode';
import {
  useTaskCreatorIndex,
  useTaskCreatorOptions,
} from '@/features/bots/botFollowScopes';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { RailPanelSection } from './sidebar/railPanelStore';
import { isForegroundComposerEscapeLayer, registerComposerEscapeLayer } from '@/components/chat/composerEscapeLayers';
import { Button } from '@/components/ui/button';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';
/**
 * CCAgentFeature 的 Sidebar 上半内容。
 * ---------------------------------------------------------------------------
 * 产品版本：对齐 ccagent-projects-sidebar V1.7（F-PJ-1~7 P0）。
 *
 * Sidebar 上半三层结构：
 *   1. Top Actions     — "+ New" 按钮
 *   2. Sidebar Scroll  — Pinned 段 + Projects 段（含 Unclassified + Project 树）
 *   3. Section Title 由各段组件自带（"Pinned" / "Projects"）
 *
 * 折叠态：只显示 + 图标，列表整块隐藏。
 *
 * v12 (2026-04-20): Search 入口整块移除（暂无搜索功能，避免空 UI 占位）。
 *
 * F-SB-7: Session 状态指示器（运行态 + 完成通知）保持不变；
 * F-PJ-1~7：分组数据来自 useProjectGroups + useCollapsedProjects。
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import type { SchedulerEvent } from '@cindy/maker-scheduler';
import { createPortal } from 'react-dom';
import {
  Archive,
  Bot,
  ChevronRight,
  CircleAlert,
  CirclePlus,
  Folder,
  Hammer,
  Loader2,
  Settings,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { useNavigate, useMatch, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { isTeammateOwnInboxTask } from '@cindy/maker-shared/live-task-priority';

import { cn } from '@/lib/utils';
import { useStableCallback } from '@/hooks/useStableCallback';
import { provisionalDraftTaskId, subscribeProvisionalDraftTask } from './provisionalDraftTask';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { useCCSessions, useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { useModifierHold } from '@/hooks/useModifierHold';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { getAppShortcutCombos, getAppShortcutPlatform } from '@/lib/appShortcutStore';
import {
  formatAppShortcutCombo,
  matchesKeyboardEvent,
  SWITCH_SESSION_SHORTCUT_IDS,
} from '../../../shared/appShortcuts';
import { WORKLOUDER_CREATOR_LIT_TASK_KEY_COUNT } from '../../../shared/workLouderCodex';
import { setSessionOrdinalBadges } from './sidebar/sessionOrdinalBadges';
import { useOwnTopNavScrollableRows, useSidebarCollapsedState } from '../feature-context';
import { SidebarRailNavigation, SidebarTopNav } from '@/components/sidebar/SidebarTopNav';
import { SidebarFilterPopover, type SidebarPluginHarness } from './sidebar/SidebarFilterPopover';
import { PluginSessionCatalog } from './sidebar/PluginSessionIcon';
import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { MainListScopeHeader } from './sidebar/MainListScopeHeader';
import { aggregateDeviceLamps } from './sidebar/deviceChips';
import { DeviceLampsContext } from './sidebar/deviceLampsContext';
import { useSidebarDeviceView } from './sidebar/deviceViewPrefs';
import { useEnvironmentHealthAlerts } from './sidebar/useEnvironmentHealthAlerts';
import { SharedTasksSection } from '@/features/device-link/SharedTasksSection';
import { TeammatesSection } from '@/features/bots/TeammatesSection';
import { preloadBotChatRoute } from '@/features/bots/botRoutePreload';
import { TeammateSearchResults, useTeammateSearchMatches } from '@/features/bots/TeammateSearchResults';
import { useNavigationAttention } from '@/lib/navigationAttentionStore';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { CountBadge } from '@/components/ui/badge';
import { useViewedBotSessionId } from '@/features/bots/useViewedBotSessionId';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { sharedTaskErrorKey } from '@/features/device-link/sharedTaskCompatibility';
import { isSharedTaskPeer } from '@cindy/device-link';
import { stripTrailingPathSeparators } from '../../../shared/pathText';
import {
  SessionAttentionUrgencyProvider,
  useSessionAttentionUrgencySet,
} from './contexts/SessionAttentionUrgencyContext';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useConfirmTaskArchive } from './hooks/useConfirmTaskArchive';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip, Tooltip } from '@/components/ui/tooltip';
import { isRemoteSessionDeletionUnknown } from '@cindy/device-link';
import * as sessionService from '@/lib/sessionService';
import { makerChatStore } from '@/lib/makerChatStore';
import { discardDraft as discardComposerDraft } from '@/lib/composerDraftStore';
import { cleanupSessionLayoutPrefs } from '@/lib/sessionLayoutPrefs';
import {
  deleteWorktreeWarningKey,
  resolveWorktreeRemovalPreflight,
  summarizeWorktreesForRemoval,
  type DeleteWorktreeWarningKey,
} from '@/lib/worktreeRemovalWarning';
import { isOrdinaryViewedSessionSource, useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import { useAttachedSessionIds } from '@/hooks/useAttachedSessionIds';
import {
  BOT_GROUP_LANE_SESSION,
  botOwnedSessionNotificationTitle,
  findSessionNotificationSession,
  isReviewSessionNotificationTarget,
  isBackgroundTaskNotificationTarget,
  sendSessionEventNotification,
} from '@/lib/sessionEventNotification';
import { isReviewSessionSource } from '../../../shared/sessionSource';
import type { Session } from '@/lib/ccAgent.types';
import {
  clearSystemSessionAttention,
  useSessionAttentionSnapshot,
  useViewedSessionSource,
} from '@/lib/sessionAttentionStore';
import {
  findOrcaLeadSessionIdForWorker,
  formatOrcaWorkerNotificationTitle,
  pendingOrcaWorkerQuestion,
  mergeOrcaLeadNotifications,
  shouldNotifyOrcaWorkerEvent,
  useOrcaLeadWorkerAttention,
  useSessionAttentionKindsWithOrcaLeads,
} from './lib/orcaLeadWorkerAttention';
import { patchDraft as patchNewMakerDraft } from '@/state/newMakerDraft';
import {
  consumePendingProjectFocus,
  markProjectLocated,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';
import {
  requestConversationSearch,
  useConversationSearchRequest,
} from '@/state/conversationSearchRequest';
import { searchDevicesFromSwitcher } from '@/lib/conversationSearchFanout';

import { emitRefresh, onPatch } from '@/lib/sessionsBus';

import { useProjectGroups } from './hooks/useProjectGroups';
import { useProjectAliases } from './hooks/useProjectAliases';
import { useCollapsedProjects } from './hooks/useCollapsedProjects';
import { useSessionDisplayRunningState } from './hooks/useSessionDisplayRunningState';
import { useOrcaWorkerAttentionWatcher } from './hooks/useOrcaWorkerAttentionWatcher';
import { useMarkSessionsRead } from './hooks/useMarkSessionsRead';
import { markScheduleRunsReadAndSync } from '../scheduler/lib/scheduleRunReadSync';
import { markCompletedTaskHandled, shouldKeepCompletedTaskActive } from './lib/taskInboxCompletion';
import { scrollProjectGroupIntoView, useMarkActiveTaskUnpinned } from './lib/scrollIntoNearestView';
import { usePublishedAutomationScheduleSessionIndex } from './hooks/useAutomationScheduleSessionIndex';
import { useSessionLifecycleActions } from './hooks/useSessionLifecycleActions';
import { useSidebarFilter, useSidebarFilterGc, type UseSidebarFilterReturn } from './hooks/useSidebarFilter';
import { useHiddenProjects, type UseHiddenProjectsReturn } from './hooks/useHiddenProjects';
import {
  deviceLinkProjectKey,
  buildPersistentLocalProjects,
  filterPersistentLocalProjectsByLastActivity,
  normalizeProjectKey,
  normalizeWorkingDir,
  projectIdentityKey,
  projectIdentityKeyForSession,
  pinnedSessionIdsInDisplayOrder,
  persistentProjectMatchesVendor,
  withProjectSessions,
  type PersistentLocalProject,
  type ProjectNode,
} from './lib/projectGrouping';
import { projectDisplayLabelWithMachine } from './lib/remoteProjectIdentity';
import { useSessionGroupArchive } from './hooks/useSessionGroupArchive';
import { useBulkSessionArchive } from './hooks/useBulkSessionArchive';
import { cutoffForLastActivity, filterSidebarTasks } from './lib/sidebarTaskFilters';
import { matchesSidebarSessionStatus } from './lib/sidebarSessionStatusFilter';
import { observeSidebarTaskChanges } from './lib/sidebarTaskObserver';
import {
  createSidebarTaskPublisher,
  type SidebarTaskPublisher,
} from './lib/sidebarTaskPublication';
import { sortProjectsForSidebar, sortSessionsForSidebar } from './lib/sidebarProjectSorting';
import { resolveDisplayedProjectOrder } from '@cindy/maker-shared/project-order-sync';
import {
  controllerManualOrderForDevice,
  projectOrderWriteScopeForSelection,
  useLocalHostProjectOrder,
  useRemoteHostProjectOrders,
} from './hooks/useRemoteHostProjectOrders';
import { isOrcaWorkerSession, orcaWorkerSessionRoute, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  buildProjectKeyComparisonSet,
  findProjectRepresentativeKey,
  isProjectHidden,
  projectKeyComparisonSetHas,
  sidebarSessionsWithHiddenProjectsAsDialogues,
  visibleSidebarProjects,
  withoutTeammateProjectsElsewhere,
} from './lib/sidebarProjectVisibility';
import {
  registerSidebarProjectRestoreHandler,
  restoreSelectedHiddenProject,
} from './lib/sidebarProjectRestore';
import { PinnedSection, type PinnedSidebarEntry } from './sidebar/sections/PinnedSection';
import { ProjectSettingsDialog } from './sidebar/ProjectSettingsDialog';
import { ProjectNode as ProjectNodeView } from './sidebar/sections/ProjectNode';
import { compareDialogueSessions, type DialogueSortBy } from './sidebar/sections/DialogueSection';
import { hasSettledOnlineDeviceSection } from './lib/mainListModel';
import { sidebarPriorityContext, useRemoteSidebarWaitingRows } from './lib/sidebarPriorityContext';
import {
  holdSidebarViewedPriority,
  ProjectsSection,
  SessionGroupNode,
  viewedPriorityHold,
} from './sidebar/sections/ProjectsSection';
import { advanceViewedPriorityHold, partitionCindyMakeSessions, sortSessionsForMainList } from './lib/mainListModel';
import { toStoredSessionTitle } from './lib/sessionDisplayTitle';
import {
  getVisibleInboxTargets,
  getVisibleSidebarSessionIds,
  isSessionRemovalRouteCurrent,
  pickSessionIdAfterRemoval,
} from './lib/sessionRemovalNavigation';
import { onRequestSessionSwitch, pickAdjacentSessionId } from './lib/sessionSwitchCommands';
import {
  unreadSuccessScheduleRunIds,
  type AutomationScheduleAction,
  type AutomationScheduleSessionInfo,
  type AutomationSessionGroup,
} from './lib/automationSidebarGrouping';
import {
  getSessionDeviceId,
  remoteProjectsStore,
  useRemoteScheduleIndex,
  useRemoteUnreadScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { resolveCollapsedProjectAttentionTone } from './sidebar/projectCollapsedAttention';
import { WorkdirBrowseSidebar } from './workdir-browse/WorkdirBrowseSidebar';
import {
  buildDocModeSwitchProjects,
  projectFilesRoute,
  resolveDocModeFilesSession,
} from './workdir-browse/lib/docModeSwitchProjects';
import { ConversationSearchBox, SearchResultsBody } from './sidebar/ConversationSearchBox';
import {
  CONVERSATION_SEARCH_KEEPALIVE_SELECTOR,
  createSearchResultTaskMenuActions,
  type SearchResultTaskMenuActions,
} from './sidebar/SearchResultTaskMenu';
import { useConversationSearchContext, useSidebarSearchSources } from './sidebar/conversationSearchContext';
import {
  SidebarIconButton,
  SIDEBAR_RAIL_ICON_BUTTON_CLASS,
} from '@/components/sidebar/SidebarIconButton';
import { RailNav } from './sidebar/RailNav';
import { aggregateSessionLamps, remoteLampOf } from './lib/sessionLampAggregation';
import {
  panelHasBlockingOverlay,
  panelHasEditingFocus,
  railPanelStore,
} from './sidebar/railPanelStore';
import { SessionEntryList } from './sidebar/SessionEntryList';
import { getInboxWorkingRow } from './sidebar/inboxWorkingRegistry';
import { sessionRowKey } from './sidebar/sessionRowKey';
import { useInboxUnread } from './sidebar/useInboxUnread';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  getDialogueCollapseLimit,
  getProjectCollapseLimit,
  getProjectSessionCollapseLimit,
} from './lib/sidebarCollapseConfig';
import { getSessionListCollapseView } from './lib/sessionListCollapse';
import { type SessionClickModifiers } from './sidebar/SessionItem';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import {
  openTargetInNewWindow,
  resolveRailPanelClickModifiers,
  resolveSidebarSessionClickAction,
} from '@/lib/sidebarNewWindowActivation';
import { sessionMoveFailureFeedback } from '../../../shared/worktreeMoveGuardError';
import type { CreateProjectFromTaskResult } from '../../../shared/projectsRoot';
import { NewProjectFromTaskDialog } from './sidebar/NewProjectFromTaskDialog';
import {
  askRunningTaskMove,
  isTaskTurnRunning,
  moveTaskAfterTurn,
  taskMoveMembers,
  taskMoveTargetName,
} from './sidebar/runningTaskMove';
import { moveTaskNow } from './sidebar/taskMoveDispatch';
import type { SessionMoveTarget } from './sidebar/sessionMoveTarget';
import {
  sidebarContentFilterCount,
  DIALOGUE_FILTER_KEY,
  projectFilterIncludes,
  buildManualPinnedReorder,
  harnessFilterPredicate,
  isPluginHarnessKey,
  sessionHarnessKey,
} from './hooks/helpers/sidebarFilterCore';
import {
  activePinnedSidebarEntryIds,
  buildPinnedSidebarRank,
  pinnedProjectEntryId,
  sortPinnedSidebarEntries,
  pinnedSidebarEntryComparisonKey,
  projectKeyFromPinnedEntryId,
} from './lib/pinnedSidebarOrder';
import { createLogger } from '@/lib/logger';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { prefetchDeviceCapabilities } from '@/hooks/useAgentCapabilities';
import { prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import {
  evictDeviceGitSafetySettings,
  prefetchDeviceGitSafetySettings,
} from '@/hooks/useGitSafetySettings';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import {
  requestRemoteSessionStatus,
  useRemoteArchivedFailedDeviceIds,
  useRemoteArchivedLoadedDeviceIds,
  useRemoteArchivedLoadingDeviceIds,
  useRemoteDevices,
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import {
  selectVisibleSessions,
  setSelectedMachineIdTransient,
  MACHINE_ALL,
  MACHINE_LOCAL,
} from '@/features/device-link/selectedMachineStore';
import {
  isDeviceLinkWriteBlocked,
  isRemoteSessionWriteBlocked,
} from './lib/remoteSessionWriteGuard';
import {
  getOfflineInboxIntent,
  queueOfflineInboxComplete,
  removeOfflineInboxIntent,
} from '@/features/device-link/offlineInboxIntentsStore';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { canQueueOfflineSessionArchive } from './lib/offlineSessionArchive';
import {
  selectRemoteSessionBootstrapFailures,
  selectRemoteSessionBootstrapLoadingDevices,
  useEffectiveSelectedMachineId,
  useRemoteSessionBootstrapFailures,
  useRemoteSessionBootstrapLoading,
  useRemoteSessionBootstrapLoadingDevices,
  useSelectedMachinePlaceholder,
  useSwitcherDevices,
} from '@/features/device-link/useMachineSwitcher';
import { buildSidebarDeviceIndex } from './lib/sidebarDeviceGrouping';
import {
  useDeviceLinkDeviceListSettled,
  useDeviceLinkDeviceListRequestState,
} from '@/features/device-link/useDeviceLinkDeviceList';
import {
  useDeleteScheduleWithSessions,
  type DeletedScheduleGeneratedSessionResult,
} from '@/features/scheduler/hooks/useDeleteScheduleWithSessions';
import {
  loadActiveBoundSchedules,
} from '@/features/scheduler/lib/archiveScheduleWarning';
import { resolveDialogueDeviceTarget, type DialogueDeviceTarget } from './lib/dialogueCreateTarget';
import { makeDialogueNewMakerRouteState } from './lib/newMakerRouteState';
import { makeGenericNewMakerRouteState } from './lib/genericNewMakerRouteState';
import {
  isNewWindowClickModifier,
  openNewTaskInNewWindow,
} from './lib/newTaskSecondaryWindow';
import { useNewTaskWindowContextMenu } from '@/components/sidebar/useNewTaskWindowContextMenu';

const log = createLogger('CCAgentSidebarUpper');
// perf-baseline(与 MessageStream 的 perf/session-switch 探针同通道):
// sidebar:click 打点补上「点击时刻 → stream:mount」这段既有探针的盲区,
// 三条日志(click / mount / first-paint)按 sid + 时间戳对齐即得端到端耗时。
const perfLog = createLogger('perf/session-switch');

const EMPTY_DEVICE_LAMP_SESSIONS: readonly Session[] = [];

function makeNewMakerRouteState(workspacePrompt: 'generic' | 'dialogue') {
  return { workspacePrompt };
}

/**
 * Module-scoped helpers keep closures returned from `useMemo` / `useLayoutEffect`
 * completely detached from `CCAgentSidebarUpper` and `ExpandedView`'s large V8 Contexts.
 */
function buildSearchResultTaskMenu(
  searchLiveSessionByKey: ReadonlyMap<string, Session>,
  remoteConnectionStatusByDeviceId: ReadonlyMap<string, Session['deviceLinkConnectionStatus']>,
  searchTaskMenuHandlersRef: React.MutableRefObject<Pick<
    SearchResultTaskMenuActions,
    'onAction' | 'onRename' | 'onTogglePin' | 'onMoveSession'
  > | null>,
  projectOptions: ReturnType<typeof useProjectPickerOptions>,
): SearchResultTaskMenuActions {
  return createSearchResultTaskMenuActions({
    resolveSession: (summary) =>
      searchLiveSessionByKey.get(`${summary.deviceLinkDeviceId ?? ''}:${summary.id}`) ?? null,
    getRemoteConnectionStatus: (deviceId) =>
      remoteConnectionStatusByDeviceId.get(deviceId) ?? null,
    onAction: (sessionId, action, session) =>
      searchTaskMenuHandlersRef.current?.onAction(sessionId, action, session),
    onRename: (sessionId, newTitle, session) =>
      searchTaskMenuHandlersRef.current?.onRename(sessionId, newTitle, session),
    onTogglePin: (sessionId, currentlyPinned, session) =>
      searchTaskMenuHandlersRef.current?.onTogglePin(sessionId, currentlyPinned, session),
    onMoveSession: (sessionId, target, session) =>
      searchTaskMenuHandlersRef.current?.onMoveSession?.(sessionId, target, session),
    projectOptions,
  });
}

function createSidebarVendorPredicate(vendor: UseSidebarFilterReturn['vendor']) {
  const matchesHarness = harnessFilterPredicate(vendor);
  return matchesHarness
    ? (session: Parameters<typeof matchesHarness>[0] & { source?: string | null }) =>
        session.source !== 'plugin-page' && matchesHarness(session)
    : null;
}

function preserveSwitchHintOnKeyDown(event: KeyboardEvent): boolean {
  return SWITCH_SESSION_SHORTCUT_IDS.some((shortcutId) =>
    getAppShortcutCombos(shortcutId).some((combo) => matchesKeyboardEvent(event, combo)),
  );
}

function buildSearchTaskMenuHandlers(handlers: {
  handleActionClick: (
    sessionId: string,
    action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive',
    sharedTaskId?: string,
    sessionOverride?: Session,
  ) => Promise<unknown>;
  handleRename: (sessionId: string, editedTitle: string, sessionOverride?: Session) => Promise<boolean>;
  handleTogglePin: (sessionId: string, currentlyPinned: boolean, sessionOverride?: Session) => Promise<boolean>;
  handleMoveSession: (sessionId: string, target: SessionMoveTarget, sessionOverride?: Session) => Promise<void>;
}): Pick<SearchResultTaskMenuActions, 'onAction' | 'onRename' | 'onTogglePin' | 'onMoveSession'> {
  const pinIfRemote = (session?: Session) => {
    if (session?.deviceLinkDeviceId) {
      remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
    }
  };
  return {
    onAction: (sessionId, action, session) => {
      pinIfRemote(session);
      return handlers.handleActionClick(sessionId, action, undefined, session);
    },
    onRename: (sessionId, newTitle, session) => {
      pinIfRemote(session);
      return handlers.handleRename(sessionId, newTitle, session);
    },
    onTogglePin: (sessionId, currentlyPinned, session) => {
      pinIfRemote(session);
      return handlers.handleTogglePin(sessionId, currentlyPinned, session);
    },
    onMoveSession: (sessionId, target, session) => {
      pinIfRemote(session);
      return handlers.handleMoveSession(sessionId, target, session);
    },
  };
}

/** Last segment of a workdir path. Cross-platform safe (POSIX or Win backslash). */
function basenameOfPath(p: string): string {
  if (!p) return '';
  const norm = stripTrailingPathSeparators(p);
  const slash = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return slash < 0 ? norm : norm.slice(slash + 1);
}

type BulkSessionAction = 'archive' | 'delete';

function RemoteSidebarLoadNotice({
  kind,
  status,
  deviceLabel,
  partial,
  identityUntrusted,
  onOpenSettings,
}: {
  kind: 'tasks' | 'devices';
  status: 'loading' | 'error';
  deviceLabel?: string;
  partial: boolean;
  identityUntrusted?: boolean;
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation();
  const isError = status === 'error';
  // tasks 的读取失败有完整自动恢复链路(10s 起对账退避重试 + 熔断探测恢复后自动重新
  // bootstrap),失败态只是「自动重试进行中」的状态说明,不是要求用户行动的告警——
  // 用中性样式 + role=status,且**不提供手动按钮**(2026-08 弱网实测反馈:重连必须
  // 全自动,红色 alert + 按钮读起来像必须人工干预)。但当对端 Agent-Net 身份校验被拒
  // (identityUntrusted)时,重试不会自动恢复,须明确告知原因并提供设置入口。
  // 设备目录失败不在侧栏展示:本地与已缓存内容仍然可用,无需用连接状态打断用户。
  const isIdentityUntrusted = isError && kind === 'tasks' && identityUntrusted === true;
  const autoRetrying = isError && kind === 'tasks' && !isIdentityUntrusted;
  const alarming = isError && !autoRetrying && !isIdentityUntrusted;
  const quietDeviceLoading = kind === 'devices' && status === 'loading';
  const messageKey =
    kind === 'tasks'
      ? status === 'loading'
        ? 'ccAgent.sidebar.machineSwitcher.tasksLoading'
        : isIdentityUntrusted
          ? 'ccAgent.sidebar.machineSwitcher.tasksIdentityUntrusted'
          : partial
            ? 'ccAgent.sidebar.machineSwitcher.tasksPartiallyFailed'
            : 'ccAgent.sidebar.machineSwitcher.tasksLoadFailed'
      : 'ccAgent.sidebar.machineSwitcher.devicesLoading';
  if (alarming) return <ErrorNotice role="alert" className="mx-3" message={t(messageKey, { device: deviceLabel })} />;
  return (
    <div
      role={isIdentityUntrusted ? 'alert' : 'status'}
      className={cn(
        quietDeviceLoading
          ? 'mx-3 flex flex-col items-center gap-3 px-4 py-8 text-center text-[var(--text-secondary)]'
          : 'border',
        !quietDeviceLoading &&
          (isIdentityUntrusted
            ? 'border-[color-mix(in_srgb,var(--error-fg)_35%,var(--border-default))] bg-[var(--surface-chip)] text-[var(--text-primary)]'
            : 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-secondary)]'),
        !quietDeviceLoading &&
          (partial
            ? 'mx-3 flex items-start gap-2 rounded-lg px-3 py-2'
            : 'mx-3 flex flex-col items-center gap-3 rounded-xl px-4 py-8 text-center'),
      )}
    >
      {isError ? (
        <CircleAlert
          size={partial ? 14 : 20}
          className={cn('shrink-0', isIdentityUntrusted && 'text-[var(--error-fg)]')}
        />
      ) : (
        <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
          <Loader2 size={partial ? 14 : 20} />
        </span>
      )}
      <div className={cn('min-w-0', partial && 'flex-1')}>
        <p className={cn(partial ? 'text-11 leading-[1.45]' : 'text-xs leading-relaxed')}>
          {t(messageKey, { device: deviceLabel })}
        </p>
        {isIdentityUntrusted && onOpenSettings ? (
          <div className={cn('mt-2', !partial && 'flex justify-center')}>
            <Button type="button" variant="secondary" size="sm" compact onClick={onOpenSettings}>
              {t('ccAgent.remoteSession.openRemoteSettings')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/* ============================== Root ============================== */

export function CCAgentSidebarUpper() {
  const { t } = useTranslation();
  const localPlatform = window.electronAPI.platform;
  const isCollapsed = useSidebarCollapsedState();
  // 展开态由本 Feature 在自己的列表滚动区里渲染顶部导航的可滚动段(自动任务 /
  // 插件 / 搜索 / 远程机器),shell 顶部只留固定的「新建」——列表上滚时这些行一起
  // 滚走(2026-08-12 用户裁决,对齐 Codex)。rail 态由 CollapsedView 按同一份导航偏好
  // 整段渲染(含伙伴),shell 不再补 rail 伙伴图标。
  useOwnTopNavScrollableRows(true);
  // F-PJ-10：filter.status 决定后端 fetch 时是否带 ?status=archived|all
  const hiddenProjects = useHiddenProjects();
  const { hiddenProjectKeys, initialSnapshot: sidebarSettingsSnapshot } = hiddenProjects;
  const creatorOptions = useTaskCreatorOptions();
  const searchSources = useSidebarSearchSources();
  const sidebarFilter = useSidebarFilter(hiddenProjectKeys, sidebarSettingsSnapshot, creatorOptions, searchSources);
  const { mode: taskListMode } = useTaskListMode();
  const includeArchived = sidebarFilter.status;
  const sessionsHook = useCCSessions({ includeArchived });
  const allSessionsForAttentionRaw = useCCSessionsAllStatuses();
  const allSessionsForAttention = useMemo(
    () => CINDY_MAKE_ENABLED
      ? allSessionsForAttentionRaw
      : allSessionsForAttentionRaw.filter((session) => !isCindyMakeSource(session.source)),
    [allSessionsForAttentionRaw],
  );
  const remoteProjectSessionsRaw = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    remoteProjectsStore.getMergedRemoteSessions,
  );
  const remoteProjectSessions = useRemoteProjectSessions();
  const pluginSourceOptions = useMemo(() => [...new Map(
    [...allSessionsForAttention, ...remoteProjectSessions].flatMap(session => session.pluginSession
      ? [[session.pluginSession.instanceId, session.pluginSession] as const] : []),
  ).values()], [allSessionsForAttention, remoteProjectSessions]);
  const filter = { ...sidebarFilter, pluginSourceOptions };
  const remoteDevices = useRemoteDevices();
  const projectPickerOptions = useProjectPickerOptions();
  const searchTaskMenuHandlersRef = useRef<Pick<
    SearchResultTaskMenuActions,
    'onAction' | 'onRename' | 'onTogglePin' | 'onMoveSession'
  > | null>(null);
  const searchLiveSessionByKey = useMemo(() => {
    const byKey = new Map<string, Session>();
    for (const session of allSessionsForAttention) {
      byKey.set(`:${session.id}`, session);
    }
    for (const session of sessionsHook.sessions) {
      if (!byKey.has(`:${session.id}`)) byKey.set(`:${session.id}`, session);
    }
    for (const session of remoteProjectSessions) {
      byKey.set(`${session.deviceLinkDeviceId ?? ''}:${session.id}`, session);
    }
    return byKey;
  }, [allSessionsForAttention, remoteProjectSessions, sessionsHook.sessions]);
  const remoteConnectionStatusByDeviceId = useMemo(() => {
    const byDevice = new Map<string, Session['deviceLinkConnectionStatus']>();
    for (const session of remoteProjectSessions) {
      if (session.deviceLinkDeviceId && session.deviceLinkConnectionStatus) {
        byDevice.set(session.deviceLinkDeviceId, session.deviceLinkConnectionStatus);
      }
    }
    for (const device of remoteDevices) {
      if (!byDevice.has(device.deviceId)) {
        byDevice.set(device.deviceId, device.connected ? 'connected' : 'disconnected');
      }
    }
    return byDevice;
  }, [remoteDevices, remoteProjectSessions]);
  const searchResultTaskMenu = useMemo<SearchResultTaskMenuActions>(
    () =>
      buildSearchResultTaskMenu(
        searchLiveSessionByKey,
        remoteConnectionStatusByDeviceId,
        searchTaskMenuHandlersRef,
        projectPickerOptions,
      ),
    [projectPickerOptions, remoteConnectionStatusByDeviceId, searchLiveSessionByKey],
  );
  const selectedMachineId = useEffectiveSelectedMachineId();
  const remotePluginDevices = useMemo(() => [...new Set(remoteProjectSessions.flatMap(session =>
    session.source === 'plugin-page' && session.deviceLinkDeviceId &&
      (selectedMachineId === MACHINE_ALL || selectedMachineId.includes(session.deviceLinkDeviceId))
      ? [session.deviceLinkDeviceId] : [],
  ))].sort(), [remoteProjectSessions, selectedMachineId]);
  const projectAliasMembers = useMemo(
    () => [...allSessionsForAttention, ...remoteProjectSessions],
    [allSessionsForAttention, remoteProjectSessions],
  );
  const searchProjectSessions = useMemo(
    () =>
      selectVisibleSessions(
        allSessionsForAttention,
        remoteProjectSessions,
        selectedMachineId,
      ).filter((session) => !isOrcaWorkerSession(session)),
    [allSessionsForAttention, remoteProjectSessions, selectedMachineId],
  );
  const projectAliases = useProjectAliases();
  const { entries: recentWorkdirs } = useRecentWorkdirs();
  const persistentLocalProjects = useMemo<PersistentLocalProject[]>(
    () => buildPersistentLocalProjects(recentWorkdirs, allSessionsForAttention, localPlatform),
    [recentWorkdirs, allSessionsForAttention, localPlatform],
  );
  const searchPersistentLocalProjects = useMemo(
    () =>
      selectedMachineId === MACHINE_ALL || selectedMachineId.includes(MACHINE_LOCAL)
        ? persistentLocalProjects
        : [],
    [persistentLocalProjects, selectedMachineId],
  );
  const searchProjectGroups = useProjectGroups(
    searchProjectSessions,
    projectAliases.aliases,
    false,
    searchPersistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
  );
  const restorableSelectionProjectKeys = useMemo(
    () => new Set(searchProjectGroups.projects.map((project) => project.projectKey)),
    [searchProjectGroups.projects],
  );
  const restorableSelectionProjectKeysRef = useRef(restorableSelectionProjectKeys);
  restorableSelectionProjectKeysRef.current = restorableSelectionProjectKeys;
  useLayoutEffect(
    () =>
      registerSidebarProjectRestoreHandler((projectKey) =>
        restoreSelectedHiddenProject({
          projectKey,
          hiddenProjectKeys,
          setProjectHidden: hiddenProjects.setProjectHidden,
          getCurrentProjectKeys: () => restorableSelectionProjectKeysRef.current,
          ensureProjectIncluded: filter.ensureProjectIncluded,
          localPlatform,
        }),
      ),
    [
      filter.ensureProjectIncluded,
      hiddenProjectKeys,
      hiddenProjects.setProjectHidden,
      localPlatform,
    ],
  );
  const visibleSearchProjects = useMemo(
    () => visibleSidebarProjects(searchProjectGroups.projects, hiddenProjectKeys, localPlatform),
    [searchProjectGroups.projects, hiddenProjectKeys, localPlatform],
  );
  const visibleSearchSessionIds = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        searchProjectSessions,
        hiddenProjectKeys,
        localPlatform,
      ).map((session) => session.id),
    [searchProjectSessions, hiddenProjectKeys, localPlatform],
  );
  const chatAttentionNotifications = useSessionAttentionSnapshot();
  const activityBySession = useAgentIslandActivityMap();
  const rawAttentionNotifications = useMemo(() => {
    const unread = allSessionsForAttention.filter(session =>
      session.source === 'plugin-page' && activityBySession.get(session.id)?.attention).map(session => session.id);
    return unread.length ? new Set([...chatAttentionNotifications, ...unread]) : chatAttentionNotifications;
  }, [activityBySession, allSessionsForAttention, chatAttentionNotifications]);
  // Orca Lead 汇总其 Worker 的出错 / 等待确认(只读派生,不写回 attention store)。
  const orcaLeadWorkerAttention = useOrcaLeadWorkerAttention();
  const attentionNotifications = useMemo(
    () => mergeOrcaLeadNotifications(rawAttentionNotifications, orcaLeadWorkerAttention),
    [rawAttentionNotifications, orcaLeadWorkerAttention],
  );
  // Sidebar is rendered outside the :sessionId route, so useParams won't work.
  // Use useMatch to extract the active session id from the URL.
  const match = useMatch('/cc-agent/:sessionId');
  const orcaMatch = useMatch('/cc-agent/orca/:sessionId');
  const filesMatch = useMatch('/cc-agent/files/:sessionId');
  // 新建页上：它的未发送任务在列表里显示为当前项。
  const provisionalDraftId = useSyncExternalStore(subscribeProvisionalDraftTask, provisionalDraftTaskId);
  const routeSessionId = orcaMatch?.params.sessionId ?? match?.params.sessionId;
  const activeSessionId =
    routeSessionId === 'new' && provisionalDraftId ? provisionalDraftId : routeSessionId;
  const filesSessionId = filesMatch?.params.sessionId;
  // /bots/* 与任务列表共用本侧栏:正在看的伙伴会话同样算「注视中」,不记未读、不发通知。
  const viewedBotSessionId = useViewedBotSessionId();
  const viewedSessionId = activeSessionId ?? filesSessionId;
  const viewedDetailSource = useViewedSessionSource(viewedSessionId);
  const viewedListRow = viewedSessionId ? remoteProjectSessions.find(session => session.id === viewedSessionId)
    ?? allSessionsForAttention.find(session => session.id === viewedSessionId) : undefined;
  const viewedSessionSource = viewedDetailSource !== undefined ? viewedDetailSource
    : viewedListRow ? viewedListRow.source ?? null : viewedSessionId ? undefined : null;
  const scheduleSessionIndex = usePublishedAutomationScheduleSessionIndex();
  const remoteScheduleIndex = useRemoteScheduleIndex();
  // 侧栏右侧 urgent 红点的"额外"来源:定时任务未读且失败(status != 'success')。
  // sessionAttentionStore 只跟踪 chat 内 attention;schedule 未读通过 sidebarNotifications
  // 合并进 hasAttentionNotification,但 attentionKind 缺失导致默认走绿(见 SessionItem
  // 三档优先级)。这里独立算一份"失败 schedule session ids",通过 context 让 SessionItem
  // 把它们提到 urgent 红档,避免"失败的 automation 被涂成 Completed"的误导。
  const unreadFailedScheduleSessionIds = useMemo(() => {
    const next = new Set<string>();
    for (const [sessionId, info] of [...scheduleSessionIndex, ...remoteScheduleIndex]) {
      if (info.hasUnreadFailedRun) next.add(sessionId);
    }
    return next;
  }, [scheduleSessionIndex, remoteScheduleIndex]);
  const navigate = useNavigate();

  // Workdir-browse mode (skillhub Market sidebar pattern). When the user
  // clicked the file-text button on a Project, we swap sidebar contents to
  // the lazy file tree of that session's workdir.
  const { search } = useLocation();
  const filesDeviceId = filesSessionId ? new URLSearchParams(search).get('device') : null;
  const filesSession = useMemo(
    () => resolveDocModeFilesSession(allSessionsForAttention, filesSessionId, remoteProjectSessions, filesDeviceId),
    [allSessionsForAttention, filesSessionId, remoteProjectSessions, filesDeviceId],
  );
  const hiddenProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(hiddenProjectKeys, localPlatform),
    [hiddenProjectKeys, localPlatform],
  );
  const docModeSwitchProjects = useMemo(() => {
    const switchableSessions = allSessionsForAttention.filter((s) => !isOrcaWorkerSession(s));
    return buildDocModeSwitchProjects(switchableSessions).filter(
      (project) =>
        !projectKeyComparisonSetHas(hiddenProjectComparisonKeys, project.projectKey, localPlatform),
    );
  }, [allSessionsForAttention, hiddenProjectComparisonKeys, localPlatform]);
  const filesProjectKey = filesSession ? projectIdentityKeyForSession(filesSession) : null;

  // Refresh sessions only when a NEW session appears (e.g. after index redirect
  // creates a new session via its own hook instance). Clicking an existing
  // session in the list must NOT trigger a list refresh (avoids updatedAt re-sort).
  const { refreshSessions } = sessionsHook;
  const prevSessionRef = useRef(activeSessionId);
  useEffect(() => {
    if (activeSessionId && activeSessionId !== prevSessionRef.current) {
      prevSessionRef.current = activeSessionId;
      // Only refresh if the new session isn't already in the list (= just created)
      const isInList = sessionsHook.sessions.some((s) => s.id === activeSessionId);
      if (!isInList) {
        refreshSessions();
      }
    }
  }, [activeSessionId, refreshSessions, sessionsHook.sessions]);

  // rail / reorder 与展开态(ExpandedView)同口径:都把 device-link 远程会话并进来——
  // 否则置顶的远程会话一拖进 rail 模式就消失、也无法从 rail 打开(codex review)。
  // 机器切换栏选中某机器后按 selectedMachineId 整体过滤(本机 → 只本地;远程 → 只该机器),
  // rail 与展开态共用同一选择态,保证 rail 折叠后仍尊重选中机器。
  useEffect(() => {
    // Only inbox mode needs processed tasks independently of the regular status filter.
    if (taskListMode !== 'inbox' && filter.status === 'active') return;
    const selectedRemoteIds =
      selectedMachineId === MACHINE_ALL
        ? null
        : new Set(selectedMachineId.filter((deviceId) => deviceId !== MACHINE_LOCAL));
    for (const device of remoteDevices) {
      if (!device.connected) continue;
      if (selectedRemoteIds && !selectedRemoteIds.has(device.deviceId)) continue;
      requestRemoteSessionStatus(device.deviceId, 'archived');
    }
  }, [taskListMode, filter.status, remoteDevices, selectedMachineId]);
  const sessionsWithRemote = useMemo(
    () => selectVisibleSessions(sessionsHook.sessions, remoteProjectSessions, selectedMachineId)
      .filter((session) => CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source))
      .filter(session => !session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId)),
    [sessionsHook.sessions, remoteProjectSessions, selectedMachineId],
  );
  const statusFilteredSessionsWithRemote = useMemo(
    () =>
      sessionsWithRemote.filter((session) =>
        matchesSidebarSessionStatus(session, filter.status, sessionsHook.effectiveIncludeArchived),
      ),
    [filter.status, sessionsHook.effectiveIncludeArchived, sessionsWithRemote],
  );
  const visibleSessionsWithRemote = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        statusFilteredSessionsWithRemote,
        hiddenProjectKeys,
        localPlatform,
      ),
    [statusFilteredSessionsWithRemote, hiddenProjectKeys, localPlatform],
  );

  /* Codex Micro 的 6 个任务键跟侧栏走。主进程只能查本地 sessions 表,看不见被控
   * 机器上的任务(它们只活在渲染端的 remote store 里),也不知道用户当前选了哪台
   * 机器 —— 光靠主进程投影,连着远程用时 6 个键会全是空的。所以由这里上报。
   *
   * 顺序取真实渲染顺序(与 mod+1..9、旋钮切任务同一个口径),不是
   * visibleSessionsWithRemote 那份扁平的「按最近更新排序」列表 —— 后者不含置顶区
   * 与项目分组,和用户眼里看到的顺序对不上,AG00 会指向列表里根本不在第一行的任务。
   * 不限定容器:展开态与 rail 折叠态是两个不同组件,扫整个 document 才能两种形态
   * 都覆盖。只送键盘需要的三个字段,不整份 session 过 IPC。 */
  const taskPublisherRef = useRef<SidebarTaskPublisher | null>(null);
  const sidebarRootRef = useRef<HTMLDivElement>(null);
  const publishSidebarTasks = useStableCallback(() => {
    if (isSecondaryWindow()) return;
    const renderedIds = getVisibleSidebarSessionIds();
    const sidebarOrder = new Map(renderedIds.map((id, index) => [id, index] as const));
    // 空可见列表也要上报:换机器、折叠或搜索把可见行清掉时,侧栏映射必须让位,
    // 否则 AG 键还会打开上一份已经看不见的任务。完整活动表仍要带上,最近发送
    // / 优先 / 自定义不能被折叠裁掉。
    // active 表示未归档，不表示正在运行；可见的非 active 任务另作侧栏映射投影。
    // 键盘目录只按任务 ID 寻址，同 ID 保留首条；本机在前时优先保留本机，避免重复占键。
    const catalogSessionIds = new Set<string>();
    const catalogSessions = sessionsWithRemote.filter((session) => {
      if (session.status !== 'active' || catalogSessionIds.has(session.id)) return false;
      catalogSessionIds.add(session.id);
      return true;
    });
    const visibleProjection = visibleSessionsWithRemote
      .filter((session) => !catalogSessionIds.has(session.id))
      .slice(0, WORKLOUDER_CREATOR_LIT_TASK_KEY_COUNT);
    const remainingCatalogSlots = Math.max(0, 100 - visibleProjection.length);
    const remoteCount = catalogSessions.filter((session) => session.deviceLinkDeviceId).length;
    // 为远程候选预留最多 36 条空间，避免本机任务先占满预算。
    // 只限制本机条数；本机不足时，远程仍可填满剩余空间。这不是实体灯位配额。
    const localQuota = remainingCatalogSlots - Math.min(remoteCount, 36);
    // 置顶、项目分组可能让较旧任务出现在侧栏前 13 行，先计入额度以免截断后任务键错位。
    const visibleLocal = new Set(
      catalogSessions.filter(
        (session) => !session.deviceLinkDeviceId && (sidebarOrder.get(session.id) ?? 13) < 13,
      ),
    );
    let remainingLocalSlots = localQuota - visibleLocal.size;
    // 仅其余本机候选消耗剩余额度，过滤不改变原有顺序，之后仍按总预算截断。
    const publishedCatalog = catalogSessions.filter(
      (session) =>
        session.deviceLinkDeviceId || visibleLocal.has(session) || remainingLocalSlots-- > 0,
    );
    const tasks = [...visibleProjection, ...publishedCatalog.slice(0, remainingCatalogSlots)].map(
      (session) => {
        const pinnedAtMs = session.pinnedAt ? Date.parse(session.pinnedAt) : Number.NaN;
        const userSendAtMs = session.userSendAt ? Date.parse(session.userSendAt) : Number.NaN;
        const order = sidebarOrder.get(session.id);
        const isActiveCatalog = session.status === 'active';
        return {
          id: session.id,
          title: session.title ?? null,
          pinnedAt: Number.isFinite(pinnedAtMs) ? pinnedAtMs : null,
          userSendAt: Number.isFinite(userSendAtMs) ? userSendAtMs : null,
          ...(order === undefined ? {} : { sidebarOrder: order }),
          ...(isActiveCatalog ? {} : { catalogEligible: false }),
        };
      },
    );
    // 侧栏会因为各种无关状态重算;内容没变就不打扰主进程,标题也按设备上限截断。
    taskPublisherRef.current ??= createSidebarTaskPublisher({
      publish: (rows) => window.electronAPI?.workLouderCodex?.publishTasks?.(rows),
    });
    taskPublisherRef.current.publish(tasks);
  });
  useEffect(() => {
    publishSidebarTasks();
    // 展开/折叠项目、分组重排这类纯 UI 变化不会动 visibleSessionsWithRemote,
    // 但会改渲染顺序 —— 跟序号徽标同样的做法,靠 DOM 变化跟住。
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const sidebarRoot = sidebarRootRef.current;
    if (!sidebarRoot) return;
    return observeSidebarTaskChanges(sidebarRoot, publishSidebarTasks);
  }, [publishSidebarTasks, sessionsWithRemote, visibleSessionsWithRemote]);

  // rail 未读集与展开态(ExpandedView.sidebarNotifications)同口径:把"定时任务有未读运行"的
  // 会话并入 attention 未读集。否则 rail 模式下,靠 scheduleSessionIndex 恢复的定时任务
  // 完成未读(如重启后 attention store 还没填充)会丢绿点(codex review)。
  const railNotifications = useMemo(() => {
    const unread = new Set<string>();
    for (const [sessionId, info] of [...scheduleSessionIndex, ...remoteScheduleIndex]) {
      if (info.hasUnreadRun) unread.add(sessionId);
    }
    if (unread.size === 0) return attentionNotifications;
    return new Set([...attentionNotifications, ...unread]);
  }, [attentionNotifications, scheduleSessionIndex, remoteScheduleIndex]);

  useOrcaWorkerAttentionWatcher(sessionsHook.sessions, activeSessionId);

  // rail 置顶瓷砖拖拽:与展开态 handlePinnedReorder 同一持久化语义(全量
  // baseline GC + 可见子集原位 merge)。rail 可见子集按机器切换过滤
  // (sessionsWithRemote),merge 保证其它机器的置顶不丢位、不被挪去末尾。
  const handleRailPinnedReorder = useStableCallback((visibleNewOrder: string[]) => {
      const pinnedSessionIds = pinnedSessionIdsInDisplayOrder([
        ...sessionsHook.sessions,
        ...remoteProjectSessions,
      ]);
      const fullActivePinnedIds = activePinnedSidebarEntryIds(
        filter.manualPinnedOrder,
        pinnedSessionIds,
        localPlatform,
      );
      const comparisonKey = (entryId: string) =>
        pinnedSidebarEntryComparisonKey(entryId, localPlatform);
      const { baseOrder, order } = buildManualPinnedReorder(
        filter.manualPinnedOrder,
        fullActivePinnedIds,
        visibleNewOrder,
        comparisonKey,
      );
      void filter.setManualPinnedOrder(order, fullActivePinnedIds, baseOrder).catch((err) => {
        log.warn('failed to persist rail pinned order', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
      });
    });

  return (
    // F-PJ-7 Tooltip.Provider 顶层包一次：所有 SessionItem / ProjectNode / Toggle 共享 500ms delay。
    // skipDelayDuration 放宽到 1500ms(默认 200):tip 弹出过之后在列表行间移动
    // 保持"热态"即时切换——PR tips 行间穿插着无 tip 的普通行,默认窗口太短,
    // 路过几行热态就丢了,体感退回"每行都要重新等 500ms"(session-git-pr-context)。
    <Tooltip.Provider skipDelayDuration={1500}>
      <PluginSessionCatalog devices={remotePluginDevices}>
      <SessionAttentionUrgencyProvider urgentSessionIds={unreadFailedScheduleSessionIds}>
        <div ref={sidebarRootRef} className="relative flex flex-1 flex-col overflow-hidden">
          {/* Expanded — fade out when collapsed.
          min-w-0 让内层跟着外层 aside 的实际宽度走，配合 SessionItem 里的
          `min-w-0 flex-1 truncate` 才能正确截断。原来写死 min-w-[260px] 是
          为了避免 collapse 动画期间 text reflow，但当用户把侧边栏拖到
          260 以下时，这个固定宽会让内容超出可视区被 overflow-hidden 砍掉，
          表现为 SessionItem 文字被右侧裁切。 */}
          <div
            className={cn(
              'absolute inset-0 min-w-0 flex flex-col overflow-hidden',
              'transition-opacity duration-200 ease-in-out',
              isCollapsed ? 'opacity-0 pointer-events-none' : 'opacity-100',
            )}
          >
            {/* SSH remote 会话不再被排除:WorkdirBrowseSidebar 已支持 remoteHostId
              (P1 解禁),旧门控留着会让 doc 模式对 SSH 会话退回项目列表、无
              远端文件树入口。 */}
            {filesSession && filesSession.workingDir ? (
              <WorkdirBrowseSidebar
                key={filesProjectKey}
                sessionId={filesSession.id}
                workdir={filesSession.workingDir}
                remoteHostId={filesSession.deviceLinkDeviceId ? null : filesSession.remoteHostId ?? null}
                deviceId={filesSession.deviceLinkDeviceId ?? null}
                displayName={basenameOfPath(filesSession.workingDir)}
                projectKey={filesProjectKey}
                switchProjects={docModeSwitchProjects}
              />
            ) : null}
            {/* ExpandedView 在 doc 模式下也保持挂载(display:none):折叠 rail 的
              项目/对话面板(RailPanels)由它渲染且是唯一挂载点,doc 模式卸载会让
              files 路由 + 折叠时 rail 入口变成永远弹不出面板的死按钮(codex
              review)。面板经 portal 渲染到 body,不受隐藏 wrapper 影响;files
              路由下 activeSessionId 为 undefined,ExpandedView 的路由驱动
              effects 全部自然停摆,不与 WorkdirBrowseSidebar 抢行为。 */}
            <div
              className={cn(
                'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                filesSession && filesSession.workingDir && 'hidden',
              )}
              aria-hidden={filesSession && filesSession.workingDir ? true : undefined}
            >
              <ExpandedView
                sessionsHook={sessionsHook}
                allSessionsForAttention={allSessionsForAttention}
                allSessionsForNotification={allSessionsForAttentionRaw}
                remoteSessionsForNotification={remoteProjectSessionsRaw}
                navigate={navigate}
                activeSessionId={activeSessionId}
                viewedSessionId={viewedSessionId}
                viewedSessionSource={viewedSessionSource}
                attentionSessionId={viewedSessionId ?? viewedBotSessionId}
                filter={filter}
                hiddenProjects={hiddenProjects}
                projectAliases={projectAliases}
                scheduleSessionIndex={scheduleSessionIndex}
                persistentLocalProjects={persistentLocalProjects}
                projectPickerOptions={projectPickerOptions}
                searchResultTaskMenu={searchResultTaskMenu}
                searchTaskMenuHandlersRef={searchTaskMenuHandlersRef}
              />
            </div>
          </div>

          {/* Collapsed — fade in when collapsed */}
          <div
            className={cn(
              'absolute inset-0 flex flex-col overflow-hidden',
              'transition-opacity duration-200 ease-in-out',
              isCollapsed ? 'opacity-100' : 'opacity-0 pointer-events-none',
            )}
          >
            <CollapsedView
              navigate={navigate}
              allSearchProjects={visibleSearchProjects}
              pinnedSearchSessions={searchProjectGroups.pinned}
              searchableSessionIds={visibleSearchSessionIds}
              pluginSources={filter.pluginSources}
              hiddenProjectKeys={hiddenProjectKeys}
              sessions={visibleSessionsWithRemote}
              activeSessionId={activeSessionId}
              viewedSessionSource={viewedSessionSource}
              attentionSessionId={viewedSessionId ?? viewedBotSessionId}
              notifications={railNotifications}
              manualPinnedOrder={filter.manualPinnedOrder}
              pinnedSortBy={filter.pinnedSortBy}
              onReorderPinned={handleRailPinnedReorder}
              searchResultTaskMenu={searchResultTaskMenu}
            />
          </div>
        </div>
      </SessionAttentionUrgencyProvider>
      </PluginSessionCatalog>
    </Tooltip.Provider>
  );
}
/* ============================== Types ============================== */

type SessionsHook = ReturnType<typeof useCCSessions>;

/* ============================== Expanded ============================== */

interface ExpandedProps {
  sessionsHook: SessionsHook;
  allSessionsForAttention: Session[];
  allSessionsForNotification: Session[];
  remoteSessionsForNotification: Session[];
  navigate: ReturnType<typeof useNavigate>;
  activeSessionId: string | undefined;
  /** 「正在被用户注视」的会话 —— 供 attention 语义(running-status 通知豁免 /
   *  已读回执 / 系统角标清理)。files 路由下 activeSessionId 为 undefined 但用户
   *  正看着该会话的文件视图,完成/待回复不该按后台记未读(codex review);
   *  与 activeSessionId 分开传:后者还承担选中高亮与「点击同会话早退」语义,
   *  files 模式下从面板点击该会话仍要能导航回聊天视图。 */
  viewedSessionId: string | undefined;
  viewedSessionSource: string | null | undefined;
  /** 通知与未读的「注视中」会话:viewedSessionId 之外再包含主区域正在看的伙伴会话。
   *  只用于 useSessionRunningStatus,不参与归档重定向与选中高亮。 */
  attentionSessionId: string | undefined;
  filter: ReturnType<typeof useSidebarFilter>;
  hiddenProjects: UseHiddenProjectsReturn;
  projectAliases: ReturnType<typeof useProjectAliases>;
  scheduleSessionIndex: ReturnType<typeof usePublishedAutomationScheduleSessionIndex>;
  persistentLocalProjects: readonly PersistentLocalProject[];
  projectPickerOptions: ReturnType<typeof useProjectPickerOptions>;
  searchResultTaskMenu: SearchResultTaskMenuActions;
  searchTaskMenuHandlersRef: React.MutableRefObject<Pick<
    SearchResultTaskMenuActions,
    'onAction' | 'onRename' | 'onTogglePin' | 'onMoveSession'
  > | null>;
}

/** rail 未分类隐藏态的空列表(引用稳定,免得 lampScope 发布 effect 空转)。 */
const EMPTY_SESSION_LIST: Session[] = [];

/** State for the controlled delete confirmation. Archive awaits confirmDialog. */
interface ConfirmState {
  open: boolean;
  sessionId: string;
  action: 'delete';
  /** P1: 删除前预检对应的警告文案键（区分文件改动、进行中 Git 操作、未确认状态）。 */
  worktreeWarningKey: DeleteWorktreeWarningKey | null;
  /** Owned shared task to close before the confirmed delete. */
  sharedTaskId?: string;
  /** Fallback session snapshot for search results outside the loaded sidebar buckets. */
  session?: Session;
}

const CONFIRM_INITIAL: ConfirmState = {
  open: false,
  sessionId: '',
  action: 'delete',
  worktreeWarningKey: null,
  sharedTaskId: undefined,
  session: undefined,
};

function ExpandedView({
  sessionsHook,
  allSessionsForAttention,
  allSessionsForNotification,
  remoteSessionsForNotification,
  navigate,
  activeSessionId,
  viewedSessionId,
  viewedSessionSource,
  attentionSessionId,
  filter,
  hiddenProjects,
  projectAliases,
  scheduleSessionIndex,
  persistentLocalProjects,
  projectPickerOptions,
  searchResultTaskMenu,
  searchTaskMenuHandlersRef,
}: ExpandedProps) {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const localPlatform = window.electronAPI.platform;
  const sessions = useMemo(
    () => CINDY_MAKE_ENABLED
      ? sessionsHook.sessions
      : sessionsHook.sessions.filter((session) => !isCindyMakeSource(session.source)),
    [sessionsHook.sessions],
  );
  const { refreshSessions, patchLocal, effectiveIncludeArchived } = sessionsHook;
  const {
    hiddenProjectKeys,
    setProjectHidden,
    initialSnapshot: sidebarSettingsSnapshot,
  } = hiddenProjects;

  // 自动化任务本身仍在顶部 Automations 入口管理；自动化任务 fire 后创建出的
  // session 是普通会话,按 project/dialogue 与普通排序/红点逻辑进入 sidebar。
  const onScheduleMatch = useMatch('/cc-agent/scheduled');
  // SidebarTopNav 的“+ New”导航到 /cc-agent/new,而本组件跨 draft 路由常驻挂载,
  // 它不像项目内/对话内新建那样先清选择;据此在落到新建页时清掉残留的批量选择,
  // 避免批量操作条停留在 new-maker 屏上(PR #246 review)。对齐下方 onScheduleMatch 清理。
  const onNewMakerMatch = useMatch('/cc-agent/new');
  // "在此项目内搜索":搜索框已上移到 shell 的 SidebarTopNav,经全局 store 通信
  // (内部自增 requestId,SidebarTopNav 的搜索框据此打开并锁定该 project)。
  const handleOpenConversationSearch = useStableCallback((project: ProjectNode) => {
    requestConversationSearch({
      projectKey: project.projectKey,
      projectName: projectDisplayLabelWithMachine(project),
      sessionIds: project.sessions.map((session) => session.id),
      workingDir: project.workingDir,
      deviceLinkDeviceId: project.deviceLinkDeviceId,
    });
  });
  const handleSearchDialogues = useStableCallback((groupSessions: readonly Session[]) => {
    requestConversationSearch({
      kind: 'session-group',
      groupName: t('ccAgent.sidebar.dialogues'),
      sessionIds: groupSessions.map((session) => session.id),
    });
  });
  // 归档和批量菜单共用可等待的确认弹窗；删除保留受控 ConfirmDialog。
  const { confirm: confirmDialog, confirmThree, confirmWithCheckbox } = useConfirmDialog();
  const confirmTaskArchive = useConfirmTaskArchive();
  const handleScheduleDeleted = useStableCallback(
    async ({ disposition, affectedSessionIds }: DeletedScheduleGeneratedSessionResult) => {
      await refreshSessions();
      // 重定向判定用 viewedSessionId(files 路由兜底,与其余归档/删除 handler
      // 同口径):从面板删 schedule 连带清掉正在浏览的会话时也要跳离文件视图。
      if (
        disposition !== 'keep' &&
        viewedSessionId &&
        affectedSessionIds.includes(viewedSessionId)
      ) {
        navigate('/cc-agent');
      }
    },
  );
  const { requestDeleteSchedule, deleteScheduleDialog } = useDeleteScheduleWithSessions({
    onDeleted: handleScheduleDeleted,
  });

  const pendingRunCleanupsRef = useRef<Map<string, () => void>>(new Map());
  // busy guard：fired 事件到达前阻止同 schedule 重复调用 runNow，避免双发 run/session。
  const pendingRunNowIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    return () => {
      pendingRunCleanupsRef.current.forEach((c) => c());
      pendingRunCleanupsRef.current.clear();
      pendingRunNowIdsRef.current.clear();
    };
  }, []);

  const markSessionsRead = useMarkSessionsRead();

  const handleAutomationScheduleAction = useStableCallback(
    async (group: AutomationSessionGroup, action: Exclude<AutomationScheduleAction, 'archive-all'>) => {
      // 远程分组的操作发到任务所属电脑执行；本机分组仍走本机 IPC。
      const deviceId = group.deviceLinkDeviceId;
      const invokeSchedule = <T,>(channel: string, localCall: () => Promise<T>, id: string) =>
        deviceId
          ? (window.electronAPI.deviceLink.invoke(deviceId, channel, [id]) as Promise<T>)
          : localCall();

      if (action === 'mark-read') {
        // The shared read action owns this success announcement: t('ccAgent.layout.markedAsRead', { count: processed.length }).
        await markSessionsRead(group.sessions.map((session) => session.id), deviceId, { announce: true });
        return;
      }

      if (!group.scheduleId) return;
      const scheduleId = group.scheduleId;
      const scheduleName = group.title;
      // 编辑页与删除确认（连同会话清理）只服务本机任务；远程分组不提供这两个入口。
      if (deviceId && (action === 'edit' || action === 'delete')) return;

      if (action === 'edit') {
        navigate(`/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}&edit=${Date.now()}`);
        return;
      }

      if (action === 'run' && deviceId) {
        // 远程运行的 fired / session-bound 来自对方电脑，不跟随跳转；新运行随侧栏刷新出现。
        // 与本机同一个 busy guard：请求返回前重复点击不再发第二次 run-now。
        const busyKey = `${deviceId}:${scheduleId}`;
        if (pendingRunNowIdsRef.current.has(busyKey)) return;
        pendingRunNowIdsRef.current.add(busyKey);
        try {
          await window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:run-now', [
            scheduleId,
          ]);
        } catch (e) {
          toast.error(
            t('scheduler.toast.runFailed', { error: e instanceof Error ? e.message : String(e) }),
          );
        } finally {
          pendingRunNowIdsRef.current.delete(busyKey);
        }
        return;
      }

      if (action === 'run') {
        // [必改] per-schedule busy guard：fired 事件到达前阻止同 schedule 重复调用
        // runNow，避免双发 run/session，对齐 SchedulerPage 的 per-schedule busy 语义。
        if (pendingRunNowIdsRef.current.has(scheduleId)) return;
        pendingRunNowIdsRef.current.add(scheduleId);
        // 取消同一 schedule 的旧订阅，避免双击竞态
        pendingRunCleanupsRef.current.get(scheduleId)?.();
        // [必改] 关键时序：fired 事件在 runner.fire 中（session 创建前）触发，携带
        // runId；session-bound 随后到达，携带相同 runId + sessionId。先订阅事件：
        // (1) 收到 fired → 捕获 runId，释放 busy guard（允许用户再次点击）
        // (2) 收到 session-bound（runId 匹配）→ 导航到新 session
        // capturedRunId 为 null 时不导航，避免接受旧 run 的 session-bound 事件。
        // 15s 兜底超时，失败/静默/不 bind 场景不挂订阅。
        let capturedRunId: string | null = null;
        let done = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          if (done) return;
          done = true;
          pendingRunCleanupsRef.current.delete(scheduleId);
          pendingRunNowIdsRef.current.delete(scheduleId);
          off();
          if (timer) clearTimeout(timer);
        };
        const off = window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
          if (!isDataOwnerPushCurrent(ownerStamp)) return;
          const event = raw as SchedulerEvent;
          if (done) return;
          // 全局事件不含 scheduleId，提前过滤。
          if (event.type === 'all-read' || event.type === 'ready' || event.type === 'runtime-state')
            return;
          if (event.scheduleId !== scheduleId) return;
          if (event.type === 'fired') {
            // 捕获本次 run 的 runId，并释放 busy guard（run 已 fire，允许用户再次点击）
            capturedRunId = event.runId;
            pendingRunNowIdsRef.current.delete(scheduleId);
            return;
          }
          if (event.type !== 'session-bound') return;
          if (!event.sessionId) return;
          // fired 未到达前 capturedRunId 为 null，不导航（避免接受旧 run 的事件）
          if (capturedRunId === null) return;
          if (event.runId !== capturedRunId) return;
          const sessionId = event.sessionId;
          cleanup();
          void (async () => {
            const target = sessionsRef.current.find((s) => s.id === sessionId);
            navigate(await resolveSessionRoute(sessionId, target));
          })();
        });
        timer = setTimeout(cleanup, 15_000);
        pendingRunCleanupsRef.current.set(scheduleId, cleanup);
        try {
          await window.electronAPI.maker.schedule.runNow(scheduleId);
          // runNow 已成功返回但 session-bound 未在此期间到达（run 被 defer/skip）:
          // 立即清理，避免 15s 窗口内同 schedule 的其他 session-bound 触发误导航。
          // cleanup() 内部有 done guard —— 若 session-bound 已被处理，此调用为 no-op。
          cleanup();
        } catch (e) {
          cleanup();
          // The Host may have accepted the run before the call was cut off; the
          // run record is the source of truth, so this is not a failure.
          if (isUnknownRunNowOutcome(e)) {
            toast.info(t('scheduler.toast.runOutcomeUnknown'));
          } else {
            toast.error(
              t('scheduler.toast.runFailed', { error: e instanceof Error ? e.message : String(e) }),
            );
          }
        }
        return;
      }

      if (action === 'toggle-pause') {
        try {
          if (group.scheduleStatus === 'paused') {
            await invokeSchedule(
              'maker:schedule:resume',
              () => window.electronAPI.maker.schedule.resume(scheduleId),
              scheduleId,
            );
            return;
          }
          if (group.scheduleStatus === 'expired') return;
          const inflight = await invokeSchedule(
            'maker:schedule:get-inflight-count',
            () => window.electronAPI.maker.schedule.getInflightCount(scheduleId),
            scheduleId,
          ).catch(() => 0);
          if (inflight > 0) {
            const ok = await confirmDialog({
              title: t('scheduler.confirm.pause.title', { name: scheduleName }),
              description: t('scheduler.confirm.pause.withInflight', { count: inflight }),
              confirmText: t('scheduler.confirm.pause.confirm'),
              cancelText: t('scheduler.confirm.pause.cancel'),
            });
            if (!ok) return;
          }
          await invokeSchedule(
            'maker:schedule:pause',
            () => window.electronAPI.maker.schedule.pause(scheduleId),
            scheduleId,
          );
        } catch (e) {
          toast.error(
            t('scheduler.toast.actionFailed', {
              error: e instanceof Error ? e.message : String(e),
            }),
          );
        }
        return;
      }

      // Bot automation is owned by the Bots domain and must never be mutated
      // through the generic Scheduler sidebar, even if a stale cache leaks it.
      if (group.scheduleSource === 'bot') return;
      requestDeleteSchedule({
        id: scheduleId,
        name: scheduleName,
        source: group.scheduleSource,
        workingDir: group.workingDir,
        projectConfigId: group.projectConfigId,
        knownSessionIds: group.sessions.map((session) => session.id),
      });
    },
  );

  const [confirm, setConfirm] = useState<ConfirmState>(CONFIRM_INITIAL);

  // 系统级通知触发：sessions 数组每次渲染都新引用，但 callback 读 ref，
  // 不会因此重跑 transition effect。通道、失焦与灵动岛去重由共享入口收口。
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // 通知不能只查当前侧栏桶：活跃筛选、归档切换和远程会话镜像都可能让目标
  // 不在 sessionsRef 里。保留同步查找和原有兜底，避免标题解析影响通知发送。
  const allSessionsForNotificationRef = useRef(allSessionsForNotification);
  allSessionsForNotificationRef.current = allSessionsForNotification;
  const remoteSessionsForNotificationRef = useRef(remoteSessionsForNotification);
  remoteSessionsForNotificationRef.current = remoteSessionsForNotification;
  // 通知文案里的「尚未起名」兜底。走 ref 与 sessionsRef 同款:fireSessionNotification
  // 是 `[]` 依赖的稳定回调,直接闭包 t 会钉住首次渲染的语言。
  const unnamedLabelRef = useRef('');
  unnamedLabelRef.current = t('ccAgent.common.unnamedSession');
  const fireSessionNotification = useStableCallback(
    (sessionId: string, kind: 'done' | 'error' | 'needs-reply', options?: {
      inputHandoff?: true;
      inputHandoffRequestId?: string;
      alertEventId?: string;
    }) => {
      const session = findSessionNotificationSession(sessionId, [
        sessionsRef.current,
        allSessionsForNotificationRef.current,
        remoteSessionsForNotificationRef.current,
      ]);
      if (!CINDY_MAKE_ENABLED && session && isCindyMakeSource(session.source)) return;
      // Orca Worker 的完成不发独立通知 —— 等 Lead 接到 worker_report 处理完再以 Lead
      // 名义统一推一条。出错与需要确认要用户本人处理,单独通知,标题带上所属 Lead;
      // 点击按 Worker id 走 resolveSessionRoute,落到 Lead 并打开该 Worker。
      if (session && isOrcaWorkerSession(session)) {
        if (!shouldNotifyOrcaWorkerEvent(kind, session)) return;
        const leadSessionId = findOrcaLeadSessionIdForWorker(sessionId);
        const leadSession = leadSessionId
          ? findSessionNotificationSession(leadSessionId, [
              sessionsRef.current,
              allSessionsForNotificationRef.current,
            ])
          : null;
        const title = formatOrcaWorkerNotificationTitle(
          projectDraftSessionTitle(session.title, unnamedLabelRef.current),
          leadSession ? projectDraftSessionTitle(leadSession.title, unnamedLabelRef.current) : null,
        );
        if (options) sendSessionEventNotification(sessionId, title, kind, options);
        else sendSessionEventNotification(sessionId, title, kind);
        return;
      }
      // /review 审查任务不单独通知:结果回到来源任务,由来源任务的轮次收尾通知。
      if (session && isReviewSessionSource(session.source)) return;
      // 插件后台隐藏任务不单独通知;显示到任务列表后恢复。
      if (session && isBackgroundTaskNotificationTarget(session)) return;
      if (session) {
        // Listed group/IM lanes must stay silent just like the hidden-lane fallback.
        // Main independently owns their Island errors and interaction requests.
        if (session.companion?.role === 'group' || session.companion?.role === 'channel') return;
        const title = projectDraftSessionTitle(session.title, unnamedLabelRef.current);
        sendSessionEventNotification(sessionId, title, kind, {
          remoteDevice: !!session.deviceLinkDeviceId,
          remoteDeviceId: session.deviceLinkDeviceId,
          ...options,
        });
        return;
      }
      void (async () => {
        if (await isReviewSessionNotificationTarget(sessionId)) return;
        const botTitle = await botOwnedSessionNotificationTitle(sessionId);
        // 伙伴群专线不发系统通知,确认请求在群聊里提示(docs/product-rules/bot-group-chat.md §3)。
        if (botTitle === BOT_GROUP_LANE_SESSION) return;
        if (options) sendSessionEventNotification(sessionId, botTitle ?? unnamedLabelRef.current, kind, options);
        else sendSessionEventNotification(sessionId, botTitle ?? unnamedLabelRef.current, kind);
      })();
    },
  );
  const handleSessionDone = useStableCallback((sessionId: string) =>
    fireSessionNotification(sessionId, 'done'),
  );
  const handleSessionError = useStableCallback((sessionId: string, alertEventId?: string) =>
    fireSessionNotification(sessionId, 'error', alertEventId ? { alertEventId } : undefined),
  );
  const handleSessionNeedsReply = useStableCallback(
    (sessionId: string, options?: {
      inputHandoff?: true;
      inputHandoffRequestId?: string;
      alertEventId?: string;
    }) => fireSessionNotification(sessionId, 'needs-reply', options),
  );

  // /ctr 接管中的 sessionIds 集合 — SessionItem 用这个把左侧 vendor icon
  // 切成 RadioTower (radio-tower) 表"被远程接管"。detach 后自动切回 vendor。
  const attachedSessionIds = useAttachedSessionIds();

  // F-SB-7: Session status indicators — running state + attention notifications
  // 「active」按注视中的会话:files 路由下用户注视的是该会话的文件视图,
  // 完成/待回复不能按后台会话记未读、发通知(codex review);伙伴聊天页同理。
  // 本侧栏是系统通知的唯一 owner —— /bots 也用它,伙伴段本身不再观察转换。
  const { runningSessionIds, notifications, clearNotification } = useSessionRunningStatus(
    attentionSessionId,
    {
      viewedSessionSource,
      onSessionDone: handleSessionDone,
      onSessionError: handleSessionError,
      onSessionNeedsReply: handleSessionNeedsReply,
    },
  );
  const remoteScheduleIndex = useRemoteScheduleIndex();
  const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
  const remoteWaitingRows = useRemoteSidebarWaitingRows();
  // Lead 的 kind / 未读已并入其 Worker 的出错 / 等待确认(lib/orcaLeadWorkerAttention.ts)。
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const orcaLeadWorkerAttention = useOrcaLeadWorkerAttention();
  const urgentSet = useSessionAttentionUrgencySet();
  const unreadScheduleSessionIds = useMemo(() => {
    const next = new Set<string>();
    for (const [sessionId, info] of [...scheduleSessionIndex, ...remoteScheduleIndex]) {
      if (info.hasUnreadRun) next.add(sessionId);
    }
    return next;
  }, [scheduleSessionIndex, remoteScheduleIndex]);
  // 自动化分组按任务所属电脑取索引：远程会话用该设备镜像的状态、下次运行与操作身份，
  // 本机会话仍以本机索引为准（session id 全局唯一，两份不会互相覆盖真实条目）。
  const automationGroupingIndex = useMemo(
    () =>
      remoteScheduleIndex.size === 0
        ? scheduleSessionIndex
        : new Map([...remoteScheduleIndex, ...scheduleSessionIndex]),
    [scheduleSessionIndex, remoteScheduleIndex],
  );
  const activityBySession = useAgentIslandActivityMap();
  const sidebarNotifications = useMemo(() => {
    const withOrcaLeads = mergeOrcaLeadNotifications(notifications, orcaLeadWorkerAttention);
    const unreadPages = allSessionsForAttention.filter(session =>
      session.source === 'plugin-page' && activityBySession.get(session.id)?.attention).map(session => session.id);
    if (unreadScheduleSessionIds.size === 0 && !unreadPages.length) return withOrcaLeads;
    return new Set([...withOrcaLeads, ...unreadScheduleSessionIds, ...unreadPages]);
  }, [notifications, orcaLeadWorkerAttention, unreadScheduleSessionIds, activityBySession, allSessionsForAttention]);
  const remoteActivityRevision = useRemoteSessionActivityRevision();

  const markAutomationSessionRunsRead = useStableCallback((sessionId: string) => {
      const info =
        remoteProjectsStore.getSessionScheduleInfo(sessionId) ??
        scheduleSessionIndex.get(sessionId);
      // 成功进入即已读；历史失败在任务内容实际展示时确认，保留横幅、只清红点。
      const successUnreadRunIds = info ? unreadSuccessScheduleRunIds(info) : [];
      if (successUnreadRunIds.length === 0) return;
      // …AndSync:settle 后无条件触发 renderer 本地刷新。跨实例场景下这些 runId
      // 可能在 DB 里早已被另一实例标为已读(main no-op 且不广播),没有本地刷新
      // 通道的话,这里的过期未读快照永远等不到事件、红点无法自愈。
      void markScheduleRunsReadAndSync(successUnreadRunIds, getSessionDeviceId(sessionId));
    });
  const { displayRunningSessionIds } = useSessionDisplayRunningState(
    sessions,
    runningSessionIds,
  );
  const collapsedAttentionToneFor = (targetSessions: readonly Session[]) =>
    resolveCollapsedProjectAttentionTone({
      sessions: targetSessions,
      runningSessionIds: displayRunningSessionIds,
      notifications: sidebarNotifications,
      attentionKinds,
      urgentSessionIds: urgentSet,
      remotePhaseOf: (sessionId, deviceId) =>
        getRemoteSessionActivity(sessionId, deviceId)?.phase,
    });

  // 置顶区项目行的聚合灯(ProjectsSection.lampAgg / rail projectAgg 同款口径):
  // 聚合集合 = 该行下实际渲染的会话(displaySessions ?? project.sessions),
  // 灯亮进去一定找得到亮的行。revision 订阅让 device-link 远程镜像推送能触发重算。
  const pinnedRemoteActivityRevision = remoteActivityRevision;
  const pinnedProjectLamp = (list: readonly Session[]) =>
    aggregateSessionLamps(
      list,
      {
        runningSessionIds: displayRunningSessionIds,
        notifications: sidebarNotifications,
        attentionKinds,
        urgentSessionIds: urgentSet,
      },
    );

  // 本地会话用 effectiveIncludeArchived（snapshot 实际所属桶）避免切桶时先闪空；
  // device-link 远程镜像同时持有 active / archived 两桶，必须独立按 filter.status 筛选，
  // 否则本地 archived/all 请求慢或失败时会把已加载的远程归档行持续隐藏。
  //
  // 单 status 桶为何要按桶 status 显式过滤(而不是直接信任桶内全是同 status):
  // patchLocal 是跨桶 in-place mutation —— doc 模式归档(WorkdirBrowseRoute)
  // 用自己的 'all' 桶 refresh, sidebar 持有的 'active' 桶不会被刷,
  // patchLocal 留下的 status='archived' 污染就一直挂在 active 桶里,
  // 没有这道过滤就会带着 Archive 图标漏到 project 列表里。
  // device-link 跨设备远程控制:被控设备的会话(内存层,已打 deviceLinkDeviceId 标记)
  // 与本地会话一视同仁并入同一份列表 → groupSessions 自动归到独立 device: 远程项目。
  // 远端会话不在本地 DB,故走独立 store,不污染 sessionsStore / 本地链路。
  const remoteProjectSessionsRaw = useRemoteProjectSessions();
  const remoteProjectSessions = useMemo(
    () => CINDY_MAKE_ENABLED
      ? remoteProjectSessionsRaw
      : remoteProjectSessionsRaw.filter((session) => !isCindyMakeSource(session.source)),
    [remoteProjectSessionsRaw],
  );
  // 机器切换栏选中机器后整体过滤:本机 → 只本地会话;远程 → 只该机器会话。
  // 过滤在源头做,下游 grouping / pinned / projects / dialogues / date-grouped / search 自动继承。
  const selectedMachineId = useEffectiveSelectedMachineId();
  const visiblePersistentLocalProjects = useMemo(
    () =>
      selectedMachineId === MACHINE_ALL || selectedMachineId.includes(MACHINE_LOCAL)
        ? persistentLocalProjects
        : [],
    [persistentLocalProjects, selectedMachineId],
  );
  const localHostProjectOrder = useLocalHostProjectOrder({
    custom: filter.projectOrder === 'custom',
    keys: filter.manualProjectOrder,
  });
  const { orders: remoteHostProjectOrders } = useRemoteHostProjectOrders(selectedMachineId);
  const switcherDevices = useSwitcherDevices();
  // E 期「按设备分组」:远程设备顺序 + 名称/在线状态(设备切换栏同序同源)。
  // 空 map = 没有远程设备 → ProjectsSection 隐藏该分组选项、不切段。
  const remoteDeviceIndex = useMemo(
    () => buildSidebarDeviceIndex(switcherDevices),
    [switcherDevices],
  );
  const deviceListSettled = useDeviceLinkDeviceListSettled();
  const selectedDialogueDeviceResolution = useMemo(
    () => resolveDialogueDeviceTarget(selectedMachineId, switcherDevices, deviceListSettled),
    [selectedMachineId, switcherDevices, deviceListSettled],
  );
  const dialogueCreatePending = selectedDialogueDeviceResolution.status === 'pending';
  // 「所有」或含远程设备的作用域还要等 device-link 首次 sessions snapshot；
  // 否则本地 sessions 先完成时会把尚未知的远程空数组误报成真实空态。
  const activeRemoteSessionBootstrapLoading = useRemoteSessionBootstrapLoading(selectedMachineId);
  const activeRemoteSessionBootstrapLoadingDevices =
    useRemoteSessionBootstrapLoadingDevices(selectedMachineId);
  const activeRemoteSessionBootstrapFailures = useRemoteSessionBootstrapFailures(selectedMachineId);
  const archivedLoadingDeviceIds = useRemoteArchivedLoadingDeviceIds();
  const archivedFailedDeviceIds = useRemoteArchivedFailedDeviceIds();
  const archivedLoadedDeviceIds = useRemoteArchivedLoadedDeviceIds();
  const archivedRemoteSessionLoadingDevices = useMemo(
    () =>
      selectRemoteSessionBootstrapLoadingDevices({
        selectedMachineId,
        devices: switcherDevices,
        bootstrapLoadingDeviceIds: archivedLoadingDeviceIds,
      }),
    [archivedLoadingDeviceIds, selectedMachineId, switcherDevices],
  );
  const archivedRemoteSessionFailures = useMemo(
    () =>
      selectRemoteSessionBootstrapFailures({
        selectedMachineId,
        devices: switcherDevices,
        bootstrapFailedDeviceIds: archivedFailedDeviceIds,
      }),
    [archivedFailedDeviceIds, selectedMachineId, switcherDevices],
  );
  const activeArchivedPrerequisiteLoadingDevices = useMemo(
    () =>
      activeRemoteSessionBootstrapLoadingDevices.filter(
        (device) => !archivedLoadedDeviceIds.has(device.deviceId),
      ),
    [activeRemoteSessionBootstrapLoadingDevices, archivedLoadedDeviceIds],
  );
  const activeArchivedPrerequisiteFailures = useMemo(
    () =>
      activeRemoteSessionBootstrapFailures.filter(
        (device) => !archivedLoadedDeviceIds.has(device.deviceId),
      ),
    [activeRemoteSessionBootstrapFailures, archivedLoadedDeviceIds],
  );
  const remoteSessionBootstrapLoadingDevices = useMemo(() => {
    if (filter.status === 'active') return activeRemoteSessionBootstrapLoadingDevices;
    if (filter.status === 'archived') {
      return [
        ...new Map(
          [...activeArchivedPrerequisiteLoadingDevices, ...archivedRemoteSessionLoadingDevices].map(
            (device) => [device.deviceId, device],
          ),
        ).values(),
      ];
    }
    return [
      ...new Map(
        [...activeRemoteSessionBootstrapLoadingDevices, ...archivedRemoteSessionLoadingDevices].map(
          (device) => [device.deviceId, device],
        ),
      ).values(),
    ];
  }, [
    activeArchivedPrerequisiteLoadingDevices,
    activeRemoteSessionBootstrapLoadingDevices,
    archivedRemoteSessionLoadingDevices,
    filter.status,
  ]);
  const remoteSessionBootstrapFailures = useMemo(() => {
    if (filter.status === 'active') return activeRemoteSessionBootstrapFailures;
    if (filter.status === 'archived') {
      return [
        ...new Map(
          [...activeArchivedPrerequisiteFailures, ...archivedRemoteSessionFailures].map(
            (device) => [device.deviceId, device],
          ),
        ).values(),
      ];
    }
    return [
      ...new Map(
        [...activeRemoteSessionBootstrapFailures, ...archivedRemoteSessionFailures].map(
          (device) => [device.deviceId, device],
        ),
      ).values(),
    ];
  }, [
    activeArchivedPrerequisiteFailures,
    activeRemoteSessionBootstrapFailures,
    archivedRemoteSessionFailures,
    filter.status,
  ]);
  const remoteSessionBootstrapLoading =
    filter.status === 'active'
      ? activeRemoteSessionBootstrapLoading
      : filter.status === 'archived'
        ? remoteSessionBootstrapLoadingDevices.length > 0
        : activeRemoteSessionBootstrapLoading || archivedRemoteSessionLoadingDevices.length > 0;
  const deviceListRequestState = useDeviceLinkDeviceListRequestState();
  const remoteDeviceDirectoryRelevant =
    selectedMachineId === MACHINE_ALL ||
    selectedMachineId.some((deviceId) => deviceId !== MACHINE_LOCAL);
  const remoteDeviceDirectoryStatus = remoteDeviceDirectoryRelevant
    ? deviceListRequestState.status
    : 'ready';
  const loadingRemoteDeviceLabel = useMemo(
    () =>
      new Intl.ListFormat(i18n.language, { style: 'short', type: 'conjunction' }).format(
        remoteSessionBootstrapLoadingDevices.map((device) => device.name),
      ),
    [i18n.language, remoteSessionBootstrapLoadingDevices],
  );
  const untrustedTransportDevices = useSyncExternalStore(
    untrustedTransportDevicesStore.subscribe,
    untrustedTransportDevicesStore.getSnapshot,
    untrustedTransportDevicesStore.getSnapshot,
  );
  const untrustedBootstrapFailures = useMemo(
    () => remoteSessionBootstrapFailures.filter((device) => untrustedTransportDevices.has(device.deviceId)),
    [remoteSessionBootstrapFailures, untrustedTransportDevices],
  );
  const failedRemoteDeviceLabel = useMemo(
    () =>
      new Intl.ListFormat(i18n.language, { style: 'short', type: 'conjunction' }).format(
        (untrustedBootstrapFailures.length > 0 ? untrustedBootstrapFailures : remoteSessionBootstrapFailures).map(
          (device) => device.name,
        ),
      ),
    [i18n.language, remoteSessionBootstrapFailures, untrustedBootstrapFailures],
  );
  const isLoadingSidebarSessions =
    sessionsHook.isLoading ||
    remoteSessionBootstrapLoading ||
    remoteDeviceDirectoryStatus === 'loading';
  const selectedMachinePlaceholder = useSelectedMachinePlaceholder();
  const projectAliasMembers = useMemo(
    () => [...allSessionsForAttention, ...remoteProjectSessions],
    [allSessionsForAttention, remoteProjectSessions],
  );
  const scopedSidebarSessions = useMemo(
    () =>
      selectVisibleSessions(sessions, remoteProjectSessions, selectedMachineId)
        .filter(session => !session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId)).filter(
        (s) => !isOrcaWorkerSession(s) && matchesSidebarSessionStatus(s, filter.status, effectiveIncludeArchived),
      ),
    [sessions, remoteProjectSessions, selectedMachineId, filter.status, effectiveIncludeArchived],
  );
  const sidebarSessions = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        scopedSidebarSessions,
        hiddenProjectKeys,
        localPlatform,
      ),
    [scopedSidebarSessions, hiddenProjectKeys, localPlatform],
  );

  const taskCreatorIndex = useTaskCreatorIndex();
  const { hideAutomations, hideIm, hideTaskCreated, creators, lastActivity } = filter;
  const activityFilteredSessions = useMemo(() => {
    const tasks = filterSidebarTasks(
      sidebarSessions,
      { hideAutomations, hideIm, hideTaskCreated, creators, lastActivity },
      taskCreatorIndex,
    );
    return filter.pluginSources === 'all' || filter.pluginSources === undefined ? tasks
      : tasks.filter(session => matchesPluginSessionSource(session, filter.pluginSources));
  }, [sidebarSessions, hideAutomations, hideIm, hideTaskCreated, creators, lastActivity, taskCreatorIndex, filter.pluginSources]);
  // 「按设备查看」的标签要显示没在看的设备上的灯,不能用已按设备范围收窄的主列表:
  // 范围是「全部」时直接复用主列表,否则按同一套筛选重算一份全部设备的任务。
  // 项目 / Harness 筛选在分组之后才生效,不计入——灯可能略宽于点进去看到的行。
  const deviceView = useSidebarDeviceView();
  const deviceLampSessions = useMemo(() => {
    if (deviceView !== 'devices') return EMPTY_DEVICE_LAMP_SESSIONS;
    if (selectedMachineId === MACHINE_ALL) return activityFilteredSessions;
    const scoped = selectVisibleSessions(sessions, remoteProjectSessions, MACHINE_ALL)
      .filter(session => !session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId))
      .filter(session => !isOrcaWorkerSession(session)
        && matchesSidebarSessionStatus(session, filter.status, effectiveIncludeArchived));
    const tasks = filterSidebarTasks(
      sidebarSessionsWithHiddenProjectsAsDialogues(scoped, hiddenProjectKeys, localPlatform),
      { hideAutomations, hideIm, hideTaskCreated, creators, lastActivity },
      taskCreatorIndex,
    );
    return filter.pluginSources === 'all' || filter.pluginSources === undefined ? tasks
      : tasks.filter(session => matchesPluginSessionSource(session, filter.pluginSources));
  }, [deviceView, selectedMachineId, activityFilteredSessions, sessions, remoteProjectSessions,
    filter.status, effectiveIncludeArchived, hiddenProjectKeys, localPlatform, hideAutomations,
    hideIm, hideTaskCreated, creators, lastActivity, taskCreatorIndex, filter.pluginSources]);
  const deviceLamps = useMemo(
    () => aggregateDeviceLamps(deviceLampSessions, {
      runningSessionIds: displayRunningSessionIds,
      notifications: sidebarNotifications,
      attentionKinds,
      urgentSessionIds: urgentSet,
    }),
    // remoteActivityRevision 代表 remoteLampOf 读到的整表内容(非 React 状态),必须列为依赖。
    [deviceLampSessions, displayRunningSessionIds, sidebarNotifications, attentionKinds, urgentSet, remoteActivityRevision],
  );
  const statusIndependentSidebarSessions = useMemo(() => {
    const scoped = selectVisibleSessions(allSessionsForAttention, remoteProjectSessions, selectedMachineId)
      .filter(session => !isOrcaWorkerSession(session)
        && session.status !== 'deleted'
        && (!session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId)));
    return sidebarSessionsWithHiddenProjectsAsDialogues(scoped, hiddenProjectKeys, localPlatform);
  }, [allSessionsForAttention, remoteProjectSessions, selectedMachineId, hiddenProjectKeys, localPlatform]);
  const inboxFilter = filter.inbox;
  const inboxSourceSessions = useMemo(
    () => filterSidebarTasks(statusIndependentSidebarSessions, inboxFilter, taskCreatorIndex)
      .filter(session => matchesPluginSessionSource(session, filter.pluginSources)),
    [statusIndependentSidebarSessions, inboxFilter, taskCreatorIndex, filter.pluginSources],
  );
  // A teammate's own conversations and its project's tasks stay out of the inbox until they need the
  // owner; a task it opened elsewhere is ordinary work (shared with the phone).
  const isInboxTeammateTask = isTeammateOwnInboxTask;
  // Pins are shortcuts. Classify the task through its own project or dialogue in the inbox.
  const inboxGroups = useProjectGroups(inboxSourceSessions, projectAliases.aliases, true,
    undefined, localPlatform, undefined, projectAliasMembers);

  const activityFilteredPersistentLocalProjects = useMemo(
    () =>
      filterPersistentLocalProjectsByLastActivity(
        filter.creators === 'all' ? visiblePersistentLocalProjects : [],
        cutoffForLastActivity(filter.lastActivity),
      ),
    [filter.lastActivity, filter.creators, visiblePersistentLocalProjects],
  );

  /* ---- Grouping & collapse ---- */
  const { mode: taskListMode } = useTaskListMode();
  const pinnedSourceSessions = taskListMode === 'inbox' ? statusIndependentSidebarSessions : sidebarSessions;
  // 取消置顶会让打开中的任务换到别处重新挂载,告诉那一行别滚动侧栏(置顶区收起时也成立)。
  useMarkActiveTaskUnpinned(
    activeSessionId,
    pinnedSourceSessions.some((session) => session.id === activeSessionId && session.pinnedAt != null),
  );
  const allGroups = useProjectGroups(
    pinnedSourceSessions,
    projectAliases.aliases,
    false,
    visiblePersistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
  );
  // Project pinning is independent from conversation pinning. This catalogue
  // keeps pinned conversations inside their project solely for project identity
  // and project-level actions; the normal project tree above remains deduped.
  const allProjectGroups = useProjectGroups(
    pinnedSourceSessions,
    projectAliases.aliases,
    true,
    visiblePersistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
  );
  const groups = useProjectGroups(
    activityFilteredSessions,
    projectAliases.aliases,
    false,
    activityFilteredPersistentLocalProjects,
    localPlatform,
    activityFilteredSessions === sidebarSessions &&
      activityFilteredPersistentLocalProjects === visiblePersistentLocalProjects
      ? allGroups
      : undefined,
    projectAliasMembers,
  );
  // 普通项目目录也需要保留「所有会话都已单独置顶」的项目身份，供用户继续
  // 从 ProjectNode 菜单置顶整个项目；实际项目子行在渲染前仍会排除已置顶会话。
  const groupsWithPinnedProjects = useProjectGroups(
    activityFilteredSessions,
    projectAliases.aliases,
    true,
    activityFilteredPersistentLocalProjects,
    localPlatform,
    activityFilteredSessions === sidebarSessions &&
      activityFilteredPersistentLocalProjects === visiblePersistentLocalProjects
      ? allProjectGroups
      : undefined,
    projectAliasMembers,
  );
  const activeWorkingDirs = useMemo(
    () => allProjectGroups.projects.map((p) => p.projectKey),
    [allProjectGroups.projects],
  );
  const collapse = useCollapsedProjects(
    activeWorkingDirs,
    sidebarSettingsSnapshot.dataOwnerId,
    localPlatform,
  );

  // 项目过滤 GC 的「宇宙」用**全量**(不按机器过滤)项目键 —— 否则在某机器作用域下 remount,
  // gcProjectsAgainstActive 会把其它机器的项目从已保存的项目过滤里误删(它们只是被切换栏隐藏、
  // 并非不存在;codex)。collapse 仍用机器过滤后的 activeWorkingDirs(collapseAll / isAllCollapsed
  // 针对当前可见项目),渲染也仍走机器过滤后的 allGroups / groups。
  const unfilteredProjectSessions = useMemo(
    () => taskListMode === 'inbox'
      ? projectAliasMembers.filter(s => !isOrcaWorkerSession(s) && s.status !== 'deleted')
      : [...sessions, ...remoteProjectSessions].filter(
          (s) => !isOrcaWorkerSession(s) && matchesSidebarSessionStatus(s, filter.status, effectiveIncludeArchived),
        ),
    [taskListMode, projectAliasMembers, sessions, remoteProjectSessions, filter.status, effectiveIncludeArchived],
  );
  const projectUniverse = useProjectGroups(
    unfilteredProjectSessions,
    projectAliases.aliases,
    true,
    persistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
  );
  // Visibility is a negative overlay only. Keep the raw universe above for
  // filter/manual-order GC, and expose a separate catalogue to sidebar UI.
  const visibleProjectUniverse = useMemo(
    () => visibleSidebarProjects(projectUniverse.projects, hiddenProjectKeys, localPlatform),
    [projectUniverse.projects, hiddenProjectKeys, localPlatform],
  );

  // 内联会话搜索:输入行在 SidebarTopNav 末行,状态经 ConversationSearchProvider 共享;
  // query 非空时同一份顶部导航 sticky 钉住,结果替换下方列表,不再用 overlay 盖输入框。
  const { search, openSignal } = useConversationSearchContext();
  // 伙伴 / 群聊并入侧栏总搜索,命中排在会话结果之前。
  const teammateMatches = useTeammateSearchMatches(search.pinnedOnly ? '' : search.trimmed, search.lockedSessionGroupName);
  const gcProjectKeys = useMemo(
    () => projectUniverse.projects.map((p) => p.projectKey),
    [projectUniverse.projects],
  );

  /* ---- cindy://project/<workingDir>(历史 xdt-maker:// 同)深度链接消费 ----
   * MainLayout 在收到 deep-link payload 后调 requestProjectFocus(workingDir),
   * 这里订阅 pending 信号, 等 sessions 加载到位再决定 expand / scroll / toast。
   *
   * 等待时序: sessions 还在 fetch (isLoading=true) 时不动作, effect 在
   * groups.projects 变化时会再跑一次。loaded 之后:
   *   - workingDir 命中 → collapse.expand + scrollIntoView + 标题行亮一下 + consume
   *   - 不命中但被机器切换栏过滤掉了 → 先回落「所有」再判定(不消费,等 effect 重跑)
   *   - 仍不命中 → toast 提示 + consume(避免 effect 循环)
   * 命令面板打开任务时会带上 sessionId:只展开任务所在项目,任务行成为当前任务后自己滚进视野;
   * 不滚项目标题、不改机器筛选、找不到也不提示(用户要的是任务,不是项目)。
   */
  const pendingFocus = usePendingProjectFocus();
  const selfDeviceId = useOptionalAuthDeviceId();
  const isLoadingSessions = sessionsHook.isLoading;
  useEffect(() => {
    if (!pendingFocus) return;
    if (isLoadingSessions) return; // 等首次加载完
    const targetDir = pendingFocus.workingDir;
    const opensSession = Boolean(pendingFocus.sessionId);
    const targetKey = projectKeyForDeepLink(targetDir, selfDeviceId) ?? `local:${targetDir}`;
    const representativeKey = findProjectRepresentativeKey(
      groupsWithPinnedProjects.projects,
      targetKey,
      localPlatform,
    );
    if (representativeKey) {
      collapse.expand(representativeKey);
      // RAF 等 expand 触发的 re-render 完成 (project header DOM 在折叠态下已渲染,
      // 这里 RAF 主要给"刚 mount"的场景一帧时间让 querySelector 拿到节点)。
      if (!opensSession) {
        requestAnimationFrame(() => {
          scrollProjectGroupIntoView(
            sidebarScrollRef.current,
            document.querySelector(`[data-project-workingdir="${CSS.escape(representativeKey)}"]`),
          );
          markProjectLocated(representativeKey);
        });
      }
    } else if (opensSession) {
      // 任务所在项目不在当前侧边栏里(被筛选或隐藏):不打扰,直接消费。
    } else if (selectedMachineId !== MACHINE_ALL) {
      // 目标项目可能在别的机器 / 本机,被机器切换栏过滤掉了 —— 深链是「跳到这个项目」的明确意图,
      // 应越过当前过滤:回落「所有」让它重新可见,**不消费**;selectedMachineId 变 → groups.projects
      // 重算 → 本 effect 重跑,这次命中就 expand+scroll,真不存在才走下面的 toast 分支。
      // 走 Transient(只改内存不落盘):这是系统性回落、不是用户对勾选集的表态,
      // 不能把用户持久化的机器多选集永久冲掉(重启后仍恢复原勾选)。
      setSelectedMachineIdTransient(MACHINE_ALL);
      return;
    } else if (targetKey.startsWith('device:') && isLoadingSidebarSessions) {
      return;
    } else {
      toast.warning(t('ccAgent.sidebar.deepLink.projectNotFound'));
    }
    consumePendingProjectFocus();
  }, [
    pendingFocus,
    selfDeviceId,
    isLoadingSidebarSessions,
    groupsWithPinnedProjects.projects,
    collapse,
    isLoadingSessions,
    localPlatform,
    selectedMachineId,
    t,
  ]);

  /* ---- 自动展开：首条消息把 session 从未分类挪进 Project 时，
   *      若目标 Project 当前折叠，幂等展开它，避免新会话视觉上"消失"。
   *      触发条件：cc-session-patch 携带 workingDir（chatStore 只在 wasFirst
   *      时才把 workingDir 塞进 patch，正好对应"首次入组"时刻）。
   */
  useEffect(
    () =>
      onPatch((id, patch) => {
        if (!patch.workingDir) return;
        const dir = normalizeWorkingDir(patch.workingDir);
        // remoteHostId 优先用 patch 自带(chatStore 在 wasFirst 时透传);缺失时从最新
        // sessions 兜底查 —— 走 sessionsRef 读最新值,避免把 sessions 放进 deps 导致每条
        // 消息/状态 tick 都重订阅(busy 会话下开销可观)。
        const sessionRemoteHostId =
          patch.remoteHostId ?? sessionsRef.current.find((s) => s.id === id)?.remoteHostId ?? null;
        if (dir != null) {
          collapse.expand(
            projectIdentityKey(sessionRemoteHostId ? 'remote' : 'local', dir, sessionRemoteHostId),
          );
        }
      }),
    [collapse],
  );

  // GC uses the complete project catalogue for the current list mode, before
  // machine/content filters, so temporarily hidden projects remain selected.
  useSidebarFilterGc(taskListMode, gcProjectKeys, filter.gc);

  /* ---- F-PJ-10: 在 render 阶段把 filter.projects 应用到 ProjectNode 列表 ---- */
  // A teammate handed to another computer: its project here is hidden until it comes back.
  const teammatesElsewhere = useCompanionCloud().demotedBotIds;
  const visibleProjects = useMemo(() => {
    const notHidden = visibleSidebarProjects(
      withoutTeammateProjectsElsewhere(groupsWithPinnedProjects.projects, teammatesElsewhere),
      hiddenProjectKeys,
      localPlatform,
    );
    if (filter.projectsAsSet === null) return notHidden;
    const allowed = filter.projectsAsSet;
    // A teammate's project is not a project choice; the teammate filter decides its tasks.
    return notHidden.filter((project) =>
      isTeammateProjectPath(project.workingDir)
      || projectFilterIncludes(allowed, project.projectKey, localPlatform),
    );
  }, [groupsWithPinnedProjects.projects, hiddenProjectKeys, filter.projectsAsSet, localPlatform, teammatesElsewhere]);

  /* ---- M41: Vendor 过滤 — 应用到 pinned / unclassified / project sessions ---- */
  const vendorPredicate = useMemo(
    () => createSidebarVendorPredicate(filter.vendor),
    [filter.vendor],
  );

  const pinnedProjectKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entryId of filter.manualPinnedOrder) {
      const projectKey = projectKeyFromPinnedEntryId(entryId);
      if (projectKey) keys.add(projectKey);
    }
    return keys;
  }, [filter.manualPinnedOrder]);
  const pinnedProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(pinnedProjectKeys, localPlatform),
    [pinnedProjectKeys, localPlatform],
  );

  const hiddenProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(hiddenProjectKeys, localPlatform),
    [hiddenProjectKeys, localPlatform],
  );

  const visiblePinnedSessions = useMemo(() => {
    // 置顶段用 allGroups.pinned(未经"最近活跃 N 天"筛选)。
    // **筛选一律不作用于置顶区**(设计文档 §3.3 定稿;2026-08-12 用户重申):
    // 状态 / 项目 / Agent / 最近活跃四个维度都不过滤置顶——用户主动置顶就是
    // 「我要一直看见它」,被筛选条件挑走会让人以为置顶丢了。置顶区只跟随设备范围
    // (scopedSidebarSessions 之外的设备切换在上游 allGroups 已收窄)。
    return allGroups.pinned;
  }, [allGroups.pinned]);

  const visiblePinnedProjects = useMemo(() => {
    // 同上:**筛选不作用于置顶区**——项目 / Agent 维度都不过滤置顶项目及其会话
    // (设计文档 §3.3 定稿;2026-08-12 用户重申)。仍然尊重「从侧栏移除项目」,
    // 那不是筛选而是用户对该项目的显式隐藏。
    return allProjectGroups.projects.flatMap((project) => {
      if (
        projectKeyComparisonSetHas(hiddenProjectComparisonKeys, project.projectKey, localPlatform)
      ) {
        return [];
      }
      if (
        !projectKeyComparisonSetHas(pinnedProjectComparisonKeys, project.projectKey, localPlatform)
      )
        return [];

      return [
        {
          project,
          // Individually pinned conversations stay as their own siblings in the
          // Pinned section; the project container only shows the remainder.
          displaySessions: project.sessions.filter((session) => session.pinnedAt == null),
        },
      ];
    });
  }, [
    allProjectGroups.projects,
    hiddenProjectComparisonKeys,
    localPlatform,
    pinnedProjectComparisonKeys,
  ]);

  const visiblePinnedEntries = useMemo<PinnedSidebarEntry[]>(() => {
    const entries: PinnedSidebarEntry[] = [
      ...visiblePinnedSessions.map((session) => ({
        kind: 'session' as const,
        id: session.id,
        session,
      })),
      ...visiblePinnedProjects.map(({ project, displaySessions }) => ({
        kind: 'project' as const,
        id: pinnedProjectEntryId(project.projectKey),
        project,
        displaySessions,
      })),
    ];

    // Entries in the persisted order rank first. Legacy pinned conversations
    // without a rank remain at the end in their existing pinnedAt order.
    const order = filter.manualPinnedOrder;
    if (order.length === 0) return entries;
    const rank = buildPinnedSidebarRank(order, localPlatform);
    return entries.sort((a, b) => {
      const ra =
        rank.get(pinnedSidebarEntryComparisonKey(a.id, localPlatform)) ?? Number.MAX_SAFE_INTEGER;
      const rb =
        rank.get(pinnedSidebarEntryComparisonKey(b.id, localPlatform)) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }, [visiblePinnedSessions, visiblePinnedProjects, filter.manualPinnedOrder, localPlatform]);

  // 置顶项目行的折叠豁免追加集合:base 豁免(notifications ∪ runningSessionIds)
  // 只覆盖本地链路,device-link 远程 running/未读只活在远程镜像里——灯为它们
  // 点亮时,行不能被折进「显示全部」(codex review;与 ProjectsSection 的
  // lampFoldExemptIds、rail 面板的 panelNotifications 同语义)。只扫置顶项目
  // 下实际渲染的会话,集合与灯的聚合来源一致。
  const pinnedFoldExemptIds = useMemo(() => {
    const next = new Set<string>();
    for (const entry of visiblePinnedEntries) {
      if (entry.kind !== 'project') continue;
      for (const s of entry.displaySessions ?? entry.project.sessions) {
        if (remoteLampOf(s.id, s.deviceLinkDeviceId)) next.add(s.id);
      }
    }
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinnedRemoteActivityRevision 代表 remoteLampOf 读到的整表内容
  }, [visiblePinnedEntries, pinnedRemoteActivityRevision]);

  const visibleUnclassified = useMemo(() => {
    const sessions = vendorPredicate
      ? groups.unclassified.filter(vendorPredicate)
      : groups.unclassified;
    return sortSessionsForSidebar(sessions, filter.sortBy);
  }, [groups.unclassified, vendorPredicate, filter.sortBy]);

  // rail 项目面板的未分类与展开态同一门控:选中具体项目筛选时隐藏
  // (ProjectsSection.unclassifiedHidden 同判定 filter.projects !== 'all'),
  // 否则折叠面板会展示并点亮展开态刻意隐藏的会话(codex review)。
  const railUnclassified = useMemo(
    () => (filter.projects === 'all' ? visibleUnclassified : EMPTY_SESSION_LIST),
    [filter.projects, visibleUnclassified],
  );

  const visibleDialogues = useMemo(() => {
    const sessions = vendorPredicate ? groups.dialogues.filter(vendorPredicate) : groups.dialogues;
    if (filter.projectsAsSet === null) return sessions;
    return filter.projectsAsSet.has(DIALOGUE_FILTER_KEY) ? sessions : [];
  }, [groups.dialogues, vendorPredicate, filter.projectsAsSet]);
  // Group actions include pinned and content-filtered members;
  // allProjectGroups still respects device scope and task status.
  const dialogueActionSessions = allProjectGroups.dialogues;
  const dialogueFilterCount = taskListMode === 'inbox' ? dialogueActionSessions.length : allGroups.dialogues.length;
  // Harness 筛选里的插件 Harness：当前范围内任务实际用到的；已勾选但暂时没有任务的也保留，
  // 否则用户没有地方取消勾选。
  const harnessOptionSessions = taskListMode === 'inbox' ? statusIndependentSidebarSessions : sidebarSessions;
  const pluginHarnessOptions = useMemo(() => {
    const options = new Map<string, SidebarPluginHarness>();
    for (const session of harnessOptionSessions) {
      const key = sessionHarnessKey(session);
      if (!isPluginHarnessKey(key) || options.has(key)) continue;
      options.set(key, {
        key,
        providerId: session.providerId ?? null,
        deviceId: session.deviceLinkDeviceId,
        agentDeviceId: session.agentDeviceId ?? undefined,
        remoteHostId: session.remoteHostId,
        deviceConnected: session.deviceLinkConnectionStatus !== 'disconnected'
          && session.deviceLinkConnectionStatus !== 'connecting',
      });
    }
    if (filter.vendor !== 'all') {
      for (const key of filter.vendor) {
        if (isPluginHarnessKey(key) && !options.has(key)) options.set(key, { key, providerId: key });
      }
    }
    return [...options.values()];
  }, [harnessOptionSessions, filter.vendor]);

  // 对话段排序状态提升到此处:DialogueSection(展开态)受控消费,rail 对话
  // 面板按同一排序渲染——否则折叠后面板的前 N 条/折叠溢出与展开态刚排好的
  // 顺序不一致(codex review)。
  const [dialogueSortBy, setDialogueSortBy] = useState<DialogueSortBy>('recency');
  const railDialogues = useMemo(
    () => visibleDialogues.slice().sort((a, b) => compareDialogueSessions(a, b, dialogueSortBy)),
    [visibleDialogues, dialogueSortBy],
  );

  const hostProjectSort = useMemo(() => {
    const scope = projectOrderWriteScopeForSelection(selectedMachineId);
    const hostSnapshot =
      scope.kind === 'host' && scope.deviceId === null
        ? localHostProjectOrder.snapshot
        : scope.kind === 'host' && scope.deviceId
          ? remoteHostProjectOrders.get(scope.deviceId)
          : undefined;
    const hostManual =
      scope.kind === 'host' && scope.deviceId === null
        ? localHostProjectOrder.snapshot.manualProjectOrder
        : scope.kind === 'host' && scope.deviceId
          ? (controllerManualOrderForDevice(scope.deviceId, hostSnapshot) ?? [])
          : [];
    const displayed = resolveDisplayedProjectOrder(scope, hostSnapshot, filter, hostManual);
    return {
      order: displayed.manualProjectOrder,
      projectOrder: displayed.projectOrder,
      sortBy: filter.sortBy,
    };
  }, [
    filter.manualProjectOrder,
    filter.projectOrder,
    filter.sortBy,
    localHostProjectOrder.snapshot,
    remoteHostProjectOrders,
    selectedMachineId,
  ]);

  const projectPriorityProjection = useMemo(() => {
    const waiting = new Set<string>(urgentSet);
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
    }
    const base = {
      runningSessionIds: displayRunningSessionIds,
      attentionSessionIds: sidebarNotifications,
      waitingSessionIds: waiting,
      remoteUnreadScheduleRows,
      remoteWaitingRows,
    };
    const natural = sidebarPriorityContext(
      base,
      [
        ...allProjectGroups.projects.flatMap((project) => project.sessions),
        ...visibleDialogues,
        ...visibleUnclassified,
      ],
      (session) => getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase,
    );
    const hold = advanceViewedPriorityHold(
      {
        prevViewedId: viewedPriorityHold.prevViewedId,
        heldPriorityRanks: new Map(viewedPriorityHold.heldPriorityRanks),
        recentlyViewedAtMs: new Map(viewedPriorityHold.recentlyViewedAtMs),
      },
      viewedSessionId ?? activeSessionId,
      natural,
      Date.now(),
    );
    return {
      base,
      context: {
        ...natural,
        heldPriorityRanks: hold.heldPriorityRanks,
        recentlyViewedAtMs: hold.recentlyViewedAtMs,
      },
      hold,
    };
  }, [
    activeSessionId,
    attentionKinds,
    displayRunningSessionIds,
    remoteActivityRevision,
    remoteUnreadScheduleRows,
    remoteWaitingRows,
    sidebarNotifications,
    urgentSet,
    viewedSessionId,
    visibleDialogues,
    allProjectGroups.projects,
    visibleUnclassified,
  ]);
  const projectPriorityContext = projectPriorityProjection.context;
  // 置顶区的顶层顺序独立；项目子任务继续遵循主列表排序。
  const pinnedSortContext = filter.sortBy === 'priority' ? projectPriorityContext : undefined;
  const sortedPinnedEntries = useMemo(
    () => sortPinnedSidebarEntries(visiblePinnedEntries, filter.pinnedSortBy).map((entry) =>
      entry.kind === 'project'
        ? {
            ...entry,
            displaySessions: sortSessionsForMainList(
              entry.displaySessions ?? entry.project.sessions,
              filter.sortBy,
              pinnedSortContext,
            ),
          }
        : entry,
    ),
    [visiblePinnedEntries, filter.pinnedSortBy, filter.sortBy, pinnedSortContext],
  );

  const visibleProjectsWithVendor = useMemo(() => {
    const unpinnedProjects = visibleProjects.filter(
      (project) =>
        !projectKeyComparisonSetHas(pinnedProjectComparisonKeys, project.projectKey, localPlatform),
    );
    const projects = unpinnedProjects.flatMap((project) => {
      const matchingSessions = vendorPredicate
        ? project.sessions.filter(vendorPredicate)
        : project.sessions;
      if (
        matchingSessions.length === 0 &&
        (!project.isPersistentLocal ||
          (vendorPredicate && !persistentProjectMatchesVendor(project, vendorPredicate)))
      )
        return [];
      return [
        withProjectSessions(project, matchingSessions.filter((session) => session.pinnedAt == null)),
      ];
    });
    return sortProjectsForSidebar(
      projects,
      hostProjectSort.sortBy,
      hostProjectSort.order,
      hostProjectSort.projectOrder,
      localPlatform,
      projectPriorityContext,
    );
  }, [
    visibleProjects,
    pinnedProjectComparisonKeys,
    localPlatform,
    vendorPredicate,
    hostProjectSort,
    projectPriorityContext,
  ]);

  const inboxSessions = useMemo(() => {
    const projects = visibleSidebarProjects(
      withoutTeammateProjectsElsewhere(inboxGroups.projects, teammatesElsewhere),
      hiddenProjectKeys, localPlatform,
    ).filter(project =>
      (inboxFilter.projectsAsSet === null || isTeammateProjectPath(project.workingDir)
        || projectFilterIncludes(inboxFilter.projectsAsSet, project.projectKey, localPlatform)));
    const scoped = [
      ...projects.flatMap(project => project.sessions),
      ...(inboxFilter.projectsAsSet === null || inboxFilter.projectsAsSet.has(DIALOGUE_FILTER_KEY) ? inboxGroups.dialogues : []),
      ...(inboxFilter.projects === 'all' ? inboxGroups.unclassified : []),
    ];
    const inboxVendorPredicate = harnessFilterPredicate(inboxFilter.vendor);
    return inboxVendorPredicate ? scoped.filter(inboxVendorPredicate) : scoped;
  }, [inboxGroups, teammatesElsewhere, hiddenProjectKeys, localPlatform,
    inboxFilter]);

  const inboxLocalUrgentSessionIds = useMemo(() => new Set(
    [...scheduleSessionIndex].filter(([, info]) => info.hasUnreadFailedRun).map(([id]) => id),
  ), [scheduleSessionIndex]);
  const inboxPriorityContext = useMemo(() => {
    const base = projectPriorityProjection.context;
    const attention = new Set(mergeOrcaLeadNotifications(notifications, orcaLeadWorkerAttention));
    const waiting = new Set(inboxLocalUrgentSessionIds);
    for (const [id, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(id);
    }
    for (const [id, info] of scheduleSessionIndex) {
      if (info.hasUnreadRun) attention.add(id);
    }
    const seen = new Set<string>();
    const held = new Map(base.heldPriorityRanks);
    for (const { id } of inboxSessions) {
      // A hold keyed only by task ID cannot identify a row when IDs collide.
      if (seen.has(id)) held.delete(id);
      seen.add(id);
    }
    return {
      ...base,
      runningSessionIds: displayRunningSessionIds,
      attentionSessionIds: attention,
      waitingSessionIds: waiting,
      heldPriorityRanks: held,
    };
  }, [projectPriorityProjection.context, notifications, orcaLeadWorkerAttention,
    attentionKinds, scheduleSessionIndex, inboxSessions, displayRunningSessionIds, inboxLocalUrgentSessionIds]);
  const { now: inboxNow, hasUnread } = useInboxUnread(
    inboxSessions, inboxPriorityContext, isInboxTeammateTask,
  );
  const inboxErrorSessionIds = useMemo(() => {
    if (taskListMode !== 'inbox') return undefined;
    const ids = new Set<string>();
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'error') ids.add(sessionId);
    }
    return ids;
  }, [taskListMode, attentionKinds]);

  const inboxEnvironmentHealth = useEnvironmentHealthAlerts({
    enabled: taskListMode === 'inbox',
    localSessions: inboxSessions,
    scheduleSessions: sessions,
    errorSessionIds: inboxErrorSessionIds,
  });
  const reportUnread = useContext(InboxUnreadReporter);
  useLayoutEffect(() => {
    reportUnread?.(hasUnread);
    return () => reportUnread?.(false);
  }, [reportUnread, hasUnread]);

  // 折叠 rail 没有独立的 Pinned 项目瓷砖，因此项目面板必须保留置顶项目，
  // 否则侧栏折叠后这些项目及其取消置顶入口都会完全不可达。
  const visibleRailProjectsWithVendor = useMemo(() => {
    const projects = visibleProjects.flatMap((project) => {
      const matchingSessions = vendorPredicate
        ? project.sessions.filter(vendorPredicate)
        : project.sessions;
      if (
        matchingSessions.length === 0 &&
        (!project.isPersistentLocal ||
          (vendorPredicate && !persistentProjectMatchesVendor(project, vendorPredicate)))
      )
        return [];
      return [
        {
          ...project,
          sessions: matchingSessions.filter((session) => session.pinnedAt == null),
        },
      ];
    });
    return sortProjectsForSidebar(
      projects,
      hostProjectSort.sortBy,
      hostProjectSort.order,
      hostProjectSort.projectOrder,
      localPlatform,
      projectPriorityContext,
    );
  }, [visibleProjects, vendorPredicate, hostProjectSort, localPlatform, projectPriorityContext]);

  /**
   * Pinned 拖拽落定回调。SortableList 给的是当前 visible（含 vendor / projectsFilter
   * 过滤 + manualPinnedOrder 应用后）段内的新顺序 id 列表。
   *
   * fullActivePinnedIds 取**未过滤**的全量活跃置顶（本地 sessions + 全部远程，不受机器切换栏 /
   * vendor 过滤影响），让 normalizeManualPinnedOrder 顺手 GC 掉已取消置顶 / 已删除的旧 id；再用
   * mergeVisibleReorder 把可见子集的新顺序**原位** merge 回完整顺序 —— 不可见的置顶项（其它机器 /
   * vendor）保持原位:既不丢失（修 #331 机器过滤引入的持久化顺序丢失），也不被挪到末尾。
   */
  const handlePinnedReorder = useStableCallback((visibleNewOrder: string[]) => {
      // baseline 与置顶段同序(pinnedSessionIdsInDisplayOrder 内部按 status→pinnedAt desc 排,含归档
      // 置顶),保证首次过滤态拖拽、manualPinnedOrder 还空时,隐藏置顶项不因 baseline 顺序不符而跳位。
      const pinnedSessionIds = pinnedSessionIdsInDisplayOrder([
        ...sessions,
        ...remoteProjectSessions,
      ]);
      const fullActivePinnedIds = activePinnedSidebarEntryIds(
        filter.manualPinnedOrder,
        pinnedSessionIds,
        localPlatform,
      );
      const comparisonKey = (entryId: string) =>
        pinnedSidebarEntryComparisonKey(entryId, localPlatform);
      const { baseOrder, order } = buildManualPinnedReorder(
        filter.manualPinnedOrder,
        fullActivePinnedIds,
        visibleNewOrder,
        comparisonKey,
      );
      void filter.setManualPinnedOrder(order, fullActivePinnedIds, baseOrder).catch((err) => {
        log.warn('failed to persist pinned order', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
      });
    });

  // D 期:按日期分组已删除(visibleDateSessions 随 DateGroupedSessionsSection 一并下线)。
  // 与 ProjectsSection.deviceGroupingAvailable 同一门控:有远程设备即可用,
  // 范围收窄到单台机器时也保留。占位分支也要挂范围标题,不能各写一份。
  const deviceGroupingAvailable = (remoteDeviceIndex?.size ?? 0) > 0;

  const unsettledRemoteDeviceIds = new Set(
    [...remoteSessionBootstrapLoadingDevices, ...remoteSessionBootstrapFailures].map(
      (device) => device.deviceId,
    ),
  );
  const hasTaskListContent =
    (deviceGroupingAvailable &&
      filter.groupDevice &&
      hasSettledOnlineDeviceSection(
        remoteDeviceIndex,
        selectedMachineId,
        unsettledRemoteDeviceIds,
      )) ||
    visibleUnclassified.length > 0 ||
    visibleProjectsWithVendor.length > 0 ||
    visibleDialogues.length > 0;
  const hasVisibleSidebarContent = visiblePinnedEntries.length > 0
    || (taskListMode === 'inbox' ? inboxSessions.length > 0 : hasTaskListContent);

  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(() => new Set());
  const [selectionAnchorSessionId, setSelectionAnchorSessionId] = useState<string | null>(null);
  // 这几个值 handleSessionClick 只在「点击那一刻」读一次。留在它的 deps 里会让
  // 每次点击(:setSelectionAnchorSessionId 必触发)和每次切换都重建 handler,
  // 行的 onClick 跟着换引用 → 整表 memo 失效重画一遍(SessionItem.tsx 不变量 #3)。
  // 经 ref 读还顺带避开闭包陈旧:拿到的是最新值而非渲染时快照。
  // attention / running / 未读集合更是:点进去会先清通知,若留在 deps 里,刚点的
  // 那一下就会换掉整表 onClick,把「切任务」变成「全表重画」。
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const urgentSetRef = useRef(urgentSet);
  urgentSetRef.current = urgentSet;
  const attentionKindsRef = useRef(attentionKinds);
  attentionKindsRef.current = attentionKinds;
  const runningSessionIdsRef = useRef(displayRunningSessionIds);
  runningSessionIdsRef.current = displayRunningSessionIds;
  const sidebarNotificationsRef = useRef(sidebarNotifications);
  sidebarNotificationsRef.current = sidebarNotifications;
  const remoteWaitingRowsRef = useRef(remoteWaitingRows);
  remoteWaitingRowsRef.current = remoteWaitingRows;
  // viewedSessionId 同理:handleActionClick 只在触发归档那一刻用它算重定向目标。
  const viewedSessionIdRef = useRef(viewedSessionId);
  viewedSessionIdRef.current = viewedSessionId;
  const selectedSessionIdsRef = useRef(selectedSessionIds);
  selectedSessionIdsRef.current = selectedSessionIds;
  const selectionAnchorSessionIdRef = useRef(selectionAnchorSessionId);
  selectionAnchorSessionIdRef.current = selectionAnchorSessionId;
  const [bulkActionPending, setBulkActionPending] = useState<BulkSessionAction | null>(null);
  const sidebarScrollRef = useRef<HTMLDivElement>(null);
  /**
   * 顶部溢出渐隐(2026-08-12 用户反馈):滚动后列表首行会紧贴固定的「新建」被硬切,
   * 露出半截字。**只在真的滚动了才启用**——未滚动时不加 mask,首行 hover 胶囊 /
   * 焦点环不会被裁(与右栏 TabBar 的 side-aware fade 同一取舍,见其 edgeFade 注释)。
   * 用 mask-image(基于 alpha)而非叠色块:透出的是侧栏自身背景,light / dark /
   * 任意扩展主题天然正确,不需要按主题取色。
   */
  /**
   * 空白处右键打开的整理菜单(2026-08-12 用户裁决)。任务行 / 项目行 / 对话组头
   * 各自处理菜单，并在自己的 onContextMenu 里 stopPropagation。
   */
  const [organizeMenuPos, setOrganizeMenuPos] = useState<{ x: number; y: number } | null>(null);
  const handleSidebarBlankContextMenu = useStableCallback((event: React.MouseEvent) => {
    event.preventDefault();
    setOrganizeMenuPos({ x: event.clientX, y: event.clientY });
  });
  const [topFade, setTopFade] = useState(false);
  const searchActive = Boolean(search.trimmed);
  const searchActiveRef = useRef(searchActive);
  searchActiveRef.current = searchActive;
  // 搜索激活前持续记下列表 scrollTop:layout effect 跑时原列表已经 hidden,
  // 那时再读会被浏览器钳成 0。
  const lastListScrollTopRef = useRef(0);
  // 列表还原位置只记用户自己滚出来的偏移,不记程序化打开 / focus 带出来的滚动。
  // 「在此项目内搜索」先冻住再滚到顶部露出搜索行;没打字就点走 / 失焦则还原并解冻。
  const freezeListScrollOnOpenRef = useRef(false);
  const lastOpenSignalRef = useRef(openSignal);
  if (openSignal !== lastOpenSignalRef.current) {
    lastOpenSignalRef.current = openSignal;
    if (openSignal > 0 && !searchActive) {
      freezeListScrollOnOpenRef.current = true;
    }
  }
  useEffect(() => {
    const el = sidebarScrollRef.current;
    if (!el) return undefined;
    const update = () => {
      if (!searchActiveRef.current && !freezeListScrollOnOpenRef.current) {
        lastListScrollTopRef.current = el.scrollTop;
      }
      const next = el.scrollTop > 1;
      setTopFade((prev) => (prev === next ? prev : next));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    // jsdom 无 ResizeObserver(仓库同款 guard,见 TabBar / RolePillDropdown)。
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, []);
  const restoreListScroll = useStableCallback(() => {
    freezeListScrollOnOpenRef.current = false;
    sidebarScrollRef.current?.scrollTo({ top: lastListScrollTopRef.current });
  });
  // 指针手势期间不还原滚动:按下的按钮会在 click 前被滚走,第一次点击被吞。
  // 空查询取消和有查询退出共用这一条,等 pointerup 后再还原。
  const pointerDownRef = useRef(false);
  const pendingRestoreRef = useRef(false);
  const restoreListScrollAfterPointer = useStableCallback(() => {
    if (pointerDownRef.current) {
      pendingRestoreRef.current = true;
      return;
    }
    pendingRestoreRef.current = false;
    restoreListScroll();
  });
  useEffect(() => {
    const onPointerDown = () => {
      pointerDownRef.current = true;
    };
    const onPointerEnd = () => {
      pointerDownRef.current = false;
      if (!pendingRestoreRef.current) return;
      pendingRestoreRef.current = false;
      window.setTimeout(() => restoreListScroll(), 0);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
    };
  }, [restoreListScroll]);
  useLayoutEffect(() => {
    if (openSignal === 0 || searchActive || !freezeListScrollOnOpenRef.current) return;
    sidebarScrollRef.current?.scrollTo({ top: 0 });
  }, [openSignal, searchActive]);
  useEffect(() => {
    if (searchActive || !freezeListScrollOnOpenRef.current) return undefined;
    const isOutsideSearch = (event: Event) => {
      const target = event.target as Element | null;
      if (!target) return false;
      if (target.closest(CONVERSATION_SEARCH_KEEPALIVE_SELECTOR)) return false;
      return true;
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!isOutsideSearch(event)) return;
      restoreListScrollAfterPointer();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isOutsideSearch(event) || pointerDownRef.current) return;
      restoreListScroll();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [openSignal, searchActive, restoreListScroll, restoreListScrollAfterPointer]);
  // 搜索结果替换同一滚动容器里的列表:打开 / 换词 / 换筛选时滚回顶部;
  // 清查询时还原搜索前记下的列表位置。
  const wasSearchActiveRef = useRef(false);
  const searchProjectKey = Array.isArray(search.projectSelection)
    ? search.projectSelection.join('\0')
    : search.projectSelection;
  useLayoutEffect(() => {
    const el = sidebarScrollRef.current;
    if (!el) return;
    if (searchActive) {
      freezeListScrollOnOpenRef.current = false;
      pendingRestoreRef.current = false;
      el.scrollTo({ top: 0 });
    } else if (wasSearchActiveRef.current) {
      restoreListScrollAfterPointer();
    }
    wasSearchActiveRef.current = searchActive;
  }, [
    searchActive,
    search.trimmed,
    search.statusFilter,
    search.agentFilter,
    search.lastActivityFilter,
    search.sortBy,
    searchProjectKey,
    restoreListScrollAfterPointer,
  ]);
  // 含远程会话:device-link 远程行也渲染在可选行里,bulk 选择/归档/删除必须能解析到它们
  // (否则选中远程行 → 计数加了但 archive/delete 查 sessionsById 落空、静默忽略)。
  const sessionsById = useMemo(
    () => new Map([...allSessionsForAttention, ...sessions, ...remoteProjectSessions].map((session) => [session.id, session])),
    [allSessionsForAttention, sessions, remoteProjectSessions],
  );
  // 与 sessionsRef 同理:行级 handler 只在「点击那一刻」查表,不该因为表换了引用就
  // 重建自身 —— 否则 SessionItem 的 memo 会被整表打穿(SessionItem.tsx 不变量第 3 条)。
  const sessionsByIdRef = useRef(sessionsById);
  sessionsByIdRef.current = sessionsById;
  // 同理:归档预检只在点击那一刻查一次 attached 集合。每次 binding:changed 都会
  // 换一个新 Set 引用,放进 handleActionClick 的 deps 会让整表行 handler 重建。
  const attachedSessionIdsRef = useRef(attachedSessionIds);
  attachedSessionIdsRef.current = attachedSessionIds;
  const selectedSessions = useMemo(
    () =>
      [...selectedSessionIds]
        .map((id) => sessionsById.get(id))
        .filter((session): session is (typeof sessions)[number] => session != null),
    [selectedSessionIds, sessionsById],
  );
  const selectedActiveSessionCount = useMemo(
    () => selectedSessions.filter((session) => session.status === 'active').length,
    [selectedSessions],
  );

  const resolveSessionRemovalRedirect = useStableCallback(
    async (
      removedSessionIds: ReadonlySet<string>,
      anchorSessionId: string,
      orderedSessionIds = getVisibleSidebarSessionIds(sidebarScrollRef.current),
    ): Promise<string | null> => {
      const nextSessionId = pickSessionIdAfterRemoval(
        orderedSessionIds,
        removedSessionIds,
        anchorSessionId,
      );
      if (nextSessionId) {
        return resolveSessionRoute(nextSessionId, sessionsById.get(nextSessionId));
      }
      return orderedSessionIds.includes(anchorSessionId) ? '/cc-agent/new' : null;
    },
  );

  const pruneSelectionToRenderedRows = useStableCallback(() => {
    if (selectedSessionIdsRef.current.size === 0 && selectionAnchorSessionIdRef.current == null) {
      return;
    }
    const renderedSessionIds = new Set(getVisibleSidebarSessionIds(sidebarScrollRef.current));
    setSelectedSessionIds((prev) => {
      const next = new Set([...prev].filter((id) => renderedSessionIds.has(id)));
      return sameStringSet(prev, next) ? prev : next;
    });
    setSelectionAnchorSessionId((prev) => (prev && renderedSessionIds.has(prev) ? prev : null));
  });

  // 只在真有多选集合时才盯 DOM。单击也会写下 selectionAnchorSessionId 当
  // Shift 范围锚点,那不算多选;锚点失效时 Shift 点击会现场用可见行校验。
  // 若把锚点算进去,首次点击后观察器会一直挂着,运行态/未读子节点增删又把
  // getVisibleSidebarSessionIds 打回整表布局税。
  const hasSidebarSelection = selectedSessionIds.size > 0;
  useEffect(() => {
    if (!hasSidebarSelection) return undefined;
    const root = sidebarScrollRef.current;
    if (!root) return undefined;
    const observer = new MutationObserver(pruneSelectionToRenderedRows);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [hasSidebarSelection, pruneSelectionToRenderedRows]);

  const handleClearSelection = useStableCallback(() => {
    setSelectedSessionIds((prev) => (prev.size === 0 ? prev : new Set()));
    setSelectionAnchorSessionId((prev) => (prev === null ? prev : null));
  });

  useEffect(() => {
    if (onScheduleMatch || onNewMakerMatch) handleClearSelection();
  }, [onScheduleMatch, onNewMakerMatch, handleClearSelection]);

  useEffect(() => {
    if (!hasSidebarSelection) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.keyCode === 229 ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.defaultPrevented
      ) {
        return;
      }
      if (isEditableKeyboardTarget(event.target)) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]',
        )
      ) {
        return;
      }
      if (document.querySelector('[data-morph-side]')) return;
      event.preventDefault();
      handleClearSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasSidebarSelection, handleClearSelection]);


  // 远程会话的已读回执有两类首发即失的场景,都靠本 memo 的 key 变化驱动重跑补发:
  //  1. 恢复 / 深链直开:effect 先于 remoteProjectsStore 完成 sessionId→deviceId 起源
  //     解析,首次清点只走了本机 IPC(key: undefined → `${deviceId}:...`)。
  //  2. 目标设备断线中打开:回执 invoke 失败被吞,重连后仅连接状态变化——把
  //     deviceLinkConnectionStatus 并入 key(`...:disconnected` → `...:connected`),
  //     重连即重跑补发。本机 IPC / run 标已读重发均幂等。
  // 整段回执/清角标语义按 viewedSessionId(= activeSessionId,files 路由下兜底
  // 到被浏览文件的会话):用户看着哪个会话,哪个会话就不该积未读。
  const activeSessionRemoteReceiptKey = useMemo(() => {
    if (!viewedSessionId) return undefined;
    const deviceId = getSessionDeviceId(viewedSessionId);
    if (!deviceId) return undefined;
    const remote = remoteProjectSessions.find((s) => s.id === viewedSessionId);
    return `${deviceId}:${remote?.deviceLinkConnectionStatus ?? 'unknown'}`;
  }, [viewedSessionId, remoteProjectSessions]);
  // 注视中完成的远程 turn:被控端推来 attention=true 的活动包,但上面的 key 只含
  // 设备与连接态,不会重跑回执 effect。触发条件用**活动签名变化且 attention=true**
  // (与手机端 / 咽喉重定基同语义):仅凭 false→true 布尔沿会漏掉「attention 一直为
  // true 但内容更新」的场景(前一次收尾包丢失 / 延迟时,新 completed/error/
  // needs-interaction 到来布尔值不变)。attention 回落不计——那通常是本回执生效后
  // relay 推回的收尾包,重发只是无谓 invoke。
  const activeRemoteActivity = useRemoteSessionActivity(
    viewedSessionId ?? '',
    getSessionDeviceId(viewedSessionId ?? ''),
  );
  const activeRemoteAttention = activeRemoteActivity?.attention === true;
  const activeRemoteActivitySig = activeRemoteActivity
    ? `${activeRemoteActivity.phase}|${activeRemoteActivity.attention === true ? 1 : 0}|${activeRemoteActivity.interactionKind ?? ''}|${activeRemoteActivity.compactDetail}`
    : 'none';
  const [activeRemoteAttentionRev, setActiveRemoteAttentionRev] = useState(0);
  const prevActiveRemoteActivitySigRef = useRef<string | null>(null);
  useEffect(() => {
    const prevSig = prevActiveRemoteActivitySigRef.current ?? activeRemoteActivitySig;
    if (activeRemoteAttention && activeRemoteActivitySig !== prevSig) {
      setActiveRemoteAttentionRev((rev) => rev + 1);
    }
    prevActiveRemoteActivitySigRef.current = activeRemoteActivitySig;
  }, [activeRemoteActivitySig, activeRemoteAttention]);
  const viewingOrdinarySession = isOrdinaryViewedSessionSource(viewedSessionSource);
  useEffect(() => {
    if (!viewedSessionId || !viewingOrdinarySession) return;
    markAutomationSessionRunsRead(viewedSessionId);
    clearSystemSessionAttention(viewedSessionId);
  }, [
    viewedSessionId,
    activeSessionRemoteReceiptKey,
    activeRemoteAttentionRev,
    markAutomationSessionRunsRead,
    scheduleSessionIndex,
    remoteScheduleIndex,
    viewingOrdinarySession,
  ]);

  // 用户从 Dock badge / taskbar flash 点回 app 时,如果 viewedSessionId 没变,
  // route-driven effect 不会重跑,系统角标会残留。监听 window focus 兜底清当前
  // 注视中会话的角标,正好覆盖这一回流场景。
  useEffect(() => {
    if (!viewedSessionId || !viewingOrdinarySession) return;
    const handler = () => {
      clearSystemSessionAttention(viewedSessionId);
    };
    window.addEventListener('focus', handler);
    return () => window.removeEventListener('focus', handler);
  }, [viewedSessionId, viewingOrdinarySession]);

  const handleSessionClick = useStableCallback(
    async (id: string, modifiers?: SessionClickModifiers) => {
      const action = resolveSidebarSessionClickAction({
        id,
        modifiers,
        selectedIds: selectedSessionIdsRef.current,
        anchorId: selectionAnchorSessionIdRef.current,
        getVisibleIds: () => getVisibleSidebarSessionIds(sidebarScrollRef.current),
      });
      if (action.kind === 'update-selection') {
        setSelectedSessionIds(action.selectedIds);
        setSelectionAnchorSessionId(action.anchorId);
        return;
      }
      const target = sessionsByIdRef.current.get(id);
      if (action.kind === 'open-new-window') {
        if (target && isRemoteSessionWriteBlocked(target)) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
          return;
        }
        void openTargetInNewWindow(id, target?.deviceLinkDeviceId);
        return;
      }
      if (action.clearSelection) {
        setSelectedSessionIds(new Set());
      }
      setSelectionAnchorSessionId(action.anchorId);
      // 清点会先于路由更新抹掉 attention。必须先按当前档位钉住,否则
      // ProjectsSection 首次 hold 只能读到 rest,刚打开的完成未读仍会立刻沉底。
      const waiting = new Set(urgentSetRef.current);
      for (const [sessionId, kind] of attentionKindsRef.current) {
        if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
      }
      holdSidebarViewedPriority(
        id,
        sidebarPriorityContext(
          {
            runningSessionIds: runningSessionIdsRef.current,
            attentionSessionIds: sidebarNotificationsRef.current,
            waitingSessionIds: waiting,
            remoteWaitingRows: remoteWaitingRowsRef.current,
          },
          target ? [target] : [],
          (session) => getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase,
        ),
      );
      // F-SB-7: Clear done notification on click
      if (target && target.source !== 'plugin-page') {
        clearNotification(id);
        markAutomationSessionRunsRead(id);
        clearSystemSessionAttention(id);
      }
      if (target?.orcaRole === 'lead') {
        const worker = pendingOrcaWorkerQuestion(id);
        if (worker) {
          makerChatStore.setAskUserViewerState(worker.chatSessionId, 'expanded');
          const search = target.deviceLinkDeviceId ? new URLSearchParams({ device: target.deviceLinkDeviceId }).toString() : '';
          navigate(orcaWorkerSessionRoute(id, worker.workerSessionId, search));
          return;
        }
        if (makerChatStore.getRunningSnapshot().get(id)?.hasPendingAskUser) {
          makerChatStore.setAskUserViewerState(id, 'expanded');
        }
      }
      if (id === activeSessionIdRef.current) return; // No duplicate navigate.
      if (import.meta.env.DEV) perfLog.debug(`sidebar:click sid=${id}`); // 纯诊断,生产剔除
      navigate(await resolveSessionRoute(id, target));
    },
  );

  /* ---- mod+1..9 快速切换对话 + 按住修饰键浮现序号徽标(复刻 Codex 桌面版) ----
   * 序号口径 = getVisibleSidebarSessionIds 的渲染顺序(含置顶区),与 shift 范围
   * 多选 / 删除后跳转同一权威实现。副窗不启用:副窗侧栏默认折叠,快捷键切副窗
   * 自己的列表反直觉。搜索 overlay 打开(search.trimmed 非空)时同样让路:
   * overlay 盖住列表,槽位仍指向被盖住的行会无提示跳到看不见的目标,徽标也
   * 被遮住。折叠态自然失效:隐藏 wrapper 里的行被可见性过滤剔除,handler
   * 拿不到目标返回 false 让路。 */
  const sessionSwitchEnabled = !isSecondaryWindow() && !search.trimmed;
  const handleSwitchSessionSlot = useStableCallback((slotIndex: number) => {
      const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
      const id = visibleIds[slotIndex];
      if (!id) return false;
      // 复用行点击唯一入口,继承清通知 / 同对话去重 / Orca 角色路由。
      void handleSessionClick(id);
      return true;
    });
  /* Codex Micro 旋钮:左转沿侧栏列表往上,右转往下 —— 跟着屏幕上的列表走,
   * 不是抽象的"上一个/下一个"。序号口径与 mod+1..9 完全相同:都取
   * getVisibleSidebarSessionIds 的真实渲染顺序,所以分组、置顶区、折叠与搜索
   * 过滤天然一致,所见即所得。「新建」是列表最上面那一站(它在 SidebarTopNav
   * 里、不是会话行,所以由 pickAdjacentSessionId 单独补进序列)。到头停住不
   * 回绕:旋钮是连续控件,从末尾绕回开头会把用户甩到看不见的地方,还感觉不到
   * 列表已经到边。 */
  const onNewMakerMatchRef = useRef(onNewMakerMatch);
  onNewMakerMatchRef.current = onNewMakerMatch;
  useEffect(() => {
    if (!sessionSwitchEnabled) return;
    return onRequestSessionSwitch((direction) => {
      const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
      // 已经停在新建页时按"第 0 站"计,这样右转能进入列表第一条。
      const activeId = onNewMakerMatchRef.current ? null : (activeSessionIdRef.current ?? null);
      const target = pickAdjacentSessionId(visibleIds, activeId, direction);
      if (!target) return;
      if (target.kind === 'new-task') {
        navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(location.pathname) });
        return;
      }
      // 同样复用行点击唯一入口,继承清通知 / 同对话去重 / Orca 角色路由。
      void handleSessionClick(target.sessionId);
    });
  }, [handleSessionClick, location.pathname, navigate, sessionSwitchEnabled]);

  useAppShortcut('switch-session-1', () => handleSwitchSessionSlot(0), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-2', () => handleSwitchSessionSlot(1), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-3', () => handleSwitchSessionSlot(2), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-4', () => handleSwitchSessionSlot(3), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-5', () => handleSwitchSessionSlot(4), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-6', () => handleSwitchSessionSlot(5), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-7', () => handleSwitchSessionSlot(6), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-8', () => handleSwitchSessionSlot(7), {
    enabled: sessionSwitchEnabled,
  });
  useAppShortcut('switch-session-9', () => handleSwitchSessionSlot(8), {
    enabled: sessionSwitchEnabled,
  });

  // 按住态徽标 map:按当前可见顺序构建,并在按住期间用 MutationObserver 跟随
  // 列表变化重建 —— 后台事件(自动化会话冒顶、远程会话上线等)可实时重排列表,
  // 徽标必须与执行侧 handler 的实时取值保持同一口径,否则显示的序号会指向
  // 重排前的行。标签取生效组合的显示形(mac '⌘1' / win 'Ctrl+1',跟随用户
  // 改绑),删除绑定或让位后的槽位无徽标。写入 sessionOrdinalBadges 模块
  // store,由 SessionItem / SessionCard 精准订阅。
  const switchModifierHeld = useModifierHold({
    enabled: sessionSwitchEnabled,
    preserveOnKeyDown: preserveSwitchHintOnKeyDown,
  });
  useEffect(() => {
    if (!switchModifierHeld) return;
    let lastSerialized: string | null = null;
    const rebuild = () => {
      const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
      const platform = getAppShortcutPlatform();
      const badges = new Map<string, string>();
      SWITCH_SESSION_SHORTCUT_IDS.forEach((shortcutId, index) => {
        const sessionId = visibleIds[index];
        if (!sessionId) return;
        const combo = getAppShortcutCombos(shortcutId)[0];
        if (!combo) return;
        badges.set(sessionId, formatAppShortcutCombo(combo, platform));
      });
      // 内容级去重:徽标自身的插入/移除同样触发 observer 回调,相同内容不再
      // 写 store,切断 set → 渲染 → observe → set 的空转循环。
      const serialized = JSON.stringify([...badges]);
      if (serialized === lastSerialized) return;
      lastSerialized = serialized;
      setSessionOrdinalBadges(badges);
    };
    rebuild();
    const root = sidebarScrollRef.current;
    const observer = root == null ? null : new MutationObserver(rebuild);
    if (root != null && observer != null) {
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'hidden'],
      });
    }
    return () => {
      observer?.disconnect();
      setSessionOrdinalBadges(null);
    };
  }, [switchModifierHeld]);

  /* ---- Project 行内的 + 按钮：对标顶部 "+ New"——预填该 project 的 workingDir 后进 draft 路由 ----
   * patchNewMakerDraft({ workingDir }) 把目录写进 transient draft store,
   * 然后 navigate('/cc-agent/new');NewMakerDraftRoute 渲染时 vendor 用 draft.vendor(用户上次选择)。
   */
  const handleCreateInProject = useStableCallback((project: ProjectNode) => {
      if (isDeviceLinkWriteBlocked(project)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      handleClearSelection();
      // device-link 远程项目:与本地一致先跳草稿页(主页)。草稿带上 deviceLink 目标
      // (workingDir + deviceId),草稿页显示"为远程设备新建"横幅,首条消息发出时再经
      // 隧道在被控端建会话(NewMakerDraftRoute 的 handleSend 远程分支)。
      // Prefetch shares valid catalog entries and in-flight reads. Catalog changes,
      // disconnects and permission expiry already invalidate the device snapshot.
      if (project.deviceLinkDeviceId) {
        const targetDeviceId = project.deviceLinkDeviceId;
        evictDeviceGitSafetySettings(targetDeviceId);
        void Promise.all([
          prefetchDeviceCapabilities(targetDeviceId),
          prefetchDeviceProviders(targetDeviceId),
          prefetchDeviceGitSafetySettings(targetDeviceId),
        ]);
      }
      rememberDeviceTaskWorkspace(
        getDataOwnerGeneration().dataOwnerId,
        project.deviceLinkDeviceId ?? null,
        {
          remoteHostId: project.deviceLinkDeviceId ? null : project.remoteHostId,
          workingDir: project.workingDir,
        },
      );
      patchNewMakerDraft({
        workingDir: project.workingDir,
        remoteHostId: project.deviceLinkDeviceId ? null : project.remoteHostId,
        deviceLinkDeviceId: project.deviceLinkDeviceId ?? null,
        deviceLinkDeviceName: project.deviceLinkDeviceName ?? null,
      });
      navigate('/cc-agent/new', { state: makeNewMakerRouteState('dialogue') });
    });

  const [creatingProject, setCreatingProject] = useState<{
    target: DialogueDeviceTarget | null;
  } | null>(null);
  const handleCreateProject = useStableCallback((target: DialogueDeviceTarget | null) =>
    setCreatingProject({ target }),
  );

  /**
   * 新建对话。目标设备两种来源:
   *   - 调用方给出显式目标(`deviceTarget` 传了值):按设备分组时对话组隶属于某个
   *     设备段,组头的新建就该落在该设备上(null = 本机段),不再看当前机器作用域
   *     (2026-08-12 用户裁决)。目标已确定,也就不受作用域解析的 pending 影响。
   *   - 未给(undefined):沿用作用域推断——仅当作用域唯一指向一台远程机器时继承它。
   */
  const handleCreateDialogue = useStableCallback((deviceTarget?: DialogueDeviceTarget | null) => {
      let target: DialogueDeviceTarget | null;
      if (deviceTarget === undefined) {
        // 冷启动时 effective selection 会刻意保留持久化的唯一远端选择，但设备目录可能尚未
        // settle、switcherDevices 仍为空。此时不能把“尚未解析”当成“确认缺失”并回落本机；
        // 展开态段头与折叠 rail 面板共用这个 handler，因此在目标可判定前统一不创建。
        if (selectedDialogueDeviceResolution.status === 'pending') return;
        target = selectedDialogueDeviceResolution.target;
      } else {
        target = deviceTarget;
      }
      handleClearSelection();
      navigate('/cc-agent/new', {
        state: makeDialogueNewMakerRouteState(target),
      });
    });

  const handleImportFromTools = useStableCallback((project: ProjectNode) => {
    navigate(`/settings?tab=import&project=${encodeURIComponent(project.workingDir)}`);
  });

  /* ---- Project 行内的 Open Explorer 按钮：在系统文件管理器中打开 workingDir ----
   * 复用现有 shell:open-path IPC（preload 暴露为 electronAPI.openPath），
   * 失败仅 toast 提示，不抛错——"打开文件夹失败" 一般是路径不存在/权限问题。
   */
  const handleOpenInExplorer = useStableCallback(async (workingDir: string) => {
      try {
        const result = await window.electronAPI.openPath(workingDir);
        if (shouldShowOpenPathError(result)) {
          toast.error(result.error || t('ccAgent.common.openFolderFailed'));
        }
      } catch (err) {
        log.error('[open in explorer]', err);
        toast.error(t('ccAgent.common.openFolderFailed'));
      }
    });

  const handleBrowseFiles = useStableCallback((project: ProjectNode) => {
      const candidates = project.deviceLinkDeviceId ? remoteProjectSessions : sessions;
      const href = projectFilesRoute(project, activeSessionId, candidates);
      if (href) navigate(href);
      else toast.warning(t('ccAgent.sidebar.browseEmpty'));
    });

  /* ---- Rename handler ---- */
  const handleRename = useStableCallback(
    async (sessionId: string, editedTitle: string, sessionOverride?: Session) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (isRemoteSessionWriteBlocked(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (session?.deviceLinkDeviceId) {
        remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
      }
      // SessionItem / SessionCard 的重命名输入框预填的是**显示标题**(legacy automation
      // 会话已剥掉 `[Schedule] ` 前缀),直接落库会让它从 automation 分组里消失。提交前
      // 把前缀还原回去(PR #1031 review P1)。
      const newTitle = session ? toStoredSessionTitle(session, editedTitle) : editedTitle;
      // 取旧值用于失败回滚，乐观先 patch（不刷整列表，列表顺序保持稳定）
      // 保持读 sessions(而非 sessionsById):后者含 remoteProjectSessions,换源会连带
      // 改变远程会话的回滚行为,不在本次修复范围内。
      const oldTitle =
        sessionsRef.current.find((s) => s.id === sessionId)?.title ??
        (!session?.deviceLinkDeviceId ? session?.title : undefined);
      patchLocal(sessionId, { title: newTitle });
      try {
        // 远程会话:patch-meta 经隧道写被控端 → 广播 sessions:patched → applyPatch 更新远程分片(纯镜像)。
        await sessionService.patchMeta(sessionId, { title: newTitle });
        return true;
      } catch (err) {
        log.error('[session rename]', err);
        toast.error(t('ccAgent.sidebar.renameFailed'));
        if (oldTitle !== undefined) patchLocal(sessionId, { title: oldTitle });
        return false;
      }
    },
  );

  const handleProjectAliasChange = useStableCallback(async (project: ProjectNode, alias: string) => {
      try {
        await projectAliases.updateAlias(project.projectKey, alias);
      } catch (err) {
        log.error('[project alias rename]', err);
        toast.error(t('ccAgent.sidebar.projectAlias.renameFailed'));
        throw err;
      }
    });

  /* ---- Pin / Unpin handler ---- */
  const handleTogglePin = useStableCallback(
    async (sessionId: string, currentlyPinned: boolean, sessionOverride?: Session) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (isRemoteSessionWriteBlocked(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (session?.deviceLinkDeviceId) {
        remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
      }
      // 同 handleRename:回滚值刻意仍读 sessions,不换成 sessionsById。
      const current =
        sessionsRef.current.find((s) => s.id === sessionId) ??
        (!session?.deviceLinkDeviceId ? session : undefined);
      const oldPinnedAt = current?.pinnedAt ?? null;
      const oldSummary = current?.summary ?? null;
      const newPinnedAt = currentlyPinned ? null : new Date().toISOString();
      patchLocal(
        sessionId,
        currentlyPinned ? { pinnedAt: null, summary: null } : { pinnedAt: newPinnedAt },
      );
      // pin / re-pin 时把它顶到 manualPinnedOrder 首位，否则带着老 rank 会卡回原位。
      // unpin 不主动从 order 里删（无害,下次 drag 触发的 normalize 会顺手 GC）。
      if (!currentlyPinned) {
        void filter.promotePin(sessionId).catch((err) => {
          log.warn('failed to persist pinned session order', err);
          toast.error(t('ccAgent.sidebar.pinFailed'));
        });
      }
      try {
        // 远程会话:patch-meta → 广播 sessions:patched → applyPatch 更新远程分片(纯镜像)。
        await sessionService.patchMeta(sessionId, { pinnedAt: newPinnedAt });
        return true;
      } catch (err) {
        log.error('[session pin]', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
        patchLocal(
          sessionId,
          currentlyPinned
            ? { pinnedAt: oldPinnedAt, summary: oldSummary }
            : { pinnedAt: oldPinnedAt },
        );
        return false;
      }
    },
  );

  const handleToggleProjectPin = useStableCallback(
    async (project: ProjectNode, currentlyPinned: boolean) => {
      const entryId = pinnedProjectEntryId(project.projectKey);
      try {
        if (currentlyPinned) {
          await filter.removePin(entryId);
        } else {
          // New and re-pinned projects lead the unified project/conversation list.
          await filter.promotePin(entryId);
        }
      } catch (err) {
        log.warn('failed to persist project pin', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
      }
    },
  );

  // Event-only state: metadata updates recreate the collapsed Set even when
  // membership is unchanged. Do not propagate that identity to every task row.
  const [newProjectTask, setNewProjectTask] = useState<Pick<Session, 'id' | 'orcaRole'> | null>(null);
  const closeNewProjectDialog = useStableCallback((open: boolean) => {
    if (!open) setNewProjectTask(null);
  });
  const handleProjectCreated = useStableCallback(
    (sessionId: string, result: CreateProjectFromTaskResult) => {
      patchLocal(sessionId, { ...result.session, workspaceKind: 'project' });
      const normalized = normalizeWorkingDir(result.workingDir);
      if (normalized) collapse.expand(projectIdentityKey('local', normalized, null));
      void recentWorkdirsStore.forceRefresh().catch(() => undefined);
      toast.success(t('ccAgent.sidebar.newProjectDialog.done'));
    },
  );
  const handleMoveSession = useStableCallback(
    async (sessionId: string, target: SessionMoveTarget, sessionOverride?: Session) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (!session) return;
      if (session.remoteHostId || session.deviceLinkDeviceId) {
        toast.warning(t('ccAgent.sidebar.sessionMenu.moveToProjectRemoteUnsupported'));
        return;
      }
      const bindingState = await readBindingActionState(sessionId, session);
      if (bindingState !== 'unbound') {
        toast.warning(t(bindingState === 'attached'
          ? 'ccAgent.sidebar.sessionMenu.moveToProjectAttachedBlocked'
          : 'newChat.takeoverMask.bindingUnavailable'));
        return;
      }

      if (target.kind === 'newProject') {
        setNewProjectTask({ id: sessionId, orcaRole: session.orcaRole });
        return;
      }

      let targetWorkingDir = target.kind === 'project' ? target.workingDir : undefined;
      if (target.kind === 'browseProject') {
        try {
          const result = await window.electronAPI.showOpenDirectoryDialog();
          if (result.canceled || !result.path) return;
          targetWorkingDir = result.path;
        } catch (err) {
          log.warn('[session move to project] directory picker failed', err);
          toast.error(t('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
          return;
        }
      }

      if (target.kind !== 'dialogue' && !targetWorkingDir) return;
      const request = target.kind === 'dialogue'
        ? { workspaceKind: 'dialogue' as const }
        : { workspaceKind: 'project' as const, workingDir: targetWorkingDir };
      const move = async () => {
        const moved = await sessionService.update(sessionId, request);
        patchLocal(sessionId, { workingDir: moved.workingDir, projectDir: moved.projectDir, workspaceKind: moved.workspaceKind });
        const normalized = targetWorkingDir ? normalizeWorkingDir(targetWorkingDir) : null;
        if (normalized) collapse.expand(projectIdentityKey('local', normalized, null));
        if (target.kind !== 'dialogue') {
          void recentWorkdirsStore.forceRefresh().catch(() => undefined);
        }
        toast.success(
          t(
            target.kind === 'dialogue'
              ? 'ccAgent.sidebar.sessionMenu.moveToDialogueDone'
              : 'ccAgent.sidebar.sessionMenu.moveToProjectDone',
          ),
        );
      };
      const reportFailure = (err: unknown) => {
        log.error('[session move]', err);
        // 归属守卫在主进程唯一权威地拒绝跨根移动（在关 runtime / 写库 / 转录迁移之前，
        // 不留部分写入）；被它拒绝时给产品既定的「暂不支持移出 worktree」说明，其它
        // 失败照旧用通用报错文案。
        const feedback = sessionMoveFailureFeedback(target.kind, err);
        if (feedback.level === 'warning') toast.warning(t(feedback.key));
        else toast.error(t(feedback.key));
      };

      // 运行中的任务（含 Orca lead 的任一 worker 在跑）先问「这一轮结束后再移 / 立即停止并
      // 移走」，再按选择移动；worker 列表在动作时查，不依赖可能尚未加载完的订阅。
      const members = await taskMoveMembers(session);
      if (isTaskTurnRunning(members)) {
        const name = taskMoveTargetName(t, targetWorkingDir, projectPickerOptions);
        const choice = await askRunningTaskMove(confirmThree, t, name);
        if (!choice) return;
        moveTaskAfterTurn({
          sessionId,
          memberIds: members,
          localTask: session,
          choice,
          name,
          t,
          move,
          onFailed: reportFailure,
        });
        return;
      }

      await moveTaskNow(sessionId, null, move).catch(reportFailure);
    },
  );

  /* ---- Delete / Archive / Unarchive action handlers ----
   * delete 走 ConfirmDialog —— 不可逆，必须确认；
   * archive / archive-now 都直接执行，不弹确认框：归档可逆（菜单里就有「恢复」），
   *   行内入口本身已经是两步确认，菜单入口再弹一次纯属多余摩擦。例外有两个：
   *   worktree 有未提交改动 —— 归档会顺带回收 worktree；任务绑定了 active 自动化
   *   —— 后续运行会恢复原任务。这两种情况升级到 ConfirmDialog 展示对应提醒；
   * unarchive 是 archive 的反向操作，无副作用，直接 patch 即可，不弹确认。
   *
   * 执行序列（关子进程 / 写库 / 乐观补丁 / 释放内存 / refresh / 跳转）抽在
   * useSessionLifecycleActions，与 SessionContentHeader 共用；本组件只保留
   * 前置检查（running / IM 接管拦截）与确认弹窗编排。
   */
  // includeArchived 跟随当前列表桶（filter.status）—— archived / all 桶里
  // 删除后要刷对应桶，否则已删行残留（见 hook 文件头注释）。
  const { runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive } = useSessionLifecycleActions({
    includeArchived: filter.status,
  });

  const closeOwnedSharedTask = useStableCallback(async (sharedTaskId?: string): Promise<boolean> => {
    if (!sharedTaskId) return true;
    try {
      const result = await window.electronAPI.sharedTask.account({ action: 'close', sharedTaskId }) as {
        closed?: unknown;
        failed?: unknown;
      };
      if (!Array.isArray(result?.closed) || !result.closed.includes(sharedTaskId)) {
        toast.error(t('sharedTask.closeFailedToast', { count: 1 }));
        return false;
      }
      return true;
    } catch (error) {
      toast.error(t(sharedTaskErrorKey(error)));
      return false;
    }
  });

  const handleActionClick = useStableCallback(
    async (
      sessionId: string,
      action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive',
      sharedTaskId?: string,
      sessionOverride?: Session,
    ) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      const offlineDeviceId = session?.deviceLinkDeviceId;
      const statusWriteTarget: sessionService.SessionStatusWriteTarget | undefined = sessionOverride
        ? (offlineDeviceId ? { kind: 'device-link', deviceId: offlineDeviceId } : { kind: 'local' })
        : undefined;
      const canHandleOfflineInbox =
        Boolean(offlineDeviceId) &&
        isRemoteSessionWriteBlocked(session) &&
        !isSharedTaskPeer(offlineDeviceId ?? '');
      if (action === 'unarchive' && canHandleOfflineInbox && offlineDeviceId) {
        if (isOfflineArchiveIntent(getOfflineInboxIntent(offlineDeviceId, sessionId))) {
          try {
            await removeOfflineInboxIntent(offlineDeviceId, sessionId);
          } catch {
            toast.error(t('ccAgent.sidebar.unarchiveFailed'));
          }
          return;
        }
      }
      const isArchiveAction = action === 'archive' || action === 'archive-now';
      if (
        isRemoteSessionWriteBlocked(session) &&
        !((action === 'complete' || isArchiveAction) && canHandleOfflineInbox)
      ) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      // Snapshot the displayed queue before the inbox hides the clicked row. At commit,
      // skip siblings the user has since completed and respect any intervening navigation.
      const inbox = action === 'complete' && viewedSessionIdRef.current === sessionId
        ? sidebarScrollRef.current?.querySelector('[data-task-inbox-section="inbox"]')
        : null;
      const anchor = `session:${sessionId}`;
      const order = inbox ? [...getVisibleInboxTargets(inbox).keys()] : [];
      const advanceInbox = () => {
        if (!inbox?.isConnected || !isSessionRemovalRouteCurrent(sessionId)) return;
        const available = getVisibleInboxTargets(inbox);
        available.delete(anchor);
        const remaining = [...available.keys()];
        const removed = new Set(order.filter(id => !available.has(id)));
        // Removing the last of the first 20 rows can reveal another task below it.
        const original = new Set(order);
        const queue = [...order, ...remaining.filter(id => !original.has(id))];
        const key = pickSessionIdAfterRemoval(queue, removed, anchor) ?? remaining[0];
        const next = key ? available.get(key) : undefined;
        if (next) void handleSessionClick(next.sessionId);
        else navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState('/cc-agent/new') });
      };
      if (action === 'complete' && canHandleOfflineInbox && offlineDeviceId && session) {
        const rawHostSession =
          remoteProjectsStore
            .getDeviceSessions(offlineDeviceId)
            .find((row) => row.id === sessionId) ?? session;
        try {
          await queueOfflineInboxComplete(offlineDeviceId, sessionId, rawHostSession);
          advanceInbox();
          return 'handled' as const;
        } catch {
          toast.error(t('ccAgent.sidebar.archiveFailed'));
        }
        return;
      }
      // Explicit archive while the task's computer is offline: queue it and replay on reconnect.
      if (isArchiveAction && canHandleOfflineInbox && session) {
        if (attachedSessionIdsRef.current.has(sessionId)) {
          toast.warning(t('ccAgent.sidebar.archiveBlocked.attached'));
          return;
        }
        const queued = await queueOfflineArchive(session, viewedSessionIdRef.current);
        return queued ? 'handled' as const : undefined;
      }
      const isArchiveLike = action === 'archive' || action === 'archive-now' || action === 'complete';
      // 执行中的 session 不允许归档 —— 让用户先停下当前任务
      if (isArchiveLike && archiveBlockedByRunning(sessionId, session?.deviceLinkDeviceId)) return;
      // 被 IM 接管中的 session 不允许归档 —— 接管方还在操控，先收回再归档。
      // sidebar 常驻订阅的 attached 集合与 binding:resolve-session 同源
      // (binding:list-attached = 全量 resolve, binding:changed 驱动 refresh),
      // 命中就直接拦，连 IPC 都不用发。
      if (isArchiveLike && attachedSessionIdsRef.current.has(sessionId)) {
        toast.warning(t('ccAgent.sidebar.archiveBlocked.attached'));
        return;
      }
      // 本地集合没命中仍问一次 main 兜底(刚 attach 而 binding:changed 尚未到达
      // 时不能漏拦)。**先发不 await**:它与下面的 dirty 预检互不依赖,让两次 IPC
      // 在链路上重叠,归档前的等待从 sum(两次往返) 降到 max —— dirty 预检要在
      // main 侧跑 git status,串行叠加会明显拖长"点了归档、列表还没反应"的时间。
      const bindingState = isArchiveLike ? readBindingActionState(sessionId, session) : null;
      const blockedByAttachment = async (): Promise<boolean> => {
        const state = await bindingState;
        if (!state || state === 'unbound') return false;
        toast.warning(t(state === 'attached' ? 'ccAgent.sidebar.archiveBlocked.attached' : 'newChat.takeoverMask.bindingUnavailable'));
        return true;
      };
      // For a pinned task or an active automation, Done settles this round without archiving.
      if (action === 'complete') {
        const keepActive = await shouldKeepCompletedTaskActive(sessionId, session);
        if (keepActive) {
          if (await blockedByAttachment()) return;
          const read = await markSessionsRead([sessionId], session?.deviceLinkDeviceId ?? undefined, { announce: false });
          if (!read) return;
          // Reading never settles a task; Done does, by recording it on the task's computer.
          if (!(await markCompletedTaskHandled(sessionId, session))) {
            toast.error(t('ccAgent.sidebar.inbox.completeFailed'));
            return;
          }
          advanceInbox();
          // The inbox owns the reactive placement of this explicit successful action.
          return 'marked-read' as const;
        }
      }
      // 归档一律不弹确认框:它是可逆的(菜单里就有「恢复」),菜单入口与行内
      // 快捷按钮同一口径直接执行 —— 行内那个本身已经是两步确认。
      // 例外:worktree 有未提交改动(归档会顺带回收 worktree)、或任务绑定了
      // active 自动化(后续运行会恢复原任务),这时升级到确认弹窗展示对应提醒。
      if (isArchiveLike) {
        const archived = await runSessionAction(sessionId, 'archive', {
          activeSessionId: inbox ? null : viewedSessionIdRef.current,
          ...(statusWriteTarget && { statusWriteTarget }),
          prepareArchive: async (isCurrent) => {
            // 接管拦截与自动化绑定查询互不依赖且均在 worktree 预检之前，并行重叠两段等待；
            // 若命中接管仍立即短路返回，不弹任何归档确认、不触发 worktree 预检。
            // 收件箱「完成」单击生效:不再提醒自动化会恢复任务(安静的一轮会放回已处理,
            // archive-pauses-automations.md);未提交改动的确认照常保留。
            const boundSchedulesPromise = action === 'complete'
              ? Promise.resolve([])
              : loadActiveBoundSchedules([
                  { id: sessionId, deviceLinkDeviceId: session?.deviceLinkDeviceId, orcaRole: session?.orcaRole },
                ]).then((map) => map.get(sessionId) ?? []);
            const [isAttached, boundSchedules] = await Promise.all([
              blockedByAttachment(),
              boundSchedulesPromise,
            ]);
            if (isAttached) return false;
            // **worktree 预检必须是最后一个前置条件**(codex review):它之后再 await
            // 任何东西(比如原来排在后面的接管查询),都会给「clean 结论」留一段失效
            // 窗口 —— 编辑器或收尾中的 agent 在那段时间写脏工作区,归档就不带警告地
            // 过去了。并行没有丢:菜单打开 / 亮出 Confirm 胶囊时的 prefetch 已经把查询
            // 发出去并热了 git cache,而这里 resolve 对 clean 一律重查(见
            // worktreeRemovalWarning 的非对称复用),拿到的是此刻的结论。
            //
            // 窗口不可能压到零 —— 从这次查询返回到 main 侧真正 `git worktree remove`
            // 之间还有写库和回收链;那一段由 main 在删除前重新检测 + auto-stash 兜住
            // (WorktreeManager.removeWorktreeForSession),renderer 这层负责的是「别拿
            // 明显过期的结论免掉确认」。
            //
            // 远程列表行已经乐观换桶；确认期间保持叠加层，取消或拦截才恢复。
            const preflight = await resolveWorktreeRemovalPreflight(
              sessionId,
              session?.deviceLinkDeviceId,
            );
            if (!isCurrent()) return false;
            // 免确认的判据是「**确认**干净」,不是「不是脏的」:'unknown'(预检失败)
            // 同样要弹确认框,否则归档会静默回收可能带着未提交改动的 worktree
            // (greptile review)。'unknown' 时不摆 dirty 警告文案 —— 那会谎称有改动,
            // 走的是普通归档确认。
            const confirmed = preflight === 'clean' && boundSchedules.length === 0
              ? true
              : await confirmTaskArchive(preflight, boundSchedules);
            if (!confirmed || !isCurrent()) return false;
            // 重定向判定用 viewedSessionId:files 路由下归档「正在浏览的会话」也要
            // 跳离失效的文件视图(codex review;正常路由下两者恒等)。经 ref 读:它随
            // 路由切换而变,留在 deps 里会让本 handler 每次切换都重建、打穿整表 memo。
            // Preflight may have outlived the idle state; sharing must stay open when blocked.
            if (archiveBlockedByRunning(sessionId, session?.deviceLinkDeviceId)) return false;
            if (!(await closeOwnedSharedTask(sharedTaskId))) {
              return false;
            }
            return confirmed;
          },
        });
        if (archived) advanceInbox();
        return archived ? 'handled' as const : undefined;
      }
      if (action === 'delete') {
        const worktreeWarningKey = deleteWorktreeWarningKey(
          await resolveWorktreeRemovalPreflight(sessionId, session?.deviceLinkDeviceId),
        );
        // Keep the existing confirm-state shape for the normal delete flow, then attach
        // optional shared-task or out-of-window session scope in a functional update.
        setConfirm({ open: true, sessionId, action, worktreeWarningKey });
        if (sharedTaskId || sessionOverride) {
          setConfirm((previous) => ({
            ...previous,
            ...(sharedTaskId ? { sharedTaskId } : {}),
            ...(sessionOverride ? { session: sessionOverride } : {}),
          }));
        }
        return;
      }
      await unarchiveSession(sessionId, statusWriteTarget);
    },
  );

  const handleInboxAction = useStableCallback(
    (id: string, action: Parameters<typeof handleActionClick>[1], session: Session) =>
      handleActionClick(id, action, undefined, session),
  );

  const taskListModeRef = useRef(taskListMode);
  taskListModeRef.current = taskListMode;
  useEffect(() => {
    if (isSecondaryWindow()) return;
    return subscribeDesktopShortcutCommand(
      (command) => {
        if (command.type === 'archive-or-complete-task') {
          const sessionId = viewedSessionIdRef.current ?? activeSessionIdRef.current;
          if (!sessionId) return false;
          const session = sessionsByIdRef.current.get(sessionId);
          if (session?.status === 'archived') return false;
          const isInbox = taskListModeRef.current === 'inbox';
          const rowKey = sessionRowKey(session ?? { id: sessionId });
          if (isInbox && (!session || getInboxWorkingRow(rowKey) !== false)) return false;
          const action = isInbox ? 'complete' : 'archive';
          const queuesOfflineArchive = !isInbox && canQueueOfflineSessionArchive(session);
          void handleActionClick(sessionId, action, undefined, session).then((result) => {
            if (result === 'handled' && !queuesOfflineArchive) {
              toast.info(
                t(
                  isInbox
                    ? 'shortcuts.toast.taskCompleted'
                    : 'shortcuts.toast.taskArchived',
                ),
                {
                  duration: 5000,
                  action: {
                    label: t('shortcuts.toast.undo'),
                    onClick: () => {
                      void handleActionClick(sessionId, 'unarchive', undefined, session).then(
                        () => {
                          void handleSessionClick(sessionId);
                        },
                      );
                    },
                  },
                },
              );
            } else if (result === 'marked-read') {
              toast.info(t('shortcuts.toast.taskMarkedDone'));
            }
          });
          return true;
        }
        if (command.type === 'session-next-attention') {
          const hasAttention = (session: Session) =>
            urgentSetRef.current.has(session.id) ||
            sidebarNotificationsRef.current.has(session.id) ||
            remoteWaitingRowsRef.current.has(sessionRowKey(session));
          const sessionsById = sessionsByIdRef.current;
          const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
          let candidates = visibleIds.filter((id) => {
            const session = sessionsById.get(id);
            return session && hasAttention(session);
          });
          if (candidates.length === 0) {
            candidates = [...sessionsById.values()]
              .filter((session) => session.status !== 'archived' && hasAttention(session))
              .map((session) => session.id);
          }
          if (candidates.length === 0) {
            toast.info(t('shortcuts.toast.noAttentionTasks'));
            return true;
          }
          const activeId = activeSessionIdRef.current;
          const currentIdx = activeId ? candidates.indexOf(activeId) : -1;
          const nextId = candidates[(currentIdx + 1) % candidates.length];
          if (nextId) void handleSessionClick(nextId);
          return true;
        }
        return false;
      },
      { priority: 'primary' },
    );
  }, [handleActionClick, handleSessionClick, t]);

  useLayoutEffect(() => {
    searchTaskMenuHandlersRef.current = buildSearchTaskMenuHandlers({
      handleActionClick,
      handleRename,
      handleTogglePin,
      handleMoveSession,
    });
  }, [handleActionClick, handleMoveSession, handleRename, handleTogglePin, searchTaskMenuHandlersRef]);

  const handleConfirm = useStableCallback(async () => {
    const { sessionId, action, sharedTaskId, session: confirmSession } = confirm;
    const session = confirmSession ?? sessionsById.get(sessionId);
    if (isRemoteSessionWriteBlocked(session)) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      setConfirm(CONFIRM_INITIAL);
      return;
    }
    if (!(await closeOwnedSharedTask(sharedTaskId))) {
      return;
    }
    // 重定向判定统一用 viewedSessionId(files 路由下 = 被浏览文件的会话,
    // 正常路由下与 activeSessionId 恒等):从面板删除正在浏览的会话时
    // 也要跳离失效的 /cc-agent/files/:id(codex review)。
    const deleteRedirectRoute =
      sessionId === viewedSessionId
        ? await resolveSessionRemovalRedirect(new Set([sessionId]), sessionId)
        : null;
    await runSessionAction(sessionId, action, {
      activeSessionId: viewedSessionId,
      ...(confirmSession && { statusWriteTarget: confirmSession.deviceLinkDeviceId
        ? { kind: 'device-link', deviceId: confirmSession.deviceLinkDeviceId } as const
        : { kind: 'local' } as const }),
      deleteRedirectRoute,
      deleteTarget:
        action === 'delete'
          ? session?.sideChatPromoted
            ? 'task'
            : session?.source === 'side-chat'
              ? 'side-chat'
              : undefined
          : undefined,
    });
    setConfirm(CONFIRM_INITIAL);
  });

  const handleCancelConfirm = useStableCallback(() => {
    setConfirm(CONFIRM_INITIAL);
  });

  const handleBulkDelete = useStableCallback(async () => {
    if (bulkActionPending !== null) return;
    if (selectedSessions.some(isRemoteSessionWriteBlocked)) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    const candidates = selectedSessions.filter((session) => session.status !== 'deleted');
    if (candidates.length === 0) {
      handleClearSelection();
      return;
    }

    // P1 预检:汇总有未提交更改、进行中 Git 操作与未确认状态的 worktree 数
    const { dirtyCount, gitOperationCount, unverifiedCount } = await summarizeWorktreesForRemoval(candidates);

    const ok = await confirmDialog({
      title: t('ccAgent.sidebar.bulkSelection.confirmDelete.title'),
      description: [
        t('ccAgent.sidebar.bulkSelection.confirmDelete.description', {
          count: candidates.length,
        }),
        dirtyCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmDelete.dirtyWorktreeWarning', {
              count: dirtyCount,
            })
          : '',
        gitOperationCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmDelete.gitOperationWorktreeWarning', {
              count: gitOperationCount,
            })
          : '',
        unverifiedCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmDelete.unverifiedWorktreeWarning', {
              count: unverifiedCount,
            })
          : '',
      ]
        .filter(Boolean)
        .join(' '),
      confirmText: t('ccAgent.sidebar.bulkSelection.confirmDelete.confirm'),
      cancelText: t('ccAgent.sidebar.bulkSelection.confirmDelete.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;

    const orderedSessionIdsBeforeDelete = getVisibleSidebarSessionIds(sidebarScrollRef.current);
    setBulkActionPending('delete');
    const failed = new Set<string>();
    const unconfirmed = new Set<string>();
    let localTaskDeleted = false;
    try {
      for (const session of candidates) {
        makerChatStore.closeSessionQuery(session.id);
        try {
          // 先固定本次状态写目标:关闭远端控制后,复制库里与 sticky origin 同 ID 的任务
          // 必须按本地任务删除；真正远端任务仍固定经隧道写被控端。
          const statusWriteTarget = await sessionService.resolveStatusWriteTarget(session.id);
          await sessionService.setStatus(session.id, 'deleted', statusWriteTarget, undefined,
            session.sideChatPromoted ? 'task' : undefined);
          if (statusWriteTarget.kind === 'device-link') {
            remoteProjectsStore.applyPatch(statusWriteTarget.deviceId, session.id, { status: 'deleted' });
          }
          makerChatStore.purgeSession(session.id);
          discardComposerDraft(session.id);
          // RSB 布局偏好(fraction / treeWidth / collapsed)走 localStorage 是
          // 本机概念,本地 + 远程 session 都要清(被控端的 localStorage 由被控端自己处理)。
          cleanupSessionLayoutPrefs(session.id);
          // 图片缓存清理是本机概念;远程会话的图在被控端,由被控端自己的删除流程处理。
          if (statusWriteTarget.kind === 'local') {
            localTaskDeleted = true;
            void window.electronAPI.cleanupSessionImages(session.id).catch((err: unknown) => {
              log.warn('[bulk session delete] cleanup images failed', err);
            });
          }
        } catch (err) {
          log.error('[bulk session delete]', err);
          if (isRemoteSessionDeletionUnknown(err)) unconfirmed.add(session.id);
          failed.add(session.id);
        }
      }

      const succeededIds = new Set(
        candidates.filter((session) => !failed.has(session.id)).map((session) => session.id),
      );
      if (localTaskDeleted) await refreshSessions();

      if (viewedSessionId && succeededIds.has(viewedSessionId)) {
        const redirectRoute = await resolveSessionRemovalRedirect(
          succeededIds,
          viewedSessionId,
          orderedSessionIdsBeforeDelete,
        );
        navigate(redirectRoute ?? '/cc-agent');
      }

      setSelectedSessionIds((prev) => {
        const next = new Set(prev);
        for (const id of succeededIds) next.delete(id);
        for (const id of unconfirmed) next.delete(id);
        return next;
      });
      setSelectionAnchorSessionId((prev) => (prev && (succeededIds.has(prev) || unconfirmed.has(prev)) ? null : prev));

      if (unconfirmed.size > 0) {
        toast.warning(t('ccAgent.sidebar.deleteUnconfirmed'));
      } else if (failed.size === 0) {
        toast.success(t('ccAgent.sidebar.bulkSelection.deleted', { count: succeededIds.size }));
      } else {
        toast.error(
          t('ccAgent.sidebar.bulkSelection.partialDeleteFailure', {
            ok: succeededIds.size,
            fail: failed.size,
          }),
        );
      }
    } finally {
      setBulkActionPending(null);
    }
  });

  const handleBulkArchive = useBulkSessionArchive({
    bulkActionPending, selectedSessions, runningSessionIds, confirmDialog,
    patchLocal, refreshSessions, viewedSessionId, navigate, setBulkActionPending,
    setSelectedSessionIds, setSelectionAnchorSessionId,
  });

  const archiveSessionGroup = useSessionGroupArchive({
    sessions,
    runningSessionIds,
    status: filter.status,
    confirmDialog,
    refreshSessions,
    patchLocal,
    viewedSessionId,
    navigate,
  });

  const handleRemoveProject = useStableCallback(async (project: ProjectNode) => {
    if (project.scope !== 'local') return;
    const owner = getDataOwnerGeneration();
    try {
      await archiveSessionGroup({
        kind: 'project',
        project,
        removal: {
          confirm: confirmWithCheckbox,
          finish: async () => {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            await window.electronAPI.localDb.projectAliases.updateInfo({
              projectKey: project.projectKey,
              field: 'profile',
              value: { name: '', icon: null },
              dataOwnerId: owner.dataOwnerId,
              ownerGeneration: owner.generation,
            });
            if (!isDataOwnerGenerationCurrent(owner)) return;
            await filter.removePin(pinnedProjectEntryId(project.projectKey));
            if (!isDataOwnerGenerationCurrent(owner)) return;
            await window.electronAPI.localDb.recentWorkdirs.remove({ path: project.workingDir });
            if (!isDataOwnerGenerationCurrent(owner)) return;
            await setProjectHidden(project.projectKey, true);
            if (!isDataOwnerGenerationCurrent(owner)) return;
            handleClearSelection();
            railPanelStore.closeAll();
          },
        },
      });
    } catch (error) {
      log.warn('remove project failed', error);
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ccAgent.sidebar.projectAction.removeFromSidebarFailed'));
    }
  });

  const handleScheduleAction = useStableCallback(
    (group: AutomationSessionGroup, action: AutomationScheduleAction) =>
      action === 'archive-all'
        ? archiveSessionGroup({ kind: 'automation', group, scheduleSessionIndex })
        : handleAutomationScheduleAction(group, action),
  );
  const settingsProject = useProjectSettings();
  const setSettingsProject = setProjectSettings;
  useEffect(() => () => setProjectSettings(null), []);
  const headerMenu = useHeaderProjectMenu();
  const headerProject = headerMenu && (
    projectUniverse.projects.find(project => project.projectKey === headerMenu.project.projectKey)
      ?? headerMenu.project
  );
  const handleArchiveAllInProject = useStableCallback((project: ProjectNode) =>
    archiveSessionGroup({ kind: 'project', project }),
  );
  const handleArchiveAllDialogues = useStableCallback((groupSessions: readonly Session[]) =>
    archiveSessionGroup({ kind: 'dialogue', sessions: groupSessions }),
  );
  const bulkActionInProgressLabel = t('ccAgent.sidebar.bulkSelection.actionInProgress');
  const bulkArchiveActionLabel = t('ccAgent.sidebar.bulkSelection.archive');
  const bulkDeleteActionLabel = t('ccAgent.sidebar.bulkSelection.delete');
  const bulkClearActionLabel = t('ccAgent.sidebar.bulkSelection.clear');
  const bulkArchiveLabel =
    bulkActionPending !== null
      ? `${bulkArchiveActionLabel} — ${bulkActionInProgressLabel}`
      : selectedActiveSessionCount === 0
        ? t('ccAgent.sidebar.bulkSelection.archiveNone')
        : bulkArchiveActionLabel;
  const bulkDeleteLabel =
    bulkActionPending !== null
      ? `${bulkDeleteActionLabel} — ${bulkActionInProgressLabel}`
      : bulkDeleteActionLabel;
  const bulkClearLabel =
    bulkActionPending !== null
      ? `${bulkClearActionLabel} — ${bulkActionInProgressLabel}`
      : bulkClearActionLabel;
  const bulkArchiveDisabled = bulkActionPending !== null || selectedActiveSessionCount === 0;
  const bulkActionDisabled = bulkActionPending !== null;

  return (
    <DeviceLampsContext.Provider value={deviceLamps}>
      {creatingProject && (
        <ProjectSettingsDialog
          create
          project={{
            projectKey: 'local:',
            scope: 'local',
            workingDir: '',
            remoteHostId: null,
            deviceLinkDeviceId: creatingProject.target?.deviceId ?? null,
            deviceLinkDeviceName: creatingProject.target?.deviceName ?? null,
            deviceLinkConnectionStatus: null,
            displayName: '',
            segments: 1,
            sessions: [],
            latestActivityAt: '',
          }}
          onClose={() => setCreatingProject(null)}
          onCreated={(directory) => {
            filter.ensureProjectIncluded(
              creatingProject.target
                ? deviceLinkProjectKey(creatingProject.target.deviceId, directory)
                : `local:${directory}`,
            );
            handleClearSelection();
            patchNewMakerDraft({
              workingDir: directory,
              remoteHostId: null,
              deviceLinkDeviceId: creatingProject.target?.deviceId ?? null,
              deviceLinkDeviceName: creatingProject.target?.deviceName ?? null,
            });
            navigate('/cc-agent/new', { state: makeNewMakerRouteState('dialogue') });
          }}
        />
      )}

      {/* 顶部动作(新建 / 搜索 / 自动任务)已上移到 shell 的 SidebarTopNav 常驻列表;
          这里直接从多选操作条 / 列表内容开始。 */}
      {selectedSessionIds.size > 0 && (
        <div className="px-3 pb-2">
          <div
            className={cn(
              'flex h-8 items-center gap-1 rounded-full px-2 pl-3',
              'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]',
              'border border-[var(--cmd-palette-border)]',
            )}
          >
            <span className="min-w-0 flex-1 truncate text-xs font-medium">
              {t('ccAgent.sidebar.bulkSelection.selected', { count: selectedSessionIds.size })}
            </span>
            <Tip text={bulkArchiveLabel} side="bottom">
              <span
                role={bulkArchiveDisabled ? 'button' : undefined}
                aria-disabled={bulkArchiveDisabled ? true : undefined}
                aria-label={bulkArchiveDisabled ? bulkArchiveLabel : undefined}
                tabIndex={bulkArchiveDisabled ? 0 : undefined}
                className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
              >
                <button
                  type="button"
                  onClick={() => void handleBulkArchive()}
                  disabled={bulkArchiveDisabled}
                  aria-label={bulkArchiveLabel}
                  aria-hidden={bulkArchiveDisabled ? true : undefined}
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full',
                    'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--msg-assistant-text)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                    'disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--cmd-palette-item-meta)]',
                  )}
                >
                  <Archive size={13} strokeWidth={2} />
                </button>
              </span>
            </Tip>
            <Tip text={bulkDeleteLabel} side="bottom">
              <span
                role={bulkActionDisabled ? 'button' : undefined}
                aria-disabled={bulkActionDisabled ? true : undefined}
                aria-label={bulkActionDisabled ? bulkDeleteLabel : undefined}
                tabIndex={bulkActionDisabled ? 0 : undefined}
                className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
              >
                <button
                  type="button"
                  onClick={() => void handleBulkDelete()}
                  disabled={bulkActionDisabled}
                  aria-label={bulkDeleteLabel}
                  aria-hidden={bulkActionDisabled ? true : undefined}
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full',
                    'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--msg-assistant-text)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                    'disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--cmd-palette-item-meta)]',
                  )}
                >
                  <Trash2 size={13} strokeWidth={2} />
                </button>
              </span>
            </Tip>
            <Tip text={bulkClearLabel} side="bottom">
              <span
                role={bulkActionDisabled ? 'button' : undefined}
                aria-disabled={bulkActionDisabled ? true : undefined}
                aria-label={bulkActionDisabled ? bulkClearLabel : undefined}
                tabIndex={bulkActionDisabled ? 0 : undefined}
                className="inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
              >
                <button
                  type="button"
                  onClick={handleClearSelection}
                  disabled={bulkActionDisabled}
                  aria-label={bulkClearLabel}
                  aria-hidden={bulkActionDisabled ? true : undefined}
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full',
                    'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--msg-assistant-text)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                    'disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--cmd-palette-item-meta)]',
                  )}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </span>
            </Tip>
          </div>
        </div>
      )}

      {/* 侧栏内容区:单一滚动容器(顶部导航的可滚动段 + 置顶 + 项目 + 对话一起滚动)。
         「新建」仍固定在 shell 顶部;自动任务 / 插件 / 搜索随列表滚走
         (2026-08-12 用户裁决,对齐 Codex)。搜索有查询时只钉搜索行,
         结果替换下方列表 —— 输入框不卸载、也不会被结果盖住。 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={sidebarScrollRef}
          className="flex flex-col gap-2 pt-0 pb-4 overflow-y-auto flex-1"
          // 空白处右键 = 打开整理菜单(2026-08-12 用户裁决)。任务行 / 项目行 /
          // 对话组头各自处理菜单，由各自的 stopPropagation 阻止这里接管。
          onContextMenu={handleSidebarBlankContextMenu}
          style={
            {
              scrollbarGutter: 'stable',
              // 按最近活动排序时，刚对话的任务（连同所在项目）会被提到顶部。浏览器默认的
              // 滚动锚定会跟着这一行把列表滚走，打断「接着处理下一条」；这里关掉，与手机端
              // 一致：排序变化只换行序，滚动位置不动。
              overflowAnchor: 'none',
              // 顶部溢出渐隐:滚动后首行不再紧贴「新建」被硬切(见 topFade 注释)。
              // 24px 与右栏 TabBar 的横向 fade 同幅度,保持同一套视觉语言;
              // 改动时同步 SIDEBAR_TOP_FADE_PX(定位项目时为标题留出的顶部空白)。
              ...(topFade && !search.trimmed
                ? {
                    WebkitMaskImage: 'linear-gradient(to bottom, transparent 0, black 24px)',
                    maskImage: 'linear-gradient(to bottom, transparent 0, black 24px)',
                  }
                : null),
            } as React.CSSProperties
          }
        >
          {/* 顶部导航可滚动段:置于列表最上方,一起滚动。搜索打开时由 TopNav
              只钉搜索行,输入框保持同一份实例,结果替换下方列表。 */}
          <SidebarTopNav section="scrollable" />
          {searchActive ? (
            <div
              data-conversation-search-surface
              data-conversation-search-overlay
              onContextMenu={(event) => event.stopPropagation()}
            >
              <SearchResultsBody
                poolCapped={search.poolCapped}
                trimmed={search.trimmed}
                status={search.status}
                results={search.results}
                onSelect={search.handleSelect}
                leading={<TeammateSearchResults matches={teammateMatches} />}
                leadingCount={teammateMatches.length}
                taskMenu={searchResultTaskMenu}
                statusFilter={search.statusFilter}
              />
            </div>
          ) : null}
          {/* 搜索时原列表只隐藏、不卸载:置顶段折叠等本地 state 才能保住。 */}
          <div hidden={searchActive} className="flex flex-col gap-2">
            {/* 伙伴段:侧栏第一层,固定在置顶上方(2026-10-13 定稿),/bots 与 /cc-agent 共用。 */}
            <TeammatesSection />
            <SharedTasksSection activeSessionId={activeSessionId} localSessions={sessions}
              runningSessionIds={displayRunningSessionIds} attachedSessionIds={attachedSessionIds} notifications={sidebarNotifications}
              onAction={handleActionClick} onRename={handleRename} onTogglePin={handleTogglePin}
              onMoveSession={handleMoveSession} projectOptions={projectPickerOptions} onSelect={(id) => {
              clearNotification(id);
              navigate('/cc-agent/' + encodeURIComponent(id));
            }} />
            {remoteSessionBootstrapFailures.length > 0 && !hasVisibleSidebarContent ? (
              <>
                <MainListScopeHeader
                  filter={filter}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  hasRemoteDevices={deviceGroupingAvailable}
                />
                <RemoteSidebarLoadNotice
                  kind="tasks"
                  status="error"
                  deviceLabel={failedRemoteDeviceLabel}
                  partial={false}
                  identityUntrusted={untrustedBootstrapFailures.length > 0}
                  onOpenSettings={() => navigate('/settings?tab=remote-control')}
                />
              </>
            ) : remoteDeviceDirectoryStatus === 'loading' && !hasVisibleSidebarContent ? (
              <>
                <MainListScopeHeader
                  filter={filter}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  hasRemoteDevices={deviceGroupingAvailable}
                />
                <RemoteSidebarLoadNotice kind="devices" status="loading" partial={false} />
              </>
            ) : remoteSessionBootstrapLoadingDevices.length > 0 && !hasVisibleSidebarContent ? (
              <>
                <MainListScopeHeader
                  filter={filter}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  hasRemoteDevices={deviceGroupingAvailable}
                />
                <RemoteSidebarLoadNotice
                  kind="tasks"
                  status="loading"
                  deviceLabel={loadingRemoteDeviceLabel}
                  partial={false}
                />
              </>
            ) : selectedMachinePlaceholder ? (
              // 范围标题恒在,可从菜单切回「所有 / 本机」,不会被困在占位页。
              <>
                <MainListScopeHeader
                  filter={filter}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  hasRemoteDevices={deviceGroupingAvailable}
                />
                <div className="flex flex-col items-center justify-center px-3 py-12 text-center">
                  {selectedMachinePlaceholder === 'offline' ? (
                    <span role="status" className="text-xs text-[var(--text-tertiary)]">
                      {t('ccAgent.sidebar.deviceGroup.offline')}
                    </span>
                  ) : (
                    <span className="animate-pulse text-xs text-[var(--text-tertiary)]">
                      {t('ccAgent.sidebar.machineSwitcher.connecting')}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <>
                {remoteSessionBootstrapFailures.length > 0 && (
                  <RemoteSidebarLoadNotice
                    kind="tasks"
                    status="error"
                    deviceLabel={failedRemoteDeviceLabel}
                    partial
                    identityUntrusted={untrustedBootstrapFailures.length > 0}
                    onOpenSettings={() => navigate('/settings?tab=remote-control')}
                  />
                )}
                {/*
                 * 远程任务 / 设备目录的 loading 只在上面的「无内容」分支显示。
                 * 这里可能已经有本地或旧的远程快照；把后台重拉提示插进普通文档流会让
                 * 整个侧栏在 loading↔ready 间上下移动，造成可见闪烁。设备目录失败
                 * 同样不展示，继续使用本地与已缓存内容即可。
                 */}
                <PinnedSection
                  inboxMode={taskListMode === 'inbox'}
                  sortBy={filter.pinnedSortBy}
                  onSortByChange={filter.setPinnedSortBy}
                  entries={sortedPinnedEntries}
                  allKnownProjects={visibleProjectUniverse}
                  renderProject={(
                    project,
                    displaySessions,
                    parentSectionCollapsed,
                    sessionVariant,
                  ) => (
                    <ProjectNodeView
                      project={project}
                      displaySessions={displaySessions}
                      inboxMode={taskListMode === 'inbox'}
                      hideInboxActions={taskListMode === 'inbox'}
                      sessionVariant={sessionVariant}
                      statusFilter={filter.status}
                      isCollapsed={collapse.collapsed.has(project.projectKey)}
                      collapsedAttentionTone={
                        collapse.collapsed.has(project.projectKey)
                          ? collapsedAttentionToneFor(displaySessions ?? project.sessions)
                          : null
                      }
                      parentSectionCollapsed={parentSectionCollapsed}
                      lamp={pinnedProjectLamp(displaySessions ?? project.sessions)}
                      foldExemptSessionIds={pinnedFoldExemptIds}
                      activeSessionId={activeSessionId}
                      runningSessionIds={displayRunningSessionIds}
                      attachedSessionIds={attachedSessionIds}
                      notifications={sidebarNotifications}
                      scheduleSessionIndex={automationGroupingIndex}
                      selectedSessionIds={selectedSessionIds}
                      disableSessionCollapse={false}
                      onToggle={collapse.toggle}
                      onSettings={setSettingsProject}
                      onRenameProject={handleProjectAliasChange}
                      onSessionClick={handleSessionClick}
                      onAction={handleActionClick}
                      onRename={handleRename}
                      onTogglePin={handleTogglePin}
                      onMoveSession={handleMoveSession}
                      projectOptions={projectPickerOptions}
                      onScheduleAction={handleScheduleAction}
                      onCreateInProject={handleCreateInProject}
                      onOpenConversationSearch={handleOpenConversationSearch}
                      onOpenInExplorer={handleOpenInExplorer}
                      onBrowseFiles={handleBrowseFiles}
                      onArchiveAll={handleArchiveAllInProject}
                    />
                  )}
                  activeSessionId={activeSessionId}
                  runningSessionIds={displayRunningSessionIds}
                  attachedSessionIds={attachedSessionIds}
                  notifications={sidebarNotifications}
                  selectedSessionIds={selectedSessionIds}
                  onSessionClick={handleSessionClick}
                  onAction={handleActionClick}
                  onRename={handleRename}
                  onTogglePin={handleTogglePin}
                  onMoveSession={handleMoveSession}
                  projectOptions={projectPickerOptions}
                  onReorder={handlePinnedReorder}
                />
                {/* D 期:主列表 = 混排模型(项目行 + 散排对话 / 对话组,ProjectsSection
                  内部按 mainListModel 统一排序)。按日期分组与固定 Dialogue 段已删除。 */}
                <ProjectsSection
                  inboxSessions={inboxSessions}
                  inboxNow={inboxNow}
                  inboxLocalUrgentSessionIds={inboxLocalUrgentSessionIds}
                  inboxPriorityContext={inboxPriorityContext}
                  onInboxAction={handleInboxAction}
                  isInboxTeammateTask={isInboxTeammateTask}
                  inboxHealthAlerts={inboxEnvironmentHealth.alerts}
                  onInboxHealthAlertAction={inboxEnvironmentHealth.onAction}
                  onDismissInboxHealthAlert={inboxEnvironmentHealth.onDismiss}
                  unclassified={visibleUnclassified}
                  projects={visibleProjectsWithVendor}
                  dialogues={visibleDialogues}
                  dialogueActionSessions={dialogueActionSessions}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  allProjectKeysForOrder={gcProjectKeys}
                  filter={filter}
                  collapsed={collapse.collapsed}
                  isAllCollapsed={collapse.isAllCollapsed}
                  activeSessionId={activeSessionId}
                  viewedSessionId={viewedSessionId}
                  priorityContext={projectPriorityContext}
                  priorityHold={projectPriorityProjection.hold}
                  runningSessionIds={displayRunningSessionIds}
                  attachedSessionIds={attachedSessionIds}
                  notifications={sidebarNotifications}
                  scheduleSessionIndex={automationGroupingIndex}
                  selectedSessionIds={selectedSessionIds}
                  onSessionClick={handleSessionClick}
                  onAction={handleActionClick}
                  onRename={handleRename}
                  onTogglePin={handleTogglePin}
                  onMoveSession={handleMoveSession}
                  projectOptions={projectPickerOptions}
                  onScheduleAction={handleScheduleAction}
                  onToggleProject={collapse.toggle}
                  onSettings={setSettingsProject}
                  onRenameProject={handleProjectAliasChange}
                  onCollapseAll={collapse.collapseAll}
                  onExpandAll={collapse.expandAll}
                  onCreateProject={handleCreateProject}
                  onCreateInProject={handleCreateInProject}
                  onOpenConversationSearch={handleOpenConversationSearch}
                  onOpenInExplorer={handleOpenInExplorer}
                  onBrowseFiles={handleBrowseFiles}
                  onArchiveAll={handleArchiveAllInProject}
                  onSearchDialogues={handleSearchDialogues}
                  onArchiveAllDialogues={handleArchiveAllDialogues}
                  remoteDeviceIndex={remoteDeviceIndex}
                  onCreateDialogue={handleCreateDialogue}
                  isCreateDialogueDisabled={dialogueCreatePending}
                />
              </>
            )}
          </div>
        </div>
      </div>

      {/* 空白处右键的整理菜单:与段头 sliders 按钮同一个组件、同一份内容,
          只是改用隐形定位 trigger 开在光标处(2026-08-12 用户裁决)。 */}
      <SidebarFilterPopover
        filter={filter}
        allKnownProjects={visibleProjectUniverse}
        dialogueCount={dialogueFilterCount}
        pluginHarnesses={pluginHarnessOptions}
        // 与段头实例同一门控(详见 ProjectsSection.deviceGroupingAvailable)。
        hasRemoteDevices={deviceGroupingAvailable}
        contextMenuPos={organizeMenuPos}
        onContextMenuOpenChange={(open) => {
          if (!open) setOrganizeMenuPos(null);
        }}
      />

      {inboxEnvironmentHealth.githubSetupDialog}
      {newProjectTask && (
        <NewProjectFromTaskDialog
          task={newProjectTask}
          onOpenChange={closeNewProjectDialog}
          onCreated={(result) => handleProjectCreated(newProjectTask.id, result)}
        />
      )}

      {/* Delete confirm dialog */}
      <ConfirmDialog
        open={confirm.open}
        onOpenChange={(open) => {
          if (!open) handleCancelConfirm();
        }}
        title={t('ccAgent.sidebar.confirmDelete.title')}
        description={
          t('ccAgent.sidebar.confirmDelete.description') +
            (confirm.worktreeWarningKey
              ? ' ' + t(confirm.worktreeWarningKey)
              : '')
        }
        confirmText={t('ccAgent.sidebar.confirmDelete.confirm')}
        cancelText={t('ccAgent.sidebar.confirmDelete.cancel')}
        confirmVariant="destructive"
        onConfirm={handleConfirm}
        onCancel={handleCancelConfirm}
      />
      {settingsProject && (
        <ProjectSettingsDialog
          key={settingsProject.projectKey}
          project={settingsProject}
          isPinned={projectKeyComparisonSetHas(pinnedProjectComparisonKeys, settingsProject.projectKey, localPlatform)}
          onTogglePin={handleToggleProjectPin}
          onImport={handleImportFromTools}
          onRemove={handleRemoveProject}
          onClose={() => setSettingsProject(null)}
        />
      )}
      {headerMenu && headerProject && (
        <HeaderProjectDropdown
          project={headerProject}
          statusFilter={filter.status}
          request={headerMenu}
          onCreateInProject={handleCreateInProject}
          onSettings={setSettingsProject}
          onOpenConversationSearch={handleOpenConversationSearch}
          onBrowseFiles={handleBrowseFiles}
          onOpenInExplorer={handleOpenInExplorer}
          onArchiveAll={handleArchiveAllInProject}
        />
      )}
      {/* 折叠 rail 的项目/对话二级面板 —— 瓷砖在 CollapsedView(RailNav),内容在
          本视图渲染(portal 不受隐藏 wrapper 影响):零复制复用展开态全套会话
          行为(hover 操作钮 / 右键菜单 / 重命名 / 移动 / schedule 操作 / 折叠上限
          与「显示全部」),见 railPanelStore 头注。 */}
      <RailPanels
        projects={visibleRailProjectsWithVendor}
        sortBy={filter.sortBy}
        unclassified={railUnclassified}
        dialogues={railDialogues}
        activeSessionId={activeSessionId}
        viewedSessionId={viewedSessionId}
        runningSessionIds={displayRunningSessionIds}
        attachedSessionIds={attachedSessionIds}
        notifications={sidebarNotifications}
        scheduleSessionIndex={automationGroupingIndex}
        selectedSessionIds={selectedSessionIds}
        onSessionClick={handleSessionClick}
        onAction={handleActionClick}
        onRename={handleRename}
        onTogglePin={handleTogglePin}
        onMoveSession={handleMoveSession}
        projectOptions={projectPickerOptions}
        onScheduleAction={handleScheduleAction}
        onCreateDialogue={handleCreateDialogue}
        isCreateDialogueDisabled={dialogueCreatePending}
        onCreateInProject={handleCreateInProject}
        onSettings={setSettingsProject}
      />
      {deleteScheduleDialog}
    </DeviceLampsContext.Provider>
  );
}

/* ============================== Collapsed ============================== */

interface CollapsedProps {
  navigate: ReturnType<typeof useNavigate>;
  /** 全量项目(供 rail 搜索图标钮的 ConversationSearchBox 用)。 */
  allSearchProjects: ProjectNode[];
  pinnedSearchSessions: readonly Session[];
  searchableSessionIds: string[];
  pluginSources?: UseSidebarFilterReturn['pluginSources'];
  hiddenProjectKeys: ReadonlySet<string>;
  /** rail 数据源——全量可见 sessions(本地 + 远程镜像合并),RailNav 内部切片。 */
  sessions: Session[];
  activeSessionId: string | undefined;
  viewedSessionSource: string | null | undefined;
  /** 与 ExpandedView 同口径的「注视中」会话(含正在看的伙伴会话),只用于运行状态 hook。 */
  attentionSessionId: string | undefined;
  /** 未读集 = attention 快照 ∪ 定时任务未读运行——段瓷砖/面板行角标依据。 */
  notifications: ReadonlySet<string>;
  /** 与展开态共用的置顶顺序(置顶面板同序)。 */
  manualPinnedOrder: readonly string[];
  pinnedSortBy: UseSidebarFilterReturn['pinnedSortBy'];
  /** 置顶瓷砖拖拽落定(写回 manualPinnedOrder,与展开态同一持久化语义)。 */
  onReorderPinned: (newOrderIds: string[]) => void;
  /** 搜索结果行的任务右键菜单动作（与展开态共用同一套 handler）。 */
  searchResultTaskMenu: SearchResultTaskMenuActions;
}

/**
 * CollapsedView — 折叠态 64px rail(rail redesign v8:三段导航)。
 * 功能区(新建/搜索/自动化/插件)之下是「置顶 / 项目 / 对话」三段入口瓷砖
 * (RailNav):与展开态同构,hover 展开可交互二级面板(项目段再级联三级),
 * 段瓷砖聚合灯语(running 呼吸橙 / 最高优先级未读点)。见 sidebar/RailNav.tsx。
 */
function CollapsedView({
  navigate,
  allSearchProjects,
  pinnedSearchSessions,
  searchableSessionIds,
  pluginSources,
  hiddenProjectKeys,
  sessions,
  activeSessionId,
  viewedSessionSource,
  attentionSessionId,
  notifications,
  manualPinnedOrder,
  pinnedSortBy,
  onReorderPinned,
  searchResultTaskMenu,
}: CollapsedProps) {
  const location = useLocation();
  const isCollapsed = useSidebarCollapsedState();
  const projectFilterRequest = useConversationSearchRequest();
  // 收窄态的伙伴入口:展开态里伙伴是置顶上方的一段,rail 放不下整段,
  // 用一个带未读数的图标直达伙伴(上次看的伙伴,没有则 Cindy)。
  const teammateUnread = useNavigationAttention().teammates;
  // 复用主视图历史:回到上次看的伙伴 / 群聊 / 远程伙伴的完整路径,没有记录才进 /bots。
  const { navigateToView } = useActiveMainView();
  const onBotsRoute = location.pathname === '/bots' || location.pathname.startsWith('/bots/');
  const selectedMachineId = useEffectiveSelectedMachineId();
  const switcherDevices = useSwitcherDevices();
  const searchDevices = useMemo(
    () => searchDevicesFromSwitcher(switcherDevices),
    [switcherDevices],
  );
  const { t } = useTranslation();
  // 只读 running 快照——不传通知回调，通知副作用（onSessionDone 等）由
  // ExpandedView 的实例独家持有，两个视图常驻挂载，双回调会重复发桌面通知。
  // 「注视中」与 ExpandedView 同口径:该 hook 即使不传回调也会写未读,伙伴页上
  // 正在看的伙伴会话不能被这个常驻实例当成后台会话记未读。
  const { runningSessionIds } = useSessionRunningStatus(attentionSessionId, { viewedSessionSource });
  // 瓷砖未读点颜色按 attention kind(done 绿 / awaiting TapTap 蓝 / error 红);组件层
  // 取一次,renderItem 里查表(renderItem 非组件,不能 per-item 用 hook)。
  // Lead 的 kind 已并入其 Worker 的出错 / 等待确认(notifications 由上层同口径合并)。
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  // 失败 automation urgency 集合 —— rail 瓷砖也要按此把 failed schedule 涂红,不能
  // 让"失败的定时任务"落到默认绿色 done tone(否则和 SessionItem 不一致,
  // 折叠视图会把失败误传成"完成了")。
  const urgentSet = useSessionAttentionUrgencySet();
  const handleOpenNewInNewWindow = useStableCallback(() => {
    void openNewTaskInNewWindow(location.pathname, () => {
      toast.error(t('ccAgent.common.openFailed'));
    });
  });
  const newTaskMenu = useNewTaskWindowContextMenu(handleOpenNewInNewWindow);
  const handleNewCCS = useStableCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
      if (isNewWindowClickModifier(event)) {
        event.preventDefault();
        handleOpenNewInNewWindow();
        return;
      }
      navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(location.pathname) });
    });

  // 接管中的会话(/ctr)——面板行沿用 SessionStatusIcon 的 RadioTower 表达。
  const attachedSessionIds = useAttachedSessionIds();

  // rail 运行集 = agent running ∪ 后台意识活动,再做 Orca lead 晋升(worker 在跑
  // → lead 点亮)——与展开态 displayRunningSessionIds 同口径。RailNav 会滤掉
  // worker 行、只聚合 lead,不晋升会出现「面板里 lead 在跑、段灯与置顶瓷砖
  // 却不亮」(codex review)。
  const { displayRunningSessionIds: railRunningIds } = useSessionDisplayRunningState(
    sessions,
    runningSessionIds,
  );

  return (
    <div
      className={cn(
        'flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto px-2 pt-3 pb-2',
        // rail 太窄，原生 scrollbar 会吃掉瓷砖宽度——隐藏，滚动靠 wheel/trackpad
        '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
      )}
    >
      {/* rail 图标(新建/搜索/自动化)统一用 rail 配色,与展开态/Tabbar 同套 idle/hover/active。
          rail 保留圆钮形状(SIDEBAR_RAIL_ICON_BUTTON_CLASS),不引入自动隐藏托盘。 */}
      <SidebarIconButton
        icon={CirclePlus}
        label={t('ccAgent.layout.new')}
        onClick={handleNewCCS}
        onContextMenu={newTaskMenu.onContextMenu}
        onKeyDown={newTaskMenu.onKeyDown}
        aria-haspopup="menu"
        className={newTaskMenu.menuOpen ? '[--button-face-bg:hsl(var(--sidebar-item-hover))]' : undefined}
      />
      {newTaskMenu.contextMenu}
      {/* 自动化 / 插件 / 搜索按「自定义」的顺序与勾选排列,未勾选项收进「更多」
          (与展开态 SidebarTopNav 同一份偏好)。搜索在 project-menu 锁定请求时临时出现。 */}
      <SidebarRailNavigation
        forceSearch={isCollapsed && projectFilterRequest != null}
        renderSearch={({ defaultOpen, onOpenChange }) => (
          <ConversationSearchBox
            navigate={navigate}
            allKnownProjects={allSearchProjects}
            pinnedSessions={pinnedSearchSessions}
            allowedSessionIds={searchableSessionIds}
            pluginSources={pluginSources}
            hiddenProjectKeys={hiddenProjectKeys}
            projectFilterRequest={isCollapsed ? projectFilterRequest : null}
            machineSelection={selectedMachineId}
            searchDevices={searchDevices}
            triggerClassName={SIDEBAR_RAIL_ICON_BUTTON_CLASS}
            defaultOpen={defaultOpen}
            onOpenChange={onOpenChange}
            taskMenu={searchResultTaskMenu}
          />
        )}
      />

      <SidebarIconButton
        icon={Bot}
        label={t('sidebar.tabs.bots')}
        active={onBotsRoute}
        aria-description={teammateUnread > 0 ? t('sidebar.teammateUnreadCount', { count: teammateUnread }) : undefined}
        badge={teammateUnread > 0 ? (
          <CountBadge count={teammateUnread} label={t('sidebar.teammateUnreadCount', { count: teammateUnread })} />
        ) : undefined}
        onMouseEnter={() => {
          preloadBotChatRoute('home');
          preloadBotChatRoute('local');
          preloadBotChatRoute('group');
        }}
        onFocus={() => {
          preloadBotChatRoute('home');
          preloadBotChatRoute('local');
          preloadBotChatRoute('group');
        }}
        onClick={() => navigateToView('bots')}
      />

      <div className="my-1.5 h-px w-[22px] shrink-0 bg-sidebar-border" aria-hidden />

      {/* 置顶 / 项目 / 对话 三段导航(hover 出可交互二级面板,项目段三级级联)。 */}
      <RailNav
        navigate={navigate}
        sessions={sessions}
        activeSessionId={activeSessionId}
        manualPinnedOrder={manualPinnedOrder}
        pinnedSortBy={pinnedSortBy}
        runningSessionIds={railRunningIds}
        notifications={notifications}
        attentionKinds={attentionKinds}
        urgentSessionIds={urgentSet}
        attachedSessionIds={attachedSessionIds}
        onReorderPinned={onReorderPinned}
      />
    </div>
  );
}

/* ============================== Rail Panels ============================== */

/** rail 面板的「视为内部」白名单:面板本体、rail 触发瓷砖、Radix popper
 *  (右键菜单/子菜单)与 dialog/alertdialog(确认弹窗——ConfirmDialog 用
 *  alertdialog role,漏掉会在弹窗内按下鼠标时误关底层面板,review P1)。 */
const RAIL_PANEL_KEEPALIVE_SELECTOR =
  '[data-rail-panel],[data-rail-panel-trigger],[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"]';

/** 三级(项目会话)面板专属的保活白名单:三级面板本体与可能源自其行内的
 *  菜单/对话框浮层。一级面板的非项目区(头部/未分类/「显示全部」)**不在**
 *  其中——指针移出项目行后 projectCloseTimer 要照常走完收三级面板,否则
 *  上一个项目的三级面板会悬留到 hover 下一个项目为止(review P2)。 */
const RAIL_PROJECT_KEEPALIVE_SELECTOR =
  '[data-rail-panel-level="2"],[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"]';

/** rail 面板容器:portal + fixed + 视口钳制。mouseleave 时若指针落入 Radix
 *  popper / 对话框(行内右键菜单、移动子菜单、确认弹窗)不视为离开。 */
export function RailPanelShell({
  anchorRight,
  anchorTop,
  level,
  section,
  projectKey,
  onEnter,
  onLeave,
  children,
}: {
  anchorRight: number;
  anchorTop: number;
  level: 1 | 2;
  section?: RailPanelSection;
  projectKey?: string;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const desired = anchorTop - 6;
    setTop(Math.max(8, Math.min(desired, window.innerHeight - el.offsetHeight - 8)));
  }, [anchorTop, children]);

  useLayoutEffect(() => {
    const panel = ref.current;
    if (panel) return registerComposerEscapeLayer(panel);
  }, [level, section, projectKey]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      data-rail-panel="true"
      data-rail-panel-level={level}
      onMouseEnter={onEnter}
      onMouseLeave={(e) => {
        const next = e.relatedTarget instanceof Element ? e.relatedTarget : null;
        // 一级面板:落入面板体系内部(含三级/菜单)都不算离开;三级面板:只有
        // 落入自身或菜单/对话框浮层才不算——回到一级面板非项目区必须触发
        // onLeave 收三级,否则旧项目的三级面板悬留(codex review;项目行经
        // mouseenter → openProject 自会接管切换)。
        const keepalive =
          level === 1 ? RAIL_PANEL_KEEPALIVE_SELECTOR : RAIL_PROJECT_KEEPALIVE_SELECTOR;
        if (next?.closest(keepalive)) return;
        onLeave();
      }}
      className={cn(
        'fixed w-[264px] rounded-xl border border-sidebar-border bg-[var(--surface-elevated)] p-1.5',
        // 阴影走主题 token(AGENTS.md #16,与菜单同语言);z 必须低于 DropdownMenu
        // 的 dropdown 层(10010)—— 行内右键/移动菜单要画在面板之上(review P2)。
        'shadow-[shadow:var(--shadow-menu)]',
        level === 1 ? 'z-[48]' : 'z-[49]',
      )}
      style={{
        left: anchorRight + (level === 1 ? 12 : 8),
        top: top ?? anchorTop - 6,
        visibility: top === null ? 'hidden' : undefined,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

interface RailPanelsProps {
  sortBy: Parameters<typeof sortSessionsForMainList>[1];
  projects: ProjectNode[];
  /** 未分类(草稿等)会话——展开态 UnclassifiedSection 同源,面板内平铺在项目列表之上。 */
  unclassified: Session[];
  dialogues: Session[];
  activeSessionId: string | undefined;
  /** 注视中的会话(files 路由下 activeSessionId 为 undefined 时兜底到被浏览
   *  文件的会话)——只用于折叠豁免与行高亮,导航语义(点击同会话早退等)仍
   *  由持有真实 activeSessionId 的 handler 闭包决定(codex review)。 */
  viewedSessionId: string | undefined;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: Parameters<typeof SessionEntryList>[0]['onSessionClick'];
  onAction: Parameters<typeof SessionEntryList>[0]['onAction'];
  onRename: Parameters<typeof SessionEntryList>[0]['onRename'];
  onTogglePin: Parameters<typeof SessionEntryList>[0]['onTogglePin'];
  onMoveSession: Parameters<typeof SessionEntryList>[0]['onMoveSession'];
  projectOptions: Parameters<typeof SessionEntryList>[0]['projectOptions'];
  onScheduleAction: Parameters<typeof SessionEntryList>[0]['onScheduleAction'];
  /** 新建对话(对话面板头部 SquarePen)——展开态 DialogueSection 段头同源 handler。 */
  onCreateDialogue: () => void;
  isCreateDialogueDisabled: boolean;
  /** 在此项目内新建(项目行右键菜单 + 三级面板头部)——展开态 ProjectNode
   *  的 newInDirectory 主操作同源 handler(内置远程写保护)。 */
  onCreateInProject: (project: ProjectNode) => void;
  onSettings: (project: ProjectNode) => void;
}

/**
 * RailPanels — 折叠 rail「项目 / 对话」的二级(+项目三级)面板。
 * 由 ExpandedView 渲染以直连其全套会话 handler(见 railPanelStore 头注);
 * 会话行 = SessionEntryList 原装(SessionItem 全量行为 + 折叠上限 +
 * 「显示全部 N 项」页脚),与展开态零差异:
 *   - 对话面板:collapseLimit = getDialogueCollapseLimit()(默认 10,24h 活动豁免);
 *   - 项目内会话:collapseLimit = getProjectSessionCollapseLimit()(默认 5);
 *   - 项目列表:getProjectCollapseLimit()(默认 20)纯硬性上限 + 同款页脚。
 */
function RailPanels({
  projects: inputProjects,
  unclassified: inputUnclassified,
  dialogues: inputDialogues,
  sortBy,
  activeSessionId,
  viewedSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  onCreateDialogue,
  isCreateDialogueDisabled,
  onCreateInProject,
  onSettings,
}: RailPanelsProps) {
  const { t } = useTranslation();
  const { projects, dialogues, unclassified, cindyMake } = useMemo(
    () =>
      partitionCindyMakeSessions({
        projects: inputProjects,
        dialogues: inputDialogues,
        unclassified: inputUnclassified,
      }),
    [inputProjects, inputDialogues, inputUnclassified],
  );
  const [cindyMakeCollapsed, setCindyMakeCollapsed] = useState(false);
  const panelState = useSyncExternalStore(railPanelStore.subscribe, railPanelStore.getSnapshot);
  // 项目行右键菜单(「在此项目内新建」)——controlled DropdownMenu + 不可见
  // trigger 跟坐标(Automations 菜单同款模式)。
  const [projectMenu, setProjectMenu] = useState<{
    x: number;
    y: number;
    projectKey: string;
  } | null>(null);
  // 菜单关闭后把焦点还给唤起它的项目行:Radix 默认还焦到 trigger,但这里的
  // trigger 是零尺寸 aria-hidden span,不接管会让焦点掉到 document、打断
  // Shift+F10 之后的键盘导航(DESIGN.md §14.2 焦点回归契约;codex review)。
  const projectMenuAnchorRef = useRef<HTMLElement | null>(null);
  // 面板经 closeAll 路径(⌘B 隐藏/侧栏展开/触发器消失)关闭时不会走菜单的
  // onOpenChange —— openSection 离开 projects 就同步清掉菜单状态,否则组件常驻
  // (只是 return null),下次打开面板旧菜单会按旧坐标复现并引用旧项目(review)。
  // 与下方 showAllProjects 的复位同构。

  // Lead 的 kind 已并入其 Worker 的出错 / 等待确认(notifications 由 ExpandedView 同口径合并)。
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const urgentSet = useSessionAttentionUrgencySet();
  // 项目列表「显示全部」:面板关闭后复位(与 ProjectsSection 的段收起复位同语义)。
  const [showAllProjects, setShowAllProjects] = useState(false);
  useEffect(() => {
    if (panelState.openSection !== 'projects') {
      setShowAllProjects(false);
      setProjectMenu(null);
      setCindyMakeCollapsed(false);
    }
  }, [panelState.openSection]);

  // 生命周期清理(review P1「Portal 面板跨视图残留」):
  // ① 折叠态解除(侧栏展开 / peek pin)→ 触发器消失,立即收面板;
  // ② 本组件卸载(离开 /cc-agent 域等;doc 模式下 ExpandedView 已改为隐藏
  //    挂载、不再卸载)→ 收面板,避免重挂载后按旧锚点复现;
  // ③ 面板打开期间全局 pointermove 兜底(useSidebarPeek 同款):指针落点不在
  //    白名单内 → 排收回,覆盖「rail 被 ⌘B 完全隐藏」等 mouseleave 收不到的路径。
  const isCollapsed = useSidebarCollapsedState();
  useEffect(() => {
    if (!isCollapsed) railPanelStore.closeAll();
  }, [isCollapsed]);
  useEffect(
    () => () => {
      railPanelStore.closeAll();
      railPanelStore.setLampScope(null);
    },
    [],
  );

  // 灯语取样范围发布:与面板实际展示的过滤后集合一致(项目组 + 未分类 + 对话),
  // RailNav 的段灯据此聚合(review P2「灯绕过筛选/截断」两条的根治)。
  useEffect(() => {
    railPanelStore.setLampScope({
      projectSessions: [...projects.flatMap((p) => p.sessions), ...unclassified, ...cindyMake],
      dialogueSessions: dialogues,
    });
  }, [projects, unclassified, dialogues, cindyMake]);

  // 键盘打开(popover 焦点契约,DESIGN.md §14.2):焦点移入一级面板的首个
  // 可聚焦元素(对话面板=头部新建钮/项目面板=首行),Tab 不再穿越 portal 间隔
  // 的无关控件(codex review);关闭时还焦到触发瓷砖,键盘导航可继续。
  // 还焦前必须查**可见性**而非仅 isConnected:折叠/展开两视图常驻挂载,
  // 侧栏展开或 ⌘B 隐藏后 rail 瓷砖仍 connected 但 opacity-0 + pointer-events
  // -none,把焦点还给不可见元素会让键盘用户失联(codex review)。
  const focusIfVisible = (el: HTMLElement | null): void => {
    if (!el?.isConnected) return;
    if (
      typeof el.checkVisibility === 'function' &&
      !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      return;
    el.focus();
  };
  const focusFirstIn = (selector: string): void => {
    document
      .querySelector(selector)
      ?.querySelector<HTMLElement>('button, [role="menuitem"], [tabindex]:not([tabindex="-1"])')
      ?.focus();
  };
  const keyboardFocusReturnRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!panelState.openedViaKeyboard || !panelState.openSection) return;
    keyboardFocusReturnRef.current = panelState.anchorEl;
    const raf = requestAnimationFrame(() => focusFirstIn('[data-rail-panel-level="1"]'));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelState.openedViaKeyboard, panelState.openSection]);
  useEffect(() => {
    if (panelState.openSection !== null) return;
    const returnTo = keyboardFocusReturnRef.current;
    keyboardFocusReturnRef.current = null;
    focusIfVisible(returnTo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelState.openSection]);
  // 项目三级面板的同款契约(codex review:一级 effect 只观察 openSection,
  // 覆盖不到 openProjectKey):键盘展开 → 焦点入三级首个可聚焦;收起 → 还焦
  // 到展开它的项目行。
  const keyboardProjectReturnRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!panelState.projectOpenedViaKeyboard || !panelState.openProjectKey) return;
    const raf = requestAnimationFrame(() => focusFirstIn('[data-rail-panel-level="2"]'));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelState.projectOpenedViaKeyboard, panelState.openProjectKey]);
  useEffect(() => {
    if (panelState.openProjectKey !== null) return;
    const returnTo = keyboardProjectReturnRef.current;
    keyboardProjectReturnRef.current = null;
    focusIfVisible(returnTo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelState.openProjectKey]);

  // 触发瓷砖可见性监测:⌘B 完全隐藏(aside w-0)、rail 滚出等任何"触发器
  // 消失"路径,即刻收面板——不依赖指针再动(review P1「键盘隐藏仍会残留」)。
  useEffect(() => {
    const el = panelState.anchorEl;
    if (!panelState.openSection || !el) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) railPanelStore.closeAll();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [panelState.openSection, panelState.anchorEl]);
  useEffect(() => {
    if (!panelState.openSection) return;
    const onPointerMove = (event: PointerEvent) => {
      const el = event.target instanceof Element ? event.target : null;
      if (el?.closest(RAIL_PANEL_KEEPALIVE_SELECTOR)) {
        railPanelStore.cancelClose();
        // 三级计时器只对三级面板本体与菜单/对话框浮层保活(指针停在右键菜单上
        // 时,行 mouseleave 排下的 projectCloseTimer 不能收掉菜单的来源面板,
        // review P1);一级面板的非项目区不算——否则移出项目行后三级面板悬留
        // (review P2)。项目行自身经 mouseenter → openProject 清计时器。
        if (el.closest(RAIL_PROJECT_KEEPALIVE_SELECTOR)) {
          railPanelStore.cancelProjectClose();
        }
      } else {
        railPanelStore.scheduleClose();
      }
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [panelState.openSection]);

  // Esc / 点击面板与瓷砖之外 → 关闭(Radix popper / 对话框视为面板内部)。
  useEffect(() => {
    if (!panelState.openSection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const panels = document.querySelectorAll<HTMLElement>('[data-rail-panel]');
      if (!Array.from(panels).some(isForegroundComposerEscapeLayer)) return;
      // 行内重命名编辑中:Esc 归编辑器(取消编辑),不整面板收掉。
      if (panelHasEditingFocus()) return;
      // 有浮层挂载时:这一记 Esc 归浮层(Radix 自己会 dismiss),不能同帧把
      // 面板也收掉——否则触发行被卸载,还焦逻辑失效、焦点掉到 document
      // (codex review)。两路判定:菜单/子菜单看 popper 存在性(React 卸载
      // 发生在本事件处理之后,此刻必命中);ConfirmDialog 等弹窗看模态信号
      // (panelHasBlockingOverlay,copilot review)——不能按 role 全量匹配,
      // 否则 FindInPageBar 的常驻非模态 role="dialog" 会让 Esc 永远收不掉
      // 面板(#505 同款教训)。
      if (
        document.querySelector('[data-radix-popper-content-wrapper], [data-preview-scrim]:not([data-preview-closing])') ||
        panelHasBlockingOverlay()
      )
        return;
      e.preventDefault();
      railPanelStore.closeAll();
    };
    const onDown = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest(RAIL_PANEL_KEEPALIVE_SELECTOR)) return;
      railPanelStore.closeAll();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [panelState.openSection]);

  // 面板是导航面,多选留在展开态(范围剪枝按展开态 sidebarScrollRef DOM 计算,
  // 面板 portal 行不在其中,带 Shift 会得到错误的选择集,review P2);但主修饰键
  // 点击与中键点击仍走新窗口打开(复用 onSessionClick 里的离线远控守卫)。
  // 普通点击**不**关面板:SessionItem 的双击重命名依赖「首击导航、行保持挂载、
  // 第二击早退、dblclick 进编辑」链路(见其头注),首击就 closeAll 会把行卸载、
  // 重命名永远进不去(codex review);面板由指针离开的 hover 宽限 / Esc / 外点
  // 自然收回,与展开态「点击不收侧栏」同语义。
  const handlePanelSessionClick = useStableCallback(
    (id: string, modifiers?: SessionClickModifiers) => {
      onSessionClick(id, resolveRailPanelClickModifiers(modifiers));
    },
  );

  // 远程活动镜像整表版本号:项目行聚合灯 / 折叠豁免要跟上被控端 relay 推送。
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const cindyMakeSessions = useMemo(() => {
    const running = new Set(runningSessionIds);
    const attention = new Set(notifications);
    const waiting = new Set(urgentSet);
    for (const session of cindyMake) {
      const remote = remoteLampOf(session.id, session.deviceLinkDeviceId);
      if (remote?.running) running.add(session.id);
      if (remote?.tone) attention.add(session.id);
      if (remote?.tone === 'error' || remote?.tone === 'awaiting') waiting.add(session.id);
    }
    return sortSessionsForMainList(cindyMake, sortBy, {
      runningSessionIds: running,
      attentionSessionIds: attention,
      waitingSessionIds: waiting,
    });
  }, [cindyMake, sortBy, runningSessionIds, notifications, urgentSet, remoteActivityRevision]);

  // 可见性口径的「当前会话」:files 路由下 activeSessionId 为 undefined,被浏览
  // 文件的会话若排在折叠上限外且无灯语会被折进「显示全部」(codex review)。
  // 只喂给折叠豁免(isActiveEntry)与行高亮;点击导航仍走真实 activeSessionId。
  const visibilityActiveId = activeSessionId ?? viewedSessionId;

  // 聚合口径的唯一事实源(sessionLampAggregation):本地链路 + device-link 远程
  // 镜像。远程不并入会出现「段灯亮、项目行不亮」(codex review)。
  const projectAgg = (list: readonly Session[]) =>
    aggregateSessionLamps(
      list,
      { runningSessionIds, notifications, attentionKinds, urgentSessionIds: urgentSet },
    );

  // 面板未读集 = 本地 notifications ∪ 有远程活动条目的会话:折叠豁免
  // (getSessionListCollapseView / SessionEntryList 的 attention 豁免)只认这个
  // 集合,远程 error/awaiting/完成未读乃至 running 都只活在远程镜像里,不并入
  // 会出现「段灯点亮,面板却把该行折进显示全部」(codex review)。远程行的
  // 行内视觉由 SessionItem.remoteRightStatus 独立驱动,并集不会改变其展示。
  const panelNotifications = useMemo(() => {
    const remoteIds: string[] = [];
    const collect = (list: readonly Session[]) => {
      for (const s of list) if (remoteLampOf(s.id, s.deviceLinkDeviceId)) remoteIds.push(s.id);
    };
    collect(dialogues);
    collect(unclassified);
    collect(cindyMake);
    for (const p of projects) collect(p.sessions);
    if (remoteIds.length === 0) return notifications;
    return new Set([...notifications, ...remoteIds]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 remoteLampOf 读到的整表内容
  }, [notifications, dialogues, unclassified, projects, cindyMake, remoteActivityRevision]);

  // 项目列表折叠:纯硬性上限(ProjectsSection 同口径,默认 20)+「显示全部 N 项」。
  const projectsView = useMemo(
    () =>
      getSessionListCollapseView({
        entries: projects,
        minVisibleCount: getProjectCollapseLimit(),
        showAll: showAllProjects,
        disableCollapse: false,
        isFiltering: false,
        isActiveEntry: (p) => p.sessions.some((s) => s.id === visibilityActiveId),
        // 豁免并入本地 running:第 20 名开外的项目若有会话在跑,rail 段灯已在
        // 呼吸,面板不能把它折进「显示全部」(codex review;远程 running 已随
        // panelNotifications 的远程条目并集覆盖)。
        hasAttentionEntry: (p) =>
          p.sessions.some((s) => panelNotifications.has(s.id) || runningSessionIds.has(s.id)),
      }),
    [projects, showAllProjects, visibilityActiveId, panelNotifications, runningSessionIds],
  );

  const entryListShared = {
    activeSessionId: visibilityActiveId,
    navigationActiveSessionId: activeSessionId ?? null,
    runningSessionIds,
    attachedSessionIds,
    notifications: panelNotifications,
    scheduleSessionIndex,
    selectedSessionIds,
    onSessionClick: handlePanelSessionClick,
    onAction,
    onRename,
    onTogglePin,
    onMoveSession,
    projectOptions,
    onScheduleAction,
  } as const;

  const panelHead = (title: string, count: number, action?: ReactNode) => (
    <div className="flex items-baseline gap-1.5 px-2.5 pb-1 pt-1.5">
      <span className="min-w-0 flex-1 truncate text-12 font-semibold text-foreground">{title}</span>
      <span className="shrink-0 text-10 text-[var(--text-tertiary)]">
        {t('ccAgent.sidebar.railNavCount', { count })}
      </span>
      {action}
    </div>
  );

  /** 面板头部的新建按钮(展开态段头 SquarePen 同款配色);创建动作导航去
   *  新建页,面板随之收起。disabled = 远程写保护(与展开态 ProjectAction
   *  同语义置灰,不收面板不丢上下文,codex review)。 */
  const panelHeadCreateButton = (
    actionLabel: string,
    onCreate: () => void,
    disabled = false,
    disabledReason?: string,
  ) => {
    const label = disabled && disabledReason ? `${actionLabel} — ${disabledReason}` : actionLabel;

    return (
      <Tip text={label} side="bottom">
        <span
          role={disabled ? 'button' : undefined}
          aria-disabled={disabled ? true : undefined}
          aria-label={disabled ? label : undefined}
          tabIndex={disabled ? 0 : undefined}
          className="inline-flex self-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <button
            type="button"
            aria-label={actionLabel}
            aria-hidden={disabled ? true : undefined}
            disabled={disabled}
            onClick={() => {
              railPanelStore.closeAll();
              onCreate();
            }}
            className={cn(
              'flex h-6 w-6 shrink-0 items-center justify-center rounded-lg -my-1',
              'text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-secondary)]',
              // globals.css 移除了 Chromium 默认 outline,键盘可达按钮必须自带
              // token 化 focus 环(DESIGN.md §10;codex review)。
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              'disabled:opacity-40 disabled:hover:text-[var(--text-tertiary)]',
            )}
          >
            <SquarePen size={14} strokeWidth={2} />
          </button>
        </span>
      </Tip>
    );
  };

  if (!panelState.openSection || !panelState.anchor) return null;

  const openProject =
    panelState.openSection === 'projects' && panelState.openProjectKey
      ? (projects.find((p) => p.projectKey === panelState.openProjectKey) ?? null)
      : null;

  return (
    <>
      <RailPanelShell
        anchorRight={panelState.anchor.right}
        anchorTop={panelState.anchor.top}
        level={1}
        section={panelState.openSection}
        onEnter={() => railPanelStore.cancelClose()}
        onLeave={() => railPanelStore.scheduleClose()}
      >
        {panelState.openSection === 'dialogues' && (
          <>
            {panelHead(
              t('ccAgent.sidebar.railNav.dialogues'),
              dialogues.length,
              panelHeadCreateButton(
                t('ccAgent.sidebar.newDialogue'),
                onCreateDialogue,
                isCreateDialogueDisabled,
                t('ccAgent.sidebar.creationInProgress'),
              ),
            )}
            <div className="max-h-[420px] overflow-y-auto [scrollbar-width:thin]">
              <SessionEntryList
                sessions={dialogues}
                {...entryListShared}
                collapsible
                collapseLimit={getDialogueCollapseLimit()}
              />
            </div>
          </>
        )}
        {panelState.openSection === 'projects' && (
          <>
            {panelHead(
              t('ccAgent.sidebar.railNav.projects'),
              projects.length + (cindyMake.length ? 1 : 0),
            )}
            <div className="max-h-[420px] overflow-y-auto [scrollbar-width:thin]">
              {cindyMake.length > 0 && (
                <SessionGroupNode
                  sessions={cindyMakeSessions}
                  {...entryListShared}
                  groupTitle={t('settings.cindyMake.title')}
                  groupIcon={<Hammer size={15} strokeWidth={1.8} className="shrink-0" aria-hidden />}
                  collapsed={cindyMakeCollapsed}
                  onToggle={() => setCindyMakeCollapsed((value) => !value)}
                  isCreateDisabled={false}
                  parentSectionCollapsed={false}
                  disableSessionCollapse={false}
                  sessionVariant="text"
                />
              )}
              {/* 未分类(草稿等)会话:展开态渲染在项目树之前(UnclassifiedSection,
                  无标题纯列表),面板同形同序——折叠态不能让它们不可达(review P2)。 */}
              {unclassified.length > 0 && (
                <SessionEntryList
                  sessions={unclassified}
                  {...entryListShared}
                  collapsible
                  collapseLimit={getProjectSessionCollapseLimit()}
                />
              )}
              {projectsView.visibleEntries.map((p) => {
                const agg = projectAgg(p.sessions);
                const isOpen = panelState.openProjectKey === p.projectKey;
                const projectDisplayLabel = projectDisplayLabelWithMachine(p);
                return (
                  <button
                    key={p.projectKey}
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={isOpen}
                    onMouseEnter={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      railPanelStore.openProject(p.projectKey, {
                        right: rect.right,
                        top: rect.top,
                      });
                    }}
                    // 键盘可达:Tab 聚焦后 Enter/Space(原生 click)走与 hover
                    // 同一条 openProject 路径,否则三级面板只有鼠标能打开(codex review)。
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      // 键盘激活(detail===0)按 popover 契约展开三级并记录还焦行。
                      const viaKeyboard = e.detail === 0;
                      if (viaKeyboard) keyboardProjectReturnRef.current = e.currentTarget;
                      railPanelStore.openProject(
                        p.projectKey,
                        { right: rect.right, top: rect.top },
                        viaKeyboard,
                      );
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      projectMenuAnchorRef.current = e.currentTarget;
                      // 键盘唤起(Shift+F10/Menu 键)时浏览器报 clientX/Y=0,
                      // 菜单会飘到视口左上角——退回行矩形定位(codex review)。
                      const keyboardInvoked = e.clientX === 0 && e.clientY === 0;
                      const rect = e.currentTarget.getBoundingClientRect();
                      setProjectMenu({
                        x: keyboardInvoked ? rect.left + 12 : e.clientX,
                        y: keyboardInvoked ? rect.bottom - 2 : e.clientY,
                        projectKey: p.projectKey,
                      });
                    }}
                    onMouseLeave={() => railPanelStore.scheduleProjectClose()}
                    className={cn(
                      'flex h-8 w-full items-center gap-2 rounded-lg pl-2.5 pr-1.5 text-left',
                      isOpen ? 'bg-sidebar-item-hover' : 'hover:bg-sidebar-item-hover',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-flex shrink-0',
                        agg.running
                          ? 'text-[var(--status-bar-accent)] session-status-breathing'
                          : 'text-[var(--text-tertiary)]',
                      )}
                    >
                      <Folder size={13} strokeWidth={2} aria-hidden />
                    </span>
                    <span
                      title={projectDisplayLabel}
                      className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                    >
                      {projectDisplayLabel}
                    </span>
                    {agg.dotTone && (
                      <AttentionDot size={5} tone={agg.dotTone} className="shrink-0" />
                    )}
                    <span className="shrink-0 text-10 tabular-nums text-[var(--text-tertiary)]">
                      {p.sessions.length}
                    </span>
                    <ChevronRight
                      size={12}
                      strokeWidth={2}
                      className="shrink-0 text-[var(--text-tertiary)]"
                      aria-hidden
                    />
                  </button>
                );
              })}
              {projectsView.isOverflowing && (
                <button
                  type="button"
                  className={cn(
                    'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
                    'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
                    'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                  )}
                  onClick={() => setShowAllProjects(true)}
                >
                  {t('ccAgent.sidebar.showAllSessions', { count: projectsView.totalCount })}
                </button>
              )}
            </div>
          </>
        )}
      </RailPanelShell>

      {openProject && panelState.projectAnchor && (
        <RailPanelShell
          anchorRight={panelState.projectAnchor.right}
          anchorTop={panelState.projectAnchor.top}
          level={2}
          projectKey={openProject.projectKey}
          onEnter={() => {
            railPanelStore.cancelClose();
            railPanelStore.cancelProjectClose();
          }}
          onLeave={() => {
            railPanelStore.scheduleProjectClose();
            railPanelStore.scheduleClose();
          }}
        >
          {panelHead(
            projectDisplayLabelWithMachine(openProject),
            openProject.sessions.length,
            panelHeadCreateButton(
              t('ccAgent.sidebar.projectAction.newInDirectory'),
              () => onCreateInProject(openProject),
              isDeviceLinkWriteBlocked(openProject),
              t('ccAgent.remoteSession.actionsUnavailable'),
            ),
          )}
          <div className="max-h-[420px] overflow-y-auto [scrollbar-width:thin]">
            {/* key 按项目:hover 直切另一项目时列表组件被复用,内部「显示全部」
                状态会泄漏给下一个项目、绕过折叠上限(codex review)——换 key 强制
                重挂载复位,与「面板关闭复位」同语义。 */}
            <SessionEntryList
              key={openProject.projectKey}
              sessions={openProject.sessions}
              {...entryListShared}
              collapsible
              collapseLimit={getProjectSessionCollapseLimit()}
            />
          </div>
        </RailPanelShell>
      )}

      {/* 项目行右键菜单 —— Automations 菜单同款「controlled + 坐标 trigger」;
          Radix 浮层在保活白名单内,阻断性浮层守卫保证面板不被 hover 宽限收掉。 */}
      <DropdownMenu
        open={projectMenu !== null}
        onOpenChange={(open) => {
          if (!open) setProjectMenu(null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: projectMenu?.x ?? 0,
              top: projectMenu?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          onCloseAutoFocus={(e) => {
            // 还焦到唤起菜单的项目行(而非零尺寸 trigger span)。行已被卸载
            // (面板关闭)时不抢焦点。
            e.preventDefault();
            const anchor = projectMenuAnchorRef.current;
            if (anchor?.isConnected) anchor.focus();
          }}
          className="min-w-[180px]"
        >
          {(() => {
            // 远程写保护项目:菜单项与展开态同语义禁用(codex review),不触发
            // closeAll 丢上下文。
            const menuTarget = projectMenu
              ? (projects.find((x) => x.projectKey === projectMenu.projectKey) ?? null)
              : null;
            const menuTargetBlocked = menuTarget != null && isDeviceLinkWriteBlocked(menuTarget);
            return (
              <>
                <DropdownMenuItem
                  disabled={menuTarget == null}
                  onSelect={() => {
                    setProjectMenu(null);
                    if (!menuTarget) return;
                    onSettings(menuTarget);
                  }}
                >
                  <Settings size={16} aria-hidden="true" />
                  {t('projectSettings.title')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={menuTarget == null || menuTargetBlocked}
                  onSelect={() => {
                    setProjectMenu(null);
                    if (!menuTarget || menuTargetBlocked) return;
                    railPanelStore.closeAll();
                    onCreateInProject(menuTarget);
                  }}
                >
                  <SquarePen size={16} aria-hidden="true" />
                  {menuTargetBlocked
                    ? t('ccAgent.remoteSession.actionsUnavailable')
                    : t('ccAgent.sidebar.projectAction.newInDirectory')}
                </DropdownMenuItem>
              </>
            );
          })()}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
