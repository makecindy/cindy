export async function saveBuiltinToolSwitch(
  id: string,
  enabled: boolean | null,
  workingDir?: string,
): Promise<{ codexMcpRefreshed?: boolean }> {
  const plugins = window.electronAPI.maker.plugins;
  if (workingDir) {
    if (enabled === null) await plugins.clearProjectEnabled(workingDir, id);
    else await plugins.setProjectEnabled(workingDir, id, enabled);
    return {};
  }
  return enabled === null ? plugins.clearEnabled(id) : plugins.setEnabled(id, enabled);
}

export function announceBuiltinToolSwitch(): void {
  window.dispatchEvent(new Event('cindy:project-plugin-state-changed'));
}
