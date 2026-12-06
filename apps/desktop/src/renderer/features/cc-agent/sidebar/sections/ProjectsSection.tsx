import { deviceDisplayName } from '@/lib/deviceName';
import { isCindyMakeFamilySource } from '../../../../../shared/cindyMakeMerge';
/**
 * ProjectsSection — Sidebar 中部的 Projects 段
 * ---------------------------------------------------------------------------
 * Projects 段视觉规格：
 *   - Section 容器：vertical layout, gap 2
 *   - Section Title：padding [0, 12, 0, 24], height 24, space_between
 *     · 左：文字 "Projects" Inter 14 / 600 #262626 (Light) / #f5f0e8 (Dark)
 *       （2026-04-20 修订对齐设计稿；与 PinnedSection 同色）
 *       旁边的单箭头只负责收起 / 展开整个 Projects 列表，项目标题本身仍显示。
 *     · 右：Toggle All Button + Sidebar filter button
 *       Toggle All 保留原行为：收起 / 展开每个 ProjectNode 下面的会话，项目行仍显示。
 *   - Projects Tree：padding [4, 12, 0, 12], gap 4
 *     · 包含 UnclassifiedSection（若有）+ ProjectNode 列表
 *
 * ProjectNode 的展开折叠由父层受控；段级收起是本组件内的纯 UI 状态。
 * 完全没有 project / 未分类 / 对话时仍渲染范围标题行(2026-08-13 第 4 轮
 * review P1:段头恒在),列表树不画。
 *
 * 拖拽：projectOrder === 'custom' 且按项目分组时由 SortableList 接管。只从
 *   项目标题行 (`data-project-header`) 起手；子任务区 `data-no-drag`，标题行内
 *   按钮走 filter。不要把 handle 自己写进 filter，否则整行没有可拖热区。
 *   任务排序 (sortBy) 仍作用于组内任务与项目之后的散排对话。落定后写回
 *   manualProjectOrder。
 */

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import {
  projectOrderWriteLedger,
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
import { useSidebarHierarchy } from '@/hooks/useSidebarHierarchy';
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
  type MainListDeviceSection,
  type MainListEntry,
  type MainListPriorityContext,
  type ViewedPriorityHoldState,
} from '../../lib/mainListModel';
import { useMainListEntries } from '../../hooks/useMainListEntries';
import { sidebarPriorityContext } from '../../lib/sidebarPriorityContext';
import { useViewedPriorityHold } from '../../hooks/useViewedPriorityHold';
import { projectKeyComparisonKey } from '../../lib/projectGrouping';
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

const CindyMakeCreateDialog = lazy(() =>
  import('@/components/cindy-make/CindyMakeCreateDialog').then((module) => ({
    default: module.CindyMakeCreateDialog,
  })),
);

/** 手动排序只从项目标题行起手。点击折叠仍走标题行；SortableJS 的
 *  fallbackTolerance + ignoreNextClick 把点击和拖拽分开。 */
const MANUAL_PROJECT_SORT_HANDLE = '[data-project-header]';

/** 标题行里的按钮、以及子任务区,都不能当成"拖整个项目"的起点。 */
const MANUAL_PROJECT_SORT_FILTER = 'button, input, textarea, select, a, [data-no-drag]';

/** 设备段折叠/对话组折叠共用的段 key:本机段 'local',远程段用 deviceId。 */
const deviceSectionKey = (deviceId: string | null) => deviceId ?? 'local';

// 优先级排序的「看的时候钉住;只有从完成未读切走才置顶」是模块生命周期内的展示态,
// 不落盘。放模块级而不是组件 ref:ProjectsSection 重挂(含 React Strict Mode
// 双挂)不能丢掉正在看的档位,否则看的过程中会跳到其余档。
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

