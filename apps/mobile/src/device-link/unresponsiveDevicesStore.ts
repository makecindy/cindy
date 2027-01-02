import { useSyncExternalStore } from 'react';
import { DeviceLinkError, isAwaitingPeerAckError, isScopedPeer, parseSharedTaskPeer, type DeviceLinkErrorCode } from '@cindy/device-link';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';
import { appNotRunningDevicesStore } from '@/device-link/appNotRunningDevicesStore';
import { isFocusedRecoveryDevice } from './foregroundRecovery';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import {
  createDeviceResponsivenessBreaker,
  type BreakerSendSlot,
  type BreakerSettleOutcome,
  type ExpediteProbeOptions,
} from '@cindy/maker-shared/device-responsiveness';

const unresponsive = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = new Set(unresponsive);
  for (const listener of listeners) listener();
}

export const unresponsiveDevicesStore = {
  markUnresponsive(deviceId: string): void {
    if (!deviceId || unresponsive.has(deviceId)) return;
    unresponsive.add(deviceId);
    emit();
  },

  clearUnresponsive(deviceId: string): void {
    if (!unresponsive.delete(deviceId)) return;
    emit();
  },

  clearAll(): void {
    if (unresponsive.size === 0) return;
    unresponsive.clear();
    emit();
  },

  has(deviceId: string): boolean {
    return unresponsive.has(deviceId);
  },

  getSnapshot(): ReadonlySet<string> {
    return snapshot;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useUnresponsiveDevices(): ReadonlySet<string> {
  return useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
    unresponsiveDevicesStore.getSnapshot,
  );
}

const DEVICE_UNRESPONSIVE_ERROR_CODE: string = 'DEVICE_UNRESPONSIVE';

export function createDeviceUnresponsiveError(deviceId: string): DeviceLinkError {
  return new DeviceLinkError(
    DEVICE_UNRESPONSIVE_ERROR_CODE as DeviceLinkErrorCode,
    `target device ${deviceId} is unresponsive (circuit open)`,
  );
}

const breaker = createDeviceResponsivenessBreaker({
  onOpenChanged: (deviceId, open) => {
    if (!open) {
      unresponsiveDevicesStore.clearUnresponsive(deviceId);
      return;
    }
    if (appActive && isFocusedRecoveryDevice(deviceId) && !isScopedPeer(deviceId)
      && !revokedDevicesStore.has(deviceId) && localNetworkStore.getSnapshot().status !== 'unavailable') {
      breaker.expediteProbe(deviceId, { preserveBackoff: true });
    }
    unresponsiveDevicesStore.markUnresponsive(deviceId);
  },
});

export function isDeviceProbeDue(deviceId: string): boolean {
  return breaker.probeDue(deviceId);
}

export function expediteDeviceResponsivenessProbe(
  deviceId: string,
  options?: ExpediteProbeOptions,
): boolean {
  return breaker.expediteProbe(deviceId, options);
}

export const DEVICE_RESPONSIVENESS_PROBE_CHANNEL = 'local-db:sessions:list';
const SHARED_TASK_PROBE_CHANNEL = 'local-db:sessions:get';

export function buildDeviceResponsivenessProbeArgs(): unknown[] {
  return [1, 'all', { includePinned: false }];
}

export function createDeviceSendCohort(deviceId: string): number {
  return breaker.createCohort(deviceId);
}

const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const CLOCK_JUMP_TOLERANCE_MS = 15_000;
const SUSPEND_OVERSHOOT_FLOOR_MS = 60_000;
const SUSPEND_OVERSHOOT_MARGIN_MS = 30_000;

let appActive = true;
let appLifecycleEpoch = 0;
const peerAckFailureCohorts = new WeakMap<object, number>();
const slotLifecycle = new WeakMap<BreakerSendSlot, {
  startedAt: number;
  startedMono: number;
  epoch: number;
  active: boolean;
  network: ReturnType<typeof localNetworkStore.getSnapshot>;
  timeoutMs?: number;
}>();

export function noteAppLifecycleState(state: string): void {
  const active = state === 'active';
  if (active === appActive) return;
  appActive = active;
  appLifecycleEpoch += 1;
}

export function noteLocalLifecycleInterruption(): void {
  appLifecycleEpoch += 1;
}

function suspendOvershootThresholdMs(timeoutMs?: number): number {
  const effectiveTimeoutMs = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_SEND_TIMEOUT_MS;
  return Math.max(SUSPEND_OVERSHOOT_FLOOR_MS, effectiveTimeoutMs * 2 + SUSPEND_OVERSHOOT_MARGIN_MS);
}

function spansLocalInterruption(slot: BreakerSendSlot): boolean {
  const issued = slotLifecycle.get(slot);
  if (issued === undefined) return false;
  if (
    !issued.active
    || issued.epoch !== appLifecycleEpoch
    || issued.network.status === 'unavailable'
    || issued.network !== localNetworkStore.getSnapshot()
  ) {
    return true;
  }
  const wallElapsed = Date.now() - issued.startedAt;
  const monoElapsed = Math.max(0, performance.now() - issued.startedMono);
  if (wallElapsed < -CLOCK_JUMP_TOLERANCE_MS || Math.abs(wallElapsed - monoElapsed) >= CLOCK_JUMP_TOLERANCE_MS) {
    return true;
  }
  return Math.max(wallElapsed, monoElapsed) >= suspendOvershootThresholdMs(issued.timeoutMs);
}

export function acquireDeviceSendSlot(
  deviceId: string,
  cohort?: number,
  options?: { allowProbe?: boolean; timeoutMs?: number },
): BreakerSendSlot {
  const slot = breaker.acquire(deviceId, cohort, options);
  if (slot.decision === 'reject') throw createDeviceUnresponsiveError(deviceId);
  slotLifecycle.set(slot, {
    startedAt: Date.now(),
    startedMono: performance.now(),
    epoch: appLifecycleEpoch,
    active: appActive,
    network: localNetworkStore.getSnapshot(),
    timeoutMs: options?.timeoutMs,
  });
  return slot;
}

function slotForFailure(
  slot: BreakerSendSlot,
  outcome: BreakerSettleOutcome,
  error: unknown,
): BreakerSendSlot {
  if (outcome !== 'timeout' || !(error instanceof DeviceLinkError) || !isAwaitingPeerAckError(error)) return slot;
  const failure = error.sharedFailure ?? error;
  const cohort = peerAckFailureCohorts.get(failure) ?? slot.cohort;
  peerAckFailureCohorts.set(failure, cohort);
  return { ...slot, cohort };
}

export function settleDeviceSend(
  deviceId: string,
  slot: BreakerSendSlot,
  outcome: BreakerSettleOutcome,
  error?: unknown,
): void {
  const effective = outcome === 'timeout'
    && (revokedDevicesStore.has(deviceId) || spansLocalInterruption(slot))
    ? 'inconclusive'
    : outcome;
  breaker.settle(deviceId, slotForFailure(slot, effective, error), effective);
  if (effective === 'timeout') {
    const issued = slotLifecycle.get(slot);
    if (issued) {
      const durationMs = Math.round(Math.max(0, performance.now() - issued.startedMono));
      if (durationMs >= 10_000 || unresponsiveDevicesStore.has(deviceId)) {
        recordMobileHealth({ code: 'MOBILE_LINK_TIMEOUT', durationMs });
      }
    }
  }
}

export function clearDeviceResponsivenessTrackingFor(deviceId: string): void {
  breaker.clear(deviceId);
  appNotRunningDevicesStore.clear(deviceId);
}

export function classifyDeviceSendFailure(error: unknown): BreakerSettleOutcome {
  return error instanceof DeviceLinkError && (
    (error.code === 'INVOKE_TIMEOUT' && !error.expiredBeforeDelivery)
    || isAwaitingPeerAckError(error)
  )
    ? 'timeout'
    : 'inconclusive';
}

export const BREAKER_NEUTRAL_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'device-link:media:fetch',
  'device-link:voice:call',
  'device-link:voice:credential-sync',
  'device-link:voice:dictionary-learning',
  'device-link:voice:transcribe',
]);

