import { useSyncExternalStore } from 'react';

function subscribe(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function useWorktreeStorageVisibility(): boolean {
  return useSyncExternalStore(subscribe, () => document.visibilityState !== 'hidden', () => false);
}
