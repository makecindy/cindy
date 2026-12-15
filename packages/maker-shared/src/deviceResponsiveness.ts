export type BreakerAcquireDecision = 'allow' | 'probe' | 'reject';

export interface BreakerSendSlot {
  decision: BreakerAcquireDecision;
  generation: number;
  cohort: number;
}

export type BreakerSettleOutcome =
  | 'responded'
  | 'timeout'
  | 'inconclusive';

export const BREAKER_FAILURE_THRESHOLD = 3;
export const BREAKER_PROBE_BACKOFF_BASE_MS = 10_000;
export const BREAKER_PROBE_BACKOFF_MAX_MS = 120_000;

export function isPresenceValueEligible(available: boolean | undefined): boolean {
  return available !== false;
}

export function isPresenceEligibleForRemoteRequest(
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
): boolean {
  return isPresenceValueEligible(availabilityByDevice.get(deviceId));
}

export interface DeviceResponsivenessBreakerOptions {
  failureThreshold?: number;
  probeBackoffBaseMs?: number;
  probeBackoffMaxMs?: number;
  now?: () => number;
  onOpenChanged?: (deviceId: string, open: boolean) => void;
}

export interface ExpediteProbeOptions {
  preserveBackoff?: boolean;
  minIntervalMs?: number;
}

export interface DeviceResponsivenessBreaker {
  createCohort(deviceId: string): number;
  acquire(deviceId: string, cohort?: number, options?: { allowProbe?: boolean }): BreakerSendSlot;
  settle(deviceId: string, slot: BreakerSendSlot, outcome: BreakerSettleOutcome): void;
  isOpen(deviceId: string): boolean;
  clear(deviceId: string): void;
  probeDue(deviceId: string): boolean;
  expediteProbe(deviceId: string, options?: ExpediteProbeOptions): boolean;
  resetAll(): void;
}

interface DeviceBreakerState {
  consecutiveTimeouts: number;
  open: boolean;
  openedAt: number;
  probeBackoffMs: number;
  probeInFlight: boolean;
  pendingExpedite: boolean;
  pendingExpeditePreserveBackoff: boolean;
  lastProbeFailedAt: number;
}

