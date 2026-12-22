function enabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on';
}

export const pluginWebContentsViewFlags = Object.freeze({
  mainView: enabled(process.env.CINDY_PLUGIN_WCV_MAIN_VIEW),
  panel: enabled(process.env.CINDY_PLUGIN_WCV_PANEL),
  taskView: enabled(process.env.CINDY_PLUGIN_WCV_TASK_VIEW),
  settingsLocal: enabled(process.env.CINDY_PLUGIN_WCV_SETTINGS_LOCAL),
  settingsRemote: enabled(process.env.CINDY_PLUGIN_WCV_SETTINGS_REMOTE),
  popupGeometry: enabled(process.env.CINDY_PLUGIN_WCV_POPUP_GEOMETRY),
  popupOverlay: enabled(process.env.CINDY_PLUGIN_WCV_POPUP_OVERLAY),
});

const allowedInstances = new Set(
  (process.env.CINDY_PLUGIN_WCV_INSTANCE_ALLOWLIST ?? '').split(',').map(id => id.trim()).filter(Boolean),
);

export function isPluginWebContentsViewInstanceAllowed(instanceId: string): boolean {
  return allowedInstances.has(instanceId);
}
