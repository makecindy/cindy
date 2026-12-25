import type { InvokeResultPayload, PresenceSnapshot } from '@cindy/device-link';
export { isPresenceEligibleForRemoteRequest } from '@cindy/maker-shared/device-responsiveness';

type PresenceAvailabilitySnapshot = Pick<PresenceSnapshot, 'deviceId' | 'online' | 'remoteControlEnabled'>;

export interface PresenceAvailabilityUpdate {
  available: boolean;
  recovered: boolean;
}

export interface PresenceAvailabilityEpochs {
  next: number;
  byDevice: Map<string, number>;
}

export function createPresenceAvailabilityEpochs(): PresenceAvailabilityEpochs {
  return { next: 0, byDevice: new Map() };
}

export function markPresenceAvailabilityEpoch(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
): void {
  epochs.next += 1;
  epochs.byDevice.set(deviceId, epochs.next);
}

export function capturePresenceAvailabilityEpoch(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
): number {
  return epochs.byDevice.get(deviceId) ?? 0;
}

export function isPresenceAvailabilityEpochCurrent(
  epochs: PresenceAvailabilityEpochs,
  deviceId: string,
  capturedEpoch: number,
): boolean {
  return capturePresenceAvailabilityEpoch(epochs, deviceId) === capturedEpoch;
}

export function resetPresenceAvailabilityEpochs(
  epochs: PresenceAvailabilityEpochs,
): void {
  epochs.next = 0;
  epochs.byDevice.clear();
}

export interface PresenceTrackedRequest<T> {
  capturedPresenceEpoch: number;
  capturedResponseEvidenceEpoch: number;
  request: Promise<T>;
  pending: boolean;
}

export function getOrCreatePresenceTrackedRequest<T>(
  inFlight: Map<string, PresenceTrackedRequest<T>>,
  epochs: PresenceAvailabilityEpochs,
  responseEvidenceEpochs: PresenceAvailabilityEpochs,
  deviceId: string,
  createRequest: () => Promise<T>,
  options: {
    retainSuccessful?: boolean;
    refreshSettled?: boolean;
    rejectBeforeReuse?: () => unknown;
  } = {},
): PresenceTrackedRequest<T> {
  const precheckError = options.rejectBeforeReuse?.();
  if (precheckError !== undefined && precheckError !== null) {
    const request = Promise.reject(precheckError) as Promise<T>;
    void request.catch(() => undefined);
    return {
      capturedPresenceEpoch: capturePresenceAvailabilityEpoch(epochs, deviceId),
      capturedResponseEvidenceEpoch: capturePresenceAvailabilityEpoch(
        responseEvidenceEpochs,
        deviceId,
      ),
      request,
      pending: false,
    };
  }
  const existing = inFlight.get(deviceId);
  if (existing && (!options.refreshSettled || existing.pending)) return existing;
  if (existing) inFlight.delete(deviceId);

  const tracked: PresenceTrackedRequest<T> = {
    capturedPresenceEpoch: capturePresenceAvailabilityEpoch(epochs, deviceId),
    capturedResponseEvidenceEpoch: capturePresenceAvailabilityEpoch(
      responseEvidenceEpochs,
      deviceId,
    ),
    request: createRequest(),
    pending: true,
  };
  inFlight.set(deviceId, tracked);
  const cleanup = (): void => {
    tracked.pending = false;
    if (inFlight.get(deviceId) === tracked) inFlight.delete(deviceId);
  };
  if (options.retainSuccessful) {
    void tracked.request.then(
      () => {
        tracked.pending = false;
      },
      cleanup,
    );
  } else {
    void tracked.request.then(cleanup, cleanup);
  }
  return tracked;
}

export interface PresenceWipeTimerEntry {
  timer: ReturnType<typeof setTimeout>;
  deadlineAt: number;
  firstScheduledAt: number;
}

