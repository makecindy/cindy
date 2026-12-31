import { useMemo, useSyncExternalStore } from 'react';
import { resolveOrcaWorkerTaskAttention } from '@/features/cc-agent/lib/orcaWorkerTaskAttention';
import { makerChatStore } from '@/lib/makerChatStore';
import { getSessionAttentionKinds, subscribeSessionAttention } from '@/lib/sessionAttentionStore';
import { hasDecisionContent } from './companionDecisions';

export function isLocalSessionWaiting(sessionId: string): boolean {
  return resolveOrcaWorkerTaskAttention(
    getSessionAttentionKinds().get(sessionId),
    makerChatStore.getRunningSnapshot().get(sessionId),
  ) === 'awaiting' || hasDecisionContent(makerChatStore.peekPendingInteractions(sessionId));
}

export function subscribeLocalSessionWaits(listener: () => void): () => void {
  const stops = [subscribeSessionAttention(listener), makerChatStore.subscribeAll(listener),
    makerChatStore.subscribePendingInteractions(listener)];
  return () => { for (const stop of stops) stop(); };
}

export function useWaitingSessionIds(sessionIds: readonly string[]): ReadonlySet<string> {
  const getSnapshot = () => JSON.stringify(sessionIds.filter(isLocalSessionWaiting));
  const snapshot = useSyncExternalStore(subscribeLocalSessionWaits, getSnapshot, getSnapshot);
  return useMemo(() => new Set(JSON.parse(snapshot) as string[]), [snapshot]);
}
