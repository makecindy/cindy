import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useOptionalWorktrees } from '@/contexts/WorktreeContext';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { revealOrcaWorkersTab } from '@/features/right-sidebar/plugins/orca-workers/actions';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { extractIpcError } from '@/utils/ipcError';
import type { SaveWorkerIdentity } from './workerIdentityEdit';
import type { CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { getWorkerProjectionSnapshot, revalidateWorkersProjection, subscribeWorkerProjection, type WorkerCreationRefreshResult, type WorkerInfo } from './hooks/workerProjectionStore';
import { useOrcaTeamEnableRun } from './OrcaTeamEnableDialog';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { createdTeamWorkerIds, isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns, type TeamEnableMember, type TeamEnableRun } from './orcaTeamEnableRun';
import type { LeadTeamEditorMode, OpenLeadTeamEditor } from './orcaLeadTeamEditor';
import { requestCreateOrcaMember } from './orcaMemberCreation';
import { readOrcaCreationRoster, rosterTeamId } from './orcaMemberCreationState';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { restoreRunningOrcaTeam, useOrcaTeamSettingsRestore } from './orcaTeamSettingsReturn';
import { sessionsStore } from '@/lib/sessionsStore';
import type { WorkerTeamAppend, WorkerTeamCanvas, WorkerTeamDraft, WorkerTeamLimits } from './workerTeamDraft';
import { archiveOrcaWorker, confirmWorkerArchive, type WorkerArchiveConfirm } from './workerArchive';
import { snapshotWorkerTeamAppend } from './workerTeamAppend';
import { isOrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import { resolveWorkerRuntimeTarget, sameWorkerRuntimeTarget, readWorkerRuntimeSession, WorkerRuntimeUnavailable } from './existingWorkerRuntime';
import type { ExistingMemberSave, WorkerRuntimeAccess } from './useExistingWorkerRuntime';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

type OpenMode = LeadTeamEditorMode;
type OpenCreate = OpenLeadTeamEditor;

export { getLeadWorkerCreationDialog, registerLeadWorkerCreationDialog } from './orcaLeadTeamEditor';

export function canOpenOrcaAppendDialog(deviceId: string | null | undefined, sshRemote?: boolean): boolean {
  return deviceId !== undefined && !(sshRemote && deviceId !== null) && !isSharedTaskPeer(deviceId ?? '')
    && !window.electronAPI?.hostClientMode && isOrcaTeamModeEnabled();
}

function rosterWorkerTaskKey(worker: WorkerInfo): string {
  return JSON.stringify([worker.executionDevice?.remoteSessionId ?? worker.sessionId, worker.executionDevice?.deviceId,
    !!worker.executionDevice, worker.executionDeviceUnresolved, worker.bot?.id]);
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
  const worktrees = useOptionalWorktrees();
  const worktreeContext = useRef({ worktrees, localDeviceId });
  worktreeContext.current = { worktrees, localDeviceId };
  const { run, viewing, blockingRun } = useOrcaTeamEnableRun(deviceId === undefined ? undefined : leadSessionId, viewId, deviceId);
  const appendAllowed = canOpenOrcaAppendDialog(deviceId, sshRemote);
  const singleCardAllowed = appendAllowed && !isSidebarWindow();
  const [entry, setEntry] = useState<{
    leadSessionId: string;
    deviceId: typeof deviceId;
    owner: DataOwnerGeneration;
    openGeneration: number;
    mode: OpenMode;
    appendTeam: WorkerTeamAppend | null;
    workers: readonly WorkerInfo[];
    limits: WorkerTeamLimits | null;
  } | null>(null);
  const currentEntry = entry?.leadSessionId === leadSessionId && entry.deviceId === deviceId
    && isDataOwnerGenerationCurrent(entry.owner) ? entry : null;
  const entryRef = useRef(currentEntry);
  entryRef.current = currentEntry;
  const creationOpen = open && currentEntry !== null;
  const route = useRef({ leadSessionId, deviceId, viewVisible, viewing, open: creationOpen });
  route.current = { leadSessionId, deviceId, viewVisible, viewing, open: creationOpen };
  const openGeneration = useRef(0);
  const archivePending = useRef(false);
  const identityPending = useRef(false);
  const settingsPending = useRef(false);
  const memberSave = useRef<ExistingMemberSave | null>(null);
  const editCapabilities = useAgentCapabilities(creationOpen && deviceId ? 'codex' : null, deviceId ?? undefined);
  const canEditWorker = deviceId !== undefined &&
    (!deviceId || editCapabilities.capabilities?.supportsOrcaWorkerUpdate === true);
  const [archiving, setArchiving] = useState(false);
  useLayoutEffect(() => () => { openGeneration.current++; }, [leadSessionId, deviceId, viewVisible]);
  const appendTeam = appendAllowed && !blockingRun ? currentEntry?.appendTeam ?? undefined : undefined;
  const openCreate = useCallback<OpenCreate>(async (mode = 'default', isActive = () => true, restoreTeamId, expectedWorkerIds) => {
    if (route.current.open || archivePending.current) return false;
    const quiet = Boolean(restoreTeamId || expectedWorkerIds);
    const request = ++openGeneration.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === openGeneration.current && route.current.viewVisible && isActive()
      && isDataOwnerGenerationCurrent(owner) && route.current.leadSessionId === leadSessionId
      && route.current.deviceId === deviceId;
    const showRunningBatch = () => {
      if (!appendAllowed) return false;
      const blocking = orcaTeamEnableRuns.getSnapshot().runs.find(item =>
        isTeamEnableRunForSession(item, leadSessionId, deviceId) && isTeamEnableRunBlocking(item));
      if (!blocking) return false;
      if (quiet) return true;
      setOpen(false);
      setEntry(null);
      orcaTeamEnableRuns.view(blocking, viewId);
      return true;
    };
    if (!isCurrent() || (mode === 'team' && !appendAllowed) || showRunningBatch()) return false;
    const result = await refreshCreationState();
    if (!isCurrent() || showRunningBatch()) return false;
    if (result.status !== 'applied') {
      if (!quiet) toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return false;
    }
    const activeCount = result.workers.filter(worker => isActiveWorkerStatus(worker.status)).length;
    if (mode !== 'team' && (result.hardLimit === null ? mode === 'single' : activeCount >= result.hardLimit)) return false;
    const roster = !appendAllowed ? null : result.workers.length
      ? { teamId: rosterTeamId(leadSessionId, result.workers), workers: result.workers }
      : await readOrcaCreationRoster(leadSessionId, deviceId, { confirmEmptyTeam: true });
    if (restoreTeamId && roster?.teamId !== restoreTeamId) return false;
    if (expectedWorkerIds && (!roster?.teamId || !expectedWorkerIds.every(workerId =>
      roster.workers.some(worker => worker.workerId === workerId && isActiveWorkerStatus(worker.status))))) return false;
    if (!isCurrent() || showRunningBatch()) return false;
    const team = roster?.teamId
      ? snapshotWorkerTeamAppend(roster.teamId, roster.workers, deviceId ?? null, t, worktreeContext.current.worktrees, worktreeContext.current.localDeviceId) : null;
    if (mode === 'team' && !team) {
      if (!quiet) toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return false;
    }
    const limits = result.hardLimit === null || !Number.isSafeInteger(result.hardLimit) ? null : {
      activeCount: roster ? roster.workers.filter(worker => isActiveWorkerStatus(worker.status)).length : activeCount,
      hardLimit: result.hardLimit,
      softLimit: result.softLimit,
    };
    setEntry({
      leadSessionId, deviceId, owner, openGeneration: request, mode, appendTeam: team, workers: roster?.workers ?? [], limits,
    });
    setOpen(true);
    return true;
  }, [appendAllowed, deviceId, leadSessionId, refreshCreationState, setOpen, t, viewId]);

  useOrcaTeamSettingsRestore(
    target => viewVisible && deviceId === null && 'leadSessionId' in target && target.leadSessionId === leadSessionId
      && (target.kind === 'append-team' || (target.kind === 'progress' && Boolean(target.teamId))),
    target => {
      const isActive = () => {
        const status = sessionsStore.findById(leadSessionId)?.status;
        return status === undefined || status === 'active';
      };
      if (!appendAllowed || !isActive()) return;
      if (target.kind === 'append-team') {
        void openCreate('team', isActive, target.teamId).catch(() => undefined);
      } else if (target.kind === 'progress') restoreRunningOrcaTeam(target, viewId);
    },
  );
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
    onDone: async () => run ? orcaTeamEnableRuns.complete(run, viewId) : false,
    onSwitchToSingle: () => {
      if (!run || isTeamEnableRunBlocking(run)) return;
      background();
      void openCreate('single');
    },
  });
  const settledRun = viewVisible && viewing && run && appendAllowed && orcaTeamEnableRuns.isCleanlyFinished(run) ? run : undefined;
  const settledEditRun = useRef<TeamEnableRun | null>(null);
  useEffect(() => {
    if (!settledRun) {
      settledEditRun.current = null;
      return;
    }
    if (settledEditRun.current === settledRun) return;
    settledEditRun.current = settledRun;
    const stillViewing = () => {
      const current = orcaTeamEnableRuns.getSnapshot().viewing;
      return current?.run === settledRun && current.viewId === viewId;
    };
    void openCreate('team', stillViewing, settledRun.appendTeam?.id, createdTeamWorkerIds(settledRun)).then(opened => {
      if (opened) orcaTeamEnableRuns.dismiss(settledRun, viewId);
    }).catch(() => undefined);
  }, [openCreate, settledRun, viewId]);
  const activeAppendTeam = viewing ? run?.appendTeam : appendTeam;
  const close = () => {
    entryRef.current = null;
    openGeneration.current++;
    setOpen(false);
    setEntry(null);
  };
  const currentAppendEntry = () => {
    const latest = entryRef.current;
    return appendTeam && currentEntry && latest?.appendTeam?.id === appendTeam.id
      && route.current.viewVisible && route.current.open && !route.current.viewing
      && route.current.leadSessionId === leadSessionId && route.current.deviceId === deviceId
      && latest.openGeneration === currentEntry.openGeneration && openGeneration.current === latest.openGeneration
      && isDataOwnerGenerationCurrent(latest.owner) && (getSessionDeviceId(leadSessionId) ?? null) === deviceId
      && isOrcaTeamModeEnabled()
      && !orcaTeamEnableRuns.getSnapshot().runs.some(item =>
        isTeamEnableRunForSession(item, leadSessionId, deviceId) && isTeamEnableRunBlocking(item))
      ? latest : null;
  };
  const isCurrentAppend = () => currentAppendEntry() !== null;
  useEffect(() => {
    const latest = currentAppendEntry();
    if (!latest?.appendTeam) return;
    const snapshot = snapshotWorkerTeamAppend(latest.appendTeam.id, latest.workers, deviceId ?? null, t, worktrees, localDeviceId);
    const byId = new Map(snapshot.existingMembers.map(member => [member.id, member]));
    const previous = latest.appendTeam.existingMembers;
    const existingMembers = previous.map(member => {
      const updated = byId.get(member.id);
      if (!updated) return member;
      const { projectLabel, projectPath, worktreeBranch, worktreePath } = updated;
      return member.projectLabel === projectLabel && member.projectPath === projectPath
        && member.worktreeBranch === worktreeBranch && member.worktreePath === worktreePath
        ? member : { ...member, projectLabel, projectPath, worktreeBranch, worktreePath };
    });
    if (existingMembers.every((member, index) => member === previous[index])) return;
    const next = { ...latest, appendTeam: { ...latest.appendTeam, existingMembers } };
    entryRef.current = next;
    setEntry(next);
  }, [worktrees, localDeviceId]);
  const updateRoster = (workers: readonly WorkerInfo[], limits: WorkerTeamLimits | null) => {
    const latest = currentAppendEntry();
    if (!latest?.appendTeam) return;
    const next = {
      ...latest, workers, limits,
      appendTeam: snapshotWorkerTeamAppend(latest.appendTeam.id, workers, deviceId ?? null, t, worktreeContext.current.worktrees, worktreeContext.current.localDeviceId),
    };
    entryRef.current = next;
    setEntry(next);
  };
  useEffect(() => {
    if (!appendTeam || !creationOpen || viewing) return;
    return subscribeWorkerProjection(leadSessionId, () => {
      const snapshot = getWorkerProjectionSnapshot(leadSessionId);
      const latest = currentAppendEntry();
      if (snapshot.workerStatus !== 'applied' || (snapshot.leadDeviceId ?? null) !== deviceId
        || !latest?.appendTeam || archivePending.current
        || (snapshot.workers.length && rosterTeamId(leadSessionId, snapshot.workers) !== appendTeam.id)) return;
      const active = snapshot.workers.filter(worker => isActiveWorkerStatus(worker.status));
      const previous = latest.workers.filter(worker => isActiveWorkerStatus(worker.status));
      if (active.length === previous.length && active.every(worker => previous.some(item =>
        item.workerId === worker.workerId && item.role === worker.role && item.label === worker.label
        && item.status === worker.status
        && rosterWorkerTaskKey(item) === rosterWorkerTaskKey(worker)
        && (item.executionDevice?.reachable === false) === (worker.executionDevice?.reachable === false)))) return;
      updateRoster(snapshot.workers, latest.limits && { ...latest.limits, activeCount: active.length });
    });
  }, [appendTeam, creationOpen, currentEntry, deviceId, leadSessionId, t, viewing]);
  const updateExistingMember: SaveWorkerIdentity = async (workerId, patch, options) => {
    const startingWorker = currentAppendEntry()?.workers.find(worker => worker.workerId === workerId);
    if (!startingWorker || !currentEntry || !appendTeam || !canEditWorker || identityPending.current || settingsPending.current || archivePending.current
      || !isCurrentAppend() || !appendTeam.existingMembers.some(member => member.id === workerId)
      || (memberSave.current ? memberSave.current !== options?.save : !!options?.save)
      || options?.save?.current() === false) return undefined;
    identityPending.current = true;
    try {
      if (options) {
        const fresh = await refreshCreationState();
        if (!isCurrentAppend() || options.save?.current() === false) return undefined;
        if (fresh.status !== 'applied') return t('orca.teamView.existingEdit.loadFailed');
        const live = fresh.workers.find(worker => worker.workerId === workerId && isActiveWorkerStatus(worker.status));
        if (!live || rosterWorkerTaskKey(live) !== rosterWorkerTaskKey(startingWorker)
          || rosterTeamId(leadSessionId, fresh.workers) !== appendTeam.id) return undefined;
        const { baseline } = options;
        if ((patch.role !== undefined && live.role !== baseline.role && live.role !== patch.role)
          || (patch.label !== undefined && live.label !== baseline.label && live.label !== patch.label)) {
          const latest = currentAppendEntry();
          if (!latest?.appendTeam) return undefined;
          updateRoster(fresh.workers, latest.limits && {
            ...latest.limits,
            activeCount: fresh.workers.filter(worker => isActiveWorkerStatus(worker.status)).length,
          });
          return t('orca.teamView.existingEdit.identityConflict');
        }
      }
      const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId);
      const result = await workflows.updateWorker({ leadSessionId, workerId, ...patch });
      if (!isCurrentAppend() || options?.save?.current() === false) return undefined;
      if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true
        || !('workerId' in result) || result.workerId !== workerId || !('role' in result) || typeof result.role !== 'string'
        || !('label' in result) || (result.label !== null && typeof result.label !== 'string')) {
        return t('orca.editWorker.saveFailed');
      }
      const { role, label } = result;
      const fresh = await refreshCreationState().catch(() => null);
      if (!isCurrentAppend() || options?.save?.current() === false) return undefined;
      if (fresh?.status === 'applied' && rosterTeamId(leadSessionId, fresh.workers) !== appendTeam.id) {
        close();
        return undefined;
      }
      const latest = currentAppendEntry();
      if (!latest?.appendTeam) return undefined;
      const workers = (fresh?.status === 'applied' ? fresh.workers : latest.workers).map(worker => {
        if (worker.workerId !== workerId || rosterWorkerTaskKey(worker) !== rosterWorkerTaskKey(startingWorker)) return worker;
        if (!options && fresh?.status === 'applied') return worker;
        return {
          ...worker,
          role: patch.role !== undefined && worker.role === startingWorker.role ? role : worker.role,
          label: patch.label !== undefined && worker.label === startingWorker.label ? label : worker.label,
        };
      });
      updateRoster(workers, latest.limits && {
        ...latest.limits,
        activeCount: workers.filter(worker => isActiveWorkerStatus(worker.status)).length,
      });
      return workers.some(worker => worker.workerId === workerId && isActiveWorkerStatus(worker.status)
        && rosterWorkerTaskKey(worker) === rosterWorkerTaskKey(startingWorker)) ? true : undefined;
    } catch (error) {
      if (!isCurrentAppend() || archivePending.current || options?.save?.current() === false) return undefined;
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
    const latest = currentAppendEntry();
    if (!latest?.appendTeam || archivePending.current || identityPending.current || settingsPending.current || memberSave.current) return;
    const existingWorkers = latest.workers.filter(worker => isActiveWorkerStatus(worker.status));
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
      if (activeWorkers.length === 0 || rosterTeamId(leadSessionId, result.workers) !== latest.appendTeam.id) {
        close();
        return;
      }
      const { hardLimit, softLimit, workers } = result;
      updateRoster(workers, hardLimit === null || !Number.isSafeInteger(hardLimit)
        ? null : { activeCount: activeWorkers.length, hardLimit, softLimit });
    } finally {
      archivePending.current = false;
      setArchiving(false);
    }
  };
  const openExistingMemberSession = (workerId: string) => {
    const latest = currentAppendEntry();
    if (!latest || archivePending.current || identityPending.current || settingsPending.current || memberSave.current) return;
    const worker = latest.workers.find(item => item.workerId === workerId && isActiveWorkerStatus(item.status));
    if (!worker) return;
    close();
    void revealOrcaWorkersTab(leadSessionId, { focusWorkerSessionId: worker.sessionId }).catch(() => undefined);
  };
  const runtimeKey = appendTeam && currentEntry && deviceId !== undefined && !viewing
    ? JSON.stringify([viewId, currentEntry.openGeneration, currentEntry.owner.dataOwnerId, currentEntry.owner.generation,
      leadSessionId, deviceId, localDeviceId, appendTeam.id])
    : undefined;
  const runtimeKeyRef = useRef(runtimeKey);
  runtimeKeyRef.current = runtimeKey;
  const runtimeAccess: WorkerRuntimeAccess | undefined = runtimeKey && appendTeam && deviceId !== undefined ? {
    key: runtimeKey,
    memberKey: workerId => {
      const worker = currentEntry?.workers.find(item => item.workerId === workerId && isActiveWorkerStatus(item.status));
      return worker && rosterWorkerTaskKey(worker);
    },
    beginSave: workerId => {
      const worker = currentAppendEntry()?.workers.find(item => item.workerId === workerId && isActiveWorkerStatus(item.status));
      if (!worker || archivePending.current || identityPending.current || settingsPending.current || memberSave.current) return;
      const taskKey = rosterWorkerTaskKey(worker);
      const save: ExistingMemberSave = {
        current: () => {
          const live = currentAppendEntry()?.workers.find(item => item.workerId === workerId && isActiveWorkerStatus(item.status));
          return memberSave.current === save && runtimeKeyRef.current === runtimeKey && !!live
            && rosterWorkerTaskKey(live) === taskKey;
        },
        release: () => { if (memberSave.current === save) memberSave.current = null; },
      };
      memberSave.current = save;
      return save;
    },
    run: async (workerId, active, writing, operation, save) => {
      const team = { id: appendTeam.id, leadSessionId, leadDeviceId: deviceId, localDeviceId };
      const readTarget = () => {
        const latest = currentAppendEntry();
        const worker = latest?.workers.find(item => item.workerId === workerId);
        if (!active() || runtimeKeyRef.current !== runtimeKey || !worker
          || (getStickySessionDeviceId(leadSessionId) ?? null) !== deviceId) {
          throw new WorkerRuntimeUnavailable('scope');
        }
        return resolveWorkerRuntimeTarget(worker, team);
      };
      const target = readTarget();
      const current = () => {
        if (!sameWorkerRuntimeTarget(readTarget(), target)) throw new WorkerRuntimeUnavailable('scope');
      };
      if (writing && (identityPending.current || settingsPending.current || archivePending.current
        || (memberSave.current ? memberSave.current !== save : !!save) || save?.current() === false)) {
        throw new WorkerRuntimeUnavailable('scope');
      }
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
    observe: (workerId, read, target) => {
      const latest = currentAppendEntry();
      if (runtimeKeyRef.current !== runtimeKey || !latest?.appendTeam) return;
      const worker = latest.workers.find(item => item.workerId === workerId);
      if (!worker) return;
      try {
        const team = { id: appendTeam.id, leadSessionId, leadDeviceId: deviceId, localDeviceId };
        if (!sameWorkerRuntimeTarget(resolveWorkerRuntimeTarget(worker, team), target)) return;
      } catch {
        return;
      }
      const model = read.effective;
      const existingMembers = latest.appendTeam.existingMembers.map(member => member.id === workerId ? {
        ...member, agent: model.agentKind, providerId: model.providerId ?? undefined,
        agentDeviceId: model.agentDeviceId ?? undefined, modelId: model.model, effort: model.effort,
        modelGroupRouteName: read.binding?.routeName,
        permissionMode: isOrcaWorkerPermissionMode(read.session.permissionMode) ? read.session.permissionMode : undefined,
      } : member);
      const next = { ...latest, appendTeam: { ...latest.appendTeam, existingMembers } };
      entryRef.current = next;
      setEntry(next);
    },
  } : undefined;
  const limits = currentEntry?.limits;
  const reachedHardLimit = limits && limits.activeCount >= limits.hardLimit;
  const submit = (members: readonly TeamEnableMember[], draft: WorkerTeamDraft, canvas?: WorkerTeamCanvas) => {
    if (!appendTeam || !currentEntry || !route.current.viewVisible || !route.current.open
      || openGeneration.current !== currentEntry.openGeneration || route.current.leadSessionId !== leadSessionId
      || route.current.deviceId !== deviceId || (getSessionDeviceId(leadSessionId) ?? null) !== deviceId
      || archivePending.current || identityPending.current || settingsPending.current || memberSave.current || !limits || reachedHardLimit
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
    onClose: () => { if (!memberSave.current) close(); },
    appendTeam: activeAppendTeam,
    appendTeamLimits: appendTeam ? limits : undefined,
    appendMemberRuntime: runtimeAccess,
    appendMemberIdentityReadOnlyReason: canEditWorker ? undefined : editCapabilities.capabilities
      ? t('orca.teamView.existingEdit.leadUnsupported')
      : t('orca.teamView.existingEdit.leadReadOnly'),
    appendMemberEdit: appendTeam && !viewing && canEditWorker ? updateExistingMember : undefined,
    appendMemberArchive: appendTeam && !viewing ? { pending: archiving, request: archiveExistingMember } : undefined,
    appendMemberOpenSession: appendTeam && !viewing ? openExistingMemberSession : undefined,
    teamProgress: progress,
    favoritesContext: activeAppendTeam ? {
      leadSessionId, leadIsOnCurrentComputer: deviceId === null, sshRemote: sshRemote === true, capabilities: null,
    } : undefined,
    onSingleSubmit: singleCardAllowed && appendTeam ? (member, draft) => submit([member], draft) : undefined,
    teamEnable: appendTeam && currentEntry ? { leadName: leadTitle, onSubmit: submit } : undefined,
  } satisfies Omit<CreateWorkerPopoverProps, 'onCreate'>;
  return { openCreate, dialog };
}
