import type { AutoReviewDecision } from '@cindy/maker-core';

import type { UtilityTextAttempt, UtilityTextResult } from '../../shared/utilityTextResult.js';
import {
  DEDICATED_AUTO_REVIEW_CANDIDATES,
  type AutoReviewAuxiliaryFallback,
  type DedicatedAutoReviewCandidate,
} from '../utility-model/oneShotCandidatesCore.js';
import { requestUtilityTextWithinTimeout } from '../utility-model/utilityTextTimeout.js';
import { createUtilityTransportTrace, type UtilityTransportTrace } from '../utility-model/utilityTransportTrace.js';
import { parseAutoPermissionReviewDecision, type AutoReviewTextFailure } from './auto-permission-reviewer.js';

export const AUTO_REVIEW_CANDIDATE_TIMEOUT_MS = 12_000;
export const AUTO_REVIEW_HANDOFF_TIMEOUT_MS = 6_000;
export const AUTO_REVIEW_CHAIN_TIMEOUT_MS =
  DEDICATED_AUTO_REVIEW_CANDIDATES.length * AUTO_REVIEW_CANDIDATE_TIMEOUT_MS + 4_000;
export const AUTO_REVIEW_AUXILIARY_TIMEOUT_MS = 40_000;
export const AUTO_REVIEW_TOTAL_TIMEOUT_MS = AUTO_REVIEW_CHAIN_TIMEOUT_MS + AUTO_REVIEW_AUXILIARY_TIMEOUT_MS;
export const AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS = AUTO_REVIEW_TOTAL_TIMEOUT_MS + 1_000;
const AUTO_REVIEW_TRANSIENT_RETRY_ATTEMPTS = 2;
const AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS = 100;

