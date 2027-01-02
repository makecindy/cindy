import { useCallback, useEffect, useSyncExternalStore } from 'react';

export const STOP_SETTLE_MS = 10_000;

const pending = new Map<string, ReturnType<typeof setTimeout> | null>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function settle(key: string): void {
  const timer = pending.get(key);
  if (timer === undefined) return;
  if (timer) clearTimeout(timer);
  pending.delete(key);
  emit();
}

export async function trackStop(key: string, request: () => Promise<unknown>): Promise<void> {
  if (pending.has(key)) return;
  pending.set(key, null);
  emit();
  let accepted = false;
  try {
    accepted = await request() !== false;
  } finally {
    if (!accepted) settle(key);
    else if (pending.has(key)) pending.set(key, setTimeout(() => settle(key), STOP_SETTLE_MS));
  }
}

export function useStopPending(key: string | null, running: boolean): boolean {
  const read = useCallback(() => key !== null && pending.has(key), [key]);
  const stopping = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    if (key !== null && !running) settle(key);
  }, [key, running]);
  return running && stopping;
}

export function backgroundTaskStopKey(sessionId: string, taskId: string): string {
  return JSON.stringify(['task', sessionId, taskId]);
}

export function allBackgroundCommandsStopKey(sessionId: string): string {
  return JSON.stringify(['commands', sessionId]);
}

export function resetPendingStopsForTest(): void {
  for (const key of [...pending.keys()]) settle(key);
}
