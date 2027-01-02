import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { remoteProjectAliases, useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { readBindingActionState } from './lib/sessionBindingAction';
import { pickMoveProjectFolder, registerProjectFolderForMove, type MoveProjectFolderPick } from './lib/moveSessionToProjectFolder';
import { isUnknownRunNowOutcome } from '@/features/scheduler/lib/runNowOutcome';
import { useHeaderProjectMenu, useProjectSettings, setProjectSettings } from '@/state/headerProjectMenu';
import { rememberDeviceTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { HeaderProjectDropdown } from './sidebar/HeaderProjectDropdown';
import { InboxUnreadReporter, useTaskListMode } from '@/hooks/useTaskListMode';
import { useTaskCreatorOptions } from '@/features/bots/botFollowScopes';
import { useTaskCreatorIndexWithGroupTasks } from '@/features/bots/useBotWorkspaceData';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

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
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { isTeammateOwnInboxTask } from '@cindy/maker-shared/live-task-priority';

import { cn } from '@/lib/utils';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useSidebarSessionScope, useSidebarSessionStatus } from './SessionNotificationProvider';
import { toast } from '@/lib/toast';
import { createScheduleRunRetryConfirmation } from './sidebar/scheduleRunRetryConfirmation';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useSyncActiveSessionList } from './hooks/useSyncActiveSessionList';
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
import { shouldIgnoreSidebarBlankContextMenu } from './sidebar/sidebarBlankContextMenu';
import { PluginSessionCatalog } from './sidebar/PluginSessionIcon';
import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { useUnreadPluginPageIds } from '@/state/agentIslandActivity';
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
import { prepareSessionArchive, useConfirmTaskArchive } from './hooks/useConfirmTaskArchive';
import { useInboxArchiveAction } from './hooks/useInboxArchiveAction';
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
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import { useAttachedSessionIds } from '@/hooks/useAttachedSessionIds';
import type { Session } from '@/lib/ccAgent.types';
import {
  clearSystemSessionAttention,
  releaseManualUnreadHold,
  useSessionAttentionSnapshot,
} from '@/lib/sessionAttentionStore';
import {
  pendingOrcaWorkerQuestion,
  mergeOrcaLeadNotifications,
  useOrcaLeadWorkerAttention,
  useSessionAttentionKindsWithOrcaLeads,
} from './lib/orcaLeadWorkerAttention';
import { useSidebarProjectFocus } from './hooks/useSidebarProjectFocus';
import {
  requestConversationSearch,
  useConversationSearchRequest,
} from '@/state/conversationSearchRequest';
import { searchDevicesFromSwitcher } from '@/lib/conversationSearchFanout';

import { emitRefresh, onPatch } from '@/lib/sessionsBus';

import { useProjectGroups } from './hooks/useProjectGroups';
import { usePersistentRemoteProjects } from './hooks/usePersistentRemoteProjects';
import { useProjectAliases } from './hooks/useProjectAliases';
import { useCollapsedProjects } from './hooks/useCollapsedProjects';
import { useSessionDisplayRunningState } from './hooks/useSessionDisplayRunningState';
import { useOrcaWorkerAttentionWatcher } from './hooks/useOrcaWorkerAttentionWatcher';
import { useMarkSessionsRead } from './hooks/useMarkSessionsRead';
import { markScheduleRunsReadAndSync } from '../scheduler/lib/scheduleRunReadSync';
import { markCompletedTaskHandled, shouldKeepCompletedTaskActive } from './lib/taskInboxCompletion';
import { useMarkActiveTaskUnpinned } from './lib/scrollIntoNearestView';
import { SidebarScrollAnchorProbe, useSidebarScrollAnchor } from './sidebar/SidebarScrollAnchor';
import { usePublishedAutomationScheduleSessionIndex } from './hooks/useAutomationScheduleSessionIndex';
import { useSessionLifecycleActions } from './hooks/useSessionLifecycleActions';
import { useSidebarFilter, useSidebarFilterGc, type UseSidebarFilterReturn } from './hooks/useSidebarFilter';
import { useHiddenProjects, type UseHiddenProjectsReturn } from './hooks/useHiddenProjects';
import {
  attachArchivedWorkerSearchSessionIds,
  deviceLinkProjectKey,
  buildPersistentLocalProjects,
  groupSessions,
  filterPersistentLocalProjectsByLastActivity,
  normalizeProjectKey,
  normalizeWorkingDir,
  projectIdentityKey,
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
  projectSearchSessionIds,
  pinnedSessionIdsInDisplayOrder,
  filterSidebarProjectNodes,
  type PersistentLocalProject,
  type ProjectNode,
} from './lib/projectGrouping';
import { projectDisplayLabelWithMachine } from './lib/remoteProjectIdentity';
import { useSessionGroupArchive } from './hooks/useSessionGroupArchive';
import { beginBulkSessionAction } from './lib/bulkSessionAction';
import { useBulkSessionArchive } from './hooks/useBulkSessionArchive';
import {
  cutoffForLastActivity,
  filterSidebarTasks,
} from './lib/sidebarTaskFilters';
import { useTaskCreatedHideAttentionSignals } from './lib/useTaskCreatedHideAttentionSignals';
import { matchesSidebarSessionStatus } from './lib/sidebarSessionStatusFilter';
import { observeSidebarTaskChanges } from './lib/sidebarTaskObserver';
import {
  createSidebarTaskPublisher,
  type SidebarTaskPublisher,
} from './lib/sidebarTaskPublication';
import { sortProjectsForSidebar, sortSessionsForSidebar } from './lib/sidebarProjectSorting';
import { resolveDisplayedProjectOrder } from '@cindy/maker-shared/project-order-sync';
import {
  isHostPinnedOrderReachable,
  mergeMultiHostPinnedOrders,
  persistedPinnedOrderBase,
  remapControllerPinnedEntryToHost,
  remapControllerPinnedOrderToHost,
} from '@cindy/maker-shared/pinned-order-sync';
import {
  controllerManualOrderForDevice,
  projectOrderWriteScopeForSelection,
  useLocalHostProjectOrder,
  useRemoteHostProjectOrders,
} from './hooks/useRemoteHostProjectOrders';
import {
  controllerPinnedOrderForDevice,
  useRemoteHostPinnedOrders,
} from './hooks/useRemoteHostPinnedOrders';
import { isOrcaLeadSession, isTaskListSession, orcaWorkerSessionRoute, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  buildProjectKeyComparisonSet,
  isProjectHidden,
  mergeSidebarFocusProjects,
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
import { EmptyProjectsDialog } from './sidebar/EmptyProjectsDialog';
import { ProjectSettingsDialog } from './sidebar/ProjectSettingsDialog';
import { AddFolderAsProjectDialog } from './sidebar/AddFolderAsProject';
import { HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT } from '@cindy/maker-shared/project-alias-sync';
import {
  pruneRemoteDeviceProjectImports,
  refreshProjectImports,
  startProjectImportsSubscription,
  subscribeProjectImportCompletion,
} from './lib/projectImportStore';
import { ProjectNode as ProjectNodeView } from './sidebar/sections/ProjectNode';
import { compareDialogueSessions, type DialogueSortBy } from './sidebar/sections/DialogueSection';
import { hasSettledOnlineDeviceSection } from './lib/mainListModel';
import { sidebarPriorityContext, useRemoteActiveWorkerLinks, useRemoteSidebarWaitingRows, useSidebarRunningActivity } from './lib/sidebarPriorityContext';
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
  useCanRedirectAfterDelete,
} from './lib/sessionRemovalNavigation';
import { onRequestSessionSwitch, pickAdjacentSessionId } from './lib/sessionSwitchCommands';
import {
  unreadSuccessScheduleRunIds,
  type AutomationScheduleAction,
  type AutomationScheduleSessionInfo,
  type AutomationSessionGroup,
} from './lib/automationSidebarGrouping';
import {
  capturePreviewDeletion,
  remoteProjectsStore,
  useRemoteScheduleIndex,
  useRemoteUnreadScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import { isUnlandedCreationPreview } from './sidebar/SessionTaskMenu';
import {
  getRemoteSessionActivity,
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
import { registerSessionMenuActions } from './sidebar/sessionMenuActionsStore';
import {
  SidebarIconButton,
  SIDEBAR_RAIL_ICON_BUTTON_CLASS,
} from '@/components/sidebar/SidebarIconButton';
import { RailNav } from './sidebar/RailNav';
import {
  RAIL_PANEL_KEEPALIVE_SELECTOR,
  RAIL_PROJECT_KEEPALIVE_SELECTOR,
  RailPanelHead,
  RailPanelShell,
} from './sidebar/RailPanelShell';
import { aggregateSessionLamps, remoteLampOf } from './lib/sessionLampAggregation';
import { RailDeviceMenu } from './sidebar/RailDeviceMenu';
import { RailSharedTasksButton } from './sidebar/RailSharedTasksButton';
import {
  panelHasBlockingOverlay,
  panelHasInteractivePopper,
  panelHasEditingFocus,
  railPanelStore,
} from './sidebar/railPanelStore';
import { SessionEntryList } from './sidebar/SessionEntryList';
import { getInboxWorkingRow } from './sidebar/inboxWorkingRegistry';
import { sessionRowKey } from './sidebar/sessionRowKey';
import {
  findSidebarSessionLocation,
  SidebarSessionLocationContext,
  useSidebarSessionLocator,
} from './sidebar/useSidebarSessionLocator';
import { useTaskInboxSettlement } from './sidebar/TaskInbox';
import { useInboxAutoRuns } from '@/features/scheduler/lib/inboxAutoRuns';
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
  canHideEmptyProjects,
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
  pinnedProjectDisplaySessions,
  pinnedProjectRow,
  sortPinnedSidebarEntries,
  pinnedSidebarEntryComparisonKey,
  projectKeyFromPinnedEntryId,
} from './lib/pinnedSidebarOrder';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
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
  useRemoteRecentWorkdirs,
} from '@/features/device-link/remoteProjectsStore';
import {
  selectVisibleSessions,
  MACHINE_ALL,
  MACHINE_LOCAL,
} from '@/features/device-link/selectedMachineStore';
import {
  isDeviceLinkWriteBlocked,
  isRemoteSessionWriteBlocked,
} from './lib/remoteSessionWriteGuard';
import {
  queueOfflineInboxComplete,
} from '@/features/device-link/offlineInboxIntentsStore';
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
} from '@/features/scheduler/lib/archiveScheduleWarning';
import { resolveDialogueDeviceTarget, type DialogueDeviceTarget } from './lib/dialogueCreateTarget';
import { makeDialogueNewMakerRouteState, makeProjectNewMakerRouteState } from './lib/newMakerRouteState';
import { makeGenericNewMakerRouteState } from './lib/genericNewMakerRouteState';
import {
  isNewWindowClickModifier,
  openNewTaskInNewWindow,
} from './lib/newTaskSecondaryWindow';
import { useNewTaskWindowContextMenu } from '@/components/sidebar/useNewTaskWindowContextMenu';

const log = createLogger('CCAgentSidebarUpper');
const perfLog = createLogger('perf/session-switch');

