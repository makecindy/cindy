import { isScopedPeer } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { readRecapConnections, type RecapSource } from '@cindy/maker-shared/recap-connections';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import { revalidateRemotePluginEngines } from '@/hooks/usePluginEngines';
import type { UsageHistoryDevice } from '@/hooks/useUsageHistory';
import { loadProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { isProviderShareAgentDeviceId } from '../../../../shared/providerShare';
import type { SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';

export function readDesktopRecapConnections(
  scope: string,
  devices: readonly UsageHistoryDevice[] | undefined,
  current: () => boolean,
) {
  const owner = getDataOwnerGeneration();
  const live = () => current() && isDataOwnerGenerationCurrent(owner);
  const sources: RecapSource[] = [];
  if (scope === USAGE_DEVICE_LOCAL || scope === USAGE_DEVICE_ALL) {
    sources.push({
      catalog: async () => {
        const snapshot = await loadProvidersSnapshot();
        return snapshot.dataOwnerId === owner.dataOwnerId &&
          snapshot.ownerGeneration === owner.generation
          ? snapshot
          : null;
      },
      engines: () => window.electronAPI.maker.listPluginEngines(),
      accounts: (providerId) =>
        window.electronAPI.subscriptionAccounts.command({ action: 'read', providerId }),
    });
  }
  const seen = new Set<string>();
  for (const peer of devices ?? []) {
    const id = peer.deviceId;
    if (scope === USAGE_DEVICE_LOCAL || (scope !== USAGE_DEVICE_ALL && scope !== id)) continue;
    if (
      !id ||
      peer.isSelf ||
      isScopedPeer(id) ||
      isProviderShareAgentDeviceId(id) ||
      seen.has(id) ||
      isMobilePlatform(peer.platform) ||
      peer.platform === 'web'
    )
      continue;
    if (peer.status === 'offline' || peer.status === 'remote-disabled') continue;
    seen.add(id);
    sources.push({
      catalog: () => prefetchDeviceProviders(id, { revalidate: true }),
      engines: async () => {
        const result = await revalidateRemotePluginEngines(id, live);
        return result.kind === 'current' ? result.engines : null;
      },
      accounts: async (providerId) =>
        (await window.electronAPI.deviceLink.invoke(id, 'maker:subscription-accounts', [
          { action: 'read', providerId },
        ])) as SubscriptionPoolView,
    });
  }
  return readRecapConnections(sources, live);
}
