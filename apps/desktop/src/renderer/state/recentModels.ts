import { useSyncExternalStore } from 'react';

import {
  modelConfigCopyIdentity,
  normalizeModelConfigCopy,
  type ModelConfigCopy,
} from './modelConfigCopy';
import { createStorageReconciler } from './storageOpReplay';

const STORAGE_KEY = 'xdt:recentModels:v1';

export const RECENT_MODELS_KEEP = 20;

export interface RecentModelItem extends ModelConfigCopy {
  usedAt: number;
}

interface RecentModelsState {
  items: RecentModelItem[];
}

let activeDataOwnerId: string | null = null;

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

function emptyState(): RecentModelsState {
  return { items: [] };
}

function normalizeItem(raw: {
  providerId?: unknown;
  modelId?: unknown;
  agent?: unknown;
  effort?: unknown;
  fast?: unknown;
  usedAt?: unknown;
}): RecentModelItem | null {
  const config = normalizeModelConfigCopy(raw);
  if (!config) return null;
  if (typeof raw.usedAt !== 'number' || !Number.isFinite(raw.usedAt) || raw.usedAt <= 0) {
    return null;
  }
  return { ...config, usedAt: raw.usedAt };
}

function sanitize(raw: unknown): RecentModelsState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const rawItems = Array.isArray((raw as { items?: unknown }).items)
    ? ((raw as { items: unknown[] }).items)
    : [];
  const byKey = new Map<string, RecentModelItem>();
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = normalizeItem(entry as Record<string, unknown>);
    if (!item) continue;
    const key = modelConfigCopyIdentity(item);
    const existing = byKey.get(key);
    if (!existing || item.usedAt > existing.usedAt) byKey.set(key, item);
  }
  return {
    items: [...byKey.values()].sort((a, b) => b.usedAt - a.usedAt).slice(0, RECENT_MODELS_KEEP),
  };
}

let cache: RecentModelsState | null = null;

function loadFromKey(key: string): RecentModelsState {
  if (typeof window === 'undefined') return emptyState();
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? sanitize(JSON.parse(raw)) : emptyState();
  } catch {
    return emptyState();
  }
}

function loadFromStorage(): RecentModelsState {
  return loadFromKey(storageKey());
}

function load(): RecentModelsState {
  if (!cache) cache = loadFromStorage();
  return cache;
}

function freshState(): RecentModelsState {
  if (typeof window === 'undefined') return load();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey());
  } catch {
    return load();
  }
  if (raw === null) return load();
  try {
    return sanitize(JSON.parse(raw));
  } catch {
    return load();
  }
}

function sameState(a: RecentModelsState, b: RecentModelsState): boolean {
  return (
    a.items.length === b.items.length &&
    a.items.every((item, i) => {
      const other = b.items[i];
      return (
        other !== undefined &&
        modelConfigCopyIdentity(item) === modelConfigCopyIdentity(other) &&
        item.usedAt === other.usedAt
      );
    })
  );
}

type RecentModelsOp = RecentModelItem;

function applyOp(state: RecentModelsState, op: RecentModelsOp): RecentModelsState {
  const item = normalizeItem(op);
  if (!item) return state;
  const key = modelConfigCopyIdentity(item);
  const existing = state.items.find((entry) => modelConfigCopyIdentity(entry) === key);
  const usedAt = existing ? Math.max(existing.usedAt, item.usedAt) : item.usedAt;
  const rest = state.items.filter((entry) => modelConfigCopyIdentity(entry) !== key);
  const next: RecentModelsState = {
    items: [{ ...item, usedAt }, ...rest]
      .sort((a, b) => b.usedAt - a.usedAt)
      .slice(0, RECENT_MODELS_KEEP),
  };
  return sameState(state, next) ? state : next;
}

function compactRecentOps(
  log: readonly RecentModelsOp[],
  op: RecentModelsOp,
): readonly RecentModelsOp[] {
  const key = modelConfigCopyIdentity(op);
  const existing = log.find((entry) => modelConfigCopyIdentity(entry) === key);
  if (existing && existing.usedAt > op.usedAt) return log;
  return [...log.filter((entry) => modelConfigCopyIdentity(entry) !== key), op];
}

