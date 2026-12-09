import { useSyncExternalStore } from 'react';
import type { SearchResultTaskMenuActions } from './searchResultTaskMenuModel';

let actions: SearchResultTaskMenuActions | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return actions;
}

export function registerSessionMenuActions(next: SearchResultTaskMenuActions) {
  actions = next;
  listeners.forEach((listener) => listener());
  return () => {
    if (actions !== next) return;
    actions = null;
    listeners.forEach((listener) => listener());
  };
}

export function useRegisteredSessionMenuActions() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
