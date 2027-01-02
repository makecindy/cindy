import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export interface OwnerScopedCacheEntry<V> {
  readonly value: V;
  readonly updatedAt: number;
}

export interface OwnerScopedLruCache<K, V> {
  get(key: K, owner?: DataOwnerGeneration, apiToken?: object): V | undefined;
  getEntry(key: K, owner?: DataOwnerGeneration, apiToken?: object): OwnerScopedCacheEntry<V> | undefined;
  set(key: K, value: V, owner?: DataOwnerGeneration, nowMs?: number, apiToken?: object): boolean;
  delete(key: K, owner?: DataOwnerGeneration, apiToken?: object): boolean;
  deleteWhere(
    predicate: (key: K, entry: OwnerScopedCacheEntry<V>) => boolean,
    owner?: DataOwnerGeneration,
    apiToken?: object,
  ): void;
  clear(owner?: DataOwnerGeneration, apiToken?: object): void;
  isEmpty(owner?: DataOwnerGeneration, apiToken?: object): boolean;
}

const FALLBACK_API_TOKEN = {};

function currentApiToken(explicit?: object): object {
  if (explicit) return explicit;
  if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI === 'object') {
    return window.electronAPI as unknown as object;
  }
  return FALLBACK_API_TOKEN;
}

export function createOwnerScopedLruCache<K, V>(maxEntries = 128): OwnerScopedLruCache<K, V> {
  const scopes = new WeakMap<DataOwnerGeneration, WeakMap<object, Map<K, OwnerScopedCacheEntry<V>>>>();

  function scopeOf(owner: DataOwnerGeneration, apiToken?: object): Map<K, OwnerScopedCacheEntry<V>> | undefined {
    return scopes.get(owner)?.get(currentApiToken(apiToken));
  }

  function ensureScope(owner: DataOwnerGeneration, apiToken?: object): Map<K, OwnerScopedCacheEntry<V>> {
    let byApi = scopes.get(owner);
    if (!byApi) {
      byApi = new WeakMap();
      scopes.set(owner, byApi);
    }
    const token = currentApiToken(apiToken);
    let map = byApi.get(token);
    if (!map) {
      map = new Map<K, OwnerScopedCacheEntry<V>>();
      byApi.set(token, map);
    }
    return map;
  }

  return {
    get(key, owner = getDataOwnerGeneration(), apiToken) {
      const map = scopeOf(owner, apiToken);
      const entry = map?.get(key);
      if (!entry || !map) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    getEntry(key, owner = getDataOwnerGeneration(), apiToken) {
      const map = scopeOf(owner, apiToken);
      const entry = map?.get(key);
      if (!entry || !map) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    set(key, value, owner = getDataOwnerGeneration(), nowMs = Date.now(), apiToken) {
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      const map = ensureScope(owner, apiToken);
      map.delete(key);
      map.set(key, { value, updatedAt: nowMs });
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      return true;
    },
    delete(key, owner = getDataOwnerGeneration(), apiToken) {
      return scopeOf(owner, apiToken)?.delete(key) ?? false;
    },
    deleteWhere(predicate, owner = getDataOwnerGeneration(), apiToken) {
      const map = scopeOf(owner, apiToken);
      if (!map) return;
      for (const [key, entry] of [...map.entries()]) {
        if (predicate(key, entry)) map.delete(key);
      }
    },
    clear(owner = getDataOwnerGeneration(), apiToken) {
      scopeOf(owner, apiToken)?.clear();
    },
    isEmpty(owner = getDataOwnerGeneration(), apiToken) {
      return !scopeOf(owner, apiToken)?.size;
    },
  };
}
