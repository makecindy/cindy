import { parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';

export const PEER_RESTART_NOTICE_TTL_MS = 2 * 60_000;
export const MAX_TRACKED_RESTARTING_PEERS = 256;

interface RestartEntry {
  expiresAt: number;
  recovered: boolean;
}

export interface PeerRestartNoticeTracker {
  noteRestarting(peerId: string, aliases?: readonly string[]): void;
  noteRecovered(peerId: string, aliases?: readonly string[]): void;
  noteAuthorized(peerId: string, aliases?: readonly string[]): void;
  noteTerminallyClosed(peerId: string, aliases?: readonly string[]): void;
  isRestarting(key: string): boolean;
  wasRecentlyRestarted(key: string): boolean;
  onRecovered(key: string, listener: () => void): () => void;
  reset(): void;
}

function directKeys(peerId: string, aliases?: readonly string[]): string[] {
  const keys = new Set<string>();
  if (peerId) keys.add(peerId);
  if (aliases) {
    for (const alias of aliases) {
      if (alias) keys.add(alias);
    }
  }
  return [...keys];
}

export interface PeerRestartObservationEvent {
  type: 'restarting' | 'recovered' | 'terminally-closed';
  peer: string;
}

export interface PeerRestartClientObserver {
  onPeerStreamAccepted(peer: string | null | undefined): void;
  onLinkClose(peer: string | null | undefined, reason: unknown): void;
  onFrame(frame: { kind: string; src?: string; payload?: unknown }): boolean;
}

export function classifyPeerRestartLinkCloseReason(reason: unknown): 'restarting' | 'terminally-closed' | null {
  if (reason === 'shutdown') return 'restarting';
  if (reason === 'revoked' || reason === 'toggle-off' || reason === 'user') return 'terminally-closed';
  return null;
}

export function createPeerRestartClientObserver(
  emit: (event: PeerRestartObservationEvent) => void,
  isCurrent: () => boolean = () => true,
): PeerRestartClientObserver {
  const onLinkClose = (peer: string | null | undefined, reason: unknown): void => {
    if (!peer || !isCurrent()) return;
    const type = classifyPeerRestartLinkCloseReason(reason);
    if (type) emit({ type, peer });
  };
  return {
    onPeerStreamAccepted(peer) {
      if (!peer || !isCurrent()) return;
      emit({ type: 'recovered', peer });
    },
    onLinkClose,
    onFrame(frame) {
      if (frame.kind !== 'link-close') return false;
      const reason = (frame.payload as { reason?: unknown } | undefined)?.reason;
      onLinkClose(frame.src, reason);
      return true;
    },
  };
}

export function applyPeerRestartObservation(
  tracker: Pick<PeerRestartNoticeTracker, 'noteRestarting' | 'noteRecovered' | 'noteTerminallyClosed'>,
  event: PeerRestartObservationEvent,
): void {
  if (event.type === 'restarting') {
    tracker.noteRestarting(event.peer);
  } else if (event.type === 'recovered') {
    tracker.noteRecovered(event.peer);
  } else {
    tracker.noteTerminallyClosed(event.peer);
  }
}

export function createPeerRestartNoticeTracker(options?: {
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  getScope?: () => string;
}): PeerRestartNoticeTracker {
  const now = options?.now ?? (() => performance.now());
  const ttlMs = Math.max(1_000, options?.ttlMs ?? PEER_RESTART_NOTICE_TTL_MS);
  const maxEntries = Math.max(16, options?.maxEntries ?? MAX_TRACKED_RESTARTING_PEERS);
  const getScope = options?.getScope;

  const restarting = new Map<string, RestartEntry>();
  const recoveryListeners = new Map<string, Set<() => void>>();
  let trackedScope: string | undefined;

  const syncScope = (): void => {
    if (!getScope) return;
    const next = getScope();
    if (trackedScope !== undefined && next !== trackedScope) {
      restarting.clear();
      recoveryListeners.clear();
    }
    trackedScope = next;
  };

  const pruneExpired = (current: number): void => {
    for (const [key, entry] of restarting) {
      if (entry.expiresAt <= current) restarting.delete(key);
    }
  };

  const setRestartingKey = (key: string, expiresAt: number): void => {
    restarting.delete(key);
    restarting.set(key, { expiresAt, recovered: false });
    while (restarting.size > maxEntries) {
      const oldest = restarting.keys().next().value;
      if (oldest === undefined) break;
      restarting.delete(oldest);
    }
  };

  const markRecoveredKey = (key: string, current: number): boolean => {
    const entry = restarting.get(key);
    if (!entry) return false;
    if (entry.expiresAt <= current) {
      restarting.delete(key);
      return false;
    }
    if (entry.recovered) return false;
    entry.recovered = true;
    return true;
  };

  const deleteKeyAndSharePeers = (key: string): void => {
    restarting.delete(key);
    if (key.startsWith('share:')) {
      const shareId = key.slice('share:'.length);
      for (const existing of [...restarting.keys()]) {
        const parsed = parseProviderSharePeer(existing);
        if (parsed?.role === 'host' && parsed.shareId === shareId) {
          restarting.delete(existing);
        }
      }
    }
  };

  const hasEntry = (key: string, includeRecovered: boolean): boolean => {
    if (!key) return false;
    const current = now();
    const entry = restarting.get(key);
    if (entry) {
      if (entry.expiresAt <= current) {
        restarting.delete(key);
      } else if (includeRecovered || !entry.recovered) {
        return true;
      }
    }
    if (key.startsWith('share:')) {
      const shareId = key.slice('share:'.length);
      for (const [existing, existingEntry] of restarting) {
        if (existingEntry.expiresAt <= current) {
          restarting.delete(existing);
          continue;
        }
        if (!includeRecovered && existingEntry.recovered) continue;
        const parsed = parseProviderSharePeer(existing);
        if (parsed?.role === 'host' && parsed.shareId === shareId) return true;
      }
    }
    return false;
  };

  const fireRecoveredKey = (key: string): void => {
    const listeners = recoveryListeners.get(key);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  };

  return {
    noteRestarting(peerId, aliases) {
      syncScope();
      const current = now();
      pruneExpired(current);
      const expiresAt = current + ttlMs;
      for (const key of directKeys(peerId, aliases)) {
        setRestartingKey(key, expiresAt);
      }
    },

    noteRecovered(peerId, aliases) {
      syncScope();
      const current = now();
      const keys = directKeys(peerId, aliases);
      const fired = new Set<string>();
      const candidateShares = new Set<string>();
      const explicitShares: string[] = [];

      for (const key of keys) {
        if (key.startsWith('share:')) {
          explicitShares.push(key);
          continue;
        }
        const transitioned = markRecoveredKey(key, current);
        fired.add(key);
        fireRecoveredKey(key);
        const parsed = parseProviderSharePeer(key);
        if (parsed?.role === 'host' && transitioned) {
          candidateShares.add(`share:${parsed.shareId}`);
        }
      }

      if (peerId && !parseProviderSharePeer(peerId) && !peerId.startsWith('share:')) {
        const matchedPeers = new Set<string>();
        for (const existing of restarting.keys()) {
          const parsed = parseProviderSharePeer(existing);
          if (parsed?.role === 'host' && parsed.deviceId === peerId) {
            matchedPeers.add(existing);
          }
        }
        for (const listened of recoveryListeners.keys()) {
          const parsed = parseProviderSharePeer(listened);
          if (parsed?.role === 'host' && parsed.deviceId === peerId) {
            matchedPeers.add(listened);
          }
        }
        for (const key of matchedPeers) {
          const transitioned = markRecoveredKey(key, current);
          if (!fired.has(key)) {
            fired.add(key);
            fireRecoveredKey(key);
          }
          const parsed = parseProviderSharePeer(key);
          if (parsed?.role === 'host' && transitioned) {
            candidateShares.add(`share:${parsed.shareId}`);
          }
        }
      }

      for (const shareKey of explicitShares) {
        markRecoveredKey(shareKey, current);
        candidateShares.add(shareKey);
      }

      for (const shareKey of candidateShares) {
        if (!fired.has(shareKey) && !hasEntry(shareKey, false)) {
          fired.add(shareKey);
          fireRecoveredKey(shareKey);
        }
      }
    },

    noteAuthorized(peerId, aliases) {
      syncScope();
      for (const key of directKeys(peerId, aliases)) {
        restarting.delete(key);
      }
    },

    noteTerminallyClosed(peerId, aliases) {
      syncScope();
      for (const key of directKeys(peerId, aliases)) {
        if (key.startsWith('share:')) {
          deleteKeyAndSharePeers(key);
        } else {
          restarting.delete(key);
        }
      }
    },

    isRestarting(key) {
      syncScope();
      return hasEntry(key, false);
    },

    wasRecentlyRestarted(key) {
      syncScope();
      return hasEntry(key, true);
    },

    onRecovered(key, listener) {
      syncScope();
      if (!key) return () => {};
      let set = recoveryListeners.get(key);
      if (!set) {
        set = new Set();
        recoveryListeners.set(key, set);
      }
      set.add(listener);
      return () => {
        const current = recoveryListeners.get(key);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) recoveryListeners.delete(key);
      };
    },

    reset() {
      trackedScope = getScope?.();
      restarting.clear();
      recoveryListeners.clear();
    },
  };
}

