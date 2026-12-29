import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import {
  getRemoteSessionActivity,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  getWorkerProjectionSnapshot,
  subscribeWorkerProjections,
} from './workerProjectionStore';

const EMPTY_SET: ReadonlySet<string> = new Set();

function sameStringSet(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const id of b) {
    if (!a.has(id)) return false;
  }
  return true;
}

export function useOrcaLeadRemoteWorkerRunningIds(
  sessions: readonly Session[],
): ReadonlySet<string> {
  const leadSessionKey = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (!session.deviceLinkDeviceId && isOrcaLeadSession(session)) ids.add(session.id);
    }
    return [...ids].sort().join('\0');
  }, [sessions]);
  const leadSessionIds = useMemo(
    () => (leadSessionKey.length > 0 ? leadSessionKey.split('\0') : []),
    [leadSessionKey],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (leadSessionIds.length === 0) return () => {};
      const unsubWorkers = subscribeWorkerProjections(leadSessionIds, listener);
      const unsubRemote = subscribeRemoteSessionActivity(listener);
      return () => {
        unsubWorkers();
        unsubRemote();
      };
    },
    [leadSessionIds],
  );
  const cachedRef = useRef<ReadonlySet<string>>(EMPTY_SET);
  const getSnapshot = useCallback((): ReadonlySet<string> => {
    if (leadSessionIds.length === 0) {
      cachedRef.current = EMPTY_SET;
      return EMPTY_SET;
    }
    const runningLeads: string[] = [];
    for (const leadSessionId of leadSessionIds) {
      const workers = getWorkerProjectionSnapshot(leadSessionId).workers;
      if (
        workers.some(
          (worker) =>
            worker.executionDevice != null &&
            getRemoteSessionActivity(
              worker.executionDevice.remoteSessionId,
              worker.executionDevice.deviceId,
            )?.phase === 'running',
        )
      ) {
        runningLeads.push(leadSessionId);
      }
    }
    if (runningLeads.length === 0) {
      cachedRef.current = EMPTY_SET;
      return EMPTY_SET;
    }
    if (sameStringSet(cachedRef.current, runningLeads)) return cachedRef.current;
    const next = new Set(runningLeads);
    cachedRef.current = next;
    return next;
  }, [leadSessionIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
