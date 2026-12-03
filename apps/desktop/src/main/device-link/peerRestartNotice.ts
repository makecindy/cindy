import { parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';

/**
 * In-memory tracker for peers that recently sent a graceful shutdown notice
 * (`link-close` with `reason: 'shutdown'`).
 *
 * Pure module (Desktop + Node Host friendly, zero Electron dependency):
 * - Bounded in size (LRU eviction) and TTL (`PEER_RESTART_NOTICE_TTL_MS`).
 * - Maps scoped provider-share host peers (`providerShareHostPeer(shareId, deviceId)`)
 *   to their logical share route (`share:<shareId>`) as well, without broadcasting or
 *   leaking identities across accounts.
 * - Cleared immediately on peer recovery (`presence-changed(online)`,
 *   `link-accept`, or successful probe), on terminal close (`revoked`,
 *   `toggle-off`, `user`), or on account boundary / link teardown.
 */

export const PEER_RESTART_NOTICE_TTL_MS = 2 * 60_000;
export const MAX_TRACKED_RESTARTING_PEERS = 256;

interface RestartEntry {
  expiresAt: number;
  /**
   * True once the peer has come back online or re-accepted a link.
   * Separating `recovered` from deletion lets waiters wake immediately (and stops
   * `beforeSend` from blocking healthy sends) while keeping post-restart grant
   * recovery (`wasRecentlyRestarted`) eligible until a valid poll/caps succeeds
   * or the TTL / terminal close clears it.
   */
  recovered: boolean;
}

export interface PeerRestartNoticeTracker {
  /** Record that a peer initiated a graceful shutdown (likely restarting). */
  noteRestarting(peerId: string, aliases?: readonly string[]): void;
  /** Mark peer as back online and immediately wake any listeners waiting on it (keeps `wasRecentlyRestarted` until authorized or TTL). */
  noteRecovered(peerId: string, aliases?: readonly string[]): void;
  /** Clear remaining post-restart grant-recovery grace once an authorized poll/caps succeeds. */
  noteAuthorized(peerId: string, aliases?: readonly string[]): void;
  /** Clear restart state on intentional/terminal close (revoked, toggle-off, user, share paused/removed). */
  noteTerminallyClosed(peerId: string, aliases?: readonly string[]): void;
  /** True while the peer is still down/restarting (unexpired shutdown notice and not yet reconnected). */
  isRestarting(key: string): boolean;
  /** True while an unexpired restart notice exists (including just after reconnect, before authorized poll/caps succeeds). */
  wasRecentlyRestarted(key: string): boolean;
  /** Subscribe to an immediate wakeup when `key` comes back online. Returns unsubscribe. */
  onRecovered(key: string, listener: () => void): () => void;
  /** Reset all state and listeners on link teardown / account switch. */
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

export function createPeerRestartNoticeTracker(options?: {
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}): PeerRestartNoticeTracker {
  const now = options?.now ?? (() => performance.now());
  const ttlMs = Math.max(1_000, options?.ttlMs ?? PEER_RESTART_NOTICE_TTL_MS);
  const maxEntries = Math.max(16, options?.maxEntries ?? MAX_TRACKED_RESTARTING_PEERS);

  const restarting = new Map<string, RestartEntry>();
  const recoveryListeners = new Map<string, Set<() => void>>();

  const pruneExpired = (current: number): void => {
    for (const [key, entry] of restarting) {
      if (entry.expiresAt <= current) restarting.delete(key);
    }
  };

  const setRestartingKey = (key: string, expiresAt: number): void => {
    // Refresh insertion order for LRU eviction.
    restarting.delete(key);
    restarting.set(key, { expiresAt, recovered: false });
    while (restarting.size > maxEntries) {
      const oldest = restarting.keys().next().value;
      if (oldest === undefined) break;
      restarting.delete(oldest);
    }
  };

  const markRecoveredKey = (key: string, current: number): void => {
    const entry = restarting.get(key);
    if (!entry) return;
    if (entry.expiresAt <= current) {
      restarting.delete(key);
      return;
    }
    entry.recovered = true;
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
    // For `share:<shareId>`, also check if any scoped host peer for that share matches.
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
        // Recovery wakeups are best-effort hints; a failing listener must not break others.
      }
    }
  };

  return {
    noteRestarting(peerId, aliases) {
      const current = now();
      pruneExpired(current);
      const expiresAt = current + ttlMs;
      for (const key of directKeys(peerId, aliases)) {
        setRestartingKey(key, expiresAt);
      }
    },

    noteRecovered(peerId, aliases) {
      const current = now();
      const keys = directKeys(peerId, aliases);
      const fired = new Set<string>();
      for (const key of keys) {
        markRecoveredKey(key, current);
        fired.add(key);
        fireRecoveredKey(key);
        const parsed = parseProviderSharePeer(key);
        if (parsed?.role === 'host') {
          const shareKey = `share:${parsed.shareId}`;
          if (!fired.has(shareKey)) {
            fired.add(shareKey);
            fireRecoveredKey(shareKey);
          }
        }
      }
      // If a raw deviceId recovered, also mark/wake any scoped share-host peer
      // whose underlying host deviceId matches, plus notify listeners on `share:<shareId>`.
      if (peerId && !parseProviderSharePeer(peerId) && !peerId.startsWith('share:')) {
        const matchedPeers = new Set<string>();
        const shareListeners = new Set<string>();
        for (const existing of restarting.keys()) {
          const parsed = parseProviderSharePeer(existing);
          if (parsed?.role === 'host' && parsed.deviceId === peerId) {
            matchedPeers.add(existing);
            shareListeners.add(`share:${parsed.shareId}`);
          }
        }
        for (const listened of recoveryListeners.keys()) {
          const parsed = parseProviderSharePeer(listened);
          if (parsed?.role === 'host' && parsed.deviceId === peerId) {
            matchedPeers.add(listened);
            shareListeners.add(`share:${parsed.shareId}`);
          }
        }
        for (const key of matchedPeers) {
          markRecoveredKey(key, current);
          if (!fired.has(key)) {
            fired.add(key);
            fireRecoveredKey(key);
          }
        }
        for (const shareKey of shareListeners) {
          if (!fired.has(shareKey)) {
            fired.add(shareKey);
            fireRecoveredKey(shareKey);
          }
        }
      }
    },

    noteAuthorized(peerId, aliases) {
      // Clear only the concrete peer(s) that succeeded poll/caps; sibling
      // executors serving the same logical share keep their own restart state.
      for (const key of directKeys(peerId, aliases)) {
        restarting.delete(key);
      }
    },

    noteTerminallyClosed(peerId, aliases) {
      for (const key of directKeys(peerId, aliases)) {
        if (key.startsWith('share:')) {
          deleteKeyAndSharePeers(key);
        } else {
          restarting.delete(key);
        }
      }
    },

    isRestarting(key) {
      return hasEntry(key, false);
    },

    wasRecentlyRestarted(key) {
      return hasEntry(key, true);
    },

    onRecovered(key, listener) {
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

/**
 * Reconcile received-share online/removal observations into `PeerRestartNoticeTracker`.
 *
 * Uses both the usable view (`getReceivedShares()`) and the retained view
 * (`getReceivedShares({ retainUnavailable: true })`) so a transient directory REST
 * outage (`listUnavailable`) never mimics an authoritative share removal and clears
 * an active executor's restart recovery grace.
 */
export function reconcileReceivedShareRestartState(
  tracker: Pick<PeerRestartNoticeTracker, 'noteRecovered' | 'noteTerminallyClosed'>,
  lastObservedShareOnline: Map<string, boolean>,
  usableShares: readonly ReceivedShareRestartRow[],
  retainedShares: readonly ReceivedShareRestartRow[],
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
    // Retained active share currently masked by transient REST list unavailability:
    // keep existing restart/recovery state intact until an authoritative list returns.
    if (!usableIds.has(share.shareId)) continue;
    const online = (share.hostDeviceOnline ?? share.hostOnline) === true;
    const prev = lastObservedShareOnline.get(share.shareId);
    lastObservedShareOnline.set(share.shareId, online);
    if (prev === false && online) {
      tracker.noteRecovered(shareKey, aliases);
    }
  }

  for (const shareId of [...lastObservedShareOnline.keys()]) {
    if (!retainedIds.has(shareId)) {
      lastObservedShareOnline.delete(shareId);
      tracker.noteTerminallyClosed(`share:${shareId}`);
    }
  }
}
