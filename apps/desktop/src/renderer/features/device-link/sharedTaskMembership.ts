import {
  SHARED_TASK_HOST_CHANNEL,
  type SharedTaskDetail,
  type SharedTaskHostCommand,
} from '@cindy/device-link';
import { filterVisibleSharedTasks } from './sharedTaskVisibility';
import { notifySharedTaskMembershipChanged } from './useSharedTaskTasks';

export function requestSharedTaskHost(deviceId: string | null | undefined, command: SharedTaskHostCommand): Promise<unknown> {
  return deviceId
    ? window.electronAPI.deviceLink.invoke(deviceId, SHARED_TASK_HOST_CHANNEL, [command])
    : window.electronAPI.sharedTask.host(command);
}

export function announceSharedTasksChanged(): void {
  window.dispatchEvent(new Event('cindy:shared-task-owned-changed'));
}

export async function leaveSharedTask(sharedTaskId: string): Promise<void> {
  await window.electronAPI.sharedTask.account({ action: 'leave', sharedTaskId });
  notifySharedTaskMembershipChanged();
}

export async function joinSharedTask(
  invitation: string,
  displayName: string,
  current: () => boolean,
): Promise<{ detail: SharedTaskDetail; visible: boolean } | null> {
  const { sharedTaskId } = await window.electronAPI.sharedTask.account({
    action: 'join', invitation: invitation.trim(), displayName,
  }) as { sharedTaskId: string };
  notifySharedTaskMembershipChanged();
  if (!current()) return null;
  const detail = await window.electronAPI.sharedTask.account({ action: 'get', sharedTaskId }) as SharedTaskDetail;
  if (!current()) return null;
  const visible = await filterVisibleSharedTasks([detail], current, { bypassRemoteDisabledCooldown: true });
  return current() ? { detail, visible: visible.length > 0 } : null;
}
