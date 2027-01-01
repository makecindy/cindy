import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { createModelNameCache } from '@cindy/maker-shared/model-name-cache';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

export const MOBILE_MODEL_DISPLAY_NAME_PREFIX = 'cindy.mobile.model-display-names.v1.';

const cache = createModelNameCache({
  storage: AsyncStorage,
  keyPrefix: MOBILE_MODEL_DISPLAY_NAME_PREFIX,
});

let activeAccountKey = '';
function syncOwner(): void {
  const accountKey = getMobileAuthOwner().accountKey;
  if (accountKey === activeAccountKey) return;
  const previous = activeAccountKey;
  activeAccountKey = accountKey;
  cache.setScope(accountKey || null);
  if (previous) void cache.clearScope(previous);
}
subscribeMobileAuthOwner(syncOwner);
syncOwner();

export interface ModelDisplayCatalogState {
  loading: boolean;
  error: string | null;
  ready?: boolean;
}

export function isModelCatalogPending(catalog: ModelDisplayCatalogState): boolean {
  return catalog.error
    ? catalog.ready !== true && isTransientRemoteError(catalog.error)
    : catalog.loading || catalog.ready === false;
}

export interface ModelDisplayNameTarget {
  deviceId: string | null;
  providerId: string | null;
  agentKind: string;
  modelId: string;
}

export function recordModelDisplayName(target: ModelDisplayNameTarget, displayName: string): void {
  if (!displayName.trim() || !target.modelId.trim()) return;
  syncOwner();
  cache.record(target, displayName, cache.getGeneration());
}

export function useModelDisplayName(
  target: ModelDisplayNameTarget | null,
  catalogName: string | undefined,
  catalogPending: boolean,
  catalogProviderId: string | undefined,
): string | undefined {
  useSyncExternalStore(cache.subscribe, cache.getVersion, cache.getVersion);
  const generation = cache.getGeneration();
  const deviceId = target?.deviceId ?? null;
  const providerId = target?.providerId ?? null;
  const agentKind = target?.agentKind ?? '';
  const modelId = target?.modelId ?? '';
  const enabled = !!target;
  const nameToCache = providerId === null || providerId === catalogProviderId ? catalogName : undefined;
  useEffect(() => {
    if (!enabled || !nameToCache) return;
    cache.record({ deviceId, providerId, agentKind, modelId }, nameToCache, generation);
    if (providerId === null && catalogProviderId) {
      cache.record({ deviceId, providerId: catalogProviderId, agentKind, modelId }, nameToCache, generation);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, deviceId, providerId, catalogProviderId, agentKind, modelId, nameToCache]);
  if (catalogName) return catalogName;
  return enabled && catalogPending ? cache.get({ deviceId, providerId, agentKind, modelId }) : undefined;
}

export function flushModelDisplayNameCache(): Promise<void> {
  return cache.flush();
}
