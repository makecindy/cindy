/**
 * Zero-dependency read-only external store for the authenticated owner's remote companions.
 *
 * Kept separate from `useRemoteBots.ts` (which imports `AuthContext` -> `newMakerDraft`) so
 * lightweight dialogs like `CreateWorkerPopover` can read online remote companions without
 * pulling auth/draft initialization into their module graph.
 */
import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { RemoteBot } from './remoteBotRoster';

const EMPTY: readonly RemoteBot[] = [];

let currentSnapshot: readonly RemoteBot[] = EMPTY;
let snapshotOwner = getDataOwnerGeneration().dataOwnerId;
const listeners = new Set<() => void>();

export function setRemoteBotsSnapshot(next: readonly RemoteBot[], owner = getDataOwnerGeneration().dataOwnerId): void {
  if (currentSnapshot === next && snapshotOwner === owner) return;
  snapshotOwner = owner;
  currentSnapshot = next;
  listeners.forEach((listener) => listener());
}

export function getRemoteBotsSnapshot(): readonly RemoteBot[] {
  return snapshotOwner === getDataOwnerGeneration().dataOwnerId ? currentSnapshot : EMPTY;
}

export function subscribeRemoteBotsSnapshot(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeOwner = subscribeDataOwnerGeneration(listener);
  return () => {
    unsubscribeOwner();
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
