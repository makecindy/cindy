import { readBindingActionState } from '../lib/sessionBindingAction';

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import {
  UNSAFE_DataRouterContext,
  useBlocker,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useCCSessions } from '@/hooks/useCCSessions';
import { InteractionPromptSlot } from '@/components/interaction-portal';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import {
  normalizeTaskArchiveConfirmation,
  useConfirmTaskArchive,
} from '../hooks/useConfirmTaskArchive';
import { makerChatStore } from '@/lib/makerChatStore';
import { resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';
import {
  type ActiveBoundSchedule,
  ArchiveScheduleStateError,
  archiveWithBoundSchedules,
  loadActiveBoundSchedules,
} from '@/features/scheduler/lib/archiveScheduleWarning';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { rememberCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { resolveDirectLocalSessionDefaults } from '../lib/directLocalSessionDefaults';
import { isAgentIslandSupported } from '@/hooks/useAgentIslandSettings';
import { resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail } from '@/lib/agentIslandVisibleSessionRoute';
import type { AgentKind } from '@/lib/ccAgent.types';
import { CCAgentSessionView } from '../CCAgentSessionView';
import { CindyMakeSessionGate } from '../CindyMakeSessionGate';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import {
  comparePinnedByStatusThenPinnedDesc,
  compareSessionsByStatusThenSortTimeDesc,
  normalizeWorkingDir,
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
} from '../lib/projectGrouping';
import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { isOrcaLeadSession, isOrcaWorkerSession, isArchivedOrcaWorkerSession, isTaskListSession } from '@/lib/orcaSessionIdentity';
import { OrcaSplitView } from '../OrcaSplitView';
import { useFileContent } from './hooks/useFileContent';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { resolveDocModeFilesSession } from './lib/docModeSwitchProjects';
import { useChatRailResize } from './hooks/useChatRailResize';
import { useChatRailCollapsed } from './hooks/useChatRailCollapsed';
import { FileBodyView, type FileBodyHandle } from './FileBodyView';
import { useConfirmSwitchAwayIfDirty } from './hooks/useConfirmSwitchAwayIfDirty';
import { allowDocModeNavigation, isDocModeNavigationAllowed } from './lib/activeFileBodyHandle';
import { FileTabsBar } from './FileTabsBar';
import { ReaderDisplayMenu } from '@/components/reader/ReaderDisplayMenu';
import { hasReaderDisplay } from './lib/readerContent';
import { SessionTabsBar } from './SessionTabsBar';
import { addTab as storeAddTab } from './lib/openTabsStore';
import { saveSelectedFile } from './lib/selectedFileStore';
import {
  buildNormalFileSelectionParams,
  clearConsumedSearchJumpParams,
} from './lib/fileSelectionParams';

const log = createLogger('cc-agent.workdir-browse.route');

function isLeavingCurrentDocFile(
  currentLocation: { pathname: string; search: string },
  nextLocation: { pathname: string; search: string },
): boolean {
  if (currentLocation.pathname !== nextLocation.pathname) return true;
  const currentParams = new URLSearchParams(currentLocation.search);
  const nextParams = new URLSearchParams(nextLocation.search);
  return (
    currentParams.get('file') !== nextParams.get('file') ||
    currentParams.get('device') !== nextParams.get('device')
  );
}

function isDocOwnerActive(owner: ReturnType<typeof getDataOwnerGeneration>): boolean {
  return isDataOwnerGenerationCurrent(owner)
    || (owner.dataOwnerId !== null && isDataOwnerIdCurrent(owner));
}

function DocModeLeaveBlocker({
  fileBodyRef,
  selectedPath,
  confirmSwitchAway,
}: {
  fileBodyRef: RefObject<FileBodyHandle | null>;
  selectedPath: string | null;
  confirmSwitchAway: (
    currentRelPath: string | null,
    nextRelPath: string | null,
    reason?: 'switch' | 'close',
    signal?: AbortSignal,
  ) => Promise<boolean>;
}) {
  const mountedOwnerRef = useRef(getDataOwnerGeneration());
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (isDocModeNavigationAllowed()) return false;
    if (!isDocOwnerActive(mountedOwnerRef.current)) return false;
    if (!selectedPath || !fileBodyRef.current?.isDirty()) return false;
    return isLeavingCurrentDocFile(currentLocation, nextLocation);
  });

  const pendingConfirmRef = useRef<{ promise: Promise<boolean>; abort: () => void } | null>(null);
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;

  useEffect(
    () => () => {
      pendingConfirmRef.current?.abort();
      pendingConfirmRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (blocker.state !== 'blocked') {
      pendingConfirmRef.current?.abort();
      pendingConfirmRef.current = null;
      return;
    }
    const owner = mountedOwnerRef.current;
    if (!isDocOwnerActive(owner)) {
      pendingConfirmRef.current?.abort();
      pendingConfirmRef.current = null;
      if (blockerRef.current.state === 'blocked') {
        blockerRef.current.reset();
      }
      return;
    }
    let active = true;
    let pending = pendingConfirmRef.current;
    if (!pending) {
      const controller = new AbortController();
      const promise = confirmSwitchAway(selectedPath, null, 'switch', controller.signal);
      pending = { promise, abort: () => controller.abort() };
      pendingConfirmRef.current = pending;
    }
    const currentPending = pending;
    const unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      if (isDocOwnerActive(owner)) return;
      currentPending.abort();
      if (blockerRef.current.state === 'blocked') {
        blockerRef.current.reset();
      }
    });
    void currentPending.promise
      .then(
        (allowed) => {
          if (!active) return;
          const currentBlocker = blockerRef.current;
          if (currentBlocker.state !== 'blocked') return;
          if (!isDocOwnerActive(owner)) {
            currentBlocker.reset();
            return;
          }
          if (allowed) currentBlocker.proceed();
          else currentBlocker.reset();
        },
        () => {
          if (!active) return;
          const currentBlocker = blockerRef.current;
          if (currentBlocker.state !== 'blocked') return;
          currentBlocker.reset();
        },
      )
      .finally(() => {
        if (pendingConfirmRef.current === currentPending) pendingConfirmRef.current = null;
      });
    return () => {
      active = false;
      unsubscribeOwner();
    };
  }, [blocker.state, blocker.location, confirmSwitchAway, selectedPath]);

  return null;
}

