import { createContext, useContext, useMemo } from 'react';

import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import {
  useLocalProviderGroups,
  useLocalProviderGroupsState,
  type LocalProviderGroupsState,
} from '@/features/provider-group/useLocalProviderGroups';
import { useDevicesProviders, type DeviceProvidersSnapshot } from '@/hooks/useDevicesProviders';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { useDevicesPluginEngines, usePluginEngines } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import type { PluginEngineView } from '../../../shared/pluginEngines';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type {
  ModelGroupResolveRequest,
  ModelGroupResolveResult,
  ModelGroupsConfig,
  ModelGroupSourceRowEdit,
} from '../../../shared/modelGroups';
import { useProviderAccountPools } from './providerAccountPools';

export interface ModelGroupsView {
  config: ModelGroupsConfig;
  loaded: boolean;
  loadFailed: boolean;
  retry?: () => void;
}

export interface ModelGroupsTarget {
  deviceId: string;
  useConfig(enabled: boolean, options: { includeHidden?: boolean }): ModelGroupsView;
  save(change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit): Promise<ModelGroupsConfig>;
  resolve(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult>;
  useProviders: typeof useProviders;
  usePluginEngines(enabled?: boolean): readonly PluginEngineView[];
  useAccountPools(providerIds: readonly string[], refreshKey?: unknown, active?: boolean): ReadonlyMap<string, SubscriptionPoolView>;
  useReceivedShares: typeof useProviderShareReceived;
}

export const ModelGroupsTargetContext = createContext<ModelGroupsTarget | null>(null);

export function useModelGroupsTarget(): ModelGroupsTarget | null {
  return useContext(ModelGroupsTargetContext);
}

const NO_PROVIDER_GROUPS: LocalProviderGroupsState = Object.freeze({
  groups: Object.freeze({}),
  ready: true,
  failed: false,
  loading: false,
});
const useNoProviderGroupsState = () => NO_PROVIDER_GROUPS;
const useNoProviderGroups = () => NO_PROVIDER_GROUPS.groups;

export function useRouteProviders(): ReturnType<typeof useProviders> {
  return (useModelGroupsTarget()?.useProviders ?? useProviders)();
}

export function useRoutePluginEngines(enabled = true): readonly PluginEngineView[] {
  return (useModelGroupsTarget()?.usePluginEngines ?? usePluginEngines)(enabled);
}

export function useRouteAccountPools(providerIds: readonly string[], refreshKey: unknown = null, active = true): ReadonlyMap<string, SubscriptionPoolView> {
  return (useModelGroupsTarget()?.useAccountPools ?? useProviderAccountPools)(providerIds, refreshKey, active);
}

export function useRouteReceivedShares(): ReturnType<typeof useProviderShareReceived> {
  return (useModelGroupsTarget()?.useReceivedShares ?? useProviderShareReceived)();
}

export function useRouteProviderGroupsState(): LocalProviderGroupsState {
  return (useModelGroupsTarget() ? useNoProviderGroupsState : useLocalProviderGroupsState)();
}

export function useRouteProviderGroups(): LocalProviderGroupsState['groups'] {
  return (useModelGroupsTarget() ? useNoProviderGroups : useLocalProviderGroups)();
}

export function useRouteDevices(leadAgentDeviceId: string | null = null): ReturnType<typeof useModelRouteDevices> {
  return useModelRouteDevices({ controlledDeviceId: useModelGroupsTarget()?.deviceId ?? null, leadAgentDeviceId });
}

function useTargetCatalogKeys(deviceIds: readonly string[]): { host: string | undefined; keys: readonly string[] } {
  const host = useModelGroupsTarget()?.deviceId;
  const keys = useMemo(() => (host ? deviceIds.map((id) => modelCatalogKey(id, host)!) : deviceIds), [host, deviceIds]);
  return { host, keys };
}

function byDeviceId<T>(deviceIds: readonly string[], keys: readonly string[], values: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
  return new Map(deviceIds.flatMap((id, index) => (values.has(keys[index]!) ? [[id, values.get(keys[index]!)!] as const] : [])));
}

export function useRouteDevicesProviders(
  deviceIds: readonly string[],
  options?: Parameters<typeof useDevicesProviders>[1],
): ReadonlyMap<string, DeviceProvidersSnapshot> {
  const { host, keys } = useTargetCatalogKeys(deviceIds);
  const catalogs = useDevicesProviders(keys, options);
  return useMemo(() => (host ? byDeviceId(deviceIds, keys, catalogs) : catalogs), [host, deviceIds, keys, catalogs]);
}

export function useRouteDevicesPluginEngines(
  deviceIds: readonly string[],
  mode?: Parameters<typeof useDevicesPluginEngines>[1],
): ReturnType<typeof useDevicesPluginEngines> {
  const { host, keys } = useTargetCatalogKeys(deviceIds);
  const result = useDevicesPluginEngines(keys, mode);
  const { catalogues, settled, read } = result;
  const onTarget = useMemo(() => (host ? {
    catalogues: byDeviceId(deviceIds, keys, catalogues),
    settled: byDeviceId(deviceIds, keys, settled),
    read: (deviceId?: string) => read(deviceId ? modelCatalogKey(deviceId, host) : undefined),
  } : null), [host, deviceIds, keys, catalogues, settled, read]);
  return onTarget ?? result;
}
