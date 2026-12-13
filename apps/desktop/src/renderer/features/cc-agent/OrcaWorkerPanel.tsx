import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Columns2, X } from 'lucide-react';

import { isSharedTaskPeer } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { cn } from '@/lib/utils';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isAgentIslandSupported } from '@/hooks/useAgentIslandSettings';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { toast } from '@/lib/toast';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentSessionView } from './CCAgentSessionView';
import { CreateWorkerPopover, type WorkerLeadModelDefault } from './CreateWorkerPopover';
import { EditWorkerPopover } from './EditWorkerPopover';
import { RemoteWorkerSessionPane } from './RemoteWorkerSessionPane';
import { WorkerListToolbar } from './RolePillDropdown';
import { useOrcaWorkerSelection } from './hooks/useOrcaWorkerSelection';
import { useOrcaTeamEnableRun } from './OrcaTeamEnableDialog';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { isTeamEnableRunBlocking, orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { requestCreateOrcaMember } from './orcaMemberCreation';
import { readOrcaCreationRoster, rosterTeamId } from './orcaMemberCreationState';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { useWorkerAgentDevices } from './hooks/useWorkerAgentDevices';
import type { WorkerTeamAppend } from './workerTeamDraft';
import { snapshotWorkerTeamAppend } from './workerTeamAppend';
import { subscribeNewWorkerShortcut } from './lib/newWorkerShortcut';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

export interface OrcaWorkerPanelProps {
  leadSessionId: string;
  leadTaskTitle?: string;
  leadBotId?: string | null;
  deviceId?: string | null;
  agentDeviceId?: string | null;
  leadPermissionMode?: string | null;
  leadModel?: WorkerLeadModelDefault | null;
  sshRemote?: boolean;
  viewVisible: boolean;
  chatRealtime?: boolean;
  focusWorkerSessionId?: string | null;
  focusWorkerHintRevision?: number;
  searchJump?: ConversationSearchJump | null;
  onFocusWorkerSessionIdConsumed?: (revision: number) => void;
  onSelectionIntentCleared?: (revision: number) => void;
  onSearchJumpConsumed?: () => void;
  onViewWorkerInMainWindow?: (workerSessionId: string) => void;
}

function useLeadDeviceWorkerOrigins(
  leadDeviceId: string | null,
  workerSessionIds: readonly string[],
  selectedSessionId: string | null,
): boolean {
  const key = leadDeviceId
    ? JSON.stringify([leadDeviceId, [...workerSessionIds, ...(selectedSessionId ? [selectedSessionId] : [])]])
    : null;
  useLayoutEffect(() => {
    if (!key) return;
    const [deviceId, sessionIds] = JSON.parse(key) as [string, string[]];
    for (const sessionId of new Set(sessionIds)) {
      if (remoteProjectsStore.getSessionDeviceId(sessionId) === undefined) {
        remoteProjectsStore.pinSessionOrigin(deviceId, sessionId);
      }
    }
  }, [key]);
  const selectedOrigin = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (selectedSessionId ? remoteProjectsStore.getSessionDeviceId(selectedSessionId) : undefined),
  );
  return !leadDeviceId || !selectedSessionId || selectedOrigin !== undefined;
}