export function WorkdirBrowseRoute() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const [searchParams] = useSearchParams();
  const requestedDeviceId = searchParams.get('device');
  return (
    <CindyMakeSessionGate sessionId={sessionId}>
      <WorkdirBrowseContent key={requestedDeviceId} requestedDeviceId={requestedDeviceId} />
    </CindyMakeSessionGate>
  );
}

function WorkdirBrowseContent({ requestedDeviceId }: { requestedDeviceId: string | null }) {
  const { t } = useTranslation();
  const { sessionId } = useParams<{ sessionId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const sessionsHook = useCCSessions({ includeArchived: 'all' });
  const confirmTaskArchive = useConfirmTaskArchive();
  const fileBodyRef = useRef<FileBodyHandle>(null);
  const remoteMirrorSessions = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    remoteProjectsStore.getVisibleMergedRemoteSessions,
  );
  const currentSession = useMemo(
    () => resolveDocModeFilesSession(sessionsHook.sessions, sessionId, remoteMirrorSessions, requestedDeviceId),
    [sessionsHook.sessions, sessionId, remoteMirrorSessions, requestedDeviceId],
  );
  const workdir = currentSession?.workingDir ?? '';
  const deviceId = currentSession?.deviceLinkDeviceId ?? requestedDeviceId;
  const remoteHostId = deviceId ? null : currentSession?.remoteHostId ?? null;
  const browsableWorkdir = workdir;

  useEffect(() => {
    if (deviceId || !currentSession || !isOrcaWorkerSession(currentSession) || isArchivedOrcaWorkerSession(currentSession)) return;
    let cancelled = false;
    void window.electronAPI.localDb.orcaWorkflows
      .getByWorkerSession(currentSession.id)
      .then((workflow) => {
        if (cancelled || !workflow) return;
        const search = searchParams.toString();
        navigate(
          `/cc-agent/files/${workflow.leadSessionId}${search ? `?${search}` : ''}`,
          { replace: true },
        );
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [currentSession, deviceId, navigate, searchParams]);

  const localPlatform = typeof window !== 'undefined' ? window.electronAPI?.platform ?? '' : '';
  const projectKeyScope = useRemoteProjectKeyScope(localPlatform);
  const sortedWorkdirSessions = useMemo(() => {
    if (!browsableWorkdir) return [];
    const normWorkdir = normalizeWorkingDir(browsableWorkdir);
    if (!normWorkdir) return [];
    const currentProjectKey = currentSession ? projectIdentityKeyForSession(currentSession) : null;
    const currentProjectComparisonKey = currentProjectKey
      ? (projectKeyComparisonKey(currentProjectKey, projectKeyScope) ?? currentProjectKey)
      : null;
    if (!currentProjectComparisonKey) return [];
    const list = sessionsHook.sessions.filter((s) => {
      const sessionProjectKey = projectIdentityKeyForSession(s);
      return (
        sessionProjectKey !== null &&
        (projectKeyComparisonKey(sessionProjectKey, projectKeyScope) ?? sessionProjectKey) ===
          currentProjectComparisonKey &&
        s.status === 'active' &&
        (CINDY_MAKE_ENABLED || !isCindyMakeSource(s.source)) &&
        isTaskListSession(s)
      );
    });
    return list.slice().sort((a, b) => {
      const aPinned = a.pinnedAt != null;
      const bPinned = b.pinnedAt != null;
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return aPinned
        ? comparePinnedByStatusThenPinnedDesc(a, b)
        : compareSessionsByStatusThenSortTimeDesc(a, b);
    });
  }, [sessionsHook.sessions, browsableWorkdir, currentSession, projectKeyScope]);

  const selectedPath = searchParams.get('file');
  const documentRouteSearch = searchParams.toString();
  const createSessionNavigationOwner = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    createSessionNavigationOwner.current = Symbol();
    return () => { createSessionNavigationOwner.current = null; };
  }, [sessionId, browsableWorkdir, remoteHostId, deviceId, documentRouteSearch]);

  const { content, autosaveReady, setLocal: setLocalContent } = useFileContent(browsableWorkdir, selectedPath, remoteHostId, deviceId);
  const rail = useChatRailResize();
  const railCollapse = useChatRailCollapsed();
  const activeSessionIsOrcaLead = Boolean(currentSession && isOrcaLeadSession(currentSession));
  const agentIslandVisibleSessionId = useMemo(
    () =>
      resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail({
        sessionId,
        railCollapsed: railCollapse.collapsed,
        isOrcaLead: activeSessionIsOrcaLead,
      }),
    [activeSessionIsOrcaLead, railCollapse.collapsed, sessionId],
  );
  const syncAgentIslandVisibleSession = useCallback(() => {
    if (!isAgentIslandSupported()) return;
    if (!document.hasFocus()) return;
    void window.electronAPI.agentIsland?.setVisibleSession?.(agentIslandVisibleSessionId);
  }, [agentIslandVisibleSessionId]);

  useEffect(() => {
    if (activeSessionIsOrcaLead) return;
    syncAgentIslandVisibleSession();
    window.addEventListener('focus', syncAgentIslandVisibleSession);
    return () => {
      window.removeEventListener('focus', syncAgentIslandVisibleSession);
      if (!isAgentIslandSupported()) return;
      void window.electronAPI.agentIsland?.setVisibleSession?.(null);
    };
  }, [activeSessionIsOrcaLead, syncAgentIslandVisibleSession]);

  const confirmSwitchAway = useConfirmSwitchAwayIfDirty(fileBodyRef);
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);

  const handleActivate = useCallback(
    async (relPath: string) => {
      if (!(await confirmSwitchAway(selectedPath, relPath))) return;
      allowDocModeNavigation(() => {
        setSearchParams(
          (prev) => buildNormalFileSelectionParams(prev, relPath),
          { replace: true },
        );
      });
      saveSelectedFile(browsableWorkdir, relPath);
      storeAddTab(browsableWorkdir, relPath);
    },
    [setSearchParams, browsableWorkdir, confirmSwitchAway, selectedPath],
  );

  const handleActivateAfterClose = useCallback(
    (relPath: string) => {
      allowDocModeNavigation(() => {
        setSearchParams(
          (prev) => buildNormalFileSelectionParams(prev, relPath),
          { replace: true },
        );
      });
      saveSelectedFile(browsableWorkdir, relPath);
      storeAddTab(browsableWorkdir, relPath);
    },
    [setSearchParams, browsableWorkdir],
  );

  const handleBeforeCloseFile = useCallback(
    async (relPath: string): Promise<boolean> => {
      if (relPath !== selectedPath) return true;
      return confirmSwitchAway(relPath, null, 'close');
    },
    [selectedPath, confirmSwitchAway],
  );

  const handleActivateSession = useCallback(
    async (nextId: string) => {
      if (nextId === sessionId) return;
      const next = sessionsHook.sessions.find((s) => s.id === nextId);
      if (next?.workingDir !== browsableWorkdir && !(await confirmSwitchAway(selectedPath, null))) return;
      const search = searchParams.toString();
      allowDocModeNavigation(() => {
        navigate(`/cc-agent/files/${nextId}${search ? `?${search}` : ''}`, { replace: true });
      });
    },
    [navigate, searchParams, sessionId, sessionsHook.sessions, browsableWorkdir, confirmSwitchAway, selectedPath],
  );

  const handleCreateNewSession = useCallback(async (agentKind: AgentKind) => {
    if (!browsableWorkdir) return;
    if (deviceId) return;
    const owner = getDataOwnerGeneration();
    const navigationOwner = createSessionNavigationOwner.current;
    try {
      const defaults = resolveDirectLocalSessionDefaults(agentKind, {
        remoteHostId: remoteHostId ?? null,
      });
      const newSession = await sessionsHook.createSession({
        agentKind,
        model: defaults.model,
        effort: defaults.effort,
        permissionMode: defaults.permissionMode,
        fastMode: defaults.fastMode,
        providerId: defaults.providerId,
        workingDir: browsableWorkdir,
        remoteHostId: remoteHostId ?? undefined,
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!newSession) {
        log.warn('createSession returned null in doc mode');
        return;
      }
      rememberCreatedTaskWorkspace(owner.dataOwnerId, {
        deviceId: null,
        deviceName: null,
        remoteHostId: remoteHostId ?? null,
        workingDir: browsableWorkdir,
      });
      if (!navigationOwner || navigationOwner !== createSessionNavigationOwner.current) return;
      const search = searchParams.toString();
      allowDocModeNavigation(() => {
        navigate(`/cc-agent/files/${newSession.id}${search ? `?${search}` : ''}`, { replace: true });
      });
    } catch (err) {
      log.error('failed to create session in doc mode', err);
    }
  }, [navigate, searchParams, sessionsHook, browsableWorkdir, remoteHostId, deviceId]);

  const handleCloseSession = useCallback(
    async (closingId: string, neighborId: string | null) => {
      const owner = getDataOwnerGeneration();
      const closing = sessionsHook.sessions.find((s) => s.id === closingId);
      const closingTitle = closing?.title?.trim() || t('ccAgent.common.unnamedSession');
      const runningSnapshot = makerChatStore.getRunningSnapshot();
      if (runningSnapshot.has(closingId)) {
        toast.warning(t('ccAgent.workdirBrowse.archiveSession.runningBlocked'));
        return;
      }
      const binding = await readBindingActionState(closingId, closing);
      if (binding !== 'unbound') {
        toast.warning(t(binding === 'attached'
          ? 'ccAgent.workdirBrowse.archiveSession.attachedBlocked'
          : 'newChat.takeoverMask.bindingUnavailable'));
        return;
      }

      if (closingId === sessionId) {
        const neighbor = sessionsHook.sessions.find((s) => s.id === neighborId);
        if (neighbor?.workingDir !== browsableWorkdir && !(await confirmSwitchAway(selectedPath, null))) return;
      }

      const boundSchedules =
        (await loadActiveBoundSchedules([
          { id: closingId, deviceLinkDeviceId: closing?.deviceLinkDeviceId, orcaRole: closing?.orcaRole },
        ])).get(closingId) ?? [];
      const preflight = await resolveWorktreeRemovalPreflight(closingId, closing?.deviceLinkDeviceId);
      const confirmation = normalizeTaskArchiveConfirmation(
        await confirmTaskArchive(
          preflight,
          boundSchedules,
          {
            title: closingTitle,
            description: t('ccAgent.workdirBrowse.archiveSession.description', { title: closingTitle }),
          },
        ),
      );
      if (!confirmation.confirmed || !isDataOwnerGenerationCurrent(owner)) return;

      let failed: ActiveBoundSchedule[];
      try {
        ({ failed } = await archiveWithBoundSchedules(confirmation.deleteSchedules, owner, () =>
          confirmation.discardWorktreeChanges
            ? sessionService.setStatus(closingId, 'archived', undefined, true)
            : sessionService.setStatus(closingId, 'archived')));
        if (!isDataOwnerGenerationCurrent(owner)) return;
      } catch (err) {
        log.error('archive session in doc mode failed', err);
        toast.error(t(err instanceof ArchiveScheduleStateError
          ? 'ccAgent.sidebar.confirmArchive.checkSchedules'
          : 'ccAgent.workdirBrowse.archiveSession.failed'));
        return;
      }

      makerChatStore.closeSessionQuery(closingId, undefined, { onlyIfIdle: true });

      if (failed.length > 0) {
        log.warn('failed to delete linked automations after archiving in doc mode', {
          closingId,
          failedIds: failed.map((item) => item.id),
        });
        toast.error(
          t('ccAgent.sidebar.confirmArchive.deleteScheduleFailed', { count: failed.length }),
        );
      }

      makerChatStore.purgeSession(closingId);
      sessionsHook.patchLocal(closingId, { status: 'archived', pinnedAt: null });
      sessionsStore.refreshInBackground('all', 'workdir-browse-archive');

      if (closingId === sessionId) {
        const search = searchParams.toString();
        allowDocModeNavigation(() => {
          if (neighborId) {
            navigate(`/cc-agent/files/${neighborId}${search ? `?${search}` : ''}`, { replace: true });
          } else {
            navigate('/cc-agent', { replace: true });
          }
        });
      }
    },
    [browsableWorkdir, confirmSwitchAway, confirmTaskArchive, navigate, searchParams, selectedPath, sessionId, sessionsHook, t],
  );

  const handleRenameSession = useCallback(
    async (id: string, newTitle: string) => {
      const oldTitle = sessionsHook.sessions.find((s) => s.id === id)?.title;
      sessionsHook.patchLocal(id, { title: newTitle });
      try {
        await sessionService.patchMeta(id, { title: newTitle });
      } catch (err) {
        log.error('[session rename] doc mode', err);
        toast.error(t('ccAgent.sidebar.renameFailed'));
        if (oldTitle !== undefined) sessionsHook.patchLocal(id, { title: oldTitle });
      }
    },
    [sessionsHook, t],
  );

  const handleClear = useCallback(() => {
    allowDocModeNavigation(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('file');
          return next;
        },
        { replace: true },
      );
    });
    saveSelectedFile(browsableWorkdir, null);
  }, [setSearchParams, browsableWorkdir]);

  const handleSearchJumpConsumed = useCallback(() => {
    setSearchParams(
      (prev) => clearConsumedSearchJumpParams(prev),
      { replace: true },
    );
  }, [setSearchParams]);

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!browsableWorkdir) return;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== document.documentElement) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [sessionId, browsableWorkdir]);

  if (!browsableWorkdir) {
    return <div className="h-full w-full" />;
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={cn(
        'flex h-full w-full min-h-0 outline-none',
        rail.isDragging && 'select-none cursor-col-resize',
      )}
    >
      {dataRouterContext ? (
        <DocModeLeaveBlocker
          fileBodyRef={fileBodyRef}
          selectedPath={selectedPath}
          confirmSwitchAway={confirmSwitchAway}
        />
      ) : null}
      <div className="relative flex-1 min-w-0 h-full overflow-hidden border-r border-[var(--cmd-palette-border)] bg-background [contain:layout_paint_style]">
        <div className="flex h-full w-full flex-col">
          <FileTabsBar
            workdir={browsableWorkdir}
            activePath={selectedPath}
            onActivate={handleActivate}
            onActivateAfterClose={handleActivateAfterClose}
            onClear={handleClear}
            onBeforeClose={handleBeforeCloseFile}
            isChatRailCollapsed={railCollapse.collapsed}
            onToggleChatRail={railCollapse.toggle}
            actions={hasReaderDisplay(selectedPath, content) ? <ReaderDisplayMenu className="h-6 w-6" /> : null}
          />
          <div className="min-h-0 flex-1">
            <FileBodyView
              ref={fileBodyRef}
              workdir={browsableWorkdir}
              autosaveReady={autosaveReady}
              remoteHostId={remoteHostId}
              deviceId={deviceId}
              sessionId={sessionId}
              relPath={selectedPath}
              content={content}
              onSaved={setLocalContent}
              jumpQuery={searchParams.get('search') || null}
              jumpLine={(() => {
                const v = searchParams.get('line');
                if (!v) return null;
                const n = Number.parseInt(v, 10);
                return Number.isFinite(n) && n > 0 ? n : null;
              })()}
              onSearchJumpConsumed={handleSearchJumpConsumed}
            />
          </div>
          <InteractionPromptSlot className="empty:hidden py-3" />
        </div>
        {!railCollapse.collapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('ccAgent.workdirBrowse.chatRail.resizeAria')}
            onPointerDown={rail.handleDragStart}
            onDoubleClick={rail.resetWidth}
            className="absolute right-0 top-0 z-raised h-full w-[4px] cursor-col-resize group/handle"
          >
            <div
              className={cn(
                'absolute right-0 top-0 h-full w-px transition-colors',
                rail.isDragging
                  ? 'bg-sidebar-action-icon'
                  : 'bg-transparent group-hover/handle:bg-sidebar-action-icon',
              )}
            />
          </div>
        )}
      </div>

      <div
        style={{ width: railCollapse.collapsed ? 0 : rail.width }}
        aria-hidden={railCollapse.collapsed || undefined}
        className={cn(
          'h-full shrink-0 flex flex-col min-h-0 [contain:layout_paint_style]',
          'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:duration-0',
          rail.isDragging && '!transition-none',
        )}
      >
        <SessionTabsBar
          activeSessionId={sessionId ?? null}
          sessions={sortedWorkdirSessions}
          onActivate={handleActivateSession}
          onCreateNew={handleCreateNewSession}
          canCreateNew={!deviceId}
          onClose={handleCloseSession}
          onRename={handleRenameSession}
        />
        <div className="min-h-0 flex-1 overflow-x-auto chat-rail-compact">
          {currentSession && !deviceId && isOrcaLeadSession(currentSession) ? (
            <OrcaSplitView
              leadSessionId={currentSession.id}
              reportAgentIslandVisibility={!railCollapse.collapsed}
            />
          ) : (
            <CCAgentSessionView viewVisible={!railCollapse.collapsed} />
          )}
        </div>
      </div>
    </div>
  );
}