export interface ReceivedShareRestartRow {
  shareId: string;
  status: string;
  hostDeviceId?: string | null;
  hostDeviceOnline?: boolean;
  hostOnline?: boolean;
}

export function reconcileReceivedShareRestartState(
  tracker: Pick<PeerRestartNoticeTracker, 'noteRecovered' | 'noteTerminallyClosed'>,
  lastObservedShareOnline: Map<string, boolean>,
  usableShares: readonly ReceivedShareRestartRow[],
  retainedShares: readonly ReceivedShareRestartRow[],
  confirmedShareIds: ReadonlySet<string> | null = null,
): void {
  const retainedIds = new Set<string>();
  const usableIds = new Set<string>();
  for (const share of usableShares) usableIds.add(share.shareId);

  for (const share of retainedShares) {
    retainedIds.add(share.shareId);
    const shareKey = `share:${share.shareId}`;
    const hostPeer = share.hostDeviceId ? providerShareHostPeer(share.shareId, share.hostDeviceId) : undefined;
    const aliases = hostPeer ? [hostPeer] : undefined;
    if (share.status !== 'active') {
      lastObservedShareOnline.delete(share.shareId);
      tracker.noteTerminallyClosed(shareKey, aliases);
      continue;
    }
    if (!usableIds.has(share.shareId)) continue;
    const online = (share.hostDeviceOnline ?? share.hostOnline) === true;
    const prev = lastObservedShareOnline.get(share.shareId);
    lastObservedShareOnline.set(share.shareId, online);
    if (prev === false && online) {
      tracker.noteRecovered(shareKey, aliases);
    }
  }

  if (confirmedShareIds !== null) {
    for (const shareId of [...lastObservedShareOnline.keys()]) {
      if (!retainedIds.has(shareId) && !confirmedShareIds.has(shareId)) {
        lastObservedShareOnline.delete(shareId);
        tracker.noteTerminallyClosed(`share:${shareId}`);
      }
    }
  }
}
