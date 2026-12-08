import { useSyncExternalStore } from 'react';

import type { TabKindId, TabKindMenuMeta, TabKindPlugin } from './types';

const REGISTRY = new Map<TabKindId, TabKindPlugin>();

let registryVersion = 0;
const registryListeners = new Set<() => void>();

function notifyRegistryChanged(): void {
  registryVersion += 1;
  for (const listener of [...registryListeners]) listener();
}

function subscribeTabKindRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

function getTabKindRegistryVersion(): number {
  return registryVersion;
}

export function useTabKindRegistryVersion(): number {
  return useSyncExternalStore(subscribeTabKindRegistry, getTabKindRegistryVersion);
}

const HMR_REGISTERED_KEY = '__tabKindRegistered';

type HotContextLike = { data?: Record<string, unknown> };

export function registerTabKind(plugin: TabKindPlugin, hot?: HotContextLike | null): void {
  const isHmrReRegistration = hot?.data?.[HMR_REGISTERED_KEY] === plugin.kind;
  if (REGISTRY.has(plugin.kind) && !isHmrReRegistration) {
    throw new Error(`[TabKindRegistry] kind '${plugin.kind}' already registered`);
  }
  REGISTRY.set(plugin.kind, plugin);
  if (hot?.data) {
    hot.data[HMR_REGISTERED_KEY] = plugin.kind;
  }
  notifyRegistryChanged();
}

export function unregisterTabKind(kind: TabKindId): void {
  if (REGISTRY.delete(kind)) notifyRegistryChanged();
}

export function getTabKind(kind: TabKindId): TabKindPlugin | null {
  return REGISTRY.get(kind) ?? null;
}

export function isTabKindDetachable(kind: TabKindId): boolean {
  if (kind === 'bot-glance') return false;
  return getTabKind(kind)?.menu.detachable !== false;
}

export function hydrateTabState(plugin: TabKindPlugin | null, raw: unknown): unknown {
  if (!plugin) return raw;
  if (plugin.hydrateState) return plugin.hydrateState(raw);
  if (raw == null) return plugin.defaultState();
  return raw;
}

export function listTabKindMenuMetas(): TabKindMenuMeta[] {
  return Array.from(REGISTRY.values())
    .map((p) => p.menu)
    .filter((menu) => !menu.hiddenFromMenu)
    .sort((a, b) => a.order - b.order);
}

export function _resetTabKindRegistry(): void {
  REGISTRY.clear();
  notifyRegistryChanged();
}
