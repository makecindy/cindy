export const REMOTE_CLOUD_INSTANCES_SECTION = 'remoteControl.cloudInstances';
export const CLOUD_INSTANCES_SETTINGS_PATH = `/settings?${new URLSearchParams({
  tab: 'remote-control',
  section: REMOTE_CLOUD_INSTANCES_SECTION,
})}`;
export const cloudInstanceDevicePath = (deviceId: string) =>
  `/settings?${new URLSearchParams({
    tab: 'remote-control',
    section: REMOTE_CLOUD_INSTANCES_SECTION,
    device: deviceId,
  })}`;
export const remoteControlReturnPath = (devicesOpen: boolean) =>
  `/settings?${new URLSearchParams({
    tab: 'remote-control',
    ...(devicesOpen ? { devices: 'open' } : {}),
  })}`;

export const deviceSettingsPath = (deviceId: string, tab?: 'about' | 'schedules' | 'providers') =>
  `/device-settings?${new URLSearchParams({ deviceId, ...(tab ? { tab } : {}) })}`;
