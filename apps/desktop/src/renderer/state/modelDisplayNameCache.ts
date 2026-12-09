import {
  createModelNameCache,
  type ModelNameCacheKey,
  type ModelNameCacheStorage,
} from '@cindy/maker-shared/model-name-cache';

export const MODEL_DISPLAY_NAME_STORAGE_PREFIX = 'cindy:modelDisplayNames:v1:';

const browserStorage: ModelNameCacheStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};

const cache = createModelNameCache({
  storage: typeof window !== 'undefined' ? browserStorage : null,
  keyPrefix: MODEL_DISPLAY_NAME_STORAGE_PREFIX,
});

let activeOwnerId: string | null = null;

export function setModelDisplayNameCacheOwner(ownerId: string | null): void {
  const next = typeof ownerId === 'string' && ownerId.trim() ? ownerId.trim() : null;
  if (next === activeOwnerId) return;
  const previous = activeOwnerId;
  activeOwnerId = next;
  cache.setScope(next);
  if (previous) void cache.clearScope(previous);
}

export function getModelDisplayNameCacheGeneration(): number {
  return cache.getGeneration();
}

export function readCachedModelDisplayName(key: ModelNameCacheKey): string | undefined {
  return cache.get(key);
}

export function recordModelDisplayName(key: ModelNameCacheKey, name: string, generation: number): void {
  cache.record(key, name, generation);
}

export function flushModelDisplayNameCache(): Promise<void> {
  return cache.flush();
}
