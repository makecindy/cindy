import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { extractIpcError } from '@/utils/ipcError';
import type { EditWorkerForm } from './workerIdentityEdit';
import type { CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { getWorkerProjectionSnapshot, revalidateWorkersProjection, subscribeWorkerProjection, type WorkerCreationRefreshResult, type WorkerInfo } from './hooks/workerProjectionStore';
import { useOrcaTeamEnableRun } from './OrcaTeamEnableDialog';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns, type TeamEnableMember } from './orcaTeamEnableRun';
import { requestCreateOrcaMember } from './orcaMemberCreation';
import { readOrcaCreationRoster, rosterTeamId } from './orcaMemberCreationState';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import type { WorkerTeamAppend, WorkerTeamCanvas, WorkerTeamDraft, WorkerTeamLimits } from './workerTeamDraft';
import { archiveOrcaWorker, confirmWorkerArchive, type WorkerArchiveConfirm } from './workerArchive';
import { snapshotWorkerTeamAppend } from './workerTeamAppend';
import { isOrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import { resolveWorkerRuntimeTarget, sameWorkerRuntimeTarget, readWorkerRuntimeSession, WorkerRuntimeUnavailable } from './existingWorkerRuntime';
import type { WorkerRuntimeAccess } from './useExistingWorkerRuntime';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

type OpenMode = 'default' | 'single' | 'team';
type OpenCreate = (mode?: OpenMode, isActive?: () => boolean) => Promise<void>;
const leadDialogs = new Map<string, { deviceId: string | null; owner: DataOwnerGeneration; open: OpenCreate }>();

export function canOpenOrcaAppendDialog(deviceId: string | null | undefined, sshRemote?: boolean): boolean {
  return deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')
    && !window.electronAPI?.hostClientMode && isOrcaTeamModeEnabled();
}

export function registerLeadWorkerCreationDialog(leadSessionId: string, deviceId: string | null, open: OpenCreate) {
  const entry = { deviceId, owner: getDataOwnerGeneration(), open };
  leadDialogs.set(leadSessionId, entry);
  return () => { if (leadDialogs.get(leadSessionId) === entry) leadDialogs.delete(leadSessionId); };
}

export function getLeadWorkerCreationDialog(leadSessionId: string, deviceId: string | null | undefined): OpenCreate | undefined {
  const entry = leadDialogs.get(leadSessionId);
  return entry && entry.deviceId === deviceId && isDataOwnerGenerationCurrent(entry.owner) ? entry.open : undefined;
}

export function useOrcaWorkerCreationDialog({
  leadSessionId, leadTitle, deviceId, sshRemote, viewVisible, open, setOpen, refreshCreationState,
}: {
  leadSessionId: string;
  leadTitle: string;
  deviceId: string | null | undefined;
  sshRemote?: boolean;
  viewVisible: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  refreshCreationState: () => Promise<WorkerCreationRefreshResult>;
}) {
  const { t } = useTranslation();
  const viewId = useId();
  const localDeviceId = useOptionalAuthDeviceId();
  const { run, viewing, blockingRun } = useOrcaTeamEnableRun(deviceId === undefined ? undefined : leadSessionId, viewId, deviceId);
  const appendAllowed = canOpenOrcaAppendDialog(deviceId, sshRemote);
  const singleCardAllowed = appendAllowed && !isSidebarWindow();
  const [entry, setEntry] = useState<{
    leadSessionId: string;
    deviceId: typeof deviceId;
    owner: DataOwnerGeneration;
    revision: number;
    mode: OpenMode;
    appendTeam: WorkerTeamAppend | null;
    workers: readonly WorkerInfo[];
    limits: WorkerTeamLimits | null;
  } | null>(null);
  const currentEntry = entry?.leadSessionId === leadSessionId && entry.deviceId === deviceId
    && isDataOwnerGenerationCurrent(entry.owner) ? entry : null;
  const creationOpen = open && currentEntry !== null;
  const route = useRef({ leadSessionId, deviceId, viewVisible, viewing, open: creationOpen });
  route.current = { leadSessionId, deviceId, viewVisible, viewing, open: creationOpen };
  const revision = useRef(0);
  const archivePending = useRef(false);
  const identityPending = useRef(false);
  const settingsPending = useRef(false);
  const editCapabilities = useAgentCapabilities(creationOpen && deviceId ? 'codex' : null, deviceId ?? undefined);
  const canEditWorker = deviceId !== undefined &&
    (!deviceId || editCapabilities.capabilities?.supportsOrcaWorkerUpdate === true);
  const [archiving, setArchiving] = useState(false);
  useLayoutEffect(() => () => { revision.current++; }, [leadSessionId, deviceId, viewVisible]);
  const appendTeam = appendAllowed && !blockingRun ? currentEntry?.appendTeam ?? undefined : undefined;
  const openCreate = useCallback<OpenCreate>(async (mode = 'default', isActive = () => true) => {
    if (route.current.open || archivePending.current) return;
    const request = ++revision.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === revision.current && route.current.viewVisible && isActive()
      && isDataOwnerGenerationCurrent(owner) && route.current.leadSessionId === leadSessionId
      && route.current.deviceId === deviceId;
    const showRunningBatch = () => {
      if (!appendAllowed) return false;
      const blocking = orcaTeamEnableRuns.getSnapshot().runs.find(item =>
        isTeamEnableRunForSession(item, leadSessionId, deviceId) && isTeamEnableRunBlocking(item));
      if (!blocking) return false;
      setOpen(false);
      setEntry(null);
      orcaTeamEnableRuns.view(blocking, viewId);
      return true;
    };
    if (!isCurrent() || (mode === 'team' && !appendAllowed) || showRunningBatch()) return;
    const result = await refreshCreationState();
    if (!isCurrent() || showRunningBatch()) return;
    if (result.status !== 'applied') {
      toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return;
    }
    const activeCount = result.workers.filter(worker => isActiveWorkerStatus(worker.status)).length;
    if (mode !== 'team' && (result.hardLimit === null ? mode === 'single' : activeCount >= result.hardLimit)) return;
    const roster = !appendAllowed ? null : result.workers.length
      ? { teamId: rosterTeamId(leadSessionId, result.workers), workers: result.workers }
      : await readOrcaCreationRoster(leadSessionId, deviceId, { confirmEmptyTeam: true });
    if (!isCurrent() || showRunningBatch()) return;
    const team = roster?.teamId ? snapshotWorkerTeamAppend(roster.teamId, roster.workers, deviceId ?? null, t) : null;
    if (mode === 'team' && !team) {
      toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return;
    }
    const limits = result.hardLimit === null || !Number.isSafeInteger(result.hardLimit) ? null : {
      activeCount: roster ? roster.workers.filter(worker => isActiveWorkerStatus(worker.status)).length : activeCount,
      hardLimit: result.hardLimit,
      softLimit: result.softLimit,
    };
    setEntry({
      leadSessionId, deviceId, owner, revision: request, mode, appendTeam: team, workers: roster?.workers ?? [], limits,
    });
    setOpen(true);
  }, [appendAllowed, deviceId, leadSessionId, refreshCreationState, setOpen, t, viewId]);

  useEffect(() => () => orcaTeamEnableRuns.background(viewId), [viewId]);
  useLayoutEffect(() => {
    if (!viewVisible) {
      orcaTeamEnableRuns.background(viewId);
      if (open) setOpen(false);
      if (entry) setEntry(null);
    }
  }, [entry, open, viewId, viewVisible, setOpen]);
  const background = () => orcaTeamEnableRuns.background(viewId);
  const progress = useOrcaTeamCanvasProgress(viewVisible && viewing ? run : undefined, {
    appending: Boolean(run?.appendTeam),
    onBackground: background,
    onClose: background,
    onEscape: background,
    onDone: async () => { if (run) await orcaTeamEnableRuns.complete(run, viewId); },
    onSwitchToSingle: () => {
      if (!run || isTeamEnableRunBlocking(run)) return;
      background();
      void openCreate('single');
    },
  });
  const activeAppendTeam = viewing ? run?.appendTeam : appendTeam;
  const close = () => {
    revision.current++;
    setOpen(false);
    setEntry(null);
  };
  const isCurrentAppend = () => Boolean(appendTeam && currentEntry && route.current.viewVisible && route.current.open
    && !route.current.viewing && route.current.leadSessionId === leadSessionId && route.current.deviceId === deviceId
    && revision.current === currentEntry.revision && isDataOwnerGenerationCurrent(currentEntry.owner)
    && (getSessionDeviceId(leadSessionId) ?? null) === deviceId
    && isOrcaTeamModeEnabled()
    && !orcaTeamEnableRuns.getSnapshot().runs.some(item =>
      isTeamEnableRunForSession(item, leadSessionId, deviceId) && isTeamEnableRunBlocking(item)));
  useEffect(() => {
    if (!appendTeam || !currentEntry || !creationOpen || viewing) return;
    return subscribeWorkerProjection(leadSessionId, () => {
      const snapshot = getWorkerProjectionSnapshot(leadSessionId);
      if (snapshot.workerStatus !== 'applied' || (snapshot.leadDeviceId ?? null) !== deviceId
        || !isCurrentAppend() || archivePending.current || rosterTeamId(leadSessionId, snapshot.workers) !== appendTeam.id) return;
      const active = new Set(snapshot.workers.filter(worker => isActiveWorkerStatus(worker.status)).map(worker => worker.workerId));
      if (appendTeam.existingMembers.every(member => active.has(member.id))) return;
      setEntry({
        ...currentEntry,
        revision: ++revision.current,
        workers: snapshot.workers,
        appendTeam: snapshotWorkerTeamAppend(appendTeam.id, snapshot.workers, deviceId ?? null, t),
        limits: currentEntry.limits && { ...currentEntry.limits, activeCount: active.size },
      });
    });
  }, [appendTeam, creationOpen, currentEntry, deviceId, leadSessionId, t, viewing]);
  const updateExistingMember = async (workerId: string, patch: EditWorkerForm) => {
    if (!currentEntry || !appendTeam || !canEditWorker || identityPending.current || settingsPending.current || archivePending.current
      || !isCurrentAppend() || !appendTeam.existingMembers.some(member => member.id === workerId)) return undefined;
    identityPending.current = true;
    try {
      const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId);
      const result = await workflows.updateWorker({ leadSessionId, workerId, ...patch });
      if (!isCurrentAppend()) return undefined;
      if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true
        || !('workerId' in result) || result.workerId !== workerId || !('role' in result) || typeof result.role !== 'string'
        || !('label' in result) || (result.label !== null && typeof result.label !== 'string')) {
        return t('orca.editWorker.saveFailed');
      }
      const { role, label } = result;
      const fresh = await refreshCreationState().catch(() => null);
      if (!isCurrentAppend()) return undefined;
      if (fresh?.status === 'applied' && rosterTeamId(leadSessionId, fresh.workers) !== appendTeam.id) {
        close();
        return undefined;
      }
      const workers = fresh?.status === 'applied' ? fresh.workers : currentEntry.workers.map(worker =>
        worker.workerId === workerId ? { ...worker, role, label } : worker);
      setEntry({
        ...currentEntry,
        workers,
        appendTeam: snapshotWorkerTeamAppend(appendTeam.id, workers, deviceId ?? null, t),
        limits: currentEntry.limits && {
          ...currentEntry.limits,
          activeCount: workers.filter(worker => isActiveWorkerStatus(worker.status)).length,
        },
      });
      return workers.some(worker => worker.workerId === workerId && isActiveWorkerStatus(worker.status)) ? true : undefined;
    } catch (error) {
      if (!isCurrentAppend() || archivePending.current) return undefined;
      const code = extractIpcError(error)?.code;
      if (code === 'DUPLICATE_LABEL') return t('orca.editWorker.duplicateLabel', { label: patch.label ?? '' });
      if (code === 'WORKER_STATE_CHANGED') return t('orca.editWorker.labelLocked');
      if (deviceId && code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return t('newChat.collaboration.unsupportedRemoteHint');
      return t('orca.editWorker.saveFailed');
    } finally {
      identityPending.current = false;
    }
  };
  const archiveExistingMember = async (workerId: string, confirm: WorkerArchiveConfirm) => {
    if (!appendTeam || !currentEntry || viewing || archivePending.current || identityPending.current || settingsPending.current) return;
    const existingWorkers = currentEntry.workers.filter(worker => isActiveWorkerStatus(worker.status));
    const target = existingWorkers.find(worker => worker.workerId === workerId);
    const isCurrent = isCurrentAppend;
    if (!target || !isCurrent()) return;
    archivePending.current = true;
    setArchiving(true);
    try {
      if (!await confirmWorkerArchive(confirm, t, target, existingWorkers) || !isCurrent()) return;
      if (!await archiveOrcaWorker(leadSessionId, workerId) || !isCurrent()) return;
      const result = await refreshCreationState().catch(() => null);
      if (!isCurrent()) return;
      const activeWorkers = result?.workers.filter(worker => isActiveWorkerStatus(worker.status)) ?? [];
      if (result?.status !== 'applied' || activeWorkers.some(worker => worker.workerId === workerId)) {
        toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
        close();
        return;
      }
      if (activeWorkers.length === 0 || rosterTeamId(leadSessionId, result.workers) !== appendTeam.id) {
        close();
        return;
      }
      const { hardLimit, softLimit, workers } = result;
      const activeCount = activeWorkers.length;
      setEntry({
        ...currentEntry,
        revision: ++revision.current,
        workers,
        appendTeam: snapshotWorkerTeamAppend(appendTeam.id, workers, deviceId ?? null, t),
        limits: hardLimit === null || !Number.isSafeInteger(hardLimit) ? null : { activeCount, hardLimit, softLimit },
      });
    } finally {
      archivePending.current = false;
      setArchiving(false);
    }
  };
  const runtimeAccess: WorkerRuntimeAccess | undefined = appendTeam && currentEntry && !viewing && deviceId !== undefined ? {
    key: JSON.stringify([currentEntry.revision, leadSessionId, deviceId, localDeviceId, appendTeam.id]),
    run: async (workerId, active, writing, operation) => {
      const current = () => {
        if (!active() || !isCurrentAppend() || (getStickySessionDeviceId(leadSessionId) ?? null) !== deviceId) {
          throw new WorkerRuntimeUnavailable('scope');
        }
      };
      current();
      if (writing && (identityPending.current || settingsPending.current || archivePending.current)) {
        throw new WorkerRuntimeUnavailable('scope');
      }
      const team = { id: appendTeam.id, leadSessionId, leadDeviceId: deviceId, localDeviceId };
      const startingWorker = currentEntry.workers.find(worker => worker.workerId === workerId);
      if (!startingWorker) throw new WorkerRuntimeUnavailable('scope');
      const target = resolveWorkerRuntimeTarget(startingWorker, team);
      const checkRoster = async () => {
        current();
        const fresh = await refreshCreationState();
        current();
        if (fresh.status !== 'applied') throw new WorkerRuntimeUnavailable('loadFailed');
        const worker = fresh.workers.find(item => item.workerId === workerId);
        if (!worker || rosterTeamId(leadSessionId, fresh.workers) !== team.id
          || !sameWorkerRuntimeTarget(resolveWorkerRuntimeTarget(worker, team), target)) {
          throw new WorkerRuntimeUnavailable('scope');
        }
      };
      const check = async () => {
        await checkRoster();
        const session = await readWorkerRuntimeSession(target, team);
        current();
        return session;
      };
      if (writing) settingsPending.current = true;
      try {
        await checkRoster();
        return await operation(target, team, current, check);
      } finally {
        if (writing) settingsPending.current = false;
      }
    },
    observe: (workerId, read) => {
      if (!isCurrentAppend()) return;
      const model = read.effective;
      setEntry(entry => {
        if (entry?.revision !== currentEntry.revision || !isDataOwnerGenerationCurrent(entry.owner)
          || entry.appendTeam?.id !== appendTeam.id) return entry;
        const existingMembers = entry.appendTeam.existingMembers.map(member => member.id === workerId ? {
          ...member, agent: model.agentKind, providerId: model.providerId ?? undefined,
          agentDeviceId: model.agentDeviceId ?? undefined, modelId: model.model, effort: model.effort,
          modelGroupRouteName: read.binding?.routeName,
          ...(isOrcaWorkerPermissionMode(read.session.permissionMode) ? { permissionMode: read.session.permissionMode } : {}),
        } : member);
        return { ...entry, appendTeam: { ...entry.appendTeam, existingMembers } };
      });
    },
  } : undefined;
  const limits = currentEntry?.limits;
  const reachedHardLimit = limits && limits.activeCount >= limits.hardLimit;
  const submit = (members: readonly TeamEnableMember[], draft: WorkerTeamDraft, canvas?: WorkerTeamCanvas) => {
    if (!appendTeam || !currentEntry || !route.current.viewVisible || !route.current.open
      || revision.current !== currentEntry.revision || route.current.leadSessionId !== leadSessionId
      || route.current.deviceId !== deviceId || (getSessionDeviceId(leadSessionId) ?? null) !== deviceId
      || archivePending.current || identityPending.current || settingsPending.current || !limits || reachedHardLimit
      || !isDataOwnerGenerationCurrent(currentEntry.owner)) return false;
    const single = canvas === undefined;
    const started = orcaTeamEnableRuns.start({
      translate: t,
      leadSessionId,
      leadDeviceId: deviceId ?? undefined,
      expectedTeamId: appendTeam.id,
      members,
      single: single ? true : undefined,
      append: single ? request => requestCreateOrcaMember(request, 'single') : requestCreateOrcaMember,
    }, draft, single ? () => { void revalidateWorkersProjection(leadSessionId).catch(() => undefined); } : undefined, {
      viewId: single ? undefined : viewId, canvas, leadTitle, appendTeam,
    });
    if (started) close();
    return Boolean(started);
  };
  const dialog = {
    leadSessionId,
    open: viewVisible && creationOpen && !viewing,
    openInSingleMode: currentEntry?.mode === 'single' || !appendTeam,
    forceInitialTeamMode: currentEntry?.mode === 'team',
    teamModeLockReason: reachedHardLimit
      ? t('orca.teamView.hardLimit', { count: limits.hardLimit })
      : undefined,
    onClose: close,
    appendTeam: activeAppendTeam,
    appendTeamLimits: appendTeam ? limits : undefined,
    appendMemberRuntime: runtimeAccess,
    appendMemberIdentityReadOnlyReason: canEditWorker ? undefined : editCapabilities.capabilities
      ? t('orca.teamView.existingEdit.leadUnsupported')
      : t('orca.teamView.existingEdit.leadReadOnly'),
    appendMemberEdit: appendTeam && !viewing && canEditWorker ? updateExistingMember : undefined,
    appendMemberArchive: appendTeam && !viewing ? { pending: archiving, request: archiveExistingMember } : undefined,
    teamProgress: progress,
    favoritesContext: activeAppendTeam ? { leadSessionId, leadIsOnCurrentComputer: deviceId === null, capabilities: null } : undefined,
    onSingleSubmit: singleCardAllowed && appendTeam ? (member, draft) => submit([member], draft) : undefined,
    teamEnable: appendTeam && currentEntry ? { leadName: leadTitle, onSubmit: submit } : undefined,
  } satisfies Omit<CreateWorkerPopoverProps, 'onCreate'>;
  return { openCreate, dialog };
}
