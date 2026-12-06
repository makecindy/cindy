/**
 * Hysteresis-gated seamless upgrade controller for V1 Device-Link provider shares
 * that have moved onto Agent-Net (linked shares).
 *
 * When a linked share is temporarily holding an open or recovering Device Link
 * (e.g. startup race, host restart, or transient Agent-Net outage) — even with
 * active outbound subscriptions — this controller waits until the Agent-Net
 * transport has stayed continuously healthy for the stability window, verifies
 * that the old Device Link has drained all queued frames and in-flight requests,
 * pre-establishes the Agent-Net session, and triggers `openLink` so sessionRouting
 * hands off atomically and retires the old Device Link.
 *
 * Anti-flap protection: if an upgraded session drops rapidly (< 30s), the
 * stability window widens progressively (5s -> 15s -> 30s -> 60s) and resets
 * once a session stays live for >= 60s.
 *
 * Pure state machine with no Electron dependency; all platform checks are injected.
 */

export const LINKED_UPGRADE_STABILITY_LADDER_MS = [5_000, 15_000, 30_000, 60_000] as const;
export const LINKED_UPGRADE_FLAP_THRESHOLD_MS = 30_000;
export const LINKED_UPGRADE_FLAP_RESET_MS = 60_000;
export const LINKED_UPGRADE_DRAIN_RETRY_MS = 2_000;
export const LINKED_UPGRADE_FAILURE_LADDER_MS = [15_000, 30_000, 60_000] as const;
const MAX_TRACKED_PEERS = 512;

export interface LinkedShareUpgradeDeps {
  /** Peer is a migrated linked-share host/executor, owner is active, not revoked/disabled, and its linked Agent-Net socket is currently open. */
  isEligiblePeer(peer: string): boolean;
  /** Outbound control link already lives on the Agent-Net session. */
  isOnSession(peer: string): boolean;
  /** Authenticated Agent-Net session handle is already live for this peer. */
  isSessionAvailable(peer: string): boolean;
  /** Old Device Link currently holds a ready or recovering control link for this peer. */
  hasOldDeviceLink(peer: string): boolean;
  /** Old Device Link has no queued reliable frames and no in-flight requests. */
  isOldDeviceLinkDrained(peer: string): boolean;
  /** Per-peer explicit close/revoke generation fence (index.ts openLinkCloseEpochs). */
  getCloseEpoch(peer: string): number;
  /** Dial and wait for the Agent-Net session without disturbing the existing Device Link. */
  prepareSession(peer: string): Promise<void>;
  /** Re-open control link (goes through sessionRouting handoff when session is ready and old DL is drained). */
  openLink(peer: string): Promise<void>;
  now?: () => number;
  log?: { debug(message: string): void; info(message: string): void };
}

