import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useLocation, useParams } from 'react-router-dom';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { SessionEntryError, sessionEntryFailure } from './SessionEntryError';

export function SessionRouteOriginGate({ sessionId, ownsWindowRoute, children }: {
  sessionId?: string;
  ownsWindowRoute: boolean;
  children: ReactNode;
}) {
  const { sessionId: routeSessionId } = useParams<{ sessionId: string }>();
  const { search } = useLocation();
  const deviceId = ownsWindowRoute && sessionId === routeSessionId
    ? new URLSearchParams(search).get('device') : null;
  const localConflict = useSyncExternalStore(remoteProjectsStore.subscribe,
    () => deviceId === 'local' && !!getStickySessionDeviceId(sessionId));
  const key = deviceId && deviceId !== 'local' && sessionId ? JSON.stringify([sessionId, deviceId]) : null;
  const subscribeStores = useCallback((onStoreChange: () => void) => {
    const offRemote = remoteProjectsStore.subscribe(onStoreChange);
    const offLocal = sessionsStore.subscribe(onStoreChange);
    return () => {
      offRemote();
      offLocal();
    };
  }, []);
  const syncConfirmed = useSyncExternalStore(subscribeStores, () => {
    if (!key || !sessionId || !deviceId) return false;
    const known = getStickySessionDeviceId(sessionId);
    if ((known && known !== deviceId) || sessionsStore.findById(sessionId)) return false;
    return remoteProjectsStore.getDeviceSessions(deviceId).some((row) => row.id === sessionId);
  });
  const [registered, setRegistered] = useState<{ key: string; failure?: ReturnType<typeof sessionEntryFailure> } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!key || !sessionId || !deviceId) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const valid = () => !disposed && isDataOwnerGenerationCurrent(owner);
    void confirmSessionOrigin(sessionId, deviceId, valid).then(() => {
      if (valid()) setRegistered({ key });
    }).catch(error => { if (valid()) setRegistered({ key, failure: sessionEntryFailure(error) }); });
    return () => { disposed = true; };
  }, [key, sessionId, deviceId, retry]);

  if (localConflict) return <SessionEntryError reason="denied" />;
  if (key && registered?.key === key && registered.failure) {
    return <SessionEntryError reason={registered.failure} onRetry={() => setRetry(value => value + 1)} />;
  }
  if (key && !syncConfirmed && registered?.key !== key) return null;
  return children;
}
