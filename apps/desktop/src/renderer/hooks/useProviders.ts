import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import type { ProviderView } from '@cindy/model-providers';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refreshLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import {
  getLocalCatalogFailure,
  subscribeLocalCatalogFailure,
  type LocalCatalogFailure,
} from '@/lib/localCatalogLoadState';
import {
  getCachedProvidersSnapshot,
  hasProvidersSnapshotLoadFailed,
  subscribeProvidersSnapshot,
  type ProvidersSnapshot,
} from '@/lib/providersSnapshotStore';

const EMPTY_PROVIDERS: ProviderView[] = [];
const EMPTY_PROVIDER_ORDER: string[] = [];

export interface UseProvidersReturn {
  providers: ProviderView[];
  providerOrder: string[];
  disabledProviders?: Record<string, boolean>;
  hiddenProviders?: Record<string, boolean>;
  ownerGeneration: number | null;
  loading: boolean;
  error: LocalCatalogFailure | null;
  loadFailed: boolean;
  refetch: () => Promise<boolean>;
}

export function useProviders(): UseProvidersReturn {
  const error = useSyncExternalStore(subscribeLocalCatalogFailure, getLocalCatalogFailure, getLocalCatalogFailure);
  const { dataOwnerId } = getDataOwnerGeneration();
  const [{ snapshot }, setSnapshotState] = useState(() => ({
    snapshot: getCachedProvidersSnapshot(),
  }));

  const currentSnapshot =
    snapshot?.dataOwnerId === dataOwnerId
      ? snapshot
      : getCachedProvidersSnapshot();

  const refetch = useCallback(() => {
    return refreshLocalCatalogSnapshot();
  }, []);

  useEffect(() => {
    const latest = getCachedProvidersSnapshot();
    setSnapshotState((prev) => (prev.snapshot === latest ? prev : { snapshot: latest }));
    const onRefresh = (next: ProvidersSnapshot | null): void => setSnapshotState({ snapshot: next });
    const unsubscribeSnapshot = subscribeProvidersSnapshot(onRefresh);
    const unsubscribeProvidersChanged = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      void refreshLocalCatalogSnapshot();
    });
    return () => {
      unsubscribeSnapshot();
      unsubscribeProvidersChanged?.();
    };
  }, [dataOwnerId]);

  return {
    providers: currentSnapshot?.providers ?? EMPTY_PROVIDERS,
    providerOrder: currentSnapshot?.providerOrder ?? EMPTY_PROVIDER_ORDER,
    disabledProviders: currentSnapshot?.disabledProviders,
    hiddenProviders: currentSnapshot?.hiddenProviders,
    ownerGeneration: currentSnapshot?.ownerGeneration ?? null,
    loading: currentSnapshot == null,
    error,
    loadFailed: hasProvidersSnapshotLoadFailed(),
    refetch,
  };
}
