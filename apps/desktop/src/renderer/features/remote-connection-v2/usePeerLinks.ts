import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const POLL_MS = 2_000;

export interface PeerLinksState extends DeviceLinkPeerLinksSnapshot {
  takenAt: number;
}

const EMPTY: PeerLinksState = { links: [], relayRttMs: null, takenAt: 0 };

let peerLinksCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; snapshot: PeerLinksState }>();
subscribeDataOwnerGeneration(() => {
  peerLinksCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; snapshot: PeerLinksState }>();
});

function readCachedPeerLinks(api: object | undefined): PeerLinksState | null {
  if (!api) return null;
  const cached = peerLinksCacheByApi.get(api);
  return cached && isDataOwnerGenerationCurrent(cached.owner) ? cached.snapshot : null;
}

export function usePeerLinks(active: boolean, refresh: 'poll' | 'push' = 'poll'): PeerLinksState {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const [snapshot, setSnapshot] = useState<PeerLinksState>(() => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
    return readCachedPeerLinks(api) ?? EMPTY;
  });

  useEffect(() => {
    const api = window.electronAPI?.deviceLink;
    if (!api?.getPeerLinks) {
      setSnapshot(EMPTY);
      return undefined;
    }
    const cached = readCachedPeerLinks(api);
    if (!active) {
      if (!cached) setSnapshot(EMPTY);
      return undefined;
    }
    setSnapshot(cached ?? EMPTY);
    let alive = true;
    let pushedRevision = 0;
    const commit = (next: DeviceLinkPeerLinksSnapshot) => {
      if (!alive || !isDataOwnerGenerationCurrent(owner)) return;
      const stamped: PeerLinksState = { ...next, takenAt: Date.now() };
      peerLinksCacheByApi.set(api, { owner, snapshot: stamped });
      setSnapshot(stamped);
    };
    const pull = () => {
      if (refresh === 'poll' && document.visibilityState !== 'visible') return;
      const revision = pushedRevision;
      api.getPeerLinks().then(
        (next) => { if (revision === pushedRevision) commit(next); },
        () => undefined,
      );
    };
    const off = api.onPeerLinksChanged?.((next) => {
      pushedRevision += 1;
      commit(next);
    });
    pull();
    const timer = refresh === 'poll' ? setInterval(pull, POLL_MS) : undefined;
    return () => {
      alive = false;
      off?.();
      if (timer !== undefined) clearInterval(timer);
    };
  }, [active, owner, refresh]);

  return snapshot;
}
