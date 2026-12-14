type ProjectsRootBridge = Partial<Pick<Window['electronAPI'], 'hostConnection' | 'projectsRoot'>>;

export function getProjectsRootSettingsApi(bridge: ProjectsRootBridge | undefined = globalThis.window?.electronAPI) {
  if (bridge?.hostConnection?.client === 'browser') return undefined;
  const api = bridge?.projectsRoot;
  return typeof api?.get === 'function' && typeof api.choose === 'function' && typeof api.reset === 'function'
    ? api : undefined;
}
