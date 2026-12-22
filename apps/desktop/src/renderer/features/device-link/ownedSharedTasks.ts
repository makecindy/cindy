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

export function isSharedTaskHostedHere(peer: string, sessionId: string): boolean {
  const selfDeviceId = getCurrentAuthDeviceId();
  if (!confirmed || !selfDeviceId || !isDataOwnerGenerationCurrent(confirmed.owner)) return false;
  const { dataOwnerId } = getDataOwnerGeneration();
  return confirmed.tasks.some((task) => task.local
    && task.sessionId === sessionId
    && task.ownerAccountId === dataOwnerId
    && task.hostDeviceId === selfDeviceId
    && sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId) === peer);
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

export function useSharedTaskHostedHere(peer: string | null, sessionId: string | null): boolean {
  const getSnapshot = useCallback(
    () => !!peer && !!sessionId && isSharedTaskHostedHere(peer, sessionId),
    [peer, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
