import { useSyncExternalStore } from 'react';
import {
  isModelGroupFavoriteProviderId,
  MODEL_GROUP_FAVORITE_PROVIDER_ID,
  MODEL_GROUP_FAVORITE_WIRE_AGENT,
} from '@cindy/device-link';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  addModelFavorite,
  listModelFavorites,
  readDurableModelFavorites,
  removeModelFavorite,
  subscribeModelFavorites,
} from '@/state/modelFavorites';

const LEGACY_STORAGE_KEY = 'cindy:modelGroupFavorites:v1';
const MAX_FAVORITES = 64;

const listeners = new Set<() => void>();
let cache: { sig: string; ids: readonly string[] } | null = null;

function legacyStorageKey(): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  return owner ? `${LEGACY_STORAGE_KEY}:${encodeURIComponent(owner)}` : LEGACY_STORAGE_KEY;
}

function readLegacy(key: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

function readSynced(): readonly string[] {
  try {
    return [...new Set(listModelFavorites()
      .filter((item) => isModelGroupFavoriteProviderId(item.providerId) && item.modelId.length > 0)
      .map((item) => item.modelId))];
  } catch {
    return [];
  }
}

function addSynced(id: string): void {
  addModelFavorite({ providerId: MODEL_GROUP_FAVORITE_PROVIDER_ID, modelId: id, agent: MODEL_GROUP_FAVORITE_WIRE_AGENT });
}

let migrating = false;

function migrateLegacy(): void {
  if (migrating) return;
  migrating = true;
  try {
    migrateLegacyOnce();
  } finally {
    migrating = false;
  }
}

function migrateLegacyOnce(): void {
  const key = legacyStorageKey();
  let rawLegacy: string | null = null;
  try {
    rawLegacy = localStorage.getItem(key);
  } catch {
    return;
  }
  if (rawLegacy === null) return;
  const legacy = readLegacy(key);
  try {
    if (legacy.length > 0) {
      const synced = new Set(readSynced());
      for (const id of legacy) if (!synced.has(id)) addSynced(id);
      const durable = readDurableModelFavorites();
      if (!durable) return;
      const durableIds = new Set(
        durable.filter((item) => isModelGroupFavoriteProviderId(item.providerId)).map((item) => item.modelId),
      );
      if (legacy.some((id) => !durableIds.has(id))) return;
    }
    localStorage.removeItem(key);
  } catch {
  }
}

function snapshot(): readonly string[] {
  const ids = [...new Set([...readSynced(), ...readLegacy(legacyStorageKey())])].slice(0, MAX_FAVORITES);
  const sig = ids.join('\u0000');
  if (!cache || cache.sig !== sig) cache = { sig, ids };
  return cache.ids;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onSyncedChange = () => {
    migrateLegacy();
    listener();
  };
  const unsubscribeSynced = subscribeModelFavorites(onSyncedChange);
  migrateLegacy();
  return () => {
    listeners.delete(listener);
    unsubscribeSynced();
  };
}

export function toggleModelGroupFavorite(id: string): void {
  migrateLegacy();
  const current = snapshot();
  const removing = current.includes(id);
  if (!removing && current.length >= MAX_FAVORITES) return;
  try {
    if (removing) {
      for (const item of listModelFavorites()) {
        if (isModelGroupFavoriteProviderId(item.providerId) && item.modelId === id) removeModelFavorite(item.uid);
      }
    } else {
      addSynced(id);
    }
  } catch {
  }
  emit();
}

export function useModelGroupFavorites(): readonly string[] {
  return useSyncExternalStore(subscribe, snapshot, () => []);
}
