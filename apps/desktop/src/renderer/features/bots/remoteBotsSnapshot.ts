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

export function useRemoteBotValue<T extends string | number>(
  deviceId: string | null | undefined, botId: string, select: (bot: RemoteBot) => T | undefined,
): T | undefined {
  const read = () => {
    const bot = deviceId ? getRemoteBotsSnapshot().find((row) => row.deviceId === deviceId && row.id === botId) : undefined;
    return bot && select(bot);
  };
  return useSyncExternalStore(subscribeRemoteBotsSnapshot, read, read);
}

export const useRemoteTopicUnreadCount = (deviceId: string | null | undefined, botId: string) =>
  useRemoteBotValue(deviceId, botId, (bot) => bot.topicUnreadCount);