const EMPTY_DEVICE_LAMP_SESSIONS: readonly Session[] = [];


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
    onAction: (sessionId, action, session, onDeleteSuccess) =>
      searchTaskMenuHandlersRef.current?.onAction(sessionId, action, session, onDeleteSuccess),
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
    onDeleteSuccess?: () => void,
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
    onAction: (sessionId, action, session, onDeleteSuccess) => {
      pinIfRemote(session);
      return handlers.handleActionClick(sessionId, action, undefined, session, onDeleteSuccess);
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

export function CCAgentSidebarUpper() {
  const { t } = useTranslation();
  const localPlatform = window.electronAPI.platform;
  const projectKeyScope = useRemoteProjectKeyScope(localPlatform);
  const isCollapsed = useSidebarCollapsedState();
  useOwnTopNavScrollableRows(true);
  const hiddenProjects = useHiddenProjects();
  const { hiddenProjectKeys, initialSnapshot: sidebarSettingsSnapshot } = hiddenProjects;
  const creatorOptions = useTaskCreatorOptions();
  const searchSources = useSidebarSearchSources();
  const sidebarFilter = useSidebarFilter(hiddenProjectKeys, sidebarSettingsSnapshot, creatorOptions, searchSources, projectKeyScope);
  const { mode: taskListMode } = useTaskListMode();
  const includeArchived = sidebarFilter.status;
  const sessionsHook = useCCSessions({ includeArchived });
  const {
    allSessionsForAttention, remoteProjectSessions, activeSessionId, filesSessionId, viewedSessionId,
    allSessionsForNotification: allSessionsForAttentionRaw,
    activeViewedSessionId, activeViewedDeviceId, viewedSessionSource,
  } = useSidebarSessionScope();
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
      ).filter((session) => isTaskListSession(session)),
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
  const searchPersistentRemoteProjects = usePersistentRemoteProjects(selectedMachineId);
  const searchProjectGroups = useProjectGroups(
    searchProjectSessions,
    projectAliases.aliases,
    false,
    searchPersistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
    searchPersistentRemoteProjects,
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
    () =>
      attachArchivedWorkerSearchSessionIds(
        visibleSidebarProjects(searchProjectGroups.projects, hiddenProjectKeys, projectKeyScope),
        allSessionsForAttention,
        localPlatform,
      ),
    [searchProjectGroups.projects, hiddenProjectKeys, projectKeyScope, allSessionsForAttention, localPlatform],
  );
  const visibleSearchSessionIds = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        searchProjectSessions,
        hiddenProjectKeys,
        projectKeyScope,
      ).map((session) => session.id),
    [searchProjectSessions, hiddenProjectKeys, projectKeyScope],
  );
  const chatAttentionNotifications = useSessionAttentionSnapshot();
  const unreadPluginPageIds = useUnreadPluginPageIds(allSessionsForAttention);
  const rawAttentionNotifications = useMemo(
    () => unreadPluginPageIds.length
      ? new Set([...chatAttentionNotifications, ...unreadPluginPageIds])
      : chatAttentionNotifications,
    [unreadPluginPageIds, chatAttentionNotifications],
  );
  const orcaLeadWorkerAttention = useOrcaLeadWorkerAttention();
  const attentionNotifications = useMemo(
    () => mergeOrcaLeadNotifications(rawAttentionNotifications, orcaLeadWorkerAttention),
    [rawAttentionNotifications, orcaLeadWorkerAttention],
  );
  const { search } = useLocation();
  const scheduleSessionIndex = usePublishedAutomationScheduleSessionIndex();
  const remoteScheduleIndex = useRemoteScheduleIndex();
  const unreadFailedScheduleSessionIds = useMemo(() => {
    const next = new Set<string>();
    for (const [sessionId, info] of [...scheduleSessionIndex, ...remoteScheduleIndex]) {
      if (info.hasUnreadFailedRun) next.add(sessionId);
    }
    return next;
  }, [scheduleSessionIndex, remoteScheduleIndex]);
  const navigate = useNavigate();

  const filesDeviceId = filesSessionId ? new URLSearchParams(search).get('device') : null;
  const filesSession = useMemo(
    () => resolveDocModeFilesSession(allSessionsForAttention, filesSessionId, remoteProjectSessions, filesDeviceId),
    [allSessionsForAttention, filesSessionId, remoteProjectSessions, filesDeviceId],
  );
  const hiddenProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(hiddenProjectKeys, projectKeyScope),
    [hiddenProjectKeys, projectKeyScope],
  );
  const docModeSwitchProjects = useMemo(() => {
    const switchableSessions = allSessionsForAttention.filter((s) => isTaskListSession(s));
    return buildDocModeSwitchProjects(switchableSessions, projectKeyScope).filter(
      (project) =>
        !projectKeyComparisonSetHas(hiddenProjectComparisonKeys, project.projectKey, projectKeyScope),
    );
  }, [allSessionsForAttention, hiddenProjectComparisonKeys, projectKeyScope]);
  const filesProjectKey = filesSession ? projectIdentityKeyForSession(filesSession) : null;

  useSyncActiveSessionList({
    activeSessionId,
    activeViewedDeviceId,
    includeArchived,
    visibleLocalSessions: sessionsHook.sessions,
    allLocalSessions: allSessionsForAttentionRaw,
  });

  useEffect(() => {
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
        projectKeyScope,
      ),
    [statusFilteredSessionsWithRemote, hiddenProjectKeys, projectKeyScope],
  );

  const taskPublisherRef = useRef<SidebarTaskPublisher | null>(null);
  const sidebarRootRef = useRef<HTMLDivElement>(null);
  const publishSidebarTasks = useStableCallback(() => {
    if (isSecondaryWindow() || !window.electronAPI?.workLouderCodex?.publishTasks) return;
    const renderedIds = getVisibleSidebarSessionIds();
    const sidebarOrder = new Map(renderedIds.map((id, index) => [id, index] as const));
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
    const localQuota = remainingCatalogSlots - Math.min(remoteCount, 36);
    const visibleLocal = new Set(
      catalogSessions.filter(
        (session) => !session.deviceLinkDeviceId && (sidebarOrder.get(session.id) ?? 13) < 13,
      ),
    );
    let remainingLocalSlots = localQuota - visibleLocal.size;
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
    taskPublisherRef.current ??= createSidebarTaskPublisher({
      publish: (rows) => window.electronAPI?.workLouderCodex?.publishTasks?.(rows),
    });
    taskPublisherRef.current.publish(tasks);
  });
  useEffect(() => {
    if (isSecondaryWindow() || !window.electronAPI?.workLouderCodex?.publishTasks) return;
    if (typeof requestAnimationFrame !== 'function') {
      publishSidebarTasks();
      return;
    }
    const frame = requestAnimationFrame(() => publishSidebarTasks());
    return () => cancelAnimationFrame(frame);
  }, [publishSidebarTasks, sessionsWithRemote, visibleSessionsWithRemote]);
  useEffect(() => {
    if (isSecondaryWindow() || !window.electronAPI?.workLouderCodex?.publishTasks) return;
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const sidebarRoot = sidebarRootRef.current;
    if (!sidebarRoot) return;
    return observeSidebarTaskChanges(sidebarRoot, publishSidebarTasks);
  }, [publishSidebarTasks]);

  const railNotifications = useMemo(() => {
    const unread = new Set<string>();
    for (const [sessionId, info] of [...scheduleSessionIndex, ...remoteScheduleIndex]) {
      if (info.hasUnreadRun) unread.add(sessionId);
    }
    if (unread.size === 0) return attentionNotifications;
    return new Set([...attentionNotifications, ...unread]);
  }, [attentionNotifications, scheduleSessionIndex, remoteScheduleIndex]);

  useOrcaWorkerAttentionWatcher(sessionsHook.sessions, activeSessionId);

  const handleRailPinnedReorder = useStableCallback((visibleNewOrder: string[]) => {
      const pinnedSessionIds = pinnedSessionIdsInDisplayOrder([
        ...sessionsHook.sessions,
        ...remoteProjectSessions,
      ]);
      const fullActivePinnedIds = activePinnedSidebarEntryIds(
        filter.manualPinnedOrder,
        pinnedSessionIds,
        projectKeyScope,
      );
      const comparisonKey = (entryId: string) =>
        pinnedSidebarEntryComparisonKey(entryId, projectKeyScope);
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
    <Tooltip.Provider skipDelayDuration={1500}>
      <PluginSessionCatalog devices={remotePluginDevices}>
      <SessionAttentionUrgencyProvider urgentSessionIds={unreadFailedScheduleSessionIds}>
        <div ref={sidebarRootRef} className="relative flex flex-1 flex-col overflow-hidden">
          <div
            className={cn(
              'absolute inset-0 min-w-0 flex flex-col overflow-hidden',
              'transition-opacity duration-200 ease-in-out',
              isCollapsed ? 'opacity-0 pointer-events-none' : 'opacity-100',
            )}
          >
            {filesSession && filesSession.workingDir ? (
              <WorkdirBrowseSidebar
                key={filesProjectKey ? (projectKeyComparisonKey(filesProjectKey, projectKeyScope) ?? filesProjectKey) : null}
                sessionId={filesSession.id}
                workdir={filesSession.workingDir}
                remoteHostId={filesSession.deviceLinkDeviceId ? null : filesSession.remoteHostId ?? null}
                deviceId={filesSession.deviceLinkDeviceId ?? null}
                displayName={basenameOfPath(filesSession.workingDir)}
                projectKey={filesProjectKey}
                switchProjects={docModeSwitchProjects}
                projectKeyScope={projectKeyScope}
              />
            ) : null}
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
                unreadPluginPageIds={unreadPluginPageIds}
                navigate={navigate}
                activeSessionId={activeSessionId}
                viewedSessionId={viewedSessionId}
                viewedSessionSource={viewedSessionSource}
                viewedSessionDeviceId={activeViewedDeviceId}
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
              localSessions={sessionsHook.sessions}
              activeSessionId={activeSessionId}
              viewedSessionSource={viewedSessionSource}
              viewedSessionDeviceId={activeViewedDeviceId}
              attentionSessionId={activeViewedSessionId}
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

type SessionsHook = ReturnType<typeof useCCSessions>;

interface ExpandedProps {
  sessionsHook: SessionsHook;
  allSessionsForAttention: Session[];
  unreadPluginPageIds: readonly string[];
  navigate: ReturnType<typeof useNavigate>;
  activeSessionId: string | undefined;
  viewedSessionId: string | undefined;
  viewedSessionSource: string | null | undefined;
  viewedSessionDeviceId: string | undefined;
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

const EMPTY_SESSION_LIST: Session[] = [];

interface ConfirmState {
  open: boolean;
  sessionId: string;
  action: 'delete';
  worktreeWarningKey: DeleteWorktreeWarningKey | null;
  discardFailedPreview?: () => Promise<boolean>;
  sharedTaskId?: string;
  session?: Session;
  onDeleteSuccess?: () => void;
}

const CONFIRM_INITIAL: ConfirmState = {
  open: false,
  sessionId: '',
  action: 'delete',
  worktreeWarningKey: null,
  sharedTaskId: undefined,
  session: undefined,
};

function scopeInboxSessionsForSelection(
  allSessionsForAttention: Session[],
  remoteProjectSessions: Session[],
  selection: Parameters<typeof selectVisibleSessions>[2],
  hiddenProjectKeys: Parameters<typeof sidebarSessionsWithHiddenProjectsAsDialogues>[1],
  projectKeyScope: Parameters<typeof sidebarSessionsWithHiddenProjectsAsDialogues>[2],
): Session[] {
  const scoped = selectVisibleSessions(allSessionsForAttention, remoteProjectSessions, selection)
    .filter(session => isTaskListSession(session)
      && session.status !== 'deleted'
      && (!session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId)));
  return sidebarSessionsWithHiddenProjectsAsDialogues(scoped, hiddenProjectKeys, projectKeyScope);
}

function filterInboxSessionsForSidebar(
  scoped: Session[],
  inboxFilter: Parameters<typeof filterSidebarTasks>[1],
  taskCreatorIndex: Parameters<typeof filterSidebarTasks>[2],
  pluginSources: Parameters<typeof matchesPluginSessionSource>[1],
  inboxHideAttentionSignals: Parameters<typeof filterSidebarTasks>[4],
): Session[] {
  return filterSidebarTasks(
    scoped,
    inboxFilter,
    taskCreatorIndex,
    undefined,
    inboxHideAttentionSignals,
  ).filter(session => matchesPluginSessionSource(session, pluginSources));
}

function selectInboxRowsFromGroups(
  grouped: ReturnType<typeof useProjectGroups>,
  teammatesElsewhere: Parameters<typeof withoutTeammateProjectsElsewhere>[1],
  hiddenProjectKeys: Parameters<typeof visibleSidebarProjects>[1],
  projectKeyScope: Parameters<typeof visibleSidebarProjects>[2],
  inboxFilter: ExpandedProps['filter']['inbox'],
  inboxProjectComparisonKeys: ReturnType<typeof buildProjectKeyComparisonSet> | null,
): Session[] {
  const projects = visibleSidebarProjects(
    withoutTeammateProjectsElsewhere(grouped.projects, teammatesElsewhere),
    hiddenProjectKeys, projectKeyScope,
  ).filter(project =>
    (inboxProjectComparisonKeys === null || isTeammateProjectPath(project.workingDir)
      || projectKeyComparisonSetHas(inboxProjectComparisonKeys, project.projectKey, projectKeyScope)));
  const scoped = [
    ...projects.flatMap(project => project.sessions),
    ...(inboxFilter.projectsAsSet === null || inboxFilter.projectsAsSet.has(DIALOGUE_FILTER_KEY) ? grouped.dialogues : []),
    ...(inboxFilter.projects === 'all' ? grouped.unclassified : []),
  ];
  const inboxVendorPredicate = harnessFilterPredicate(inboxFilter.vendor);
  return inboxVendorPredicate ? scoped.filter(inboxVendorPredicate) : scoped;
}

function ExpandedView({
  sessionsHook,
  allSessionsForAttention,
  unreadPluginPageIds,
  navigate,
  activeSessionId,
  viewedSessionId,
  viewedSessionSource,
  viewedSessionDeviceId,
  filter,
  hiddenProjects,
  projectAliases,
  scheduleSessionIndex,
  persistentLocalProjects,
  projectPickerOptions,
  searchResultTaskMenu,
  searchTaskMenuHandlersRef,
}: ExpandedProps) {
  const railCollapsed = useSidebarCollapsedState();
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const localPlatform = window.electronAPI.platform;
  const projectKeyScope = useRemoteProjectKeyScope(localPlatform);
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

  const onScheduleMatch = useMatch('/cc-agent/scheduled');
  const onNewMakerMatch = useMatch('/cc-agent/new');
  const handleOpenConversationSearch = useStableCallback((project: ProjectNode) => {
    const searchableProject = attachArchivedWorkerSearchSessionIds(
      [project],
      allSessionsForAttention,
      localPlatform,
    )[0]!;
    requestConversationSearch({
      projectKey: project.projectKey,
      projectName: projectDisplayLabelWithMachine(project),
      sessionIds: projectSearchSessionIds(searchableProject),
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
  const { confirm: confirmDialog, confirmThree, confirmWithCheckbox } = useConfirmDialog();
  const confirmTaskArchive = useConfirmTaskArchive();
  const handleScheduleDeleted = useStableCallback(
    async ({ disposition, affectedSessionIds }: DeletedScheduleGeneratedSessionResult) => {
      try {
        await refreshSessions();
      } catch (err) {
        log.error('[schedule delete] refresh sessions failed', err);
      }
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
  const pendingRunNowIdsRef = useRef<Set<string>>(new Set());
  const [scheduleRunRetry] = useState(createScheduleRunRetryConfirmation);
  useLayoutEffect(() => {
    const unsubscribe = subscribeDataOwnerGeneration(scheduleRunRetry.clear);
    return () => {
      unsubscribe();
      scheduleRunRetry.clear();
    };
  }, [scheduleRunRetry]);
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
      const deviceId = group.deviceLinkDeviceId;
      const invokeSchedule = <T,>(channel: string, localCall: () => Promise<T>, id: string) =>
        deviceId
          ? (window.electronAPI.deviceLink.invoke(deviceId, channel, [id]) as Promise<T>)
          : localCall();

      if (action === 'mark-read') {
        await markSessionsRead(group.sessions.map((session) => session.id), deviceId, { announce: true });
        return;
      }

      if (!group.scheduleId) return;
      const scheduleId = group.scheduleId;
      const scheduleName = group.title;
      if (deviceId && (action === 'edit' || action === 'delete')) return;

      if (action === 'edit') {
        navigate(`/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}&edit=${Date.now()}`);
        return;
      }

      if (action === 'run' && deviceId) {
        const busyKey = `${deviceId}:${scheduleId}`;
        if (pendingRunNowIdsRef.current.has(busyKey)) return;
        pendingRunNowIdsRef.current.add(busyKey);
        try {
          await window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:run-now', [
            scheduleId,
          ]);
        } catch (e) {
          if (isUnknownRunNowOutcome(e)) {
            toast.info(t('scheduler.toast.runOutcomeUnknown'));
          } else {
            toast.error(
              t('scheduler.toast.runFailed', { error: e instanceof Error ? e.message : String(e) }),
            );
          }
        } finally {
          pendingRunNowIdsRef.current.delete(busyKey);
        }
        return;
      }

      const retryOwner = getDataOwnerGeneration();
      let retryApproval: Awaited<ReturnType<typeof scheduleRunRetry.confirm>> = null;
      if (action === 'run' && scheduleRunRetry.needsConfirmation(scheduleId)) {
        if (pendingRunNowIdsRef.current.has(scheduleId)) return;
        retryApproval = await scheduleRunRetry.confirm(scheduleId, (signal) => confirmDialog({
          title: scheduleName,
          description: t('scheduler.toast.runOutcomeUnknown'),
          confirmText: t('scheduler.button.runNow'),
        }, signal));
        if (!retryApproval?.isCurrent() || !isDataOwnerGenerationCurrent(retryOwner)) return;
      }

      if (action === 'run') {
        if (pendingRunNowIdsRef.current.has(scheduleId)) return;
        pendingRunNowIdsRef.current.add(scheduleId);
        pendingRunCleanupsRef.current.get(scheduleId)?.();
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
          if (event.type === 'all-read' || event.type === 'ready' || event.type === 'runtime-state')
            return;
          if (event.scheduleId !== scheduleId) return;
          if (event.type === 'fired') {
            capturedRunId = event.runId;
            pendingRunNowIdsRef.current.delete(scheduleId);
            return;
          }
          if (event.type !== 'session-bound') return;
          if (!event.sessionId) return;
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
          cleanup();
        } catch (e) {
          cleanup();
          if (isUnknownRunNowOutcome(e)) {
            if (!isDataOwnerGenerationCurrent(retryOwner)) return;
            scheduleRunRetry.markUnknown(scheduleId);
            toast.info(t('scheduler.toast.runOutcomeUnknown'));
          } else if (isDataOwnerGenerationCurrent(retryOwner)) {
            toast.error(
              t('scheduler.toast.runFailed', { error: e instanceof Error ? e.message : String(e) }),
            );
          }
          return;
        }
        if (isDataOwnerGenerationCurrent(retryOwner)) retryApproval?.markResolved();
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

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const attachedSessionIds = useAttachedSessionIds();

  const { runningSessionIds, notifications, clearNotification } = useSidebarSessionStatus(sessions);
  const remoteScheduleIndex = useRemoteScheduleIndex();
  const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
  const remoteWaitingRows = useRemoteSidebarWaitingRows();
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
  const automationGroupingIndex = useMemo(
    () =>
      remoteScheduleIndex.size === 0
        ? scheduleSessionIndex
        : new Map([...remoteScheduleIndex, ...scheduleSessionIndex]),
    [scheduleSessionIndex, remoteScheduleIndex],
  );
  const sidebarNotifications = useMemo(() => {
    const withOrcaLeads = mergeOrcaLeadNotifications(notifications, orcaLeadWorkerAttention);
    if (unreadScheduleSessionIds.size === 0 && !unreadPluginPageIds.length) return withOrcaLeads;
    return new Set([...withOrcaLeads, ...unreadScheduleSessionIds, ...unreadPluginPageIds]);
  }, [notifications, orcaLeadWorkerAttention, unreadScheduleSessionIds, unreadPluginPageIds]);
  const remoteActivityRevision = useRemoteSessionActivityRevision('phase');

  const markAutomationSessionRunsRead = useStableCallback(
    (sessionId: string, deviceId?: string | null) => {
      const info = deviceId
        ? remoteProjectsStore.getSessionScheduleInfo(sessionId, deviceId)
        : scheduleSessionIndex.get(sessionId);
      const successUnreadRunIds = info ? unreadSuccessScheduleRunIds(info) : [];
      if (successUnreadRunIds.length === 0) return;
      void markScheduleRunsReadAndSync(successUnreadRunIds, deviceId || undefined);
    },
  );
  const { mode: taskListMode } = useTaskListMode();
  const runningStateSessions = useMemo(
    () => taskListMode === 'inbox'
      ? allSessionsForAttention.filter((session) =>
          session.status === 'active' || (session.status === 'archived' && session.pinnedAt != null))
      : sessions,
    [taskListMode, allSessionsForAttention, sessions],
  );
  const { displayRunningSessionIds } = useSessionDisplayRunningState(
    runningStateSessions,
    runningSessionIds,
  );
  const collapsedAttentionToneFor = (targetSessions: readonly Session[]) =>
    resolveCollapsedProjectAttentionTone({
      sessions: targetSessions,
      runningSessionIds: displayRunningSessionIds,
      notifications: sidebarNotifications,
      attentionKinds,
      urgentSessionIds: urgentSet,
      remoteUnreadScheduleRows,
      remotePhaseOf: (sessionId, deviceId) =>
        getRemoteSessionActivity(sessionId, deviceId)?.phase,
    });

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

  const remoteProjectSessionsRaw = useRemoteProjectSessions();
  const remoteProjectSessions = useMemo(
    () => CINDY_MAKE_ENABLED
      ? remoteProjectSessionsRaw
      : remoteProjectSessionsRaw.filter((session) => !isCindyMakeSource(session.source)),
    [remoteProjectSessionsRaw],
  );
  const remoteRecentWorkdirs = useRemoteRecentWorkdirs();
  const persistentRemoteProjects = usePersistentRemoteProjects();
  const selectedMachineId = useEffectiveSelectedMachineId();
  const visiblePersistentRemoteProjects = useMemo(
    () => selectedMachineId === MACHINE_ALL ? persistentRemoteProjects
      : persistentRemoteProjects.filter(project => selectedMachineId.includes(project.deviceLinkDeviceId)),
    [persistentRemoteProjects, selectedMachineId],
  );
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
  const switcherDevices = useSwitcherDevices();
  const switcherRemoteDeviceIds = useMemo(
    () => switcherDevices.map((device) => device.deviceId),
    [switcherDevices],
  );
  const { orders: remoteHostProjectOrders } = useRemoteHostProjectOrders(selectedMachineId);
  const remoteHostPinnedOrders = useRemoteHostPinnedOrders(
    selectedMachineId,
    switcherRemoteDeviceIds,
  );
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
        (s) => isTaskListSession(s) && matchesSidebarSessionStatus(s, filter.status, effectiveIncludeArchived),
      ),
    [sessions, remoteProjectSessions, selectedMachineId, filter.status, effectiveIncludeArchived],
  );
  const sidebarSessions = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        scopedSidebarSessions,
        hiddenProjectKeys,
        projectKeyScope,
      ),
    [scopedSidebarSessions, hiddenProjectKeys, projectKeyScope],
  );

  const taskCreatorIndex = useTaskCreatorIndexWithGroupTasks(projectAliasMembers);
  const { hideAutomations, hideIm, hideTaskCreated, hideGroupChat, creators, lastActivity } = filter;
  const inboxFilter = filter.inbox;
  const tasksHideAttentionSignals = useTaskCreatedHideAttentionSignals(hideTaskCreated);
  const inboxHideAttentionSignals = useTaskCreatedHideAttentionSignals(inboxFilter.hideTaskCreated);
  const activityFilteredSessions = useMemo(() => {
    const tasks = filterSidebarTasks(
      sidebarSessions,
      { hideAutomations, hideIm, hideTaskCreated, hideGroupChat, creators, lastActivity },
      taskCreatorIndex,
      undefined,
      tasksHideAttentionSignals,
    );
    return filter.pluginSources === 'all' || filter.pluginSources === undefined
      ? tasks
      : tasks.filter((session) => matchesPluginSessionSource(session, filter.pluginSources));
  }, [sidebarSessions, hideAutomations, hideIm, hideTaskCreated, hideGroupChat, creators, lastActivity, taskCreatorIndex, filter.pluginSources, tasksHideAttentionSignals]);
  const deviceView = useSidebarDeviceView();
  const deviceLampSessions = useMemo(() => {
    if (deviceView !== 'devices' || taskListMode === 'inbox') return EMPTY_DEVICE_LAMP_SESSIONS;
    if (selectedMachineId === MACHINE_ALL) return activityFilteredSessions;
    const scoped = selectVisibleSessions(sessions, remoteProjectSessions, MACHINE_ALL)
      .filter(session => !session.deviceLinkDeviceId || !isSharedTaskPeer(session.deviceLinkDeviceId))
      .filter(session => isTaskListSession(session)
        && matchesSidebarSessionStatus(session, filter.status, effectiveIncludeArchived));
    const tasks = filterSidebarTasks(
      sidebarSessionsWithHiddenProjectsAsDialogues(scoped, hiddenProjectKeys, projectKeyScope),
      { hideAutomations, hideIm, hideTaskCreated, hideGroupChat, creators, lastActivity },
      taskCreatorIndex,
      undefined,
      tasksHideAttentionSignals,
    );
    return filter.pluginSources === 'all' || filter.pluginSources === undefined ? tasks
      : tasks.filter(session => matchesPluginSessionSource(session, filter.pluginSources));
  }, [deviceView, taskListMode, selectedMachineId, activityFilteredSessions, sessions, remoteProjectSessions,
    filter.status, effectiveIncludeArchived, hiddenProjectKeys, projectKeyScope, hideAutomations,
    hideIm, hideTaskCreated, hideGroupChat, creators, lastActivity, taskCreatorIndex, filter.pluginSources, tasksHideAttentionSignals]);
  const statusIndependentSidebarSessions = useMemo(
    () => scopeInboxSessionsForSelection(
      allSessionsForAttention, remoteProjectSessions, selectedMachineId, hiddenProjectKeys, projectKeyScope,
    ),
    [allSessionsForAttention, remoteProjectSessions, selectedMachineId, hiddenProjectKeys, projectKeyScope],
  );
  const inboxSourceSessions = useMemo(
    () => filterInboxSessionsForSidebar(
      statusIndependentSidebarSessions, inboxFilter, taskCreatorIndex, filter.pluginSources, inboxHideAttentionSignals,
    ),
    [statusIndependentSidebarSessions, inboxFilter, taskCreatorIndex, filter.pluginSources, inboxHideAttentionSignals],
  );
  const isInboxTeammateTask = isTeammateOwnInboxTask;
  const inboxGroups = useProjectGroups(inboxSourceSessions, projectAliases.aliases, true,
    undefined, localPlatform, undefined, projectAliasMembers);

  const activityFilteredPersistentLocalProjects = useMemo(
    () =>
      filterPersistentLocalProjectsByLastActivity(
        !Array.isArray(filter.creators) ? visiblePersistentLocalProjects : [],
        cutoffForLastActivity(filter.lastActivity),
      ),
    [filter.lastActivity, filter.creators, visiblePersistentLocalProjects],
  );
  const hideEmptyProjectRows = Boolean(filter.hideEmptyProjects) && canHideEmptyProjects(filter, taskListMode);
  const includeEmptyLocalProjects = !hideEmptyProjectRows;
  const includeEmptyRemoteProjects =
    !hideEmptyProjectRows && !Array.isArray(filter.creators) && cutoffForLastActivity(filter.lastActivity) === null;

  const pinnedSourceSessions = taskListMode === 'inbox' ? statusIndependentSidebarSessions : sidebarSessions;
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
    visiblePersistentRemoteProjects,
  );
  const allProjectGroups = useProjectGroups(
    pinnedSourceSessions,
    projectAliases.aliases,
    true,
    visiblePersistentLocalProjects,
    localPlatform,
    undefined,
    projectAliasMembers,
    visiblePersistentRemoteProjects,
  );
  const canReuseAllGroups = activityFilteredSessions === sidebarSessions &&
    activityFilteredPersistentLocalProjects === visiblePersistentLocalProjects &&
    (includeEmptyLocalProjects || activityFilteredPersistentLocalProjects.length === 0) &&
    (includeEmptyRemoteProjects || visiblePersistentRemoteProjects.length === 0);
  const groups = useProjectGroups(
    activityFilteredSessions,
    projectAliases.aliases,
    false,
    activityFilteredPersistentLocalProjects,
    localPlatform,
    canReuseAllGroups ? allGroups : undefined,
    projectAliasMembers,
    visiblePersistentRemoteProjects,
    includeEmptyRemoteProjects,
    includeEmptyLocalProjects,
  );
  const inboxProjectSessions = useMemo(
    () =>
      hideEmptyProjectRows && taskListMode === 'inbox'
        ? inboxSourceSessions.filter(
            (session) =>
              isTaskListSession(session) &&
              (session.pinnedAt != null || session.status === 'active'),
          )
        : null,
    [hideEmptyProjectRows, inboxSourceSessions, taskListMode],
  );
  const reusableProjectGroups = canReuseAllGroups ? allProjectGroups : undefined;
  const groupsWithPinnedProjects = useProjectGroups(
    inboxProjectSessions ?? activityFilteredSessions,
    projectAliases.aliases,
    true,
    activityFilteredPersistentLocalProjects,
    localPlatform,
    inboxProjectSessions ? undefined : reusableProjectGroups,
    projectAliasMembers,
    visiblePersistentRemoteProjects,
    includeEmptyRemoteProjects,
    includeEmptyLocalProjects,
  );
  const activeWorkingDirs = useMemo(
    () => allProjectGroups.projects.map((p) => p.projectKey),
    [allProjectGroups.projects],
  );
  const collapse = useCollapsedProjects(
    activeWorkingDirs,
    sidebarSettingsSnapshot.dataOwnerId,
    projectKeyScope,
  );

  const unfilteredProjectSessions = useMemo(
    () => taskListMode === 'inbox'
      ? projectAliasMembers.filter(s => isTaskListSession(s) && s.status !== 'deleted')
      : [...sessions, ...remoteProjectSessions].filter(
          (s) => isTaskListSession(s) && matchesSidebarSessionStatus(s, filter.status, effectiveIncludeArchived),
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
    persistentRemoteProjects,
  );
  const visibleProjectUniverse = useMemo(
    () => visibleSidebarProjects(projectUniverse.projects, hiddenProjectKeys, projectKeyScope),
    [projectUniverse.projects, hiddenProjectKeys, projectKeyScope],
  );

  const { search, openSignal } = useConversationSearchContext();
  const teammateMatches = useTeammateSearchMatches(search.pinnedOnly ? '' : search.trimmed, search.lockedSessionGroupName);
  const gcProjectKeys = useMemo(
    () => projectUniverse.projects.map((p) => p.projectKey),
    [projectUniverse.projects],
  );

  const sidebarScrollRef = useRef<HTMLDivElement>(null);

  useEffect(
    () =>
      onPatch((id, patch) => {
        if (!patch.workingDir) return;
        const dir = normalizeWorkingDir(patch.workingDir);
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

  useSidebarFilterGc(taskListMode, gcProjectKeys, filter.gc, remoteRecentWorkdirs);

  const teammatesElsewhere = useCompanionCloud().demotedBotIds;
  const visibleProjects = useMemo(() => {
    const notHidden = visibleSidebarProjects(
      withoutTeammateProjectsElsewhere(groupsWithPinnedProjects.projects, teammatesElsewhere),
      hiddenProjectKeys,
      projectKeyScope,
    );
    if (filter.projectsAsSet === null) return notHidden;
    const allowed = filter.projectsAsSet;
    return notHidden.filter((project) =>
      isTeammateProjectPath(project.workingDir)
      || projectFilterIncludes(allowed, project.projectKey, projectKeyScope),
    );
  }, [groupsWithPinnedProjects.projects, hiddenProjectKeys, filter.projectsAsSet, projectKeyScope, teammatesElsewhere]);

  const vendorPredicate = useMemo(
    () => createSidebarVendorPredicate(filter.vendor),
    [filter.vendor],
  );

  const effectivePinnedOrder = useMemo(() => {
    const selectedRemoteIds =
      selectedMachineId === MACHINE_ALL
        ? switcherRemoteDeviceIds
        : selectedMachineId.filter((id) => id !== MACHINE_LOCAL);
    const includeLocalEntries =
      selectedMachineId === MACHINE_ALL || selectedMachineId.includes(MACHINE_LOCAL);
    const remoteOrdersByDevice = new Map<string, readonly string[]>();
    const reachableRemoteDeviceIds: string[] = [];
    for (const deviceId of selectedRemoteIds) {
      const snapshot = remoteHostPinnedOrders.orders.get(deviceId);
      const remapped = controllerPinnedOrderForDevice(deviceId, snapshot);
      if (remapped === null) continue;
      reachableRemoteDeviceIds.push(deviceId);
      remoteOrdersByDevice.set(deviceId, remapped);
    }
    if (reachableRemoteDeviceIds.length === 0) return filter.manualPinnedOrder;
    return mergeMultiHostPinnedOrders({
      localOrder: filter.manualPinnedOrder,
      remoteOrdersByDevice,
      reachableRemoteDeviceIds,
      includeLocalEntries,
      selectedRemoteDeviceIds: selectedRemoteIds,
    });
  }, [
    selectedMachineId,
    switcherRemoteDeviceIds,
    remoteHostPinnedOrders.orders,
    filter.manualPinnedOrder,
  ]);

  const pinnedProjectKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entryId of effectivePinnedOrder) {
      const projectKey = projectKeyFromPinnedEntryId(entryId);
      if (projectKey) keys.add(projectKey);
    }
    return keys;
  }, [effectivePinnedOrder]);
  const pinnedProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(pinnedProjectKeys, projectKeyScope),
    [pinnedProjectKeys, projectKeyScope],
  );

  const hiddenProjectComparisonKeys = useMemo(
    () => buildProjectKeyComparisonSet(hiddenProjectKeys, projectKeyScope),
    [hiddenProjectKeys, projectKeyScope],
  );

  const visiblePinnedSessions = useMemo(() => {
    return allGroups.pinned;
  }, [allGroups.pinned]);

  const visiblePinnedProjects = useMemo(() => {
    return allProjectGroups.projects.flatMap((project) => {
      if (
        projectKeyComparisonSetHas(hiddenProjectComparisonKeys, project.projectKey, projectKeyScope)
      ) {
        return [];
      }
      if (
        !projectKeyComparisonSetHas(pinnedProjectComparisonKeys, project.projectKey, projectKeyScope)
      )
        return [];

      const row = pinnedProjectRow(project, taskListMode, hideEmptyProjectRows);
      return row ? [row] : [];
    });
  }, [
    allProjectGroups.projects,
    hiddenProjectComparisonKeys,
    projectKeyScope,
    pinnedProjectComparisonKeys,
    taskListMode,
    hideEmptyProjectRows,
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

    const order = effectivePinnedOrder;
    if (order.length === 0) return entries;
    const rank = buildPinnedSidebarRank(order, projectKeyScope);
    return entries.sort((a, b) => {
      const ra =
        rank.get(pinnedSidebarEntryComparisonKey(a.id, projectKeyScope)) ?? Number.MAX_SAFE_INTEGER;
      const rb =
        rank.get(pinnedSidebarEntryComparisonKey(b.id, projectKeyScope)) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }, [visiblePinnedSessions, visiblePinnedProjects, effectivePinnedOrder, projectKeyScope]);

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

  const visibleDialogues = useMemo(() => {
    const sessions = vendorPredicate ? groups.dialogues.filter(vendorPredicate) : groups.dialogues;
    if (filter.projectsAsSet === null) return sessions;
    return filter.projectsAsSet.has(DIALOGUE_FILTER_KEY) ? sessions : [];
  }, [groups.dialogues, vendorPredicate, filter.projectsAsSet]);
  const dialogueActionSessions = allProjectGroups.dialogues;
  const dialogueFilterCount = taskListMode === 'inbox' ? dialogueActionSessions.length : allGroups.dialogues.length;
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

  const [dialogueSortBy, setDialogueSortBy] = useState<DialogueSortBy>('recency');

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

  const trackRunningRecency =
    filter.sortBy !== 'created' ||
    (dialogueSortBy === 'recency' && visibleDialogues.length > 0);
  const runningActivityAtByRow = useSidebarRunningActivity(trackRunningRecency);

  const remoteWorkerLinks = useRemoteActiveWorkerLinks();
  const projectPriorityProjection = useMemo(() => {
    const waiting = new Set<string>(urgentSet);
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
    }
    const base = {
      runningSessionIds: displayRunningSessionIds,
      runningActivityAtByRow,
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
    runningActivityAtByRow,
    remoteActivityRevision,
    remoteWorkerLinks,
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
  const railDialogues = useMemo(
    () =>
      visibleDialogues
        .slice()
        .sort((a, b) =>
          compareDialogueSessions(
            a,
            b,
            dialogueSortBy,
            dialogueSortBy === 'recency' ? projectPriorityContext : undefined,
          ),
        ),
    [visibleDialogues, dialogueSortBy, projectPriorityContext],
  );
  const railUnclassified = useMemo(
    () =>
      filter.projects === 'all' && visibleUnclassified.length > 0
        ? sortSessionsForMainList(visibleUnclassified, filter.sortBy, projectPriorityContext)
        : EMPTY_SESSION_LIST,
    [filter.projects, filter.sortBy, visibleUnclassified, projectPriorityContext],
  );
  const pinnedSortContext =
    filter.sortBy === 'priority' ||
    (filter.sortBy === 'recency' && (projectPriorityContext.runningActivityAtByRow?.size ?? 0) > 0)
      ? projectPriorityContext
      : undefined;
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
        !projectKeyComparisonSetHas(pinnedProjectComparisonKeys, project.projectKey, projectKeyScope),
    );
    const projects = filterSidebarProjectNodes(unpinnedProjects, {
      vendorPredicate,
      hideEmptyProjects: hideEmptyProjectRows,
    });
    return sortProjectsForSidebar(
      projects,
      hostProjectSort.sortBy,
      hostProjectSort.order,
      hostProjectSort.projectOrder,
      projectKeyScope,
      projectPriorityContext,
    );
  }, [
    visibleProjects,
    pinnedProjectComparisonKeys,
    projectKeyScope,
    vendorPredicate,
    hideEmptyProjectRows,
    hostProjectSort,
    projectPriorityContext,
  ]);

  const focusableProjects = useMemo(
    () =>
      mergeSidebarFocusProjects(
        visibleProjectsWithVendor,
        visiblePinnedProjects.map(({ project }) => project),
        projectKeyScope,
      ),
    [visibleProjectsWithVendor, visiblePinnedProjects, projectKeyScope],
  );
  useSidebarProjectFocus({
    projects: focusableProjects,
    projectKeyScope,
    expand: collapse.expand,
    sidebarScrollRef,
    selectedMachineId,
    isLoadingSessions: sessionsHook.isLoading,
    isLoadingSidebarSessions,
  });

  const inboxProjectComparisonKeys = useMemo(
    () => inboxFilter.projectsAsSet === null ? null : buildProjectKeyComparisonSet(
      [...inboxFilter.projectsAsSet].filter(key => key !== DIALOGUE_FILTER_KEY), projectKeyScope),
    [inboxFilter.projectsAsSet, projectKeyScope],
  );
  const inboxSessions = useMemo(
    () => selectInboxRowsFromGroups(
      inboxGroups, teammatesElsewhere, hiddenProjectKeys, projectKeyScope, inboxFilter, inboxProjectComparisonKeys,
    ),
    [inboxGroups, teammatesElsewhere, hiddenProjectKeys, projectKeyScope, inboxFilter, inboxProjectComparisonKeys],
  );
  const inboxLampsShown = taskListMode === 'inbox' && deviceView === 'devices';
  const lampsNeedOtherDevices = inboxLampsShown && selectedMachineId !== MACHINE_ALL;
  const lampScopeSessions = useMemo(
    () => lampsNeedOtherDevices
      ? scopeInboxSessionsForSelection(
          allSessionsForAttention, remoteProjectSessions, MACHINE_ALL, hiddenProjectKeys, projectKeyScope,
        )
      : statusIndependentSidebarSessions,
    [
      lampsNeedOtherDevices, allSessionsForAttention, remoteProjectSessions,
      hiddenProjectKeys, projectKeyScope, statusIndependentSidebarSessions,
    ],
  );
  const lampSourceSessions = useMemo(
    () => lampsNeedOtherDevices
      ? filterInboxSessionsForSidebar(
          lampScopeSessions, inboxFilter, taskCreatorIndex, filter.pluginSources, inboxHideAttentionSignals,
        )
      : inboxSourceSessions,
    [
      lampsNeedOtherDevices, lampScopeSessions, inboxFilter, taskCreatorIndex,
      filter.pluginSources, inboxHideAttentionSignals, inboxSourceSessions,
    ],
  );
  const lampInboxGroups = useProjectGroups(lampSourceSessions, projectAliases.aliases, true,
    undefined, localPlatform, lampsNeedOtherDevices ? undefined : inboxGroups, projectAliasMembers);
  const lampPinnedGroups = useProjectGroups(lampScopeSessions, projectAliases.aliases, true,
    undefined, localPlatform,
    lampsNeedOtherDevices && pinnedProjectComparisonKeys.size > 0 ? undefined : allProjectGroups,
    projectAliasMembers);
  const inboxDeviceLampSessions = useMemo(() => inboxLampsShown ? [
    ...(lampsNeedOtherDevices
      ? selectInboxRowsFromGroups(
          lampInboxGroups, teammatesElsewhere, hiddenProjectKeys, projectKeyScope, inboxFilter, inboxProjectComparisonKeys,
        )
      : inboxSessions
    ).filter(session => session.status !== 'archived'),
    ...lampScopeSessions.filter(session => session.pinnedAt != null),
    ...visibleSidebarProjects(lampPinnedGroups.projects, hiddenProjectKeys, projectKeyScope)
      .filter(project => projectKeyComparisonSetHas(pinnedProjectComparisonKeys, project.projectKey, projectKeyScope))
      .flatMap(project => pinnedProjectDisplaySessions(project.sessions, 'inbox')),
  ] : EMPTY_DEVICE_LAMP_SESSIONS, [
    inboxLampsShown, lampsNeedOtherDevices, inboxSessions, lampInboxGroups,
    teammatesElsewhere, hiddenProjectKeys, projectKeyScope, inboxFilter, inboxProjectComparisonKeys,
    lampScopeSessions, lampPinnedGroups, pinnedProjectComparisonKeys,
  ]);
  const deviceLamps = useMemo(
    () => aggregateDeviceLamps(taskListMode === 'inbox' ? inboxDeviceLampSessions : deviceLampSessions, {
      runningSessionIds: displayRunningSessionIds,
      notifications: sidebarNotifications,
      attentionKinds,
      urgentSessionIds: urgentSet,
    }),
    [taskListMode, inboxDeviceLampSessions, deviceLampSessions, displayRunningSessionIds, sidebarNotifications, attentionKinds, urgentSet, remoteActivityRevision],
  );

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
    inboxSessions, inboxPriorityContext, isInboxTeammateTask, useInboxAutoRuns(),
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

  const visibleRailProjectsWithVendor = useMemo(() => {
    const projects = filterSidebarProjectNodes(visibleProjects, {
      vendorPredicate,
      hideEmptyProjects: hideEmptyProjectRows,
    });
    return sortProjectsForSidebar(
      projects,
      hostProjectSort.sortBy,
      hostProjectSort.order,
      hostProjectSort.projectOrder,
      projectKeyScope,
      projectPriorityContext,
    );
  }, [
    visibleProjects,
    vendorPredicate,
    hideEmptyProjectRows,
    hostProjectSort,
    projectKeyScope,
    projectPriorityContext,
  ]);

  const handlePinnedReorder = useStableCallback((visibleNewOrder: string[]) => {
      const pinnedSessionIds = pinnedSessionIdsInDisplayOrder([
        ...sessions,
        ...remoteProjectSessions,
      ]);
      const fullActivePinnedIds = activePinnedSidebarEntryIds(
        effectivePinnedOrder,
        pinnedSessionIds,
        projectKeyScope,
      );
      const comparisonKey = (entryId: string) =>
        pinnedSidebarEntryComparisonKey(entryId, projectKeyScope);
      const { baseOrder, order } = buildManualPinnedReorder(
        effectivePinnedOrder,
        fullActivePinnedIds,
        visibleNewOrder,
        comparisonKey,
      );
      const localActive = activePinnedSidebarEntryIds(filter.manualPinnedOrder, pinnedSessionIds, projectKeyScope);
      const localKeys = new Set(localActive.map(comparisonKey));
      const localReorder = buildManualPinnedReorder(
        filter.manualPinnedOrder,
        localActive,
        visibleNewOrder.filter(id => localKeys.has(comparisonKey(id))),
        comparisonKey,
      );
      void filter.setManualPinnedOrder(localReorder.order, localActive, localReorder.baseOrder).catch((err) => {
        log.warn('failed to persist pinned order', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
      });
      const remoteSessionIdsByDevice = new Map<string, Set<string>>();
      for (const session of remoteProjectSessions) {
        if (!session.deviceLinkDeviceId) continue;
        let set = remoteSessionIdsByDevice.get(session.deviceLinkDeviceId);
        if (!set) {
          set = new Set();
          remoteSessionIdsByDevice.set(session.deviceLinkDeviceId, set);
        }
        set.add(session.id);
      }
      for (const [deviceId, snapshot] of remoteHostPinnedOrders.orders) {
        if (!isHostPinnedOrderReachable(snapshot) || !snapshot.ownerStamp) continue;
        const ownedSessionIds = remoteSessionIdsByDevice.get(deviceId) ?? new Set<string>();
        const hostBase = persistedPinnedOrderBase(remapControllerPinnedOrderToHost(deviceId, baseOrder, {
          ownedSessionIds,
          knownHostEntries: snapshot.pinnedOrder,
        }), snapshot.pinnedOrder);
        const hostNext = remapControllerPinnedOrderToHost(deviceId, order, {
          ownedSessionIds,
          knownHostEntries: snapshot.pinnedOrder,
        });
        if (
          hostNext.length === 0 ||
          (hostBase.length === hostNext.length &&
            hostBase.every((entry, index) => entry === hostNext[index]))
        ) {
          continue;
        }
        void remoteHostPinnedOrders.apply(deviceId, {
          kind: 'reorder',
          baseOrder: hostBase,
          order: hostNext,
        });
      }
    });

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
  const selectionAnchorSessionIdRef = useRef<string | null>(null);
  const setSelectionAnchorSessionId = useStableCallback(
    (next: string | null | ((prev: string | null) => string | null)) => {
      selectionAnchorSessionIdRef.current =
        typeof next === 'function' ? next(selectionAnchorSessionIdRef.current) : next;
    },
  );
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const viewedSessionDeviceIdRef = useRef(viewedSessionDeviceId);
  viewedSessionDeviceIdRef.current = viewedSessionDeviceId;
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
  const viewedSessionIdRef = useRef(viewedSessionId);
  viewedSessionIdRef.current = viewedSessionId;
  const selectedSessionIdsRef = useRef(selectedSessionIds);
  selectedSessionIdsRef.current = selectedSessionIds;
  const [bulkActionPending, setBulkActionPending] = useState<BulkSessionAction | null>(null);
  const [organizeMenuPos, setOrganizeMenuPos] = useState<{ x: number; y: number } | null>(null);
  const handleSidebarBlankContextMenu = useStableCallback((event: React.MouseEvent<HTMLElement>) => {
    if (shouldIgnoreSidebarBlankContextMenu(event)) return;
    event.preventDefault();
    setOrganizeMenuPos({ x: event.clientX, y: event.clientY });
  });
  const [topFade, setTopFade] = useState(false);
  const searchActive = Boolean(search.trimmed);
  const sessionLocation = useMemo(
    () => taskListMode === 'tasks' && !searchActive
      ? findSidebarSessionLocation(activeSessionId, viewedSessionDeviceId, {
          pinned: sortedPinnedEntries,
          projects: visibleProjectsWithVendor,
          dialogues: visibleDialogues,
          unclassified: railUnclassified,
        })
      : null,
    [
      taskListMode, searchActive, activeSessionId, viewedSessionDeviceId, sortedPinnedEntries,
      visibleProjectsWithVendor, visibleDialogues, railUnclassified,
    ],
  );
  const { locating, onLocateSession } = useSidebarSessionLocator(
    sessionLocation, sidebarScrollRef, collapse.expand,
  );
  const searchActiveRef = useRef(searchActive);
  searchActiveRef.current = searchActive;
  const sidebarScrollAnchor = useSidebarScrollAnchor(sidebarScrollRef, { disabled: searchActive });
  const lastListScrollTopRef = useRef(0);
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
  const sessionsById = useMemo(
    () => new Map([...allSessionsForAttention, ...sessions, ...remoteProjectSessions].map((session) => [session.id, session])),
    [allSessionsForAttention, sessions, remoteProjectSessions],
  );
  const sessionsByIdRef = useRef(sessionsById);
  sessionsByIdRef.current = sessionsById;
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

  const openSessionInNewWindowFromSidebar = useStableCallback(
    (id: string, target?: Session) => {
      if (target && (isRemoteSessionWriteBlocked(target) || isUnlandedCreationPreview(target))) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      void openTargetInNewWindow(id, target?.deviceLinkDeviceId ?? undefined);
    },
  );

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
      const target = modifiers?.session ?? sessionsByIdRef.current.get(id);
      const targetDeviceId = target?.deviceLinkDeviceId ?? undefined;
      if (action.kind === 'open-new-window') {
        openSessionInNewWindowFromSidebar(id, target);
        return;
      }
      if (action.clearSelection) {
        setSelectedSessionIds(new Set());
      }
      setSelectionAnchorSessionId(action.anchorId);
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
      if (target && target.source !== 'plugin-page') {
        releaseManualUnreadHold(id, targetDeviceId);
        clearNotification(id, targetDeviceId);
        markAutomationSessionRunsRead(id, targetDeviceId);
        if (targetDeviceId) {
          clearSystemSessionAttention(id, 'passive', targetDeviceId);
        } else {
          clearSystemSessionAttention(id, 'passive', undefined, { dismissReadCompletions: true });
        }
      }
      if (target?.orcaRole === 'lead') {
        const worker = pendingOrcaWorkerQuestion(id);
        if (worker) {
          makerChatStore.setAskUserViewerState(worker.chatSessionId, 'expanded');
          const search = targetDeviceId ? new URLSearchParams({ device: targetDeviceId }).toString() : '';
          navigate(orcaWorkerSessionRoute(id, worker.workerSessionId, search));
          return;
        }
        if (makerChatStore.getRunningSnapshot().get(id)?.hasPendingAskUser) {
          makerChatStore.setAskUserViewerState(id, 'expanded');
        }
      }
      if (id === activeSessionIdRef.current && targetDeviceId === viewedSessionDeviceIdRef.current) {
        return;
      }
      if (import.meta.env.DEV) perfLog.debug(`sidebar:click sid=${id}`);
      if (targetDeviceId) {
        remoteProjectsStore.pinSessionOrigin(targetDeviceId, id);
      }
      const route = await resolveSessionRoute(
        id,
        target,
        targetDeviceId ? { remote: true } : undefined,
      );
      const nextRoute =
        targetDeviceId && route.startsWith('/cc-agent/') && !/[?&]device=/.test(route)
          ? `${route}${route.includes('?') ? '&' : '?'}device=${encodeURIComponent(targetDeviceId)}`
          : route;
      navigate(nextRoute);
    },
  );

  const sessionSwitchEnabled = !isSecondaryWindow() && !search.trimmed;
  const handleSwitchSessionSlot = useStableCallback((slotIndex: number) => {
      const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
      const id = visibleIds[slotIndex];
      if (!id) return false;
      void handleSessionClick(id);
      return true;
    });
  const onNewMakerMatchRef = useRef(onNewMakerMatch);
  onNewMakerMatchRef.current = onNewMakerMatch;
  useEffect(() => {
    if (!sessionSwitchEnabled) return;
    return onRequestSessionSwitch((direction) => {
      const visibleIds = getVisibleSidebarSessionIds(sidebarScrollRef.current);
      const activeId = onNewMakerMatchRef.current ? null : (activeSessionIdRef.current ?? null);
      const target = pickAdjacentSessionId(visibleIds, activeId, direction);
      if (!target) return;
      if (target.kind === 'new-task') {
        navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(location.pathname) });
        return;
      }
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

  const handleCreateInProject = useStableCallback((project: ProjectNode) => {
      if (isDeviceLinkWriteBlocked(project)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      handleClearSelection();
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
      navigate('/cc-agent/new', {
        state: makeProjectNewMakerRouteState({
          deviceId: project.deviceLinkDeviceId ?? null,
          deviceName: project.deviceLinkDeviceName ?? null,
          remoteHostId: project.deviceLinkDeviceId ? null : project.remoteHostId,
          workingDir: project.workingDir,
        }),
      });
    });

  const [creatingProject, setCreatingProject] = useState<{
    target: DialogueDeviceTarget | null;
  } | null>(null);
  const handleCreateProject = useStableCallback((target: DialogueDeviceTarget | null) =>
    setCreatingProject({ target }),
  );

  useEffect(() => {
    const stopImports = startProjectImportsSubscription();
    const stopCompletion = subscribeProjectImportCompletion((event) => {
      filter.ensureProjectIncluded(
        event.deviceId
          ? deviceLinkProjectKey(event.deviceId, event.createdDirectory)
          : `local:${event.createdDirectory}`,
      );
      toast.success(t('projectSettings.importCompletedToast', { name: event.job.name }));
    });
    return () => {
      stopImports();
      stopCompletion();
    };
  }, [filter, t]);

  const onlineRemoteDeviceIds = useMemo(
    () =>
      switcherDevices
        .filter((device) => device.online)
        .map((device) => device.deviceId)
        .sort(),
    [switcherDevices],
  );
  const onlineRemoteImportKey = onlineRemoteDeviceIds.join(',');
  const remoteAliasSnapshots = useSyncExternalStore(
    remoteProjectAliases.subscribe,
    remoteProjectAliases.getSnapshot,
  );
  const readyRemoteImportKey = useMemo(
    () =>
      onlineRemoteDeviceIds
        .filter(
          (deviceId) =>
            (remoteAliasSnapshots.get(deviceId)?.settingsVersion ?? 0) >=
            HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
        )
        .join(','),
    [onlineRemoteDeviceIds, remoteAliasSnapshots],
  );
  const remoteImportsOwnerKey = `${sidebarSettingsSnapshot.dataOwnerId ?? ''}:${sidebarSettingsSnapshot.ownerGeneration}`;
  const hydratedRemoteImportsRef = useRef<Set<string>>(new Set());
  const hydratedRemoteImportsOwnerRef = useRef(remoteImportsOwnerKey);
  useEffect(() => {
    const onlineIds = new Set(onlineRemoteImportKey ? onlineRemoteImportKey.split(',') : []);
    pruneRemoteDeviceProjectImports(onlineIds);
    for (const deviceId of [...hydratedRemoteImportsRef.current]) {
      if (!onlineIds.has(deviceId)) {
        hydratedRemoteImportsRef.current.delete(deviceId);
      }
    }
  }, [onlineRemoteImportKey]);
  useEffect(() => {
    if (hydratedRemoteImportsOwnerRef.current !== remoteImportsOwnerKey) {
      hydratedRemoteImportsOwnerRef.current = remoteImportsOwnerKey;
      hydratedRemoteImportsRef.current.clear();
    }
    if (!sidebarSettingsSnapshot.dataOwnerId) return;
    const readyIds = new Set(readyRemoteImportKey ? readyRemoteImportKey.split(',') : []);
    for (const deviceId of [...hydratedRemoteImportsRef.current]) {
      if (!readyIds.has(deviceId)) {
        hydratedRemoteImportsRef.current.delete(deviceId);
      }
    }
    for (const deviceId of readyIds) {
      if (hydratedRemoteImportsRef.current.has(deviceId)) continue;
      hydratedRemoteImportsRef.current.add(deviceId);
      const ownerKeyAtStart = remoteImportsOwnerKey;
      void refreshProjectImports(deviceId).then((loaded) => {
        if (!loaded && hydratedRemoteImportsOwnerRef.current === ownerKeyAtStart) {
          hydratedRemoteImportsRef.current.delete(deviceId);
        }
      }).catch(() => {
        if (hydratedRemoteImportsOwnerRef.current === ownerKeyAtStart) {
          hydratedRemoteImportsRef.current.delete(deviceId);
        }
      });
    }
  }, [readyRemoteImportKey, remoteImportsOwnerKey, sidebarSettingsSnapshot.dataOwnerId]);

  const handleCreateDialogue = useStableCallback((deviceTarget?: DialogueDeviceTarget | null) => {
      let target: DialogueDeviceTarget | null;
      if (deviceTarget === undefined) {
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
      const href = projectFilesRoute(project, activeSessionId, candidates, projectKeyScope);
      if (href) navigate(href);
      else toast.warning(t('ccAgent.sidebar.browseEmpty'));
    });

  const handleRename = useStableCallback(
    async (sessionId: string, editedTitle: string, sessionOverride?: Session) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (session?.deviceLinkDeviceId && isUnlandedCreationPreview(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (isRemoteSessionWriteBlocked(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (session?.deviceLinkDeviceId) {
        remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
      }
      const newTitle = session ? toStoredSessionTitle(session, editedTitle) : editedTitle;
      const oldTitle =
        sessionsRef.current.find((s) => s.id === sessionId)?.title ??
        (!session?.deviceLinkDeviceId ? session?.title : undefined);
      patchLocal(sessionId, { title: newTitle });
      try {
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

  const handleTogglePin = useStableCallback(
    async (sessionId: string, currentlyPinned: boolean, sessionOverride?: Session) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (session?.deviceLinkDeviceId && isUnlandedCreationPreview(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (isRemoteSessionWriteBlocked(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return false;
      }
      if (session?.deviceLinkDeviceId) {
        remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
      }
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
      if (!currentlyPinned) {
        void filter.promotePin(sessionId).catch((err) => {
          log.warn('failed to persist pinned session order', err);
          toast.error(t('ccAgent.sidebar.pinFailed'));
        });
      }
      try {
        await sessionService.patchMeta(sessionId, { pinnedAt: newPinnedAt });
        const remoteDeviceId = session?.deviceLinkDeviceId;
        if (
          remoteDeviceId &&
          isHostPinnedOrderReachable(remoteHostPinnedOrders.orders.get(remoteDeviceId))
        ) {
          void remoteHostPinnedOrders.apply(remoteDeviceId, {
            kind: currentlyPinned ? 'remove' : 'promote',
            entryId: sessionId,
          });
        }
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
      const remoteDeviceId = project.deviceLinkDeviceId;
      if (remoteDeviceId) {
        const snapshot = remoteHostPinnedOrders.orders.get(remoteDeviceId);
        if (isHostPinnedOrderReachable(snapshot) && snapshot?.ownerStamp) {
          const hostEntryId = remapControllerPinnedEntryToHost(
            remoteDeviceId,
            entryId,
            snapshot.pinnedOrder,
          );
          if (hostEntryId) {
            const result = await remoteHostPinnedOrders.apply(remoteDeviceId, {
              kind: currentlyPinned ? 'remove' : 'promote',
              entryId: hostEntryId,
            });
            if (result.kind === 'ok') {
              if (currentlyPinned) {
                void filter.removePin(entryId).catch(() => undefined);
              }
              return;
            }
            if (result.kind === 'transient') {
              toast.error(t('ccAgent.sidebar.pinFailed'));
              return;
            }
          }
        }
      }
      try {
        if (currentlyPinned) {
          await filter.removePin(entryId);
        } else {
          await filter.promotePin(entryId);
        }
      } catch (err) {
        log.warn('failed to persist project pin', err);
        const ipcError = extractIpcError(err);
        if (
          ipcError?.code === 'INTERNAL' &&
          ipcError.message === 'failed to persist sidebar settings'
        ) {
          toast.error(t('ccAgent.sidebar.projectPinSaveFailed'));
        } else {
          toast.error(t('ccAgent.sidebar.pinFailed'));
        }
      }
    },
  );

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
      let moveProjectRegistration: MoveProjectFolderPick | null = null;
      if (target.kind === 'browseProject') {
        try {
          const picked = await pickMoveProjectFolder();
          if (!picked) return;
          targetWorkingDir = picked.workingDir;
          moveProjectRegistration = picked;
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
      const registerPickedProject = async () => {
        if (!moveProjectRegistration) return true;
        try {
          return await registerProjectFolderForMove(moveProjectRegistration);
        } catch (err) {
          log.warn('[session move to project] project registration failed', err);
          const feedback = sessionMoveFailureFeedback(target.kind, err);
          if (feedback.level === 'warning') toast.warning(t(feedback.key));
          else toast.error(t(feedback.key));
          return false;
        }
      };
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
        const feedback = sessionMoveFailureFeedback(target.kind, err);
        if (feedback.level === 'warning') toast.warning(t(feedback.key));
        else toast.error(t(feedback.key));
      };

      const members = await taskMoveMembers(session);
      if (isTaskTurnRunning(members)) {
        const name = taskMoveTargetName(t, targetWorkingDir, projectPickerOptions);
        const choice = await askRunningTaskMove(confirmThree, t, name);
        if (!choice) return;
        if (!(await registerPickedProject())) return;
        moveTaskAfterTurn({
          sessionId,
          memberIds: members,
          localTask: session,
          choice,
          name,
          move,
          onFailed: reportFailure,
        });
        return;
      }

      if (!(await registerPickedProject())) return;
      await moveTaskNow(sessionId, null, move).catch(reportFailure);
    },
  );

  const lifecycle = useSessionLifecycleActions({ includeArchived: filter.status });
  const { runSessionAction, archiveBlockedByRunning } = lifecycle;
  const handleInboxArchive = useInboxArchiveAction(lifecycle);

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
      onDeleteSuccess?: () => void,
      advanceInInbox = true,
    ) => {
      const session = sessionOverride ?? sessionsByIdRef.current.get(sessionId);
      if (action !== 'delete' && session?.deviceLinkDeviceId && isUnlandedCreationPreview(session)) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      const offlineDeviceId = session?.deviceLinkDeviceId;
      const statusWriteTarget: sessionService.SessionStatusWriteTarget | undefined = sessionOverride
        ? (offlineDeviceId ? { kind: 'device-link', deviceId: offlineDeviceId } : { kind: 'local' })
        : undefined;
      const canHandleOfflineInbox =
        Boolean(offlineDeviceId) &&
        isRemoteSessionWriteBlocked(session) &&
        !isSharedTaskPeer(offlineDeviceId ?? '');
      if (action === 'unarchive' && session && isHandledCompletedTask(session)) {
        if (await markCompletedTaskHandled(sessionId, session, true)) return 'handled' as const;
        toast.error(t('ccAgent.sidebar.unarchiveFailed'));
        return;
      }
      if (action === 'archive' || action === 'archive-now' || action === 'unarchive') {
        return handleInboxArchive({
          sessionId, action, session, statusWriteTarget,
          activeSessionId: viewedSessionIdRef.current,
          attached: attachedSessionIdsRef.current.has(sessionId),
          beforeArchive: () => closeOwnedSharedTask(sharedTaskId),
        });
      }
      const previewDeletion = action === 'delete' ? capturePreviewDeletion(session) : undefined;
      if (previewDeletion?.kind === 'blocked') {
        toast.error(t('ccAgent.sidebar.deleteFailed'));
        return;
      }
      const discardFailedPreview = previewDeletion?.discard;
      if (
        isRemoteSessionWriteBlocked(session) && !discardFailedPreview &&
        !(action === 'complete' && canHandleOfflineInbox)
      ) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      const inbox = advanceInInbox && action === 'complete' && viewedSessionIdRef.current === sessionId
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
      const isArchiveLike = action === 'complete';
      if (isArchiveLike && archiveBlockedByRunning(sessionId, session?.deviceLinkDeviceId)) return;
      if (isArchiveLike && attachedSessionIdsRef.current.has(sessionId)) {
        toast.warning(t('ccAgent.sidebar.archiveBlocked.attached'));
        return;
      }
      const bindingState = isArchiveLike ? readBindingActionState(sessionId, session) : null;
      const blockedByAttachment = async (): Promise<boolean> => {
        const state = await bindingState;
        if (!state || state === 'unbound') return false;
        toast.warning(t(state === 'attached' ? 'ccAgent.sidebar.archiveBlocked.attached' : 'newChat.takeoverMask.bindingUnavailable'));
        return true;
      };
      if (action === 'complete') {
        const keepActive = await shouldKeepCompletedTaskActive(sessionId, session);
        if (keepActive) {
          if (await blockedByAttachment()) return;
          const read = await markSessionsRead([sessionId], session?.deviceLinkDeviceId ?? undefined, { announce: false });
          if (!read) return;
          if (!(await markCompletedTaskHandled(sessionId, session))) {
            toast.error(t('ccAgent.sidebar.inbox.completeFailed'));
            return;
          }
          advanceInbox();
          return 'marked-read' as const;
        }
      }
      if (isArchiveLike) {
        const archived = await runSessionAction(sessionId, 'archive', {
          activeSessionId: inbox ? null : viewedSessionIdRef.current,
          ...(statusWriteTarget && { statusWriteTarget }),
          prepareArchive: async (isCurrent) => {
            const confirmed = await prepareSessionArchive({
              sessionId,
              session,
              includeSchedules: false,
              bindingBlocked: blockedByAttachment,
              isCurrent,
              confirmArchive: confirmTaskArchive,
            });
            if (!confirmed || !isCurrent()) return false;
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
        const worktreeWarningKey = discardFailedPreview ? null : deleteWorktreeWarningKey(
          await resolveWorktreeRemovalPreflight(sessionId, session?.deviceLinkDeviceId),
        );
        setConfirm({ open: true, sessionId, action, worktreeWarningKey, discardFailedPreview,
          ...(sharedTaskId ? { sharedTaskId } : {}),
          ...(sessionOverride ? { session: sessionOverride } : {}),
          ...(onDeleteSuccess ? { onDeleteSuccess } : {}),
        });
        return;
      }
    },
  );

  const handleInboxAction = useStableCallback(
    (id: string, action: Parameters<typeof handleActionClick>[1], session: Session) =>
      handleActionClick(id, action, undefined, session),
  );

  const inboxCompletionSettlement = useTaskInboxSettlement(activeSessionId);
  const handlePartnerTaskComplete = useStableCallback(async (session: Session) => {
    const viewedId = activeSessionIdRef.current;
    const result = await handleActionClick(session.id, 'complete', undefined, session, undefined, false);
    if (result === 'marked-read') {
      inboxCompletionSettlement.settleMarkedRead(session, viewedId);
    }
    return result;
  });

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
    return registerSessionMenuActions(searchResultTaskMenu);
  }, [handleActionClick, handleMoveSession, handleRename, handleTogglePin, searchResultTaskMenu, searchTaskMenuHandlersRef]);

  const handleConfirm = useStableCallback(async () => {
    const { sessionId, action, sharedTaskId, session: confirmSession, onDeleteSuccess } = confirm;
    const session = confirmSession ?? sessionsById.get(sessionId);
    if (!confirm.discardFailedPreview && capturePreviewDeletion(session)) {
      toast.error(t('ccAgent.sidebar.deleteFailed'));
      setConfirm(CONFIRM_INITIAL);
      return;
    }
    if (!confirm.discardFailedPreview && isRemoteSessionWriteBlocked(session)) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      setConfirm(CONFIRM_INITIAL);
      return;
    }
    if (!confirm.discardFailedPreview && !(await closeOwnedSharedTask(sharedTaskId))) {
      return;
    }
    const activeId = confirm.discardFailedPreview && session?.deviceLinkDeviceId !== viewedSessionDeviceId
      ? undefined : viewedSessionId;
    const deleteRedirectRoute =
      sessionId === activeId
        ? await resolveSessionRemovalRedirect(new Set([sessionId]), sessionId)
        : null;
    const deleted = await runSessionAction(sessionId, action, {
      activeSessionId: activeId,
      ...(confirmSession && { statusWriteTarget: confirmSession.deviceLinkDeviceId
        ? { kind: 'device-link', deviceId: confirmSession.deviceLinkDeviceId } as const
        : { kind: 'local' } as const }),
      deleteRedirectRoute,
      discardFailedPreview: confirm.discardFailedPreview,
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
    if (deleted) onDeleteSuccess?.();
  });

  const handleCancelConfirm = useStableCallback(() => {
    setConfirm(CONFIRM_INITIAL);
  });

  const deleteConfirmDescription =
    t('ccAgent.sidebar.confirmDelete.description') +
    (isOrcaLeadSession(confirm.session ?? sessionsById.get(confirm.sessionId) ?? {})
      ? ' ' + t('ccAgent.sidebar.confirmDelete.collaborationHint')
      : '') +
    (confirm.worktreeWarningKey ? ' ' + t(confirm.worktreeWarningKey) : '');

  const canRedirectAfterDelete = useCanRedirectAfterDelete();
  const handleBulkDelete = useStableCallback(async () => {
    if (bulkActionPending !== null) return;
    const action = beginBulkSessionAction(confirmDialog);
    const candidates = selectedSessions.filter((session) => session.status !== 'deleted');
    const discards = new Map(candidates.map(session => [session, capturePreviewDeletion(session)]));
    const ambiguous = candidates.some(session => {
      const deletion = discards.get(session);
      if (!deletion) return false;
      return deletion.kind === 'blocked' || [allSessionsForAttention, sessions, remoteProjectSessions].some(rows =>
        rows.some(row => row.id === session.id && row.deviceLinkDeviceId !== session.deviceLinkDeviceId));
    });
    if (ambiguous) {
      toast.error(t('ccAgent.sidebar.deleteFailed'));
      return;
    }
    const statusWrites = candidates.filter(session => !discards.get(session));
    if (statusWrites.some(isRemoteSessionWriteBlocked)) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    if (candidates.length === 0) {
      handleClearSelection();
      return;
    }

    const { dirtyCount, gitOperationCount, unverifiedCount } = await summarizeWorktreesForRemoval(statusWrites, 'delete');

    const ok = await action.confirm({
      title: t('ccAgent.sidebar.bulkSelection.confirmDelete.title'),
      description: [
        t('ccAgent.sidebar.bulkSelection.confirmDelete.description', {
          count: candidates.length,
        }),
        candidates.some((session) => session.orcaRole === 'lead')
          ? t('ccAgent.sidebar.confirmDelete.collaborationHint')
          : '',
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
    if (!ok || !action.isCurrent()) return;

    const orderedSessionIdsBeforeDelete = getVisibleSidebarSessionIds(sidebarScrollRef.current);
    setBulkActionPending('delete');
    const failed = new Set<string>();
    const unconfirmed = new Set<string>();
    let localTaskDeleted = false;
    try {
      for (const session of candidates) {
        if (!action.isCurrent()) return;
        const deletion = discards.get(session);
        if (deletion || capturePreviewDeletion(session)) {
          if (deletion?.kind !== 'discard' || !await deletion.discard()) failed.add(session.id);
          continue;
        }
        makerChatStore.closeSessionQuery(session.id);
        try {
          const statusWriteTarget = await sessionService.resolveStatusWriteTarget(session.id);
          if (!action.isCurrent()) return;
          await sessionService.setStatus(session.id, 'deleted', statusWriteTarget, undefined,
            session.sideChatPromoted ? 'task' : undefined);
          if (!action.isCurrent()) return;
          if (statusWriteTarget.kind === 'device-link') {
            remoteProjectsStore.applyPatch(statusWriteTarget.deviceId, session.id, { status: 'deleted' });
          }
          makerChatStore.purgeSession(session.id);
          discardComposerDraft(session.id);
          cleanupSessionLayoutPrefs(session.id);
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

      if (!action.isCurrent()) return;
      const succeededIds = new Set(
        candidates.filter((session) => !failed.has(session.id)).map((session) => session.id),
      );
      if (localTaskDeleted) {
        try {
          await refreshSessions();
        } catch (err) {
          log.error('[bulk session delete] refresh sessions failed', err);
        }
      }

      if (!action.isCurrent()) return;
      if (viewedSessionId && succeededIds.has(viewedSessionId)) {
        const redirectRoute = await resolveSessionRemovalRedirect(
          succeededIds,
          viewedSessionId,
          orderedSessionIdsBeforeDelete,
        );
        if (!action.isCurrent()) return;
        if (canRedirectAfterDelete()) navigate(redirectRoute ?? '/cc-agent');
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

  const handleBulkArchiveClick = useStableCallback(async () => {
    if (selectedSessions.some((session) => isUnlandedCreationPreview(session))) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    await handleBulkArchive();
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

  const [reviewEmptyProjects, setReviewEmptyProjects] = useState(false);
  const removalProjects = useMemo(() => {
    if (!reviewEmptyProjects) return [];
    const { projects } = groupSessions(
      allSessionsForAttention.filter(session => session.status !== 'deleted'),
      {
        projectAliases: projectAliases.aliases,
        includePinnedInProjects: true,
        includeDraftsInProjects: true,
        persistentLocalProjects,
        localPlatform,
      },
    );
    return visibleSidebarProjects(projects, hiddenProjectKeys, projectKeyScope);
  }, [reviewEmptyProjects, allSessionsForAttention, projectAliases.aliases,
    persistentLocalProjects, localPlatform, hiddenProjectKeys, projectKeyScope]);

  const finishProjectRemoval = useStableCallback(async (
    project: ProjectNode, owner: ReturnType<typeof getDataOwnerGeneration>,
  ) => {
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
          finish: () => finishProjectRemoval(project, owner),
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
          navigate={navigate}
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
            const targetDeviceId = creatingProject.target?.deviceId ?? null;
            if (targetDeviceId) {
              evictDeviceGitSafetySettings(targetDeviceId);
              void Promise.all([
                prefetchDeviceCapabilities(targetDeviceId),
                prefetchDeviceProviders(targetDeviceId),
                prefetchDeviceGitSafetySettings(targetDeviceId),
              ]);
            }
            rememberDeviceTaskWorkspace(
              getDataOwnerGeneration().dataOwnerId,
              targetDeviceId,
              {
                remoteHostId: null,
                workingDir: directory,
              },
            );
            navigate('/cc-agent/new', {
              state: makeProjectNewMakerRouteState({
                deviceId: targetDeviceId,
                deviceName: creatingProject.target?.deviceName ?? null,
                workingDir: directory,
              }),
            });
          }}
        />
      )}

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
                  onClick={() => void handleBulkArchiveClick()}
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

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={sidebarScrollRef}
          data-sidebar-scroll-area
          data-sidebar-locating={locating ? '' : undefined}
          className={cn('flex flex-col gap-2 pt-0 pb-4 overflow-y-auto flex-1', locating && '[--motion-base:0ms]')}
          onContextMenu={handleSidebarBlankContextMenu}
          style={
            {
              scrollbarGutter: 'stable',
              overflowAnchor: 'none',
              ...(topFade && !search.trimmed
                ? {
                    maskImage: 'linear-gradient(to bottom, transparent 0, black 24px)',
                    maskPosition: '0 var(--sidebar-scroll-fade-start, 0px)',
                  }
                : null),
            } as React.CSSProperties
          }
        >
          <SidebarScrollAnchorProbe tracker={sidebarScrollAnchor} />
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
                highlightQuery={search.requestQuery}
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
          <div hidden={searchActive} className="flex flex-col gap-2">
            <TeammatesSection railCollapsed={railCollapsed} scrollAnchor={sidebarScrollAnchor} inboxNow={inboxNow} onTaskAction={handleInboxAction} onCompleteTask={handlePartnerTaskComplete} />
            <SharedTasksSection scrollAnchor={sidebarScrollAnchor} activeSessionId={activeSessionId} localSessions={sessions}
              runningSessionIds={displayRunningSessionIds} attachedSessionIds={attachedSessionIds} notifications={sidebarNotifications}
              onAction={handleActionClick} onRename={handleRename} onTogglePin={handleTogglePin}
              onMoveSession={handleMoveSession} projectOptions={projectPickerOptions} onSelect={(id) => {
              const targetDeviceId = sessionsByIdRef.current.get(id)?.deviceLinkDeviceId;
              releaseManualUnreadHold(id, targetDeviceId);
              clearNotification(id, targetDeviceId);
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
              <SidebarSessionLocationContext.Provider value={locating}>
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
                <PinnedSection
                  scrollAnchor={sidebarScrollAnchor}
                  projectKeyScope={projectKeyScope}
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
                <ProjectsSection
                  onLocateSession={onLocateSession}
                  scrollAnchor={sidebarScrollAnchor}
                  inboxSessions={inboxSessions}
                  inboxNow={inboxNow}
                  inboxLocalUrgentSessionIds={inboxLocalUrgentSessionIds}
                  inboxPriorityContext={inboxPriorityContext}
                  onInboxAction={handleInboxAction}
                  inboxCompletionSettlement={inboxCompletionSettlement}
                  isInboxTeammateTask={isInboxTeammateTask}
                  inboxHealthAlerts={inboxEnvironmentHealth.alerts}
                  onInboxHealthAlertAction={inboxEnvironmentHealth.onAction}
                  onDismissInboxHealthAlert={inboxEnvironmentHealth.onDismiss}
                  unclassified={visibleUnclassified}
                  projects={visibleProjectsWithVendor}
                  allProjectSessions={projectAliasMembers}
                  dialogues={visibleDialogues}
                  dialogueActionSessions={dialogueActionSessions}
                  allKnownProjects={visibleProjectUniverse}
                  dialogueCount={dialogueFilterCount}
                  pluginHarnesses={pluginHarnessOptions}
                  allProjectKeysForOrder={gcProjectKeys}
                  remoteProjectCatalogsForOrder={remoteRecentWorkdirs}
                  filter={filter}
                  collapsed={collapse.collapsed}
                  isAllCollapsed={collapse.isAllCollapsed}
                  activeSessionId={activeSessionId}
                  viewedSessionId={viewedSessionId}
                  viewedSessionDeviceId={viewedSessionDeviceId}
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
              </SidebarSessionLocationContext.Provider>
            )}
          </div>
        </div>
      </div>

      <SidebarFilterPopover
        filter={filter}
        allKnownProjects={visibleProjectUniverse}
        dialogueCount={dialogueFilterCount}
        pluginHarnesses={pluginHarnessOptions}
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

      <ConfirmDialog
        open={confirm.open}
        onOpenChange={(open) => {
          if (!open) handleCancelConfirm();
        }}
        title={t('ccAgent.sidebar.confirmDelete.title')}
        description={deleteConfirmDescription}
        confirmText={t('ccAgent.sidebar.confirmDelete.confirm')}
        cancelText={t('ccAgent.sidebar.confirmDelete.cancel')}
        confirmVariant="destructive"
        onConfirm={handleConfirm}
        onCancel={handleCancelConfirm}
      />
      {reviewEmptyProjects && (
        <EmptyProjectsDialog
          projects={removalProjects}
          finish={finishProjectRemoval}
          onClose={() => setReviewEmptyProjects(false)}
        />
      )}
      {settingsProject && (
        <ProjectSettingsDialog
          key={settingsProject.projectKey}
          project={settingsProject}
          isPinned={projectKeyComparisonSetHas(pinnedProjectComparisonKeys, settingsProject.projectKey, projectKeyScope)}
          onTogglePin={handleToggleProjectPin}
          onImport={handleImportFromTools}
          onRemove={handleRemoveProject}
          onRemoveEmpty={() => setReviewEmptyProjects(true)}
          onClose={() => setSettingsProject(null)}
        />
      )}
      <AddFolderAsProjectDialog navigate={navigate} />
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
      <RailPanels
        projects={visibleRailProjectsWithVendor}
        hideEmptyProjects={hideEmptyProjectRows}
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

const isTeammatesRailPanelOpen = () => railPanelStore.getSnapshot().openSection === 'teammates';

interface CollapsedProps {
  navigate: ReturnType<typeof useNavigate>;
  allSearchProjects: ProjectNode[];
  pinnedSearchSessions: readonly Session[];
  searchableSessionIds: string[];
  pluginSources?: UseSidebarFilterReturn['pluginSources'];
  hiddenProjectKeys: ReadonlySet<string>;
  sessions: Session[];
  localSessions: readonly Session[];
  activeSessionId: string | undefined;
  viewedSessionSource: string | null | undefined;
  viewedSessionDeviceId: string | undefined;
  attentionSessionId: string | undefined;
  notifications: ReadonlySet<string>;
  manualPinnedOrder: readonly string[];
  pinnedSortBy: UseSidebarFilterReturn['pinnedSortBy'];
  onReorderPinned: (newOrderIds: string[]) => void;
  searchResultTaskMenu: SearchResultTaskMenuActions;
}

function CollapsedView({
  navigate,
  allSearchProjects,
  pinnedSearchSessions,
  searchableSessionIds,
  pluginSources,
  hiddenProjectKeys,
  sessions,
  localSessions,
  activeSessionId,
  viewedSessionSource,
  viewedSessionDeviceId,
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
  const teammateUnread = useNavigationAttention().teammates;
  const teammatesPanelOpen = useSyncExternalStore(railPanelStore.subscribe, isTeammatesRailPanelOpen);
  const openTeammatesPanel = (el: HTMLElement, viaKeyboard = false) => {
    const rect = el.getBoundingClientRect();
    railPanelStore.openSection('teammates', { right: rect.right, top: rect.top }, el, viaKeyboard);
  };
  const { navigateToView } = useActiveMainView();
  const onBotsRoute = location.pathname === '/bots' || location.pathname.startsWith('/bots/');
  const selectedMachineId = useEffectiveSelectedMachineId();
  const switcherDevices = useSwitcherDevices();
  const searchDevices = useMemo(
    () => searchDevicesFromSwitcher(switcherDevices),
    [switcherDevices],
  );
  const { t } = useTranslation();
  const newTaskHint = t('ccAgent.layout.newHint');
  const { runningSessionIds } = useSessionRunningStatus(attentionSessionId, {
    viewedSessionSource,
    viewedSessionDeviceId,
    registerViewed: false,
  });
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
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

  const attachedSessionIds = useAttachedSessionIds();

  const { displayRunningSessionIds: railRunningIds } = useSessionDisplayRunningState(
    sessions,
    runningSessionIds,
  );

  return (
    <div
      className={cn(
        'flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto px-2 pt-3 pb-2',
        '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
      )}
    >
      <div data-sidebar-icon-motion="" className="flex flex-col items-center gap-0.5">
        <SidebarIconButton
          icon={CirclePlus}
          label={t('ccAgent.layout.new')}
          title={newTaskHint}
          aria-description={newTaskHint}
          onClick={handleNewCCS}
          onContextMenu={newTaskMenu.onContextMenu}
          onKeyDown={newTaskMenu.onKeyDown}
          aria-haspopup="menu"
          className={newTaskMenu.menuOpen ? '[--button-face-bg:hsl(var(--sidebar-item-hover))]' : undefined}
        />
        {newTaskMenu.contextMenu}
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
      </div>

      <SidebarIconButton
        icon={Bot}
        label={t('sidebar.tabs.bots')}
        active={onBotsRoute}
        aria-description={teammateUnread > 0 ? t('sidebar.teammateUnreadCount', { count: teammateUnread }) : undefined}
        badge={teammateUnread > 0 ? (
          <CountBadge count={teammateUnread} label={t('sidebar.teammateUnreadCount', { count: teammateUnread })} />
        ) : undefined}
        data-rail-panel-trigger="teammates"
        aria-haspopup="menu"
        aria-expanded={teammatesPanelOpen}
        panelOpen={teammatesPanelOpen}
        onMouseEnter={(event) => {
          preloadBotChatRoute('home');
          preloadBotChatRoute('local');
          preloadBotChatRoute('group');
          if (teammatesPanelOpen) railPanelStore.cancelClose();
          else openTeammatesPanel(event.currentTarget);
        }}
        onMouseLeave={() => railPanelStore.scheduleClose()}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          openTeammatesPanel(event.currentTarget, true);
        }}
        onFocus={() => {
          preloadBotChatRoute('home');
          preloadBotChatRoute('local');
          preloadBotChatRoute('group');
        }}
        onClick={() => navigateToView('bots')}
      />
      <RailDeviceMenu isCollapsed={isCollapsed} />
      <RailSharedTasksButton
        localSessions={localSessions}
        runningSessionIds={runningSessionIds}
        notifications={notifications}
        attentionKinds={attentionKinds}
        urgentSessionIds={urgentSet}
      />

      <div className="my-1.5 h-px w-[22px] shrink-0 bg-sidebar-border" aria-hidden />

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

interface RailPanelsProps {
  sortBy: Parameters<typeof sortSessionsForMainList>[1];
  projects: ProjectNode[];
  hideEmptyProjects?: boolean;
  unclassified: Session[];
  dialogues: Session[];
  activeSessionId: string | undefined;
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
  onCreateDialogue: () => void;
  isCreateDialogueDisabled: boolean;
  onCreateInProject: (project: ProjectNode) => void;
  onSettings: (project: ProjectNode) => void;
}

function RailPanels({
  projects: inputProjects,
  hideEmptyProjects = false,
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
  const { projects, dialogues, unclassified, cindyMake } = useMemo(() => {
    const partitioned = partitionCindyMakeSessions({
      projects: inputProjects,
      dialogues: inputDialogues,
      unclassified: inputUnclassified,
    });
    if (!hideEmptyProjects) return partitioned;
    return {
      ...partitioned,
      projects: partitioned.projects.filter((project) => project.sessions.length > 0),
    };
  }, [inputProjects, inputDialogues, inputUnclassified, hideEmptyProjects]);
  const [cindyMakeCollapsed, setCindyMakeCollapsed] = useState(false);
  const panelState = useSyncExternalStore(railPanelStore.subscribe, railPanelStore.getSnapshot);
  const [projectMenu, setProjectMenu] = useState<{
    x: number;
    y: number;
    projectKey: string;
  } | null>(null);
  const projectMenuAnchorRef = useRef<HTMLElement | null>(null);

  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const urgentSet = useSessionAttentionUrgencySet();
  const [showAllProjects, setShowAllProjects] = useState(false);
  useEffect(() => {
    if (panelState.openSection !== 'projects') {
      setShowAllProjects(false);
      setProjectMenu(null);
      setCindyMakeCollapsed(false);
    }
  }, [panelState.openSection]);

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

  useEffect(() => {
    railPanelStore.setLampScope({
      projectSessions: [...projects.flatMap((p) => p.sessions), ...unclassified, ...cindyMake],
      dialogueSessions: dialogues,
    });
  }, [projects, unclassified, dialogues, cindyMake]);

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

  useEffect(() => {
    if (!panelState.openSection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (panelHasEditingFocus()) return;
      if (panelHasInteractivePopper() || panelHasBlockingOverlay()) return;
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

  const handlePanelSessionClick = useStableCallback(
    (id: string, modifiers?: SessionClickModifiers) => {
      const resolved = resolveRailPanelClickModifiers(modifiers);
      const nextModifiers = modifiers?.session
        ? resolved
          ? { ...resolved, session: modifiers.session }
          : {
              shiftKey: false,
              metaKey: false,
              ctrlKey: false,
              session: modifiers.session,
            }
        : resolved;
      onSessionClick(id, nextModifiers);
    },
  );

  const remoteActivityRevision = useRemoteSessionActivityRevision('phase');
  const railRunningActivityAtByRow = useSidebarRunningActivity(sortBy !== 'created');
  const cindyMakeSessions = useMemo(() => {
    const running = new Set(runningSessionIds);
    const remoteRunningRows = new Set<string>();
    const attention = new Set(notifications);
    const waiting = new Set(urgentSet);
    for (const session of cindyMake) {
      const remote = remoteLampOf(session.id, session.deviceLinkDeviceId);
      if (remote?.running) {
        running.add(session.id);
        if (session.deviceLinkDeviceId) remoteRunningRows.add(sessionRowKey(session));
      }
      if (remote?.tone) attention.add(session.id);
      if (remote?.tone === 'error' || remote?.tone === 'awaiting') waiting.add(session.id);
    }
    return sortSessionsForMainList(cindyMake, sortBy, {
      runningSessionIds: running,
      remoteRunningRows,
      runningActivityAtByRow: railRunningActivityAtByRow,
      attentionSessionIds: attention,
      waitingSessionIds: waiting,
    });
  }, [cindyMake, sortBy, runningSessionIds, railRunningActivityAtByRow, notifications, urgentSet, remoteActivityRevision]);

  const visibilityActiveId = activeSessionId ?? viewedSessionId;

  const projectAgg = (list: readonly Session[]) =>
    aggregateSessionLamps(
      list,
      { runningSessionIds, notifications, attentionKinds, urgentSessionIds: urgentSet },
    );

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

  const projectsView = useMemo(
    () =>
      getSessionListCollapseView({
        entries: projects,
        minVisibleCount: getProjectCollapseLimit(),
        showAll: showAllProjects,
        disableCollapse: false,
        isFiltering: false,
        isActiveEntry: (p) => p.sessions.some((s) => s.id === visibilityActiveId),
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
    <RailPanelHead title={title} count={t('ccAgent.sidebar.railNavCount', { count })} action={action} />
  );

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

  if ((panelState.openSection !== 'projects' && panelState.openSection !== 'dialogues') || !panelState.anchor) return null;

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
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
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
            e.preventDefault();
            const anchor = projectMenuAnchorRef.current;
            if (anchor?.isConnected) anchor.focus();
          }}
          className="min-w-[180px]"
        >
          {(() => {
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
