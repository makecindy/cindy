import type { TFunction } from 'i18next';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { orcaWorkflowsFor } from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { getWorkerDisplayIdentity, shouldShowWorkerLabel } from './workerLabel';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export type WorkerArchiveConfirm = (options: ConfirmOptions) => Promise<boolean>;

export function workerDeviceName(
  t: (key: string) => string,
  device?: { deviceName?: string | null },
  unnamedDeviceKey: 'orca.rolePill.unknownDevice' | 'orca.teamChatCard.taskComputer' = 'orca.rolePill.unknownDevice',
): string {
  return device ? device.deviceName ?? t(unnamedDeviceKey) : t('orca.createWorker.thisComputer');
}

export function getWorkerArchiveDisplayName(worker: WorkerInfo, workers: readonly WorkerInfo[], t: TFunction): string {
  const identity = getWorkerDisplayIdentity(worker, workers, t);
  if (identity.label || identity.role) return identity.name;
  return (worker.bot?.name || !BUILTIN_WORKER_ROLES.includes(worker.role)) && shouldShowWorkerLabel(worker.role, worker.label)
    ? `${identity.name} #${worker.label}`
    : identity.name;
}

export function confirmWorkerArchive(confirm: WorkerArchiveConfirm, t: TFunction, target: WorkerInfo, workers: readonly WorkerInfo[]) {
  return confirm({
    title: t('newChat.collaboration.archiveWorkerConfirmTitleName', {
      name: getWorkerArchiveDisplayName(target, workers, t),
      defaultValue: 'Archive worker {{name}}?',
    }),
    description: target.executionDevice
      ? t(target.worktreeBranch
          ? 'orca.rolePill.archiveRemoteOwnedWorktreeConfirmDesc'
          : 'orca.rolePill.archiveRemoteWorkerConfirmDesc', { device: workerDeviceName(t, target.executionDevice) })
      : t('newChat.collaboration.archiveWorkerConfirmDesc', {
          defaultValue:
            'This stops the worker SDK session and hides it from the sidebar. History is kept as archived. There is no restore action in the current UI; create a new worker if you archived it by mistake.',
        }),
    confirmText: t('newChat.collaboration.archiveWorkerConfirmConfirm', { defaultValue: 'Archive worker' }),
    cancelText: t('newChat.collaboration.archiveWorkerConfirmCancel', { defaultValue: 'Cancel' }),
  });
}

export async function archiveOrcaWorker(leadSessionId: string, workerId: string, onArchived?: () => Promise<unknown>) {
  try {
    await orcaWorkflowsFor(leadSessionId).archiveWorker(leadSessionId, workerId);
    await onArchived?.();
    return true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error));
    return false;
  }
}