export function createDeviceResponsivenessBreaker(
  options: DeviceResponsivenessBreakerOptions = {},
): DeviceResponsivenessBreaker {
  const failureThreshold = options.failureThreshold ?? BREAKER_FAILURE_THRESHOLD;
  const probeBackoffBaseMs = options.probeBackoffBaseMs ?? BREAKER_PROBE_BACKOFF_BASE_MS;
  const probeBackoffMaxMs = options.probeBackoffMaxMs ?? BREAKER_PROBE_BACKOFF_MAX_MS;
  const now = options.now ?? Date.now;
  const states = new Map<string, DeviceBreakerState>();
  const generations = new Map<string, number>();
  const nextCohorts = new Map<string, number>();
  const countedTimeoutCohorts = new Map<string, Set<number>>();
  const generationOf = (deviceId: string): number => generations.get(deviceId) ?? 0;
  const bumpGeneration = (deviceId: string): void => {
    generations.set(deviceId, generationOf(deviceId) + 1);
    countedTimeoutCohorts.delete(deviceId);
  };
  const newCohort = (deviceId: string): number => {
    const next = (nextCohorts.get(deviceId) ?? 0) + 1;
    nextCohorts.set(deviceId, next);
    return next;
  };

  const acquire = (
    deviceId: string,
    cohort?: number,
    options?: { allowProbe?: boolean },
  ): BreakerSendSlot => {
    if (!generations.has(deviceId)) generations.set(deviceId, 0);
    const generation = generationOf(deviceId);
    const state = states.get(deviceId);
    if (!state?.open) return { decision: 'allow', generation, cohort: cohort ?? newCohort(deviceId) };
    if (state.probeInFlight) return { decision: 'reject', generation, cohort: 0 };
    if (now() - state.openedAt < state.probeBackoffMs) {
      return { decision: 'reject', generation, cohort: 0 };
    }
    if (options?.allowProbe !== true) {
      return { decision: 'reject', generation, cohort: 0 };
    }
    state.probeInFlight = true;
    return { decision: 'probe', generation, cohort: 0 };
  };

  const settle = (deviceId: string, slot: BreakerSendSlot, outcome: BreakerSettleOutcome): void => {
    if (slot.generation !== generationOf(deviceId)) return;
    const wasProbe = slot.decision === 'probe';
    const state = states.get(deviceId);
    if (state && wasProbe) state.probeInFlight = false;
    if (outcome === 'responded') {
      if (!state) return;
      bumpGeneration(deviceId);
      const wasOpen = state.open;
      states.delete(deviceId);
      if (wasOpen) options.onOpenChanged?.(deviceId, false);
      return;
    }
    if (outcome !== 'timeout') {
      if (wasProbe && state?.open && state.pendingExpedite) {
        const preserve = state.pendingExpeditePreserveBackoff;
        state.pendingExpedite = false;
        state.pendingExpeditePreserveBackoff = false;
        if (!preserve) state.probeBackoffMs = probeBackoffBaseMs;
        state.openedAt = now() - state.probeBackoffMs;
      }
      return;
    }
    if (state?.open) {
      if (wasProbe) {
        state.lastProbeFailedAt = now();
        if (state.pendingExpedite) {
          const preserve = state.pendingExpeditePreserveBackoff;
          state.pendingExpedite = false;
          state.pendingExpeditePreserveBackoff = false;
          if (!preserve) state.probeBackoffMs = probeBackoffBaseMs;
          else state.probeBackoffMs = Math.min(state.probeBackoffMs * 2, probeBackoffMaxMs);
          state.openedAt = now() - state.probeBackoffMs;
        } else {
          state.openedAt = now();
          state.probeBackoffMs = Math.min(state.probeBackoffMs * 2, probeBackoffMaxMs);
        }
      }
      return;
    }
    const counted = countedTimeoutCohorts.get(deviceId) ?? new Set<number>();
    if (counted.has(slot.cohort)) return;
    counted.add(slot.cohort);
    countedTimeoutCohorts.set(deviceId, counted);
    const next = state ?? {
      consecutiveTimeouts: 0,
      open: false,
      openedAt: 0,
      probeBackoffMs: probeBackoffBaseMs,
      probeInFlight: false,
      pendingExpedite: false,
      pendingExpeditePreserveBackoff: false,
      lastProbeFailedAt: 0,
    };
    states.set(deviceId, next);
    next.consecutiveTimeouts += 1;
    if (next.consecutiveTimeouts >= failureThreshold) {
      next.open = true;
      next.openedAt = now();
      next.probeBackoffMs = probeBackoffBaseMs;
      options.onOpenChanged?.(deviceId, true);
    }
  };

  return {
    createCohort: newCohort,
    acquire,
    settle,
    isOpen: (deviceId) => states.get(deviceId)?.open === true,
    clear: (deviceId) => {
      bumpGeneration(deviceId);
      const state = states.get(deviceId);
      if (!state) return;
      states.delete(deviceId);
      if (state.open) options.onOpenChanged?.(deviceId, false);
    },
    probeDue: (deviceId) => {
      const state = states.get(deviceId);
      if (!state?.open || state.probeInFlight) return false;
      return now() - state.openedAt >= state.probeBackoffMs;
    },
    expediteProbe: (deviceId, expediteOptions) => {
      const state = states.get(deviceId);
      if (!state?.open) return false;
      const minIntervalMs = expediteOptions?.minIntervalMs ?? 0;
      if (minIntervalMs > 0 && state.lastProbeFailedAt > 0 && now() - state.lastProbeFailedAt < minIntervalMs) {
        return false;
      }
      const preserveBackoff = expediteOptions?.preserveBackoff === true;
      if (state.probeInFlight) {
        state.pendingExpedite = true;
        state.pendingExpeditePreserveBackoff = state.pendingExpeditePreserveBackoff || preserveBackoff;
        return false;
      }
      state.pendingExpedite = false;
      state.pendingExpeditePreserveBackoff = false;
      if (!preserveBackoff) state.probeBackoffMs = probeBackoffBaseMs;
      state.openedAt = now() - state.probeBackoffMs;
      return true;
    },
    resetAll: () => {
      for (const deviceId of new Set([...states.keys(), ...generations.keys()])) {
        bumpGeneration(deviceId);
      }
      const openIds = [...states.entries()].filter(([, s]) => s.open).map(([id]) => id);
      states.clear();
      nextCohorts.clear();
      countedTimeoutCohorts.clear();
      for (const deviceId of openIds) options.onOpenChanged?.(deviceId, false);
    },
  };
}
