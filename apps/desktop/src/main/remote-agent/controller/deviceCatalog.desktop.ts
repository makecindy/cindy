import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../../shared/pluginEngines.js';
import { readRemoteProviderRoute as readProviderRoute } from './deviceCatalog.js';

export async function readRemoteProviderRoute(route: Parameters<typeof readProviderRoute>[0]) {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  return readProviderRoute(route, remoteBackgroundInvoke);
}

export async function readRemotePluginEngines(deviceId: string) {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  const reply = await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, []);
  if (!reply.ok) {
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.');
  }
  return parseOfferedPluginEngines(reply.result);
}
