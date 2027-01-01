import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAutoReviewUnavailableNotice, getAutoReviewDelegateHardCeilingMs, resolveAutoReviewDecision } from '@cindy/maker-core';
import { createAutoPermissionReviewer } from '../auto-permission-reviewer.js';
import { createAutoReviewAskText } from '../autoReviewAskText.js';

import type { UtilityTextResult } from '../../../shared/utilityTextResult.js';
import { DEDICATED_AUTO_REVIEW_CANDIDATES, type AutoReviewAuxiliaryFallback } from '../../utility-model/oneShotCandidates.js';
import {
  AUTO_REVIEW_CANDIDATE_TIMEOUT_MS,
  AUTO_REVIEW_HANDOFF_TIMEOUT_MS,
  AUTO_REVIEW_CHAIN_TIMEOUT_MS,
  AUTO_REVIEW_AUXILIARY_TIMEOUT_MS,
  AUTO_REVIEW_TOTAL_TIMEOUT_MS,
  AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS,
  createAutoReviewModelRouter,
} from '../auto-review-model-router.js';

const hostAskText = createAutoReviewAskText((key) => key);

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() });

function failed(
  candidate: (typeof DEDICATED_AUTO_REVIEW_CANDIDATES)[number],
  reason: 'timeout' | 'empty_response' | 'request_failed' | 'http_error',
  httpStatus?: number,
): UtilityTextResult {
  return {
    ok: false,
    reason: reason === 'timeout' || reason === 'empty_response' ? reason : 'all_candidates_failed',
    attempts: [reason === 'http_error'
      ? {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        status: 'failed',
        reason,
        httpStatus: httpStatus ?? 500,
      }
      : {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        status: 'failed',
        reason,
      }],
  };
}