interface AutoReviewModelRouterLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface AutoReviewModelRouterDeps {
  logger: AutoReviewModelRouterLogger;
  candidates: readonly DedicatedAutoReviewCandidate[];
  requestCandidate: (
    prompt: string,
    candidate: DedicatedAutoReviewCandidate,
    opts: { timeoutMs: number; signal?: AbortSignal; sessionId?: string; transportTrace?: UtilityTransportTrace },
  ) => Promise<UtilityTextResult>;
  createAuxiliaryFallback?: () => AutoReviewAuxiliaryFallback | undefined;
  parseDecision?: (text: string) => AutoReviewDecision | null;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function transientCandidateFailure(result: UtilityTextResult): boolean {
  if (result.ok) return false;
  if (result.attempts.some((attempt) => attempt.reason === 'http_error' && attempt.quotaExhausted)) return false;
  return result.attempts.some((attempt) => {
    if (attempt.status !== 'failed') return false;
    if (
      attempt.reason === 'timeout'
      || attempt.reason === 'empty_response'
      || attempt.reason === 'request_failed'
    ) {
      return true;
    }
    return attempt.reason === 'http_error'
      && (attempt.httpStatus === 408 || attempt.httpStatus === 429 || attempt.httpStatus >= 500);
  });
}

function candidateRequestFailure(
  candidate: DedicatedAutoReviewCandidate,
): UtilityTextResult {
  return {
    ok: false,
    reason: 'all_candidates_failed',
    attempts: [{
      providerId: candidate.providerId,
      model: candidate.model,
      transport: candidate.transport,
      status: 'failed',
      reason: 'request_failed',
    }],
  };
}

function candidateTimeoutFailure(
  candidate: DedicatedAutoReviewCandidate,
): UtilityTextResult {
  return {
    ok: false,
    reason: 'timeout',
    attempts: [{
      providerId: candidate.providerId,
      model: candidate.model,
      transport: candidate.transport,
      status: 'failed',
      reason: 'timeout',
    }],
  };
}

function safeFailureReason(result: UtilityTextResult): string {
  if (result.ok) return 'none';
  const failed = result.attempts.find((attempt) => attempt.status === 'failed');
  return failed?.reason ?? result.attempts[0]?.reason ?? result.reason;
}

function reviewFailure(result: UtilityTextResult): AutoReviewTextFailure['failure'] {
  if (result.ok) return result.text.trim() ? 'malformed' : 'empty_response';
  const failed = result.attempts.find((attempt) => attempt.status === 'failed');
  if (failed?.reason === 'http_error') return 'http_error';
  if (failed?.reason === 'timeout' || result.reason === 'timeout') return 'timeout';
  if (failed?.reason === 'empty_response' || result.reason === 'empty_response') return 'empty_response';
  if (failed || result.attempts.some((attempt) => attempt.reason === 'auth_probe_failed')) return 'request_failed';
  return result.reason === 'no_candidate' && result.attempts.length > 0
    ? 'no_available_model' : 'configuration_unavailable';
}

interface PendingCandidateAttempt {
  candidate: DedicatedAutoReviewCandidate;
  attempt: number;
}

export function createAutoReviewModelRouter(
  deps: AutoReviewModelRouterDeps,
): (prompt: string, signal?: AbortSignal, sessionId?: string) => Promise<string | AutoReviewTextFailure | null> {
  const candidates = deps.candidates;
  const requestCandidate = deps.requestCandidate;
  const parseDecision = deps.parseDecision ?? parseAutoPermissionReviewDecision;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepWithSignal;

  return async (prompt, parentSignal, sessionId?: string) => {
    const startedAt = now();
    let failure: AutoReviewTextFailure['failure'] = 'no_available_model';
    const reviewCandidates: UtilityTextAttempt[] = [];
    let quotaExhausted = false;
    const recordFailure = (result: UtilityTextResult) => {
      if (!result.ok) {
        reviewCandidates.push(...result.attempts);
        quotaExhausted ||= result.attempts.some((attempt) => attempt.reason === 'http_error' && attempt.quotaExhausted === true);
      }
      const next = reviewFailure(result);
      if (next !== 'no_available_model' || failure === 'no_available_model') failure = next;
    };
    let auxiliaryState = 'not_configured';
    let auxiliaryFallback: AutoReviewAuxiliaryFallback | undefined;
    try {
      auxiliaryFallback = deps.createAuxiliaryFallback?.();
      if (auxiliaryFallback) auxiliaryState = 'configured';
    } catch {
      auxiliaryState = 'configuration_unavailable';
      failure = 'configuration_unavailable';
      deps.logger.warn('auto-review auxiliary fallback unavailable', { reason: 'configuration_unavailable' });
    }
    const deadlineAt = startedAt + AUTO_REVIEW_CHAIN_TIMEOUT_MS;
    const totalTimeoutMs = auxiliaryFallback ? AUTO_REVIEW_TOTAL_TIMEOUT_MS : AUTO_REVIEW_CHAIN_TIMEOUT_MS;
    const totalDeadlineAt = startedAt + totalTimeoutMs;
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (parentSignal?.aborted) abortFromParent();
    else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
    const deadline = setTimeout(() => controller.abort(), totalTimeoutMs);

    try {
      const queue: PendingCandidateAttempt[] = candidates.map((candidate) => ({ candidate, attempt: 1 }));
      while (queue.length > 0 && !controller.signal.aborted) {
        const { candidate, attempt } = queue.shift()!;
        const remainingMs = deadlineAt - now();
        if (remainingMs <= 0) { failure = 'timeout'; break; }
        if (attempt > 1 && remainingMs < AUTO_REVIEW_CANDIDATE_TIMEOUT_MS) {
          deps.logger.warn('auto-review model candidate retry skipped', {
            candidateId: candidate.id,
            providerId: candidate.providerId,
            model: candidate.model,
            attempt,
            reason: 'insufficient_budget',
            remainingMs,
          });
          continue;
        }
        const attemptStartedAt = now();
        const transportTrace = createUtilityTransportTrace();
        let result: UtilityTextResult;
        try {
          const timeoutMs = Math.min(
            queue.length > 0 ? AUTO_REVIEW_HANDOFF_TIMEOUT_MS : AUTO_REVIEW_CANDIDATE_TIMEOUT_MS,
            remainingMs,
          );
          result = await requestUtilityTextWithinTimeout(
            (signal) => requestCandidate(prompt, candidate, { timeoutMs, signal, sessionId, transportTrace }),
            timeoutMs,
            controller.signal,
            () => candidateTimeoutFailure(candidate),
          );
        } catch {
          result = candidateRequestFailure(candidate);
        }
        const durationMs = now() - attemptStartedAt;
        const transport = transportTrace.fields();
        if (controller.signal.aborted) break;

        if (result.ok) {
          const decision = parseDecision(result.text);
          if (decision) {
            deps.logger.debug('auto-review model candidate completed', {
              candidateId: candidate.id,
              providerId: candidate.providerId,
              model: candidate.model,
              attempt,
              verdict: decision.verdict,
              durationMs: now() - startedAt,
            });
            return JSON.stringify(decision);
          }
          recordFailure(result);
          const pendingAttempts = queue.length;
          const retriable = attempt < AUTO_REVIEW_TRANSIENT_RETRY_ATTEMPTS
            && !controller.signal.aborted;
          const retryDeferred = retriable && pendingAttempts > 0;
          const retryInPlace = retriable && !retryDeferred && deadlineAt - now() >= (
            AUTO_REVIEW_CANDIDATE_TIMEOUT_MS
            + AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS
          );
          deps.logger.warn('auto-review model candidate returned malformed decision', {
            candidateId: candidate.id,
            providerId: candidate.providerId,
            model: candidate.model,
            attempt,
            retrying: retryInPlace ? 'in_place' : retryDeferred ? 'deferred' : false,
            durationMs,
          });
          if (retryInPlace) {
            await sleep(AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS, controller.signal);
            queue.unshift({ candidate, attempt: attempt + 1 });
          } else if (retryDeferred) {
            queue.push({ candidate, attempt: attempt + 1 });
          }
          continue;
        }
        recordFailure(result);

        const failureReason = safeFailureReason(result);
        const pendingAttempts = queue.length;
        const retriable = attempt < AUTO_REVIEW_TRANSIENT_RETRY_ATTEMPTS
          && transientCandidateFailure(result)
          && !controller.signal.aborted;
        const retryInPlace = retriable
          && !(failureReason === 'timeout' && pendingAttempts > 0)
          && deadlineAt - now() >= (
          AUTO_REVIEW_CANDIDATE_TIMEOUT_MS
          + AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS
          + pendingAttempts * AUTO_REVIEW_CANDIDATE_TIMEOUT_MS
        );
        const retryDeferred = retriable && !retryInPlace && pendingAttempts > 0;
        deps.logger.warn('auto-review model candidate failed', {
          candidateId: candidate.id,
          providerId: candidate.providerId,
          model: candidate.model,
          attempt,
          reason: failureReason,
          retrying: retryInPlace ? 'in_place' : retryDeferred ? 'deferred' : false,
          durationMs,
          ...(failureReason === 'timeout' ? transport : {}),
        });
        if (retryInPlace) {
          await sleep(AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS, controller.signal);
          queue.unshift({ candidate, attempt: attempt + 1 });
        } else if (retryDeferred) {
          queue.push({ candidate, attempt: attempt + 1 });
        }
      }

      if (auxiliaryFallback && !controller.signal.aborted) {
        const auxiliaryStartedAt = now();
        const auxiliaryDeadlineAt = Math.min(auxiliaryStartedAt + AUTO_REVIEW_AUXILIARY_TIMEOUT_MS, totalDeadlineAt);
        const timeoutMs = auxiliaryDeadlineAt - auxiliaryStartedAt;
        if (timeoutMs > 0) {
          try {
            const result = await requestUtilityTextWithinTimeout(
              (signal) => auxiliaryFallback(prompt, {
                timeoutMs: AUTO_REVIEW_CANDIDATE_TIMEOUT_MS,
                signal,
                sessionId,
                validateResponse: (text) => parseDecision(text) !== null,
                retry: {
                  shouldRetry: (result, attempt) => attempt < AUTO_REVIEW_TRANSIENT_RETRY_ATTEMPTS
                    && !result.attempts.some(item => item.quotaExhausted)
                    && transientCandidateFailure(result),
                  beforeRetry: async () => {
                    if (signal.aborted || auxiliaryDeadlineAt - now() <
                      AUTO_REVIEW_CANDIDATE_TIMEOUT_MS + AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS) return false;
                    await sleep(AUTO_REVIEW_TRANSIENT_RETRY_BACKOFF_MS, signal);
                    return !signal.aborted && auxiliaryDeadlineAt - now() >= AUTO_REVIEW_CANDIDATE_TIMEOUT_MS;
                  },
                },
              }),
              timeoutMs,
              controller.signal,
              () => ({ ok: false, reason: 'timeout', attempts: [] }),
            );
            const decision = result.ok ? parseDecision(result.text) : null;
            if (decision && !controller.signal.aborted) {
              deps.logger.debug('auto-review auxiliary fallback completed', {
                providerId: result.ok ? result.providerId : undefined,
                model: result.ok ? result.model : undefined,
                verdict: decision.verdict,
                durationMs: now() - startedAt,
              });
              return JSON.stringify(decision);
            }
            recordFailure(result);
            deps.logger.warn('auto-review auxiliary fallback failed', {
              reason: result.ok ? 'malformed_decision' : safeFailureReason(result),
            });
          } catch {
            failure = 'request_failed';
            deps.logger.warn('auto-review auxiliary fallback failed', { reason: 'request_failed' });
          }
        }
      }
    } finally {
      clearTimeout(deadline);
      parentSignal?.removeEventListener('abort', abortFromParent);
    }

    deps.logger.warn('auto-review model chain exhausted', {
      reason: parentSignal?.aborted ? 'cancelled' : controller.signal.aborted ? 'timeout' : failure,
      auxiliaryFallback: auxiliaryState,
      candidates: candidates.length,
      aborted: controller.signal.aborted,
      durationMs: now() - startedAt,
    });
    if (parentSignal?.aborted) return null;
    return { failure: quotaExhausted ? 'quota_exhausted' : controller.signal.aborted ? 'timeout' : failure, reviewCandidates };
  };
}
