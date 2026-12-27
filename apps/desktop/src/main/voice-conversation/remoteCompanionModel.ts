import { isDesktopPlatform } from '../device-link/controllerPlatform.js';
import { defaultDeps, handleListDevices } from '../device-link/ipc.js';
import { remoteBackgroundInvoke } from '../device-link/index.js';
import { readDeviceProviderCatalog, resolveRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.js';
import type { RemoteCompanionRoute } from './semanticExit.js';

export async function canUseRemoteCompanionModel(route: RemoteCompanionRoute, assertActive: () => void) {
  const { devices, accountDirectory, stale, partial } = await handleListDevices(defaultDeps());
  assertActive();
  if (!accountDirectory || stale || partial) return false;
  const device = devices.find(item => item.deviceId === route.agentDeviceId);
  if (!device || device.isSelf || !device.online || !device.remoteControlEnabled ||
    !device.controlEnabled || !isDesktopPlatform(device.platform)) return false;
  const catalog = await readDeviceProviderCatalog(remoteBackgroundInvoke, route.agentDeviceId, {
    live: true, preSend: assertActive,
  });
  if (catalog.stale) return false;
  resolveRemoteProviderRoute(route, catalog);
  return true;
}
