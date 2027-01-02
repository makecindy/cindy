import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore } from './remoteSessionStore';
import { loadSideChatRows } from './sideChatEntry';
import {
  captureSideChatsCacheScope,
  getCachedSideChats,
  isSideChatsCacheScopeCurrent,
  putCachedSideChats,
} from './sideChatsCache';

export function useSideChatCount({ deviceId, sessionId, maker, owner, enabled, remoteAvailable, refreshKey, readPendingIds, subscribePending }: {
  deviceId: string;
  sessionId: string;
  maker: Pick<MobileMakerTransport, 'listSideChats'> & Partial<Pick<MobileMakerTransport, 'getSession'>>;
  owner: MobileAuthOwnerGeneration;
  enabled: boolean;
  remoteAvailable: boolean;
  refreshKey: string;
  readPendingIds?: (hostIds?: ReadonlySet<string>) => Promise<readonly string[]>;
  subscribePending?: (listener: () => void) => () => void;
}): { count: number; confirmedHostIds?: ReadonlySet<string> } {
  const [snapshot, setSnapshot] = useState<{
    deviceId: string;
    sessionId: string;
    owner: MobileAuthOwnerGeneration;
    confirmedHostIds?: ReadonlySet<string>;
    count: number;
  } | null>(() => {
    if (!enabled || !owner.accountKey.trim() || owner.switching) return null;
    const cached = getCachedSideChats(deviceId, sessionId);
    if (!cached) return null;
    const count = cached.count ?? cached.rows.length;
    return {
      deviceId,
      sessionId,
      owner,
      confirmedHostIds: cached.confirmedHostIds ? new Set(cached.confirmedHostIds) : undefined,
      count,
    };
  });
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    let active = true;
    let request = 0;
    const refresh = () => {
      const epoch = ++request;
      const cacheScope = captureSideChatsCacheScope(deviceId, sessionId);
      const isCurrent = () => active && request === epoch && isMobileAuthOwnerCurrent(owner)
        && (!owner.accountKey || isSideChatsCacheScopeCurrent(cacheScope));
      const readHostIds = remoteAvailable
        ? maker.listSideChats(sessionId).then(rows => new Set(rows.map(row => row.id))).catch(() => undefined)
        : Promise.resolve(undefined);
      void readHostIds.then(async hostIds => {
        if (!isCurrent()) return;
        const savedIds = readPendingIds
          ? await readPendingIds(hostIds).catch((): readonly string[] => [])
          : [];
        if (isCurrent()) {
          const localIds = new Set(savedIds);
          for (const row of remoteSessionStore.getSessions()) {
            if (row.pendingLocalCreation && row.source === 'side-chat' && row.parentSessionId === sessionId
              && (row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId)) localIds.add(row.id);
          }
          if (hostIds) {
            const count = new Set([...hostIds, ...localIds]).size;
            putCachedSideChats(cacheScope, deviceId, sessionId, { confirmedHostIds: [...hostIds], count });
            setSnapshot({ deviceId, sessionId, owner, confirmedHostIds: hostIds, count });
            if (hostIds.size && maker.getSession) {
              void loadSideChatRows({ deviceId, parentId: sessionId, hostIds, maker: { getSession: maker.getSession } });
            }
            return;
          }
          setSnapshot(previous => {
            const sameTask = previous?.deviceId === deviceId && previous.sessionId === sessionId && previous.owner === owner;
            const cached = !sameTask && owner.accountKey.trim() && !owner.switching
              ? getCachedSideChats(deviceId, sessionId)
              : null;
            const confirmedHostIds = sameTask
              ? previous.confirmedHostIds
              : cached?.confirmedHostIds
                ? new Set(cached.confirmedHostIds)
                : undefined;
            const cachedForCount = confirmedHostIds || !owner.accountKey.trim() || owner.switching
              ? null
              : (cached ?? getCachedSideChats(deviceId, sessionId));
            const knownCount = cachedForCount ? (cachedForCount.count ?? cachedForCount.rows.length) : undefined;
            const count = confirmedHostIds
              ? new Set([...confirmedHostIds, ...localIds]).size
              : Math.max(knownCount ?? 0, new Set([...(cachedForCount?.rows.map(row => row.id) ?? []), ...localIds]).size);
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
    const unsubscribe = (remoteSessionStore.subscribeSessionCatalog ?? remoteSessionStore.subscribe)(() => {
      const next = membership();
      if (previous === next) return;
      previous = next;
      refresh();
    });
    const unsubscribeReseed = remoteAvailable ? remoteSessionStore.registerReseedHandler(deviceId, refresh) : null;
    const unsubscribePending = subscribePending?.(refresh) ?? null;
    refresh();
    return () => { active = false; unsubscribe(); unsubscribeReseed?.(); unsubscribePending?.(); };
  }, [deviceId, sessionId, maker, owner, enabled, remoteAvailable, refreshKey, readPendingIds, subscribePending]));
  if (!enabled) return { count: 0 };
  if (snapshot?.deviceId === deviceId && snapshot.sessionId === sessionId && snapshot.owner === owner) {
    return snapshot;
  }
  if (owner.accountKey.trim() && !owner.switching) {
    const cached = getCachedSideChats(deviceId, sessionId);
    if (cached) return {
      count: cached.count ?? cached.rows.length,
      confirmedHostIds: cached.confirmedHostIds ? new Set(cached.confirmedHostIds) : undefined,
    };
  }
  return { count: 0 };
}
