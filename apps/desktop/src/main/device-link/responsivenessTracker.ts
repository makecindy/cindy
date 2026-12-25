import {
  createDeviceResponsivenessBreaker,
  isPresenceValueEligible,
  type BreakerSendSlot,
  type BreakerSettleOutcome,
} from '@cindy/maker-shared/device-responsiveness';
import {
  DeviceLinkError,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  isAwaitingPeerAckError,
  isProviderSharePeer,
  parseProviderSharePeer,
  shortDeviceRef,
  REMOTE_AGENT_CHANNEL,
  type DeviceLinkErrorCode,
} from '@cindy/device-link';

export const DEVICE_UNRESPONSIVE_ERROR_CODE = 'DEVICE_UNRESPONSIVE';

export function createDeviceUnresponsiveError(deviceId: string): DeviceLinkError {
  return new DeviceLinkError(
    DEVICE_UNRESPONSIVE_ERROR_CODE as DeviceLinkErrorCode,
    `target device ${deviceId} is unresponsive (circuit open)`,
  );
}

export const DEVICE_RESPONSIVENESS_PROBE_CHANNEL = 'local-db:sessions:list';

export function buildDeviceResponsivenessProbeArgs(): unknown[] {
  return [1, 'all', { includePinned: false }];
}

export function deviceResponsivenessProbe(deviceId: string): { channel: string; args: unknown[] } {
  return isProviderSharePeer(deviceId) ? { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] }
    : { channel: DEVICE_RESPONSIVENESS_PROBE_CHANNEL, args: buildDeviceResponsivenessProbeArgs() };
}

export interface DeviceResponsivenessProbeEligibility {
  relayOnline: boolean;
  ownsRelay: boolean;
  presenceAvailable: boolean | undefined;
  revoked: boolean;
  locallyDisabled: boolean;
}

export function isDeviceResponsivenessProbeEligible(
  input: DeviceResponsivenessProbeEligibility,
): boolean {
  return input.relayOnline
    && input.ownsRelay
    && isPresenceValueEligible(input.presenceAvailable)
    && !input.revoked
    && !input.locallyDisabled;
}

export function isProviderShareHostProbeEligible(
  deviceId: string,
  deps: {
    findActiveShare(shareId: string): { status: string; hostDeviceId: string } | null;
    hasActiveDirectTarget(target: string): boolean;
  },
): boolean {
  const peer = parseProviderSharePeer(deviceId);
  if (!peer || peer.role !== 'host') return false;
  const share = deps.findActiveShare(peer.shareId);
  if (!share || share.status !== 'active') return false;
  return share.hostDeviceId === peer.deviceId || deps.hasActiveDirectTarget(deviceId);
}

export const OPEN_LINK_OBSERVATION_CHANNEL = 'device-link:observe:open-link';


export const BREAKER_NEUTRAL_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'device-link:media:fetch',
  'device-link:voice:call',
  'device-link:voice:credential-sync',
  'device-link:voice:dictionary-learning',
  'device-link:voice:transcribe',
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  OPEN_LINK_OBSERVATION_CHANNEL,
]);

const BOOTSTRAP_FAN_OUT_CHANNELS: ReadonlySet<string> = new Set([
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:git-safety:get',
  'maker:list-agent-skills',
  'maker:scan-at-resources',
]);
const BOOTSTRAP_FAN_OUT_COHORT_WINDOW_MS = 250;
export const PEER_ACTIVE_DELIVERY_PATIENCE_MS = 90_000;
const SEND_PROGRESS_PROBE_MIN_INTERVAL_MS = 10_000;

const BREAKER_OBSERVED_MARKER = Symbol.for('cindy.deviceLink.breakerObserved');

export function markBreakerObserved(err: unknown): void {
  if (err instanceof Error) {
    (err as Error & { [BREAKER_OBSERVED_MARKER]?: true })[BREAKER_OBSERVED_MARKER] = true;
  }
}

export function isBreakerObservedError(err: unknown): boolean {
  return err instanceof Error
    && (err as Error & { [BREAKER_OBSERVED_MARKER]?: true })[BREAKER_OBSERVED_MARKER] === true;
}

