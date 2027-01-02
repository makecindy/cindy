import type { TFunction } from 'i18next';

import type { AccountLeavePreview, SharedExecutionConfirmation } from '../../shared/authIpc';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { listSchedulesOnDevice } from '@/features/scheduler/lib/schedulerTransport';

type Confirm = (options: ConfirmOptions) => Promise<boolean>;

export type AccountLeaveIntent = 'switch' | 'add-account';
export type AccountLeaveCheck = 'none' | 'acknowledged' | 'confirmed' | 'cancelled';

export async function countSchedulesPausedOnLeave(): Promise<number> {
  try {
    const schedules = await listSchedulesOnDevice(null, { summaryOnly: true });
    return schedules.filter((schedule) => schedule.status === 'active' && schedule.source !== 'bot')
      .length;
  } catch {
    return 0;
  }
}

export async function hasLocalRunningTask(): Promise<boolean> {
  const { makerChatStore } = await import('@/lib/makerChatStore');
  return [...makerChatStore.getRunningSnapshot().values()].some((status) => status.isRunning);
}

export function promptRunningTaskInterruption(
  confirm: Confirm,
  t: TFunction,
  scheduleCount = 0,
): Promise<boolean> {
  return confirm({
    title: t('sidebar.accountSwitcher.runningTaskTitle'),
    description:
      scheduleCount > 0
        ? t('sidebar.accountSwitcher.runningTaskWithSchedulesDescription', { count: scheduleCount })
        : t('sidebar.accountSwitcher.runningTaskDescription'),
    confirmText: t('sidebar.accountSwitcher.runningTaskConfirm'),
    cancelText: t('logic.confirm.cancel'),
    confirmVariant: 'destructive',
  });
}

export async function checkAccountLeave(
  confirm: Confirm | undefined,
  t: TFunction,
  intent: AccountLeaveIntent,
): Promise<AccountLeaveCheck> {
  const [running, scheduleCount] = await Promise.all([
    hasLocalRunningTask(),
    countSchedulesPausedOnLeave(),
  ]);
  if (running) {
    if (!confirm) return 'cancelled';
    return (await promptRunningTaskInterruption(confirm, t, scheduleCount)) ? 'confirmed' : 'cancelled';
  }
  if (scheduleCount === 0 || !confirm) return 'none';
  const acknowledged = await confirm({
    title: t('sidebar.accountSwitcher.scheduleTitle'),
    description: t('sidebar.accountSwitcher.scheduleDescription', { count: scheduleCount }),
    confirmText: t(
      intent === 'switch'
        ? 'sidebar.accountSwitcher.scheduleConfirm'
        : 'sidebar.accountSwitcher.scheduleContinue',
    ),
    cancelText: t('logic.confirm.cancel'),
  });
  return acknowledged ? 'acknowledged' : 'cancelled';
}

type LeaveOptions = SharedExecutionConfirmation & { interruptConfirmed?: boolean };
type LeaveRequest = {
  action: AccountLeavePreview;
  confirm?: Confirm;
  t: TFunction;
  commit: (options?: LeaveOptions) => Promise<unknown>;
  onlyIfShared?: boolean;
  current?: () => boolean;
};

async function previewSharedExecution(action: AccountLeavePreview) {
  try {
    const snapshot = await window.electronAPI?.authListAccounts?.(action);
    if (snapshot?.hasSharedExecution === true) return snapshot;
  } catch (error) {
    if (extractIpcError(error)?.code === 'OWNER_CHANGED') throw error;
  }
  return undefined;
}

export async function runAccountLeave({ action, confirm, t, commit, onlyIfShared, current }: LeaveRequest) {
  const owner = getDataOwnerGeneration();
  const valid = () => isDataOwnerGenerationCurrent(owner) && (current?.() ?? true);
  const logout = action.leaveAction === 'logout';
  let localConfirmed = false;
  let sentShared = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const [shared, local, schedules] = await Promise.all([
      previewSharedExecution(action),
      logout ? hasLocalRunningTask().catch(() => false) : hasLocalRunningTask(),
      countSchedulesPausedOnLeave(),
    ]);
    if (!valid()) return false;
    const receipt = shared?.sharedExecutionReceipt;
    if (shared && !receipt) return false;
    if (onlyIfShared && !logout && !shared) return false;
    const localRequired = local || (action.leaveAction === 'switch' && attempt > 0 && (!shared || sentShared));
    const warnLocal: boolean = localRequired && !localConfirmed;
    if (attempt && !shared && action.leaveAction !== 'switch') return false;
    if (logout && (shared || local || !onlyIfShared)) {
      if (!confirm) return false;
      const message = [
        schedules > 0 ? t('logic.confirm.logoutScheduleDescription', { count: schedules }) : t('logic.confirm.logoutDescription'),
        local && t('logic.confirm.logoutLocalInterruption'),
        shared && t('sidebar.accountSwitcher.sharedExecution'),
      ].filter(Boolean).join('\n');
      if (!await confirm({
        title: t('logic.confirm.logoutTitle'),
        description: message,
        confirmText: t('logic.confirm.logoutConfirm'),
        cancelText: t('logic.confirm.cancel'),
        confirmVariant: 'destructive',
      })) return false;
    } else if (shared || warnLocal) {
      if (!confirm) return false;
      const message = warnLocal
        ? schedules > 0
          ? t('sidebar.accountSwitcher.runningTaskWithSchedulesDescription', { count: schedules })
          : t('sidebar.accountSwitcher.runningTaskDescription')
        : schedules > 0 ? t('sidebar.accountSwitcher.scheduleDescription', { count: schedules }) : '';
      if (!await confirm({
        title: t('sidebar.accountSwitcher.runningTaskTitle'),
        description: [message, shared && t('sidebar.accountSwitcher.sharedExecution')].filter(Boolean).join('\n'),
        confirmText: t('sidebar.accountSwitcher.runningTaskConfirm'),
        cancelText: t('logic.confirm.cancel'),
        confirmVariant: 'destructive',
      })) return false;
      localConfirmed ||= warnLocal;
    } else if (!logout && !attempt && schedules && confirm) {
      if (!await confirm({
        title: t('sidebar.accountSwitcher.scheduleTitle'),
        description: t('sidebar.accountSwitcher.scheduleDescription', { count: schedules }),
        confirmText: t(action.leaveAction === 'switch' ? 'sidebar.accountSwitcher.scheduleConfirm' : 'sidebar.accountSwitcher.scheduleContinue'),
        cancelText: t('logic.confirm.cancel'),
      })) return false;
    }
    if (!valid()) return false;
    const options: LeaveOptions = {};
    if (shared) {
      options.sharedExecutionConfirmed = true;
      options.sharedExecutionReceipt = receipt;
    }
    if (action.leaveAction === 'switch' && localConfirmed && (shared || attempt)) options.interruptConfirmed = true;
    try {
      if (Object.keys(options).length) await commit(options);
      else await commit();
      return action.leaveAction !== 'add-account' || valid();
    } catch (error) {
      if (!valid() || extractIpcError(error)?.code !== 'RUNNING_TURNS_CONFIRMATION_REQUIRED'
        || attempt === 2 || (shared && (action.leaveAction !== 'switch' || localConfirmed))) throw error;
      sentShared = !!shared;
    }
  }
  return false;
}
