import type { NavigateFunction } from 'react-router-dom';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';

export function openRemoteScheduleSettings(navigate: NavigateFunction, deviceId: string): void {
  const route = window.location.hash.replace(/^#/, '');
  const state = route.startsWith('/') && !route.startsWith('//') ? { returnTo: route } : undefined;
  navigate(deviceSettingsPath(deviceId, 'schedules'), { state });
}
