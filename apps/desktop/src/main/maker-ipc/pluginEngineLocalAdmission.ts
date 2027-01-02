import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { admitPluginEngineSwitchTarget } from './pluginEngineSessionAdmission.js';
import { listPluginEngineViewsForAdmission, pluginEngineSettingsOf } from './pluginEnginesIpc.js';

export function admitLocalPluginEngineSwitchTargetFromEngines(
  target: Parameters<typeof admitPluginEngineSwitchTarget>[0],
  engines: Parameters<typeof admitPluginEngineSwitchTarget>[1],
) {
  return admitPluginEngineSwitchTarget(target, engines, readModelDisableOverrides(), pluginEngineSettingsOf);
}

export async function admitLocalPluginEngineSwitchTarget(target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) {
  const engines = await listPluginEngineViewsForAdmission(target.providerId, target.model);
  return admitLocalPluginEngineSwitchTargetFromEngines(target, engines);
}
