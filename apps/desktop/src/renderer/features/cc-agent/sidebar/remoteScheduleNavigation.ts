import type { NavigateFunction } from 'react-router-dom';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';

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

export function openRemoteScheduleSettings(navigate: NavigateFunction, deviceId: string): void {
  openRemoteDeviceSettings(navigate, deviceId, 'schedules');
}