export interface PresenceWipeTimerDeps {
  now(): number;
  setTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
  wipe(deviceId: string): void;
  deferWipe?(deviceId: string, claim: () => boolean): void;
  isConfirmationInFlight?(deviceId: string): boolean;
  isReconnectPending?(deviceId: string): boolean;
}

export const PRESENCE_WIPE_MAX_LIFETIME_MS = 30_000;
const PRESENCE_WIPE_CONFIRMATION_POLL_MS = 1_000;

export function schedulePresenceWipeTimer(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  delayMs: number,
  deps: PresenceWipeTimerDeps,
): void {
  if (timers.has(deviceId)) return;
  const now = deps.now();
  schedulePresenceWipeAt(
    timers,
    availabilityByDevice,
    deviceId,
    now,
    now + delayMs,
    deps,
  );
}

export function extendPresenceWipeTimerFloor(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  minimumDelayMs: number,
  deps: PresenceWipeTimerDeps,
): void {
  const entry = timers.get(deviceId);
  if (!entry) return;
  const minimumDeadlineAt = Math.min(
    deps.now() + minimumDelayMs,
    entry.firstScheduledAt + PRESENCE_WIPE_MAX_LIFETIME_MS,
  );
  if (entry.deadlineAt >= minimumDeadlineAt) return;

  deps.clearTimer(entry.timer);
  schedulePresenceWipeAt(
    timers,
    availabilityByDevice,
    deviceId,
    entry.firstScheduledAt,
    minimumDeadlineAt,
    deps,
  );
}

export function clearPresenceWipeTimer(
  timers: Map<string, PresenceWipeTimerEntry>,
  deviceId: string,
  clearTimer: PresenceWipeTimerDeps['clearTimer'],
): void {
  const entry = timers.get(deviceId);
  if (!entry) return;
  clearTimer(entry.timer);
  timers.delete(deviceId);
}

export function clearPresenceWipeTimers(
  timers: Map<string, PresenceWipeTimerEntry>,
  clearTimer: PresenceWipeTimerDeps['clearTimer'],
): void {
  for (const entry of timers.values()) clearTimer(entry.timer);
  timers.clear();
}

function schedulePresenceWipeAt(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  firstScheduledAt: number,
  deadlineAt: number,
  deps: PresenceWipeTimerDeps,
): void {
  const delayMs = Math.max(0, deadlineAt - deps.now());
  const deferred = () => deps.isConfirmationInFlight?.(deviceId) === true
    || (deps.now() < firstScheduledAt + PRESENCE_WIPE_MAX_LIFETIME_MS && deps.isReconnectPending?.(deviceId) === true);
  const entry: PresenceWipeTimerEntry = {
    deadlineAt,
    firstScheduledAt,
    timer: deps.setTimer(() => {
      if (timers.get(deviceId) !== entry) return;
      if (deferred()) {
        schedulePresenceWipeAt(
          timers,
          availabilityByDevice,
          deviceId,
          firstScheduledAt,
          deps.now() + PRESENCE_WIPE_CONFIRMATION_POLL_MS,
          deps,
        );
        return;
      }
      const claim = (): boolean => {
        if (timers.get(deviceId) !== entry) return false;
        if (deferred()) {
          schedulePresenceWipeAt(
            timers, availabilityByDevice, deviceId, firstScheduledAt,
            deps.now() + PRESENCE_WIPE_CONFIRMATION_POLL_MS, deps,
          );
          return false;
        }
        timers.delete(deviceId);
        return shouldWipeUnavailableDeviceMirror(availabilityByDevice, deviceId);
      };
      if (deps.deferWipe) deps.deferWipe(deviceId, claim);
      else if (claim()) deps.wipe(deviceId);
    }, delayMs),
  };
  timers.set(deviceId, entry);
}

export function shouldWipeUnavailableDeviceMirror(
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
): boolean {
  return availabilityByDevice.get(deviceId) !== true;
}

export type PresenceUnavailableVerdictKind = 'offline' | 'disabled' | 'presence';

