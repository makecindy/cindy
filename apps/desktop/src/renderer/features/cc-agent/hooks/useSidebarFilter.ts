/**
 * useSidebarFilter — Sidebar Filter 状态 hook（F-PJ-10 V0.5.1）
 * ---------------------------------------------------------------------------
 * 封装 Status × Project × Vendor × Last activity 筛选状态，以及主列表整理偏好：
 *   - status   : 'active' | 'archived' | 'all'   → 由后端通过 query 过滤
 *   - projects : 'all' | string[]                 → 客户端 render 阶段过滤(含对话哨兵)
 *   - vendor   : 'all' | 'cc' | 'codex'           → 客户端 render 阶段过滤
 *   - lastActivity : 'all' | '1d' | ...           → 客户端 render 阶段过滤
 *   - groupBy  : 'project' | 'flat'               → 客户端 render 阶段切换主列表分组
 *   - sortBy   : 'recency' | 'created' | 'priority'           → 客户端 render 阶段切换任务排序
 *   - projectOrder : 'activity' | 'custom'        → 按项目分组时的项目行顺序
 *   - manualProjectOrder : string[]               → Project 分组的自定义顺序
 *
 * 持久化：
 *   - localStorage key `cc-agent.sidebar.filter.status`
 *   - owner-scoped localStorage key derived from `cc-agent.sidebar.filter.projects`
 *   - localStorage key `cc-agent.sidebar.filter.vendor`
 *   - localStorage key `cc-agent.sidebar.filter.groupBy`
 *   - localStorage key `cc-agent.sidebar.filter.lastActivity`
 *   - localStorage key `cc-agent.sidebar.filter.sortBy`
 *   - localStorage key `cc-agent.sidebar.filter.projectOrder`
 *   - owner-scoped localStorage key derived from `cc-agent.sidebar.filter.manualProjectOrder`
 *
 * GC（由编排层在每种列表的项目集首次就绪时调用一次 `gc(activeWorkingDirs)`）：
 *   - 剔除 projects 数组中已不在 activeWorkingDirs 集合的条目
 *   - 剔除后空 → 自动回退到 'all'
 *
 * 0 选回退：
 *   - 用户取消最后一个勾选 → toggleProject 内部自动写回 'all'
 *
 * 对外暴露：
 *   { status, projects, projectsAsSet, isFilterActive,
 *     setStatus, toggleProject, setProjectsAll, setVendor,
 *     setLastActivity, setGroupBy, setSortBy, setProjectOrder, setManualProjectOrder, gc }
 *
 * ADR 决策：
 *   - ADR-5：Status 走后端 query，Project 走前端过滤（混合策略）
 *   - ADR-6：不接 activeWorkingDirs 入参（避免循环依赖），GC 由编排层显式触发
 *
 * 内部实现策略：
 *   把所有副作用之外的纯逻辑抽到模块级 `helpers/sidebarFilterCore.ts`，便于
 *   在 vitest（node 环境，无 jsdom / @testing-library/react）下直接单测，
 *   不依赖 React 渲染。Hook 只做 `useState` + 持久化副作用。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { sidebarModeKey } from '@/hooks/sidebarModeKey';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import { useStableCallback } from '@/hooks/useStableCallback';

import { parsePluginSessionFilter, type PluginSessionFilter, type PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { useTaskListMode, type TaskListMode } from '@/hooks/useTaskListMode';
import { cancelActiveSortable } from '@/components/sidebar/SortableList';
import type { TaskBotIdentity } from '@/features/bots/botFollowScopes';
import { createLogger } from '@/lib/logger';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { DataOwnerPushStamp } from '../../../../shared/dataOwnerPush';
import {
  sidebarPinnedEntryComparisonKey,
  type SidebarPinnedOrderMutation,
  type SidebarSettingsSnapshot,
} from '../../../../shared/sidebarSettings';

import {
  loadCreators,
  loadHideAutomations,
  persistHideAutomations,
  loadHideIm,
  persistHideIm,
  loadHideTaskCreated,
  persistHideTaskCreated,
  persistCreators,
  nextCreatorsAfterToggle,
  normalizeTaskCreators,
  type FilterCreators,
  loadStatus,
  loadProjects,
  loadVendor,
  nextVendorAfterToggle,
  loadGroupBy,
  loadGroupDialogue,
  loadGroupAutomation,
  loadGroupIm,
  loadGroupPlugin,
  loadGroupDevice,
  loadLastActivity,
  loadSortBy,
  loadPinnedSortBy,
  persistPinnedSortBy,
  PINNED_SORT_BY_KEY,
  HIDE_AUTOMATIONS_KEYS,
  HIDE_IM_KEYS,
  HIDE_TASK_CREATED_KEYS,
  STATUS_KEY,
  GROUP_BY_KEY,
  GROUP_DIALOGUE_KEY,
  GROUP_AUTOMATION_KEY,
  GROUP_IM_KEY,
  GROUP_PLUGIN_KEY,
  GROUP_DEVICE_KEY,
  SORT_BY_KEY,
  PROJECT_ORDER_KEY,
  MANUAL_PROJECT_ORDER_KEY,
  VENDOR_KEY,
  LAST_ACTIVITY_KEY,
  PROJECTS_KEY,
  CREATORS_KEY,
  type PinnedSortBy,
  loadProjectOrder,
  loadManualProjectOrder,
  migrateLegacyManualSort,
  loadManualPinnedOrder,
  finishManualPinnedOrderLegacyMigration,
  persistStatus,
  persistProjects,
  persistVendor,
  persistGroupBy,
  persistGroupDialogue,
  persistGroupAutomation,
  persistGroupIm,
  persistGroupPlugin,
  persistGroupDevice,
  persistLastActivity,
  persistSortBy,
  persistProjectOrder,
  persistManualProjectOrder,
  persistManualPinnedOrder,
  nextProjectsAfterToggle,
  includeProjectInFilter,
  removeProjectsFromFilter,
  gcProjectsAgainstActive,
  normalizeManualProjectOrder,
  normalizeManualPinnedOrder,
  type FilterStatus,
  type FilterProjects,
  type FilterVendor,
  type FilterGroupBy,
  type FilterLastActivity,
  type FilterSortBy,
  type FilterProjectOrder,
} from './helpers/sidebarFilterCore';

export type {
  FilterStatus,
  FilterProjects,
  FilterVendor,
  FilterGroupBy,
  FilterLastActivity,
  FilterSortBy,
  FilterProjectOrder,
} from './helpers/sidebarFilterCore';
// Re-export storage keys for any caller that needs to clear / migrate them.
export {
  STATUS_KEY,
  PROJECTS_KEY,
  VENDOR_KEY,
  GROUP_BY_KEY,
  LAST_ACTIVITY_KEY,
  SORT_BY_KEY,
  PROJECT_ORDER_KEY,
  TASK_INFO_KEY,
  MANUAL_PROJECT_ORDER_KEY,
  MANUAL_PINNED_ORDER_KEY,
} from './helpers/sidebarFilterCore';

export interface UseSidebarFilterReturn {
  /** Status 维度（默认 'active'）。 */
  status: FilterStatus;
  creators: FilterCreators;
  hideAutomations: boolean;
  setHideAutomations: (hide: boolean) => void;
  hideIm?: boolean;
  setHideIm?: (hide: boolean) => void;
  hideTaskCreated: boolean;
  setHideTaskCreated: (hide: boolean) => void;
  creatorOptions: readonly TaskBotIdentity[];
  pluginSources?: PluginSessionFilter;
  pluginSourceOptions?: readonly PluginSessionSource[];
  setPluginSources?(next: PluginSessionFilter): void;
  toggleCreator: (key: string) => void;
  setCreatorsAll: () => void;
  setCreatorsNone: () => void;
  /** Project 维度。'all' = 全部；string[] = 仅显示其中的 normalized workingDir。 */
  projects: FilterProjects;
  /** projects === 'all' 时返回 null，方便 render 阶段做"是否在集合内"判定。 */
  projectsAsSet: Set<string> | null;
  /** 是否处于"已激活筛选"状态（status !== 'active' || projects !== 'all' || vendor !== 'all'）。 */
  isFilterActive: boolean;
  /** 是否处于会收窄 session 集合的内容过滤态；不包含 groupBy / sortBy 展示偏好。 */
  isSessionContentFiltered: boolean;
  /** M41: Vendor 维度（默认 'all'）。 */
  vendor: FilterVendor;
  /** 最近活跃范围筛选。默认 'all'。 */
  lastActivity: FilterLastActivity;
  /** Sidebar 主列表分组方式(D 期):'project' = 按项目分组;'flat' = 全平铺。 */
  groupBy: FilterGroupBy;
  /** 「对话归为一组」开关(D 期):true = 无项目任务收进「对话」组;默认 false 散排。 */
  groupDialogue: boolean;
  /** 「自动化归为一组」开关:true = 自动化运行的任务收进「自动化」组;默认 true。 */
  groupAutomation: boolean;
  /** 「IM 归为一组」开关:true = 来自 IM 的任务收进「IM」组;默认 true。 */
  groupIm?: boolean;
  groupPlugin: boolean;
  /** 「按设备分组」开关(E 期):默认 true;有可选远程设备（含断线缓存）时可见/生效。 */
  groupDevice: boolean;
  /** Sidebar 主列表任务排序。默认 'recency'。 */
  sortBy: FilterSortBy;
  /** 置顶区独立的显示排序；默认保留手动顺序。 */
  pinnedSortBy: PinnedSortBy;
  /** 按项目分组时的项目行顺序。默认 'activity'。 */
  projectOrder: FilterProjectOrder;
  /** Project 分组自定义顺序。元素为 normalized workingDir。 */
  manualProjectOrder: readonly string[];
  /** Pinned 段手动排序顺序。元素为 session id 或带前缀的 project entry id。 */
  manualPinnedOrder: readonly string[];

  setStatus: (s: FilterStatus) => void;
  /** 含 0 选自动回退到 'all'。 */
  toggleProject: (workingDir: string) => void;
  /** Idempotently include a restored project without toggling an existing selection off. */
  ensureProjectIncluded: (workingDir: string) => void;
  /** 切回 'all'（不取消勾选状态，是显式 reset）。 */
  setProjectsAll: () => void;
  /**
   * 由编排层在每种列表的项目集首次就绪后调用一次（按列表去重），
   * 把 projects 数组里已不在 activeWorkingDirs 集合内的条目剔除。
   * 调用幂等。
   */
  gc: (activeWorkingDirs: readonly string[]) => void;
  /** 设置 Harness 筛选，持久化到已有 vendor localStorage 键。 */
  setVendor: (v: FilterVendor) => void;
  /** 勾选 / 取消一个 Harness（键见 sessionHarnessKey）；一个不剩时回到「全部」。 */
  toggleVendor: (key: string) => void;
  /** 设置最近活跃范围，持久化到 localStorage。 */
  setLastActivity: (lastActivity: FilterLastActivity) => void;
  /** 设置主列表分组方式，持久化到 localStorage。 */
  setGroupBy: (groupBy: FilterGroupBy) => void;
  /** 设置「对话归为一组」，持久化到 localStorage。 */
  setGroupDialogue: (groupDialogue: boolean) => void;
  /** 设置「自动化归为一组」，持久化到 localStorage。 */
  setGroupAutomation: (groupAutomation: boolean) => void;
  /** 设置「IM 归为一组」，持久化到 localStorage。 */
  setGroupIm?: (groupIm: boolean) => void;
  setGroupPlugin: (groupPlugin: boolean) => void;
  /** 设置「按设备分组」，持久化到 localStorage。 */
  setGroupDevice: (groupDevice: boolean) => void;
  /** 设置主列表任务排序，持久化到 localStorage。 */
  setSortBy: (sortBy: FilterSortBy) => void;
  /** 设置置顶显示排序，保留原有手动顺序。 */
  setPinnedSortBy: (sortBy: PinnedSortBy) => void;
  /** 设置项目行顺序，持久化到 localStorage。 */
  setProjectOrder: (projectOrder: FilterProjectOrder) => void;
  /**
   * 重置项目 / 伙伴 / Harness / 最近活跃筛选；保留独立的任务状态、「隐藏」选项（含隐藏伙伴的任务，
   * 即 creators === 'none'）与展示偏好。
   */
  resetContentFilters: () => void;
  /** 直接替换 Project 手动排序顺序，持久化到 localStorage。 */
  setManualProjectOrder: (order: readonly string[], activeWorkingDirs: readonly string[]) => void;
  /** 直接替换 Pinned 手动排序顺序并持久化。
   *  activeEntryIds 是拖拽开始时所有仍有效的 pinned session / project entry id；
   *  baseOrder 只含当前已加载目录内、此前已有持久 rank 的条目，不含仅展示的未排序置顶（#6345）；
   *  供 Main 区分「并发移除」与「新条目」，并保留当前目录外的已有 rank。 */
  setManualPinnedOrder: (
    order: readonly string[],
    activeEntryIds: readonly string[],
    baseOrder: readonly string[],
  ) => Promise<void>;
  /** 把一个 pinned entry 提到 manualPinnedOrder 首位（已存在则去重移位）。
   *  pin / re-pin 都调它，确保新置顶立刻可见 rank=0；不调它则 re-pin 会带着
   *  老 rank 卡在原位。函数式更新，对快速连点 pin 安全。 */
  promotePin: (entryId: string) => Promise<void>;
  /** 从 Pinned 顺序中删除一个 entry；project 置顶状态以 entry 是否存在为准。 */
  removePin: (entryId: string) => Promise<void>;
}

