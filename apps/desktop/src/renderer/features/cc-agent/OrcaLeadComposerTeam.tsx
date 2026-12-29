import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import type { Session } from '@/lib/ccAgent.types';
import { createSingleOrcaWorker } from './createSingleOrcaWorker';
import { CreateWorkerPopover, type CreateWorkerForm, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import {
  getActiveWorkerCount, refreshWorkerCreationState, revalidateWorkersProjection, type WorkersSnapshot,
} from './hooks/workerProjectionStore';
import { canOpenOrcaAppendDialog, registerLeadWorkerCreationDialog, useOrcaWorkerCreationDialog } from './useOrcaWorkerCreationDialog';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

export function canShowOrcaLeadComposerTeam(
  session: Pick<Session, 'orcaRole' | 'status' | 'remoteHostId'> | null,
  deviceId: string | null | undefined,
  canOperate: boolean,
): boolean {
  return canOperate && session?.orcaRole === 'lead' && session.status === 'active'
    && canOpenOrcaAppendDialog(deviceId, !!session.remoteHostId);
}

type LeadTeamPopoverConfig = Pick<CreateWorkerPopoverProps,
  'leadAgentDeviceId' | 'actualLeadAgentDeviceId' | 'remoteAgentDevices' | 'catalogHostDeviceId'
  | 'leadPermissionMode' | 'leadModel' | 'excludeBotId'>;

export function OrcaLeadComposerTeam({ leadSessionId, leadTitle, deviceId, roster, sshRemote = false, ...config }: LeadTeamPopoverConfig & {
  leadSessionId: string;
  leadTitle: string;
  deviceId: string | null;
  roster: WorkersSnapshot;
  sshRemote?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const refresh = useCallback(() => refreshWorkerCreationState(leadSessionId), [leadSessionId]);
  const { openCreate, dialog } = useOrcaWorkerCreationDialog({
    leadSessionId, leadTitle, deviceId, sshRemote, viewVisible: true, open, setOpen, refreshCreationState: refresh,
  });
  useLayoutEffect(() => registerLeadWorkerCreationDialog(leadSessionId, deviceId, openCreate), [leadSessionId, deviceId, openCreate]);
  const currentDialog = useRef(dialog);
  currentDialog.current = dialog;
  useLayoutEffect(() => () => { currentDialog.current = { ...currentDialog.current, open: false }; }, []);
  const onCreate = async (form: CreateWorkerForm) => {
    const current = currentDialog.current;
    if (!current.open) return;
    if (!await createSingleOrcaWorker({ leadSessionId, deviceId: deviceId ?? undefined, form, workers: roster.workers, t })) return;
    if (currentDialog.current.appendTeam === current.appendTeam && currentDialog.current.open) currentDialog.current.onClose();
    void revalidateWorkersProjection(leadSessionId).catch(() => undefined);
  };
  const label = roster.workerStatus === 'applied' || roster.workers.length > 0
    ? t('orca.newTaskTeam.teamCount', { count: getActiveWorkerCount(roster.workers) })
    : t('orca.teamMode.team');
  const activeBotIds = (dialog.open || dialog.teamProgress) ? roster.workers.flatMap(worker =>
    worker.bot?.id && isActiveWorkerStatus(worker.status)
      ? [`${worker.executionDevice?.deviceId ?? 'local'}:${worker.bot.id}`] : []) : undefined;
  return (
    <>
      <Button type="button" size="xs" variant="secondary" className="shrink-0 px-2 text-12"
        aria-haspopup="dialog" onClick={() => void openCreate('team')}>
        {label}
      </Button>
      {(dialog.open || dialog.teamProgress) && <CreateWorkerPopover
        {...config}
        {...dialog}
        onCreate={onCreate}
        deviceId={deviceId ?? undefined}
        sshRemote={sshRemote}
        executionDevicesEnabled={!sshRemote}
        projectSelectionEnabled={!sshRemote}
        pluginEnginesEnabled={!sshRemote}
        excludeBotIds={activeBotIds}
      />}
    </>
  );
}
