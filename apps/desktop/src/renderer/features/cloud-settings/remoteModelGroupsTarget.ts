import { useEffect, useMemo, useSyncExternalStore } from 'react';

import type { ModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import { remoteAccountPoolKey, useRemoteProviderAccountPools } from '@/features/model-groups/providerAccountPools';
import { useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { PluginEngineView } from '../../../shared/pluginEngines';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  createRemoteModelGroupsStore,
  deviceModelGroupsInvoke,
  type RemoteModelGroupsStatus,
  type RemoteModelGroupsStore,
} from './remoteModelGroupsStore';
import { resolveOnDevice } from './remoteDeviceCalls';
import {
  useRemoteModelGroups,
  useRemoteProviderRows,
  useRemoteProvidersDeviceId,
  useRemoteReceivedShares,
} from './remoteProvidersPageSource';

const NO_ENGINES: readonly PluginEngineView[] = [];
const PROVIDER_CHANGED = 'maker:provider:changed';

export function useRemoteModelGroupsStore({ deviceId, online, active, refresh }: {
  deviceId: string;
  online: boolean;
  active: boolean;
  refresh: unknown;
}): { store: RemoteModelGroupsStore; supported: boolean; status: RemoteModelGroupsStatus } {
  const store = useMemo(() => createRemoteModelGroupsStore(deviceModelGroupsInvoke(deviceId)), [deviceId]);
  useEffect(() => {
    if (active && online) void store.load();
  }, [store, active, online, refresh]);
  useEffect(() => {
    if (!active || !online) return undefined;
    return window.electronAPI.deviceLink.onRemotePush?.((push, stamp) => {
      if (push.deviceId === deviceId && push.channel === PROVIDER_CHANGED && isDeviceLinkRemotePushCurrent(push, stamp))
        void store.load();
    });
  }, [store, deviceId, active, online]);
  const status = useSyncExternalStore(store.subscribe, () => store.snapshot().status, () => store.snapshot().status);
  return { store, supported: status === 'ready' || (online && status !== 'unsupported'), status };
}

function usePluginEnginesOnDevice(enabled = true): readonly PluginEngineView[] {
  return useRemotePluginEngines(useRemoteProvidersDeviceId(), 'once', enabled).engines ?? NO_ENGINES;
}

function useAccountPoolsOnDevice(providerIds: readonly string[], _refreshKey?: unknown, active = true): ReadonlyMap<string, SubscriptionPoolView> {
  const deviceId = useRemoteProvidersDeviceId();
  const key = [...new Set(providerIds)].sort().join('\n');
  const targets = useMemo(() => (key ? key.split('\n') : []).map((providerId) => ({ deviceId, providerId })), [deviceId, key]);
  const pools = useRemoteProviderAccountPools(targets, active);
  return useMemo(() => new Map(targets.flatMap(({ providerId }): [string, SubscriptionPoolView][] => {
    const pool = pools.get(remoteAccountPoolKey({ deviceId, providerId }));
    return pool ? [[providerId, pool]] : [];
  })), [deviceId, pools, targets]);
}

export function remoteModelGroupsTarget(deviceId: string, store: RemoteModelGroupsStore): ModelGroupsTarget {
  return {
    deviceId,
    useConfig: useRemoteModelGroups,
    save: store.save,
    resolve: (request) => resolveOnDevice(deviceId, request),
    useProviders: useRemoteProviderRows,
    usePluginEngines: usePluginEnginesOnDevice,
    useAccountPools: useAccountPoolsOnDevice,
    useReceivedShares: useRemoteReceivedShares,
  };
}
