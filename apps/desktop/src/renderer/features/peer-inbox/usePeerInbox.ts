import { useCallback, useSyncExternalStore } from 'react';

import type { PeerInboxAction, PeerInboxActionResult, PeerInboxSnapshot } from '@/../shared/peerInbox';

let current: PeerInboxSnapshot | null = null;
let loading: Promise<void> | null = null;
let stale = false;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

function refresh(): Promise<void> {
  if (loading) {
    stale = true;
    return loading;
  }
  loading = window.electronAPI.getPeerInboxSnapshot()
    .then((snapshot) => {
      current = snapshot;
      listeners.forEach(listener => listener());
    })
    .catch(() => undefined)
    .finally(() => {
      loading = null;
      if (stale) {
        stale = false;
        void refresh();
      }
    });
  return loading;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribe) {
    unsubscribe = window.electronAPI.onPeerInboxChanged(() => void refresh());
    void refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = null;
      current = null;
    }
  };
}

const read = () => current;

export async function runPeerInboxAction<T = unknown>(action: PeerInboxAction): Promise<PeerInboxActionResult<T>> {
  const result = await window.electronAPI.runPeerInboxAction(action)
    .catch((): PeerInboxActionResult => ({ ok: false, code: 'FAILED' }));
  await refresh();
  return result as PeerInboxActionResult<T>;
}

export function usePeerInbox(): { snapshot: PeerInboxSnapshot | null; act: typeof runPeerInboxAction } {
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const act = useCallback(runPeerInboxAction, []);
  return { snapshot, act };
}