export interface PresenceUnavailableVerdict {
  kind: PresenceUnavailableVerdictKind;
  responseEvidenceEpoch: number;
}

export function isInvokeResultReachabilityEvidence(
  result: InvokeResultPayload,
): boolean {
  return result.ok
    || (
      result.error.code !== 'REMOTE_DISABLED'
      && result.error.code !== 'ACCESS_REVOKED'
    );
}

export function reconcileOfflineVerdictAfterResponse(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  verdicts: Map<string, PresenceUnavailableVerdict>,
  deviceId: string,
  currentResponseEvidenceEpoch: number,
): boolean {
  const verdict = verdicts.get(deviceId);
  if (
    verdict?.kind !== 'offline'
    || currentResponseEvidenceEpoch <= verdict.responseEvidenceEpoch
  ) {
    return false;
  }

  availabilityByDevice.delete(deviceId);
  pendingRecoveryDeviceIds.add(deviceId);
  verdicts.delete(deviceId);
  return true;
}

export function reconcileAvailabilityAfterInboundFrame(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  verdicts: Map<string, PresenceUnavailableVerdict>,
  deviceId: string,
): boolean {
  const verdict = verdicts.get(deviceId);
  if (verdict?.kind === 'disabled') return false;
  let cleared = false;
  if (verdict) {
    verdicts.delete(deviceId);
    cleared = true;
  }
  if (availabilityByDevice.get(deviceId) === false) {
    availabilityByDevice.delete(deviceId);
    pendingRecoveryDeviceIds.add(deviceId);
    cleared = true;
  }
  return cleared;
}

export function resetPresenceAvailabilityForConnection(
  availabilityByDevice: Map<string, boolean>,
  pendingRecoveryDeviceIds: Set<string>,
  belongsToConnection: (deviceId: string) => boolean = () => true,
): string[] {
  const unavailableDeviceIds = [...availabilityByDevice.entries()]
    .filter(([deviceId, available]) => belongsToConnection(deviceId) && !available)
    .map(([deviceId]) => deviceId);
  for (const deviceId of unavailableDeviceIds) pendingRecoveryDeviceIds.add(deviceId);
  for (const deviceId of availabilityByDevice.keys()) {
    if (belongsToConnection(deviceId)) availabilityByDevice.delete(deviceId);
  }
  return unavailableDeviceIds;
}

export function updatePresenceAvailability(
  availabilityByDevice: Map<string, boolean>,
  snap: PresenceAvailabilitySnapshot,
  pendingRecoveryDeviceIds?: Set<string>,
): PresenceAvailabilityUpdate {
  const available = snap.online && snap.remoteControlEnabled;
  const wasAvailable = availabilityByDevice.get(snap.deviceId);
  availabilityByDevice.set(snap.deviceId, available);
  const recoveredAcrossConnection = available && pendingRecoveryDeviceIds?.delete(snap.deviceId) === true;
  if (!available) pendingRecoveryDeviceIds?.add(snap.deviceId);
  return {
    available,
    recovered: available && (wasAvailable === false || recoveredAcrossConnection),
  };
}

export function keepPendingOpenOnInitialPresence(input: {
  previousAvailable: boolean | undefined;
  available: boolean;
  recovered: boolean;
  wasDisabledVerdict: boolean;
  wasRetained: boolean;
  pending?: boolean;
}): boolean {
  return input.pending === true && input.previousAvailable === undefined && input.available
    && !input.recovered && !input.wasDisabledVerdict && !input.wasRetained;
}

export function shouldAdvanceDeviceAvailabilityEpoch(input: {
  previousAvailable: boolean | undefined;
  nextAvailable: boolean;
  recovered?: boolean;
  source: 'ws' | 'roster' | 'synthetic';
}): boolean {
  if (input.recovered) return true;
  if (input.previousAvailable !== input.nextAvailable) {
    if (input.previousAvailable === undefined && input.nextAvailable && input.source === 'roster') {
      return false;
    }
    return true;
  }
  return input.nextAvailable && input.source === 'ws';
}