export function classifyDeviceSendSuccess(
  channel: string,
  wasProbe = false,
  reply?: { deviceId: string; servedOnOpenLink: boolean },
): BreakerSettleOutcome {
  if (wasProbe && reply && parseSharedTaskPeer(reply.deviceId)?.role === 'host') {
    return channel === SHARED_TASK_PROBE_CHANNEL && reply.servedOnOpenLink ? 'responded' : 'inconclusive';
  }
  if (wasProbe && channel !== DEVICE_RESPONSIVENESS_PROBE_CHANNEL) return 'inconclusive';
  return BREAKER_NEUTRAL_INVOKE_CHANNELS.has(channel) ? 'inconclusive' : 'responded';
}

const TERMINAL_LINK_OPEN_ERROR_CODES: ReadonlySet<string> = new Set([
  'DEVICE_OFFLINE',
  'REMOTE_DISABLED',
  'VERSION_MISMATCH',
]);

export function classifyLinkOpenFailure(error: unknown): BreakerSettleOutcome {
  if (error instanceof DeviceLinkError && TERMINAL_LINK_OPEN_ERROR_CODES.has(error.code)) {
    return 'responded';
  }
  return classifyDeviceSendFailure(error);
}

export function resetDeviceResponsivenessTracking(): void {
  breaker.resetAll();
  appNotRunningDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
}
