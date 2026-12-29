import { useRemoteFailedScheduleRows } from '@/features/device-link/remoteProjectsStore';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

interface UrgencyStore {
  getSet(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  replace(next: ReadonlySet<string>): void;
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function createUrgencyStore(initial: ReadonlySet<string>): UrgencyStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSet: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    replace: (next) => {
      if (next === current) return;
      if (sameMembers(next, current)) {
        current = next;
        return;
      }
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

const FALLBACK_STORE = createUrgencyStore(new Set());

const SessionAttentionUrgencyContext = createContext<UrgencyStore>(FALLBACK_STORE);

export function SessionAttentionUrgencyProvider({
  urgentSessionIds,
  children,
}: {
  urgentSessionIds: ReadonlySet<string>;
  children: ReactNode;
}) {
  const storeRef = useRef<UrgencyStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createUrgencyStore(urgentSessionIds);
  }
  useEffect(() => {
    storeRef.current?.replace(urgentSessionIds);
  }, [urgentSessionIds]);
  return (
    <SessionAttentionUrgencyContext.Provider value={storeRef.current}>
      {children}
    </SessionAttentionUrgencyContext.Provider>
  );
}

export function useSessionAttentionUrgency(sessionId: string, deviceLinkDeviceId?: string | null): boolean {
  const store = useContext(SessionAttentionUrgencyContext);
  const remote = useRemoteFailedScheduleRows(!!deviceLinkDeviceId);
  const local = useSyncExternalStore(
    store.subscribe,
    () => store.getSet().has(sessionId),
    () => store.getSet().has(sessionId),
  );
  return deviceLinkDeviceId ? remote.has(sessionRowKey({ id: sessionId, deviceLinkDeviceId })) : local;
}

export function useSessionAttentionUrgencySet(): ReadonlySet<string> {
  const store = useContext(SessionAttentionUrgencyContext);
  return useSyncExternalStore(store.subscribe, store.getSet, store.getSet);
}

export function useSessionsAttentionUrgencyAny(sessionIds: readonly string[]): boolean {
  const store = useContext(SessionAttentionUrgencyContext);
  const getSnapshot = () => {
    const set = store.getSet();
    return sessionIds.some((id) => set.has(id));
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useSessionsAttentionUrgencyIdSet(
  sessionIds: readonly string[],
): ReadonlySet<string> {
  const store = useContext(SessionAttentionUrgencyContext);
  const getSnapshot = () => {
    const set = store.getSet();
    let key = '';
    for (const id of sessionIds) {
      if (set.has(id)) key += `${id}|`;
    }
    return key;
  };
  const key = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  return useMemo(() => new Set(key.split('|').filter(Boolean)), [key]);
}
