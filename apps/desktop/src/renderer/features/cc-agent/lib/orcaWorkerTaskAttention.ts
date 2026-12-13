import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { isRemoteSessionSticky } from '@/lib/makerTransport';
import {
  getSessionAttentionKinds,
  subscribeSessionAttention,
  type AttentionKind,
} from '@/lib/sessionAttentionStore';
import type { WorkerInfo } from '../hooks/workerProjectionStore';

export function resolveOrcaWorkerTaskAttention(
  kind: AttentionKind | undefined,
  status: SessionStatusInfo | undefined,
): 'error' | 'awaiting' | undefined {
  if (kind === 'error') return 'error';
  return kind === 'awaiting' || hasPendingWorkerInteraction(status) ? 'awaiting' : undefined;
}

function hasPendingWorkerInteraction(status: SessionStatusInfo | undefined): boolean {
  return Boolean(
    status?.hasPendingAskUser ||
    status?.hasPendingPermission ||
    status?.hasPendingPlanReview ||
    status?.hasPendingPluginSetup ||
    status?.hasPendingInputHandoff,
  );
}

export function isLocalOrcaWorkerTask(
  worker: Pick<WorkerInfo, 'sessionId' | 'executionDevice'>,
  leadSessionId?: string,
): boolean {
  return !worker.executionDevice &&
    !isRemoteSessionSticky(worker.sessionId) &&
    !(leadSessionId && isRemoteSessionSticky(leadSessionId));
}

export function localOrcaWorkerSessionIds(
  workers: readonly Pick<WorkerInfo, 'sessionId' | 'executionDevice'>[],
  leadSessionId?: string,
): string[] {
  return workers
    .filter((worker) => isLocalOrcaWorkerTask(worker, leadSessionId))
    .map((worker) => worker.sessionId);
}

export function subscribeOrcaWorkerPendingInteractions(
  getSessionIds: () => readonly string[],
  listener: () => void,
): () => void {
  const getKey = () => {
    const statuses = makerChatStore.getRunningSnapshot();
    const ids = getSessionIds();
    return JSON.stringify([ids, ids.filter((id) => hasPendingWorkerInteraction(statuses.get(id)))]);
  };
  let previous = getKey();
  return makerChatStore.subscribeAll(() => {
    const next = getKey();
    if (next === previous) return;
    previous = next;
    listener();
  });
}

export function useOrcaWorkerTaskAttentionKinds(
  sessionIds: readonly string[],
): ReadonlyMap<string, 'error' | 'awaiting'> {
  const idsKey = JSON.stringify(sessionIds);
  const ids = useMemo(() => JSON.parse(idsKey) as string[], [idsKey]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const offAttention = subscribeSessionAttention(listener);
      const offPending = subscribeOrcaWorkerPendingInteractions(() => ids, listener);
      return () => {
        offAttention();
        offPending();
      };
    },
    [ids],
  );
  const getSnapshot = () => {
    const attention = getSessionAttentionKinds();
    const statuses = makerChatStore.getRunningSnapshot();
    return JSON.stringify(
      ids.flatMap((id) => {
        const kind = resolveOrcaWorkerTaskAttention(attention.get(id), statuses.get(id));
        return kind ? [[id, kind]] : [];
      }),
    );
  };
  const key = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => new Map(JSON.parse(key) as [string, 'error' | 'awaiting'][]), [key]);
}