interface PeerUpgradeEntry {
  healthySince: number | null;
  upgradedAt: number | null;
  flapLevel: number;
  failureStreak: number;
  cooldownUntil: number;
  inFlight: boolean;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface LinkedShareUpgradeController {
  noteSocketReady(peer: string): void;
  noteSocketClosed(peer: string): void;
  noteUpgraded(peer: string): void;
  notePeerDrained(peer: string): void;
  canUpgradeOnBackgroundInvoke(peer: string): boolean;
  cancelPeer(peer: string): void;
  reset(): void;
  dispose(): void;
}

export function createLinkedShareUpgradeController(deps: LinkedShareUpgradeDeps): LinkedShareUpgradeController {
  const now = deps.now ?? (() => performance.now());
  const peers = new Map<string, PeerUpgradeEntry>();
  let disposed = false;

  const stabilityWindowMs = (entry: PeerUpgradeEntry): number =>
    LINKED_UPGRADE_STABILITY_LADDER_MS[Math.min(entry.flapLevel, LINKED_UPGRADE_STABILITY_LADDER_MS.length - 1)];

  const failureCooldownMs = (streak: number): number =>
    LINKED_UPGRADE_FAILURE_LADDER_MS[Math.min(Math.max(0, streak - 1), LINKED_UPGRADE_FAILURE_LADDER_MS.length - 1)];

  const clearTimer = (entry: PeerUpgradeEntry): void => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const getOrCreate = (peer: string): PeerUpgradeEntry => {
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

  const scheduleCheck = (peer: string, entry: PeerUpgradeEntry, delayMs: number): void => {
    if (disposed) return;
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

  const attemptUpgrade = async (peer: string, entry: PeerUpgradeEntry): Promise<void> => {
    if (disposed || entry.inFlight) return;
    if (!deps.isEligiblePeer(peer) || deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer)) {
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
      scheduleCheck(peer, entry, LINKED_UPGRADE_DRAIN_RETRY_MS);
      return;
    }

    const gen = entry.generation;
    const closeEpoch = deps.getCloseEpoch(peer);
    entry.inFlight = true;
    clearTimer(entry);
    try {
      if (!deps.isSessionAvailable(peer)) {
        await deps.prepareSession(peer);
      }
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen || deps.getCloseEpoch(peer) !== closeEpoch) return;
      if (!deps.isEligiblePeer(peer) || deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer)) return;
      if (!deps.isSessionAvailable(peer)) {
        entry.failureStreak += 1;
        entry.cooldownUntil = now() + failureCooldownMs(entry.failureStreak);
        scheduleCheck(peer, entry, entry.cooldownUntil - now());
        return;
      }
      // Re-check drain after async session preparation so newly started in-flight work on old DL is never disrupted.
      if (!deps.isOldDeviceLinkDrained(peer)) {
        scheduleCheck(peer, entry, LINKED_UPGRADE_DRAIN_RETRY_MS);
        return;
      }
      deps.log?.info(`upgrading linked share ${peer.slice(0, 24)} from Device Link to Agent-Net session`);
      await deps.openLink(peer);
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen || deps.getCloseEpoch(peer) !== closeEpoch) return;
      if (deps.isOnSession(peer)) {
        entry.upgradedAt = now();
        entry.failureStreak = 0;
        entry.cooldownUntil = 0;
      } else {
        entry.failureStreak += 1;
        entry.cooldownUntil = now() + failureCooldownMs(entry.failureStreak);
        if (deps.isEligiblePeer(peer) && deps.hasOldDeviceLink(peer)) {
          scheduleCheck(peer, entry, entry.cooldownUntil - now());
        }
      }
    } catch (error) {
      if (disposed || peers.get(peer) !== entry || entry.generation !== gen || deps.getCloseEpoch(peer) !== closeEpoch) return;
      entry.failureStreak += 1;
      entry.cooldownUntil = now() + failureCooldownMs(entry.failureStreak);
      deps.log?.debug(`linked share upgrade deferred for ${peer.slice(0, 24)}: ${error instanceof Error ? error.message : String(error)}`);
      if (deps.isEligiblePeer(peer) && !deps.isOnSession(peer) && deps.hasOldDeviceLink(peer)) {
        scheduleCheck(peer, entry, entry.cooldownUntil - now());
      }
    } finally {
      entry.inFlight = false;
      // If a newer generation became ready while this superseded attempt was awaiting (e.g.
      // socket closed & reopened mid-prepareSession), restore scheduling so subscription-only
      // peers are never left stranded on old Device Link.
      if (!disposed && peers.get(peer) === entry && entry.generation !== gen && entry.healthySince !== null
        && entry.timer === null && deps.isEligiblePeer(peer) && !deps.isOnSession(peer) && deps.hasOldDeviceLink(peer)) {
        const t = now();
        scheduleCheck(peer, entry, Math.max(stabilityWindowMs(entry) - (t - entry.healthySince), entry.cooldownUntil - t));
      }
    }
  };

  return {
    noteSocketReady(peer) {
      if (disposed || !deps.isEligiblePeer(peer)) return;
      const entry = getOrCreate(peer);
      if (entry.healthySince === null) entry.healthySince = now();
      if (deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer) || entry.inFlight) return;
      const t = now();
      const remaining = Math.max(
        stabilityWindowMs(entry) - (t - entry.healthySince),
        entry.cooldownUntil - t,
      );
      scheduleCheck(peer, entry, remaining);
    },

    noteSocketClosed(peer) {
      const entry = peers.get(peer);
      if (!entry) return;
      clearTimer(entry);
      entry.generation += 1;
      entry.healthySince = null;
      if (entry.upgradedAt !== null) {
        const livedMs = now() - entry.upgradedAt;
        if (livedMs < LINKED_UPGRADE_FLAP_THRESHOLD_MS) {
          entry.flapLevel = Math.min(entry.flapLevel + 1, LINKED_UPGRADE_STABILITY_LADDER_MS.length - 1);
        } else if (livedMs >= LINKED_UPGRADE_FLAP_RESET_MS) {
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
      if (!deps.isEligiblePeer(peer) || deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer)) return;
      if (!deps.isOldDeviceLinkDrained(peer)) return;
      const t = now();
      if (t - entry.healthySince < stabilityWindowMs(entry) || t < entry.cooldownUntil) return;
      scheduleCheck(peer, entry, 0);
    },

    canUpgradeOnBackgroundInvoke(peer) {
      if (disposed || !deps.isEligiblePeer(peer) || deps.isOnSession(peer) || !deps.hasOldDeviceLink(peer)) return false;
      if (!deps.isOldDeviceLinkDrained(peer)) return false;
      const entry = getOrCreate(peer);
      if (entry.inFlight) return false;
      const t = now();
      if (entry.healthySince === null) {
        entry.healthySince = t;
        scheduleCheck(peer, entry, stabilityWindowMs(entry));
        return false;
      }
      if (t - entry.healthySince < stabilityWindowMs(entry)) {
        if (entry.timer === null) scheduleCheck(peer, entry, stabilityWindowMs(entry) - (t - entry.healthySince));
        return false;
      }
      if (t < entry.cooldownUntil) return false;
      // Record a bounded pacing cooldown so repeated synchronous background invokes cannot stampede handoff.
      entry.cooldownUntil = t + LINKED_UPGRADE_FAILURE_LADDER_MS[0];
      return true;
    },

    cancelPeer(peer) {
      const entry = peers.get(peer);
      if (!entry) return;
      clearTimer(entry);
      entry.generation += 1;
      peers.delete(peer);
    },

    reset() {
      for (const entry of peers.values()) {
        clearTimer(entry);
        entry.generation += 1;
      }
      peers.clear();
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
