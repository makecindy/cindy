import { useSyncExternalStore } from 'react';

import { isPluginEngineEffort, type PluginEngineEffort } from '../../shared/pluginEngines';

import { isSelectableVendor, type SelectableVendor } from '@/lib/agentVendors';

import { MODEL_PRESET_SLOT_ID } from './providerModelMemory';
import { createStorageReconciler } from './storageOpReplay';

const STORAGE_KEY = 'xdt:modelEnginePrefs:v1';

export type ModelEngine = SelectableVendor;

export interface ModelEngineOverride {
  agent: ModelEngine;
}

interface PluginPreference {
  pluginKey: string;
  effort?: PluginEngineEffort;
}

type EnginePreference = ModelEngineOverride | PluginPreference;
type EnginePrefsMap = Record<string, EnginePreference>;

function sameChoice(a: EnginePreference | undefined, b: EnginePreference): boolean {
  return !!a && ('agent' in b
    ? 'agent' in a && a.agent === b.agent
    : 'pluginKey' in a && a.pluginKey === b.pluginKey && a.effort === b.effort);
}

let activeDataOwnerId: string | null = null;

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

function keyOf(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

function isUsableProviderId(providerId: unknown): providerId is string {
  return (
    typeof providerId === 'string'
    && providerId.length > 0
    && providerId !== MODEL_PRESET_SLOT_ID
  );
}

function sanitize(raw: unknown): EnginePrefsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: EnginePrefsMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object') continue;
    if ('pluginKey' in v && typeof v.pluginKey === 'string' && v.pluginKey.trim()) {
      out[k] = { pluginKey: v.pluginKey, ...('effort' in v && isPluginEngineEffort(v.effort) ? { effort: v.effort } : {}) };
      continue;
    }
    const agent = (v as { agent?: unknown }).agent;
    if (!isSelectableVendor(agent)) continue;
    out[k] = { agent };
  }
  return out;
}

let cache: EnginePrefsMap | null = null;

