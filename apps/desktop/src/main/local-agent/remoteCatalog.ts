import { readDeviceProviderViews } from '../remote-agent/controller/deviceCatalog.js';
import { remoteBackgroundInvoke } from '../device-link/index.js';
import { deviceLinkApiFetch } from '../device-link/deviceLinkApi.desktop.js';
import { getReceivedShares } from '../device-link/providerShareGuest.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { t } from '../i18n.desktop.js';
import type { LocalAgentModel } from './catalog.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { projectRemoteCatalog, projectRemoteSource, type RemoteCatalogSource } from './remoteCatalogCore.js';

export type { RemoteCatalogSource } from './remoteCatalogCore.js';

async function bounded<T>(read: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), 3000); })]);
  } catch { return fallback; }
  finally { clearTimeout(timer); }
}

export async function readRemoteCatalog(
  sources: readonly RemoteCatalogSource[],
  invoke: typeof remoteBackgroundInvoke = remoteBackgroundInvoke,
  localGroups: Readonly<Record<string, ProviderGroupConfig>> = {},
  localModels: readonly LocalAgentModel[] = [],
): Promise<LocalAgentModel[]> {
  const lists = await Promise.all(sources.map(async source => {
    try {
      const [catalog, available] = await Promise.all([
        bounded(readDeviceProviderViews(invoke, source.deviceId, { visibleOnly: true }), []),
        bounded(invoke(source.deviceId, 'maker:list-available-agents', []), { ok: false, error: { code: 'IPC_ERROR', message: 'Catalog unavailable' } }),
      ]);
      if (!available.ok || !Array.isArray(available.result)) return null;
      return projectRemoteSource({ source, views: catalog, available: available.result });
    } catch { return null; }
  }));
  return projectRemoteCatalog(lists.filter(entry => entry !== null), localGroups, localModels);
}

export async function remoteLocalAgentModels(isCurrent: () => boolean, localGroups: Readonly<Record<string, ProviderGroupConfig>> = {}, localModels: readonly LocalAgentModel[] = []): Promise<LocalAgentModel[]> {
  const settings = readDeviceLinkSettings();
  const shares = getReceivedShares().filter(share => share.status === 'active' && !!share.providerId);
  const directory = await bounded(deviceLinkApiFetch<{ devices: DeviceLinkDeviceView[] }>('/api/device-link/devices'), { devices: [] });
  if (!isCurrent()) return [];
  const sources: RemoteCatalogSource[] = directory.devices
    .filter(device => !device.isSelf && device.online && device.remoteControlEnabled && !settings.disabledControlDeviceIds.includes(device.deviceId))
    .map(device => ({ deviceId: device.deviceId, label: device.name || device.selfName || settings.lastKnownDeviceNames[device.deviceId] || device.deviceId }));
  const duplicates = new Map<string, number>();
  for (const share of shares) {
    const key = JSON.stringify([share.owner.displayName, share.providerId]);
    const count = (duplicates.get(key) ?? 0) + 1;
    duplicates.set(key, count);
    sources.push({ deviceId: `share:${share.shareId}`, providerId: share.providerId,
      label: t('providerShare.received.fromOwner').replaceAll('{{name}}', () => share.owner.displayName) + (count > 1 ? ` (${count})` : '') });
  }
  const models = await readRemoteCatalog(sources, remoteBackgroundInvoke, localGroups, localModels);
  return isCurrent() ? models : [];
}
