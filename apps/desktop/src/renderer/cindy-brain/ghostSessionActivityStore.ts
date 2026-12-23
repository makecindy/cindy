import { useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const busySessions = new Set<string>();
const listeners = new Set<() => void>();
let subscribed = false;
let unsubscribePush: (() => void) | undefined;
let unsubscribeOwner: (() => void) | undefined;

function notify(): void {
  for (const cb of [...listeners]) cb();
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  const api = (window as unknown as {
    electronAPI?: {
      ghosts?: {
        onSessionActivity?: (cb: (p: { sessionId: string; busy: boolean }) => void) => () => void;
      };
    };
  }).electronAPI;
  unsubscribePush = api?.ghosts?.onSessionActivity?.((payload) => {
    if (!payload || typeof payload.sessionId !== 'string') return;
    const had = busySessions.has(payload.sessionId);
    if (payload.busy === had) return;
    if (payload.busy) busySessions.add(payload.sessionId);
    else busySessions.delete(payload.sessionId);
    notify();
  });
  unsubscribeOwner = subscribeDataOwnerGeneration(() => {
    if (busySessions.size === 0) return;
    busySessions.clear();
    notify();
  });
}

function subscribe(cb: () => void): () => void {
  ensureSubscribed();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useGhostSessionBusy(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => busySessions.has(sessionId),
    () => false,
  );
}

export function __ingestGhostSessionActivityForTest(sessionId: string, busy: boolean): void {
  if (busy) busySessions.add(sessionId);
  else busySessions.delete(sessionId);
  notify();
}

export function __resetGhostSessionActivityForTest(): void {
  busySessions.clear();
  listeners.clear();
  subscribed = false;
  unsubscribePush?.();
  unsubscribePush = undefined;
  unsubscribeOwner?.();
  unsubscribeOwner = undefined;
}
