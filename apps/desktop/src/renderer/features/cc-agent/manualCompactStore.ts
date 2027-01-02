import { useCallback, useSyncExternalStore } from 'react';

import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type ManualCompactOutcome = 'success' | 'nothing' | 'failed' | 'resume-first';
export type ManualCompactState = 'pending' | ManualCompactOutcome;

const listeners = new Set<() => void>();
const entries = new Map<string, { state: ManualCompactState }>();

function keyOf(deviceId: string | undefined, sessionId: string): string {
  return JSON.stringify([deviceId ?? null, sessionId]);
}

function emit(): void {
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(() => {
  entries.clear();
  emit();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getManualCompactState(
  deviceId: string | undefined,
  sessionId: string | undefined,
): ManualCompactState | undefined {
  return sessionId ? entries.get(keyOf(deviceId, sessionId))?.state : undefined;
}

export function beginManualCompact(
  deviceId: string | undefined,
  sessionId: string,
): ((outcome: ManualCompactOutcome) => void) | null {
  const key = keyOf(deviceId, sessionId);
  if (entries.get(key)?.state === 'pending') return null;
  const entry: { state: ManualCompactState } = { state: 'pending' };
  entries.set(key, entry);
  emit();
  return (outcome) => {
    if (entries.get(key) !== entry) return;
    entries.set(key, { state: outcome });
    emit();
  };
}

export function takeManualCompactOutcome(
  deviceId: string | undefined,
  sessionId: string,
): ManualCompactOutcome | undefined {
  const key = keyOf(deviceId, sessionId);
  const state = entries.get(key)?.state;
  if (state === undefined || state === 'pending') return undefined;
  entries.delete(key);
  emit();
  return state;
}

export function useManualCompactState(
  deviceId: string | undefined,
  sessionId: string | undefined,
): ManualCompactState | undefined {
  const getSnapshot = useCallback(
    () => getManualCompactState(deviceId, sessionId),
    [deviceId, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
