import type { NavigateFunction } from 'react-router-dom';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';
import { PROVIDER_SHARE_RECEIVED_PARAM } from '@/features/provider-share/providerShareNavigation';
import { scheduleDevicePath, scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';

export function openRemoteDeviceSettings(
  navigate: NavigateFunction,
  deviceId: string,
  tab: 'schedules' | 'providers',
  target?: { shareId: string },
): void {
  const route = window.location.hash.replace(/^#/, '');
  const state = route.startsWith('/') && !route.startsWith('//') ? { returnTo: route } : undefined;
  const path = deviceSettingsPath(deviceId, tab);
  navigate(
    tab === 'providers' && target
      ? `${path}&${new URLSearchParams({ [PROVIDER_SHARE_RECEIVED_PARAM]: target.shareId })}`
      : path,
    { state },
  );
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
