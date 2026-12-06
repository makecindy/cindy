/**
 * Zero-dependency read-only external store for the authenticated owner's remote companions.
 *
 * Kept separate from `useRemoteBots.ts` (which imports `AuthContext` -> `newMakerDraft`) so
 * lightweight dialogs like `CreateWorkerPopover` can read online remote companions without
 * pulling auth/draft initialization into their module graph.
 */
import { useSyncExternalStore } from 'react';
import type { RemoteBot } from './remoteBotRoster';

const EMPTY: readonly RemoteBot[] = [];

let currentSnapshot: readonly RemoteBot[] = EMPTY;
const listeners = new Set<() => void>();

export function setRemoteBotsSnapshot(next: readonly RemoteBot[]): void {
  if (currentSnapshot === next) return;
  currentSnapshot = next;
  listeners.forEach((listener) => listener());
}

export function getRemoteBotsSnapshot(): readonly RemoteBot[] {
  return currentSnapshot;
}

export function subscribeRemoteBotsSnapshot(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRemoteBotsSnapshot(): readonly RemoteBot[] {
  return useSyncExternalStore(
    subscribeRemoteBotsSnapshot,
    getRemoteBotsSnapshot,
    getRemoteBotsSnapshot,
  );
}