function sameVisibleSessionPayload(
  a: string | string[] | null,
  b: string | string[] | null,
): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function OrcaWorkerPanel({
  leadSessionId,
  leadTaskTitle,
  leadBotId,
  deviceId,
  agentDeviceId,
  leadPermissionMode,
  leadModel,
  sshRemote,
  viewVisible,
  chatRealtime = true,
  focusWorkerSessionId,
  focusWorkerHintRevision,
  searchJump,
  onFocusWorkerSessionIdConsumed,
  onSelectionIntentCleared,
  onSearchJumpConsumed,
  onViewWorkerInMainWindow,
}: OrcaWorkerPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const workerConversationVisible = viewVisible && !isSidebarWindow();
  const workerAgentDevices = useWorkerAgentDevices({
    controlledDeviceId: agentDeviceId === undefined ? undefined : deviceId,
    leadAgentDeviceId: agentDeviceId,
    sshRemote,
  });
  const {
    workers,
    focusedWorker,
    activeWorkerCount,
    softLimit,
    hardLimit,
    refreshCreationState,
    selectedWorkerRecord,
    selectedWorkerId,
    workerSessionId,
    createOpen,
    setCreateOpen,
    editWorker,
    handleCloseEditWorker,
    handleOpenEditWorker,
    handleUpdateWorker,
    handleCreateWorker,
    handleSwitchFocus,
    handleArchiveWorker,
  } = useOrcaWorkerSelection({
    leadSessionId,
    deviceId: deviceId ?? undefined,
    viewVisible: workerConversationVisible,
    focusWorkerSessionId,
    focusWorkerHintRevision,
    searchJump,
    onFocusWorkerSessionIdConsumed,
    onSelectionIntentCleared,
  });
  const lastAgentIslandPayloadRef = useRef<string | string[] | null>(null);
  const [splitWorkerId, setSplitWorkerId] = useState<string | null>(null);
  useEffect(() => {
    setSplitWorkerId(null);
  }, [leadSessionId]);
  const shownWorker = selectedWorkerRecord ?? focusedWorker;
  const secondaryWorker = useMemo(() => {
    if (isSidebarWindow() || !splitWorkerId || !shownWorker || workers.length < 2) return null;
    const pinned = workers.find((w) => w.workerId === splitWorkerId && w.workerId !== shownWorker.workerId);
    if (pinned) return pinned;
    return workers.find((w) => w.workerId !== shownWorker.workerId) ?? null;
  }, [shownWorker, splitWorkerId, workers]);
  const handleToggleSplitWorker = useCallback(() => {
    if (secondaryWorker) {
      setSplitWorkerId(null);
      return;
    }
    const candidate = workers.find((w) => w.workerId !== shownWorker?.workerId);
    if (candidate) setSplitWorkerId(candidate.workerId);
  }, [secondaryWorker, shownWorker?.workerId, workers]);
  const remoteDevice =
    shownWorker && shownWorker.sessionId === workerSessionId
      ? shownWorker.executionDevice
      : undefined;
  const secondaryRemoteDevice = secondaryWorker?.executionDevice;
  const workerOriginReady = useLeadDeviceWorkerOrigins(
    typeof deviceId === 'string' ? deviceId : null,
    workers.filter((worker) => !worker.executionDevice && worker.sessionId).map((worker) => worker.sessionId),
    workerSessionId && !remoteDevice ? workerSessionId : null,
  );

  const editingRemote = typeof deviceId === 'string';
  const editWorkerAgent = (selectedWorkerRecord ?? focusedWorker)?.agent;
  const editCapabilities = useAgentCapabilities(
    editWorkerAgent && editWorkerAgent !== 'acp' ? editWorkerAgent : 'codex',
    editingRemote ? deviceId : undefined,
  );
  const canEditWorker =
    deviceId !== undefined &&
    (!editingRemote || editCapabilities.capabilities?.supportsOrcaWorkerUpdate === true);

  const teamProgressViewId = useId();
  const { run, viewing, blockingRun } = useOrcaTeamEnableRun(leadSessionId, teamProgressViewId);
  const appendAllowed = deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')
    && !window.electronAPI?.hostClientMode && isOrcaTeamModeEnabled();
  const [appendEntry, setAppendEntry] = useState<{
    leadSessionId: string;
    deviceId: typeof deviceId;
    owner: DataOwnerGeneration;
    result: WorkerTeamAppend;
  } | null>(null);
  const leadTitle = leadTaskTitle || t('ccAgent.common.unnamedSession');
  const appendTeam = appendAllowed && !blockingRun && appendEntry?.leadSessionId === leadSessionId
    && appendEntry.deviceId === deviceId && isDataOwnerGenerationCurrent(appendEntry.owner) ? appendEntry.result : undefined;
  const currentAppendRoute = useRef({ leadSessionId, deviceId });
  currentAppendRoute.current = { leadSessionId, deviceId };

  const openCreateRevision = useRef(0);
  const [preferSingle, setPreferSingle] = useState(false);
  useLayoutEffect(() => () => { openCreateRevision.current += 1; }, []);

  const openCreate = useCallback(async (isActive: () => boolean = () => true, fromShortcut = false, single = fromShortcut) => {
    const revision = ++openCreateRevision.current;
    const owner = getDataOwnerGeneration();
    const result = await refreshCreationState();
    const isCurrent = () => revision === openCreateRevision.current && isActive() && isDataOwnerGenerationCurrent(owner)
      && currentAppendRoute.current.leadSessionId === leadSessionId && currentAppendRoute.current.deviceId === deviceId;
    if (!isCurrent()) return;

    if (result.status !== 'applied') {
      toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return;
    }
    const activeCount = result.workers.filter((worker) =>
      isActiveWorkerStatus(worker.status),
    ).length;
    if (result.hardLimit === null ? fromShortcut : activeCount >= result.hardLimit) return;
    const currentRoster = !appendAllowed ? null : result.workers.length
      ? { teamId: rosterTeamId(leadSessionId, result.workers), workers: result.workers }
      : await readOrcaCreationRoster(leadSessionId, deviceId, { confirmEmptyTeam: true });
    if (!isCurrent()) return;
    const appendSnapshot = currentRoster?.teamId
      ? snapshotWorkerTeamAppend(currentRoster.teamId, currentRoster.workers, deviceId ?? null, t)
      : null;
    setAppendEntry(appendSnapshot ? { leadSessionId, deviceId, owner, result: appendSnapshot } : null);
    setPreferSingle(single);
    setCreateOpen(true);
  }, [appendAllowed, deviceId, leadSessionId, refreshCreationState, setCreateOpen, t]);

  useEffect(() => () => orcaTeamEnableRuns.background(teamProgressViewId), [teamProgressViewId]);
  useLayoutEffect(() => {
    if (!viewVisible) orcaTeamEnableRuns.background(teamProgressViewId);
  }, [teamProgressViewId, viewVisible]);
  const background = () => orcaTeamEnableRuns.background(teamProgressViewId);
  const progress = useOrcaTeamCanvasProgress(viewVisible && viewing ? run : undefined, {
    appending: true,
    onBackground: background,
    onClose: background,
    onEscape: background,
    onDone: async () => { if (run) await orcaTeamEnableRuns.complete(run, teamProgressViewId); },
    onSwitchToSingle: () => {
      if (!run || isTeamEnableRunBlocking(run)) return;
      background();
      void openCreate(undefined, false, true);
    },
  });
  const activeAppendTeam = viewing ? run?.appendTeam : appendTeam;
  const closeCreate = () => {
    openCreateRevision.current += 1;
    setCreateOpen(false);
    setAppendEntry(null);
  };

  const handleOpenSettings = useCallback(() => {
    navigate('/settings?section=collaboration');
  }, [navigate]);

  const activeTeamBotIds = useMemo(() => {
    const keys: string[] = [];
    if (leadBotId) keys.push(`local:${leadBotId}`);
    for (const worker of workers) {
      if (isActiveWorkerStatus(worker.status) && worker.bot?.id) {
        const scope = worker.executionDevice?.deviceId ?? 'local';
        keys.push(`${scope}:${worker.bot.id}`);
      }
    }
    return keys;
  }, [leadBotId, workers]);

  useEffect(() => {
    if (!viewVisible) return;
    let active = true;
    const unsubscribe = subscribeNewWorkerShortcut(async (targetLeadId) => {
      if (targetLeadId && targetLeadId !== leadSessionId) return false;
      await openCreate(() => active, true);
      return true;
    }, leadSessionId);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [leadSessionId, openCreate, viewVisible]);

  useEffect(() => {
    if (!isAgentIslandSupported()) return;
    const visibleSessionIds =
      workerConversationVisible && workerSessionId && workerSessionId !== leadSessionId
        ? [leadSessionId, workerSessionId]
        : leadSessionId;
    if (!sameVisibleSessionPayload(lastAgentIslandPayloadRef.current, visibleSessionIds)) {
      lastAgentIslandPayloadRef.current = visibleSessionIds;
      void window.electronAPI.agentIsland?.setVisibleSession?.(visibleSessionIds);
    }
  }, [leadSessionId, workerConversationVisible, workerSessionId]);

  useEffect(() => {
    return () => {
      if (!isAgentIslandSupported()) return;
      if (lastAgentIslandPayloadRef.current !== leadSessionId) {
        lastAgentIslandPayloadRef.current = leadSessionId;
        void window.electronAPI.agentIsland?.setVisibleSession?.(leadSessionId);
      }
    };
  }, [leadSessionId]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-content-area">
      <div className="flex h-8 shrink-0 items-center border-b border-border/40 px-3 text-11 font-medium leading-none text-muted-foreground">
        <WorkerListToolbar
          leadSessionId={leadSessionId}
          worker={selectedWorkerRecord ?? focusedWorker}
          workers={workers}
          selectedWorkerId={selectedWorkerId}
          activeWorkerCount={activeWorkerCount}
          softLimit={softLimit}
          hardLimit={hardLimit}
          onSwitchFocus={handleSwitchFocus}
          onOpenCreate={() => void openCreate()}
          onOpenSettings={isSidebarWindow() || deviceId !== null ? undefined : handleOpenSettings}
          pluginEngineDeviceId={typeof deviceId === 'string' ? deviceId : undefined}
          onArchiveWorker={handleArchiveWorker}
          onEditWorker={canEditWorker ? handleOpenEditWorker : undefined}
          clearAttentionWhenVisible={workerConversationVisible}
          trailingActions={
            !isSidebarWindow() && workers.length >= 2 ? (
              <Tip
                text={
                  secondaryWorker
                    ? t('orca.split.collapseSplitWorkers')
                    : t('orca.split.expandSplitWorkers')
                }
              >
                <button
                  type="button"
                  aria-label={
                    secondaryWorker
                      ? t('orca.split.collapseSplitWorkers')
                      : t('orca.split.expandSplitWorkers')
                  }
                  aria-pressed={Boolean(secondaryWorker)}
                  className={cn(
                    'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors',
                    secondaryWorker
                      ? 'border-[var(--accent-cta-bg)] bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
                      : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                  )}
                  onClick={handleToggleSplitWorker}
                >
                  <Columns2 size={13} aria-hidden />
                </button>
              </Tip>
            ) : undefined
          }
        />
      </div>
      <div className={cn(
        'chat-rail-compact min-h-0 flex-1',
        secondaryWorker && 'grid grid-cols-2 divide-x divide-border/40',
      )}>
        {workerSessionId && isSidebarWindow() ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm text-muted-foreground">
              {t('orca.split.workerHiddenInSeparateWindow')}
            </p>
            {onViewWorkerInMainWindow && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onViewWorkerInMainWindow(workerSessionId)}
              >
                {t('orca.split.viewWorkerInMainWindow')}
              </Button>
            )}
          </div>
        ) : workerSessionId && remoteDevice ? (
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {secondaryWorker && shownWorker ? (
              <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
                {shownWorker.bot ? (
                  <BotAvatar
                    bot={shownWorker.executionDevice?.deviceId ? { ...shownWorker.bot, deviceId: shownWorker.executionDevice.deviceId } : shownWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{shownWorker.bot?.name ?? shownWorker.role}</span>
                {shownWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {shownWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <RemoteWorkerSessionPane
                key={workerSessionId}
                leadSessionId={leadSessionId}
                device={remoteDevice}
                viewVisible={viewVisible}
                chatRealtime={chatRealtime}
                searchJumpProp={searchJump}
                onSearchJumpConsumed={onSearchJumpConsumed}
              />
            </div>
          </div>
        ) : workerSessionId && !workerOriginReady ? null : workerSessionId ? (
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {secondaryWorker && shownWorker ? (
              <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
                {shownWorker.bot ? (
                  <BotAvatar
                    bot={shownWorker.executionDevice?.deviceId ? { ...shownWorker.bot, deviceId: shownWorker.executionDevice.deviceId } : shownWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{shownWorker.bot?.name ?? shownWorker.role}</span>
                {shownWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {shownWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <CCAgentSessionView
                key={workerSessionId}
                sessionIdProp={workerSessionId}
                compact
                orcaMode
                compactToolbar
                viewVisible={viewVisible}
                chatRealtime={chatRealtime}
                searchJumpProp={searchJump}
                onSearchJumpConsumed={onSearchJumpConsumed}
                navigationMode="sidebar-embedded"
                sidebarTargetSessionId={leadSessionId}
              />
            </div>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {t('orca.split.waitingForWorker')}
          </div>
        )}
        {secondaryWorker ? (
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="flex h-7 shrink-0 items-center justify-between gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                {secondaryWorker.bot ? (
                  <BotAvatar
                    bot={secondaryWorker.executionDevice?.deviceId ? { ...secondaryWorker.bot, deviceId: secondaryWorker.executionDevice.deviceId } : secondaryWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{secondaryWorker.bot?.name ?? secondaryWorker.role}</span>
                {secondaryWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {secondaryWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                aria-label={t('orca.split.collapseSplitWorkers')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                onClick={() => setSplitWorkerId(null)}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              {secondaryRemoteDevice ? (
                <RemoteWorkerSessionPane
                  key={secondaryWorker.sessionId}
                  leadSessionId={leadSessionId}
                  device={secondaryRemoteDevice}
                  viewVisible={viewVisible}
                  chatRealtime={chatRealtime}
                />
              ) : (
                <CCAgentSessionView
                  key={secondaryWorker.sessionId}
                  sessionIdProp={secondaryWorker.sessionId}
                  compact
                  orcaMode
                  compactToolbar
                  viewVisible={viewVisible}
                  chatRealtime={chatRealtime}
                  navigationMode="sidebar-embedded"
                  sidebarTargetSessionId={leadSessionId}
                />
              )}
            </div>
          </div>
        ) : null}
      </div>
      <CreateWorkerPopover
        leadSessionId={leadSessionId}
        open={createOpen && !viewing}
        openInSingleMode={preferSingle || !appendTeam}
        onClose={closeCreate}
        onCreate={handleCreateWorker}
        appendTeam={activeAppendTeam}
        teamProgress={progress}
        favoritesContext={activeAppendTeam ? {
          leadSessionId,
          leadIsOnCurrentComputer: deviceId === null,
          capabilities: null,
        } : undefined}
        teamEnable={appendTeam ? {
          leadName: leadTitle,
          onSubmit: (members, draft, canvas) => {
            const started = orcaTeamEnableRuns.start({
              leadSessionId,
              leadDeviceId: deviceId ?? undefined,
              expectedTeamId: appendTeam.id,
              members,
              append: requestCreateOrcaMember,
            }, draft, undefined, { viewId: teamProgressViewId, canvas, leadTitle, appendTeam });
            if (started) closeCreate();
            return Boolean(started);
          },
        } : undefined}
        deviceId={deviceId ?? undefined}
        sshRemote={sshRemote}
        executionDevicesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}
        projectSelectionEnabled={deviceId !== undefined}
        leadAgentDeviceId={workerAgentDevices.leadAgentDeviceId}
        actualLeadAgentDeviceId={agentDeviceId === undefined ? 'unknown' : agentDeviceId}
        remoteAgentDevices={workerAgentDevices.devices}
        catalogHostDeviceId={workerAgentDevices.catalogHostDeviceId}
        pluginEnginesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}
        leadPermissionMode={leadPermissionMode}
        leadModel={leadModel}
        excludeBotId={leadBotId}
        excludeBotIds={activeTeamBotIds}
      />
      <EditWorkerPopover
        open={!!editWorker}
        worker={editWorker}
        onClose={handleCloseEditWorker}
        onSave={handleUpdateWorker}
      />
    </div>
  );
}
