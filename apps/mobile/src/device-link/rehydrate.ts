import type { Topic } from '@cindy/device-link';
import { recoveryTopicOrder } from './foregroundRecovery';
import type { RehydratePlan } from '@/device-link/topicRegistry';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { SnapshotReadSupersededError } from '@/device-link/sessionSnapshotSingleFlight';

export interface DeviceLinkRehydrateSendOptions {
  subscriptionIdentity?: number | null;
  responsivenessCohort?: number;
}

export interface PresenceTrackedRehydrateStep {
  capturedPresenceEpoch: number;
  capturedResponseEvidenceEpoch: number;
  request: Promise<unknown>;
}

export interface DeviceLinkRehydrateDeps {
  isCancelled?(): boolean;
  isRoundCurrent?(): boolean;
  waitForEarlierReads?(): Promise<boolean>;
  hasTopic?(deviceId: string, topic: Topic): boolean;
  createDeviceSendCohort(deviceId: string): number;
  capturePresenceEpoch(deviceId: string): number;
  captureResponseEvidenceEpoch(deviceId: string): number;
  isPresenceEpochCurrent(deviceId: string, capturedPresenceEpoch: number): boolean;
  isResponseEvidenceEpochCurrent(
    deviceId: string,
    capturedResponseEvidenceEpoch: number,
  ): boolean;
  openLink(deviceId: string): PresenceTrackedRehydrateStep;
  subscribe(deviceId: string, topics: readonly Topic[]): Promise<unknown>;
  requestSessionsReseed(deviceId: string): void;
  onDeviceReachable?(deviceId: string): void;
  onDeviceRemoteDisabled?(deviceId: string): void;
  onDeviceUnavailable?(deviceId: string): void;
  rebuildSessionSnapshot(
    deviceId: string,
    sessionId: string,
    opts?: DeviceLinkRehydrateSendOptions,
  ): Promise<unknown>;
}

export interface DeviceLinkRehydrateResult {
  transientFailures: number;
}

export interface DeviceLinkPeerRehydrateResult extends DeviceLinkRehydrateResult {
  linkOpened: boolean;
}

export async function rehydrateDeviceLinkTopics(
  plans: readonly RehydratePlan[],
  deps: DeviceLinkRehydrateDeps,
): Promise<DeviceLinkRehydrateResult> {
  let transientFailures = 0;
  for (const plan of plans) {
    if (deps.isCancelled?.()) break;
    const result = await rehydrateDeviceLinkPeer(plan, deps);
    transientFailures += result.transientFailures;
  }
  return { transientFailures };
}

