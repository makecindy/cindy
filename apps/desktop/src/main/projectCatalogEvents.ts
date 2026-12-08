import type { DbClient } from './localDb/client/DbClient.js';

type RelocationListener = (client: DbClient, path: string, sessions: string[]) => void;
const relocationListeners = new Set<RelocationListener>();

export function onLocalProjectRelocated(listener: RelocationListener): () => void {
  relocationListeners.add(listener);
  return () => { relocationListeners.delete(listener); };
}

export function emitLocalProjectRelocated(client: DbClient, path: string, sessions: string[]): void {
  for (const listener of relocationListeners) listener(client, path, sessions);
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
