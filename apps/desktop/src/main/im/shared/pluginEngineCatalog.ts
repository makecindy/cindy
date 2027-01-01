import { createLogger } from '../../logger';
import { readImRuntimePorts } from './runtimePorts.js';

const log = createLogger('im:plugin-engine-catalog');

export async function readImPluginEngine(route: {
  providerId?: string | null;
  agentDeviceId?: string | null;
}, fullCatalog = false) {
  if (!route.providerId) return undefined;
  try {
    const { readRemotePluginEngines, listPluginEngineViewsForAdmission } = readImRuntimePorts();
    const engines = route.agentDeviceId
      ? await readRemotePluginEngines(route.agentDeviceId, true)
      : await listPluginEngineViewsForAdmission(fullCatalog
        ? { selection: 'all', providerId: route.providerId } : route.providerId);
    return engines.find((engine) => engine.providerId === route.providerId);
  } catch (err) {
    log.warn(`plugin engine catalog unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
