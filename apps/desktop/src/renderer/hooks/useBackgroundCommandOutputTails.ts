import { useEffect, useMemo, useState } from 'react';

import type { BackgroundTaskOutputTailResult } from '../../shared/backgroundTaskOutput';
import { readBackgroundTaskOutputTailFor } from '@/lib/makerTransport';

import { useWindowShown } from './useWindowVisible';

export interface BackgroundCommandOutputSnapshot {
  result: BackgroundTaskOutputTailResult;
  receivedAtMs: number;
}

const EMPTY: ReadonlyMap<string, BackgroundCommandOutputSnapshot> = new Map();

function keepOnly(
  snapshots: ReadonlyMap<string, BackgroundCommandOutputSnapshot>,
  wanted: ReadonlySet<string>,
): ReadonlyMap<string, BackgroundCommandOutputSnapshot> {
  let stale = false;
  for (const id of snapshots.keys()) {
    if (!wanted.has(id)) {
      stale = true;
      break;
    }
  }
  if (!stale) return snapshots;
  if (wanted.size === 0) return EMPTY;
  const kept = new Map<string, BackgroundCommandOutputSnapshot>();
  for (const [id, snapshot] of snapshots) {
    if (wanted.has(id)) kept.set(id, snapshot);
  }
  return kept;
}

export function useBackgroundCommandOutputTails(
  sessionId: string | null | undefined,
  taskIds: readonly string[],
  options: { enabled: boolean; intervalMs?: number },
): ReadonlyMap<string, BackgroundCommandOutputSnapshot> {
  const { enabled, intervalMs } = options;
  const shown = useWindowShown();
  const idsKey = taskIds.join('\n');
  const [state, setState] = useState<{
    sessionId: string | null | undefined;
    snapshots: ReadonlyMap<string, BackgroundCommandOutputSnapshot>;
  }>({ sessionId, snapshots: EMPTY });

  useEffect(() => {
    const wanted = new Set(idsKey ? idsKey.split('\n') : []);
    setState((prev) => {
      if (prev.sessionId !== sessionId) return { sessionId, snapshots: EMPTY };
      const snapshots = keepOnly(prev.snapshots, wanted);
      return snapshots === prev.snapshots ? prev : { sessionId, snapshots };
    });
  }, [sessionId, idsKey]);

  useEffect(() => {
    if (!enabled || !shown || !sessionId || !idsKey) return;
    const ids = idsKey.split('\n');
    const wanted = new Set(ids);
    let disposed = false;
    let inFlight = false;
    const readAll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        for (const id of ids) {
          if (disposed) return;
          const result = await readBackgroundTaskOutputTailFor(sessionId, id).catch(
            () => ({ ok: false, reason: 'read_failed' }) as const,
          );
          if (disposed) return;
          const snapshot = { result, receivedAtMs: Date.now() };
          setState((prev) => {
            const base = prev.sessionId === sessionId ? keepOnly(prev.snapshots, wanted) : EMPTY;
            const next = new Map(base);
            next.set(id, snapshot);
            return { sessionId, snapshots: next };
          });
        }
      } finally {
        inFlight = false;
      }
    };
    void readAll();
    const timer = intervalMs ? setInterval(() => void readAll(), intervalMs) : undefined;
    return () => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [enabled, shown, sessionId, idsKey, intervalMs]);

  return useMemo(() => {
    if (state.sessionId !== sessionId) return EMPTY;
    return keepOnly(state.snapshots, new Set(idsKey ? idsKey.split('\n') : []));
  }, [state, sessionId, idsKey]);
}
