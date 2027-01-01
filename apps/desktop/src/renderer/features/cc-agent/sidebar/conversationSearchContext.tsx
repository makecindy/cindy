import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useMatch, useNavigate } from 'react-router-dom';

import { useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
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
import { searchDevicesFromSwitcher } from '@/lib/conversationSearchFanout';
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
import { useRegisteredSessionMenuActions } from './sessionMenuActionsStore';

const LazyConversationSearchDialog = lazy(() =>
  import('./ConversationSearchDialog').then((module) => ({
    default: module.ConversationSearchDialog,
  })),
);
import {
  attachArchivedWorkerSearchSessionIds,
  buildPersistentLocalProjects,
  type PersistentLocalProject,
  type ProjectNode as ProjectNodeData,
} from '../lib/projectGrouping';

export interface ConversationSearchContextValue {
  search: ReturnType<typeof useConversationSearch>;
  allKnownProjects: ProjectNodeData[];
  openSignal: number;
  modalOpen: boolean;
  openModal: (options?: { clearLock?: boolean }) => void;
  closeModal: () => void;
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
  const sessionMatch = useMatch('/cc-agent/:sessionId');
  const rawSessionId = sessionMatch?.params.sessionId ?? null;
  const activeSessionId =
    rawSessionId && rawSessionId !== 'new' && rawSessionId !== 'scheduled' ? rawSessionId : null;
  const projectFilterRequest = useConversationSearchRequest();
  const [openSignal, setOpenSignal] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const taskMenu = useRegisteredSessionMenuActions();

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
  const browseSessionsSource = useMemo(
    () =>
      sidebarSessionsWithHiddenProjectsAsDialogues(
        searchSessions,
        hiddenProjectKeys,
        projectKeyScope,
      ),
    [searchSessions, hiddenProjectKeys, projectKeyScope],
  );
  const allowedSessionIds = useMemo(
    () => browseSessionsSource.map((session) => session.id),
    [browseSessionsSource],
  );

  const handleProgrammaticOpen = useCallback(() => {
    setModalOpen(true);
    setOpenSignal((n) => n + 1);
  }, []);
  const searchActionsRef = useRef({
    clearLock: () => {},
    resume: () => {},
    dismiss: () => {},
    setQuery: (_value: string) => {},
  });
  const resetAndCloseModal = useCallback(() => {
    setModalOpen(false);
    searchActionsRef.current.setQuery('');
    searchActionsRef.current.dismiss();
  }, []);
  const handleResultChosen = useCallback(() => {
    resetAndCloseModal();
  }, [resetAndCloseModal]);

  const search = useConversationSearch({
    enabled: !isHidden && (!isRail || modalOpen),
    navigate,
    allKnownProjects: visibleProjects,
    pinnedSessions: pinned,
    allowedSessionIds,
    pluginSources: sourceControls.pluginSources,
    projectFilterRequest,
    machineSelection: selectedMachineId,
    searchDevices,
    onProgrammaticOpen: handleProgrammaticOpen,
    onResultChosen: handleResultChosen,
  });

  searchActionsRef.current = {
    clearLock: search.clearLock,
    resume: search.resume,
    dismiss: search.dismiss,
    setQuery: search.setQuery,
  };

  const openModal = useCallback((options?: { clearLock?: boolean }) => {
    if (options?.clearLock) searchActionsRef.current.clearLock();
    searchActionsRef.current.resume();
    setModalOpen(true);
    setOpenSignal((n) => n + 1);
  }, []);

  const closeModal = useCallback(() => {
    resetAndCloseModal();
  }, [resetAndCloseModal]);

  const handleModalOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        setModalOpen(true);
        searchActionsRef.current.resume();
      } else {
        resetAndCloseModal();
      }
    },
    [resetAndCloseModal],
  );

  useEffect(() => {
    if (isHidden) {
      resetAndCloseModal();
      return undefined;
    }
    return subscribeDesktopShortcutCommand((command) => {
      if (command.type !== 'search-tasks') return false;
      openModal({ clearLock: true });
      return true;
    });
  }, [isHidden, openModal, resetAndCloseModal]);

  const shouldReleaseLock = useConversationSearchLockRelease();
  useEffect(() => {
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

  const value = useMemo<ConversationSearchContextValue>(
    () => ({
      search,
      allKnownProjects: visibleProjects,
      openSignal,
      modalOpen,
      openModal,
      closeModal,
    }),
    [search, visibleProjects, openSignal, modalOpen, openModal, closeModal],
  );

  return (
    <SidebarSearchSourcesContext.Provider value={sourceControls}>
      <ConversationSearchContext.Provider value={value}>
        {children}
        {modalOpen && !isHidden && (
          <Suspense fallback={null}>
            <LazyConversationSearchDialog
              open
              onOpenChange={handleModalOpenChange}
              search={search}
              allKnownProjects={visibleProjects}
              recentSessions={browseSessionsSource}
              pinnedSessions={pinned}
              activeSessionId={activeSessionId}
              taskMenu={taskMenu}
            />
          </Suspense>
        )}
      </ConversationSearchContext.Provider>
    </SidebarSearchSourcesContext.Provider>
  );
}

export function useOptionalConversationSearchContext(): ConversationSearchContextValue | null {
  return useContext(ConversationSearchContext);
}

export function useConversationSearchContext(): ConversationSearchContextValue {
  const ctx = useContext(ConversationSearchContext);
  if (!ctx) {
    throw new Error('useConversationSearchContext must be used within ConversationSearchProvider');
  }
  return ctx;
}
