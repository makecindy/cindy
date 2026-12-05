import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore } from './remoteSessionStore';

/** Read the host's complete list, including children never opened on this phone. */
export function useSideChatCount({ deviceId, sessionId, maker, owner, enabled, remoteAvailable, refreshKey, readPendingIds, subscribePending }: {
  deviceId: string;
  sessionId: string;
  maker: Pick<MobileMakerTransport, 'listSideChats'>;
  owner: MobileAuthOwnerGeneration;
  enabled: boolean;
  remoteAvailable: boolean;
  refreshKey: string;
  readPendingIds?: (hostIds?: ReadonlySet<string>) => Promise<readonly string[]>;
  subscribePending?: (listener: () => void) => () => void;
}): number {
  const [snapshot, setSnapshot] = useState<{
    deviceId: string;
    sessionId: string;
    owner: MobileAuthOwnerGeneration;
    confirmedHostIds?: ReadonlySet<string>;
    count: number;
  } | null>(null);
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    let active = true;
    let request = 0;
    const refresh = () => {
      const epoch = ++request;
      const readHostIds = remoteAvailable
        ? maker.listSideChats(sessionId).then(rows => new Set(rows.map(row => row.id))).catch(() => undefined)
        : Promise.resolve(undefined);
      void readHostIds.then(async hostIds => {
        if (!active || request !== epoch || !isMobileAuthOwnerCurrent(owner)) return;
        const savedIds = readPendingIds
          ? await readPendingIds(hostIds).catch((): readonly string[] => [])
          : [];
        if (active && request === epoch && isMobileAuthOwnerCurrent(owner)) {
          const localIds = new Set(savedIds);
          for (const row of remoteSessionStore.getSessions()) {
            if (row.pendingLocalCreation && row.source === 'side-chat' && row.parentSessionId === sessionId
              && (row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId)) localIds.add(row.id);
          }
          setSnapshot(previous => {
            const sameTask = previous?.deviceId === deviceId && previous.sessionId === sessionId && previous.owner === owner;
            const confirmedHostIds = hostIds ?? (sameTask ? previous.confirmedHostIds : undefined);
            const count = new Set([...(confirmedHostIds ?? []), ...localIds]).size;
            return { deviceId, sessionId, owner, confirmedHostIds, count };
          });
        }
      });
    };
    let cachedSessions: ReturnType<typeof remoteSessionStore.getSessions> | undefined;
    let cachedMembership = '';
    const membership = () => {
      const sessions = remoteSessionStore.getSessions();
      if (sessions !== cachedSessions) {
        cachedSessions = sessions;
        cachedMembership = JSON.stringify(sessions
          .filter(row => (row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId)
            && row.parentSessionId === sessionId
            && row.source === 'side-chat' && (row.status === 'active' || row.status === 'archived'))
          .map(row => row.id).sort());
      }
      return cachedMembership;
    };
    let previous = membership();
    const unsubscribe = remoteSessionStore.subscribe(() => {
      const next = membership();
      if (previous === next) return;
      previous = next;
      refresh();
    });
    // Unknown children never enter the ordinary task list. Its created/reseed
    // signal must also refresh this separate host-owned list.
    const unsubscribeReseed = remoteAvailable ? remoteSessionStore.registerReseedHandler(deviceId, refresh) : null;
    const unsubscribePending = subscribePending?.(refresh) ?? null;
    refresh();
    return () => { active = false; unsubscribe(); unsubscribeReseed?.(); unsubscribePending?.(); };
  }, [deviceId, sessionId, maker, owner, enabled, remoteAvailable, refreshKey, readPendingIds, subscribePending]));
  return enabled && snapshot?.deviceId === deviceId && snapshot.sessionId === sessionId
    && snapshot.owner === owner ? snapshot.count : 0;
}
