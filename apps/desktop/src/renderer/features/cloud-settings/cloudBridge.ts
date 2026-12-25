import type { CloudLoginWindowApi } from '../../../shared/cloudLoginWindow';

export function cloudLoginWindowApi(): CloudLoginWindowApi {
  const api = window.electronAPI?.cloudLoginWindow;
  if (!api) throw new Error('CLOUD_LOGIN_WINDOW_UNAVAILABLE');
  return api;
}

export function cloudInstancesApi() {
  const settings = window.electronAPI?.cloudSettings;
  if (!settings) throw new Error('CLOUD_SETTINGS_UNAVAILABLE');
  const login = cloudLoginWindowApi();
  return {
    ...settings,
    instanceInitialize: async ({ deviceId }: { deviceId: string }) => {
      await login.open({ deviceId });
    },
    onLoginCompleted: (cb: () => void) => login.onCompleted(cb),
  };
}