export function classifyDeviceSendFailure(error: unknown): BreakerSettleOutcome {
  if (!(error instanceof DeviceLinkError)) return 'inconclusive';
  if (error.code === 'INVOKE_TIMEOUT' || isAwaitingPeerAckError(error)) return 'timeout';
  if (
    error.code === 'DEVICE_OFFLINE'
    || error.code === 'REMOTE_DISABLED'
    || error.code === 'VERSION_MISMATCH'
    || error.code === 'ACCESS_REVOKED'
    || error.code === 'CHANNEL_NOT_ALLOWED'
  ) {
    return 'responded';
  }
  return 'inconclusive';
}

export function classifyDeviceSendSuccess(channel: string, wasProbe = false): BreakerSettleOutcome {
  if (wasProbe) return channel === DEVICE_RESPONSIVENESS_PROBE_CHANNEL || channel === REMOTE_AGENT_CHANNEL
    ? 'responded' : 'inconclusive';
  return BREAKER_NEUTRAL_INVOKE_CHANNELS.has(channel) ? 'inconclusive' : 'responded';
}

interface TrackerLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

export interface ResponsivenessTrackerDeps {
  probeInvoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  onUnresponsiveChanged(deviceId: string, unresponsive: boolean, recovered: boolean): void;
  isProbeEligible(deviceId: string): boolean;
  recoverLink?: (deviceId: string) => Promise<unknown>;
  confirmRelayForTimeout?: (deviceId: string) => boolean;
  isPeerDeliveringTraffic?: (deviceId: string, elapsedMs: number) => boolean;
  canUpgradeLink?: (deviceId: string) => boolean;
  now?: () => number;
  log?: TrackerLogger;
}

export interface DeviceResponsivenessTracker {
  guardInvoke<T>(
    deviceId: string,
    channel: string,
    run: () => Promise<T>,
    cohort?: number,
  ): Promise<T>;
  probeTick(): void;
  probeDevice(deviceId: string): Promise<void>;
  notePeerSendProgress(deviceId: string): void;
  isUnresponsive(deviceId: string): boolean;
  getUnresponsiveDeviceIds(): string[];
  clearDevice(deviceId: string): void;
  resetAll(): void;
}

