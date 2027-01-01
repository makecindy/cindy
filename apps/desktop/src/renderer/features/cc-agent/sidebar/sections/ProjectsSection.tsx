import { isSharedTaskPeer } from '@cindy/device-link';
import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { deviceDisplayName } from '@/lib/deviceName';
import { isCindyMakeFamilySource } from '../../../../../shared/cindyMakeMerge';

import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Hammer,
  MessageCircle,
  MessagesSquare,
  Puzzle,
  SquarePen,
  Timer,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { SidebarIconButton } from '@/components/sidebar/SidebarIconButton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { DialogueGroupMenu } from '../DialogueGroupMenu';
import { useEffectiveSelectedMachineId } from '@/features/device-link/useMachineSwitcher';
import { MACHINE_ALL, MACHINE_LOCAL } from '@/features/device-link/selectedMachineStore';
import {
  useRemoteDevices,
  useRemoteUnreadScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useAllProjectInfo } from '../../hooks/useProjectInfo';
import {
  cancelProjectImportJob,
  dismissProjectImportJob,
  retryProjectImportJob,
  useAllProjectImports,
  type ScopedProjectImportJob,
} from '../../lib/projectImportStore';
import { ProjectImportRow } from './ProjectImportRow';
import {
  isHostRepresentableProject,
  projectOrderWriteLedger,
  resolveDeviceSectionProjectOrder,
  resolveDeviceSectionWriteScope,
  resolveDisplayedProjectOrder,
} from '@cindy/maker-shared/project-order-sync';
import {
  controllerManualOrderForDevice,
  projectOrderWriteScopeForSelection,
  useLocalHostProjectOrder,
  useRemoteHostProjectOrders,
} from '../../hooks/useRemoteHostProjectOrders';
import { SortableList, type SortableReorderMove } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import { ProjectNode } from './ProjectNode';
import { UnclassifiedSection } from './UnclassifiedSection';
import { getSessionListCollapseView } from '../../lib/sessionListCollapse';
import {
  getProjectCollapseLimit,
  getProjectSessionCollapseLimit,
} from '../../lib/sidebarCollapseConfig';
import {
  applyVisibleProjectReorder,
  normalizeManualProjectOrder,
  snapshotManualProjectOrder,
  sidebarNarrowFilterCount,
  loadDeviceGroupCollapsedKeys,
  persistDeviceGroupCollapsedKeys,
  loadDialogueGroupCollapsedKeys,
  persistDialogueGroupCollapsedKeys,
  DIALOGUE_GROUP_ALL_KEY,
  loadWorktreeGroupCollapsedKeys,
  persistWorktreeGroupCollapsedKeys,
  type VisibleProjectReorderMove,
} from '../../hooks/helpers/sidebarFilterCore';
import {
  AUTOMATIONS_GROUP_KEY,
  CINDY_MAKE_GROUP_KEY,
  IM_GROUP_KEY,
  PLUGINS_GROUP_KEY,
  dialogueGroupActionSessions,
  getMainListEntrySessions,
  holdViewedPriorityRank,
  onlineDeviceSectionIds,
  splitEntriesByDevice,
  type DeviceSectionProjectOrder,
  type MainListDeviceSection,
  type MainListEntry,
  type MainListPriorityContext,
  type ViewedPriorityHoldState,
} from '../../lib/mainListModel';
import { useMainListEntries } from '../../hooks/useMainListEntries';
import { useProjectOrderHold } from '../../hooks/useProjectOrderHold';
import { applyProjectOrderHold } from '../../lib/projectOrderHold';
import { sidebarPriorityContext, useRemoteActiveWorkerLinks, useSidebarRunningActivity } from '../../lib/sidebarPriorityContext';
import { useViewedPriorityHold } from '../../hooks/useViewedPriorityHold';
import { projectKeyComparisonKey } from '../../lib/projectGrouping';
import { keepUnavailableOrHiddenRemoteKeys, type RemoteProjectCatalogs } from '@/features/device-link/remoteRecentWorkdirs';
import { projectKeyForDeepLink } from '../../../../../shared/projectKeys';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { usePendingProjectFocus } from '@/state/pendingProjectFocus';
import { buildSessionSourceLabelMap } from '../../lib/sessionSourceLabel';
import { aggregateSessionLamps, type SessionLampAggregate } from '../../lib/sessionLampAggregation';
import { SidebarRightStatusIndicator } from '../SidebarRightStatusIndicator';
import { useSessionAttentionKindsWithOrcaLeads } from '../../lib/orcaLeadWorkerAttention';
import { useSessionAttentionUrgencySet } from '../../contexts/SessionAttentionUrgencyContext';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { absorbSessionStarting, useStartingSessionIds } from '@/lib/sessionStartingStore';
import type { DialogueDeviceTarget } from '../../lib/dialogueCreateTarget';
import { MainListScopeHeader } from '../MainListScopeHeader';
import type { SidebarPluginHarness } from '../SidebarFilterPopover';
import { DeviceSectionHeader } from '../DeviceSectionHeader';
import { LinkedDeviceIcon } from '@/features/remote-device/LinkedDeviceIcon';
import { SectionCollapse } from '../SectionCollapse';
import { SessionEntryList, SessionEntryRows } from '../SessionEntryList';
import { TaskInbox, type TaskInboxProps } from '../TaskInbox';
import type {
  EnvironmentHealthAction,
  EnvironmentHealthAlert,
} from '../environmentHealth';
import { sessionRowKey } from '../sessionRowKey';
import { SidebarSessionLocationContext, useExpandLocatedGroup } from '../useSidebarSessionLocator';
import { useCollapsibleShowAll } from '../hooks/useCollapsibleShowAll';
import { useAutomationGroupsCollapsed } from '../../hooks/useAutomationGroupCollapsed';
import type { SessionClickHandler } from '../SessionItem';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import type {
  AutomationScheduleAction,
  AutomationScheduleSessionInfo,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import type { Session } from '@/lib/ccAgent.types';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from '../sessionMoveTarget';
import { resolveCollapsedProjectAttentionTone } from '../projectCollapsedAttention';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
import { SidebarScrollAnchorProbe, type SidebarScrollAnchorTracker } from '../SidebarScrollAnchor';

const CindyMakeCreateDialog = lazy(() =>
  import('@/components/cindy-make/CindyMakeCreateDialog').then((module) => ({
    default: module.CindyMakeCreateDialog,
  })),
);

const MANUAL_PROJECT_SORT_HANDLE = '[data-project-header]';

const MANUAL_PROJECT_SORT_FILTER = 'button, input, textarea, select, a, [data-no-drag]';

const deviceSectionKey = (deviceId: string | null) => deviceId ?? 'local';

export const viewedPriorityHold: ViewedPriorityHoldState = {
  prevViewedId: undefined,
  heldPriorityRanks: new Map(),
  recentlyViewedAtMs: new Map(),
};

export function holdSidebarViewedPriority(
  sessionId: string,
  ctx: Parameters<typeof holdViewedPriorityRank>[2],
): void {
  holdViewedPriorityRank(viewedPriorityHold, sessionId, ctx);
}

function ShowAllEntriesButton({ count, onClick }: { count: number; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={cn(
        'flex h-6 w-full items-center justify-center rounded-full px-2 text-xs font-normal',
        'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
        'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
      )}
      onClick={onClick}
    >
      {t('ccAgent.sidebar.showAllSessions', { count })}
    </button>
  );
}

export interface ProjectsSectionProps {
  scrollAnchor?: SidebarScrollAnchorTracker;
  onLocateSession?: () => void;
  unclassified: Session[];
  inboxSessions?: readonly Session[];
  inboxNow?: number;
  isInboxTeammateTask?: (session: Session) => boolean;
  inboxLocalUrgentSessionIds?: ReadonlySet<string>;
  inboxPriorityContext?: MainListPriorityContext;
  onInboxAction?: TaskInboxProps['onAction'];
  inboxCompletionSettlement?: TaskInboxProps['completionSettlement'];
  inboxHealthAlerts?: readonly EnvironmentHealthAlert[];
  onInboxHealthAlertAction?: (action: EnvironmentHealthAction, alert: EnvironmentHealthAlert) => void;
  onDismissInboxHealthAlert?: (fingerprint: string) => void;
  inboxHealthAlertsDefaultExpanded?: boolean;
  projects: ProjectNodeData[];
  allProjectSessions: readonly Session[];
  dialogues: Session[];
  dialogueActionSessions?: readonly Session[];
  allKnownProjects: ProjectNodeData[];
  dialogueCount?: number;
  pluginHarnesses?: readonly SidebarPluginHarness[];
  allProjectKeysForOrder: readonly string[];
  remoteProjectCatalogsForOrder?: RemoteProjectCatalogs;
  filter: UseSidebarFilterReturn;
  collapsed: Set<string>;
  isAllCollapsed: boolean;
  activeSessionId?: string;
  viewedSessionId?: string;
  viewedSessionDeviceId?: string;
  priorityContext?: MainListPriorityContext;
  priorityHold?: ViewedPriorityHoldState;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  onToggleProject: (projectKey: string) => void;
  onSettings: (project: ProjectNodeData) => void;
  onRenameProject: (project: ProjectNodeData, alias: string) => Promise<void>;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  onCreateProject?: (deviceTarget: DialogueDeviceTarget | null) => void;
  onCreateInProject: (project: ProjectNodeData) => void;
  onOpenConversationSearch: (project: ProjectNodeData) => void;
  onOpenInExplorer: (workingDir: string) => void;
  onBrowseFiles: (project: ProjectNodeData) => void;
  onArchiveAll: (project: ProjectNodeData) => void;
  onSearchDialogues: (sessions: readonly Session[]) => void;
  onArchiveAllDialogues: (sessions: readonly Session[]) => void;
  remoteDeviceIndex?: ReadonlyMap<string, { name: string; online: boolean }> | null;
  displayedProjectKeysRef?: MutableRefObject<readonly string[]>;
  onCreateDialogue: (deviceTarget?: DialogueDeviceTarget | null) => void;
  isCreateDialogueDisabled?: boolean;
}

export function ProjectsSection({
  scrollAnchor,
  onLocateSession,
  unclassified,
  inboxSessions,
  inboxNow,
  isInboxTeammateTask,
  inboxLocalUrgentSessionIds,
  inboxPriorityContext,
  onInboxAction,
  inboxCompletionSettlement,
  inboxHealthAlerts,
  onInboxHealthAlertAction,
  onDismissInboxHealthAlert,
  inboxHealthAlertsDefaultExpanded,
  projects,
  allProjectSessions,
  dialogues,
  dialogueActionSessions = dialogues,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses,
  allProjectKeysForOrder,
  remoteProjectCatalogsForOrder,
  filter,
  collapsed,
  activeSessionId,
  viewedSessionId,
  viewedSessionDeviceId,
  priorityContext: suppliedPriorityContext,
  priorityHold,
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
  onToggleProject,
  onSettings,
  onRenameProject,
  onCollapseAll,
  onExpandAll,
  onCreateProject,
  onCreateInProject,
  onOpenConversationSearch,
  onOpenInExplorer,
  onBrowseFiles,
  onArchiveAll,
  onSearchDialogues,
  onArchiveAllDialogues,
  remoteDeviceIndex = null,
  displayedProjectKeysRef,
  onCreateDialogue,
  isCreateDialogueDisabled = false,
}: ProjectsSectionProps) {
  const { t } = useTranslation();
  const remoteDevices = useRemoteDevices();
  const cachedDeviceNames = useMemo(
    () => new Map(remoteDevices.map((device) => [device.deviceId, device.deviceName])),
    [remoteDevices],
  );
  const localPlatform = useRemoteProjectKeyScope(window.electronAPI.platform);
  const projectComparisonKey = useCallback(
    (projectKey: string) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
    [localPlatform],
  );
  const reducedMotion = useReducedMotion();
  const selectedMachineForOrder = useEffectiveSelectedMachineId();
  const knownRemoteDeviceIds = useMemo(() => {
    if (remoteDeviceIndex !== null) {
      return [...remoteDeviceIndex.keys()].filter((id) => !isSharedTaskPeer(id)).sort();
    }
    return [...new Set(remoteDevices.map((device) => device.deviceId).filter((id) => !isSharedTaskPeer(id)))].sort();
  }, [remoteDeviceIndex, remoteDevices]);
  const reachableRemoteDeviceIds = useMemo(() => {
    const disconnectedRemoteIds = new Set(
      remoteDevices
        .filter((device) => !isSharedTaskPeer(device.deviceId) && !device.connected)
        .map((device) => device.deviceId),
    );
    if (remoteDeviceIndex !== null) {
      return new Set(
        [...remoteDeviceIndex.entries()]
          .filter(([id, info]) => !isSharedTaskPeer(id) && info.online && !disconnectedRemoteIds.has(id))
          .map(([id]) => id),
      );
    }
    return new Set(
      remoteDevices
        .filter((device) => !isSharedTaskPeer(device.deviceId) && device.connected)
        .map((device) => device.deviceId),
    );
  }, [remoteDeviceIndex, remoteDevices]);
  const localHostProjectOrder = useLocalHostProjectOrder();
  const remoteHostProjectOrders = useRemoteHostProjectOrders(
    selectedMachineForOrder,
    knownRemoteDeviceIds,
  );
  const { mode: taskListMode } = useTaskListMode();
  const { mode: mainViewMode } = useSidebarMainViewMode();
  const mainSessionVariant: 'text' | 'list' = mainViewMode === 'list' ? 'list' : 'text';
  const unrepresentableDeviceIds = useMemo(() => {
    const ids = new Set<string | null>();
    const scan = (list: readonly ProjectNodeData[]) => {
      for (const project of list) {
        if (
          !isHostRepresentableProject({
            projectKey: project.projectKey,
            remoteHostId: project.remoteHostId,
            hasRemoteHostSession: project.sessions.some((session) => Boolean(session.remoteHostId)),
          })
        ) {
          ids.add(project.deviceLinkDeviceId ?? null);
        }
      }
    };
    scan(allKnownProjects);
    scan(projects);
    return ids;
  }, [allKnownProjects, projects]);
  const hasUnrepresentableLocalProjects = unrepresentableDeviceIds.has(null);
  const isSectionHostUsable = useCallback(
    (deviceId: string | null) =>
      !unrepresentableDeviceIds.has(deviceId) &&
      (deviceId === null || reachableRemoteDeviceIds.has(deviceId)),
    [reachableRemoteDeviceIds, unrepresentableDeviceIds],
  );
  const projectOrderScope = useMemo(
    () =>
      projectOrderWriteScopeForSelection(
        selectedMachineForOrder,
        knownRemoteDeviceIds,
        hasUnrepresentableLocalProjects,
      ),
    [selectedMachineForOrder, knownRemoteDeviceIds, hasUnrepresentableLocalProjects],
  );
  const hostSnapshotForDisplay =
    projectOrderScope.kind === 'host' && projectOrderScope.deviceId === null
      ? localHostProjectOrder.snapshot
      : projectOrderScope.kind === 'host' && projectOrderScope.deviceId
        ? remoteHostProjectOrders.orders.get(projectOrderScope.deviceId)
        : undefined;
  const displayedProjectOrder = useMemo(
    () =>
      resolveDisplayedProjectOrder(
        projectOrderScope,
        hostSnapshotForDisplay,
        {
          projectOrder: filter.projectOrder,
          manualProjectOrder: filter.manualProjectOrder,
        },
        projectOrderScope.kind === 'host' && projectOrderScope.deviceId === null
          ? localHostProjectOrder.snapshot.manualProjectOrder
          : projectOrderScope.kind === 'host' && projectOrderScope.deviceId
            ? (controllerManualOrderForDevice(projectOrderScope.deviceId, hostSnapshotForDisplay) ?? [])
            : [],
      ),
    [
      projectOrderScope,
      hostSnapshotForDisplay,
      filter.projectOrder,
      filter.manualProjectOrder,
      localHostProjectOrder.snapshot.manualProjectOrder,
    ],
  );
  const deviceProjectOrders = useMemo(() => {
    const map = new Map<string | null, DeviceSectionProjectOrder>();
    const viewer = {
      projectOrder: filter.projectOrder,
      manualProjectOrder: filter.manualProjectOrder,
    };
    map.set(
      null,
      resolveDeviceSectionProjectOrder(
        null,
        localHostProjectOrder.snapshot,
        viewer,
        localHostProjectOrder.snapshot.manualProjectOrder,
        projectOrderScope.kind,
        isSectionHostUsable(null),
      ),
    );
    const remoteIds = new Set<string>([
      ...knownRemoteDeviceIds,
      ...remoteHostProjectOrders.orders.keys(),
    ]);
    for (const deviceId of remoteIds) {
      const snapshot = remoteHostProjectOrders.orders.get(deviceId);
      map.set(
        deviceId,
        resolveDeviceSectionProjectOrder(
          deviceId,
          snapshot,
          viewer,
          snapshot ? (controllerManualOrderForDevice(deviceId, snapshot) ?? []) : [],
          projectOrderScope.kind,
          isSectionHostUsable(deviceId),
        ),
      );
    }
    return map;
  }, [
    filter.projectOrder,
    filter.manualProjectOrder,
    isSectionHostUsable,
    localHostProjectOrder.snapshot,
    knownRemoteDeviceIds,
    projectOrderScope.kind,
    remoteHostProjectOrders.orders,
  ]);
  const customProjectOrder =
    filter.groupBy !== 'flat' && displayedProjectOrder.projectOrder === 'custom';
  const projectDragEnabled = customProjectOrder;
  const projectKeysForOrderBaseline = allProjectKeysForOrder;
  const [showAllProjects, setShowAllProjects] = useCollapsibleShowAll(false);
  const [makeCreateOpen, setMakeCreateOpen] = useState(false);
  const [expandedDeviceSections, setExpandedDeviceSections] = useState<ReadonlySet<string>>(
    new Set(),
  );

  const getProjectId = useCallback((p: ProjectNodeData) => p.projectKey, []);

  const handleReorder = useCallback(
    (
      visibleNewOrder: string[],
      context: {
        visibleBefore: readonly string[];
        collapsedEntries?: readonly MainListEntry[];
        move?: VisibleProjectReorderMove;
        deviceId?: string | null;
      },
    ) => {
      const baseScope = projectOrderWriteScopeForSelection(
        selectedMachineForOrder,
        knownRemoteDeviceIds,
        hasUnrepresentableLocalProjects,
      );
      const sectionSnapshot =
        context.deviceId === undefined
          ? undefined
          : context.deviceId === null
            ? localHostProjectOrder.snapshot
            : remoteHostProjectOrders.orders.get(context.deviceId);
      const sectionReachable =
        context.deviceId !== undefined && isSectionHostUsable(context.deviceId);
      const scope = resolveDeviceSectionWriteScope(
        baseScope,
        context.deviceId,
        sectionSnapshot,
        sectionReachable,
      );
      const hostSnapshot =
        scope.kind === 'host' && scope.deviceId === null
          ? localHostProjectOrder.snapshot
          : scope.kind === 'host' && scope.deviceId
            ? remoteHostProjectOrders.orders.get(scope.deviceId)
            : undefined;
      const collapsedScope = context.collapsedEntries?.flatMap((entry) =>
        entry.kind === 'project' ? [entry.project.projectKey] : [],
      );
      const mergeOrder = (fullOrder: readonly string[], order: readonly string[]) =>
        applyVisibleProjectReorder(fullOrder, context.visibleBefore, order, {
          collapsedScope,
          move: context.move,
          comparisonKey: projectComparisonKey,
        });
      const persistViewer = (order: readonly string[]) => {
        const viewerKeys = keepUnavailableOrHiddenRemoteKeys(
          projectKeysForOrderBaseline, filter.manualProjectOrder, localPlatform, remoteProjectCatalogsForOrder,
        );
        const fullOrder = normalizeManualProjectOrder(
          filter.manualProjectOrder,
          viewerKeys,
          localPlatform,
        );
        const merged = mergeOrder(fullOrder, order);
        filter.setManualProjectOrder(merged, viewerKeys);
        if (filter.projectOrder !== 'custom') filter.setProjectOrder('custom');
      };
      if (
        projectOrderWriteLedger(scope, hostSnapshot) === 'host' &&
        scope.kind === 'host' &&
        scope.deviceId === null
      ) {
        const localKeys = projectKeysForOrderBaseline.filter((key) => key.startsWith('local:'));
        const fullOrder = normalizeManualProjectOrder(
          localHostProjectOrder.snapshot.manualProjectOrder,
          localKeys,
          localPlatform,
        );
        const next = mergeOrder(fullOrder, visibleNewOrder);
        void localHostProjectOrder
          .apply({
            manualProjectOrder: next,
            projectOrder: 'custom',
          })
          .then((result) => {
            if (result.kind === 'unavailable') persistViewer(visibleNewOrder);
          });
        return;
      }
      if (
        projectOrderWriteLedger(scope, hostSnapshot) === 'host' &&
        scope.kind === 'host' &&
        scope.deviceId
      ) {
        const deviceId = scope.deviceId;
        const current =
          controllerManualOrderForDevice(deviceId, remoteHostProjectOrders.orders.get(deviceId)) ??
          [];
        const remoteKeys = keepUnavailableOrHiddenRemoteKeys(
          projectKeysForOrderBaseline, current, localPlatform, remoteProjectCatalogsForOrder,
        ).filter(key => key.startsWith(`device:${encodeURIComponent(deviceId)}:`));
        const fullOrder = normalizeManualProjectOrder(current, remoteKeys, localPlatform);
        const next = mergeOrder(fullOrder, visibleNewOrder);
        void remoteHostProjectOrders
          .apply(deviceId, {
            manualProjectOrder: next,
            projectOrder: 'custom',
          })
          .then((result) => {
            if (result.kind === 'unavailable') persistViewer(visibleNewOrder);
          });
        return;
      }
      persistViewer(visibleNewOrder);
    },
    [
      filter,
      localHostProjectOrder,
      projectKeysForOrderBaseline,
      remoteProjectCatalogsForOrder,
      remoteHostProjectOrders,
      selectedMachineForOrder,
      knownRemoteDeviceIds,
      hasUnrepresentableLocalProjects,
      isSectionHostUsable,
      localPlatform,
      projectComparisonKey,
    ],
  );

  const projectNodesToggleDisabled = allKnownProjects.length === 0;
  const disableSessionCollapse = false;

  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const urgentSet = useSessionAttentionUrgencySet();
  const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
  const remoteActivityRevision = useRemoteSessionActivityRevision('phase');
  const remoteWorkerLinks = useRemoteActiveWorkerLinks();
  const collapsedAttentionToneFor = useCallback(
    (sessions: readonly Session[]) =>
      resolveCollapsedProjectAttentionTone({
        sessions,
        runningSessionIds,
        notifications,
        attentionKinds,
        urgentSessionIds: urgentSet,
        remoteUnreadScheduleRows,
        remotePhaseOf: (sessionId, deviceId) =>
          getRemoteSessionActivity(sessionId, deviceId)?.phase,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
    [
      runningSessionIds,
      notifications,
      attentionKinds,
      urgentSet,
      remoteUnreadScheduleRows,
      remoteActivityRevision,
    ],
  );
  const viewedIdForSort = viewedSessionId ?? activeSessionId;
  const hasPairedPriority = suppliedPriorityContext != null && priorityHold != null;
  const trackRunningRecency = !hasPairedPriority && filter.sortBy !== 'created';
  const runningActivityAtByRow = useSidebarRunningActivity(trackRunningRecency);
  const naturalPriorityContext = useMemo(() => {
    const waiting = new Set<string>(urgentSet);
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
    }
    return sidebarPriorityContext(
      {
        runningSessionIds,
        runningActivityAtByRow,
        attentionSessionIds: notifications,
        waitingSessionIds: waiting,
        remoteUnreadScheduleRows,
      },
      [
        ...projects.flatMap((project) => project.sessions),
        ...dialogues,
        ...unclassified,
      ],
      (session) => getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
  }, [
    runningSessionIds,
    runningActivityAtByRow,
    notifications,
    urgentSet,
    attentionKinds,
    remoteUnreadScheduleRows,
    projects,
    dialogues,
    unclassified,
    remoteActivityRevision,
    remoteWorkerLinks,
  ]);
  const hold = useViewedPriorityHold(
    viewedPriorityHold,
    viewedIdForSort,
    naturalPriorityContext,
    { project: !hasPairedPriority },
  );
  const derivedPriorityContext = useMemo(
    () => ({
      ...naturalPriorityContext,
      heldPriorityRanks: hold.heldPriorityRanks,
      recentlyViewedAtMs: hold.recentlyViewedAtMs,
    }),
    [naturalPriorityContext, hold],
  );
  const priorityContext = hasPairedPriority ? suppliedPriorityContext : derivedPriorityContext;
  useLayoutEffect(() => {
    if (!hasPairedPriority || !priorityHold) return;
    viewedPriorityHold.prevViewedId = priorityHold.prevViewedId;
    viewedPriorityHold.heldPriorityRanks = priorityHold.heldPriorityRanks;
    viewedPriorityHold.recentlyViewedAtMs = priorityHold.recentlyViewedAtMs;
  }, [hasPairedPriority, priorityHold]);

  useRestoredAwaitingQuestions();
  const lampAgg = (list: readonly Session[]): SessionLampAggregate =>
    aggregateSessionLamps(list, {
      runningSessionIds, notifications, attentionKinds, urgentSessionIds: urgentSet,
    });
  const sortingPriorityContext = filter.sortBy === 'priority' ? priorityContext : undefined;
  const startingSessionIds = useStartingSessionIds();
  const startingTurnBaselines = useRef(new Map<string, number>());
  useEffect(() => {
    const settled = new Set<string>();
    const baselines = startingTurnBaselines.current;
    const considerRemote = (session: Session) => {
      if (!session.deviceLinkDeviceId) return;
      if (
        isRemoteSessionActivityActive(
          getRemoteSessionActivity(session.id, session.deviceLinkDeviceId),
        )
      ) {
        settled.add(session.id);
        return;
      }
      if (!startingSessionIds.has(session.id)) return;
      const endedAt = session.lastTurnEndedAt ?? 0;
      const baseline = baselines.get(session.id);
      if (baseline === undefined) baselines.set(session.id, endedAt);
      else if (endedAt > baseline) settled.add(session.id);
    };
    for (const id of baselines.keys()) {
      if (!startingSessionIds.has(id)) baselines.delete(id);
    }
    for (const project of projects) {
      for (const session of project.sessions) considerRemote(session);
    }
    for (const session of dialogues) considerRemote(session);
    for (const session of unclassified) considerRemote(session);
    for (const session of inboxSessions ?? []) considerRemote(session);
    absorbSessionStarting(settled);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
  }, [projects, dialogues, unclassified, inboxSessions, startingSessionIds, remoteActivityRevision]);

  const hasRemoteDevices = (remoteDeviceIndex?.size ?? 0) > 0;
  const selectedMachineId = useEffectiveSelectedMachineId();
  const deviceGroupingAvailable = hasRemoteDevices;
  const deviceGroupingActive = deviceGroupingAvailable && filter.groupDevice;
  const unclassifiedHidden = filter.projects !== 'all';

  const mixedUnclassified = useMemo(
    () =>
      unclassifiedHidden
        ? []
        : deviceGroupingActive
          ? unclassified
          : unclassified.filter((session) => isCindyMakeFamilySource(session.source)),
    [unclassified, unclassifiedHidden, deviceGroupingActive],
  );
  const sortedEntries = useMainListEntries({
    projectKeyScope: localPlatform,
    projects,
    dialogues,
    unclassified: mixedUnclassified,
    groupBy: filter.groupBy,
    groupDialogue: filter.groupDialogue,
    groupAutomation: filter.groupAutomation,
    groupIm: filter.groupIm,
    groupPlugin: filter.groupPlugin,
    hideEmptyProjects: filter.groupBy !== 'flat' && Boolean(filter.hideEmptyProjects),
    sortBy: filter.sortBy,
    projectOrder: displayedProjectOrder.projectOrder,
    manualProjectOrder: displayedProjectOrder.manualProjectOrder,
    priorityContext,
    notifications,
    scheduleSessionIndex,
  });

  const deviceProjectOrdersScope = useMemo(
    () =>
      deviceGroupingActive
        ? [...deviceProjectOrders.entries()]
            .sort(([a], [b]) => (a ?? '').localeCompare(b ?? ''))
            .map(([deviceId, order]) => [deviceId, order.projectOrder, order.manualProjectOrder])
        : null,
    [deviceGroupingActive, deviceProjectOrders],
  );
  const rawDeviceSections = useMemo<MainListDeviceSection[]>(() => {
    if (!deviceGroupingActive) return [];
    return splitEntriesByDevice(sortedEntries, [...(remoteDeviceIndex?.keys() ?? [])], {
      projectKeyScope: localPlatform,
      onlineDeviceIds: onlineDeviceSectionIds(remoteDeviceIndex, selectedMachineId),
      sortBy: filter.sortBy,
      projectOrder: displayedProjectOrder.projectOrder,
      manualProjectOrder: displayedProjectOrder.manualProjectOrder,
      deviceProjectOrders,
      priorityContext,
    });
  }, [
    deviceGroupingActive,
    sortedEntries,
    remoteDeviceIndex,
    selectedMachineId,
    filter.sortBy,
    displayedProjectOrder.projectOrder,
    displayedProjectOrder.manualProjectOrder,
    deviceProjectOrders,
    localPlatform,
    priorityContext,
  ]);
  const holdEntries = useMemo(
    () => (deviceGroupingActive ? rawDeviceSections.flatMap((section) => section.entries) : sortedEntries),
    [deviceGroupingActive, rawDeviceSections, sortedEntries],
  );
  const heldKeys = useProjectOrderHold(holdEntries, JSON.stringify([
    selectedMachineId, filter.status, filter.projects, filter.vendor, filter.creators,
    filter.lastActivity, filter.hideAutomations, filter.hideIm, filter.hideTaskCreated, filter.hideGroupChat,
    filter.pluginSources, filter.groupBy, filter.groupDialogue, filter.groupAutomation,
    filter.groupIm, filter.groupPlugin, filter.groupDevice, filter.sortBy,
    displayedProjectOrder.projectOrder, displayedProjectOrder.manualProjectOrder,
    deviceProjectOrdersScope,
  ]), projectComparisonKey, allProjectSessions, viewedIdForSort, viewedSessionDeviceId);
  const mixedEntries = useMemo(
    () => applyProjectOrderHold(sortedEntries, heldKeys, projectComparisonKey),
    [sortedEntries, heldKeys, projectComparisonKey],
  );

  const entrySessions = getMainListEntrySessions;
  const previousLampFoldExemptIds = useRef<ReadonlySet<string>>(new Set());
  const lampFoldExemptIds = useMemo(() => {
    const next = new Set(priorityContext.attentionSessionIds);
    for (const id of priorityContext.runningSessionIds) next.add(id);
    const previous = previousLampFoldExemptIds.current;
    if (next.size === previous.size && [...next].every((id) => previous.has(id))) return previous;
    previousLampFoldExemptIds.current = next;
    return next;
  }, [priorityContext]);
  const pendingFocus = usePendingProjectFocus();
  const selfDeviceId = useOptionalAuthDeviceId();
  const [revealedProject, setRevealedProject] = useState<{
    nonce: number;
    comparisonKey: string;
    viewedId: string | null;
  } | null>(null);
  if (pendingFocus && pendingFocus.nonce !== revealedProject?.nonce) {
    const target = pendingFocus.workingDir;
    setRevealedProject({
      nonce: pendingFocus.nonce,
      comparisonKey: projectComparisonKey(projectKeyForDeepLink(target, selfDeviceId) ?? `local:${target}`),
      viewedId: viewedIdForSort ?? null,
    });
  }
  const revealedComparisonKey =
    revealedProject && revealedProject.viewedId === (viewedIdForSort ?? null)
      ? revealedProject.comparisonKey
      : null;
  const collapseEntries = useCallback(
    (entries: readonly MainListEntry[], showAll: boolean) =>
      getSessionListCollapseView({
        entries,
        minVisibleCount: getProjectCollapseLimit(),
        showAll,
        disableCollapse: false,
        isFiltering: false,
        isActiveEntry: (entry) =>
          entrySessions(entry).some((s) => s.id === viewedIdForSort)
          || (revealedComparisonKey != null
            && entry.kind === 'project'
            && projectComparisonKey(entry.project.projectKey) === revealedComparisonKey),
        hasAttentionEntry: (entry) => entrySessions(entry).some((s) => lampFoldExemptIds.has(s.id)),
      }),
    [viewedIdForSort, entrySessions, lampFoldExemptIds, revealedComparisonKey, projectComparisonKey],
  );
  const {
    visibleEntries: visibleMixedEntries,
    isOverflowing: projectsOverflow,
    totalCount: projectsTotal,
  } = collapseEntries(mixedEntries, showAllProjects);
  const visibleProjectNodes = visibleMixedEntries
    .filter(
      (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
    )
    .map((entry) => entry.project);

  const renderedProjectKeys = (deviceGroupingActive
    ? rawDeviceSections.flatMap((section) =>
        applyProjectOrderHold(section.entries, heldKeys, projectComparisonKey),
      )
    : mixedEntries
  )
    .filter(
      (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
    )
    .map((entry) => entry.project.projectKey);
  const renderedProjectKeysRef = useRef<readonly string[]>(renderedProjectKeys);
  renderedProjectKeysRef.current = renderedProjectKeys;
  if (displayedProjectKeysRef) {
    displayedProjectKeysRef.current = renderedProjectKeys;
  }
  useEffect(
    () => () => {
      if (displayedProjectKeysRef) displayedProjectKeysRef.current = [];
    },
    [displayedProjectKeysRef],
  );

  const preCustomVisualKeysRef = useRef<string[]>([]);
  if (filter.projectOrder !== 'custom') {
    preCustomVisualKeysRef.current = renderedProjectKeys;
  }
  const prevProjectOrderRef = useRef(filter.projectOrder);
  useEffect(() => {
    const previous = prevProjectOrderRef.current;
    prevProjectOrderRef.current = filter.projectOrder;
    if (
      previous === 'custom' ||
      filter.projectOrder !== 'custom' ||
      filter.groupBy === 'flat' ||
      filter.manualProjectOrder.length > 0
    ) {
      return;
    }
    const keys = preCustomVisualKeysRef.current;
    if (keys.length === 0) return;
    filter.setManualProjectOrder(
      snapshotManualProjectOrder(keys, projectKeysForOrderBaseline, localPlatform),
      projectKeysForOrderBaseline,
    );
  }, [filter, projectKeysForOrderBaseline, localPlatform]);

  const allProjectInfo = useAllProjectInfo();
  const allProjectImports = useAllProjectImports();
  const visibleProjectImports = useMemo<readonly ScopedProjectImportJob[]>(() => {
    if (selectedMachineId === MACHINE_ALL) return allProjectImports;
    return allProjectImports.filter((item) =>
      selectedMachineId.includes(item.deviceId ?? MACHINE_LOCAL),
    );
  }, [allProjectImports, selectedMachineId]);

  const baseDeviceSections = useMemo<MainListDeviceSection[]>(() => {
    if (!deviceGroupingActive) return [{ deviceId: null, entries: [...visibleMixedEntries] }];
    return rawDeviceSections.map(section => ({
      ...section,
      entries: applyProjectOrderHold(section.entries, heldKeys, projectComparisonKey),
    }));
  }, [
    deviceGroupingActive,
    rawDeviceSections,
    heldKeys,
    projectComparisonKey,
    visibleMixedEntries,
  ]);
  const deviceSections = useMemo<MainListDeviceSection[]>(() => {
    if (!deviceGroupingActive || visibleProjectImports.length === 0) return baseDeviceSections;
    const present = new Set(baseDeviceSections.map((section) => section.deviceId));
    const missing: MainListDeviceSection[] = [];
    for (const item of visibleProjectImports) {
      if (present.has(item.deviceId)) continue;
      present.add(item.deviceId);
      missing.push({ deviceId: item.deviceId, entries: [] });
    }
    return missing.length > 0 ? [...missing, ...baseDeviceSections] : baseDeviceSections;
  }, [deviceGroupingActive, baseDeviceSections, visibleProjectImports]);
  const deviceNameSources = useMemo(() => deviceSections.flatMap((section) => section.deviceId ? [{
    deviceId: section.deviceId,
    name: remoteDeviceIndex?.get(section.deviceId)?.name ?? cachedDeviceNames.get(section.deviceId),
  }] : []), [deviceSections, remoteDeviceIndex, cachedDeviceNames]);
  const [collapsedDevices, setCollapsedDevices] = useState(loadDeviceGroupCollapsedKeys);
  useEffect(() => {
    persistDeviceGroupCollapsedKeys(collapsedDevices);
  }, [collapsedDevices]);
  const [collapsedDialogueGroups, setCollapsedDialogueGroups] = useState<ReadonlySet<string>>(() =>
    loadDialogueGroupCollapsedKeys(),
  );
  const setDialogueCollapsed = useCallback((keys: readonly string[], next: boolean) => {
    setCollapsedDialogueGroups((prev) => {
      const nextSet = new Set(prev);
      for (const key of keys) {
        if (next) nextSet.add(key);
        else nextSet.delete(key);
      }
      persistDialogueGroupCollapsedKeys(nextSet);
      return nextSet;
    });
  }, []);
  const [collapsedWorktrees, setCollapsedWorktrees] = useState<ReadonlySet<string>>(() =>
    loadWorktreeGroupCollapsedKeys(),
  );
  const setWorktreeCollapsed = useCallback((keys: readonly string[], next: boolean) => {
    setCollapsedWorktrees((prev) => {
      const nextSet = new Set(prev);
      for (const key of keys) {
        if (next) nextSet.add(key);
        else nextSet.delete(key);
      }
      persistWorktreeGroupCollapsedKeys(nextSet);
      return nextSet;
    });
  }, []);
  const toggleWorktree = useCallback((key: string) => {
    setCollapsedWorktrees((prev) => {
      const nextSet = new Set(prev);
      if (nextSet.has(key)) nextSet.delete(key);
      else nextSet.add(key);
      persistWorktreeGroupCollapsedKeys(nextSet);
      return nextSet;
    });
  }, []);
  const visibleWorktreeGroupKeys = useMemo(
    () =>
      mixedEntries.flatMap((entry) =>
        entry.kind === 'project' ? (entry.worktreeGroups ?? []).map((group) => group.key) : [],
      ),
    [mixedEntries],
  );
  const [deviceRevealNonce, setDeviceRevealNonce] = useState<number | null>(null);
  const [instantRevealDeviceKey, setInstantRevealDeviceKey] = useState<string | null>(null);
  const revealDeviceSection = (section: MainListDeviceSection) => {
    const key = deviceSectionKey(section.deviceId);
    if (!collapsedDevices.has(key)) return;
    setCollapsedDevices((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setInstantRevealDeviceKey(key);
  };
  const locating = useContext(SidebarSessionLocationContext);
  if (deviceGroupingActive && locating && !locating.pinned) {
    const section = deviceSections.find((item) =>
      item.entries.some((entry) =>
        entrySessions(entry).some((session) => sessionRowKey(session) === locating.rowKey),
      ),
    );
    if (section) revealDeviceSection(section);
  }
  if (
    deviceGroupingActive &&
    pendingFocus &&
    pendingFocus.nonce !== deviceRevealNonce &&
    revealedProject?.nonce === pendingFocus.nonce
  ) {
    const { comparisonKey } = revealedProject;
    const { sessionId } = pendingFocus;
    const targetSection = deviceSections.find((section) =>
      section.entries.some((entry) =>
        entry.kind === 'project'
          ? projectComparisonKey(entry.project.projectKey) === comparisonKey
          : sessionId != null && entrySessions(entry).some((session) => session.id === sessionId),
      ),
    );
    if (targetSection) {
      setDeviceRevealNonce(pendingFocus.nonce);
      revealDeviceSection(targetSection);
    }
  }
  const toggleDeviceSection = useCallback((key: string) => {
    setInstantRevealDeviceKey(null);
    setCollapsedDevices((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const hasGroupLayer = mixedEntries.some((entry) => entry.kind !== 'session');
  const visibleSessionGroupKeys = useMemo<string[]>(() => {
    const keysFor = (entries: readonly MainListEntry[], scope: string) =>
      entries.flatMap((entry) => {
        if (entry.kind === 'dialogue-group') return [scope];
        if (entry.kind === 'plugin-group') return [`${PLUGINS_GROUP_KEY}:${scope}`];
        if (entry.kind === 'cindy-make-group') return [`${CINDY_MAKE_GROUP_KEY}:${scope}`];
        if (entry.kind === 'automations-group') return [`${AUTOMATIONS_GROUP_KEY}:${scope}`];
        if (entry.kind === 'im-group') return [`${IM_GROUP_KEY}:${scope}`];
        return [];
      });
    if (!deviceGroupingActive) {
      return keysFor(visibleMixedEntries, DIALOGUE_GROUP_ALL_KEY);
    }
    return deviceSections.flatMap((section) =>
      keysFor(section.entries, deviceSectionKey(section.deviceId)),
    );
  }, [deviceGroupingActive, visibleMixedEntries, deviceSections]);
  const allSessionGroupsCollapsed =
    visibleSessionGroupKeys.length === 0 ||
    visibleSessionGroupKeys.every((key) => collapsedDialogueGroups.has(key));
  const visibleAutomationGroupKeys = useMemo(
    () =>
      mixedEntries
        .filter(
          (entry): entry is Extract<MainListEntry, { kind: 'automation-group' }> =>
            entry.kind === 'automation-group',
        )
        .map((entry) => entry.group.id),
    [mixedEntries],
  );
  const legacyAutomationGroupKeys = useMemo(
    () =>
      new Map(
        mixedEntries.flatMap((entry) =>
          entry.kind === 'automation-group' && entry.group.legacyId
            ? [[entry.group.id, entry.group.legacyId] as const]
            : [],
        ),
      ),
    [mixedEntries],
  );
  const [
    allAutomationGroupsCollapsed,
    setAllAutomationGroupsCollapsed,
    isAutomationGroupCollapsed,
    setAutomationGroupCollapsed,
  ] = useAutomationGroupsCollapsed(
    visibleAutomationGroupKeys,
    filter.groupBy,
    legacyAutomationGroupKeys,
  );
  const allVisibleProjectGroupsCollapsed = mixedEntries.every(
    (entry) => entry.kind !== 'project' || collapsed.has(entry.project.projectKey),
  );
  const allVisibleWorktreeGroupsCollapsed = mixedEntries.every(
    (entry) =>
      entry.kind !== 'project' ||
      collapsed.has(entry.project.projectKey) ||
      (entry.worktreeGroups ?? []).every((group) => collapsedWorktrees.has(group.key)),
  );
  const allGroupsCollapsed =
    allVisibleProjectGroupsCollapsed &&
    allVisibleWorktreeGroupsCollapsed &&
    allSessionGroupsCollapsed &&
    allAutomationGroupsCollapsed;
  const hasDeviceLayer = deviceGroupingActive && deviceSections.length > 0;
  const allDevicesCollapsed =
    hasDeviceLayer &&
    deviceSections.every((section) => collapsedDevices.has(deviceSectionKey(section.deviceId)));
  const foldState: 'collapse-groups' | 'collapse-devices' | 'expand-all' | null = (() => {
    if (!hasGroupLayer && !hasDeviceLayer) return null;
    if (hasGroupLayer && !allGroupsCollapsed) return 'collapse-groups';
    if (hasDeviceLayer && !allDevicesCollapsed) return 'collapse-devices';
    return 'expand-all';
  })();
  const handleFoldAll = useCallback(() => {
    if (foldState === 'collapse-groups') {
      onCollapseAll();
      setDialogueCollapsed(visibleSessionGroupKeys, true);
      setWorktreeCollapsed(visibleWorktreeGroupKeys, true);
      setAllAutomationGroupsCollapsed(true);
      return;
    }
    if (foldState === 'collapse-devices') {
      setInstantRevealDeviceKey(null);
      setCollapsedDevices(
        new Set(deviceSections.map((section) => deviceSectionKey(section.deviceId))),
      );
      return;
    }
    setCollapsedDevices(new Set());
    onExpandAll();
    setDialogueCollapsed(visibleSessionGroupKeys, false);
    setWorktreeCollapsed(visibleWorktreeGroupKeys, false);
    setAllAutomationGroupsCollapsed(false);
  }, [
    foldState,
    deviceSections,
    visibleSessionGroupKeys,
    visibleWorktreeGroupKeys,
    onCollapseAll,
    onExpandAll,
    setDialogueCollapsed,
    setWorktreeCollapsed,
    setAllAutomationGroupsCollapsed,
  ]);
  const foldLabel =
    foldState === 'collapse-groups'
      ? hasDeviceLayer
        ? t('ccAgent.sidebar.foldAll.collapseProjects')
        : t('ccAgent.sidebar.foldAll.collapseGroups')
      : foldState === 'collapse-devices'
        ? t('ccAgent.sidebar.foldAll.collapseDevices')
        : t('ccAgent.sidebar.foldAll.expandAll');
  const FoldIcon = foldState === 'expand-all' ? ChevronsUpDown : ChevronsDownUp;
  const flattenedSessionsForSourceLabels = useMemo(() => {
    if (taskListMode === 'inbox' && inboxSessions) return inboxSessions;
    return [...projects.flatMap((project) => project.sessions), ...dialogues, ...unclassified];
  }, [taskListMode, inboxSessions, projects, dialogues, unclassified]);
  const dialogueSourceLabelMap = useMemo(
    () =>
      buildSessionSourceLabelMap(
        flattenedSessionsForSourceLabels,
        allKnownProjects,
        t('ccAgent.sidebar.dialogues'),
        t('settings.cindyMake.title'),
      ),
    [flattenedSessionsForSourceLabels, allKnownProjects, t],
  );

  const ownerStampForImport = useCallback(
    (deviceId: string | null) =>
      deviceId ? allProjectInfo.remote.get(deviceId)?.ownerStamp : allProjectInfo.local?.ownerStamp,
    [allProjectInfo],
  );

  const handleCancelProjectImport = useCallback(
    async (deviceId: string | null, importId: string) => {
      const ownerStamp = ownerStampForImport(deviceId);
      if (!ownerStamp) return;
      try {
        const cancelled = await cancelProjectImportJob(deviceId, importId, ownerStamp);
        if (!cancelled) {
          toast.error(t('projectSettings.importActions.cancelFailed'));
        }
      } catch {
        toast.error(t('projectSettings.importActions.cancelFailed'));
      }
    },
    [ownerStampForImport, t],
  );

  const handleDismissProjectImport = useCallback(
    async (deviceId: string | null, importId: string) => {
      const ownerStamp = ownerStampForImport(deviceId);
      if (!ownerStamp) return;
      try {
        const dismissed = await dismissProjectImportJob(deviceId, importId, ownerStamp);
        if (!dismissed) {
          toast.error(t('projectSettings.failed'));
        }
      } catch {
        toast.error(t('projectSettings.failed'));
      }
    },
    [ownerStampForImport, t],
  );

  const handleRetryProjectImport = useCallback(
    async (deviceId: string | null, job: ScopedProjectImportJob['job']) => {
      const ownerStamp = ownerStampForImport(deviceId);
      if (!ownerStamp) return;
      try {
        const retried = await retryProjectImportJob(deviceId, job, ownerStamp);
        if (!retried) {
          toast.error(t('projectSettings.createFailed'));
        }
      } catch (error) {
        if (extractIpcError(error)?.code !== 'MUTATION_CANCELLED') {
          toast.error(t('projectSettings.createFailed'));
        }
      }
    },
    [ownerStampForImport, t],
  );

  const renderProjectImportRows = (
    items: readonly ScopedProjectImportJob[],
    hideRemoteMachineLabel: boolean,
  ): ReactNode =>
    items.length > 0 ? (
      <div className="flex flex-col gap-1">
        {items.map(({ deviceId, job }) => {
          const remoteName = deviceId
            ? deviceDisplayName(
                deviceId,
                remoteDeviceIndex?.get(deviceId)?.name ?? cachedDeviceNames.get(deviceId),
                deviceNameSources,
              )
            : null;
          return (
            <ProjectImportRow
              key={`${deviceId ?? 'local'}:${job.id}`}
              deviceId={deviceId}
              deviceName={remoteName}
              hideRemoteMachineLabel={hideRemoteMachineLabel}
              job={job}
              onCancel={handleCancelProjectImport}
              onRetry={handleRetryProjectImport}
              onDismiss={handleDismissProjectImport}
            />
          );
        })}
      </div>
    ) : null;

  const hasMainListContent =
    (deviceGroupingActive && deviceSections.length > 0) ||
    allProjectKeysForOrder.length > 0 ||
    unclassified.length > 0 ||
    dialogues.length > 0 ||
    visibleProjectImports.length > 0 ||
    filter.isFilterActive;

  const projectEntriesByKey = useMemo(
    () =>
      new Map(
        mixedEntries.flatMap((entry) =>
          entry.kind === 'project' ? [[entry.project.projectKey, entry] as const] : [],
        ),
      ),
    [mixedEntries],
  );

  const renderProjectNode = (project: ProjectNodeData): ReactNode => {
    const entry = projectEntriesByKey.get(project.projectKey);
    const worktreeGroups = entry?.kind === 'project' ? entry.worktreeGroups : undefined;
    const directSessions = entry?.kind === 'project' ? entry.directSessions : undefined;
    return (
      <ProjectNode
        key={project.projectKey}
        project={project}
        worktreeGroups={worktreeGroups}
        directSessions={directSessions}
        collapsedWorktrees={collapsedWorktrees}
        onToggleWorktree={toggleWorktree}
        statusFilter={filter.status}
        isCollapsed={collapsed.has(project.projectKey)}
        collapsedAttentionTone={
          collapsed.has(project.projectKey) ? collapsedAttentionToneFor(project.sessions) : null
        }
        parentSectionCollapsed={false}
        lamp={lampAgg(project.sessions)}
        foldExemptSessionIds={
          lampFoldExemptIds.size > 0 && project.sessions.some((session) => lampFoldExemptIds.has(session.id))
            ? lampFoldExemptIds
            : undefined
        }
        activeSessionId={
          project.sessions.some((session) => session.id === activeSessionId)
            ? activeSessionId
            : undefined
        }
        runningSessionIds={runningSessionIds}
        attachedSessionIds={attachedSessionIds}
        notifications={notifications}
        scheduleSessionIndex={scheduleSessionIndex}
        selectedSessionIds={selectedSessionIds}
        disableSessionCollapse={disableSessionCollapse}
        hideRemoteMachineLabel={deviceGroupingActive}
        onToggle={onToggleProject}
        onSettings={onSettings}
        onRenameProject={onRenameProject}
        onSessionClick={onSessionClick}
        onAction={onAction}
        onRename={onRename}
        onTogglePin={onTogglePin}
        onMoveSession={onMoveSession}
        projectOptions={projectOptions}
        onScheduleAction={onScheduleAction}
        sessionVariant={mainSessionVariant}
        onCreateInProject={onCreateInProject}
        onOpenConversationSearch={onOpenConversationSearch}
        onOpenInExplorer={onOpenInExplorer}
        onBrowseFiles={onBrowseFiles}
        onArchiveAll={onArchiveAll}
      />
    );
  };

  const renderNonProjectEntry = (
    entry: MainListEntry,
    dialogueGroupKey: string,
    dialogueDeviceTarget?: DialogueDeviceTarget | null,
  ): ReactNode => {
    if (entry.kind === 'session' || entry.kind === 'automation-group') {
      return (
        <SessionEntryRows
          key={entry.kind === 'session' ? sessionRowKey(entry.session) : `automation-group:${entry.group.id}`}
          entries={[entry]}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={notifications}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          automationGroupCollapsed={isAutomationGroupCollapsed}
          onAutomationGroupCollapsedChange={setAutomationGroupCollapsed}
          foldExemptSessionIds={lampFoldExemptIds}
          sourceLabelMap={dialogueSourceLabelMap}
          hideRemoteIcon={deviceGroupingActive}
          sessionVariant={mainSessionVariant}
          showFirstDivider={false}
        />
      );
    }
    if (entry.kind === 'automations-group' || entry.kind === 'im-group' || entry.kind === 'plugin-group') {
      const isPlugin = entry.kind === 'plugin-group';
      const isIm = entry.kind === 'im-group';
      const GroupIcon = isPlugin ? Puzzle : isIm ? MessageCircle : Timer;
      const groupKey = `${isPlugin ? PLUGINS_GROUP_KEY : isIm ? IM_GROUP_KEY : AUTOMATIONS_GROUP_KEY}:${dialogueGroupKey}`;
      const isCollapsed = collapsedDialogueGroups.has(groupKey);
      return (
        <SessionGroupNode
          key={`${entry.kind}:${dialogueGroupKey}`}
          sessions={entry.sessions}
          lamp={lampAgg(entry.sessions)}
          foldExemptSessionIds={lampFoldExemptIds}
          groupTitle={t(isPlugin ? 'sidebar.tabs.plugins' : isIm ? 'ccAgent.sidebar.filterGroupBy.im' : 'ccAgent.layout.automations')}
          groupIcon={<GroupIcon size={15} strokeWidth={1.8} className="shrink-0" aria-hidden />}
          collapsed={isCollapsed}
          onToggle={() => setDialogueCollapsed([groupKey], !isCollapsed)}
          isCreateDisabled={false}
          parentSectionCollapsed={false}
          disableSessionCollapse={disableSessionCollapse}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={notifications}
          scheduleSessionIndex={scheduleSessionIndex}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          hideRemoteIcon={deviceGroupingActive}
          sessionVariant={mainSessionVariant}
        />
      );
    }
    if (entry.kind === 'dialogue-group' || entry.kind === 'cindy-make-group') {
      const isMake = entry.kind === 'cindy-make-group';
      const groupKey = isMake ? `${CINDY_MAKE_GROUP_KEY}:${dialogueGroupKey}` : dialogueGroupKey;
      const isCollapsed = collapsedDialogueGroups.has(groupKey);
      const targetDeviceOffline = Boolean(
        dialogueDeviceTarget && !remoteDeviceIndex?.get(dialogueDeviceTarget.deviceId)?.online,
      );
      const createDisabled =
        (dialogueDeviceTarget === undefined ? isCreateDialogueDisabled : false) ||
        targetDeviceOffline;
      const canCreateMake = entry.sessions.some((session) => !session.deviceLinkDeviceId);
      const actionSessions = isMake
        ? entry.sessions
        : dialogueGroupActionSessions(dialogueActionSessions, {
            groupAutomation: filter.groupAutomation,
            groupIm: filter.groupIm,
            scheduleSessionIndex,
          }).filter(
            (session) =>
              dialogueDeviceTarget === undefined ||
              (session.deviceLinkDeviceId ?? null) === (dialogueDeviceTarget?.deviceId ?? null),
          );
      return (
        <SessionGroupNode
          key={`${entry.kind}:${dialogueGroupKey}`}
          sessions={entry.sessions}
          lamp={lampAgg(entry.sessions)}
          foldExemptSessionIds={lampFoldExemptIds}
          groupTitle={isMake ? t('settings.cindyMake.title') : undefined}
          headerMenu={
            isMake ? undefined : (
              <DialogueGroupMenu
                sessions={actionSessions}
                statusFilter={filter.status}
                onSearch={() => onSearchDialogues(actionSessions)}
                onArchiveAll={() => onArchiveAllDialogues(actionSessions)}
              />
            )
          }
          groupIcon={
            isMake ? (
              <Hammer size={15} strokeWidth={1.8} className="shrink-0" aria-hidden />
            ) : undefined
          }
          collapsed={isCollapsed}
          onToggle={() => setDialogueCollapsed([groupKey], !isCollapsed)}
          onCreateDialogue={
            isMake
              ? canCreateMake
                ? () => setMakeCreateOpen(true)
                : undefined
              : () => onCreateDialogue(dialogueDeviceTarget)
          }
          createLabel={isMake ? t('settings.cindyMake.create.title') : undefined}
          isCreateDisabled={isMake ? false : createDisabled}
          createDisabledReason={
            targetDeviceOffline ? t('ccAgent.remoteSession.actionsUnavailable') : undefined
          }
          parentSectionCollapsed={false}
          disableSessionCollapse={disableSessionCollapse}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={notifications}
          scheduleSessionIndex={scheduleSessionIndex}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onAction}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          hideRemoteIcon={deviceGroupingActive}
          sessionVariant={mainSessionVariant}
        />
      );
    }
    return null;
  };

  return (
    <div className="flex flex-col gap-0.5 w-full">
      <SidebarScrollAnchorProbe tracker={scrollAnchor} />
      {makeCreateOpen && (
        <Suspense fallback={null}>
          <CindyMakeCreateDialog onOpenChange={setMakeCreateOpen} />
        </Suspense>
      )}
      <MainListScopeHeader
        onLocateSession={onLocateSession}
        filter={filter}
        allKnownProjects={allKnownProjects}
        displayedProjectKeysRef={displayedProjectKeysRef ?? renderedProjectKeysRef}
        dialogueCount={dialogueCount}
        pluginHarnesses={pluginHarnesses}
        hasRemoteDevices={deviceGroupingAvailable}
        fold={
          taskListMode === 'tasks' && hasMainListContent && foldState !== null
            ? {
                label: foldLabel,
                Icon: FoldIcon,
                onClick: handleFoldAll,
                disabled: projectNodesToggleDisabled && !hasDeviceLayer && !hasGroupLayer,
              }
            : null
        }
      />
      {taskListMode === 'tasks' && hasMainListContent ? (
        <div className="relative flex flex-col gap-1 pt-1 pr-0 pl-3">
          {!deviceGroupingActive &&
            visibleMixedEntries
              .filter((entry) => entry.kind === 'cindy-make-group')
              .map((entry) => renderNonProjectEntry(entry, DIALOGUE_GROUP_ALL_KEY))}
          {!deviceGroupingActive ? (
            <UnclassifiedSection
              sessions={unclassified.filter((session) => !isCindyMakeFamilySource(session.source))}
              hidden={unclassifiedHidden}
              activeSessionId={activeSessionId}
              runningSessionIds={runningSessionIds}
              attachedSessionIds={attachedSessionIds}
              notifications={notifications}
              scheduleSessionIndex={scheduleSessionIndex}
              selectedSessionIds={selectedSessionIds}
              onSessionClick={onSessionClick}
              onAction={onAction}
              onRename={onRename}
              onTogglePin={onTogglePin}
              onMoveSession={onMoveSession}
              projectOptions={projectOptions}
              onScheduleAction={onScheduleAction}
              sessionVariant={mainSessionVariant}
            />
          ) : null}
          {customProjectOrder && !deviceGroupingActive ? (
            <>
              {renderProjectImportRows(visibleProjectImports, false)}
              <SortableList
                items={visibleProjectNodes}
                getId={getProjectId}
                onReorder={(newOrder) =>
                  handleReorder(newOrder, {
                    visibleBefore: visibleProjectNodes.map(getProjectId),
                    collapsedEntries: projectsOverflow && !showAllProjects ? mixedEntries : undefined,
                  })
                }
                onReorderMove={(move: SortableReorderMove) =>
                  handleReorder(move.newOrderIds, {
                    visibleBefore: visibleProjectNodes.map(getProjectId),
                    collapsedEntries: projectsOverflow && !showAllProjects ? mixedEntries : undefined,
                    move,
                  })
                }
                disabled={!projectDragEnabled}
                reducedMotion={reducedMotion}
                handle={MANUAL_PROJECT_SORT_HANDLE}
                filter={MANUAL_PROJECT_SORT_FILTER}
                className="flex flex-col gap-1"
                renderItem={(project) => renderProjectNode(project)}
              />
              {visibleMixedEntries
                .filter((entry) => entry.kind !== 'project' && entry.kind !== 'cindy-make-group')
                .map((entry) => renderNonProjectEntry(entry, DIALOGUE_GROUP_ALL_KEY))}
            </>
          ) : deviceGroupingActive ? (
            <div className="flex flex-col gap-1">
              {deviceSections.map((section, sectionIndex) => {
                const key = deviceSectionKey(section.deviceId);
                const prevSection = sectionIndex > 0 ? deviceSections[sectionIndex - 1] : undefined;
                const prevExpandedWithContent =
                  prevSection !== undefined &&
                  prevSection.entries.length > 0 &&
                  !collapsedDevices.has(deviceSectionKey(prevSection.deviceId));
                const device = section.deviceId
                  ? remoteDeviceIndex?.get(section.deviceId)
                  : undefined;
                const name = section.deviceId
                  ? deviceDisplayName(section.deviceId, device?.name ?? cachedDeviceNames.get(section.deviceId), deviceNameSources)
                  : t('ccAgent.sidebar.deviceGroup.local');
                const online = section.deviceId ? (device?.online ?? false) : true;
                const sectionCollapsed = collapsedDevices.has(key);
                const sectionLamp = lampAgg(section.entries.flatMap(entrySessions));
                const hasDeviceActions = Boolean(onCreateProject || section.deviceId);
                const showDeviceTrailingStatus =
                  !online || Boolean(sectionCollapsed && (sectionLamp.running || sectionLamp.dotTone));
                return (
                  <div key={key} className={cn('flex flex-col', prevExpandedWithContent && 'mt-2')}>
                    <DeviceSectionHeader
                      deviceId={section.deviceId}
                      name={name}
                      createProjectDisabled={!online}
                      sessionVariant={mainSessionVariant}
                      onCreateProject={
                        onCreateProject
                          ? () => onCreateProject(
                              section.deviceId ? { deviceId: section.deviceId, deviceName: name } : null,
                            )
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        onClick={() => toggleDeviceSection(key)}
                        aria-expanded={!sectionCollapsed}
                        aria-label={
                          sectionCollapsed
                            ? t('ccAgent.sidebar.deviceGroup.expand')
                            : t('ccAgent.sidebar.deviceGroup.collapse')
                        }
                        className={cn(
                          'flex h-6 min-w-0 flex-1 items-center gap-1 rounded-full pl-3',
                          mainSessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
                          'text-[var(--cmd-palette-item-meta)] transition-colors hover:text-[var(--sidebar-nav-text)]',
                        )}
                      >
                        <LinkedDeviceIcon
                          deviceId={section.deviceId ?? 'self'}
                          size={12}
                          className={cn('mr-0.5', !online && 'opacity-50')}
                        />
                        <span className="min-w-0 truncate text-11 font-medium tracking-[0.01em]">{name}</span>
                        {sectionCollapsed ? (
                          <ChevronRight
                            size={11}
                            strokeWidth={2}
                            className="shrink-0 opacity-75"
                            aria-hidden
                          />
                        ) : (
                          <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
                        )}
                        {showDeviceTrailingStatus && (
                          <span
                            className={cn(
                              'ml-auto flex shrink-0 items-center gap-0.5',
                              hasDeviceActions && [
                                'transition-opacity duration-[var(--motion-fast)] motion-reduce:transition-none',
                                'group-hover/device-header:w-0 group-hover/device-header:overflow-hidden group-hover/device-header:opacity-0',
                                'group-has-[[data-device-header-action]:focus-visible]/device-header:w-0 group-has-[[data-device-header-action]:focus-visible]/device-header:overflow-hidden group-has-[[data-device-header-action]:focus-visible]/device-header:opacity-0',
                              ],
                            )}
                          >
                            {!online && (
                              <span
                                className={cn(
                                  'shrink-0 text-11 font-medium text-[var(--cmd-palette-item-meta)]',
                                  sectionCollapsed && (sectionLamp.running || sectionLamp.dotTone) && 'mr-1',
                                )}
                              >
                                {t('ccAgent.sidebar.deviceGroup.offline')}
                              </span>
                            )}
                            {sectionCollapsed && sectionLamp.running && (
                              <SidebarRightStatusIndicator kind="running" isActive={false} />
                            )}
                            {sectionCollapsed && sectionLamp.dotTone && (
                              <SidebarRightStatusIndicator
                                kind={sectionLamp.dotTone}
                                isActive={false}
                              />
                            )}
                          </span>
                        )}
                      </button>
                    </DeviceSectionHeader>
                    <SectionCollapse
                      collapsed={sectionCollapsed}
                      className={instantRevealDeviceKey === key ? 'duration-0' : undefined}
                      innerClassName={instantRevealDeviceKey === key ? 'duration-0' : undefined}
                    >
                      <div
                        className={cn(
                          'flex flex-col gap-1',
                          section.entries.length > 0 && 'pt-1',
                        )}
                      >
                        {(() => {
                          const sectionView = collapseEntries(
                            section.entries,
                            expandedDeviceSections.has(key),
                          );
                          const collapsedEntries =
                            sectionView.isOverflowing && !expandedDeviceSections.has(key)
                              ? section.entries
                              : undefined;
                          const sectionDialogueTarget = section.deviceId
                            ? { deviceId: section.deviceId, deviceName: name }
                            : null;
                          const sectionProjects = sectionView.visibleEntries
                            .filter(
                              (entry): entry is Extract<MainListEntry, { kind: 'project' }> =>
                                entry.kind === 'project',
                            )
                            .map((entry) => entry.project);
                          const sectionImports = visibleProjectImports.filter(
                            (item) => item.deviceId === section.deviceId,
                          );
                          const sectionCustomProjectOrder =
                            filter.groupBy === 'project' &&
                            (deviceProjectOrders.get(section.deviceId)?.projectOrder ??
                              displayedProjectOrder.projectOrder) === 'custom';
                          return (
                            <>
                              {renderProjectImportRows(sectionImports, true)}
                              {sectionCustomProjectOrder ? (
                                <>
                                  {sectionView.visibleEntries
                                    .filter((entry) => entry.kind === 'cindy-make-group')
                                    .map((entry) =>
                                      renderNonProjectEntry(entry, key, sectionDialogueTarget),
                                    )}
                                  <SortableList
                                    items={sectionProjects}
                                    getId={getProjectId}
                                    onReorder={(newOrder) =>
                                      handleReorder(newOrder, {
                                        visibleBefore: sectionProjects.map(getProjectId),
                                        collapsedEntries,
                                        deviceId: section.deviceId,
                                      })
                                    }
                                    onReorderMove={(move: SortableReorderMove) =>
                                      handleReorder(move.newOrderIds, {
                                        visibleBefore: sectionProjects.map(getProjectId),
                                        collapsedEntries,
                                        move,
                                        deviceId: section.deviceId,
                                      })
                                    }
                                    disabled={!sectionCustomProjectOrder}
                                    reducedMotion={reducedMotion}
                                    handle={MANUAL_PROJECT_SORT_HANDLE}
                                    filter={MANUAL_PROJECT_SORT_FILTER}
                                    className="flex flex-col gap-1"
                                    renderItem={(project) => renderProjectNode(project)}
                                  />
                                  {sectionView.visibleEntries
                                    .filter(
                                      (entry) =>
                                        entry.kind !== 'project' &&
                                        entry.kind !== 'cindy-make-group',
                                    )
                                    .map((entry) =>
                                      renderNonProjectEntry(entry, key, sectionDialogueTarget),
                                    )}
                                </>
                              ) : (
                                sectionView.visibleEntries.map((entry) =>
                                  entry.kind === 'project'
                                    ? renderProjectNode(entry.project)
                                    : renderNonProjectEntry(entry, key, sectionDialogueTarget),
                                )
                              )}
                              {sectionView.isOverflowing && (
                                <ShowAllEntriesButton
                                  count={sectionView.totalCount}
                                  onClick={() =>
                                    setExpandedDeviceSections((prev) => new Set(prev).add(key))
                                  }
                                />
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </SectionCollapse>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {renderProjectImportRows(visibleProjectImports, false)}
              {visibleMixedEntries
                .filter((entry) => entry.kind !== 'cindy-make-group')
                .map((entry) =>
                  entry.kind === 'project'
                    ? renderProjectNode(entry.project)
                    : renderNonProjectEntry(entry, DIALOGUE_GROUP_ALL_KEY),
                )}
            </div>
          )}
          {!deviceGroupingActive && projectsOverflow && (
            <ShowAllEntriesButton count={projectsTotal} onClick={() => setShowAllProjects(true)} />
          )}
        </div>
      ) : null}
      {taskListMode === 'inbox' && visibleProjectImports.length > 0 && (
        <div className="px-3 pt-1 pb-1">
          {renderProjectImportRows(visibleProjectImports, false)}
        </div>
      )}
      {taskListMode === 'inbox' && inboxSessions && (
        <TaskInbox
          now={inboxNow}
          sessions={inboxSessions}
          contentFiltered={sidebarNarrowFilterCount(filter) > 0}
          isTeammateTask={isInboxTeammateTask}
          healthAlerts={inboxHealthAlerts}
          onHealthAlertAction={onInboxHealthAlertAction}
          onDismissHealthAlert={onDismissInboxHealthAlert}
          healthAlertsDefaultExpanded={inboxHealthAlertsDefaultExpanded}
          localUrgentSessionIds={inboxLocalUrgentSessionIds}
          priorityContext={inboxPriorityContext ?? priorityContext}
          activeSessionId={activeSessionId}
          runningSessionIds={runningSessionIds}
          attachedSessionIds={attachedSessionIds}
          notifications={inboxPriorityContext?.attentionSessionIds ?? notifications}
          selectedSessionIds={selectedSessionIds}
          onSessionClick={onSessionClick}
          onAction={onInboxAction ?? onAction}
          completionSettlement={inboxCompletionSettlement}
          onRename={onRename}
          onTogglePin={onTogglePin}
          onMoveSession={onMoveSession}
          projectOptions={projectOptions}
          onScheduleAction={onScheduleAction}
          sourceLabelMap={dialogueSourceLabelMap}
          sessionVariant={mainSessionVariant}
        />
      )}
    </div>
  );
}

export function SessionGroupNode({
  sessions,
  lamp,
  foldExemptSessionIds,
  collapsed,
  onToggle,
  headerMenu,
  onCreateDialogue,
  groupIcon,
  groupTitle,
  createLabel,
  isCreateDisabled,
  createDisabledReason,
  parentSectionCollapsed,
  disableSessionCollapse,
  activeSessionId,
  navigationActiveSessionId,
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
  hideRemoteIcon = false,
  sessionVariant,
}: {
  sessions: Session[];
  lamp?: SessionLampAggregate;
  foldExemptSessionIds?: ReadonlySet<string>;
  collapsed: boolean;
  onToggle: () => void;
  headerMenu?: ReactNode;
  groupIcon?: ReactNode;
  groupTitle?: string;
  createLabel?: string;
  onCreateDialogue?: () => void;
  isCreateDisabled: boolean;
  createDisabledReason?: string;
  parentSectionCollapsed: boolean;
  disableSessionCollapse: boolean;
  activeSessionId?: string;
  navigationActiveSessionId?: string | null;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  hideRemoteIcon?: boolean;
  sessionVariant: 'text' | 'list';
}) {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const restoreHeaderFocusOnClose = useRef(false);
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  useExpandLocatedGroup(collapsed, sessions, onToggle);
  const showRunning = collapsed && lamp?.running;
  return (
    <div className="relative flex w-full select-none flex-col" data-no-drag>
      <div
        ref={headerRef}
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        onClick={onToggle}
        onContextMenu={
          headerMenu ? (event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenuPos({ x: event.clientX, y: event.clientY });
          } : undefined
        }
        onKeyDown={(e) => {
          if (headerMenu && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setMenuPos({ x: rect.left, y: rect.bottom });
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className={cn(
          'group flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-full pl-3',
          sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
          'text-sm font-normal text-[var(--sidebar-list-muted)]',
          'transition-colors hover:bg-sidebar-item-hover',
        )}
      >
        <span
          className={cn(
            'inline-flex shrink-0',
            showRunning
              ? 'text-[var(--status-bar-accent)] session-status-breathing'
              : 'text-[var(--sidebar-list-muted)]',
          )}
        >
          {groupIcon ?? <MessagesSquare size={15} strokeWidth={1.8} aria-hidden />}
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 shrink truncate">
            {groupTitle ?? t('ccAgent.sidebar.dialogues')}
          </span>
          <Chevron
            size={13}
            strokeWidth={2}
            aria-hidden
            className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100"
          />
        </div>
        {onCreateDialogue ? (
          <div className="group/slot relative ml-auto flex h-6 shrink-0 items-center justify-end">
            <div className="grid h-6 grid-cols-[max-content] items-center justify-items-end">
              {collapsed && lamp?.dotTone ? (
                <div
                  className={cn(
                    'col-start-1 row-start-1 flex items-center gap-1',
                    'transition-opacity duration-[var(--motion-fast)]',
                    'group-hover:w-0 group-hover:overflow-hidden group-hover:opacity-0',
                    'group-focus-within/slot:w-0 group-focus-within/slot:overflow-hidden group-focus-within/slot:opacity-0',
                  )}
                >
                  <SidebarRightStatusIndicator kind={lamp.dotTone} isActive={false} />
                </div>
              ) : null}
              <div
                aria-hidden
                className="invisible col-start-1 row-start-1 hidden h-6 items-center gap-0.5 group-hover:flex group-focus-within/slot:flex"
              >
                <span className="size-5 shrink-0" />
              </div>
              <div
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className={cn(
                  'absolute right-0 top-0 flex h-6 items-center gap-0.5',
                  'pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)]',
                  'group-hover:pointer-events-auto group-hover:opacity-100',
                  'focus-within:pointer-events-auto focus-within:opacity-100',
                )}
              >
                <SidebarIconButton
                  icon={SquarePen}
                  label={createDisabledReason ?? createLabel ?? t('ccAgent.sidebar.newDialogue')}
                  disabled={isCreateDisabled}
                  onClick={onCreateDialogue}
                  className={cn(
                    'size-5 text-sidebar-action-icon hover:text-foreground [&>svg]:size-3.5',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                  )}
                />
              </div>
            </div>
          </div>
        ) : (
          collapsed &&
          lamp?.dotTone && (
            <div className="ml-auto flex h-6 shrink-0 items-center justify-end">
              <SidebarRightStatusIndicator kind={lamp.dotTone} isActive={false} />
            </div>
          )
        )}
      </div>
      <SectionCollapse collapsed={collapsed} data-no-drag>
        <div className="flex flex-col gap-0.5 pt-0.5">
          <SessionEntryList
            sessions={sessions}
            activeSessionId={activeSessionId}
            navigationActiveSessionId={navigationActiveSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            scheduleSessionIndex={scheduleSessionIndex}
            selectedSessionIds={selectedSessionIds}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            collapsible
            collapseLimit={getProjectSessionCollapseLimit()}
            disableCollapse={disableSessionCollapse}
            foldExemptSessionIds={foldExemptSessionIds}
            sectionCollapsed={parentSectionCollapsed || collapsed}
            hideRemoteIcon={hideRemoteIcon}
            sessionVariant={sessionVariant}
          />
        </div>
      </SectionCollapse>
      {headerMenu && (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => { if (!open) setMenuPos(null); }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              style={{
                position: 'fixed', left: menuPos?.x ?? 0, top: menuPos?.y ?? 0,
                width: 0, height: 0, pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={2}
            className="min-w-[160px]"
            onEscapeKeyDown={() => { restoreHeaderFocusOnClose.current = true; }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (restoreHeaderFocusOnClose.current || document.activeElement === document.body) {
                headerRef.current?.focus();
              }
              restoreHeaderFocusOnClose.current = false;
            }}
            onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
          >
            {headerMenu}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
