import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import {
  getWorkerProjectionSnapshot,
  subscribeWorkerProjections,
  useWorkerProjectionOwners,
} from './workerProjectionStore';

const EMPTY_MAP: Map<string, ReadonlySet<string>> = new Map();
const EMPTY_SET: ReadonlySet<string> = new Set();

function sameStringSet(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const value of b) {
    if (!a.has(value)) return false;
  }
  return true;
}

export function useOrcaLeadWorkerMap(
  sessions: readonly Session[],
): Map<string, ReadonlySet<string>> {
  const leadSessionKey = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (isOrcaLeadSession(session)) ids.add(session.id);
    }
    return [...ids].sort().join('\0');
  }, [sessions]);
  const leadSessionIds = useMemo(
    () => (leadSessionKey.length > 0 ? leadSessionKey.split('\0') : []),
    [leadSessionKey],
  );
  useWorkerProjectionOwners(leadSessionIds);

  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkerProjections(leadSessionIds, listener),
    [leadSessionIds],
  );
  const cachedRef = useRef<Map<string, ReadonlySet<string>>>(EMPTY_MAP);

  const getSnapshot = useCallback((): Map<string, ReadonlySet<string>> => {
    if (leadSessionIds.length === 0) {
      cachedRef.current = EMPTY_MAP;
      return EMPTY_MAP;
    }
    const prev = cachedRef.current;
    let changed = prev.size !== leadSessionIds.length;
    const nextEntries: Array<readonly [string, ReadonlySet<string>]> = [];
    for (const leadSessionId of leadSessionIds) {
      const workers = getWorkerProjectionSnapshot(leadSessionId).workers;
      const prevSet = prev.get(leadSessionId);
      if (workers.length === 0) {
        if (prevSet === undefined || prevSet.size !== 0) {
          changed = true;
          nextEntries.push([leadSessionId, EMPTY_SET]);
        } else {
          nextEntries.push([leadSessionId, prevSet]);
        }
        continue;
      }
      const workerIds = workers.map((worker) => worker.sessionId);
      if (prevSet && sameStringSet(prevSet, workerIds)) {
        nextEntries.push([leadSessionId, prevSet]);
      } else {
        const nextSet = new Set(workerIds);
        if (
          prevSet &&
          prevSet.size === nextSet.size &&
          [...nextSet].every((id) => prevSet.has(id))
        ) {
          nextEntries.push([leadSessionId, prevSet]);
        } else {
          changed = true;
          nextEntries.push([leadSessionId, nextSet]);
        }
      }
    }
    if (!changed) return prev;
    const nextMap = new Map<string, ReadonlySet<string>>(nextEntries);
    cachedRef.current = nextMap;
    return nextMap;
  }, [leadSessionIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
