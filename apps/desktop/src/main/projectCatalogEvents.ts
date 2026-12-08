import type { DbClient } from './localDb/client/DbClient.js';

type RelocationListener = (client: DbClient, path: string, sessions: string[]) => void;
let relocationListener: RelocationListener | undefined;

export function setProjectRelocationListener(listener: RelocationListener): void {
  relocationListener = listener;
}

export function emitLocalProjectRelocated(client: DbClient, path: string, sessions: string[]): void {
  relocationListener?.(client, path, sessions);
}

type Listener = () => void;

const listeners = new Set<Listener>();

export function onProjectCatalogChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitProjectCatalogChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}
