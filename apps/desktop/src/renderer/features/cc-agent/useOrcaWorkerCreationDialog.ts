import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { CreateWorkerPopoverProps } from './CreateWorkerPopover';
import type { WorkerCreationRefreshResult } from './hooks/workerProjectionStore';
import { useOrcaTeamEnableRun } from './OrcaTeamEnableDialog';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { requestCreateOrcaMember } from './orcaMemberCreation';
import { readOrcaCreationRoster, rosterTeamId } from './orcaMemberCreationState';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import type { WorkerTeamAppend } from './workerTeamDraft';
import { snapshotWorkerTeamAppend } from './workerTeamAppend';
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
  const { run, viewing, blockingRun } = useOrcaTeamEnableRun(leadSessionId, viewId);
  const appendAllowed = canOpenOrcaAppendDialog(deviceId, sshRemote);
  const [entry, setEntry] = useState<{
    leadSessionId: string;
    deviceId: typeof deviceId;
    owner: DataOwnerGeneration;
    revision: number;
    mode: OpenMode;
    appendTeam: WorkerTeamAppend | null;
    reachedHardLimit: number | null;
  } | null>(null);
  const currentEntry = entry?.leadSessionId === leadSessionId && entry.deviceId === deviceId
    && isDataOwnerGenerationCurrent(entry.owner) ? entry : null;
  const creationOpen = open && currentEntry !== null;
  const route = useRef({ leadSessionId, deviceId, viewVisible, open: creationOpen });
  route.current = { leadSessionId, deviceId, viewVisible, open: creationOpen };
  const revision = useRef(0);
  useLayoutEffect(() => () => { revision.current++; }, [leadSessionId, deviceId, viewVisible]);
  const appendTeam = appendAllowed && !blockingRun ? currentEntry?.appendTeam ?? undefined : undefined;
  const openCreate = useCallback<OpenCreate>(async (mode = 'default', isActive = () => true) => {
    if (route.current.open) return;
    const request = ++revision.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === revision.current && route.current.viewVisible && isActive()
      && isDataOwnerGenerationCurrent(owner) && route.current.leadSessionId === leadSessionId
      && route.current.deviceId === deviceId;
    const findBlockingBatch = () => appendAllowed ? orcaTeamEnableRuns.getSnapshot().runs.find(item =>
      isTeamEnableRunForSession(item, leadSessionId) && isTeamEnableRunBlocking(item)) : undefined;
    const showRunningBatch = () => {
      const blocking = findBlockingBatch();
      if (!blocking) return false;
      setOpen(false);
      setEntry(null);
      orcaTeamEnableRuns.view(blocking, viewId);
      return true;
    };
    if (!isCurrent() || (mode === 'team' && !appendAllowed)) return;
    const blocking = findBlockingBatch();
    if (blocking?.appendTeam && blocking.queue.getSnapshot().status === 'finished') {
      await orcaTeamEnableRuns.releaseRetiredAppend(blocking, deviceId ?? null);
    }
    if (!isCurrent() || showRunningBatch()) return;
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
    setEntry({
      leadSessionId, deviceId, owner, revision: request, mode, appendTeam: team,
      reachedHardLimit: result.hardLimit !== null && activeCount >= result.hardLimit ? result.hardLimit : null,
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
  const dialog = {
    leadSessionId,
    open: viewVisible && creationOpen && !viewing,
    openInSingleMode: currentEntry?.mode === 'single' || !appendTeam,
    forceInitialTeamMode: currentEntry?.mode === 'team',
    teamModeLockReason: currentEntry && currentEntry.reachedHardLimit !== null
      ? t('orca.teamView.hardLimit', { count: currentEntry.reachedHardLimit })
      : undefined,
    onClose: close,
    appendTeam: activeAppendTeam,
    teamProgress: progress,
    favoritesContext: activeAppendTeam ? { leadSessionId, leadIsOnCurrentComputer: deviceId === null, capabilities: null } : undefined,
    teamEnable: appendTeam && currentEntry ? {
      leadName: leadTitle,
      onSubmit: (members, draft, canvas) => {
        if (!route.current.viewVisible || !route.current.open || revision.current !== currentEntry.revision
          || route.current.leadSessionId !== leadSessionId || route.current.deviceId !== deviceId
          || currentEntry.reachedHardLimit !== null || !isDataOwnerGenerationCurrent(currentEntry.owner)) return false;
        const started = orcaTeamEnableRuns.start({
          leadSessionId,
          leadDeviceId: deviceId ?? undefined,
          expectedTeamId: appendTeam.id,
          members,
          append: requestCreateOrcaMember,
        }, draft, undefined, { viewId, canvas, leadTitle, appendTeam });
        if (started) close();
        return Boolean(started);
      },
    } : undefined,
  } satisfies Omit<CreateWorkerPopoverProps, 'onCreate'>;
  return { openCreate, dialog };
}
