import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../resolveAuxiliaryModelChain.js', () => ({
  getEffectiveAuxiliaryModelChain: () => ({ source: 'auto', refs: [] }),
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test',
  isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'test', ownerGeneration: 1 }),
}));

import {
  __testing,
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
