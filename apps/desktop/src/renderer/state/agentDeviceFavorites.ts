import { useMemo } from 'react';
import {
  agentDeviceFavoriteSource,
  parseAgentDeviceFavoriteSource,
  type AgentDeviceFavoriteSource,
} from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import {
  addModelFavorite,
  getModelFavorite,
  removeModelFavorite,
  updateModelFavorite,
  type ModelFavoriteItem,
} from './modelFavorites';
import type { FavoriteStore } from './useRemoteModelFavorites';

export const LOCAL_MODEL_FAVORITE_STORE: FavoriteStore = {
  get: getModelFavorite,
  add: (config) => {
    addModelFavorite(config);
  },
  update: updateModelFavorite,
  remove: removeModelFavorite,
};

export function agentDeviceOfFavorite(
  providerId: string,
  homeDeviceId: string | null,
): AgentDeviceFavoriteSource | null {
  const source = parseAgentDeviceFavoriteSource(providerId);
  if (!source || source.deviceId === homeDeviceId || isProviderShareAgentDeviceId(source.deviceId))
    return null;
  return source;
}

function homeProjection(item: ModelFavoriteItem, homeDeviceId: string | null): ModelFavoriteItem {
  if (!homeDeviceId) return item;
  const source = parseAgentDeviceFavoriteSource(item.providerId);
  return source && source.deviceId === homeDeviceId
    ? { ...item, providerId: source.providerId }
    : item;
}

export function useAgentDeviceFavorites(args: {
  deviceId: string | undefined;
  homeDeviceId: string | null;
  home: { items: readonly ModelFavoriteItem[]; store: FavoriteStore };
}): { items: readonly ModelFavoriteItem[]; store: FavoriteStore } {
  const { deviceId, homeDeviceId, home } = args;
  const target =
    deviceId && deviceId !== homeDeviceId && !isProviderShareAgentDeviceId(deviceId)
      ? deviceId
      : null;
  const items = useMemo(() => {
    if (!target)
      return homeDeviceId
        ? home.items.map((item) => homeProjection(item, homeDeviceId))
        : home.items;
    return home.items.flatMap((item) => {
      const source = parseAgentDeviceFavoriteSource(item.providerId);
      return source && source.deviceId === target
        ? [{ ...item, providerId: source.providerId }]
        : [];
    });
  }, [home.items, target, homeDeviceId]);
  const store = useMemo<FavoriteStore>(() => {
    if (!target) {
      return {
        get: (uid) => {
          const item = home.store.get(uid);
          return item ? homeProjection(item, homeDeviceId) : undefined;
        },
        add: (config) => home.store.add(config),
        update: (uid, patch) => home.store.update(uid, patch),
        remove: (uid) => home.store.remove(uid),
      };
    }
    const owned = (uid: string): ModelFavoriteItem | undefined => {
      const item = home.store.get(uid);
      const source = item ? parseAgentDeviceFavoriteSource(item.providerId) : null;
      return item && source?.deviceId === target
        ? { ...item, providerId: source.providerId }
        : undefined;
    };
    const expectOwned = (uid: string) => {
      if (!owned(uid)) throw new Error('Agent device favorite unavailable');
    };
    return {
      get: owned,
      add: (config) =>
        home.store.add({
          ...config,
          providerId: agentDeviceFavoriteSource({
            deviceId: target,
            providerId: config.providerId,
          }),
        }),
      update: (uid, patch) => {
        expectOwned(uid);
        return home.store.update(uid, patch);
      },
      remove: (uid) => {
        expectOwned(uid);
        return home.store.remove(uid);
      },
    };
  }, [home.store, target, homeDeviceId]);
  return { items, store };
}
