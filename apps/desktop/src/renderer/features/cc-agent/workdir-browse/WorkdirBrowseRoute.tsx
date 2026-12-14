import { readBindingActionState } from '../lib/sessionBindingAction';

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useCCSessions } from '@/hooks/useCCSessions';
import { InteractionPromptSlot } from '@/components/interaction-portal';
import { focusAnnotationPreviewForHost } from '@/components/chat/messageStreamAnnotationGuard';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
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
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { rememberCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { resolveDirectLocalSessionDefaults } from '../lib/directLocalSessionDefaults';
import { isAgentIslandSupported } from '@/hooks/useAgentIslandSettings';
import { resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail } from '@/lib/agentIslandVisibleSessionRoute';
import type { AgentKind } from '@/lib/ccAgent.types';
import { CCAgentSessionView } from '../CCAgentSessionView';
import { useGuardedSessionNavigate } from '../embeddedSessionNavigation';
import { CindyMakeSessionGate } from '../CindyMakeSessionGate';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import {
  comparePinnedByStatusThenPinnedDesc,
  compareSessionsByStatusThenSortTimeDesc,
  normalizeWorkingDir,
  projectIdentityKeyForSession,
} from '../lib/projectGrouping';
import { isOrcaLeadSession, isOrcaWorkerSession, isArchivedOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { OrcaSplitView } from '../OrcaSplitView';
import { useFileContent } from './hooks/useFileContent';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { resolveDocModeFilesSession } from './lib/docModeSwitchProjects';
import { useChatRailResize } from './hooks/useChatRailResize';
import { useChatRailCollapsed } from './hooks/useChatRailCollapsed';
import { FileBodyView, type FileBodyHandle } from './FileBodyView';
import { useConfirmSwitchAwayIfDirty } from './hooks/useConfirmSwitchAwayIfDirty';
import { FileTabsBar } from './FileTabsBar';
import { SessionTabsBar } from './SessionTabsBar';
import { addTab as storeAddTab } from './lib/openTabsStore';
import { saveSelectedFile } from './lib/selectedFileStore';
import {
  buildNormalFileSelectionParams,
  clearConsumedSearchJumpParams,
} from './lib/fileSelectionParams';

const log = createLogger('cc-agent.workdir-browse.route');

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
  const navigate = useGuardedSessionNavigate();
  const fileBodyHostId = sessionId ?? 'workdir-route';
  const blockDocumentLeave = useCallback(
    () => focusAnnotationPreviewForHost(fileBodyHostId),
    [fileBodyHostId],
  );

  const sessionsHook = useCCSessions({ includeArchived: 'all' });
  const { confirmThree } = useConfirmDialog();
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

  const sortedWorkdirSessions = useMemo(() => {
    if (!browsableWorkdir) return [];
    const normWorkdir = normalizeWorkingDir(browsableWorkdir);
    if (!normWorkdir) return [];
    const currentProjectKey = currentSession ? projectIdentityKeyForSession(currentSession) : null;
    if (!currentProjectKey) return [];
    const list = sessionsHook.sessions.filter(
      (s) =>
        projectIdentityKeyForSession(s) === currentProjectKey &&
        s.status === 'active' &&
        (CINDY_MAKE_ENABLED || !isCindyMakeSource(s.source)) &&
        !isOrcaWorkerSession(s),
    );
    return list.slice().sort((a, b) => {
      const aPinned = a.pinnedAt != null;
      const bPinned = b.pinnedAt != null;
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return aPinned
        ? comparePinnedByStatusThenPinnedDesc(a, b)
        : compareSessionsByStatusThenSortTimeDesc(a, b);
    });
  }, [sessionsHook.sessions, browsableWorkdir, currentSession]);

  const selectedPath = searchParams.get('file');
  const { content, setLocal: setLocalContent } = useFileContent(browsableWorkdir, selectedPath, remoteHostId, deviceId);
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

  const confirmSwitchAway = useConfirmSwitchAwayIfDirty(sessionId ?? null);

  const handleActivate = useCallback(
    async (relPath: string) => {
      if (!(await confirmSwitchAway(selectedPath, relPath))) return;
      setSearchParams(
        (prev) => buildNormalFileSelectionParams(prev, relPath),
        { replace: true },
      );
      saveSelectedFile(browsableWorkdir, relPath);
      storeAddTab(browsableWorkdir, relPath);
    },
    [setSearchParams, browsableWorkdir, confirmSwitchAway, selectedPath],
  );

  const handleActivateAfterClose = useCallback(
    (relPath: string) => {
      setSearchParams(
        (prev) => buildNormalFileSelectionParams(prev, relPath),
        { replace: true },
      );
      saveSelectedFile(browsableWorkdir, relPath);
      storeAddTab(browsableWorkdir, relPath);
    },
    [setSearchParams, browsableWorkdir],
  );

  const handleBeforeCloseFile = useCallback(
    async (relPath: string): Promise<boolean> => {
      if (relPath !== selectedPath) return true;
      const handle = fileBodyRef.current;
      if (handle?.hasUnsavedAnnotationPreview()) return false;
      if (!handle || !handle.isDirty()) return true;
      const choice = await confirmThree({
        title: t('ccAgent.workdirBrowse.confirmSwitchAway.title'),
        description: t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionCloseTab', { path: relPath }),
        confirmText: t('ccAgent.workdirBrowse.confirmSwitchAway.save'),
        tertiaryText: t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary'),
        cancelText: t('ccAgent.workdirBrowse.confirmSwitchAway.cancel'),
      });
      if (choice === 'cancel') return false;
      if (choice === 'tertiary') return true;
      return await handle.save();
    },
    [selectedPath, confirmThree, t],
  );

  const handleActivateSession = useCallback(
    (nextId: string) => {
      if (nextId === sessionId) return;
      const search = searchParams.toString();
      navigate(`/cc-agent/files/${nextId}${search ? `?${search}` : ''}`, { replace: true });
    },
    [navigate, searchParams, sessionId],
  );

  const handleCreateNewSession = useCallback(async (agentKind: AgentKind) => {
    if (!browsableWorkdir || deviceId || blockDocumentLeave()) return;
    const owner = getDataOwnerGeneration();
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
      const search = searchParams.toString();
      navigate(`/cc-agent/files/${newSession.id}${search ? `?${search}` : ''}`, { replace: true });
    } catch (err) {
      log.error('failed to create session in doc mode', err);
    }
  }, [navigate, searchParams, sessionsHook, browsableWorkdir, remoteHostId, deviceId, blockDocumentLeave]);

  const handleCloseSession = useCallback(
    async (closingId: string, neighborId: string | null) => {
      if (closingId === sessionId && blockDocumentLeave()) return;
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
      if (!confirmation.confirmed || !isDataOwnerGenerationCurrent(owner) || (closingId === sessionId && blockDocumentLeave())) return;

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
        if (neighborId) {
          navigate(`/cc-agent/files/${neighborId}${search ? `?${search}` : ''}`, { replace: true });
        } else {
          navigate('/cc-agent', { replace: true });
        }
      }
    },
    [blockDocumentLeave, confirmTaskArchive, navigate, searchParams, sessionId, sessionsHook, t],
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
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('file');
        return next;
      },
      { replace: true },
    );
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
          />
          <div className="min-h-0 flex-1">
            <FileBodyView
              ref={fileBodyRef}
              workdir={browsableWorkdir}
              hostId={fileBodyHostId}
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