function loadFromKey(key: string): EnginePrefsMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? sanitize(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function loadFromStorage(): EnginePrefsMap {
  return loadFromKey(storageKey());
}

function load(): EnginePrefsMap {
  if (!cache) cache = loadFromStorage();
  return cache;
}

function freshMap(): EnginePrefsMap {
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

function sameMap(a: EnginePrefsMap, b: EnginePrefsMap): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && bKeys.every((k) => sameChoice(a[k], b[k]!));
}

type EnginePrefsOp =
  | { kind: 'set'; key: string; choice: EnginePreference }
  | { kind: 'clear'; key: string };

function applyOp(map: EnginePrefsMap, op: EnginePrefsOp): EnginePrefsMap {
  if (op.kind === 'set') {
    if (sameChoice(map[op.key], op.choice)) return map;
    return { ...map, [op.key]: op.choice };
  }
  if (!(op.key in map)) return map;
  const next = { ...map };
  delete next[op.key];
  return next;
}

function compactEnginePrefsOps(
  log: readonly EnginePrefsOp[],
  op: EnginePrefsOp,
): readonly EnginePrefsOp[] {
  return [...log.filter((entry) => entry.key !== op.key), op];
}

const reconciler = createStorageReconciler<EnginePrefsMap, EnginePrefsOp>({
  read: (key) => (key === storageKey() ? freshMap() : loadFromKey(key)),
  apply: applyOp,
  persist: (key, state) => persistTo(key, state),
  adopt: (key, state) => {
    if (key !== storageKey()) return;
    if (sameMap(cache ?? {}, state)) return;
    cache = state;
    emit();
  },
  compact: compactEnginePrefsOps,
  tombstone: (op) => op.kind === 'clear',
});

function commitOp(op: EnginePrefsOp): void {
  const base = freshMap();
  const next = applyOp(base, op);
  if (next !== base) persist(next);
  const key = storageKey();
  reconciler.record(key, op);
  reconciler.schedule(key);
}

let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

function persistTo(key: string, next: EnginePrefsMap): void {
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

function persist(next: EnginePrefsMap): void {
  persistTo(storageKey(), next);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getVersion(): number {
  return version;
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const refreshActive = (): void => {
    const next = loadFromStorage();
    if (sameMap(cache ?? {}, next)) return;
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
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export function getModelEngineOverride(
  providerId: string,
  modelId: string,
): ModelEngine | undefined {
  if (!isUsableProviderId(providerId) || !modelId) return undefined;
  const choice = load()[keyOf(providerId, modelId)];
  return choice && 'agent' in choice ? choice.agent : undefined;
}

export function getModelPluginPreference(providerId: string, modelId: string): PluginPreference | undefined {
  if (!isUsableProviderId(providerId) || !modelId) return undefined;
  const choice = load()[keyOf(providerId, modelId)];
  return choice && 'pluginKey' in choice ? choice : undefined;
}

export function setModelPluginPreference(providerId: string, modelId: string, pluginKey: string, effort: PluginEngineEffort | null): void {
  if (!isUsableProviderId(providerId) || !modelId || !pluginKey.trim()) return;
  commitOp({ kind: 'set', key: keyOf(providerId, modelId), choice: { pluginKey, ...(effort ? { effort } : {}) } });
}

export function setModelEngineOverride(
  providerId: string,
  modelId: string,
  agent: ModelEngine,
): void {
  if (!isUsableProviderId(providerId) || !modelId || !isSelectableVendor(agent)) return;
  commitOp({ kind: 'set', key: keyOf(providerId, modelId), choice: { agent } });
}

export function clearModelEngineOverride(providerId: string, modelId: string): void {
  if (!isUsableProviderId(providerId) || !modelId) return;
  commitOp({ kind: 'clear', key: keyOf(providerId, modelId) });
}

export function editModelEngineOverrides(
  providerId: string,
  changes: readonly { modelId: string; agent?: ModelEngine }[],
): boolean {
  if (!isUsableProviderId(providerId) || changes.some((c) => !c.modelId ||
    (c.agent !== undefined && !isSelectableVendor(c.agent)))) return false;
  const ops: EnginePrefsOp[] = changes.map((change) => change.agent === undefined
    ? { kind: 'clear', key: keyOf(providerId, change.modelId) }
    : { kind: 'set', key: keyOf(providerId, change.modelId), choice: { agent: change.agent } });
  const next = ops.reduce(applyOp, freshMap());
  const key = storageKey();
  try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { return false; }
  cache = next;
  for (const op of ops) reconciler.record(key, op);
  reconciler.schedule(key);
  emit();
  return true;
}

export function hasModelEngineOverride(providerId: string, modelId: string): boolean {
  return isUsableProviderId(providerId) && !!modelId && !!load()[keyOf(providerId, modelId)];
}

export function listModelEngineOverrides(): Record<string, ModelEngine> {
  return Object.fromEntries(Object.entries(load()).flatMap(([key, value]) => 'agent' in value ? [[key, value.agent]] : []));
}

export function hasAnyModelEngineOverride(): boolean {
  return Object.keys(load()).length > 0;
}

export function subscribeModelEnginePrefs(listener: () => void): () => void {
  return subscribe(listener);
}

export function useModelEnginePrefsVersion(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribe : subscribeNowhere, enabled ? getVersion : noVersion, enabled ? getVersion : noVersion);
}
const subscribeNowhere = (): (() => void) => () => undefined;
const noVersion = (): number => 0;

export function setModelEnginePrefsOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  cache = null;
  emit();
}

export function __resetForTest(): void {
  const keyBeforeReset = storageKey();
  cache = null;
  version = 0;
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
}

export const __STORAGE_KEY = STORAGE_KEY;

export function getModelEnginePrefsOwner(): string | null { return activeDataOwnerId; }
