import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

import {
  createClaudeAutoClassifierFailureObserver,
  createClaudeAutoPermissionFallbackCoordinator,
  isClaudeAutoClassifierRequest,
  setClaudeAutoClassifierUnavailableListener,
  type ClaudeAutoPermissionFallbackDeps,
} from '../claude-auto-permission-fallback.js';

const CLASSIFIER_PREFIX = 'You are a security monitor for autonomous AI coding agents.';

function requestBody(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: 'claude-opus-4-8',
      max_tokens: 64,
      system: [{ type: 'text', text: `${CLASSIFIER_PREFIX}\nRules` }],
      messages: [],
      ...overrides,
    }),
  );
}

function ctx(overrides: Partial<ResponseObserverCtx> = {}): ResponseObserverCtx {
  return {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    upstreamBase: 'https://relay.example',
    status: 429,
    requestHeaders: { 'x-claude-code-session-id': 'sdk-1' },
    responseHeaders: {},
    requestBody: requestBody(),
    ...overrides,
  };
}

function createDeps(overrides: Partial<ClaudeAutoPermissionFallbackDeps> = {}) {
  const useCindyAutoReviewFallback = vi.fn(async () => {});
  const deps: ClaudeAutoPermissionFallbackDeps = {
    getSession: vi.fn(() => ({ agentKind: 'claude-code', useCindyAutoReviewFallback })),
    getSessionMeta: vi.fn(async () => ({ permissionMode: 'auto' as const })),
    logger: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { deps, useCindyAutoReviewFallback };
}

afterEach(() => {
  setClaudeAutoClassifierUnavailableListener(() => {});
});

describe('Claude Auto classifier request detection', () => {
  it('accepts the observed array and string system prompt shapes', () => {
    expect(isClaudeAutoClassifierRequest(requestBody())).toBe(true);
    expect(
      isClaudeAutoClassifierRequest(requestBody({ system: `${CLASSIFIER_PREFIX}\nRules` })),
    ).toBe(true);
  });

  it('skips the leading attribution block injected by oauth-spawn CC (issue #758)', () => {
    const attribution = {
      type: 'text',
      text: 'x-anthropic-billing-header: cc_version=2.1.112.system; cc_entrypoint=cli; cch=00000;',
    };
    expect(
      isClaudeAutoClassifierRequest(
        requestBody({
          system: [attribution, { type: 'text', text: `${CLASSIFIER_PREFIX}\nRules` }],
        }),
      ),
    ).toBe(true);
    expect(
      isClaudeAutoClassifierRequest(
        requestBody({
          system: [attribution, { type: 'text', text: 'You are Claude Code, Anthropic official CLI' }],
        }),
      ),
    ).toBe(false);
    expect(isClaudeAutoClassifierRequest(requestBody({ system: [attribution] }))).toBe(false);
  });

  it('detects every classifier max_tokens shape (fast 256 / stage1 64 / thinking 8192)', () => {
    for (const max_tokens of [64, 256, 8192, 65, 320, 8256, 16384]) {
      expect(isClaudeAutoClassifierRequest(requestBody({ max_tokens }))).toBe(true);
    }
  });

  it('fails closed for malformed or lookalike requests', () => {
    expect(isClaudeAutoClassifierRequest(Buffer.from('{bad json'))).toBe(false);
    expect(isClaudeAutoClassifierRequest(requestBody({ system: 'ordinary assistant' }))).toBe(
      false,
    );
    expect(isClaudeAutoClassifierRequest(requestBody({ system: [] }))).toBe(false);
    expect(
      isClaudeAutoClassifierRequest(
        requestBody({ system: 'You are Claude Code, Anthropic official CLI' }),
      ),
    ).toBe(false);
    expect(isClaudeAutoClassifierRequest(requestBody({ max_tokens: 32000 }))).toBe(false);
    expect(
      isClaudeAutoClassifierRequest(
        Buffer.from(JSON.stringify({ system: [{ type: 'text', text: CLASSIFIER_PREFIX }] })),
      ),
    ).toBe(false);
  });
});

describe('createClaudeAutoClassifierFailureObserver', () => {
  it('keeps Auto for a single transient failure burst (one episode)', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    for (const status of [408, 429, 503, 529, 429, 429]) {
      t += 1000;
      expect(observer(ctx({ status }))).toBeUndefined();
    }

    expect(listener).not.toHaveBeenCalled();
  });

  it('escalates persistent transient failures after 3 episodes without a success (#758)', () => {
    const signals: unknown[] = [];
    setClaudeAutoClassifierUnavailableListener((signal) => signals.push(signal));
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(signals).toEqual([]);
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(signals).toEqual([
      { sessionId: 'session-1', agentKind: 'claude-code', status: 429 },
    ]);

    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(signals).toHaveLength(1);
  });

  it('resets the episode counter when a classifier request succeeds in between', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 503 }));
    observer(ctx({ status: 200 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));

    expect(listener).not.toHaveBeenCalled();

    t += 31_000;
    observer(ctx({ status: 200, requestBody: requestBody({ system: 'ordinary assistant' }) }));
    observer(ctx({ status: 200, requestBody: Buffer.from('{bad json') }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('does not treat 3xx classifier responses as recovery', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    observer(ctx({ status: 302 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('expires episodes outside the 10-minute window', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    t += 11 * 60_000;
    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(listener).not.toHaveBeenCalled();
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('clears pending transient episodes when a deterministic failure downgrades immediately', () => {
    const signals: unknown[] = [];
    setClaudeAutoClassifierUnavailableListener((signal) => signals.push(signal));
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(() => 'session-1', {
      now: () => t,
    });

    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    observer(ctx({ status: 401 }));
    expect(signals).toEqual([
      { sessionId: 'session-1', agentKind: 'claude-code', status: 401 },
    ]);

    t += 31_000;
    observer(ctx({ status: 429 }));
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(signals).toHaveLength(1);
    t += 31_000;
    observer(ctx({ status: 429 }));
    expect(signals).toHaveLength(2);
  });

  it('tracks transient episodes per session independently', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    let t = 0;
    const observer = createClaudeAutoClassifierFailureObserver(
      (sdkId) => (sdkId === 'sdk-1' ? 'session-1' : 'session-2'),
      { now: () => t },
    );

    for (let i = 0; i < 2; i += 1) {
      observer(ctx({ status: 429 }));
      observer(ctx({ status: 429, requestHeaders: { 'x-claude-code-session-id': 'sdk-2' } }));
      t += 31_000;
    }
    expect(listener).not.toHaveBeenCalled();
  });

  it('reports non-transient classifier failures with the resolved business session id', () => {
    const signals: unknown[] = [];
    setClaudeAutoClassifierUnavailableListener((signal) => signals.push(signal));
    const observer = createClaudeAutoClassifierFailureObserver((sdkId) =>
      sdkId === 'sdk-1' ? 'session-1' : null,
    );

    expect(observer(ctx({ status: 400 }))).toBeUndefined();
    expect(observer(ctx({ status: 401 }))).toBeUndefined();
    expect(observer(ctx({ status: 403 }))).toBeUndefined();
    expect(observer(ctx({ status: 404 }))).toBeUndefined();
    expect(observer(ctx({ status: 422 }))).toBeUndefined();

    expect(signals).toEqual([
      { sessionId: 'session-1', agentKind: 'claude-code', status: 400 },
      { sessionId: 'session-1', agentKind: 'claude-code', status: 401 },
      { sessionId: 'session-1', agentKind: 'claude-code', status: 403 },
      { sessionId: 'session-1', agentKind: 'claude-code', status: 404 },
      { sessionId: 'session-1', agentKind: 'claude-code', status: 422 },
    ]);
  });

  describe('missed-detection visibility', () => {
    function createObserver(resolve: (sdkSessionId: string) => string | null, t: () => number) {
      const logger = { info: vi.fn(), warn: vi.fn() };
      return { logger, observer: createClaudeAutoClassifierFailureObserver(resolve, { now: t, logger }) };
    }

    function warnCounters(logger: { warn: ReturnType<typeof vi.fn> }, callIndex = 0) {
      return (logger.warn.mock.calls[callIndex]?.[1] as { counters?: Record<string, number> })?.counters;
    }

    it('warns when an error response carries no session header', () => {
      const listener = vi.fn();
      setClaudeAutoClassifierUnavailableListener(listener);
      const { logger, observer } = createObserver(() => 'session-1', () => 0);

      expect(observer(ctx({ status: 429, requestHeaders: {} }))).toBeUndefined();

      expect(listener).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('without session header');
      expect(warnCounters(logger)).toMatchObject({
        errorsMissingSessionHeader: 1,
        classifierFailures: 0,
      });
    });

    it('warns when the sdk session id cannot be resolved', () => {
      const { logger, observer } = createObserver(() => null, () => 0);

      expect(observer(ctx({ status: 500 }))).toBeUndefined();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('unresolvable sdk session id');
      expect(warnCounters(logger)).toMatchObject({ errorsUnresolvedSession: 1 });
    });

    it('counts non-classifier error responses without warning about them', () => {
      const { logger, observer } = createObserver(() => 'session-1', () => 0);

      observer(ctx({ status: 429, requestBody: requestBody({ system: 'ordinary assistant' }) }));
      expect(logger.warn).not.toHaveBeenCalled();

      observer(ctx({ status: 429, requestHeaders: {} }));
      expect(warnCounters(logger)).toMatchObject({
        errorsNotClassifier: 1,
        errorsMissingSessionHeader: 1,
      });
    });

    it('periodically snapshots the raw tallies at a production-visible level', () => {
      let t = 0;
      const { logger, observer } = createObserver(() => 'session-1', () => t);
      const notClassifier = requestBody({ system: 'ordinary assistant' });

      observer(ctx({ status: 429, requestBody: notClassifier }));
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info.mock.calls[0][0]).toContain('observation snapshot');
      expect((logger.info.mock.calls[0][1] as { counters?: Record<string, number> })?.counters)
        .toMatchObject({ errorsNotClassifier: 1 });

      for (let i = 0; i < 20; i += 1) {
        t += 60_000;
        observer(ctx({ status: 429, requestBody: notClassifier }));
      }
      expect(logger.info).toHaveBeenCalledTimes(1);

      t += 30 * 60_000;
      observer(ctx({ status: 429, requestBody: notClassifier }));
      expect(logger.info).toHaveBeenCalledTimes(2);
      expect((logger.info.mock.calls[1]?.[1] as { counters?: Record<string, number> })?.counters)
        .toMatchObject({ classifierFailures: 0, errorsNotClassifier: 22 });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    describe('does not let unrelated runtimes pollute the tallies', () => {
      const foreignBody = Buffer.from(JSON.stringify({
        model: 'gpt-5.5',
        max_tokens: 64_000,
        messages: [],
      }));

      it('ignores a headerless error response that is not a classifier request', () => {
        const { logger, observer } = createObserver(() => 'session-1', () => 0);

        observer(ctx({ status: 429, requestHeaders: {}, requestBody: foreignBody }));
        observer(ctx({ status: 500, requestHeaders: {}, requestBody: foreignBody }));

        expect(logger.warn).not.toHaveBeenCalled();
        observer(ctx({ status: 429, requestHeaders: {} }));
        expect(warnCounters(logger)).toMatchObject({
          errorsNotClassifier: 2,
          errorsMissingSessionHeader: 1,
          errorsUnresolvedSession: 0,
        });
      });

      it('ignores an error response whose session id is unresolvable but is not a classifier request', () => {
        const { logger, observer } = createObserver(() => null, () => 0);

        observer(ctx({ status: 429, requestBody: foreignBody }));

        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('ignores headerless success responses from other runtimes while a Claude tally exists', () => {
        let t = 0;
        const { logger, observer } = createObserver(() => 'session-1', () => t);

        observer(ctx({ status: 429 }));
        t += 1_000;

        observer(ctx({ status: 200, requestHeaders: {}, requestBody: foreignBody }));
        expect(logger.warn).not.toHaveBeenCalled();

        observer(ctx({ status: 200, requestHeaders: {} }));
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(warnCounters(logger)).toMatchObject({ recoveryMissingSessionHeader: 1 });
      });
    });

    it('throttles the same reason but keeps different reasons independent', () => {
      let t = 0;
      const { logger, observer } = createObserver(
        (sdkId) => (sdkId === 'sdk-known' ? 'session-1' : null),
        () => t,
      );

      for (let i = 0; i < 5; i += 1) {
        t += 1_000;
        observer(ctx({ status: 429, requestHeaders: {} }));
      }
      expect(logger.warn).toHaveBeenCalledTimes(1);

      observer(ctx({ status: 429, requestHeaders: { 'x-claude-code-session-id': 'sdk-unknown' } }));
      expect(logger.warn).toHaveBeenCalledTimes(2);

      t += 60_000;
      observer(ctx({ status: 429, requestHeaders: {} }));
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(warnCounters(logger, 2)).toMatchObject({ errorsMissingSessionHeader: 6 });
    });

    it('warns when a success response cannot clear an existing transient tally', () => {
      let t = 0;
      const { logger, observer } = createObserver(() => 'session-1', () => t);

      observer(ctx({ status: 429 }));
      t += 1_000;
      expect(observer(ctx({ status: 200, requestHeaders: {} }))).toBeUndefined();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain('recovery reset skipped');
      expect(warnCounters(logger)).toMatchObject({ recoveryMissingSessionHeader: 1 });
    });

    it('logs the escalation with the full tally and stays silent without a logger', () => {
      const signals: unknown[] = [];
      setClaudeAutoClassifierUnavailableListener((signal) => signals.push(signal));
      const { logger, observer } = createObserver(() => 'session-1', () => 0);

      observer(ctx({ status: 400 }));
      expect(signals).toHaveLength(1);
      const escalation = logger.info.mock.calls.find(
        ([message]) => String(message).includes('escalated'),
      );
      expect(escalation).toBeDefined();
      expect((escalation?.[1] as { counters?: Record<string, number> })?.counters)
        .toMatchObject({ classifierFailures: 1 });

      const silent = createClaudeAutoClassifierFailureObserver(() => null);
      expect(() => silent(ctx({ status: 429, requestHeaders: {} }))).not.toThrow();
    });
  });

  it('does not parse/report success, redirects, non-classifier bodies, or unresolved sessions', () => {
    const listener = vi.fn();
    setClaudeAutoClassifierUnavailableListener(listener);
    const resolved = createClaudeAutoClassifierFailureObserver(() => 'session-1');
    const unresolved = createClaudeAutoClassifierFailureObserver(() => null);

    resolved(ctx({ status: 200, requestBody: Buffer.from('{bad json') }));
    resolved(ctx({ status: 302 }));
    resolved(ctx({ status: 400, requestBody: requestBody({ system: 'ordinary assistant' }) }));
    unresolved(ctx());
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('createClaudeAutoPermissionFallbackCoordinator', () => {
  it('keeps the persisted Auto preference and switches only the runtime reviewer', async () => {
    const { deps, useCindyAutoReviewFallback } = createDeps();
    const fallback = createClaudeAutoPermissionFallbackCoordinator(deps);

    await expect(fallback({ sessionId: 'session-1', status: 429 })).resolves.toBe(true);
    expect(useCindyAutoReviewFallback).toHaveBeenCalledTimes(1);
    expect(deps.getSessionMeta).toHaveBeenCalledWith('session-1');
    expect(deps.logger.info).toHaveBeenCalledWith(
      'auto permission classifier unavailable; session kept on Auto with Cindy fallback',
      expect.objectContaining({ sessionId: 'session-1', status: 429 }),
    );
  });

  it('accumulates classifier-failure counters across signals and logs them on fallback', async () => {
    const { deps } = createDeps({
      getSessionMeta: vi
        .fn()
        .mockResolvedValueOnce({ permissionMode: 'ask' })
        .mockResolvedValueOnce({ permissionMode: 'auto' }),
    });
    const fallback = createClaudeAutoPermissionFallbackCoordinator(deps);

    await expect(fallback({ sessionId: 'session-skip', status: 429 })).resolves.toBe(false);
    await expect(fallback({ sessionId: 'session-1', status: 503 })).resolves.toBe(true);

    expect(deps.logger.info).toHaveBeenCalledWith(
      'auto permission classifier unavailable; session kept on Auto with Cindy fallback',
      expect.objectContaining({
        counters: expect.objectContaining({
          detected: 2,
          switched: 1,
          skippedNotAuto: 1,
          dedupedRetries: 0,
        }),
      }),
    );
  });

  it('deduplicates concurrent failures for the same session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, useCindyAutoReviewFallback } = createDeps();
    useCindyAutoReviewFallback.mockImplementation(async () => gate);
    const fallback = createClaudeAutoPermissionFallbackCoordinator(deps);

    const first = fallback({ sessionId: 'session-1', status: 429 });
    await vi.waitFor(() => expect(useCindyAutoReviewFallback).toHaveBeenCalledTimes(1));
    await expect(fallback({ sessionId: 'session-1', status: 503 })).resolves.toBe(false);
    release();
    await expect(first).resolves.toBe(true);
    expect(useCindyAutoReviewFallback).toHaveBeenCalledTimes(1);
  });

  it('skips non-auto, mismatched-agent, and unsupported sessions', async () => {
    const notAuto = createDeps({
      getSessionMeta: vi.fn(async () => ({ permissionMode: 'ask' as const })),
    });
    const mismatched = createDeps({
      getSession: vi.fn(() => ({
        agentKind: 'codex',
        useCindyAutoReviewFallback: vi.fn(async () => {}),
      })),
    });
    const unsupported = createDeps({
      getSession: vi.fn(() => ({ agentKind: 'claude-code' })),
    });

    await expect(
      createClaudeAutoPermissionFallbackCoordinator(notAuto.deps)({
        sessionId: 'session-1',
        status: 429,
      }),
    ).resolves.toBe(false);
    await expect(
      createClaudeAutoPermissionFallbackCoordinator(mismatched.deps)({
        sessionId: 'session-1',
        status: 429,
      }),
    ).resolves.toBe(false);
    await expect(
      createClaudeAutoPermissionFallbackCoordinator(unsupported.deps)({
        sessionId: 'session-1',
        status: 429,
      }),
    ).resolves.toBe(false);
    expect(notAuto.useCindyAutoReviewFallback).not.toHaveBeenCalled();
    expect(mismatched.useCindyAutoReviewFallback).not.toHaveBeenCalled();
    expect(unsupported.useCindyAutoReviewFallback).not.toHaveBeenCalled();
  });

  it('accepts a matching agent signal without changing the stored permission mode', async () => {
    const useCindyAutoReviewFallback = vi.fn(async () => {});
    const { deps } = createDeps({
      getSession: vi.fn(() => ({ agentKind: 'codex', useCindyAutoReviewFallback })),
    });
    const fallback = createClaudeAutoPermissionFallbackCoordinator(deps);

    await expect(fallback({
      sessionId: 'session-codex',
      agentKind: 'codex',
      status: 408,
    })).resolves.toBe(true);
    expect(useCindyAutoReviewFallback).toHaveBeenCalledTimes(1);
    expect(deps.getSessionMeta).toHaveBeenCalledTimes(1);
  });

  it('logs and returns false when the runtime fallback switch fails', async () => {
    const runtimeFallback = vi.fn(async () => {
      throw new Error('runtime unavailable');
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => ({
        agentKind: 'claude-code',
        useCindyAutoReviewFallback: runtimeFallback,
      })),
    });
    const fallback = createClaudeAutoPermissionFallbackCoordinator(deps);

    await expect(fallback({ sessionId: 'session-1', status: 429 })).resolves.toBe(false);
    expect(runtimeFallback).toHaveBeenCalledOnce();
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'auto permission fallback failed',
      expect.objectContaining({ error: 'runtime unavailable' }),
    );
  });
});