/** 顶层条目折叠的「显示全部 N 项」页脚(单段路径与设备分组的每段共用同一份样式)。 */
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
  unclassified: Session[];
  /** Same device/content scope, including archived tasks, for the standalone inbox mode. */
  inboxSessions?: readonly Session[];
  inboxNow?: number;
  /** Inbox: whether a task belongs to a teammate (the task list's teammate-filter test). */
  isInboxTeammateTask?: (session: Session) => boolean;
  /** Inbox: aggregated environment health alerts rendered at the top of TaskInbox. */
  inboxLocalUrgentSessionIds?: ReadonlySet<string>;
  inboxPriorityContext?: MainListPriorityContext;
  onInboxAction?: TaskInboxProps['onAction'];
  inboxHealthAlerts?: readonly EnvironmentHealthAlert[];
  onInboxHealthAlertAction?: (action: EnvironmentHealthAction, alert: EnvironmentHealthAlert) => void;
  onDismissInboxHealthAlert?: (fingerprint: string) => void;
  inboxHealthAlertsDefaultExpanded?: boolean;
  /** 已经按 filter.projects 过滤后、仅会被渲染的 Project 子集。 */
  projects: ProjectNodeData[];
  /**
   * 无项目归属(workspaceKind dialogue)的可见会话(D 期混排)。
   * 与项目行按同一口径混排;「对话归为一组」开启时收进对话组行。
   */
  dialogues: Session[];
  /** Full dialogue membership, including pinned rows, for group menu actions. */
  dialogueActionSessions?: readonly Session[];
  /**
   * 未经过用户筛选、但已排除“从侧栏移除”项目的候选集。
   * 用于 SidebarFilterPopover 与来源标签；隐藏项目不能从这些入口泄漏。
   */
  allKnownProjects: ProjectNodeData[];
  /** 项目筛选前的无项目任务数,供菜单「对话」选项用。 */
  dialogueCount?: number;
  /** 当前范围内任务用到的插件 Harness,供菜单的 Harness 筛选列出。 */
  pluginHarnesses?: readonly SidebarPluginHarness[];
  /**
   * 原始项目全集的规范 key。手动排序以此为 baseline，保证隐藏项目的
   * 位置记忆不会因用户拖动其它可见项目而被 GC。
   */
  allProjectKeysForOrder: readonly string[];
  /** F-PJ-10：filter 完整对象传给 Popover；段内不直接读取，仅透传给子组件。 */
  filter: UseSidebarFilterReturn;
  collapsed: Set<string>;
  isAllCollapsed: boolean;
  activeSessionId?: string;
  /**
   * 当前注视中的任务(files 路由下 activeSessionId 为空,回落到被浏览文件所属任务)。
   * 优先级排序用它钉住打开时的档位;只有从完成未读切走才置顶。
   */
  viewedSessionId?: string;
  /**
   * 折叠侧栏已经用同一次时钟投影好的优先级上下文。传入后展开列表直接使用，
   * 不再自己调用 Date.now() 做第二次 held / recently viewed 投影。
   */
  priorityContext?: MainListPriorityContext;
  /** 与 priorityContext 同一次投影的 hold，由展开列表在 layout 提交回模块状态。 */
  priorityHold?: ViewedPriorityHoldState;
  runningSessionIds: ReadonlySet<string>;
  /** /ctr 接管中的 sessionIds — SessionItem 用来切换左侧 icon */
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
  /** 在设备行指定的电脑上打开新建项目表单；null 表示本机。 */
  onCreateProject?: (deviceTarget: DialogueDeviceTarget | null) => void;
  /** delayed-create:在该 project 的 workingDir 下进 transient draft route。
   *  父层 wrapper 会处理"预填 workingDir 到 newMakerDraft store + navigate('/cc-agent/new')"。
   *  vendor 由用户在 NewMakerDraftRoute 内的 VendorSegmentedSwitcher 决定(读 draft.vendor)。 */
  onCreateInProject: (project: ProjectNodeData) => void;
  /** 用当前 project 锁定全局对话搜索入口。 */
  onOpenConversationSearch: (project: ProjectNodeData) => void;
  /** 在系统文件管理器中打开 project 的 workingDir。 */
  onOpenInExplorer: (workingDir: string) => void;
  /** 进入 workdir 文件浏览模式 (vscode-style file tree + body viewer)。 */
  onBrowseFiles: (project: ProjectNodeData) => void;
  /** 右键菜单 → 归档该 project 下所有非执行中的 session（带二次确认）。 */
  onArchiveAll: (project: ProjectNodeData) => void;
  /** 专属对话菜单使用完整组成员，不受组内折叠条数影响。 */
  onSearchDialogues: (sessions: readonly Session[]) => void;
  onArchiveAllDialogues: (sessions: readonly Session[]) => void;
  /**
   * E 期「按设备分组」:远程设备的展示顺序与名称/在线状态(设备切换栏同源)。
   * 含断线缓存设备；null / 空 map = 没有可选远程设备 → 设备分组选项隐藏、不切段。
   */
  remoteDeviceIndex?: ReadonlyMap<string, { name: string; online: boolean }> | null;
  /**
   * 「对话」组行右侧的新建入口(与项目行 SquarePen 等位):新建不绑项目的对话任务。
   * 按设备分组时对话组隶属于某个设备段,这里显式给出该段的设备作为创建目标
   * (null = 本机段),不再让上层按当前机器作用域猜(2026-08-12 用户裁决);
   * 不分组时不传,沿用上层的作用域推断。
   */
  onCreateDialogue: (deviceTarget?: DialogueDeviceTarget | null) => void;
  /** 对话设备解析在途时禁用新建(与旧对话段 createDisabled 同语义)。 */
  isCreateDialogueDisabled?: boolean;
}

