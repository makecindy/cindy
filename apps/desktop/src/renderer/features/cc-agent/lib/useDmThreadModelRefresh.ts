import { useEffect, useRef } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';

export const threadModelFields = [
  'agentKind', 'agentDeviceId', 'model', 'providerId', 'effort', 'fastMode',
  'runtimeBaseline', 'runtimeEffective', 'modelGroupBinding', 'modelGroupCurrentBinding',
] as const satisfies readonly (keyof Session)[];

type RefreshRequest = {
  id: string;
  root: string;
  owner: ReturnType<typeof getDataOwnerGeneration>;
  waitForTurnEnd: boolean;
};

export function useDmThreadModelRefresh(
  sessionId: string | undefined,
  rootSessionId: string | undefined,
  ready: boolean,
  refresh: (reason: 'thread-model') => Promise<void>,
) {
  const pending = useRef<RefreshRequest | null>(null);
  const dispatched = useRef<RefreshRequest | null>(null);
  useEffect(() => {
    if (!sessionId || !rootSessionId) return;
    const push = window.electronAPI?.localDb?.sessionsPush;
    if (!push) return;
    let active = true;
    const current = (request: RefreshRequest) => request.id === sessionId && request.root === rootSessionId
      && isDataOwnerGenerationCurrent(request.owner);
    const flush = () => {
      if (!active || !ready || !pending.current) return;
      const request = pending.current;
      pending.current = null;
      if (!current(request)) return;
      dispatched.current = request;
      invalidateLocalSessionReadFlight(sessionId);
      void refresh('thread-model').finally(() => {
        if (!request.waitForTurnEnd && dispatched.current === request) dispatched.current = null;
      });
    };
    flush();
    const unsubscribe = push.onPatched(({ sessionId: id, patch }, stamp) => {
      if ((id !== rootSessionId && id !== sessionId) || !isDataOwnerPushCurrent(stamp)) return;
      const modelChanged = threadModelFields.some(field => field in patch);
      if (id === rootSessionId) {
        if (!modelChanged) return;
        pending.current = { id: sessionId, root: rootSessionId, owner: getDataOwnerGeneration(), waitForTurnEnd: !ready };
      } else {
        if (modelChanged) {
          pending.current = dispatched.current = null;
          return;
        }
        const request = pending.current ?? dispatched.current;
        if (!request || !current(request) || patch.lastTurnEndedAt == null) return;
        pending.current = { ...request, waitForTurnEnd: false };
      }
      if (ready) queueMicrotask(flush);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [sessionId, rootSessionId, ready, refresh]);
}
