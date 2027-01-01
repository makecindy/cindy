import { createContext, useCallback, useSyncExternalStore } from 'react';
import { sharedTaskHostPeer, type SharedTaskOwnedItem } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { getCurrentAuthDeviceId, subscribeCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';

export const OwnedSharedTasksContext = createContext<readonly SharedTaskOwnedItem[]>([]);

export interface OwnedSharedTasksSnapshot {
  owner: DataOwnerGeneration;
  tasks: readonly SharedTaskOwnedItem[];
}

let confirmed: OwnedSharedTasksSnapshot | null = null;
const listeners = new Set<() => void>();

export function publishOwnedSharedTasks(snapshot: OwnedSharedTasksSnapshot | null): void {
  if (confirmed === snapshot) return;
  confirmed = snapshot;
  for (const listener of [...listeners]) listener();
}

export function getOwnedShareHost(peer: string, sessionId: string): string | undefined {
  const selfDeviceId = getCurrentAuthDeviceId();
  if (!confirmed || !selfDeviceId || !isDataOwnerGenerationCurrent(confirmed.owner)) return undefined;
  const { dataOwnerId } = getDataOwnerGeneration();
  return confirmed.tasks.find((task) => task.local === (task.hostDeviceId === selfDeviceId)
    && task.sessionId === sessionId
    && task.ownerAccountId === dataOwnerId
    && sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId) === peer)?.hostDeviceId;
}

export function isSharedTaskHostedHere(peer: string, sessionId: string): boolean {
  const host = getOwnedShareHost(peer, sessionId);
  return !!host && host === getCurrentAuthDeviceId();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const offOwner = subscribeDataOwnerGeneration(listener);
  const offDevice = subscribeCurrentAuthDeviceId(listener);
  return () => {
    listeners.delete(listener);
    offOwner();
    offDevice();
  };
}

export function useOwnedShareHost(peer: string | null, sessionId: string | null): string | undefined {
  const getSnapshot = useCallback(
    () => peer && sessionId ? getOwnedShareHost(peer, sessionId) : undefined,
    [peer, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