const log = createLogger('UseSidebarFilter');

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function isExactOwnerStampCurrent(
  actual: DataOwnerPushStamp,
  expected: DataOwnerPushStamp,
): boolean {
  return (
    actual.dataOwnerId === expected.dataOwnerId &&
    actual.ownerGeneration === expected.ownerGeneration &&
    isDataOwnerPushStampCurrent(actual)
  );
}

function useStorageReload(key: string | null, reload: () => void) {
  const onStorage = useStableCallback((event: StorageEvent) => {
    if (event.key === null || event.key === key) reload();
  });
  useEffect(() => {
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [onStorage]);
}

function useStoredFilter<T>(key: string | null, load: () => T) {
  const [value, setValue] = useState(load);
  useStorageReload(key, () => setValue(load()));
  return [value, setValue] as const;
}

function useModeFilterState<T>(
  mode: TaskListMode, load: (mode: TaskListMode) => T, key: (mode: TaskListMode) => string | null,
) {
  const tasks = useStoredFilter(key('tasks'), () => load('tasks'));
  const inbox = useStoredFilter(key('inbox'), () => load('inbox'));
  const [value, setValue] = mode === 'inbox' ? inbox : tasks;
  return [value, setValue, inbox[0]] as const;
}

/** Run project-filter cleanup once each mode has a nonempty, unfiltered catalogue. */
export function useSidebarFilterGc(
  mode: TaskListMode,
  activeProjectKeys: readonly string[],
  gc: UseSidebarFilterReturn['gc'],
): void {
  const gcDoneRef = useRef<Record<TaskListMode, boolean>>({ tasks: false, inbox: false });
  useEffect(() => {
    if (gcDoneRef.current[mode] || activeProjectKeys.length === 0) return;
    gc(activeProjectKeys);
    gcDoneRef.current[mode] = true;
  }, [mode, activeProjectKeys, gc]);
}

function loadPluginSources(key: string): PluginSessionFilter {
  try {
    return parsePluginSessionFilter(JSON.parse(localStorage.getItem(key) ?? 'null'));
  } catch { return 'all'; }
}

export function useSidebarPluginSources(ownerId: string | null) {
  const { mode } = useTaskListMode();
  const pluginSourceKey = JSON.stringify(['cc-agent.sidebar.filter.pluginSources', ownerId, mode]);
  const [pluginFilterState, setPluginFilterState] = useState<{ key: string; value: PluginSessionFilter }>();
  const pluginSources = useMemo(() => pluginFilterState?.key === pluginSourceKey
    ? pluginFilterState.value : loadPluginSources(pluginSourceKey), [pluginSourceKey, pluginFilterState]);
  useStorageReload(pluginSourceKey, () => setPluginFilterState({ key: pluginSourceKey, value: loadPluginSources(pluginSourceKey) }));
  const setPluginSources = useStableCallback((value: PluginSessionFilter) => {
    setPluginFilterState({ key: pluginSourceKey, value });
    try { localStorage.setItem(pluginSourceKey, JSON.stringify(value)); }
    catch { /* The in-memory selection remains usable. */ }
  });
  return useMemo(() => ({ pluginSources, setPluginSources }), [pluginSources, setPluginSources]);
}

export function useSidebarFilter(
  hiddenProjectKeys: ReadonlySet<string>,
  initialSnapshot: SidebarSettingsSnapshot,
  creatorOptions: readonly TaskBotIdentity[] = [],
  pluginSourceControls?: ReturnType<typeof useSidebarPluginSources>,
): UseSidebarFilterReturn & {
  /** Saved inbox scope, even while the regular task list is shown. */
  inbox: Pick<UseSidebarFilterReturn, 'projects' | 'projectsAsSet' | 'vendor' | 'creators' | 'lastActivity' | 'hideAutomations' | 'hideIm' | 'hideTaskCreated'>;
} {
  const { mode } = useTaskListMode();
  const [hideAutomations, setHideAutomationsState, inboxHideAutomations] = useModeFilterState(mode, loadHideAutomations, scope => HIDE_AUTOMATIONS_KEYS[scope]);
  const setHideAutomations = useStableCallback((hide: boolean) => {
    setHideAutomationsState(hide);
    persistHideAutomations(hide, mode);
  });
  const [hideIm, setHideImState, inboxHideIm] = useModeFilterState(mode, loadHideIm, scope => HIDE_IM_KEYS[scope]);
  const setHideIm = useStableCallback((hide: boolean) => {
    setHideImState(hide);
    persistHideIm(hide, mode);
  });
  const [hideTaskCreated, setHideTaskCreatedState, inboxHideTaskCreated] = useModeFilterState(mode, loadHideTaskCreated, scope => HIDE_TASK_CREATED_KEYS[scope]);
  const setHideTaskCreated = useStableCallback((hide: boolean) => {
    setHideTaskCreatedState(hide);
    persistHideTaskCreated(hide, mode);
  });
  const ownerId = initialSnapshot.dataOwnerId;
  const pluginSources = pluginSourceControls?.pluginSources ?? 'all';
  const setPluginSources = pluginSourceControls?.setPluginSources;
  const ownerStamp = useMemo<DataOwnerPushStamp>(
    () => ({
      dataOwnerId: initialSnapshot.dataOwnerId,
      ownerGeneration: initialSnapshot.ownerGeneration,
    }),
    [initialSnapshot.dataOwnerId, initialSnapshot.ownerGeneration],
  );
  const [loadedPinned] = useState(() => loadManualPinnedOrder(initialSnapshot));
  const [status, setStatusState] = useStoredFilter(STATUS_KEY, loadStatus);
  const [projects, setProjectsState, inboxProjects] = useModeFilterState(
    mode, scope => loadProjects(ownerId, scope),
    scope => ownerId ? sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, scope), ownerId) : null,
  );
  const [storedCreators, setCreators, inboxStoredCreators] = useModeFilterState(
    mode, scope => loadCreators(ownerId, scope),
    scope => ownerId ? sidebarOwnerStorageKey(sidebarModeKey(CREATORS_KEY, scope), ownerId) : null,
  );
  const creators = useMemo(() => normalizeTaskCreators(storedCreators, creatorOptions), [storedCreators, creatorOptions]);
  useEffect(() => {
    if (creators === storedCreators) return;
    setCreators(creators);
    persistCreators(creators, ownerId, mode);
  }, [creators, storedCreators, ownerId, mode, setCreators]);
  const toggleCreator = useStableCallback((key: string) => {
    setCreators(previous => {
      const next = nextCreatorsAfterToggle(normalizeTaskCreators(previous, creatorOptions), key);
      persistCreators(next, ownerId, mode);
      return next;
    });
  });
  const setCreatorsNone = useStableCallback(() => {
    setCreators('none');
    persistCreators('none', ownerId, mode);
  });
  const setCreatorsAll = useStableCallback(() => {
    setCreators('all');
    persistCreators('all', ownerId, mode);
  });
  const [vendor, setVendorState, inboxVendor] = useModeFilterState(mode, loadVendor, scope => sidebarModeKey(VENDOR_KEY, scope));
  const [lastActivity, setLastActivityState, inboxLastActivity] = useModeFilterState(mode, loadLastActivity, scope => sidebarModeKey(LAST_ACTIVITY_KEY, scope));
  const [groupBy, setGroupByState] = useStoredFilter(GROUP_BY_KEY, loadGroupBy);
  const [groupDialogue, setGroupDialogueState] = useStoredFilter(GROUP_DIALOGUE_KEY, loadGroupDialogue);
  const [groupAutomation, setGroupAutomationState] = useStoredFilter(GROUP_AUTOMATION_KEY, loadGroupAutomation);
  const [groupIm, setGroupImState] = useStoredFilter(GROUP_IM_KEY, loadGroupIm);
  const [groupPlugin, setGroupPluginState] = useStoredFilter(GROUP_PLUGIN_KEY, loadGroupPlugin);
  const [groupDevice, setGroupDeviceState] = useStoredFilter(GROUP_DEVICE_KEY, loadGroupDevice);
  const [sortBy, setSortByState] = useState<FilterSortBy>(() => {
    migrateLegacyManualSort();
    return loadSortBy();
  });
  const [projectOrder, setProjectOrderState] = useStoredFilter(PROJECT_ORDER_KEY, loadProjectOrder);
  const [pinnedSortBy, setPinnedSortByState] = useState(loadPinnedSortBy);
  const pinnedSortByRef = useRef(pinnedSortBy);
  const applyPinnedSortBy = useStableCallback((next: PinnedSortBy) => {
    if (next === pinnedSortByRef.current) return;
    pinnedSortByRef.current = next;
    // Sortable may have moved a card into another column. Restore its DOM
    // before React reconciles the newly sorted entries against their parents.
    cancelActiveSortable('[data-sortable-scope="pinned"]');
    setPinnedSortByState(next);
  });
  const setPinnedSortBy = useStableCallback((next: PinnedSortBy) => {
    applyPinnedSortBy(next);
    persistPinnedSortBy(next);
  });
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === PINNED_SORT_BY_KEY || event.key === null) {
        applyPinnedSortBy(loadPinnedSortBy());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyPinnedSortBy]);
  const [manualProjectOrder, setManualProjectOrderState] = useStoredFilter(
    ownerId ? sidebarOwnerStorageKey(MANUAL_PROJECT_ORDER_KEY, ownerId) : null,
    () => loadManualProjectOrder(ownerId),
  );
  useStorageReload(SORT_BY_KEY, () => setSortByState(loadSortBy()));
  const [manualPinnedOrder, setManualPinnedOrderState] = useState<string[]>(
    () => loadedPinned.order,
  );
  const latestPinnedOrderRef = useRef<string[]>(loadedPinned.order);
  // A claimed legacy copy remains durable until main confirms migration, so it
  // is also the rollback baseline while that first write is in flight.
  const durablePinnedOrderRef = useRef<string[]>(
    loadedPinned.needsLegacyMigration
      ? Array.from(loadedPinned.order)
      : Array.from(initialSnapshot.pinnedOrder),
  );
  const pinnedWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingPinnedWritesRef = useRef(0);
  const deferredPinnedSnapshotStampRef = useRef<DataOwnerPushStamp | null>(null);
  const legacyMigrationStartedRef = useRef(false);
  const legacyMigrationPendingRef = useRef(loadedPinned.needsLegacyMigration);

  const reconcilePinnedSnapshot = useStableCallback(
    (
      next: readonly string[],
      nextOwnerStamp: DataOwnerPushStamp,
      pinnedOrderIsAuthoritative: boolean,
    ): void => {
      if (!isExactOwnerStampCurrent(nextOwnerStamp, ownerStamp)) return;
      const snapshot = Array.from(next);
      if (pinnedOrderIsAuthoritative) {
        finishManualPinnedOrderLegacyMigration(ownerId);
        legacyMigrationPendingRef.current = false;
        durablePinnedOrderRef.current = snapshot;
      } else if (legacyMigrationPendingRef.current) {
        return;
      } else {
        durablePinnedOrderRef.current = snapshot;
      }
      if (pendingPinnedWritesRef.current > 0) {
        deferredPinnedSnapshotStampRef.current = nextOwnerStamp;
        return;
      }
      deferredPinnedSnapshotStampRef.current = null;
      latestPinnedOrderRef.current = snapshot;
      setManualPinnedOrderState((prev) => (sameStringArray(prev, snapshot) ? prev : snapshot));
    },
  );

  const enqueuePinnedPersist = useStableCallback(
    (
      mutation: SidebarPinnedOrderMutation,
      desiredOrder: readonly string[],
      mutationOwnerStamp = ownerStamp,
    ): Promise<void> => {
      const desired = Array.from(desiredOrder);
      pendingPinnedWritesRef.current += 1;
      const task = pinnedWriteQueueRef.current.then(async () => {
        let succeeded = false;
        try {
          if (mutation.kind !== 'migrate-legacy' && legacyMigrationPendingRef.current) {
            const migrated = await persistManualPinnedOrder(
              {
                kind: 'migrate-legacy',
                order: durablePinnedOrderRef.current,
              },
              mutationOwnerStamp,
            );
            if (isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) {
              durablePinnedOrderRef.current = Array.from(migrated);
              finishManualPinnedOrderLegacyMigration(ownerId);
              legacyMigrationPendingRef.current = false;
            }
          }
          const persisted = await persistManualPinnedOrder(mutation, mutationOwnerStamp);
          if (isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) {
            durablePinnedOrderRef.current = Array.from(persisted);
            finishManualPinnedOrderLegacyMigration(ownerId);
            legacyMigrationPendingRef.current = false;
          }
          succeeded = true;
        } catch (err) {
          if (
            isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp) &&
            sameStringArray(latestPinnedOrderRef.current, desired)
          ) {
            const rollback = Array.from(durablePinnedOrderRef.current);
            latestPinnedOrderRef.current = rollback;
            setManualPinnedOrderState(rollback);
          }
          throw err;
        } finally {
          pendingPinnedWritesRef.current = Math.max(0, pendingPinnedWritesRef.current - 1);
          const deferredStamp = deferredPinnedSnapshotStampRef.current;
          if (pendingPinnedWritesRef.current === 0) {
            deferredPinnedSnapshotStampRef.current = null;
          }
          // A refresh may have updated the durable baseline while the old
          // generation's write was pending. Once the queue drains, show that
          // baseline even if the old write failed; never overwrite newer
          // optimistic writes or publish a snapshot from a different account.
          if (
            pendingPinnedWritesRef.current === 0 &&
            ((succeeded && isExactOwnerStampCurrent(mutationOwnerStamp, ownerStamp)) ||
              (deferredStamp?.dataOwnerId === ownerId &&
                isDataOwnerPushStampCurrent(deferredStamp)))
          ) {
            const persisted = Array.from(durablePinnedOrderRef.current);
            latestPinnedOrderRef.current = persisted;
            setManualPinnedOrderState((prev) =>
              sameStringArray(prev, persisted) ? prev : persisted,
            );
          }
        }
      });
      pinnedWriteQueueRef.current = task.catch(() => undefined);
      return task;
    },
  );

  const updatePinnedOrder = useStableCallback(
    (
      updater: (current: readonly string[]) => string[],
      createMutation: (
        current: readonly string[],
        next: readonly string[],
      ) => SidebarPinnedOrderMutation,
    ): Promise<void> => {
      const current = Array.from(latestPinnedOrderRef.current);
      const next = updater(current);
      if (sameStringArray(next, current)) return Promise.resolve();
      latestPinnedOrderRef.current = next;
      setManualPinnedOrderState(next);
      return enqueuePinnedPersist(createMutation(current, next), next);
    },
  );

  // Hidden projects are a main-process snapshot shared by every renderer.
  // Reconcile before paint so a broadcast received in another window cannot
  // leave a stale project-only filter behind.
  useLayoutEffect(() => {
    setProjectsState((prev) => {
      const next = removeProjectsFromFilter(prev, hiddenProjectKeys, window.electronAPI.platform);
      if (next === prev) return prev;
      persistProjects(next, ownerId, mode);
      return next;
    });
  }, [hiddenProjectKeys, ownerId, mode, projects, setProjectsState]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.sidebarSettings.onPinnedOrderChanged(
      (order, ownerStamp) => {
        reconcilePinnedSnapshot(order, ownerStamp, true);
      },
    );
    const latest = window.electronAPI.sidebarSettings.loadSnapshot();
    reconcilePinnedSnapshot(latest.pinnedOrder, latest, latest.pinnedOrderIsAuthoritative);
    if (
      isExactOwnerStampCurrent(latest, ownerStamp) &&
      !latest.pinnedOrderIsAuthoritative &&
      legacyMigrationPendingRef.current &&
      !legacyMigrationStartedRef.current
    ) {
      legacyMigrationStartedRef.current = true;
      const legacyOrder = Array.from(durablePinnedOrderRef.current);
      void enqueuePinnedPersist(
        { kind: 'migrate-legacy', order: legacyOrder },
        legacyOrder,
        ownerStamp,
      ).catch((err) => {
        log.warn('legacy pinned order migration failed; keeping the legacy copy', err);
      });
    }
    return unsubscribe;
  }, [enqueuePinnedPersist, ownerStamp, reconcilePinnedSnapshot]);

  const setStatus = useStableCallback((s: FilterStatus) => {
    setStatusState(s);
    persistStatus(s);
  });

  const toggleProject = useStableCallback((workingDir: string) => {
      setProjectsState((prev) => {
        const next = nextProjectsAfterToggle(prev, workingDir, window.electronAPI.platform);
        if (next === prev) return prev;
        persistProjects(next, ownerId, mode);
        return next;
      });
    });

  const ensureProjectIncluded = useStableCallback((workingDir: string) => {
      setProjectsState((prev) => {
        const next = includeProjectInFilter(prev, workingDir, window.electronAPI.platform);
        if (next === prev) return prev;
        persistProjects(next, ownerId, mode);
        return next;
      });
    });

  const setProjectsAll = useStableCallback(() => {
    setProjectsState((prev) => {
      if (prev === 'all') return prev;
      persistProjects('all', ownerId, mode);
      return 'all';
    });
  });

  const gc = useStableCallback((activeWorkingDirs: readonly string[]) => {
      setProjectsState((prev) => {
        const next = gcProjectsAgainstActive(prev, activeWorkingDirs, window.electronAPI.platform);
        if (next === prev) return prev;
        persistProjects(next, ownerId, mode);
        return next;
      });
      setManualProjectOrderState((prev) => {
        if (prev.length === 0) return prev;
        const next = normalizeManualProjectOrder(
          prev,
          activeWorkingDirs,
          window.electronAPI.platform,
        );
        if (next.length === prev.length && next.every((wd, index) => wd === prev[index]))
          return prev;
        persistManualProjectOrder(next, ownerId);
        return next;
      });
    });

  const projectsAsSet = useMemo<Set<string> | null>(
    () => (projects === 'all' ? null : new Set(projects)),
    [projects],
  );

  const setVendor = useStableCallback((v: FilterVendor) => {
    setVendorState(v);
    persistVendor(v, mode);
  });

  const toggleVendor = useStableCallback((key: string) => {
    setVendorState((previous) => {
      const next = nextVendorAfterToggle(previous, key);
      persistVendor(next, mode);
      return next;
    });
  });

  const setLastActivity = useStableCallback((next: FilterLastActivity) => {
    setLastActivityState(next);
    persistLastActivity(next, mode);
  });

  const setGroupBy = useStableCallback((next: FilterGroupBy) => {
    setGroupByState(next);
    persistGroupBy(next);
  });

  const setGroupDialogue = useStableCallback((next: boolean) => {
    setGroupDialogueState(next);
    persistGroupDialogue(next);
  });

  const setGroupAutomation = useStableCallback((next: boolean) => {
    setGroupAutomationState(next);
    persistGroupAutomation(next);
  });

  const setGroupIm = useStableCallback((next: boolean) => {
    setGroupImState(next);
    persistGroupIm(next);
  });

  const setGroupPlugin = useStableCallback((next: boolean) => {
    setGroupPluginState(next);
    persistGroupPlugin(next);
  });

  const setGroupDevice = useStableCallback((next: boolean) => {
    setGroupDeviceState(next);
    persistGroupDevice(next);
  });

  const setSortBy = useStableCallback((next: FilterSortBy) => {
    setSortByState(next);
    persistSortBy(next);
  });

  const setProjectOrder = useStableCallback((next: FilterProjectOrder) => {
    setProjectOrderState(next);
    persistProjectOrder(next);
  });

  const resetContentFilters = useStableCallback(() => {
    setPluginSources?.('all');
    setProjectsState((prev) => {
      if (prev === 'all') return prev;
      persistProjects('all', ownerId, mode);
      return 'all';
    });
    setCreators((previous) => {
      // 'none'（隐藏伙伴的任务）归菜单的「隐藏」管，重置筛选不动它。
      if (previous === 'all' || previous === 'none') return previous;
      persistCreators('all', ownerId, mode);
      return 'all';
    });
    setVendorState('all');
    persistVendor('all', mode);
    setLastActivityState('all');
    persistLastActivity('all', mode);
  });

  const setManualProjectOrder = useStableCallback(
    (order: readonly string[], activeWorkingDirs: readonly string[]) => {
      setManualProjectOrderState((prev) => {
        const next = normalizeManualProjectOrder(
          order,
          activeWorkingDirs,
          window.electronAPI.platform,
        );
        if (next.length === prev.length && next.every((wd, index) => wd === prev[index]))
          return prev;
        persistManualProjectOrder(next, ownerId);
        return next;
      });
    },
  );

  const setManualPinnedOrder = useStableCallback(
    (order: readonly string[], activeEntryIds: readonly string[], baseOrder: readonly string[]) => {
      // 显示排序不能写回手动顺序，也忽略切换模式后迟到的拖拽回调。
      if (pinnedSortByRef.current !== 'manual') return Promise.resolve();
      return updatePinnedOrder(
        () =>
          normalizeManualPinnedOrder(order, activeEntryIds, (entryId) =>
            sidebarPinnedEntryComparisonKey(entryId, window.electronAPI.platform),
          ),
        (_latestOrder, nextOrder) => ({
          kind: 'reorder',
          baseOrder: Array.from(baseOrder),
          order: nextOrder,
        }),
      );
    },
  );

  const promotePin = useStableCallback((entryId: string) =>
      updatePinnedOrder(
        (prev) => {
          const identity = sidebarPinnedEntryComparisonKey(
            entryId,
            window.electronAPI.platform,
          );
          return [
            entryId,
            ...prev.filter(
              (id) =>
                sidebarPinnedEntryComparisonKey(id, window.electronAPI.platform) !== identity,
            ),
          ];
        },
        () => ({ kind: 'promote', entryId }),
      ),
  );

  const removePin = useStableCallback((entryId: string) =>
      updatePinnedOrder(
        (prev) => {
          const identity = sidebarPinnedEntryComparisonKey(
            entryId,
            window.electronAPI.platform,
          );
          return prev.filter(
            (id) => sidebarPinnedEntryComparisonKey(id, window.electronAPI.platform) !== identity,
          );
        },
        () => ({ kind: 'remove', entryId }),
      ),
  );

  const isSessionContentFiltered =
    status !== 'active' || projects !== 'all' || vendor !== 'all' || lastActivity !== 'all' || creators !== 'all' || hideAutomations || hideIm || hideTaskCreated || pluginSources !== 'all';

  const isFilterActive = isSessionContentFiltered || groupBy !== 'project' || sortBy !== 'recency';

  const inbox = useMemo(() => {
    const visibleProjects = removeProjectsFromFilter(inboxProjects, hiddenProjectKeys, window.electronAPI.platform);
    return {
      projects: visibleProjects,
      projectsAsSet: visibleProjects === 'all' ? null : new Set(visibleProjects),
      creators: normalizeTaskCreators(inboxStoredCreators, creatorOptions),
      vendor: inboxVendor,
      lastActivity: inboxLastActivity,
      hideAutomations: inboxHideAutomations,
      hideIm: inboxHideIm,
      hideTaskCreated: inboxHideTaskCreated,
    };
  }, [inboxProjects, hiddenProjectKeys, inboxStoredCreators, creatorOptions, inboxVendor, inboxLastActivity, inboxHideAutomations, inboxHideIm, inboxHideTaskCreated]);

  return {
    inbox,
    hideAutomations,
    setHideAutomations,
    hideIm,
    setHideIm,
    hideTaskCreated,
    setHideTaskCreated,
    creators,
    creatorOptions,
    pluginSources,
    setPluginSources,
    toggleCreator,
    setCreatorsAll,
    setCreatorsNone,
    status,
    projects,
    projectsAsSet,
    isFilterActive,
    isSessionContentFiltered,
    vendor,
    lastActivity,
    groupBy,
    groupDialogue,
    groupAutomation,
    groupIm,
    groupPlugin,
    groupDevice,
    sortBy,
    pinnedSortBy,
    projectOrder,
    manualProjectOrder,
    manualPinnedOrder,
    setStatus,
    toggleProject,
    ensureProjectIncluded,
    setProjectsAll,
    gc,
    setVendor,
    toggleVendor,
    setLastActivity,
    setGroupBy,
    setGroupDialogue,
    setGroupAutomation,
    setGroupIm,
    setGroupPlugin,
    setGroupDevice,
    setSortBy,
    setPinnedSortBy,
    setProjectOrder,
    resetContentFilters,
    setManualProjectOrder,
    setManualPinnedOrder,
    promotePin,
    removePin,
  };
}
