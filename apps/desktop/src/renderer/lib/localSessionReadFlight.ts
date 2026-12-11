import type { Session } from '@/lib/ccAgent.types';
import {
  getDataOwnerGeneration,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const inflight = new Map<string, Promise<Session>>();

let boundSessionsPush: unknown = null;
let unsubscribePatched: (() => void) | null = null;
let ownerSubscriptionBound = false;

function ensureInvalidationListeners(): void {
  if (!ownerSubscriptionBound) {
    ownerSubscriptionBound = true;
    subscribeDataOwnerGeneration(() => {
      inflight.clear();
    });
  }
  const sessionsPush =
    typeof window !== 'undefined' ? window.electronAPI?.localDb?.sessionsPush : undefined;
  if (!sessionsPush || typeof sessionsPush.onPatched !== 'function') return;
  if (boundSessionsPush === sessionsPush) return;
  unsubscribePatched?.();
  unsubscribePatched = null;
  boundSessionsPush = sessionsPush;
  const maybeUnsub = sessionsPush.onPatched(({ sessionId }, ownerStamp) => {
    if (!isDataOwnerPushCurrent(ownerStamp)) return;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      invalidateLocalSessionReadFlight(sessionId);
    }
  });
  if (typeof maybeUnsub === 'function') {
    unsubscribePatched = maybeUnsub;
  }
}

function flightKey(owner: DataOwnerGeneration, sessionId: string): string {
  return `${owner.generation}\u0000${owner.dataOwnerId ?? ''}\u0000${sessionId}`;
}

export function readLocalSessionInFlight(sessionId: string): Promise<Session> {
  ensureInvalidationListeners();
  const key = flightKey(getDataOwnerGeneration(), sessionId);
  const existing = inflight.get(key);
  if (existing) return existing;

  const request = window.electronAPI.localDb.sessions.get(sessionId);
  inflight.set(key, request);
  const cleanup = () => {
    if (inflight.get(key) === request) inflight.delete(key);
  };
  void request.then(cleanup, cleanup);
  return request;
}

export function invalidateLocalSessionReadFlight(sessionId?: string): void {
  if (sessionId === undefined) {
    inflight.clear();
    return;
  }
  const suffix = `\u0000${sessionId}`;
  for (const key of inflight.keys()) {
    if (key.endsWith(suffix)) inflight.delete(key);
  }
}

export function resetLocalSessionReadFlightForTests(): void {
  inflight.clear();
  unsubscribePatched?.();
  unsubscribePatched = null;
  boundSessionsPush = null;
}
