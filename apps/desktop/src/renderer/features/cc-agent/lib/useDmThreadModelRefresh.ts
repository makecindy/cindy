import { useEffect, useRef } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';

export const threadModelFields = [
  'agentKind', 'agentDeviceId', 'model', 'providerId', 'effort', 'fastMode',
  'runtimeBaseline', 'runtimeEffective', 'modelGroupBinding', 'modelGroupCurrentBinding',
] as const satisfies readonly (keyof Session)[];

export function useDmThreadModelRefresh(
  sessionId: string | undefined,
  rootSessionId: string | undefined,
  ready: boolean,
  refresh: (reason: 'thread-model') => Promise<void>,
) {
  const pending = useRef<{ id: string; root: string; owner: ReturnType<typeof getDataOwnerGeneration> } | null>(null);
  useEffect(() => {
    if (!sessionId || !rootSessionId) return;
    const push = window.electronAPI?.localDb?.sessionsPush;
    if (!push) return;
    let active = true;
    const flush = () => {
      if (!active || !ready || !pending.current) return;
      const { id, root, owner } = pending.current;
      pending.current = null;
      if (id !== sessionId || root !== rootSessionId || !isDataOwnerGenerationCurrent(owner)) return;
      invalidateLocalSessionReadFlight(id);
      void refresh('thread-model');
    };
    flush();
    const unsubscribe = push.onPatched(({ sessionId: id, patch }, stamp) => {
      if (id !== rootSessionId || !isDataOwnerPushCurrent(stamp) || !threadModelFields.some(field => field in patch)) return;
      pending.current = { id: sessionId, root: rootSessionId, owner: getDataOwnerGeneration() };
      if (ready) queueMicrotask(flush);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [sessionId, rootSessionId, ready, refresh]);
}
