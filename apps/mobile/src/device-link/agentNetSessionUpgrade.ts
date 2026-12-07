/**
 * Hysteresis-gated seamless upgrade controller for Mobile same-account peers
 * that fell back to Legacy Device Link V1 (or pre-session frames) under weak
 * networks and later establish a live Agent-Net Session v2.
 *
 * When a peer already holds an open or recovering Device Link control link,
 * `outboundOnSession` intentionally stays false until the old stream drains and
 * a fresh `openLink` hands off cleanly via `routeSessionPeers`. Without this
 * controller, a phone that opened a peer while Agent-Net was still connecting
 * on a slow/lossy link stays pinned to Legacy V1 indefinitely.
 *
 * Anti-flap & weak-network protections:
 * - Waits for the Agent-Net session to remain continuously live for a stability
 *   window before attempting handoff (10s -> 30s -> 60s -> 120s).
 * - Only runs in the foreground, only for eligible same-account peers that
 *   already have an old Device Link open/recovering, and only once the old
 *   Device Link send queue and pending requests are completely drained.
 * - If an upgraded session drops rapidly (< 30s), widens the stability ladder;
 *   resets once a session stays live for >= 60s or on an explicit route change.
 * - Failed handoff attempts back off progressively (15s -> 30s -> 60s -> 120s)
 *   so weak links never suffer reconnect storms.
 */

export const MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS = [10_000, 30_000, 60_000, 120_000] as const;
export const MOBILE_SESSION_UPGRADE_FLAP_THRESHOLD_MS = 30_000;
export const MOBILE_SESSION_UPGRADE_FLAP_RESET_MS = 60_000;
export const MOBILE_SESSION_UPGRADE_DRAIN_RETRY_MS = 2_000;
export const MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS = [15_000, 30_000, 60_000, 120_000] as const;
const MAX_TRACKED_PEERS = 256;

export interface MobileAgentNetSessionUpgradeDeps {
  /** App is active in foreground and not tearing down for background release. */
  isForeground(): boolean;
  /** Same-account peer is currently eligible for upgrade (Agent-Net active, not revoked/unresponsive/disabled/closed). */
  isEligiblePeer(peer: string): boolean;
  /** Outbound control link already lives on Agent-Net Session v2. */
  isOnSession(peer: string): boolean;
  /** Authenticated Agent-Net session handle is currently live for this peer. */
  isSessionAvailable(peer: string): boolean;
  /** Old Device Link currently holds a ready or recovering outbound control link for this peer. */
  hasOldDeviceLink(peer: string): boolean;
  /** Old Device Link has zero queued reliable frames and zero in-flight requests for this peer. */
  isOldDeviceLinkDrained(peer: string): boolean;
  /** Per-peer explicit user-close epoch fence. */
  getCloseEpoch(peer: string): number;
  /** Performs an atomic refresh openLink that hands off via routeSessionPeers when drained. */
  upgradeLink(peer: string): Promise<void>;
  now?: () => number;
  log?: { debug(message: string): void; info(message: string): void };
}

interface PeerUpgradeState {
  healthySince: number | null;
  upgradedAt: number | null;
  flapLevel: number;
  failureStreak: number;
  cooldownUntil: number;
  inFlight: boolean;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface MobileAgentNetSessionUpgradeController {
  noteSessionReady(peer: string): void;
  noteSessionClosed(peer: string): void;
  noteUpgraded(peer: string): void;
  notePeerDrained(peer: string): void;
  noteForeground(): void;
  noteBackground(): void;
  noteNetworkChanged(): void;
  cancelPeer(peer: string): void;
  dispose(): void;
}

export function createMobileAgentNetSessionUpgradeController(
  deps: MobileAgentNetSessionUpgradeDeps,
): MobileAgentNetSessionUpgradeController {
  const now = deps.now ?? (() => performance.now());
  const peers = new Map<string, PeerUpgradeState>();
  let disposed = false;

  const stabilityWindowMs = (entry: PeerUpgradeState): number =>
    MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[
      Math.min(entry.flapLevel, MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS.length - 1)
    ];

  const failureCooldownMs = (streak: number): number =>
    MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[
      Math.min(Math.max(0, streak - 1), MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS.length - 1)
    ];

  const clearTimer = (entry: PeerUpgradeState): void => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const getOrCreate = (peer: string): PeerUpgradeState => {
    let entry = peers.get(peer);
    if (!entry) {
      if (peers.size >= MAX_TRACKED_PEERS) {
        const oldestKey = peers.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = peers.get(oldestKey);
          if (oldest) clearTimer(oldest);
          peers.delete(oldestKey);
        }
      }
      entry = {
        healthySince: null,
        upgradedAt: null,
        flapLevel: 0,
        failureStreak: 0,
        cooldownUntil: 0,
        inFlight: false,
        generation: 0,
        timer: null,
      };
      peers.set(peer, entry);
    }
    return entry;
  };