export async function rehydrateDeviceLinkPeer(
  plan: RehydratePlan,
  deps: DeviceLinkRehydrateDeps,
): Promise<DeviceLinkPeerRehydrateResult> {
  let transientFailures = 0;
  let linkOpened = false;
  const roundCurrent = () => deps.isRoundCurrent?.() !== false;
  const track = async (
    deviceId: string,
    capturedPresenceEpoch: number,
    capturedResponseEvidenceEpoch: number,
    step: Promise<unknown>,
  ): Promise<'succeeded' | 'failed' | 'retry' | 'unavailable'> => {
    try {
      await step;
      if (roundCurrent() && deps.isPresenceEpochCurrent(deviceId, capturedPresenceEpoch)) {
        deps.onDeviceReachable?.(deviceId);
      }
      return 'succeeded';
    } catch (err) {
      if (!roundCurrent()) return 'failed';
      const epochCurrent = deps.isPresenceEpochCurrent(
        deviceId,
        capturedPresenceEpoch,
      );
      const offlineVerdict = isDeviceOfflineError(err);
      const remoteDisabledVerdict = isRemoteDisabledError(err);
      const availabilityVerdict = offlineVerdict || remoteDisabledVerdict;
      const staleAvailabilityVerdict = availabilityVerdict && !epochCurrent;
      const supersededByConcurrentResponse = epochCurrent
        && availabilityVerdict
        && !deps.isResponseEvidenceEpochCurrent(
          deviceId,
          capturedResponseEvidenceEpoch,
        );
      const unavailable = epochCurrent
        && availabilityVerdict
        && !supersededByConcurrentResponse;
      if (unavailable) {
        if (remoteDisabledVerdict) {
          deps.onDeviceRemoteDisabled?.(deviceId);
        } else {
          deps.onDeviceUnavailable?.(deviceId);
        }
      }
      if (
        !unavailable
        && (
          isTransientRemoteError(err)
          || staleAvailabilityVerdict
          || supersededByConcurrentResponse
        )
      ) {
        transientFailures += 1;
      }
      return unavailable ? 'unavailable'
        : !availabilityVerdict && isTransientRemoteError(err) ? 'retry' : 'failed';
    }
  };

  if (deps.isCancelled?.()) return { linkOpened, transientFailures };
  if (plan.openLink) {
    const openLinkStep = deps.openLink(plan.deviceId);
    const openResult = await track(
      plan.deviceId,
      openLinkStep.capturedPresenceEpoch,
      openLinkStep.capturedResponseEvidenceEpoch,
      openLinkStep.request,
    );
    if (openResult === 'unavailable' || openResult === 'retry') {
      return { linkOpened, transientFailures };
    }
    linkOpened = openResult === 'succeeded';
  }

  if (plan.topics.length === 0) return { linkOpened, transientFailures };
  if (deps.isCancelled?.()) return { linkOpened, transientFailures };
  const subscribeResult = await track(
    plan.deviceId,
    deps.capturePresenceEpoch(plan.deviceId),
    deps.captureResponseEvidenceEpoch(plan.deviceId),
    deps.subscribe(plan.deviceId, plan.topics),
  );
  if (subscribeResult === 'unavailable' || subscribeResult === 'retry') {
    return { linkOpened, transientFailures };
  }

  if (deps.waitForEarlierReads && !await deps.waitForEarlierReads()) return { linkOpened, transientFailures };

  let remaining = plan.topics.filter((topic) => topic !== 'sessions');
  while (remaining.length > 0) {
    if (deps.isCancelled?.()) return { linkOpened, transientFailures };
    remaining = recoveryTopicOrder(plan.deviceId, remaining);
    const topic = remaining.shift()!;
    const sessionId = readSessionTopic(topic);
    if (sessionId) {
      if (deps.hasTopic && !deps.hasTopic(plan.deviceId, topic)) continue;
      const snapshotResult = await track(
        plan.deviceId,
        deps.capturePresenceEpoch(plan.deviceId),
        deps.captureResponseEvidenceEpoch(plan.deviceId),
        deps.rebuildSessionSnapshot(plan.deviceId, sessionId, {
          responsivenessCohort: deps.createDeviceSendCohort(plan.deviceId),
        }),
      );
      if (snapshotResult === 'unavailable' || snapshotResult === 'retry') {
        return { linkOpened, transientFailures };
      }
    }
  }
  if (!deps.isCancelled?.() && plan.topics.includes('sessions')) {
    deps.requestSessionsReseed(plan.deviceId);
  }
  return { linkOpened, transientFailures };
}

export function hasDeviceLinkErrorCode(
  error: unknown,
  expectedCode: string,
): boolean {
  if (typeof error === 'string') return error.includes(expectedCode);
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === expectedCode) return true;
  const message = error instanceof Error ? error.message : '';
  return message.includes(expectedCode);
}

function isDeviceOfflineError(error: unknown): boolean {
  return hasDeviceLinkErrorCode(error, 'DEVICE_OFFLINE');
}

function isRemoteDisabledError(error: unknown): boolean {
  return hasDeviceLinkErrorCode(error, 'REMOTE_DISABLED');
}

export type SnapshotBatchFailure =
  | { kind: 'none' }
  | { kind: 'partial-transient' }
  | { kind: 'reject'; error: unknown };

export function classifySnapshotBatchFailure(
  results: readonly PromiseSettledResult<unknown>[],
): SnapshotBatchFailure {
  const rejections = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  const availabilityRejections = rejections.filter(
    (result) =>
      isDeviceOfflineError(result.reason)
      || isRemoteDisabledError(result.reason),
  );
  const otherTransient = rejections.find(
    (result) =>
      isTransientRemoteError(result.reason)
      && !isDeviceOfflineError(result.reason)
      && !isRemoteDisabledError(result.reason),
  );
  if (availabilityRejections.length === 0) {
    if (rejections.some((result) => result.reason instanceof SnapshotReadSupersededError)) {
      return { kind: 'partial-transient' };
    }
    return otherTransient
      ? { kind: 'reject', error: otherTransient.reason }
      : { kind: 'none' };
  }

  const hasTargetResponse = results.some((result) => result.status === 'fulfilled');
  if (hasTargetResponse) {
    return { kind: 'partial-transient' };
  }

  const remoteDisabled = availabilityRejections.find(
    (result) => isRemoteDisabledError(result.reason),
  );
  return {
    kind: 'reject',
    error: (remoteDisabled ?? availabilityRejections[0]).reason,
  };
}

function readSessionTopic(topic: Topic): string | null {
  if (!topic.startsWith('session:')) return null;
  const sessionId = topic.slice('session:'.length);
  return sessionId || null;
}
