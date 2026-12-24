import type { TFunction } from 'i18next';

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
