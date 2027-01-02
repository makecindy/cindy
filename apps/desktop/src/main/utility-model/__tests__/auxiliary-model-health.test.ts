import { beforeEach, describe, expect, it, vi } from 'vitest';

const chainState: { source: 'auto' | 'custom' | 'env'; refs: string[] } = { source: 'auto', refs: [] };

vi.mock('../resolveAuxiliaryModelChain.js', () => ({
  getEffectiveAuxiliaryModelChain: () => ({ source: chainState.source, refs: [...chainState.refs] }),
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
  recoverTestedAuxiliaryRoutes,
  setAuxiliaryModelHealthBroadcaster,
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
  beforeEach(() => {
    chainState.source = 'auto';
    chainState.refs = [];
    setAuxiliaryModelHealthBroadcaster(undefined);
    __testing.reset();
  });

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

  it('clears a monitoring snapshot once ten consecutive successes empty the failure window', () => {
    const push = vi.fn();
    setAuxiliaryModelHealthBroadcaster(push);
    recordAuxiliaryModelResult(failed());
    recordAuxiliaryModelResult(failed());
    expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'monitoring', failureCount: 2, attemptCount: 2 });
    for (let i = 0; i < 9; i++) recordAuxiliaryModelResult(succeeded());
    expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'monitoring', failureCount: 1, attemptCount: 10 });
    push.mockClear();
    recordAuxiliaryModelResult(succeeded());
    expect(getAuxiliaryModelHealthSnapshot()).toEqual([]);
    expect(push).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ providerId: 'provider', model: 'model', removed: true }));
    recordAuxiliaryModelResult(failed());
    expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'monitoring', failureCount: 1, attemptCount: 10, failureRate: 0.1 });
  });

  it('expires a stale monitoring route after thirty minutes once its latest attempt succeeded', () => {
    vi.useFakeTimers();
    const push = vi.fn();
    setAuxiliaryModelHealthBroadcaster(push);
    try {
      recordAuxiliaryModelResult(failed());
      recordAuxiliaryModelResult(succeeded());
      expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'monitoring', failureCount: 1, attemptCount: 2, failureRate: 0.5 });
      vi.advanceTimersByTime(29 * 60_000);
      expect(getAuxiliaryModelHealthSnapshot()).toHaveLength(1);
      push.mockClear();
      vi.advanceTimersByTime(60_001);
      expect(getAuxiliaryModelHealthSnapshot()).toEqual([]);
      expect(push).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ providerId: 'provider', model: 'model', removed: true }));
    } finally { vi.useRealTimers(); }
  });

  it('preserves last-ten-attempt breaker history across expired healthy monitoring notices', () => {
    vi.useFakeTimers();
    try {
      for (let pair = 1; pair <= 5; pair++) {
        recordAuxiliaryModelResult(failed());
        const snapshot = getAuxiliaryModelHealthSnapshot()[0];
        if (pair < 3) {
          expect(snapshot).toMatchObject({ status: 'monitoring', failureCount: pair });
          recordAuxiliaryModelResult(succeeded());
          vi.advanceTimersByTime(31 * 60_000);
          expect(getAuxiliaryModelHealthSnapshot()).toEqual([]);
        } else if (pair < 5) {
          expect(snapshot).toMatchObject({ status: 'warning', failureCount: pair });
          recordAuxiliaryModelResult(succeeded());
          vi.advanceTimersByTime(31 * 60_000);
          expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'warning', failureCount: pair });
        } else {
          expect(snapshot).toMatchObject({ status: 'isolated', failureCount: 5 });
          expect(isAuxiliaryModelTemporarilyUnavailable('provider', 'model')).toBe(true);
        }
      }
    } finally { vi.useRealTimers(); }
  });

  it('ignores skipped model_unavailable candidates on the automatic chain while isolating custom picks', () => {
    const ref = 'cat:xd:codex:tencent/hy3';
    const skippedUnavailable = (): UtilityTextResult => ({
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: 'xd',
        model: 'tencent/hy3',
        transport: 'litellm-chat-completions',
        status: 'skipped',
        reason: 'model_unavailable',
        auxiliaryRef: ref,
      }],
    });
    chainState.source = 'auto';
    chainState.refs = [ref];
    recordAuxiliaryModelResult(skippedUnavailable());
    expect(getAuxiliaryModelHealthSnapshot()).toEqual([]);
    expect(isAuxiliaryModelTemporarilyUnavailable('xd', 'tencent/hy3', ref)).toBe(false);

    chainState.source = 'custom';
    chainState.refs = [ref];
    recordAuxiliaryModelResult(skippedUnavailable());
    expect(getAuxiliaryModelHealthSnapshot()[0]).toMatchObject({ status: 'isolated', reason: 'model_unavailable', model: 'tencent/hy3' });
    expect(isAuxiliaryModelTemporarilyUnavailable('xd', 'tencent/hy3', ref)).toBe(true);
  });

  it('clears a monitoring route when retested and saved', () => {
    const ref = 'cat:xd:codex:qwen/qwen3.8-flash';
    const push = vi.fn();
    chainState.source = 'custom';
    chainState.refs = [ref];
    setAuxiliaryModelHealthBroadcaster(push);
    recordAuxiliaryModelResult({
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [{
        providerId: 'xd',
        model: 'qwen/qwen3.8-flash',
        transport: 'litellm-chat-completions',
        status: 'failed',
        reason: 'request_failed',
        auxiliaryRef: ref,
      }],
    });
    expect(getAuxiliaryModelHealthSnapshot()[0]?.status).toBe('monitoring');
    push.mockClear();
    recoverTestedAuxiliaryRoutes([ref]);
    expect(getAuxiliaryModelHealthSnapshot()).toEqual([]);
    expect(push).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ auxiliaryRef: ref, removed: true }));
  });
});
