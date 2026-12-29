import { useCallback, useSyncExternalStore } from 'react';

import type { PeerInboxAction, PeerInboxActionResult, PeerInboxSnapshot } from '@/../shared/peerInbox';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

let current: PeerInboxSnapshot | null = null;
let owner = getDataOwnerGeneration();
let loading: Promise<void> | null = null;
let stale = false;
let refreshEpoch = 0;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

function reset(): void {
  refreshEpoch += 1;
  owner = getDataOwnerGeneration();
  current = null;
  loading = null;
  stale = false;
  listeners.forEach(listener => listener());
}

function refresh(): Promise<void> {
  if (owner !== getDataOwnerGeneration()) reset();
  if (!owner.dataOwnerId) return Promise.resolve();
  if (loading) {
    stale = true;
    return loading;
  }
  const requestOwner = owner;
  const requestEpoch = refreshEpoch;
  const flightRef: { promise?: Promise<void> } = {};
  const flight = (async () => {
    try {
      do {
        stale = false;
        const snapshot = await window.electronAPI.getPeerInboxSnapshot().catch(() => null);
        if (snapshot && refreshEpoch === requestEpoch && owner === requestOwner && getDataOwnerGeneration() === requestOwner) {
          current = snapshot;
          listeners.forEach(listener => listener());
        }
      } while (stale && refreshEpoch === requestEpoch && owner === requestOwner && getDataOwnerGeneration() === requestOwner);
    } finally {
      if (loading === flightRef.promise) loading = null;
    }
  })();
  flightRef.promise = flight;
  loading = flight;
  return flight;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribe) {
    const offChanged = window.electronAPI.onPeerInboxChanged(() => void refresh());
    const offOwner = subscribeDataOwnerGeneration(() => {
      reset();
      void refresh();
    });
    unsubscribe = () => { offChanged(); offOwner(); };
    void refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = null;
      reset();
    }
  };
}

const read = () => owner === getDataOwnerGeneration() ? current : null;

export async function runPeerInboxAction<T = unknown>(action: PeerInboxAction): Promise<PeerInboxActionResult<T>> {
  const requestOwner = getDataOwnerGeneration();
  if (!requestOwner.dataOwnerId) return { ok: false, code: 'UNAVAILABLE' };
  const result = await window.electronAPI.runPeerInboxAction(action)
    .catch((): PeerInboxActionResult => ({ ok: false, code: 'FAILED' }));
  if (getDataOwnerGeneration() !== requestOwner) return { ok: false, code: 'UNAVAILABLE' };
  if (listeners.size > 0) await refresh();
  if (getDataOwnerGeneration() !== requestOwner) return { ok: false, code: 'UNAVAILABLE' };
  return result as PeerInboxActionResult<T>;
}

export function usePeerInbox(): { snapshot: PeerInboxSnapshot | null; act: typeof runPeerInboxAction } {
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const renderOwner = getDataOwnerGeneration();
  const act = useCallback(<T = unknown,>(action: PeerInboxAction): Promise<PeerInboxActionResult<T>> => {
    if (renderOwner !== getDataOwnerGeneration()) return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    return runPeerInboxAction<T>(action);
  }, [renderOwner]);
  return { snapshot, act };
}
