import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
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
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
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
} from '@/lib/conversationSearchFanout';
import { useConversationSearchRequest } from '@/state/conversationSearchRequest';
import { useProjectAliases } from '../hooks/useProjectAliases';
import { useHiddenProjects } from '../hooks/useHiddenProjects';
import { useSidebarPluginSources } from '../hooks/useSidebarFilter';
import { useProjectGroups } from '../hooks/useProjectGroups';
import { usePersistentRemoteProjects } from '../hooks/usePersistentRemoteProjects';
import {
  isProjectHidden,
  sidebarSessionsWithHiddenProjectsAsDialogues,
  visibleSidebarProjects,
} from '../lib/sidebarProjectVisibility';
import {
  reconcileProjectSelectionWithVisibleProjects,
  useConversationSearch,
  useConversationSearchLockRelease,
} from './ConversationSearchBox';
import { CONVERSATION_SEARCH_KEEPALIVE_SELECTOR } from './searchResultTaskMenuModel';
import {
  attachArchivedWorkerSearchSessionIds,
  buildPersistentLocalProjects,
  type PersistentLocalProject,
  type ProjectNode as ProjectNodeData,
} from '../lib/projectGrouping';

interface ConversationSearchContextValue {
  search: ReturnType<typeof useConversationSearch>;
  allKnownProjects: ProjectNodeData[];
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

  const sessions = useCCSessionsAllStatuses();
  const remoteProjectSessions = useRemoteProjectSessions();
  const selectedMachineId = useEffectiveSelectedMachineId();
  const projectKeyScope = useRemoteProjectKeyScope(window.electronAPI.platform);
  const persistentRemoteProjects = usePersistentRemoteProjects(selectedMachineId);
  const switcherDevices = useSwitcherDevices();
  const searchDevices = useMemo(
    () => searchDevicesFromSwitcher(switcherDevices),
    [switcherDevices],
  );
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
        (session) => isTaskListSession(session),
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
    undefined,
    remoteProjectSessions,
    persistentRemoteProjects,
  );
  const visibleProjects = useMemo(
    () =>
      attachArchivedWorkerSearchSessionIds(
        visibleSidebarProjects(projects, hiddenProjectKeys, projectKeyScope),
        sessions,
        window.electronAPI.platform,
      ),
    [projects, hiddenProjectKeys, projectKeyScope, sessions],
  );
  const allowedSessionIds = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        searchSessions,
        hiddenProjectKeys,
        projectKeyScope,
      ).map((session) => session.id),
    [searchSessions, hiddenProjectKeys, projectKeyScope],
  );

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

  const shouldReleaseLock = useConversationSearchLockRelease();
  useEffect(() => {
    if (isRail) return;
    if (
      search.lockedProjectKey &&
      (isProjectHidden(search.lockedProjectKey, hiddenProjectKeys, projectKeyScope) ||
        shouldReleaseLock({
          lockedProjectKey: search.lockedProjectKey,
          visibleProjects,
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
      projectKeyScope,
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
    shouldReleaseLock,
    projectKeyScope,
    search.clearLock,
    search.lockedProjectKey,
    search.projectSelection,
    search.dismiss,
    search.setProjectSelection,
  ]);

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

export function useConversationSearchContext(): ConversationSearchContextValue {
  const ctx = useContext(ConversationSearchContext);
  if (!ctx) {
    throw new Error('useConversationSearchContext must be used within ConversationSearchProvider');
  }
  return ctx;
}
