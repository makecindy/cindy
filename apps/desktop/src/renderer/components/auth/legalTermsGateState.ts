import { useSyncExternalStore } from 'react';

let blocking = false;
const listeners = new Set<() => void>();

export function setLegalTermsGateBlocking(next: boolean): void {
  if (blocking === next) return;
  blocking = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLegalTermsGateBlocking(): boolean {
  return useSyncExternalStore(subscribe, () => blocking, () => false);
}
