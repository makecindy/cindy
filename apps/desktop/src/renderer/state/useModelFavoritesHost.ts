import { useEffect } from 'react';
import { MODEL_FAVORITE_TEXT_MAX_LENGTH } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  accessHostModelFavorites,
  isModelFavoritesHostSynced,
  readDurableModelFavorites,
  recordHostConfirmedFavorites,
  replaceModelFavoritesFromHost,
  runSerializedHostFavoriteOp,
  setModelFavoritesHostSynced,
  subscribeModelFavorites,
  type ModelFavoriteItem,
} from './modelFavorites';
import { accessHostRecentModels } from './recentModels';

export function syncHostModelFavoritesForActiveOwner(forceImport: boolean): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  const hostApi = window.electronAPI?.hostClientMode === true ? window.electronAPI.hostModelFavorites : undefined;
  if (!hostApi) return Promise.resolve(false);
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId) return Promise.resolve(false);
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  return runSerializedHostFavoriteOp(async (_seq, isLatest) => {
    if (!isDataOwnerPushStampCurrent(stamp)) return false;
    const needsImport = forceImport || !isModelFavoritesHostSynced(owner.dataOwnerId, owner.generation);
    try {
      let items: ModelFavoriteItem[];
      if (needsImport) {
        const localItems = readDurableModelFavorites(owner.dataOwnerId);
        if (localItems === null) return false;
        items = (await hostApi.importFromWindow(localItems)) as ModelFavoriteItem[];
      } else {
        items = (await hostApi.get()) as ModelFavoriteItem[];
      }
      if (!isDataOwnerPushStampCurrent(stamp)) return false;
      recordHostConfirmedFavorites(owner.dataOwnerId, owner.generation, items);
      if (needsImport) setModelFavoritesHostSynced(owner.dataOwnerId, true, owner.generation);
      if (!isLatest()) return true;
      replaceModelFavoritesFromHost(owner.dataOwnerId, items);
      return true;
    } catch {
      return false;
    }
  });
}

export function useModelFavoritesHost(): void {
  useEffect(() => {
    const hostApi = window.electronAPI?.hostClientMode === true ? window.electronAPI.hostModelFavorites : undefined;
    if (hostApi) {
      queueMicrotask(() => {
        void syncHostModelFavoritesForActiveOwner(true);
      });
      const offChanged = hostApi.onChanged((stamp) => {
        if (stamp && !isDataOwnerPushStampCurrent(stamp)) return;
        void syncHostModelFavoritesForActiveOwner(false);
      });
      const offConnection = window.electronAPI?.hostConnection?.onStateChanged((state) => {
        if (state.status === 'connected') void syncHostModelFavoritesForActiveOwner(false);
      });
      return () => {
        offChanged();
        offConnection?.();
      };
    }
    const api = window.electronAPI.modelFavoritesHost;
    if (!api) return;
    const off = api.onRequest((request) => {
      try {
        if (Date.now() > request.expiresAt || !isDataOwnerPushStampCurrent(request.ownerStamp))
          throw new Error('Expired favorite request');
        const items = accessHostModelFavorites(request.ownerStamp.dataOwnerId, request.mutation);
        const recents = request.recents
          ? accessHostRecentModels(request.ownerStamp.dataOwnerId)
            .filter((item) => item.providerId.length <= MODEL_FAVORITE_TEXT_MAX_LENGTH)
          : undefined;
        api.reply({
          requestId: request.requestId,
          items: items.filter((item) => item.providerId.length <= MODEL_FAVORITE_TEXT_MAX_LENGTH),
          ...(recents ? { recents } : {}),
        });
      } catch {
        api.reply({ requestId: request.requestId, failed: true });
      }
    });
    api.ready();
    const unsubscribe = subscribeModelFavorites(() => {
      const owner = getDataOwnerGeneration();
      api.changed({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
    });
    return () => {
      off();
      unsubscribe();
    };
  }, []);
}
