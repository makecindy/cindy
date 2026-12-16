import { useSyncExternalStore } from 'react';

import type { CatalogModel, DiscoveredModelSource } from '@cindy/model-providers';
import {
  resolveModelGroupInfo,
  type ProviderModelPresentationPrefs,
} from '../../shared/providerModelPresentation';

const STORAGE_KEY = 'xdt:providerModelPresentationPrefs:v1';

type PresentationPrefsMap = Record<string, ProviderModelPresentationPrefs>;

let activeDataOwnerId: string | null = null;
let cache: PresentationPrefsMap | null = null;
let version = 0;
const listeners = new Set<() => void>();

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

function sanitizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeProviderPrefs(raw: unknown): ProviderModelPresentationPrefs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const out: ProviderModelPresentationPrefs = {};

  const groupOrder = sanitizeStringList(input.groupOrder);
  if (groupOrder) out.groupOrder = groupOrder;

  if (
    input.modelOrderByGroup &&
    typeof input.modelOrderByGroup === 'object' &&
    !Array.isArray(input.modelOrderByGroup)
  ) {
    const nextByGroup: Record<string, string[]> = {};
    for (const [groupKey, list] of Object.entries(
      input.modelOrderByGroup as Record<string, unknown>,
    )) {
      if (!groupKey) continue;
      const sanitized = sanitizeStringList(list);
      if (sanitized) nextByGroup[groupKey] = sanitized;
    }
    if (Object.keys(nextByGroup).length > 0) {
      out.modelOrderByGroup = nextByGroup;
    }
  }

  if (
    input.hiddenGroups &&
    typeof input.hiddenGroups === 'object' &&
    !Array.isArray(input.hiddenGroups)
  ) {
    const nextHidden: Record<string, true> = {};
    for (const [groupKey, flag] of Object.entries(input.hiddenGroups as Record<string, unknown>)) {
      if (groupKey && flag === true) {
        nextHidden[groupKey] = true;
      }
    }
    if (Object.keys(nextHidden).length > 0) {
      out.hiddenGroups = nextHidden;
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeMap(raw: unknown): PresentationPrefsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: PresentationPrefsMap = {};
  for (const [providerId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerId) continue;
    const sanitized = sanitizeProviderPrefs(entry);
    if (sanitized) out[providerId] = sanitized;
  }
  return out;
}

function loadFromStorage(): PresentationPrefsMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey());
    return raw ? sanitizeMap(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function load(): PresentationPrefsMap {
  if (!cache) cache = loadFromStorage();
  return cache;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

function save(next: PresentationPrefsMap): void {
  cache = next;
  if (typeof window !== 'undefined') {
    try {
      if (Object.keys(next).length === 0) {
        window.localStorage.removeItem(storageKey());
      } else {
        window.localStorage.setItem(storageKey(), JSON.stringify(next));
      }
    } catch {
    }
  }
  notify();
}

function updateProviderPrefs(
  providerId: string,
  updater: (current: ProviderModelPresentationPrefs) => ProviderModelPresentationPrefs,
): void {
  if (!providerId) return;
  const currentMap = load();
  const current = currentMap[providerId] ?? {};
  const updated = sanitizeProviderPrefs(updater(current));
  const nextMap = { ...currentMap };
  if (updated) {
    nextMap[providerId] = updated;
  } else {
    delete nextMap[providerId];
  }
  save(nextMap);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey()) return;
    cache = loadFromStorage();
    notify();
  });
}

export function setProviderModelPresentationPrefsOwner(ownerId: string | null): void {
  if (activeDataOwnerId === ownerId) return;
  activeDataOwnerId = ownerId;
  cache = null;
  notify();
}

export function getProviderModelPresentationPrefs(
  providerId: string,
): ProviderModelPresentationPrefs {
  return load()[providerId] ?? {};
}

export function setProviderGroupOrder(providerId: string, groupOrder: readonly string[]): void {
  updateProviderPrefs(providerId, (current) => ({
    ...current,
    groupOrder: [...groupOrder],
  }));
}

export function setProviderGroupModelOrder(
  providerId: string,
  groupKey: string,
  modelIds: readonly string[],
): void {
  if (!groupKey) return;
  updateProviderPrefs(providerId, (current) => ({
    ...current,
    modelOrderByGroup: {
      ...(current.modelOrderByGroup ?? {}),
      [groupKey]: [...modelIds],
    },
  }));
}

export function setProviderGroupHidden(
  providerId: string,
  groupKey: string,
  hidden: boolean,
): void {
  if (!groupKey) return;
  updateProviderPrefs(providerId, (current) => {
    const nextHidden = { ...(current.hiddenGroups ?? {}) };
    if (hidden) {
      nextHidden[groupKey] = true;
    } else {
      delete nextHidden[groupKey];
    }
    return {
      ...current,
      hiddenGroups: nextHidden,
    };
  });
}

export function resetProviderModelOrder(providerId: string): void {
  updateProviderPrefs(providerId, (current) => ({
    ...(current.hiddenGroups ? { hiddenGroups: current.hiddenGroups } : {}),
  }));
}

export function isProviderModelGroupHidden(
  providerId: string,
  model: Pick<CatalogModel, 'id'> & { discoveredSource?: DiscoveredModelSource },
): boolean {
  const hiddenGroups = load()[providerId]?.hiddenGroups;
  if (!hiddenGroups) return false;
  const info = resolveModelGroupInfo(model);
  return hiddenGroups[info.groupKey] === true;
}

export function subscribeProviderModelPresentationPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useProviderModelPresentationPrefsVersion(): number {
  return useSyncExternalStore(
    subscribeProviderModelPresentationPrefs,
    () => version,
    () => version,
  );
}

export function __resetForTest(): void {
  activeDataOwnerId = null;
  cache = null;
  notify();
}