const reconciler = createStorageReconciler<RecentModelsState, RecentModelsOp>({
  read: (key) => (key === storageKey() ? freshState() : loadFromKey(key)),
  apply: applyOp,
  persist: (key, state) => persistTo(key, state),
  adopt: (key, state) => {
    if (key !== storageKey()) return;
    if (sameState(cache ?? emptyState(), state)) return;
    cache = state;
    emit();
  },
  compact: compactRecentOps,
});

function mergeState(base: RecentModelsState, extra: RecentModelsState | null): RecentModelsState {
  if (!extra || extra.items.length === 0) return base;
  const byKey = new Map(base.items.map((item) => [modelConfigCopyIdentity(item), item]));
  let changed = false;
  for (const item of extra.items) {
    const key = modelConfigCopyIdentity(item);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      changed = true;
      continue;
    }
    if (item.usedAt > existing.usedAt) {
      byKey.set(key, item);
      changed = true;
    }
  }
  if (!changed) return base;
  return {
    items: [...byKey.values()].sort((a, b) => b.usedAt - a.usedAt).slice(0, RECENT_MODELS_KEEP),
  };
}

function commitOp(op: RecentModelsOp): void {
  const base = mergeState(freshState(), cache);
  const next = applyOp(base, op);
  if (next !== base) persist(next);
  const key = storageKey();
  reconciler.record(key, op);
  reconciler.schedule(key);
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function persistTo(key: string, next: RecentModelsState): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
    }
  }
  if (key !== storageKey()) return;
  cache = next;
  emit();
}

function persist(next: RecentModelsState): void {
  persistTo(storageKey(), next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getItemsSnapshot(): readonly RecentModelItem[] {
  return load().items;
}

let removeStorageListener: (() => void) | null = null;

function bindStorageListener(): void {
  if (removeStorageListener) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const boundWindow: Window = window;
  const refreshActive = (): void => {
    const next = loadFromStorage();
    if (sameState(cache ?? emptyState(), next)) return;
    cache = next;
    emit();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === null) {
      refreshActive();
      for (const key of reconciler.loggedKeys()) reconciler.schedule(key);
      return;
    }
    if (event.key === storageKey()) {
      refreshActive();
      reconciler.schedule(event.key);
      return;
    }
    if (reconciler.hasOps(event.key)) reconciler.schedule(event.key);
  };
  boundWindow.addEventListener('storage', onStorage);
  removeStorageListener = () => {
    if (typeof boundWindow.removeEventListener === 'function') {
      boundWindow.removeEventListener('storage', onStorage);
    }
  };
}

bindStorageListener();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
    removeStorageListener = null;
  });
}

export function listRecentModels(): readonly RecentModelItem[] {
  return getItemsSnapshot();
}

export function recordRecentModel(config: ModelConfigCopy, now: number = Date.now()): void {
  const item = normalizeItem({ ...config, usedAt: now });
  if (!item) return;
  commitOp(item);
}

export function subscribeRecentModels(listener: () => void): () => void {
  return subscribe(listener);
}

export function useRecentModels(): readonly RecentModelItem[] {
  return useSyncExternalStore(subscribe, getItemsSnapshot, getItemsSnapshot);
}

export function setRecentModelsOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  cache = null;
  emit();
}

export function getRecentModelsOwner(): string | null {
  return activeDataOwnerId;
}

export function accessHostRecentModels(ownerId: string | null): readonly ModelConfigCopy[] {
  if (activeDataOwnerId !== ownerId) throw new Error('Recent models owner not ready');
  return freshState().items.map(({ usedAt: _usedAt, ...config }) => config);
}

export function __resetForTest(): void {
  const keyBeforeReset = storageKey();
  cache = null;
  listeners.clear();
  reconciler.__resetForTest();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(keyBeforeReset);
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
    }
  }
  activeDataOwnerId = null;
  removeStorageListener?.();
  removeStorageListener = null;
  bindStorageListener();
}

export const __STORAGE_KEY = STORAGE_KEY;
