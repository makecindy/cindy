import type { Session } from './ccAgent.types';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';

type LocalSessionPatch = { sessionId: string; patch: Partial<Session> };
const listeners = new Set<(payload: LocalSessionPatch) => void>();
let unsubscribe: (() => void) | undefined;

/** Lists and chat caches share one authoritative IPC subscription per renderer.
 * Kept separate from sessionsBus: that bus also carries optimistic UI patches.
 * This module must not import either store (including their startup side effects).
 */
export function subscribeLocalSessionPatches(listener: (payload: LocalSessionPatch) => void): () => void {
  listeners.add(listener);
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.localDb?.sessionsPush;
  if (!unsubscribe && api?.onPatched) {
    unsubscribe = api.onPatched((payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      for (const callback of listeners) callback(payload);
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}
