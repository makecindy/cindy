import { useCallback, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getRemoteResourcePeerEpoch, subscribeRemoteResourcePeerEvents } from '@/features/device-link/remoteResourceCollectionCooldown';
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

export const topicReadSupport = new Map<string, { connection: number; botIds: ReadonlySet<string> }>();

export function supportsTopicReads(deviceId: string, botId: string): boolean {
  const support = topicReadSupport.get(deviceId);
  return support?.connection === getRemoteResourcePeerEpoch(deviceId) && support.botIds.has(botId);
}

export function useRemoteTopicReadsSupported(deviceId: string | null | undefined, botId: string): boolean {
  const read = () => !!deviceId && supportsTopicReads(deviceId, botId);
  return useSyncExternalStore(subscribeRemoteBotsSnapshot, read, read);
}

export function useRemotePeerConnection(deviceId: string | null | undefined): number {
  const subscribe = useCallback((changed: () => void) => deviceId
    ? subscribeRemoteResourcePeerEvents(window.electronAPI.deviceLink, { onStatus: changed, onPeerReopen: changed })
    : () => {}, [deviceId]);
  const read = () => deviceId ? getRemoteResourcePeerEpoch(deviceId) : 0;
  return useSyncExternalStore(subscribe, read, read);
}
