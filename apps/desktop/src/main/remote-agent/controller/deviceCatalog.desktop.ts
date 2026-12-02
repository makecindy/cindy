import { isProviderDisabled, remoteProviderDisableKey } from '@cindy/model-providers';
import { readModelDisableOverrides } from '../../maker-host/model-disable-store.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import {
  readDeviceProviderCatalog,
  readRemoteProviderRoute as readProviderRoute,
  type DeviceProviderCatalogRead,
} from './deviceCatalog.js';

export async function readRemoteProviderRoute(route: Parameters<typeof readProviderRoute>[0]) {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  return readProviderRoute(route, remoteBackgroundInvoke);
}

/** Read visible, remote-invocation-enabled built-in providers for one execution location, preserving stale metadata. */
export async function readRemoteVisibleProviders(
  deviceId: string,
  options: { live?: boolean; preSend?: () => void } = {},
): Promise<DeviceProviderCatalogRead> {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  return readDeviceProviderCatalog(remoteBackgroundInvoke, deviceId, {
    visibleOnly: true,
    ...(options.live ? { live: true } : {}),
    ...(options.preSend ? { preSend: options.preSend } : {}),
  });
}

/** Read the authorized plugin engine catalog for one execution location. */
export async function readRemotePluginEngines(
  deviceId: string,
  options: { live?: boolean; preSend?: () => void } = {},
) {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  const invokeOptions: { liveProviderMetadata?: true; preSend?: () => void } = {
    ...(options.live ? { liveProviderMetadata: true } : {}),
    ...(options.preSend ? { preSend: options.preSend } : {}),
  };
  const reply = Object.keys(invokeOptions).length > 0
    ? await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, [], invokeOptions)
    : await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, []);
  if (!reply.ok) {
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.');
  }
  const access = isProviderShareAgentDeviceId(deviceId) ? undefined : readModelDisableOverrides();
  return parseOfferedPluginEngines(reply.result).map((engine) =>
    access && isProviderDisabled(access, remoteProviderDisableKey(deviceId, engine.providerId))
      ? { ...engine, suspended: true as const }
      : engine);
}
