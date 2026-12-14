import { useSyncExternalStore } from 'react';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { GhostPickerModel } from '../../../shared/ghost';

const STORAGE_KEY = 'cindy:pluginModelFavorites:v1';
const MAX_FAVORITES = 64;

const listeners = new Set<() => void>();
let cache: { key: string; keys: readonly string[]; dirty?: boolean } | null = null;

function storageKey(): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  return owner ? `${STORAGE_KEY}:${encodeURIComponent(owner)}` : STORAGE_KEY;
}

export function pluginModelFavoriteKey(model: Pick<GhostPickerModel, 'pluginId' | 'id'>): string {
  return `${model.pluginId}\n${model.id}`;
}

function read(key: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.includes('\n')))]
      .slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

function snapshot(): readonly string[] {
  const key = storageKey();
  if (!cache || cache.key !== key) cache = { key, keys: read(key) };
  return cache.keys;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0 && !cache?.dirty) cache = null;
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey()) return;
    cache = null;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function togglePluginModelFavorite(model: Pick<GhostPickerModel, 'pluginId' | 'id'>): void {
  const key = storageKey();
  const itemKey = pluginModelFavoriteKey(model);
  const current = cache && cache.key === key && cache.dirty ? cache.keys : read(key);
  const next = current.includes(itemKey)
    ? current.filter((item) => item !== itemKey)
    : [...current, itemKey].slice(-MAX_FAVORITES);
  let dirty = false;
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    dirty = true;
  }
  cache = { key, keys: next, dirty };
  emit();
}

export function usePluginModelFavorites(): readonly string[] {
  return useSyncExternalStore(subscribe, snapshot, () => []);
}

export function useFavoritePluginModelCount(models: readonly GhostPickerModel[]): number {
  const favorites = usePluginModelFavorites();
  return models.filter((model) => favorites.includes(pluginModelFavoriteKey(model))).length;
}
