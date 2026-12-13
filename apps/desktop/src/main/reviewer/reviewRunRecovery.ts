import type { ReviewRunMeta, ReviewRunOwner } from '../../shared/reviewRun.js';
import {
  probeReviewOwnerLiveness,
  type ReviewOwnerLivenessProbeResult,
} from './reviewOwnerLiveness.js';

export type ReviewProcessAliveProbe = (processId: number) => boolean;
export type ReviewOwnerLivenessProbe = (
  owner: ReviewRunOwner,
) => ReviewOwnerLivenessProbeResult | Promise<ReviewOwnerLivenessProbeResult>;
export type ReviewRunOwnerStatus = 'alive' | 'ended' | 'unknown';

export function createRetryableReviewInitialization(
  start: () => Promise<void>,
): () => Promise<void> {
  let attempt: Promise<void> | null = null;
  return () => {
    if (attempt) return attempt;
    let current: Promise<void>;
    try {
      current = Promise.resolve(start());
    } catch (error) {
      current = Promise.reject(error);
    }
    attempt = current;
    void current.catch(() => {
      if (attempt === current) attempt = null;
    });
    return current;
  };
}

export function isReviewProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function reviewRunOwnerStatus(
  owner: ReviewRunOwner,
  currentOwner: ReviewRunOwner,
  processIsAlive: ReviewProcessAliveProbe = isReviewProcessAlive,
  ownerLivenessProbe: ReviewOwnerLivenessProbe = (candidate) =>
    candidate.liveness ? probeReviewOwnerLiveness(candidate.liveness) : 'unknown',
): Promise<ReviewRunOwnerStatus> {
  if (owner.instanceId === currentOwner.instanceId) return 'alive';
  if (owner.processId === currentOwner.processId) return 'ended';
  if (owner.liveness) {
    return ownerLivenessProbe(owner);
  }
  return processIsAlive(owner.processId) ? 'unknown' : 'ended';
}

export async function hasReviewOwnerProcessEnded(
  owner: ReviewRunOwner,
  currentOwner: ReviewRunOwner,
  processIsAlive: ReviewProcessAliveProbe = isReviewProcessAlive,
  ownerLivenessProbe: ReviewOwnerLivenessProbe = (candidate) =>
    candidate.liveness ? probeReviewOwnerLiveness(candidate.liveness) : 'unknown',
): Promise<boolean> {
  return (
    (await reviewRunOwnerStatus(owner, currentOwner, processIsAlive, ownerLivenessProbe)) ===
    'ended'
  );
}

export async function shouldFailInterruptedReview(
  reviewRun: ReviewRunMeta,
  currentOwner: ReviewRunOwner,
  processIsAlive: ReviewProcessAliveProbe = isReviewProcessAlive,
  ownerLivenessProbe?: ReviewOwnerLivenessProbe,
): Promise<boolean> {
  if (reviewRun.status !== 'running' || !reviewRun.owner) return false;
  return hasReviewOwnerProcessEnded(
    reviewRun.owner,
    currentOwner,
    processIsAlive,
    ownerLivenessProbe,
  );
}
