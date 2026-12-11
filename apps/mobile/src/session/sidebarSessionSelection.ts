import { useCallback, useSyncExternalStore } from 'react';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';

type SidebarSession = Pick<RemoteSession,
  'id' | 'source' | 'parentSessionId' | 'deviceLinkDeviceId' | 'canonicalDeviceId' | 'status' | 'userId'>;

function onDevice(session: SidebarSession, deviceId: string): boolean {
  return session.deviceLinkDeviceId === deviceId
    || (session.source !== 'plugin-page' && session.canonicalDeviceId === deviceId);
}

export function resolveSidebarSessionId(
  sessionId: string,
  deviceId: string,
  sessions: readonly SidebarSession[],
  visibleSessions: readonly SidebarSession[],
): string {
  if (!sessionId || !deviceId) return sessionId;
  const visited = new Set<string>();
  let id = sessionId;
  let owner: string | undefined;
  while (!visited.has(id)) {
    visited.add(id);
    const session = sessions.find(row => row.id === id && onDevice(row, deviceId));
    if (!session || session.status === 'deleted' || (owner !== undefined && session.userId !== owner)) return sessionId;
    owner = session.userId;
    if (visibleSessions.some(row => row.id === id && row.userId === owner && onDevice(row, deviceId))) return id;
    if (session.source !== 'side-chat' || !session.parentSessionId) return sessionId;
    id = session.parentSessionId;
  }
  return sessionId;
}

const noSubscription = () => () => {};

export function useSidebarSessionId(sessionId: string, deviceId: string, enabled: boolean): string {
  const read = useCallback(() => enabled
    ? resolveSidebarSessionId(sessionId, deviceId, remoteSessionStore.getSessions(), remoteSessionStore.getVisibleSessions())
    : sessionId, [deviceId, enabled, sessionId]);
  return useSyncExternalStore(enabled ? remoteSessionStore.subscribe : noSubscription, read, read);
}
