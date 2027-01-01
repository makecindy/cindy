const ANDROID_TOOL_ID = 'android';

export async function setAndroidAutomationEnabled(enabled: boolean, onSaved?: () => void) {
  const result = await window.electronAPI.maker.plugins.setEnabled(ANDROID_TOOL_ID, enabled);
  onSaved?.();
  if (enabled) await window.electronAPI.maker.android.prepareAdb();
  return result;
}

export async function saveAndroidAdbPath(
  path: string | null,
  androidEnabled: boolean | null,
  onSaved?: (config: Awaited<ReturnType<typeof window.electronAPI.maker.android.setAdbPath>>) => void,
) {
  const config = await window.electronAPI.maker.android.setAdbPath(path);
  onSaved?.(config);
  if (androidEnabled) await window.electronAPI.maker.android.prepareAdb();
  return config;
}