export function ProjectsSection({
  unclassified,
  inboxSessions,
  inboxNow,
  isInboxTeammateTask,
  inboxLocalUrgentSessionIds,
  inboxPriorityContext,
  onInboxAction,
  inboxHealthAlerts,
  onInboxHealthAlertAction,
  onDismissInboxHealthAlert,
  inboxHealthAlertsDefaultExpanded,
  projects,
  dialogues,
  dialogueActionSessions = dialogues,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses,
  allProjectKeysForOrder,
  filter,
  collapsed,
  activeSessionId,
  viewedSessionId,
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
  onCreateDialogue,
  isCreateDialogueDisabled = false,
}: ProjectsSectionProps) {
  const { t } = useTranslation();
  const remoteDevices = useRemoteDevices();
  // 分组索引会排除断线设备；已有缓存条目的段头仍需读取设备名，并跟随改名更新。
  const cachedDeviceNames = useMemo(
    () => new Map(remoteDevices.map((device) => [device.deviceId, device.deviceName])),
    [remoteDevices],
  );
  const localPlatform = window.electronAPI.platform;
  const projectComparisonKey = useCallback(
    (projectKey: string) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
    [localPlatform],
  );
  const reducedMotion = useReducedMotion();
  const selectedMachineForOrder = useEffectiveSelectedMachineId();
  const localHostProjectOrder = useLocalHostProjectOrder();
  const remoteHostProjectOrders = useRemoteHostProjectOrders(selectedMachineForOrder);
  // 主列表显示形态(B 期):text 紧凑行 / list 满宽两行卡。独立于置顶段的三态设置。
  const { mode: taskListMode } = useTaskListMode();
  const { mode: mainViewMode } = useSidebarMainViewMode();
  const { enabled: strongerHierarchy } = useSidebarHierarchy();
  const mainSessionVariant: 'text' | 'list' = mainViewMode === 'list' ? 'list' : 'text';
  // SortableList 只在自定义项目顺序且按项目分组时挂载。
  // 超过 20 项折叠溢出时仍保持可拖，落定后把被拖项精确并回全量顺序，保留折叠项原序。
  const projectOrderScope = useMemo(
    () => projectOrderWriteScopeForSelection(selectedMachineForOrder),
    [selectedMachineForOrder],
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
  const customProjectOrder =
    filter.groupBy === 'project' && displayedProjectOrder.projectOrder === 'custom';
  const projectDragEnabled = customProjectOrder;
  const projectKeysForOrderBaseline = allProjectKeysForOrder;
  // 段级收起已随「全部任务 = 范围下拉」取消(2026-08-13 用户定稿):标题的点击
  // 语义让给机器范围切换;「想要紧凑」由右侧「收起所有分组」承接。
  const [showAllProjects, setShowAllProjects] = useCollapsibleShowAll(false);
  const [makeCreateOpen, setMakeCreateOpen] = useState(false);
  // 设备段各自的「显示全部」(2026-08-13 复核 P2:共用一个标志会让点任一段的
  // 段内按钮把所有段一起展开——按钮看起来是段内操作,作用域也必须是段内)。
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
      },
    ) => {
      // SortableList 给我们的是当前 **可见** projects 的新顺序。机器 / vendor / 项目过滤态下,
      // 不可见的 project(其它机器 / 被过滤掉的)必须**保持原位**; 折叠溢出态下按单次拖拽
      // 插到目标相邻可见项的前后,避免折叠豁免项拖入头部时错排隐藏项目。
      const scope = projectOrderWriteScopeForSelection(selectedMachineForOrder);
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
        const fullOrder = normalizeManualProjectOrder(
          filter.manualProjectOrder,
          projectKeysForOrderBaseline,
          localPlatform,
        );
        const merged = mergeOrder(fullOrder, order);
        filter.setManualProjectOrder(merged, projectKeysForOrderBaseline);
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
        const remoteKeys = projectKeysForOrderBaseline.filter((key) =>
          key.startsWith(`device:${encodeURIComponent(deviceId)}:`),
        );
        const current =
          controllerManualOrderForDevice(deviceId, remoteHostProjectOrders.orders.get(deviceId)) ??
          [];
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
      remoteHostProjectOrders,
      selectedMachineForOrder,
      localPlatform,
      projectComparisonKey,
    ],
  );

  // toggleDisabled 用 allKnownProjects（不是过滤后的 projects），避免 filter 收窄到 0 时
  // 即便没真正可折叠的目标，也保留视觉一致——但禁用按钮以避免无意义点击。
  const projectNodesToggleDisabled = allKnownProjects.length === 0;
  // 折叠上限始终生效(用户定稿):任何筛选(最近活跃 / 状态 / 项目 / Vendor)、任何排序
  // (含「时间」)下,每项目都最多显示 N 条 + 「显示全部」。折叠是纯显示上限,与筛选正交;
  // 文字搜索是独立面板、不在本段内联过滤,故无需为它禁用。
  const disableSessionCollapse = false;

  // 优先级排序的运行时上下文。三个集合都在本地链路之上并入 device-link 远程
  // 活动镜像(2026-08-13 review P1:此前只喂本地 maker/attention,远程行自己的
  // 状态点亮着、排序却把它当 idle):
  //   - waiting:本地 attention kind 为 awaiting / error、定时任务失败未读
  //     (urgentSet,语义对齐 SessionItem 的 isUrgentFromContext)、远程
  //     needs-interaction / error;
  //   - attention:本地未读集 ∪ 远程有活动条目的会话(waiting ⊆ attention,
  //     rank 函数先查 attention 再分档);
  //   - running:本地 running ∪ 远程 running。
  // 整表订阅仅限本聚合组件(两个 store 头注的性能边界):本组件本就随
  // notifications 整集变化重渲染,不额外放大;远程镜像走整表版本号 + 逐 id 读,
  // 与 CCAgentSidebarUpper.projectAgg 同款先例。
  // Lead 的 kind 已并入其 Worker 的出错 / 等待确认(notifications 由上层同口径合并)。
  const attentionKinds = useSessionAttentionKindsWithOrcaLeads();
  const urgentSet = useSessionAttentionUrgencySet();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const collapsedAttentionToneFor = useCallback(
    (sessions: readonly Session[]) =>
      resolveCollapsedProjectAttentionTone({
        sessions,
        runningSessionIds,
        notifications,
        attentionKinds,
        urgentSessionIds: urgentSet,
        remotePhaseOf: (sessionId, deviceId) =>
          getRemoteSessionActivity(sessionId, deviceId)?.phase,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
    [runningSessionIds, notifications, attentionKinds, urgentSet, remoteActivityRevision],
  );
  // 正在看的任务 id:files 路由下回落到被浏览文件所属任务。
  const viewedIdForSort = viewedSessionId ?? activeSessionId;
  const naturalPriorityContext = useMemo(() => {
    const waiting = new Set<string>(urgentSet);
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') waiting.add(sessionId);
    }
    return sidebarPriorityContext(
      { runningSessionIds, attentionSessionIds: notifications, waitingSessionIds: waiting },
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
    notifications,
    urgentSet,
    attentionKinds,
    projects,
    dialogues,
    unclassified,
    remoteActivityRevision,
  ]);
  const hasPairedPriority = suppliedPriorityContext != null && priorityHold != null;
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

  // 聚合灯(2026-08 用户反馈:未读点只亮在最底层会话行,项目层与设备层没有
  // 灯,多设备下找未读要逐层展开翻找)——项目行 / 对话组行 / 设备段头都从
  // 各自下方**实际渲染的行集合**聚合灯语(sessionLampAggregation,rail 同源):
  // running → 图标呼吸橙;未读 → AttentionDot(红 error > 蓝 awaiting > 绿 done)。
  // remoteActivityRevision 已在上方订阅,依赖注释同 priorityContext。
  const lampAgg = useMemo(() => {
    // Reuse the presentation object, but always read live lamp sources (also
    // optimistic starting/owner stores) before deciding whether it is equal.
    const cache = new WeakMap<readonly Session[], SessionLampAggregate>();
    return (list: readonly Session[]): SessionLampAggregate => {
      const previous = cache.get(list);
      const lamp = aggregateSessionLamps(list, {
        runningSessionIds, notifications, attentionKinds, urgentSessionIds: urgentSet,
      });
      if (previous?.running === lamp.running && previous.dotTone === lamp.dotTone) return previous;
      cache.set(list, lamp);
      return lamp;
    };
  },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 remoteLampOf 读到的整表内容
    [runningSessionIds, notifications, attentionKinds, urgentSet, remoteActivityRevision],
  );
  const sortingPriorityContext = filter.sortBy === 'priority' ? priorityContext : undefined;
  // starting 只让位给真实 in-flight:本地 isRunning(见 useStartingSessionIds),
  // 远程 running / needs-interaction。终态 attention 不再吸收 —— 旧终态会误伤
  // 新发送,新终态又要代次才能和旧的区分,两边补丁会来回打。
  // 远程任务没经过 running 推送就结束时(快完成、或完成即已读),以被控端推来的
  // lastTurnEndedAt 为代次:发送后首次看到时记基线,之后它前进即本轮已结束,
  // 不再等 TTL(否则收件箱里已完成的远程任务会在「进行中」挂最多 2 分钟)。
  // 同一台电脑的时钟前后比较,不受两端时钟差影响。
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
    // The inbox spans tasks outside the regular list's scope.
    for (const session of inboxSessions ?? []) considerRemote(session);
    absorbSessionStarting(settled);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 getRemoteSessionActivity 读到的整表内容
  }, [projects, dialogues, unclassified, inboxSessions, startingSessionIds, remoteActivityRevision]);

  // E 期「按设备分组」:有可选远程设备（含断线缓存）+ 开关开 → 按设备切段(本机在前,
  // 远程按设备切换栏顺序);其余情况单段直渲。切段后按当前排序重排本段。
  // 自定义项目顺序可以和设备分组叠加:每段内项目行按全局序的子集排,段内可拖。
  // 范围收窄到单台机器时照常保留分组与整理菜单选项(2026-10-05 用户定稿,推翻
  // 2026-08-13「单机范围退场」):单段也挂设备段头,与多机范围同一套 UI。
  const hasRemoteDevices = (remoteDeviceIndex?.size ?? 0) > 0;
  const selectedMachineId = useEffectiveSelectedMachineId();
  const deviceGroupingAvailable = hasRemoteDevices;
  const deviceGroupingActive = deviceGroupingAvailable && filter.groupDevice;
  // F-PJ-10：未分类区在 projects 为具体多选状态时不渲染（spec 验收第 14 条）
  const unclassifiedHidden = filter.projects !== 'all';

  // 混排模型(D 期):项目行 / 散排对话 / 对话组统一为顶层条目并按同一口径排序。
  // 这有意推翻旧「Dialogue 固定段在 Projects 之后」的裁决(mainListModel.ts 文件头)。
  // 设备分组开启时,未分类草稿并进混排再按设备切段;单段路径仍走顶部独立段。
  const mixedUnclassified = useMemo(
    () =>
      unclassifiedHidden
        ? []
        : deviceGroupingActive
          ? unclassified
          : unclassified.filter((session) => isCindyMakeFamilySource(session.source)),
    [unclassified, unclassifiedHidden, deviceGroupingActive],
  );
  const mixedEntries = useMainListEntries({
    projects,
    dialogues,
    unclassified: mixedUnclassified,
    groupBy: filter.groupBy,
    groupDialogue: filter.groupDialogue,
    groupAutomation: filter.groupAutomation,
    groupIm: filter.groupIm,
    groupPlugin: filter.groupPlugin,
    sortBy: filter.sortBy,
    projectOrder: displayedProjectOrder.projectOrder,
    manualProjectOrder: displayedProjectOrder.manualProjectOrder,
    priorityContext,
    notifications,
    scheduleSessionIndex,
  });

  // 顶层条目折叠:最多显示 N 条,超出收起 + 「显示全部 N 项」。与会话同一套
  // 规则(getSessionListCollapseView):始终保留"有需关注会话"的条目、以及包含当前会话的
  // 条目;任何排序/筛选下都生效。
  const entrySessions = getMainListEntrySessions;
  // 折叠视图共用一份参数:非设备分组 = 全列表一份;设备分组 = 每段各一份(见
  // deviceSections)。豁免口径 = attention ∪ running(priorityContext,含远程
  // 活动镜像)——与聚合灯同口径:上层灯为哪条会话点亮(未读或 running),
  // 该条目就不能被折进「显示全部」(Greptile P1:此前只豁免 attention,
  // running-only 会话会让呼吸灯指向不可见的条目)。
  const previousLampFoldExemptIds = useRef<ReadonlySet<string>>(new Set());
  const lampFoldExemptIds = useMemo(() => {
    const next = new Set(priorityContext.attentionSessionIds);
    for (const id of priorityContext.runningSessionIds) next.add(id);
    const previous = previousLampFoldExemptIds.current;
    if (next.size === previous.size && [...next].every((id) => previous.has(id))) return previous;
    previousLampFoldExemptIds.current = next;
    return next;
  }, [priorityContext]);
  // 被要求定位的项目(命令面板回车、项目链接)和当前任务所在项目一样不折进「显示全部」,
  // 否则侧边栏只能滚到一个看不见的位置。渲染期同步记下目标而不是放进 effect:定位方下一帧
  // 查找项目节点时它必须已经渲染出来。切到别的任务后恢复正常折叠。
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
  // SortableList 拖拽仍只作用于项目行(手动排序收窄裁决,设计文档 §9.3):
  // 混排下把可见条目切成「连续的项目行 run + 其间的散排条目」,项目 run 内可拖。
  const visibleProjectNodes = visibleMixedEntries
    .filter(
      (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
    )
    .map((entry) => entry.project);

  // 第一次切到手动时,必须用切换前的视觉序(recency / priority 混排结果),
  // 不能在 custom+空序重算后再采集——那时项目行已按上游入参序排好,优先级视觉会丢。
  // 可见子集还要 merge 回全量 baseline,避免隐藏项目被甩到末尾。
  const preCustomVisualKeysRef = useRef<string[]>([]);
  if (filter.projectOrder !== 'custom') {
    preCustomVisualKeysRef.current = mixedEntries
      .filter(
        (entry): entry is Extract<MainListEntry, { kind: 'project' }> => entry.kind === 'project',
      )
      .map((entry) => entry.project.projectKey);
  }
  const prevProjectOrderRef = useRef(filter.projectOrder);
  useEffect(() => {
    const previous = prevProjectOrderRef.current;
    prevProjectOrderRef.current = filter.projectOrder;
    if (
      previous === 'custom' ||
      filter.projectOrder !== 'custom' ||
      filter.groupBy !== 'project' ||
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

  const deviceSections = useMemo<MainListDeviceSection[]>(() => {
    if (!deviceGroupingActive) return [{ deviceId: null, entries: [...visibleMixedEntries] }];
    // 设备分组:对**全量**条目先切段,折叠上限在渲染时每段独立应用(2026-08-13
    // review P1:此前先全局折叠再切段,排在前 N 名之外的设备连段头一起消失,
    // 看起来像"这台设备没有任务"——设备是最外层层级,折叠只能发生在段内)。
    return splitEntriesByDevice(mixedEntries, [...(remoteDeviceIndex?.keys() ?? [])], {
      onlineDeviceIds: onlineDeviceSectionIds(remoteDeviceIndex, selectedMachineId),
      sortBy: filter.sortBy,
      projectOrder: displayedProjectOrder.projectOrder,
      manualProjectOrder: displayedProjectOrder.manualProjectOrder,
      priorityContext,
    });
  }, [
    deviceGroupingActive,
    visibleMixedEntries,
    mixedEntries,
    remoteDeviceIndex,
    selectedMachineId,
    filter.sortBy,
    displayedProjectOrder.projectOrder,
    displayedProjectOrder.manualProjectOrder,
    priorityContext,
  ]);
  const deviceNameSources = useMemo(() => deviceSections.flatMap((section) => section.deviceId ? [{
    deviceId: section.deviceId,
    name: remoteDeviceIndex?.get(section.deviceId)?.name ?? cachedDeviceNames.get(section.deviceId),
  }] : []), [deviceSections, remoteDeviceIndex, cachedDeviceNames]);
  // 设备段折叠按本地显示偏好恢复，设置页往返导致重挂时也保留。
  const [collapsedDevices, setCollapsedDevices] = useState(loadDeviceGroupCollapsedKeys);
  useEffect(() => {
    // 单设备切换、批量收起和全部展开共用保存路径。
    persistDeviceGroupCollapsedKeys(collapsedDevices);
  }, [collapsedDevices]);
  // 「对话」组折叠:与项目行折叠同级的分组状态(用户裁决:对话组的折叠交互与
  // 项目分组一致,含「收起所有分组」批量操作)。按分组 key 记忆——单一列表只有
  // 一个组(DIALOGUE_GROUP_ALL_KEY);按设备分组时每个设备段各有一个对话组,
  // 折叠互相独立(2026-08-12 实机反馈:共用一个 boolean 会点一个全展开)。
  // 持久化为显示类本地偏好。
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
      // 在函数式更新里持久化:批量收起与单组切换共用一条路径;localStorage
      // 同值重写幂等,StrictMode 双调用无副作用差异。
      persistDialogueGroupCollapsedKeys(nextSet);
      return nextSet;
    });
  }, []);
  const toggleDeviceSection = useCallback((key: string) => {
    setCollapsedDevices((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // 「展开/收起所有分组」按钮(E 期):
  //   单层(仅组层或仅设备层)→ 收起所有 ↔ 展开所有;
  //   双层(设备 + 组层同时存在)→ 循环:收组层 → 收设备层 → 全部展开。
  // 组层 = 项目行 + 自动任务组 + 「对话」组行。项目侧复用 ProjectNode 折叠状态,
  // 自动任务组复用 owner-scoped 持久化状态,对话组沿用本地显示偏好。
  const hasGroupLayer = mixedEntries.some((entry) => entry.kind !== 'session');
  // 会话分组按各自命名空间、设备段记忆折叠。
  // 「收起/展开所有分组」只作用于这些可见 key,不动其它模式下的记忆。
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
  // 只检查实际项目行。已经收进 Cindy Make 的工作目录不再各占一行，
  // 不能用它们旧的目录折叠状态阻止分组整体进入“全部展开”状态。
  const allVisibleProjectGroupsCollapsed = mixedEntries.every(
    (entry) => entry.kind !== 'project' || collapsed.has(entry.project.projectKey),
  );
  const allGroupsCollapsed =
    allVisibleProjectGroupsCollapsed && allSessionGroupsCollapsed && allAutomationGroupsCollapsed;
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
      setAllAutomationGroupsCollapsed(true);
      return;
    }
    if (foldState === 'collapse-devices') {
      setCollapsedDevices(
        new Set(deviceSections.map((section) => deviceSectionKey(section.deviceId))),
      );
      return;
    }
    // expand-all:全部层级展开(设备段 + 项目行 + 自动任务组 + 对话组)。
    setCollapsedDevices(new Set());
    onExpandAll();
    setDialogueCollapsed(visibleSessionGroupKeys, false);
    setAllAutomationGroupsCollapsed(false);
  }, [
    foldState,
    deviceSections,
    visibleSessionGroupKeys,
    onCollapseAll,
    onExpandAll,
    setDialogueCollapsed,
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
  // 散排行的来源标签:平铺时项目会话也要标项目名,不能只喂 dialogues。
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

  // F-PJ-10：即使 projects 因 filter 收窄到空，也要保留段头供用户切回 Filter。
  // 这里用原始 key 全集作为"是否有过任何 project"的判定 — 全部项目都被隐藏时
  // 仍保留段头,用户才能重新选择目录恢复项目。完全没有 project、未分类与对话
  // 时仍画范围标题行(2026-08-13 第 4 轮 review P1:段头恒在),不画列表树。
  // 早退必须在全部 hooks 之后——rules of hooks。
  const hasMainListContent =
    (deviceGroupingActive && deviceSections.length > 0) ||
    allProjectKeysForOrder.length > 0 ||
    unclassified.length > 0 ||
    dialogues.length > 0 ||
    filter.isFilterActive;

  const renderProjectNode = (project: ProjectNodeData): ReactNode => (
    <ProjectNode
      key={project.projectKey}
      project={project}
      statusFilter={filter.status}
      isCollapsed={collapsed.has(project.projectKey)}
      collapsedAttentionTone={
        collapsed.has(project.projectKey) ? collapsedAttentionToneFor(project.sessions) : null
      }
      parentSectionCollapsed={false}
      lamp={lampAgg(project.sessions)}
      foldExemptSessionIds={lampFoldExemptIds}
      // Unrelated projects keep an undefined selection prop across navigation,
      // so ProjectNode's memo need not rebuild every session list on a click.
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
      // 按设备分段时段头已写明设备,行内不再重复标注归属(2026-08-12 用户裁决)。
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

  // 散排任务行 / 自动任务组 / 「对话」组行。散排行与自动任务组带来源标签(hover);
  // 对话组行 = 可折叠的分组头 + 组内会话(折叠上限与对话段旧口径一致)。dialogueGroupKey 标识
  // 该组属于哪个段(设备段 key / 单一列表 DIALOGUE_GROUP_ALL_KEY),折叠独立。
  // dialogueDeviceTarget:按设备分组时该段的设备(null = 本机段),组头新建即落在
  // 这台设备上;不分组时传 undefined,由上层按当前机器作用域推断。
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
          // 顶层自动化组的展开态子运行折叠也要认远程灯豁免(review P2):与项目内 /
          // 对话组内的 SessionEntryList 同一份 lampFoldExemptIds。
          foldExemptSessionIds={lampFoldExemptIds}
          sourceLabelMap={dialogueSourceLabelMap}
          hideRemoteIcon={deviceGroupingActive}
          sessionVariant={mainSessionVariant}
          // 混排下每条散排对话各是一个单条列表,若都补顶线,会与上一行的底线叠成
          // 两根横线(2026-08-12 实机反馈)。底线已覆盖行间分割,这里只关顶线。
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
      // 目标设备离线时不能在它上面新建(被控端才是真正的创建方)——与远程项目行的
      // 新建同款保护(isDeviceLinkWriteBlocked / actionsUnavailable 文案)。
      const targetDeviceOffline = Boolean(
        dialogueDeviceTarget && !remoteDeviceIndex?.get(dialogueDeviceTarget.deviceId)?.online,
      );
      // 显式目标下不看作用域解析的 pending:目标已定,无需等设备目录 settle。
      const createDisabled =
        (dialogueDeviceTarget === undefined ? isCreateDialogueDisabled : false) ||
        targetDeviceOffline;
      // The settings dialog creates on this computer; never expose it on a remote-only group.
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
      {makeCreateOpen && (
        <Suspense fallback={null}>
          <CindyMakeCreateDialog onOpenChange={setMakeCreateOpen} />
        </Suspense>
      )}
      {/* 范围标题恒在:无列表内容时仍画这一行,不把设置入口一起摘掉。 */}
      <MainListScopeHeader
        filter={filter}
        allKnownProjects={allKnownProjects}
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
          {/* 混排渲染(D / E 期):
              - 自定义项目顺序:Cindy Make 固定在前,项目段走 SortableList,
                其后是散排对话 / 对话组。折叠溢出时仍可直接拖动可见项目,落定后
                按单次移动并回全量序。可与设备分组叠加:每段各自拖本段项目。
              - 按最近活动:按 deviceSections 切段(设备分组开启时),段内项目行与
                散排对话按任务排序口径交错,项目行不可拖。 */}
          {customProjectOrder && !deviceGroupingActive ? (
            <>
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
                // 设备层聚合灯:聚合本段全部条目的会话(与段内渲染一致)。
                // 仅收起时显示运行态与未读点,展开后由下层内容提示。
                const sectionLamp = lampAgg(section.entries.flatMap(entrySessions));
                const hasDeviceActions = Boolean(onCreateProject || section.deviceId);
                const showDeviceTrailingStatus =
                  !online || Boolean(sectionCollapsed && (sectionLamp.running || sectionLamp.dotTone));
                return (
                  <div
                    key={key}
                    data-sidebar-device-section="true"
                    className={cn('flex flex-col', prevExpandedWithContent && 'mt-2')}
                  >
                    {/* 设备分组头:可折叠。在线设备不画状态点;离线设备保留灰点与文字提示。 */}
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
                        data-sidebar-device-header="true"
                        onClick={() => toggleDeviceSection(key)}
                        aria-expanded={!sectionCollapsed}
                        aria-label={
                          sectionCollapsed
                            ? t('ccAgent.sidebar.deviceGroup.expand')
                            : t('ccAgent.sidebar.deviceGroup.collapse')
                        }
                        className={cn(
                          'flex min-w-0 flex-1 items-center',
                          strongerHierarchy
                            ? 'h-8 gap-1.5 rounded-lg pl-2'
                            : 'h-6 gap-1 rounded-full pl-3',
                          mainSessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
                          'text-[var(--cmd-palette-item-meta)] transition-colors hover:text-[var(--sidebar-nav-text)]',
                        )}
                      >
                        {strongerHierarchy && (
                          sectionCollapsed ? (
                            <ChevronRight
                              size={13}
                              strokeWidth={2.2}
                              data-sidebar-tree-chevron="true"
                              className="shrink-0 text-[var(--text-primary)]"
                              aria-hidden
                            />
                          ) : (
                            <ChevronDown
                              size={13}
                              strokeWidth={2.2}
                              data-sidebar-tree-chevron="true"
                              className="shrink-0 text-[var(--text-primary)]"
                              aria-hidden
                            />
                          )
                        )}
                        {/* 设备名前放这台电脑自己的图标（与设备菜单、任务行尾同源），离线时压暗；
                            收起时的运行态与提醒点仍统一放在右侧状态槽。 */}
                        <LinkedDeviceIcon
                          deviceId={section.deviceId ?? 'self'}
                          size={strongerHierarchy ? 15 : 12}
                          className={cn(strongerHierarchy ? 'shrink-0' : 'mr-0.5', !online && 'opacity-50')}
                        />
                        <span
                          data-sidebar-device-title
                          className="min-w-0 truncate text-11 font-medium tracking-[0.01em]"
                        >
                          {name}
                        </span>
                        {!strongerHierarchy && (
                          sectionCollapsed ? (
                            <ChevronRight
                              size={11}
                              strokeWidth={2}
                              className="shrink-0 opacity-75"
                              aria-hidden
                            />
                          ) : (
                            <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
                          )
                        )}
                        {/* 右侧状态槽与项目/分组/任务行对齐同一垂直列：悬停或键盘聚焦操作按钮时
                            由 DeviceSectionHeader 原地替换，不再预先为隐藏按钮留白。 */}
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
                    <SectionCollapse collapsed={sectionCollapsed}>
                      <div
                        data-sidebar-device-children
                        className={cn(
                          'flex flex-col gap-1',
                          section.entries.length > 0 && 'pt-1',
                        )}
                      >
                        {/* 折叠上限每段独立应用(切段在前,见 deviceSections 注释);
                            「显示全部」的作用域同样是段内(expandedDeviceSections)。 */}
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
                          return (
                            <>
                              {customProjectOrder ? (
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
                                      })
                                    }
                                    onReorderMove={(move: SortableReorderMove) =>
                                      handleReorder(move.newOrderIds, {
                                        visibleBefore: sectionProjects.map(getProjectId),
                                        collapsedEntries,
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
              {visibleMixedEntries
                .filter((entry) => entry.kind !== 'cindy-make-group')
                .map((entry) =>
                  entry.kind === 'project'
                    ? renderProjectNode(entry.project)
                    : renderNonProjectEntry(entry, DIALOGUE_GROUP_ALL_KEY),
                )}
            </div>
          )}
          {/* 全局「显示全部」只属于未按设备分组的单段路径;设备分组下折叠与 footer 都在段内。 */}
          {!deviceGroupingActive && projectsOverflow && (
            <ShowAllEntriesButton count={projectsTotal} onClick={() => setShowAllProjects(true)} />
          )}
        </div>
      ) : null}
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

/**
 * SessionGroupNode — 一个带标题的会话组行。
 *
 * 「对话」与 Cindy Make 复用同一种会话分组。它们是
 * 同一种东西,只差图标和标题 —— 所以参数化,不复制。默认值就是对话组的原始形态,
 * 既有调用点行为逐字不变。
 * 视觉与交互与 ProjectNode 表头**同款**(2026-08-12 用户裁决:对话组的分组 UI、
 * 交互与自动收起逻辑都与项目分组一致):h-8 药丸 hover 行、15px 图标、meta 灰文字、
 * 标题右侧 hover 渐显展开箭头;组内会话折叠上限同项目内会话
 * (getProjectSessionCollapseLimit)。折叠状态受控(父层持久化),并纳入
 * 「收起所有分组」的批量收起/展开。
 * 标题「对话」是归属分类名(task-and-conversation-naming §2.3)。
 */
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
  /** 仅收起时显示组头聚合灯(ProjectNode.lamp 同款语义):running → 图标呼吸橙;
   *  dotTone → 右侧状态槽。聚合集合 = 组内会话(与渲染一致)。 */
  lamp?: SessionLampAggregate;
  /** 透传给组内 SessionEntryList 的折叠豁免追加集合(语义见其 prop 注释)。 */
  foldExemptSessionIds?: ReadonlySet<string>;
  collapsed: boolean;
  onToggle: () => void;
  /** 可选菜单内容；仅提供时拦截组头右键，其余复用组保留原行为。 */
  headerMenu?: ReactNode;
  /**
   * 组头图标与标题。省略 = 「对话」组(本组件的原始形态)。
   * Cindy Make 组与对话组只差图标和标题,所以参数化而不是复制一份组件。
   */
  groupIcon?: ReactNode;
  groupTitle?: string;
  /** 新建按钮的 tooltip / aria 文案。省略 = 「新任务」。 */
  createLabel?: string;
  /**
   * 组头右侧的新建入口(与项目行 SquarePen 等位):新建不绑项目的对话任务。
   * 目标设备由父层按所在设备段决定(闭包传入),本组件不关心。
   */
  onCreateDialogue?: () => void;
  isCreateDisabled: boolean;
  /** 禁用原因(目标设备离线),有值时替换按钮 tooltip / aria——与远程项目行同款。 */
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
  const { enabled: strongerHierarchy } = useSidebarHierarchy();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const restoreHeaderFocusOnClose = useRef(false);
  // 与 ProjectNode 同款:标题右侧 hover 渐显的展开/收起指示箭头。
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  const showRunning = collapsed && lamp?.running;
  return (
    <div className="relative flex w-full select-none flex-col" data-no-drag>
      {/* 段头:与 ProjectNode Header 同款规格(h-8 药丸 hover / pl-3 pr-2 /
          gap-2.5 / 15px 图标 / meta 灰 font-normal),仅图标换 MessagesSquare、
          菜单内容由调用方提供，固定分类不继承项目专属操作。 */}
      <div
        ref={headerRef}
        data-sidebar-group-header="true"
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
          'group flex h-8 w-full cursor-pointer items-center rounded-full',
          strongerHierarchy ? 'gap-1.5 pl-2' : 'gap-2.5 pl-3',
          sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
          'text-sm font-normal text-[var(--sidebar-list-muted)]',
          'transition-colors hover:bg-sidebar-item-hover',
        )}
      >
        {strongerHierarchy && (
          <Chevron
            size={12}
            strokeWidth={2}
            aria-hidden
            data-sidebar-tree-chevron="true"
            className="shrink-0 text-[var(--text-tertiary)]"
          />
        )}
        {/* 与 ProjectNode 一致,仅收起时汇总运行态(动画挂 wrapper)。
            Cindy Make 等线条图标直接继承运行色。 */}
        <span
          data-sidebar-project-icon="folder"
          className={cn(
            'inline-flex shrink-0 items-center justify-center',
            strongerHierarchy && 'w-4',
            showRunning
              ? 'text-[var(--status-bar-accent)] session-status-breathing'
              : 'text-[var(--sidebar-list-muted)]',
          )}
        >
          {groupIcon ?? <MessagesSquare size={15} strokeWidth={1.8} aria-hidden />}
        </span>
        <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', strongerHierarchy && 'ml-0.5')}>
          <span data-sidebar-project-title className="min-w-0 shrink truncate">
            {groupTitle ?? t('ccAgent.sidebar.dialogues')}
          </span>
          {!strongerHierarchy && (
            <Chevron
              size={13}
              strokeWidth={2}
              aria-hidden
              className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100"
            />
          )}
        </div>
        {/* 右侧状态槽与 ProjectNode / SessionItem 共用同一覆盖模式：静态下不给
            新建按钮预先留白，保证绿/蓝/红点贴齐同一垂直列；悬停或聚焦新建按钮时
            状态点淡出，由新建按钮原地替换。无新建按钮的分组（如自动化）只保留状态点。 */}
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
      {/* 组内会话:与 ProjectNode 的会话区同款容器(gap / pt)
          与同一份折叠上限(getProjectSessionCollapseLimit)。 */}
      <SectionCollapse collapsed={collapsed} data-no-drag>
        <div data-sidebar-project-children className="flex flex-col gap-0.5 pt-0.5">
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
              // The Radix trigger only anchors the right-click coordinates.
              // Return to the header if an action only showed a toast. Preserve
              // focus already claimed by search, a dialog or an outside target.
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
