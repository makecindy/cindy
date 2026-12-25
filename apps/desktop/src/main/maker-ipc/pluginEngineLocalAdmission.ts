import { isIpcError } from '../../shared/ipc-errors.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { admitPluginEngineSwitchTarget } from './pluginEngineSessionAdmission.js';
import { listPluginEngineViewsForAdmission, pluginEngineSettingsOf } from './pluginEnginesIpc.js';
import { SessionModelUnavailableError } from './sessionExecutionSelection.js';

export function admitLocalPluginEngineSwitchTargetFromEngines(
  target: Parameters<typeof admitPluginEngineSwitchTarget>[0],
  engines: Parameters<typeof admitPluginEngineSwitchTarget>[1],
) {
  try {
    return admitPluginEngineSwitchTarget(target, engines, readModelDisableOverrides(), pluginEngineSettingsOf);
  } catch (error) {
    if (isIpcError(error) && error.code === 'MODEL_CATALOG_UNCONFIRMED') {
      throw new SessionModelUnavailableError('模型列表暂无法确认，已保留所选模型，稍后刷新重试。');
    }
    throw error;
  }
}

export async function admitLocalPluginEngineSwitchTarget(target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) {
  const engines = await listPluginEngineViewsForAdmission(target.providerId);
  return admitLocalPluginEngineSwitchTargetFromEngines(target, engines);
}