function succeeded(
  candidate: (typeof DEDICATED_AUTO_REVIEW_CANDIDATES)[number],
  text: string,
): UtilityTextResult {
  return {
    ok: true,
    text,
    providerId: candidate.providerId,
    model: candidate.model,
    transport: candidate.transport,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('dedicated Auto-review candidate policy', () => {
  it.each(['dedicated', 'auxiliary'] as const)('preserves %s quota through the reviewer and Core without retrying it', async (phase) => {
    const log = logger();
    const quota = {
      ...failed(DEDICATED_AUTO_REVIEW_CANDIDATES[0], 'http_error', 429),
      attempts: [{ providerId: 'xd', model: 'cindy/auto-review', transport: 'litellm-chat-completions',
        status: 'failed', reason: 'http_error', httpStatus: 429, quotaExhausted: true }],
    } as UtilityTextResult;
    const requestCandidate = vi.fn(async (_prompt, candidate) => phase === 'dedicated' && candidate.id === DEDICATED_AUTO_REVIEW_CANDIDATES[0].id
      ? quota : { ok: false, reason: 'no_candidate', attempts: [{ providerId: candidate.providerId,
        model: candidate.model, transport: candidate.transport, status: 'skipped', reason: 'not_authenticated' }] } as UtilityTextResult);
    const route = createAutoReviewModelRouter({ logger: log, requestCandidate,
      createAuxiliaryFallback: () => phase === 'auxiliary' ? async () => quota : undefined });
    const reviewer = createAutoPermissionReviewer({ hostAskText, logger: log, managesRetries: true,
      requestText: (_request, prompt, { signal }) => route(prompt, signal) });
    const decision = await resolveAutoReviewDecision({ agentKind: 'pi', model: 'task-model',
      providerId: 'task-provider', userIntent: 'Run the build', action: { kind: 'exec', command: 'npm run build' },
      workspaceRoots: ['/repo'], platform: 'win32' }, reviewer);
    expect(requestCandidate).toHaveBeenCalledTimes(3);
    expect(decision).toMatchObject({ verdict: 'ask', unavailable: true, unavailableReason: 'quota_exhausted' });
    const emit = vi.fn();
    createAutoReviewUnavailableNotice(emit).notify(decision);
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('[AUTO_REVIEW_UNAVAILABLE_QUOTA]'));
    expect(emit.mock.calls[0][0]).not.toContain('Full access');
    expect(log.warn).toHaveBeenCalledWith('auto permission reviewer attempt failed', expect.objectContaining({
      failure: 'quota_exhausted', reviewCandidates: expect.arrayContaining([expect.objectContaining({
        providerId: 'xd', model: 'cindy/auto-review', reason: 'http_error', httpStatus: 429,
      })]),
    }));
  });

  it('preserves missing-model diagnostics through the reviewer and Core notice', async () => {
    const log = logger();
    const route = createAutoReviewModelRouter({
      logger: log,
      requestCandidate: async (_prompt, candidate) => ({
        ok: false, reason: 'no_candidate', attempts: [{
          providerId: candidate.providerId, model: candidate.model, transport: candidate.transport,
          status: 'skipped', reason: 'model_unavailable',
        }],
      }),
      createAuxiliaryFallback: () => undefined,
    });
    const reviewer = createAutoPermissionReviewer({
      hostAskText,
      logger: log, managesRetries: true, requestText: (_request, prompt, { signal }) => route(prompt, signal),
    });
    const decision = await resolveAutoReviewDecision({
      agentKind: 'pi', model: 'custom-model', userIntent: 'Run the build',
      action: { kind: 'exec', command: 'npm run build' }, workspaceRoots: ['/repo'], platform: 'win32',
    }, reviewer);
    expect(decision).toMatchObject({ verdict: 'ask', unavailable: true, unavailableReason: 'no_available_model' });
    const emit = vi.fn();
    const notice = createAutoReviewUnavailableNotice(emit);
    notice.notify(decision);
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('[AUTO_REVIEW_NO_AVAILABLE_MODEL]'));
    expect(log.warn).toHaveBeenCalledWith('auto-review model chain exhausted', expect.objectContaining({
      reason: 'no_available_model', auxiliaryFallback: 'not_configured',
    }));
  });

  it('keeps both routing phases inside the host and core deadlines', () => {
    expect(AUTO_REVIEW_TOTAL_TIMEOUT_MS).toBe(AUTO_REVIEW_CHAIN_TIMEOUT_MS + AUTO_REVIEW_AUXILIARY_TIMEOUT_MS);
    expect(AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS).toBeGreaterThan(AUTO_REVIEW_TOTAL_TIMEOUT_MS);
    expect(AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS).toBeLessThan(getAutoReviewDelegateHardCeilingMs());
  });

  it.each(['http_error', 'timeout', 'empty_response', 'malformed', 'configuration_unavailable'] as const)(
    'does not describe %s as missing review configuration', async (failure) => {
      const log = logger();
      const route = createAutoReviewModelRouter({
        logger: log, sleep: async () => {},
        requestCandidate: async (_prompt, candidate) => {
          if (candidate !== DEDICATED_AUTO_REVIEW_CANDIDATES[0]) return {
            ok: false, reason: 'no_candidate', attempts: [{
              providerId: candidate.providerId, model: candidate.model, transport: candidate.transport,
              status: 'skipped', reason: 'model_unavailable',
            }],
          };
          if (failure === 'malformed') return succeeded(candidate, 'PRIVATE_MODEL_OUTPUT');
          if (failure === 'configuration_unavailable') return { ok: false, reason: 'no_candidate', attempts: [] };
          return failed(candidate, failure, 401);
        },
      });
      const reviewer = createAutoPermissionReviewer({
        hostAskText,
        logger: log, managesRetries: true, requestText: (_request, prompt, { signal }) => route(prompt, signal),
      });
      const decision = await resolveAutoReviewDecision({
        agentKind: 'pi', model: 'custom-model', userIntent: 'Run the build', action: { kind: 'exec', command: 'npm run build' },
        workspaceRoots: ['/repo'], platform: 'win32',
      }, reviewer);
      expect(decision).toMatchObject({ verdict: 'ask', unavailable: true });
      expect(decision.unavailableReason).toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith('auto-review model chain exhausted', expect.objectContaining({ reason: failure }));
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('PRIVATE_MODEL_OUTPUT');
    },
  );

  it('preserves dedicated review when reading auxiliary settings fails', async () => {
    const route = createAutoReviewModelRouter({
      logger: logger(),
      createAuxiliaryFallback: () => { throw new Error('settings unavailable'); },
      requestCandidate: async (_prompt, candidate) => succeeded(candidate, '{"verdict":"allow"}'),
    });
    await expect(route('classify')).resolves.toBe('{"verdict":"allow"}');
  });

  it('uses the captured custom fallback only after all dedicated candidates fail', async () => {
    const calls: string[] = [];
    const fallback = vi.fn(async (_prompt, opts) => {
      calls.push('custom');
      expect(opts.validateResponse('not json')).toBe(false);
      expect(opts.validateResponse('{"verdict":"ask"}')).toBe(true);
      return succeeded(DEDICATED_AUTO_REVIEW_CANDIDATES[0], '{"verdict":"allow"}');
    });
    const capture = vi.fn(() => {
      calls.push('capture');
      return fallback;
    });
    const route = createAutoReviewModelRouter({
      logger: logger(),
      createAuxiliaryFallback: capture,
      requestCandidate: async (_prompt, candidate) => {
        calls.push(candidate.id);
        return failed(candidate, 'http_error', 402);
      },
    });

    await expect(route('classify')).resolves.toBe('{"verdict":"allow"}');
    expect(calls).toEqual(['capture', 'cindy-gateway', 'chatgpt-auto-review', 'chatgpt-luna', 'custom']);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it.each(['allow', 'block', 'ask'])('stops on a valid dedicated %s decision', async (verdict) => {
    const fallback = vi.fn();
    const requestCandidate = vi.fn(async (_prompt, candidate) => succeeded(candidate, JSON.stringify({ verdict })));
    const route = createAutoReviewModelRouter({
      logger: logger(), requestCandidate, createAuxiliaryFallback: () => fallback,
    });

    await expect(route('classify')).resolves.toBe(JSON.stringify({ verdict }));
    expect(requestCandidate).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'throws', 'unavailable'])('returns unavailable when the custom fallback %s', async (failure) => {
    const route = createAutoReviewModelRouter({
      logger: logger(),
      requestCandidate: async (_prompt, candidate) => failed(candidate, 'http_error', 402),
      createAuxiliaryFallback: () => async () => {
        if (failure === 'throws') throw new Error('private credential detail');
        if (failure === 'unavailable') return { ok: false, reason: 'no_candidate', attempts: [] };
        return succeeded(DEDICATED_AUTO_REVIEW_CANDIDATES[0], 'not a decision');
      },
    });
    await expect(route('classify')).resolves.toMatchObject({ failure: failure === 'malformed' ? 'malformed' : failure === 'throws' ? 'request_failed' : 'configuration_unavailable' });
  });

  it('reserves a full auxiliary budget after the dedicated phase exhausts its deadline', async () => {
    vi.useFakeTimers();
    const fallback = vi.fn<AutoReviewAuxiliaryFallback>(() => new Promise<UtilityTextResult>(() => undefined));
    const route = createAutoReviewModelRouter({
      logger: logger(),
      candidates: Array.from({ length: 8 }, () => DEDICATED_AUTO_REVIEW_CANDIDATES[0]),
      requestCandidate: () => new Promise<UtilityTextResult>(() => undefined),
      createAuxiliaryFallback: () => fallback,
    });
    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_CHAIN_TIMEOUT_MS);
    expect(fallback).toHaveBeenCalledTimes(1);
    const signal = fallback.mock.calls[0]![1].signal!;
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_AUXILIARY_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ failure: 'timeout' });
    expect(signal.aborted).toBe(true);
  });

  it('cancels an auxiliary request even if it ignores its abort signal', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => { started = resolve; });
    let signal!: AbortSignal;
    const route = createAutoReviewModelRouter({
      logger: logger(),
      requestCandidate: async (_prompt, candidate) => failed(candidate, 'http_error', 402),
      createAuxiliaryFallback: () => async (_prompt, opts) => {
        signal = opts.signal!;
        started();
        return new Promise<UtilityTextResult>(() => undefined);
      },
    });
    const pending = route('classify', controller.signal);
    await fallbackStarted;
    controller.abort();
    await expect(pending).resolves.toBeNull();
    expect(signal.aborted).toBe(true);
  });

  it('budgets exactly one full timeout per candidate plus a small margin', () => {
    expect(AUTO_REVIEW_CHAIN_TIMEOUT_MS).toBe(
      DEDICATED_AUTO_REVIEW_CANDIDATES.length * AUTO_REVIEW_CANDIDATE_TIMEOUT_MS + 4_000,
    );
  });

  it('contains only the managed Gateway and supported subscription models in fixed order', () => {
    expect(DEDICATED_AUTO_REVIEW_CANDIDATES.map((candidate) => [
      candidate.providerId,
      candidate.model,
    ])).toEqual([
      ['xd', 'cindy/auto-review'],
      ['openai', 'codex-auto-review'],
      ['openai', 'gpt-6-luna'],
    ]);
    expect(JSON.stringify(DEDICATED_AUTO_REVIEW_CANDIDATES)).not.toMatch(
      /xai|deepseek|kimi|custom|anthropic|claude/i,
    );
  });

  it('continues across malformed JSON, HTTP errors, and empty responses', async () => {
    const log = logger();
    const calls: string[] = [];
    const requestCandidate = vi.fn(async (_prompt, candidate) => {
      calls.push(candidate.id);
      switch (candidate.id) {
        case 'cindy-gateway':
          return succeeded(candidate, 'not json');
        case 'chatgpt-auto-review':
          return failed(candidate, 'http_error', 400);
        case 'chatgpt-luna':
          return calls.filter((id) => id === 'chatgpt-luna').length === 1
            ? failed(candidate, 'empty_response')
            : succeeded(candidate, '{"verdict":"allow","reason":"Routine"}');
        default:
          throw new Error('Unexpected Auto-review candidate');
      }
    });
    const route = createAutoReviewModelRouter({ logger: log, requestCandidate });

    await expect(route('classify')).resolves.toBe(
      '{"verdict":"allow","reason":"Routine"}',
    );
    expect(calls).toEqual([
      'cindy-gateway',
      'chatgpt-auto-review',
      'chatgpt-luna',
      'chatgpt-luna',
    ]);
  });

  it('retries a quick transient provider failure in place', async () => {
    const candidate = DEDICATED_AUTO_REVIEW_CANDIDATES[0];
    const requestCandidate = vi.fn()
      .mockRejectedValueOnce(new Error('credential refresh failed with sensitive details'))
      .mockResolvedValueOnce(succeeded(candidate, '{"verdict":"block"}'));
    const route = createAutoReviewModelRouter({ logger: logger(), requestCandidate });

    await expect(route('classify')).resolves.toBe('{"verdict":"block"}');
    expect(requestCandidate).toHaveBeenCalledTimes(2);
    expect(requestCandidate.mock.calls.map((call) => call[1].id)).toEqual([
      'cindy-gateway',
      'cindy-gateway',
    ]);
  });

  it('hands a silent candidate over to the next one after the short handoff timeout', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const requestCandidate = vi.fn((_prompt, candidate) => {
      calls.push(candidate.id);
      if (candidate.id === 'cindy-gateway') {
        return new Promise<UtilityTextResult>(() => undefined);
      }
      return Promise.resolve(succeeded(candidate, '{"verdict":"allow"}'));
    });
    const route = createAutoReviewModelRouter({ logger: logger(), requestCandidate });

    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_HANDOFF_TIMEOUT_MS);

    await expect(pending).resolves.toBe('{"verdict":"allow"}');
    expect(calls).toEqual(['cindy-gateway', 'chatgpt-auto-review']);
  });

  it('retries a timed-out gateway after unavailable fallbacks skip instantly', async () => {
    vi.useFakeTimers();
    const log = logger();
    const calls: string[] = [];
    const requestCandidate = vi.fn((_prompt, candidate) => {
      calls.push(candidate.id);
      if (candidate.id === 'cindy-gateway') {
        return calls.length === 1
          ? new Promise<UtilityTextResult>(() => undefined)
          : Promise.resolve(succeeded(candidate, '{"verdict":"allow"}'));
      }
      return Promise.resolve<UtilityTextResult>({ ok: false, reason: 'no_candidate', attempts: [] });
    });
    const route = createAutoReviewModelRouter({ logger: log, requestCandidate });

    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_HANDOFF_TIMEOUT_MS);

    await expect(pending).resolves.toBe('{"verdict":"allow"}');
    expect(calls).toEqual(['cindy-gateway', 'chatgpt-auto-review', 'chatgpt-luna', 'cindy-gateway']);
    expect(log.warn).toHaveBeenCalledWith('auto-review model candidate failed', expect.objectContaining({
      candidateId: 'cindy-gateway',
      reason: 'timeout',
      retrying: 'deferred',
    }));
  });

  it('keeps an earlier deferred gateway retry ahead of a later fallback retry', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const requestCandidate = vi.fn((_prompt, candidate) => {
      calls.push(candidate.id);
      if (candidate.id === 'chatgpt-auto-review') {
        return Promise.resolve<UtilityTextResult>({ ok: false, reason: 'no_candidate', attempts: [] });
      }
      if (candidate.id === 'cindy-gateway' && calls.length > 1) {
        return Promise.resolve(succeeded(candidate, '{"verdict":"allow"}'));
      }
      return new Promise<UtilityTextResult>(() => undefined);
    });
    const route = createAutoReviewModelRouter({ logger: logger(), requestCandidate });

    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_HANDOFF_TIMEOUT_MS * 2);

    await expect(pending).resolves.toBe('{"verdict":"allow"}');
    expect(calls).toEqual(['cindy-gateway', 'chatgpt-auto-review', 'chatgpt-luna', 'cindy-gateway']);
  });

  it('does not retry a timed-out candidate without a full timeout left', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const requestCandidate = vi.fn((_prompt, candidate) => {
      calls.push(candidate.id);
      return new Promise<UtilityTextResult>(() => undefined);
    });
    const log = logger();
    const route = createAutoReviewModelRouter({ logger: log, requestCandidate });

    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_CHAIN_TIMEOUT_MS);

    await expect(pending).resolves.toMatchObject({ failure: 'timeout' });
    expect(calls).toEqual([
      'cindy-gateway', 'chatgpt-auto-review', 'chatgpt-luna', 'cindy-gateway', 'chatgpt-auto-review',
    ]);
    const skipped = log.warn.mock.calls
      .filter(([message]) => message === 'auto-review model candidate retry skipped')
      .map(([, fields]) => fields.candidateId);
    expect(skipped).toEqual(['chatgpt-luna']);
  });

  it('aborts the in-flight request at the total deadline without starting another chain', async () => {
    vi.useFakeTimers();
    const observedSignals: AbortSignal[] = [];
    const repeatedCandidates = Array.from(
      { length: 8 },
      () => DEDICATED_AUTO_REVIEW_CANDIDATES[0],
    );
    const requestCandidate = vi.fn((_prompt, _candidate, opts) => {
      observedSignals.push(opts.signal as AbortSignal);
      return new Promise<UtilityTextResult>(() => undefined);
    });
    const route = createAutoReviewModelRouter({
      logger: logger(),
      candidates: repeatedCandidates,
      requestCandidate,
    });

    const pending = route('classify');
    await vi.advanceTimersByTimeAsync(AUTO_REVIEW_CHAIN_TIMEOUT_MS);

    await expect(pending).resolves.toMatchObject({ failure: 'timeout' });
    const attempts = Math.ceil(AUTO_REVIEW_CHAIN_TIMEOUT_MS / AUTO_REVIEW_HANDOFF_TIMEOUT_MS);
    expect(requestCandidate).toHaveBeenCalledTimes(attempts);
    expect(observedSignals).toHaveLength(attempts);
    expect(observedSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it('retries a malformed primary candidate after unavailable fallbacks skip', async () => {
    const log = logger();
    const calls: string[] = [];
    const requestCandidate = vi.fn(async (_prompt, candidate) => {
      calls.push(candidate.id);
      if (candidate.id === 'cindy-gateway') {
        return calls.length === 1
          ? succeeded(candidate, 'not valid json')
          : succeeded(candidate, '{"verdict":"allow"}');
      }
      return { ok: false as const, reason: 'no_candidate' as const, attempts: [] };
    });
    const route = createAutoReviewModelRouter({ logger: log, sleep: async () => {}, requestCandidate });

    await expect(route('classify')).resolves.toBe('{"verdict":"allow"}');
    expect(calls).toEqual(['cindy-gateway', 'chatgpt-auto-review', 'chatgpt-luna', 'cindy-gateway']);
    expect(log.warn).toHaveBeenCalledWith('auto-review model candidate returned malformed decision', expect.objectContaining({
      candidateId: 'cindy-gateway',
      attempt: 1,
      retrying: 'deferred',
    }));
  });

  it('retries a single malformed candidate in place once when budget remains', async () => {
    const log = logger();
    const candidate = DEDICATED_AUTO_REVIEW_CANDIDATES[0];
    const requestCandidate = vi.fn()
      .mockResolvedValueOnce(succeeded(candidate, '{"verdict":"maybe"}'))
      .mockResolvedValueOnce(succeeded(candidate, '{"verdict":"allow"}'));
    const route = createAutoReviewModelRouter({
      logger: log,
      candidates: [candidate],
      sleep: async () => {},
      requestCandidate,
    });

    await expect(route('classify')).resolves.toBe('{"verdict":"allow"}');
    expect(requestCandidate).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith('auto-review model candidate returned malformed decision', expect.objectContaining({
      candidateId: candidate.id,
      attempt: 1,
      retrying: 'in_place',
    }));
  });

  it('stops immediately when the owning reviewer aborts', async () => {
    const controller = new AbortController();
    const requestCandidate = vi.fn((_prompt, candidate, opts) =>
      new Promise<UtilityTextResult>((resolve) => {
        opts.signal?.addEventListener(
          'abort',
          () => resolve(failed(candidate, 'timeout')),
          { once: true },
        );
      }));
    const route = createAutoReviewModelRouter({ logger: logger(), requestCandidate });

    const pending = route('classify', controller.signal);
    controller.abort();

    await expect(pending).resolves.toBeNull();
    expect(requestCandidate).toHaveBeenCalledTimes(1);
  });
});
