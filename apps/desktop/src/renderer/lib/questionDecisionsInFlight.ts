import { useCallback, useSyncExternalStore } from 'react';

const keys = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const questionDecisionsInFlight = {
  has: (key: string): boolean => keys.has(key),
  add(key: string): void {
    if (keys.has(key)) return;
    keys.add(key);
    emit();
  },
  delete(key: string): void {
    if (keys.delete(key)) emit();
  },
};

export function questionDecisionInFlightKey(sessionId: string, requestId: string): string {
  return JSON.stringify([sessionId, requestId]);
}

export function useQuestionDecisionInFlight(sessionId: string | undefined, requestId: string | undefined): boolean {
  const read = useCallback(
    () => Boolean(sessionId && requestId) && keys.has(questionDecisionInFlightKey(sessionId!, requestId!)),
    [sessionId, requestId],
  );
  return useSyncExternalStore(subscribe, read, read);
}
