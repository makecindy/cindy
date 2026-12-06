/**
 * ConversationSearchContext —— 展开侧栏「内联会话搜索」的共享状态。
 * ---------------------------------------------------------------------------
 * 搜索输入行位于 SidebarTopNav 顶部导航列表末尾(新建 / 自动任务 / 插件 /
 * 按需恢复入口 / 搜索),
 * 结果由下方功能槽(CCAgentSidebarUpper.ExpandedView)替换列表渲染——两者
 * 是 Sidebar 外壳下的兄弟子树,不在同一组件内。这里用一个 Provider 在两者的共同祖先
 * (Sidebar 外壳)处**只实例化一次** useConversationSearch,经 context 同时供:
 *   - SidebarTopNav 的搜索行(输入 / 排序 / 筛选 / hover 展开);
 *   - ExpandedView 的结果列表(读 query / status / results)。
 *
 * allKnownProjects 在此就地计算(与 CCAgentSidebarUpper 同口径:本机 ∪ device-link
 * 远程镜像,按机器切换栏过滤,排除 Orca worker),供筛选面板列举项目与项目内搜索
 * 会话集解析。rail 态的搜索是 CollapsedView 里独立的 ConversationSearchBox 图标弹窗,
 * 不走本 context。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';

import { useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import {
  requestRemoteSessionStatus,
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  selectVisibleSessions,
} from '@/features/device-link/selectedMachineStore';
import {
  useEffectiveSelectedMachineId,
  useSwitcherDevices,
} from '@/features/device-link/useMachineSwitcher';
import {
  searchDevicesFromSwitcher,
  shouldReleaseConversationSearchLock,
} from '@/lib/conversationSearchFanout';
import { useConversationSearchRequest } from '@/state/conversationSearchRequest';
import { useProjectAliases } from '../hooks/useProjectAliases';
import { useHiddenProjects } from '../hooks/useHiddenProjects';
import { useSidebarPluginSources } from '../hooks/useSidebarFilter';
import { useProjectGroups } from '../hooks/useProjectGroups';
import {
  isProjectHidden,
  sidebarSessionsWithHiddenProjectsAsDialogues,
  visibleSidebarProjects,
} from '../lib/sidebarProjectVisibility';
import {
  reconcileProjectSelectionWithVisibleProjects,
  useConversationSearch,
} from './ConversationSearchBox';
import { CONVERSATION_SEARCH_KEEPALIVE_SELECTOR } from './searchResultTaskMenuModel';
import {
  buildPersistentLocalProjects,
  type PersistentLocalProject,
  type ProjectNode as ProjectNodeData,
} from '../lib/projectGrouping';

interface ConversationSearchContextValue {
  /** 搜索状态机(query / 排序 / 筛选 / 结果 / handleSelect 等)。 */
  search: ReturnType<typeof useConversationSearch>;
  /** 供筛选面板列举项目。 */
  allKnownProjects: ProjectNodeData[];
  /** 程序化展开信号(「在此项目内搜索」自增)——搜索行据此展开并聚焦。 */
  openSignal: number;
}

const ConversationSearchContext = createContext<ConversationSearchContextValue | null>(null);
const SidebarSearchSourcesContext = createContext<ReturnType<typeof useSidebarPluginSources> | undefined>(undefined);

export function useSidebarSearchSources() {
  return useContext(SidebarSearchSourcesContext);
}

