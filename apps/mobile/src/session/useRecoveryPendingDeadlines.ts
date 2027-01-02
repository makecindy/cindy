import { useCallback, useEffect, useRef, useState } from 'react';
import { REMOTE_RESOURCE_RECOVERY_PENDING_MS } from '@/device-link/remoteResourceAvailability';

export function useRecoveryPendingDeadlines(
  scopeKey: string | null,
  activeIds: readonly string[],
  timeoutMs = REMOTE_RESOURCE_RECOVERY_PENDING_MS,
) {
  const activeKey = activeIds.length ? [...new Set(activeIds)].sort().join('\0') : '';
  const deadlinesRef = useRef<{ scopeKey: string | null; map: Map<string, number> }>({
    scopeKey: null,
    map: new Map(),
  });
  const [expired, setExpired] = useState<{ scopeKey: string | null; ids: ReadonlySet<string> }>({
    scopeKey: null,
    ids: new Set(),
  });

  useEffect(() => {
    if (scopeKey === null) {
      deadlinesRef.current = { scopeKey: null, map: new Map() };
      setExpired((old) => (old.scopeKey === null && old.ids.size === 0 ? old : { scopeKey: null, ids: new Set() }));
      return;
    }

    const active = activeKey ? activeKey.split('\0') : [];
    const activeSet = new Set(active);
    const now = Date.now();
    if (deadlinesRef.current.scopeKey !== scopeKey) {
      deadlinesRef.current = { scopeKey, map: new Map() };
    }
    const deadlines = deadlinesRef.current.map;
    for (const id of [...deadlines.keys()]) {
      if (!activeSet.has(id)) deadlines.delete(id);
    }
    for (const id of active) {
      if (!deadlines.has(id)) deadlines.set(id, now + timeoutMs);
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const syncExpired = () => {
      timer = null;
      const currentNow = Date.now();
      const nextExpired = new Set<string>();
      let nextDelay: number | null = null;
      for (const [id, expireAt] of deadlines) {
        const remaining = expireAt - currentNow;
        if (remaining <= 0) {
          nextExpired.add(id);
        } else if (nextDelay === null || remaining < nextDelay) {
          nextDelay = remaining;
        }
      }
      setExpired((old) => {
        if (
          old.scopeKey === scopeKey
          && old.ids.size === nextExpired.size
          && [...nextExpired].every((id) => old.ids.has(id))
        ) {
          return old;
        }
        return { scopeKey, ids: nextExpired };
      });
      if (nextDelay !== null) {
        timer = setTimeout(syncExpired, nextDelay);
      }
    };

    syncExpired();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [activeKey, scopeKey, timeoutMs]);

  return useCallback(
    (id: string) => scopeKey !== null && expired.scopeKey === scopeKey && expired.ids.has(id),
    [expired, scopeKey],
  );
}