  const scheduleCheck = (peer: string, entry: PeerUpgradeState, delayMs: number): void => {
    if (disposed || !deps.isForeground()) return;
    clearTimer(entry);
    const clamped = Math.max(0, Math.ceil(delayMs));
    const gen = entry.generation;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen) return;
      void attemptUpgrade(peer, entry);
    }, clamped);
    (entry.timer as { unref?: () => void }).unref?.();
  };

  const canConsider = (peer: string): boolean =>
    !disposed
    && deps.isForeground()
    && deps.isEligiblePeer(peer)
    && !deps.isOnSession(peer)
    && deps.isSessionAvailable(peer)
    && deps.hasOldDeviceLink(peer);

  const attemptUpgrade = async (peer: string, entry: PeerUpgradeState): Promise<void> => {
    if (disposed || entry.inFlight) return;
    if (!canConsider(peer)) {
      clearTimer(entry);
      return;
    }
    const t = now();
    if (entry.healthySince === null) entry.healthySince = t;
    const waitStability = stabilityWindowMs(entry) - (t - entry.healthySince);
    if (waitStability > 0) {
      scheduleCheck(peer, entry, waitStability);
      return;
    }
    const waitCooldown = entry.cooldownUntil - t;
    if (waitCooldown > 0) {
      scheduleCheck(peer, entry, waitCooldown);
      return;
    }
    if (!deps.isOldDeviceLinkDrained(peer)) {
      scheduleCheck(peer, entry, MOBILE_SESSION_UPGRADE_DRAIN_RETRY_MS);
      return;
    }

    const gen = entry.generation;
    const closeEpoch = deps.getCloseEpoch(peer);
    entry.inFlight = true;
    clearTimer(entry);
    try {
      deps.log?.info(`upgrading peer ${peer.slice(0, 8)} from legacy Device Link to Agent-Net session`);
      await deps.upgradeLink(peer);
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen || deps.getCloseEpoch(peer) !== closeEpoch) return;
      if (deps.isOnSession(peer)) {
        entry.upgradedAt = now();
        entry.failureStreak = 0;
        entry.cooldownUntil = 0;
      } else {
        entry.failureStreak += 1;
        entry.cooldownUntil = now() + failureCooldownMs(entry.failureStreak);
        if (canConsider(peer)) {
          scheduleCheck(peer, entry, entry.cooldownUntil - now());
        }
      }
    } catch (error) {
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen || deps.getCloseEpoch(peer) !== closeEpoch) return;
      entry.failureStreak += 1;
      entry.cooldownUntil = now() + failureCooldownMs(entry.failureStreak);
      deps.log?.debug(
        `agent-net session upgrade deferred for ${peer.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (canConsider(peer)) {
        scheduleCheck(peer, entry, entry.cooldownUntil - now());
      }
    } finally {
      entry.inFlight = false;
      if (
        !disposed
        && peers.get(peer) === entry
        && entry.generation !== gen
        && entry.healthySince !== null
        && entry.timer === null
        && canConsider(peer)
      ) {
        const current = now();
        scheduleCheck(
          peer,
          entry,
          Math.max(stabilityWindowMs(entry) - (current - entry.healthySince), entry.cooldownUntil - current),
        );
      }
    }
  };

  return {
    noteSessionReady(peer) {
      if (disposed || !deps.isEligiblePeer(peer) || !deps.isSessionAvailable(peer)) return;
      const entry = getOrCreate(peer);
      if (entry.healthySince === null) entry.healthySince = now();
      if (!deps.isForeground() || deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer) || entry.inFlight) return;
      const t = now();
      const remaining = Math.max(
        stabilityWindowMs(entry) - (t - entry.healthySince),
        entry.cooldownUntil - t,
      );
      scheduleCheck(peer, entry, remaining);
    },

    noteSessionClosed(peer) {
      const entry = peers.get(peer);
      if (!entry) return;
      clearTimer(entry);
      entry.generation += 1;
      entry.healthySince = null;
      if (entry.upgradedAt !== null) {
        const livedMs = now() - entry.upgradedAt;
        if (livedMs < MOBILE_SESSION_UPGRADE_FLAP_THRESHOLD_MS) {
          entry.flapLevel = Math.min(entry.flapLevel + 1, MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS.length - 1);
        } else if (livedMs >= MOBILE_SESSION_UPGRADE_FLAP_RESET_MS) {
          entry.flapLevel = 0;
        }
        entry.upgradedAt = null;
      }
    },

    noteUpgraded(peer) {
      if (disposed) return;
      const entry = getOrCreate(peer);
      clearTimer(entry);
      entry.upgradedAt = now();
      entry.failureStreak = 0;
      entry.cooldownUntil = 0;
    },

    notePeerDrained(peer) {
      if (disposed) return;
      const entry = peers.get(peer);
      if (!entry || entry.inFlight || entry.healthySince === null) return;
      if (!canConsider(peer) || !deps.isOldDeviceLinkDrained(peer)) return;
      const t = now();
      if (t - entry.healthySince < stabilityWindowMs(entry) || t < entry.cooldownUntil) return;
      scheduleCheck(peer, entry, 0);
    },

    noteForeground() {
      if (disposed || !deps.isForeground()) return;
      const t = now();
      for (const [peer, entry] of peers) {
        if (entry.inFlight || entry.healthySince === null || !canConsider(peer)) continue;
        const remaining = Math.max(
          stabilityWindowMs(entry) - (t - entry.healthySince),
          entry.cooldownUntil - t,
        );
        scheduleCheck(peer, entry, remaining);
      }
    },

    noteBackground() {
      for (const entry of peers.values()) {
        clearTimer(entry);
        entry.generation += 1;
      }
    },

    noteNetworkChanged() {
      if (disposed) return;
      const t = now();
      for (const [peer, entry] of peers) {
        entry.flapLevel = 0;
        entry.failureStreak = 0;
        entry.cooldownUntil = 0;
        if (entry.inFlight || entry.healthySince === null || !canConsider(peer)) continue;
        scheduleCheck(peer, entry, Math.max(0, stabilityWindowMs(entry) - (t - entry.healthySince)));
      }
    },

    cancelPeer(peer) {
      const entry = peers.get(peer);
      if (!entry) return;
      clearTimer(entry);
      entry.generation += 1;
      entry.healthySince = null;
      entry.upgradedAt = null;
    },

    dispose() {
      disposed = true;
      for (const entry of peers.values()) {
        clearTimer(entry);
        entry.generation += 1;
      }
      peers.clear();
    },
  };
}
