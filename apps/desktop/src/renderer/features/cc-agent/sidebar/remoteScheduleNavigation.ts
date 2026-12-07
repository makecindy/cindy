import type { NavigateFunction } from 'react-router-dom';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';
import { scheduleDevicePath, scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';

export function openRemoteDeviceSettings(
  navigate: NavigateFunction,
  deviceId: string,
  tab: 'schedules' | 'providers',
): void {
  const route = window.location.hash.replace(/^#/, '');
  const state = route.startsWith('/') && !route.startsWith('//') ? { returnTo: route } : undefined;
  navigate(deviceSettingsPath(deviceId, tab), { state });
}

export function openRemoteScheduleSettings(
  navigate: NavigateFunction,
  deviceId: string,
  scheduleId?: string | null,
): void {
  const path = scheduleId
    ? scheduleFocusPath(scheduleId, deviceId)
    : scheduleDevicePath(deviceId);
  navigate(path);
}
