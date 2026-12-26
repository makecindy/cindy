import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { admitPluginEngineSwitchTarget } from './pluginEngineSessionAdmission.js';
import { listPluginEngineViewsForAdmission } from './pluginEnginesIpc.js';

export async function admitLocalPluginEngineSwitchTarget(target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) {
  const engines = await listPluginEngineViewsForAdmission(target.providerId, target.model);
  return admitPluginEngineSwitchTarget(target, engines, readModelDisableOverrides());
}
