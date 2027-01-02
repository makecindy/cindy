import { navigateRemoteSettings, settingsNavigationRoute, type SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { deviceDisplayName } from './deviceName';

export async function openSettingsNavigation(target: SettingsNavigationTarget, navigate: (route: string) => void): Promise<void> {
  const owner = getDataOwnerGeneration();
  const self = await window.electronAPI.getDeviceId();
  if (getDataOwnerGeneration() !== owner) return;
  if (self === target.deviceId) { navigate(settingsNavigationRoute(target)); return; }
  await navigateRemoteSettings(target, window.electronAPI.deviceLink.invoke,
    () => {
      if (getDataOwnerGeneration() !== owner) return;
      return window.electronAPI.openRemoteDesktop({ deviceId: target.deviceId, name: deviceDisplayName(target.deviceId) });
    });
}