export function ConversationSearchProvider({
  children, isRail = false, isHidden = false,
}: { children: ReactNode; isRail?: boolean; isHidden?: boolean }) {
  const navigate = useNavigate();
  const projectFilterRequest = useConversationSearchRequest();
  const [openSignal, setOpenSignal] = useState(0);

  // allKnownProjects:本机 ∪ 远程镜像(含归档)、按机器切换栏过滤、排除 Orca worker。
  // 复用侧栏已拉取的 active + archived 两桶，避免冷启动额外多查一份全量 all 桶。
  const sessions = useCCSessionsAllStatuses();
  const remoteProjectSessions = useRemoteProjectSessions();
  const selectedMachineId = useEffectiveSelectedMachineId();
  const switcherDevices = useSwitcherDevices();
  const searchDevices = useMemo(
    () => searchDevicesFromSwitcher(switcherDevices),
    [switcherDevices],
  );
  // Search status defaults to all. Pull archived remote buckets so a remote
  // project that only has archived tasks still appears in the project filter.
  useEffect(() => {
    for (const device of searchDevices) {
      if (!device.connected) continue;
      requestRemoteSessionStatus(device.deviceId, 'archived');
    }
  }, [searchDevices]);
  const { aliases } = useProjectAliases();
  const { hiddenProjectKeys, initialSnapshot } = useHiddenProjects();
  const sourceControls = useSidebarPluginSources(initialSnapshot.dataOwnerId);
  const { entries: recentWorkdirs } = useRecentWorkdirs();
  const searchSessions = useMemo(
    () =>
      selectVisibleSessions(sessions, remoteProjectSessions, selectedMachineId).filter(
        (session) => !isOrcaWorkerSession(session),
      ),
    [remoteProjectSessions, selectedMachineId, sessions],
  );
  const persistentLocalProjects = useMemo<PersistentLocalProject[]>(
    () => buildPersistentLocalProjects(recentWorkdirs, sessions, window.electronAPI.platform),
    [recentWorkdirs, sessions],
  );
  const visiblePersistentLocalProjects = useMemo(
    () =>
      selectedMachineId === MACHINE_ALL || selectedMachineId.includes(MACHINE_LOCAL)
        ? persistentLocalProjects
        : [],
    [persistentLocalProjects, selectedMachineId],
  );
  const { projects, pinned } = useProjectGroups(
    searchSessions,
    aliases,
    false,
    visiblePersistentLocalProjects,
    window.electronAPI.platform,
  );
  const visibleProjects = useMemo(
    () => visibleSidebarProjects(projects, hiddenProjectKeys, window.electronAPI.platform),
    [projects, hiddenProjectKeys],
  );
  const allowedSessionIds = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        searchSessions,
        hiddenProjectKeys,
        window.electronAPI.platform,
      ).map((session) => session.id),
    [searchSessions, hiddenProjectKeys],
  );

  // 「在此项目内搜索」到达 → 自增信号,SidebarInlineSearch 据此展开搜索框并聚焦输入。
  // useCallback 稳定引用,避免 hook 内 lock effect 因回调每帧变化而反复触发。
  const handleProgrammaticOpen = useCallback(() => setOpenSignal((n) => n + 1), []);
  const search = useConversationSearch({
    enabled: !isRail && !isHidden,
    navigate,
    allKnownProjects: visibleProjects,
    pinnedSessions: pinned,
    allowedSessionIds,
    pluginSources: sourceControls.pluginSources,
    projectFilterRequest: isRail ? null : projectFilterRequest,
    machineSelection: selectedMachineId,
    searchDevices,
    onProgrammaticOpen: handleProgrammaticOpen,
  });

  // A project removed in this or another window must disappear from an
  // already-open search too. Clear a locked hidden project, and prune hidden
  // keys from a normal multi-project filter instead of retaining stale IDs.
  useEffect(() => {
    if (isRail) return;
    if (
      search.lockedProjectKey &&
      (isProjectHidden(search.lockedProjectKey, hiddenProjectKeys, window.electronAPI.platform) ||
        shouldReleaseConversationSearchLock({
          lockedProjectKey: search.lockedProjectKey,
          visibleProjects,
          localPlatform: window.electronAPI.platform,
          machineSelection: selectedMachineId,
        }))
    ) {
      search.dismiss();
      search.clearLock();
      return;
    }
    if (search.lockedProjectKey) return;
    if (!Array.isArray(search.projectSelection)) return;
    const next = reconcileProjectSelectionWithVisibleProjects(
      search.projectSelection,
      visibleProjects,
      window.electronAPI.platform,
    );
    if (
      next.length === search.projectSelection.length &&
      next.every((projectKey, index) => projectKey === search.projectSelection[index])
    )
      return;
    search.setProjectSelection(next.length > 0 ? next : 'all');
  }, [
    isRail,
    hiddenProjectKeys,
    selectedMachineId,
    visibleProjects,
    search.clearLock,
    search.lockedProjectKey,
    search.projectSelection,
    search.dismiss,
    search.setProjectSelection,
  ]);

  // 展开态结果 overlay 的「点外部收起」:仅在有查询(overlay 可见)时挂 document 级 pointerdown 监听。
  //   - 命中搜索界面内部([data-conversation-search-surface] = 搜索输入行 + 结果 overlay)→ 不收起,
  //     所以点结果列表内 / 点输入行都保持展开;
  //   - 命中排序 / 筛选下拉(Radix portal,[data-radix-popper-content-wrapper])→ 视为内部,不收起;
  //   - 其余位置(搜索区域以外)→ search.dismiss() 仅收起结果，保留 query。
  // 用 pointerdown 而非 click:滚轮滚动不产生 pointerdown,故「任意位置滚动」永远不会收起(用户诉求)。
  const { trimmed, dismiss } = search;
  useEffect(() => {
    if (!trimmed) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest(CONVERSATION_SEARCH_KEEPALIVE_SELECTOR)) return;
      dismiss();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [trimmed, dismiss]);

  const value = useMemo<ConversationSearchContextValue>(
    () => ({ search, allKnownProjects: visibleProjects, openSignal }),
    [search, visibleProjects, openSignal],
  );

  return (
    <SidebarSearchSourcesContext.Provider value={sourceControls}>
      <ConversationSearchContext.Provider value={value}>
        {children}
      </ConversationSearchContext.Provider>
    </SidebarSearchSourcesContext.Provider>
  );
}

/** 读取共享搜索状态;必须在 ConversationSearchProvider 内使用。 */
export function useConversationSearchContext(): ConversationSearchContextValue {
  const ctx = useContext(ConversationSearchContext);
  if (!ctx) {
    throw new Error('useConversationSearchContext must be used within ConversationSearchProvider');
  }
  return ctx;
}
