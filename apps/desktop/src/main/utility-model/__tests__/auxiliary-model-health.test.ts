import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../resolveAuxiliaryModelChain.js', () => ({
  getEffectiveAuxiliaryModelChain: () => ({ source: 'auto', refs: [] }),
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test',
  isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'test', ownerGeneration: 1 }),
}));

import * as upstreamError from '../auxiliaryUpstreamError.js';
import {
  __testing,
  captureAuxiliaryHealthObserver,
  getAuxiliaryModelHealthSnapshot,
  isAuxiliaryModelTemporarilyUnavailable,
  recordAuxiliaryModelResult,
} from '../auxiliary-model-health.js';
import type { UtilityTextResult } from '../../../shared/utilityTextResult.js';

const failed = (reason: 'request_failed' | 'http_error' = 'request_failed'): UtilityTextResult => ({
  ok: false,
  reason: 'all_candidates_failed',
  attempts: [reason === 'http_error'
    ? {
        providerId: 'provider', model: 'model', transport: 'litellm-chat-completions',
        status: 'failed', reason: 'http_error', httpStatus: 403,
      }
    : {
        providerId: 'provider', model: 'model', transport: 'litellm-chat-completions',
        status: 'failed', reason: 'request_failed',
      }],
});

describe('auxiliary model health', () => {
  beforeEach(() => __testing.reset());

  it('warns after three transient failures, isolates after five, and recovers on success', () => {
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(failed());
    recordAuxiliaryModelResult(failed());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(failed());
    expect(getAuxiliaryModelHealthSnapshot()[0]?.status).toBe('warning');
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(failed());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(failed());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);

    recordAuxiliaryModelResult({
      ok: true,
      text: 'title',
      providerId: 'provider',
      model: 'model',
      transport: 'litellm-chat-completions',
    });
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
  });

  it('counts only failures among the last ten actual attempts, even on different days', () => {
    vi.useFakeTimers();
    try {
      const success = () => recordAuxiliaryModelResult({
        ok: true, providerId: 'provider', model: 'model', text: 'title', transport: 'litellm-chat-completions',
      });
      for (let i = 0; i < 7; i++) success();
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(86_400_000);
        recordAuxiliaryModelResult(failed());
      }
      expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'warning', failureCount: 3, attemptCount: 10 });
      success();
      recordAuxiliaryModelResult(failed());
      expect(getAuxiliaryModelHealthSnapshot()[0].status).toBe('warning');
      recordAuxiliaryModelResult(failed());
      expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'isolated', failureRate: 0.5 });
    } finally { vi.useRealTimers(); }
  });

  const succeeded = (): UtilityTextResult => ({
    ok: true, providerId: 'provider', model: 'model', text: 'title', transport: 'litellm-chat-completions',
  });
  const unsent = (): UtilityTextResult => {
    const result = failed();
    upstreamError.markUnsentConnection(result.attempts![0]);
    return result;
  };
  const isolate = () => { for (let i = 0; i < 5; i++) recordAuxiliaryModelResult(failed()); };

  it('does not isolate again at the first unsent connection failure after one successful probe that ended an isolation', () => {
    vi.useFakeTimers();
    try {
      isolate();
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
      vi.advanceTimersByTime(61_000);
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
      recordAuxiliaryModelResult(succeeded());
      expect(getAuxiliaryModelHealthSnapshot()[0].status).toBe('recovered');
      recordAuxiliaryModelResult(unsent());
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
      expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'warning', failureCount: 6, attemptCount: 7 });
      for (let i = 0; i < 3; i++) {
        recordAuxiliaryModelResult(unsent());
        expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
      }
      recordAuxiliaryModelResult(unsent());
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['a failure without unsent evidence', { reason: 'request_failed' }],
    ['a timeout', { reason: 'timeout' }],
    ['an empty response', { reason: 'empty_response' }],
    ['a 503', { reason: 'http_error', httpStatus: 503 }],
    ['an exhausted quota', { reason: 'http_error', httpStatus: 429, quotaExhausted: true }],
  ] as const)('isolates again at once on %s after recovery', (_label, failure) => {
    isolate();
    recordAuxiliaryModelResult(succeeded());
    expect(getAuxiliaryModelHealthSnapshot()[0].status).toBe('recovered');
    recordAuxiliaryModelResult({
      ok: false, reason: 'all_candidates_failed',
      attempts: [{ providerId: 'provider', model: 'model', transport: 'litellm-chat-completions', status: 'failed', ...failure }],
    });
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });

  it('gives no extra tolerance after a late success from a request older than the isolation', () => {
    const late = captureAuxiliaryHealthObserver();
    isolate();
    late(succeeded());
    recordAuxiliaryModelResult(unsent());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });

  it('starts a fresh count when a newer request succeeds after a late success', () => {
    const late = captureAuxiliaryHealthObserver();
    isolate();
    late(succeeded());
    captureAuxiliaryHealthObserver()(succeeded());
    for (let i = 0; i < 4; i++) recordAuxiliaryModelResult(unsent());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(unsent());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });

  it('keeps an isolation after a failed probe and still isolates deterministic failures right after recovery', () => {
    vi.useFakeTimers();
    try {
      isolate();
      vi.advanceTimersByTime(61_000);
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
      recordAuxiliaryModelResult(failed());
      expect(getAuxiliaryModelHealthSnapshot()[0].status).toBe('isolated');
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
      vi.advanceTimersByTime(61_000);
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
      recordAuxiliaryModelResult(succeeded());
      recordAuxiliaryModelResult(failed('http_error'));
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('still counts earlier failures when the route was only warned and never isolated before a success', () => {
    for (let i = 0; i < 4; i++) recordAuxiliaryModelResult(failed());
    recordAuxiliaryModelResult(succeeded());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    recordAuxiliaryModelResult(failed());
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });

  it('isolates deterministic authorization failures immediately', () => {
    recordAuxiliaryModelResult(failed('http_error'));
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });

  it('does not isolate a single ordinary 400 or 422 contract failure', () => {
    for (const status of [400, 422]) {
      __testing.reset();
      recordAuxiliaryModelResult({
        ok: false,
        reason: 'all_candidates_failed',
        attempts: [{
          providerId: 'provider',
          model: 'model',
          transport: 'litellm-chat-completions',
          status: 'failed',
          reason: 'http_error',
          httpStatus: status,
        }],
      });
      expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(false);
    }
  });

  it('isolates an explicit model-unavailable classification immediately', () => {
    recordAuxiliaryModelResult({
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: 'provider',
        model: 'model',
        transport: 'litellm-chat-completions',
        status: 'failed',
        reason: 'model_unavailable',
      }],
    });
    expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
  });
});
