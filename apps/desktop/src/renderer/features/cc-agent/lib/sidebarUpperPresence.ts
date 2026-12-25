import { useSyncExternalStore } from 'react';

let mountedSidebarUpperCount = 0;
const mountedListeners = new Set<() => void>();

function emitMountedChange(): void {
  for (const listener of mountedListeners) listener();
}

function subscribeMounted(listener: () => void): () => void {
  mountedListeners.add(listener);
  return () => {
    mountedListeners.delete(listener);
  };
}

function getMounted(): boolean {
  return mountedSidebarUpperCount > 0;
}

export function reportSidebarUpperMounted(): () => void {
  mountedSidebarUpperCount += 1;
  emitMountedChange();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    mountedSidebarUpperCount = Math.max(0, mountedSidebarUpperCount - 1);
    emitMountedChange();
  };
}

export function useSidebarUpperMounted(): boolean {
  return useSyncExternalStore(subscribeMounted, getMounted, getMounted);
}
