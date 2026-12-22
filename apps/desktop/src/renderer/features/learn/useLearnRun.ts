import { useEffect, useState, useSyncExternalStore } from 'react';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';

import { extractIpcError } from '@/utils/ipcError';

import type { LearnRunPublic } from '../../../shared/learnTypes';
import { learnApiFor, subscribeLearnEvents } from './learnTransport';

export function useLearnRun(
  runId: string | undefined,
  contextSessionId?: string | null,
): [LearnRunPublic | null, (incoming: LearnRunPublic) => void] {
  const [run, setRun] = useState<LearnRunPublic | null>(null);
  const originDeviceId = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => getStickySessionDeviceId(contextSessionId),
  );

  useEffect(() => {
    if (!runId) {
      setRun(null);
      return;
    }
    let cancelled = false;
    const mergeRun = (incoming: LearnRunPublic | null): void => {
      setRun((prev) => {
        if (!incoming) return prev;
        if (prev && prev.runId === incoming.runId && incoming.updatedAt < prev.updatedAt) return prev;
        return incoming;
      });
    };
    void learnApiFor(contextSessionId)
      .listRuns()
      .then(({ runs }) => {
        if (cancelled) return;
        mergeRun(runs.find((r) => r.runId === runId) ?? null);
      })
      .catch(() => {
      });
    const off = subscribeLearnEvents(contextSessionId, (payload) => {
      if (payload.type === 'state-changed' && payload.run.runId === runId) {
        mergeRun(payload.run);
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [runId, contextSessionId, originDeviceId]);

  return [run, incoming => {
    if (incoming.runId === runId) {
      setRun(prev => prev?.runId === incoming.runId && prev.updatedAt > incoming.updatedAt ? prev : incoming);
    }
  }];
}

export async function listActiveRunsForSession(
  sessionId: string,
): Promise<{ ready: boolean; runs: LearnRunPublic[] }> {
  try {
    const { runs, ready } = await learnApiFor(sessionId).listRuns();
    return {
      ready,
      runs: runs.filter(
        (r) =>
          (r.originSessionId === sessionId || r.sessionId === sessionId) &&
          (r.status === 'collecting' || r.status === 'distilling' || r.status === 'awaiting-review'),
      ),
    };
  } catch (err) {
    if (extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      return { ready: true, runs: [] };
    }
    return { ready: false, runs: [] };
  }
}
