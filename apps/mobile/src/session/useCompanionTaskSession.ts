import { useSyncExternalStore } from 'react';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';

export function useCompanionTaskSession(deviceId: string, sessionId: string | null | undefined) {
  const cached = useSyncExternalStore(remoteSessionStore.subscribe, () =>
    remoteSessionStore.getSessions().find((session) => session.id === sessionId) ?? null,
  );
  const origin = useSyncExternalStore(remoteSessionStore.subscribe, () =>
    sessionId ? remoteSessionStore.getSessionDeviceId(sessionId) : undefined,
  );
  const originConflict = Boolean(origin && origin !== deviceId && cached?.canonicalDeviceId !== deviceId);
  const readable = Boolean(deviceId && sessionId && !originConflict);
  const query = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get', [sessionId], {
    enabled: readable && !cached,
    refreshIntervalMs: 30_000,
  });
  const session = readable
    ? cached ?? (query.value?.id === sessionId ? query.value : null)
    : null;
  const activity = useSyncExternalStore(remoteSessionStore.subscribeHomeStatus, () =>
    readable ? remoteSessionStore.getSessionLiveActivity(sessionId!, deviceId) : null,
  );
  const running = useSyncExternalStore(remoteSessionStore.subscribeHomeStatus, () =>
    readable && remoteSessionStore.isSessionRunning(sessionId!, deviceId),
  );
  const waiting = useSyncExternalStore(remoteSessionStore.subscribeHomeStatus, () =>
    readable && remoteSessionStore.getPendingInteractions(sessionId!, deviceId).length > 0,
  );
  return { session, activity, running, waiting, originConflict, refresh: query.refresh };
}
