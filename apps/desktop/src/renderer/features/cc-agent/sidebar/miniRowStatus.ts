import { t } from 'i18next';
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { CompanionCatState } from '../../../../shared/catMini';
import type { SidebarRightStatusKind } from './sidebarRightStatus';
const rows = new Map<string, Map<symbol, SidebarRightStatusKind>>();
const cats = new Map<string, Map<symbol, CompanionCatState>>();
const fallbackCats = new Map<string, Map<symbol, CompanionCatState>>();
const names = new Map<string, Map<symbol, string>>();
export function miniCompanions() {
  return [...names].map(([key, entries]) => ({
    key,
    name: entries.values().next().value ?? t('bots.title'),
  }));
}
const listeners = new Set<() => void>();
let revision = 0,
  scheduled = false;
function changed() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    revision++;
    for (const listener of listeners) listener();
  });
}
function usePublished<T>(map: Map<string, Map<symbol, T>>, key: string | null, value: T) {
  const token = useRef(Symbol());
  useLayoutEffect(() => {
    if (!key) return;
    const id = token.current;
    const entries = map.get(key) ?? new Map<symbol, T>();
    entries.set(id, value);
    map.set(key, entries);
    changed();
    return () => {
      entries.delete(id);
      if (!entries.size) map.delete(key);
      changed();
    };
  }, [map, key, value]);
}
export const miniKey = (id: string, device?: string | null) => JSON.stringify([device ?? null, id]);
export function useMiniRowStatus(
  id: string,
  device: string | undefined,
  status: SidebarRightStatusKind,
) {
  usePublished(rows, miniKey(id, device), status);
}
export function useMiniHeaderCat(
  id: string | null | undefined,
  device: string | null | undefined,
  state: CompanionCatState,
  name: string,
  fallback = false,
) {
  usePublished(names, id ? miniKey(id, device) : null, name);
  usePublished(fallback ? fallbackCats : cats, id ? miniKey(id, device) : null, state);
}
export function miniRowStatus(key: string) {
  return rows.get(key)?.values().next().value;
}
export function miniHeaderCat(key: string) {
  return cats.get(key)?.values().next().value ?? fallbackCats.get(key)?.values().next().value;
}
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
export function useMiniRowRevision() {
  return useSyncExternalStore(subscribe, () => revision);
}
