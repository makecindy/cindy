import { deviceDisplayName } from '@/device-link/deviceName';
import { providerSharePickerState, type DeviceView, type ProviderMetadataContinuity, type ProviderShareFavoriteSource } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import { remoteInvocationModels } from '@cindy/model-providers/remote-models';
import type { NewSessionRemoteAgentPick } from './newSession';
import { matchesEntry, mobileUnifiedEntries } from './unifiedMobileModels';

import { toDeviceListItems } from '@/device-link/devices';
import type { ProviderShareCatalogEntry } from '@/device-link/providerShareCatalogCache';

import { isPluginEngineProviderId } from './pluginEngineIdentity';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';

export interface RemoteAgentCatalog {
  deviceId: string;
  name: string;
  status: 'loading' | 'ready' | 'error';
  offline?: true;
  providerContinuity?: ProviderMetadataContinuity;
  favoriteSource?: ProviderShareFavoriteSource;
  shareSource?: { providerId: string; providerLabel: string; offline: boolean };
  providers: ProviderView[];
  modelVisibilityOverrides?: Record<string, boolean>;
  onRetry?: () => void;
}

export function remoteAgentProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers.filter(
    (provider) => (provider as { remoteInvocationEnabled?: unknown }).remoteInvocationEnabled === true,
  ).map(remoteInvocationModels);
}

export function selectRemoteAgentDevices(input: {
  devices: readonly DeviceView[];
  controlledDeviceId: string;
  keepDeviceIds: readonly string[];
  revokedDeviceIds?: ReadonlySet<string>;
  now?: number;
}): { deviceId: string; name: string; canOpen: boolean }[] {
  return toDeviceListItems(input.devices, input.now ?? Date.now(), input.revokedDeviceIds)
    .filter((item) => item.device.deviceId !== input.controlledDeviceId)
    .filter((item) => item.state !== 'access_revoked')
    .filter((item) => item.canOpen || input.keepDeviceIds.includes(item.device.deviceId))
    .map((item) => ({
      deviceId: item.device.deviceId,
      name: deviceDisplayName(item.device.deviceId, item.device.name, input.devices),
      canOpen: item.canOpen,
    }));
}

export { isProviderShareAgentDeviceId, PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from './providerShareAgentDevice';

export function providerShareRemoteCatalogs(input: {
  shares: readonly ProviderShareCatalogEntry[];
  loaded: boolean;
  keepDeviceIds: readonly string[];
  keepOnly?: boolean;
  retryingDeviceIds?: ReadonlySet<string>;
  refreshingEmptyShares?: boolean;
  onRetryShare?: (agentDeviceId: string) => void;
  deviceName(share: ProviderShareCatalogEntry): string;
  offlineName(name: string): string;
  unavailableName: string;
}): RemoteAgentCatalog[] {
  const keep = new Set(input.keepDeviceIds.filter(isProviderShareAgentDeviceId));
  const catalogs: RemoteAgentCatalog[] = [];
  const seen = new Set<string>();
  for (const share of input.shares) {
    if (seen.has(share.agentDeviceId)) continue;
    seen.add(share.agentDeviceId);
    const kept = keep.delete(share.agentDeviceId);
    const state = providerSharePickerState(share);
    const reachable = state === 'available'
      || (state === 'offline' && (share.payload?.providerContinuity?.remainingMs ?? 0) > 0);
    if (!kept && (input.keepOnly || state === 'paused')) continue;
    const payload = share.payload;
    const name = input.deviceName(share);
    const retryable = !payload && state === 'available' && !isPluginEngineProviderId(share.providerId);
    const loading = retryable
      && (input.refreshingEmptyShares === true || input.retryingDeviceIds?.has(share.agentDeviceId) === true);
    catalogs.push({
      deviceId: share.agentDeviceId,
      name: state === 'offline' ? input.offlineName(name) : name,
      status: payload ? 'ready' : loading ? 'loading' : 'error',
      ...(reachable ? {} : { offline: true as const }),
      ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
      shareSource: { providerId: share.providerId, providerLabel: share.providerLabel, offline: state === 'offline' },
      providers: payload
        ? remoteAgentProviders(payload.providers).filter((provider) => provider.id === share.providerId)
        : [],
      ...(payload?.modelVisibilityOverrides !== undefined
        ? { modelVisibilityOverrides: payload.modelVisibilityOverrides }
        : {}),
      ...(retryable && input.onRetryShare
        ? { onRetry: () => input.onRetryShare!(share.agentDeviceId) }
        : {}),
    });
  }
  if (input.loaded) {
    for (const deviceId of keep) {
      catalogs.push({ deviceId, name: input.unavailableName, status: 'error', providers: [] });
    }
  }
  return catalogs;
}

export function restoredRemoteAgentUnusable(input: {
  pick: NewSessionRemoteAgentPick;
  catalog: RemoteAgentCatalog | undefined;
  settled: boolean;
}): boolean {
  const { pick, catalog } = input;
  if (!catalog) return input.settled;
  if (catalog.status === 'loading') return false;
  if (catalog.status === 'error' || catalog.offline) return true;
  return !mobileUnifiedEntries(catalog.providers, [pick.agentKind], catalog.modelVisibilityOverrides, false)
    .some((entry) => (pick.providerId === null || entry.providerId === pick.providerId)
      && matchesEntry(entry, pick.model));
}
