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

function isPluginCatalogRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const { code } = error;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'PERMISSION_DENIED' || code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED') return true;
  return code === 'IPC_ERROR' && 'message' in error && typeof error.message === 'string'
    && (error.message === 'PERMISSION_DENIED' || error.message.startsWith('[PERMISSION_DENIED]'));
}

export async function readRemotePluginEngines(
  deviceId: string,
  options: { live?: boolean; preSend?: () => void; catalog?: boolean; forAdmission?: boolean } = {},
) {
  const { remoteBackgroundInvoke } = await import('../../device-link');
  const invokeOptions: NonNullable<Parameters<typeof remoteBackgroundInvoke>[3]> = {
    ...(options.live ? { liveProviderMetadata: true } : {}),
    ...(options.preSend ? { preSend: options.preSend } : {}),
    ...(options.catalog ? { emptyPluginListOnShareRefusal: true } : {}),
  };
  const args = options.forAdmission ? [{ includeIcons: false }] : [];
  let reply;
  try {
    reply = Object.keys(invokeOptions).length > 0
      ? await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, args, invokeOptions)
      : await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, args);
  } catch (error) {
    if (options.catalog && isPluginCatalogRefusal(error)) return [];
    throw error;
  }
  if (!reply.ok) {
    if (options.catalog && isPluginCatalogRefusal(reply.error)) return [];
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote plugin engine is unavailable.');
  }
  const access = isProviderShareAgentDeviceId(deviceId) ? undefined : readModelDisableOverrides();
  return parseOfferedPluginEngines(reply.result).map((engine) =>
    access && isProviderDisabled(access, remoteProviderDisableKey(deviceId, engine.providerId))
      ? { ...engine, suspended: true as const }
      : engine);
}