export function createResponsivenessTracker(
  deps: ResponsivenessTrackerDeps,
): DeviceResponsivenessTracker {
  const log = deps.log ?? { info: () => {}, warn: () => {}, debug: () => {} };
  const now = deps.now ?? Date.now;
  const unresponsive = new Set<string>();
  const linkRecoveryInFlight = new Map<string, Promise<unknown>>();
  const probeInFlight = new Map<string, Promise<void>>();
  const lastProbeStartedAt = new Map<string, number>();
  const sendProgressAwaitingProbe = new Set<string>();
  const peerAckFailureCohorts = new WeakMap<object, number>();
  const bootstrapFanOutCohorts = new Map<string, { cohort: number; expiresAt: number }>();
  const lifecycleEpochs = new Map<string, number>();
  const activeDeliverySince = new Map<string, number>();
  let recoveryEvidence = false;
  const breaker = createDeviceResponsivenessBreaker({
    now,
    onOpenChanged: (deviceId, open) => {
      if (open) unresponsive.add(deviceId);
      else unresponsive.delete(deviceId);
      sendProgressAwaitingProbe.delete(deviceId);
      log.info(
        `device ${shortDeviceRef(deviceId)} responsiveness circuit ${open ? 'opened' : 'closed'}`,
      );
      deps.onUnresponsiveChanged(deviceId, open, !open && recoveryEvidence);
    },
  });

  const settle = (
    deviceId: string,
    slot: BreakerSendSlot,
    outcome: BreakerSettleOutcome,
    responded = true,
  ): void => {
    recoveryEvidence = responded && outcome === 'responded';
    try {
      breaker.settle(deviceId, slot, outcome);
    } finally {
      recoveryEvidence = false;
    }
  };

  const slotForFailure = (slot: BreakerSendSlot, err: unknown): BreakerSendSlot => {
    if (!(err instanceof DeviceLinkError) || !isAwaitingPeerAckError(err)) return slot;
    const failure = err.sharedFailure ?? err;
    const cohort = peerAckFailureCohorts.get(failure) ?? slot.cohort;
    peerAckFailureCohorts.set(failure, cohort);
    return { ...slot, cohort };
  };

  const triggerLinkRecovery = (deviceId: string): void => {
    if (!deps.recoverLink || linkRecoveryInFlight.has(deviceId)) return;
    let recovery: Promise<unknown>;
    try {
      recovery = Promise.resolve(deps.recoverLink(deviceId));
    } catch (recoveryErr) {
      recovery = Promise.reject(recoveryErr);
    }
    linkRecoveryInFlight.set(deviceId, recovery);
    void recovery.then(
      () => {
        if (linkRecoveryInFlight.get(deviceId) === recovery) linkRecoveryInFlight.delete(deviceId);
      },
      (recoveryErr) => {
        if (linkRecoveryInFlight.get(deviceId) === recovery) linkRecoveryInFlight.delete(deviceId);
        log.debug(`peer link recovery failed for ${shortDeviceRef(deviceId)}`, recoveryErr);
      },
    );
  };

  const selectCohort = (deviceId: string, channel: string, cohortOverride?: number): number => {
    if (cohortOverride !== undefined) return cohortOverride;
    if (!BOOTSTRAP_FAN_OUT_CHANNELS.has(channel)) return breaker.createCohort(deviceId);

    const at = now();
    const current = bootstrapFanOutCohorts.get(deviceId);
    if (current && at < current.expiresAt) return current.cohort;

    const cohort = breaker.createCohort(deviceId);
    bootstrapFanOutCohorts.set(deviceId, {
      cohort,
      expiresAt: at + BOOTSTRAP_FAN_OUT_COHORT_WINDOW_MS,
    });
    return cohort;
  };

  const shouldExcuseTimeoutForActiveDelivery = (deviceId: string, startedAt: number): boolean => {
    const at = now();
    const elapsedMs = Math.max(0, at - startedAt);
    if (deps.isPeerDeliveringTraffic?.(deviceId, elapsedMs) !== true) {
      activeDeliverySince.delete(deviceId);
      return false;
    }
    const since = activeDeliverySince.get(deviceId) ?? at;
    if (!activeDeliverySince.has(deviceId)) activeDeliverySince.set(deviceId, since);
    return at - since <= PEER_ACTIVE_DELIVERY_PATIENCE_MS;
  };

  const guardInvoke = async <T>(
    deviceId: string,
    channel: string,
    run: () => Promise<T>,
    cohortOverride?: number,
  ): Promise<T> => {
    const lifecycleEpoch = lifecycleEpochs.get(deviceId) ?? 0;
    lifecycleEpochs.set(deviceId, lifecycleEpoch);
    const cohort = selectCohort(deviceId, channel, cohortOverride);
    const slot = breaker.acquire(deviceId, cohort, { allowProbe: false });
    if (slot.decision === 'reject') throw createDeviceUnresponsiveError(deviceId);
    const wasProbe = slot.decision === 'probe';
    const startedAt = now();
    try {
      const result = await run();
      const classified = classifyDeviceSendSuccess(channel, wasProbe);
      if (classified === 'responded') activeDeliverySince.delete(deviceId);
      settle(deviceId, slot, classified);
      return result;
    } catch (err) {
      const classified = classifyDeviceSendFailure(err);
      const sameLifecycle = lifecycleEpochs.get(deviceId) === lifecycleEpoch;
      const excusedByActiveDelivery =
        classified === 'timeout'
        && !isAwaitingPeerAckError(err)
        && sameLifecycle
        && deps.confirmRelayForTimeout?.(deviceId) !== false
        && shouldExcuseTimeoutForActiveDelivery(deviceId, startedAt);
      const outcome =
        isBreakerObservedError(err)
        || (wasProbe && channel !== DEVICE_RESPONSIVENESS_PROBE_CHANNEL)
        || (classified === 'timeout' && (
          !sameLifecycle
          || deps.confirmRelayForTimeout?.(deviceId) === false
          || excusedByActiveDelivery
        ))
          ? 'inconclusive'
          : classified;
      markBreakerObserved(err);
      settle(deviceId, slotForFailure(slot, err), outcome, false);
      if (sameLifecycle && (outcome === 'timeout' || (excusedByActiveDelivery && deps.canUpgradeLink?.(deviceId) === true)))
        triggerLinkRecovery(deviceId);
      throw err;
    }
  };

  const probeDevice = (deviceId: string): Promise<void> => {
    const existing = probeInFlight.get(deviceId);
    if (existing) return existing;
    if (!unresponsive.has(deviceId)) return Promise.resolve();
    const lifecycleEpoch = lifecycleEpochs.get(deviceId) ?? 0;
    lifecycleEpochs.set(deviceId, lifecycleEpoch);
    if (!breaker.probeDue(deviceId)) return Promise.resolve();
    if (!deps.isProbeEligible(deviceId)) return Promise.resolve();
    log.debug(`probing unresponsive device ${shortDeviceRef(deviceId)}`);
    const slot = breaker.acquire(deviceId, breaker.createCohort(deviceId), {
      allowProbe: true,
    });
    if (slot.decision !== 'probe') return Promise.resolve();
    const probeStartedAt = now();
    lastProbeStartedAt.set(deviceId, probeStartedAt);
    sendProgressAwaitingProbe.delete(deviceId);
    let probePromise: Promise<unknown>;
    try {
      const probe = deviceResponsivenessProbe(deviceId);
      probePromise = deps.probeInvoke(
        deviceId,
        probe.channel,
        probe.args,
      );
    } catch (err) {
      probePromise = Promise.reject(err);
    }
    const settled = Promise.resolve(probePromise).then(
      () => {
        if (probeInFlight.get(deviceId) === settled) probeInFlight.delete(deviceId);
        activeDeliverySince.delete(deviceId);
        settle(
          deviceId,
          slot,
          classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true),
        );
      },
      (err) => {
        if (probeInFlight.get(deviceId) === settled) probeInFlight.delete(deviceId);
        const classified = classifyDeviceSendFailure(err);
        const sameLifecycle = lifecycleEpochs.get(deviceId) === lifecycleEpoch;
        const excusedByActiveDelivery =
          classified === 'timeout'
          && !isAwaitingPeerAckError(err)
          && sameLifecycle
          && deps.confirmRelayForTimeout?.(deviceId) !== false
          && shouldExcuseTimeoutForActiveDelivery(deviceId, probeStartedAt);
        const outcome = classified === 'timeout' && (
          !sameLifecycle
          || deps.confirmRelayForTimeout?.(deviceId) === false
          || excusedByActiveDelivery
        )
          ? 'inconclusive' : classified;
        settle(deviceId, slot, outcome, false);
        if (
          sameLifecycle &&
          breaker.isOpen(deviceId) &&
          (outcome === 'timeout' || (excusedByActiveDelivery && deps.canUpgradeLink?.(deviceId) === true))
        ) {
          triggerLinkRecovery(deviceId);
        }
        log.debug(`responsiveness probe failed for ${shortDeviceRef(deviceId)}`, err);
      },
    );
    probeInFlight.set(deviceId, settled);
    return settled;
  };

  const probedRecently = (deviceId: string): boolean =>
    now() - (lastProbeStartedAt.get(deviceId) ?? -Infinity) < SEND_PROGRESS_PROBE_MIN_INTERVAL_MS;

  const notePeerSendProgress = (deviceId: string): void => {
    if (!unresponsive.has(deviceId) || probeInFlight.has(deviceId)) return;
    sendProgressAwaitingProbe.add(deviceId);
    if (probedRecently(deviceId)) return;
    if (breaker.expediteProbe(deviceId, { preserveBackoff: true, minIntervalMs: SEND_PROGRESS_PROBE_MIN_INTERVAL_MS })) void probeDevice(deviceId);
  };

  const probeTick = (): void => {
    for (const deviceId of [...unresponsive]) {
      if (sendProgressAwaitingProbe.has(deviceId)) notePeerSendProgress(deviceId);
      else if (!probedRecently(deviceId)) void probeDevice(deviceId);
    }
  };

  return {
    guardInvoke,
    probeTick,
    probeDevice,
    notePeerSendProgress,
    isUnresponsive: (deviceId) => unresponsive.has(deviceId),
    getUnresponsiveDeviceIds: () => [...unresponsive],
    clearDevice: (deviceId) => {
      lifecycleEpochs.set(deviceId, (lifecycleEpochs.get(deviceId) ?? 0) + 1);
      linkRecoveryInFlight.delete(deviceId);
      probeInFlight.delete(deviceId);
      lastProbeStartedAt.delete(deviceId);
      sendProgressAwaitingProbe.delete(deviceId);
      bootstrapFanOutCohorts.delete(deviceId);
      activeDeliverySince.delete(deviceId);
      breaker.clear(deviceId);
    },
    resetAll: () => {
      for (const [deviceId, epoch] of lifecycleEpochs) lifecycleEpochs.set(deviceId, epoch + 1);
      linkRecoveryInFlight.clear();
      probeInFlight.clear();
      lastProbeStartedAt.clear();
      sendProgressAwaitingProbe.clear();
      bootstrapFanOutCohorts.clear();
      activeDeliverySince.clear();
      breaker.resetAll();
    },
  };
}
