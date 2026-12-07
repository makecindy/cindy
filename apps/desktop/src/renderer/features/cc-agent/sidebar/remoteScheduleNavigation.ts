import type { NavigateFunction } from 'react-router-dom';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';
import { scheduleDevicePath, scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';

/** Opens another computer's settings over Device Link; the back button returns to the current page. */
export function openRemoteDeviceSettings(
  navigate: NavigateFunction,
  deviceId: string,
  tab: 'schedules' | 'providers',
): void {
  const route = window.location.hash.replace(/^#/, '');
  const state = route.startsWith('/') && !route.startsWith('//') ? { returnTo: route } : undefined;
  navigate(deviceSettingsPath(deviceId, tab), { state });
}

/** 统一跳转至跨设备自动化主页面并定位到对应设备与任务（不再折返设备设置页）。 */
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
