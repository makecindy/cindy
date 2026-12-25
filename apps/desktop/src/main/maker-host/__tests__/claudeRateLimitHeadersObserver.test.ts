import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_XD_GATEWAY_BASE_URL as XD_GATEWAY_BASE_URL } from '../../../test/vitest/clientEndpointsFixture';
import type { ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

import {
  composeResponseObservers,
  createClaudeRateLimitHeadersObserver,
  recordClaudeRateLimitHeaders,
  resetClaudeRateLimitHeadersDedup,
  setClaudeRateLimitHeadersListener,
} from '../claude-rate-limit-headers-observer';

function makeCtx(overrides: Partial<ResponseObserverCtx> = {}): ResponseObserverCtx {
  return {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    upstreamBase: 'https://api.anthropic.com',
    status: 200,
    requestHeaders: { authorization: 'Bearer sk-ant-oat01-live' },
    responseHeaders: {
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-5h-utilization': '0.55',
      'anthropic-ratelimit-unified-5h-reset': '1764554400',
      'anthropic-ratelimit-unified-7d-utilization': '0.11',
      'anthropic-ratelimit-unified-7d-reset': '1764986400',
    },
    requestBody: Buffer.alloc(0),
    ...overrides,
  };
}

describe('createClaudeRateLimitHeadersObserver', () => {
  beforeEach(() => {
    resetClaudeRateLimitHeadersDedup();
  });

  it('parses subscription responses and forwards the snapshot to the listener', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    expect(observer(makeCtx())).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = listener.mock.calls[0][0];
    expect(snapshot.fiveHour.utilization).toBeCloseTo(55, 5);
    expect(snapshot.sevenDay.utilization).toBeCloseTo(11, 5);
    expect(snapshot.rateLimitStatus).toBe('allowed');
    expect(snapshot.source).toBe('unified-headers');
    expect(listener.mock.calls[0][1]).toBe('sk-ant-oat01-live');
  });

  it('passes null when the request carried no bearer token', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx({ requestHeaders: { 'x-api-key': 'sk-key' } }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][1]).toBeNull();
  });

  it('skips gateway upstreams and header-less responses', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx({ upstreamBase: XD_GATEWAY_BASE_URL }));
    observer(makeCtx({ responseHeaders: { 'content-type': 'application/json' } }));
    expect(listener).not.toHaveBeenCalled();
  });

  it('matches the anthropic upstream by exact hostname, not substring', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx({ upstreamBase: 'https://api.anthropic.com.evil.example' }));
    observer(makeCtx({ upstreamBase: 'https://evil.example/api.anthropic.com' }));
    observer(makeCtx({ upstreamBase: 'not-a-url api.anthropic.com' }));
    expect(listener).not.toHaveBeenCalled();

    observer(makeCtx({ upstreamBase: 'https://api.anthropic.com' }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('dedupes consecutive identical snapshots and resumes on change', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx());
    observer(makeCtx());
    expect(listener).toHaveBeenCalledTimes(1);

    observer(makeCtx({
      responseHeaders: {
        ...makeCtx().responseHeaders,
        'anthropic-ratelimit-unified-5h-utilization': '0.56',
      },
    }));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('does not dedupe identical values coming from a different request token (account switch)', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx({ requestHeaders: { authorization: 'Bearer sk-ant-oat01-old' } }));
    observer(makeCtx({ requestHeaders: { authorization: 'Bearer sk-ant-oat01-new' } }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[0][1]).toBe('sk-ant-oat01-old');
    expect(listener.mock.calls[1][1]).toBe('sk-ant-oat01-new');
  });

  it('does not poison dedupe when the listener rejects ownership', () => {
    const listener = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx());
    observer(makeCtx());
    expect(listener).toHaveBeenCalledTimes(2);

    observer(makeCtx());
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('swallows listener exceptions (fire-and-forget)', () => {
    setClaudeRateLimitHeadersListener(() => { throw new Error('boom'); });
    const observer = createClaudeRateLimitHeadersObserver();
    expect(() => observer(makeCtx())).not.toThrow();
  });
});

describe('composeResponseObservers', () => {
  it('tees data/end/error to every sink and isolates observer failures', () => {
    const sinkA = { onData: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    const sinkB = { onData: vi.fn(), onEnd: vi.fn() };
    const composed = composeResponseObservers(
      () => sinkA,
      () => { throw new Error('observer boom'); },
      () => sinkB,
      () => undefined,
    );

    const sink = composed(makeCtx());
    expect(sink).toBeTruthy();
    const chunk = Buffer.from('data');
    sink?.onData?.(chunk);
    sink?.onEnd?.();
    sink?.onError?.(new Error('stream'));
    expect(sinkA.onData).toHaveBeenCalledWith(chunk);
    expect(sinkA.onEnd).toHaveBeenCalledTimes(1);
    expect(sinkA.onError).toHaveBeenCalledTimes(1);
    expect(sinkB.onData).toHaveBeenCalledWith(chunk);
    expect(sinkB.onEnd).toHaveBeenCalledTimes(1);
  });

  it('returns the single sink directly and undefined when no observer registers one', () => {
    const sinkA = { onData: vi.fn() };
    expect(composeResponseObservers(() => sinkA)(makeCtx())).toBe(sinkA);
    expect(composeResponseObservers(() => undefined, () => null)(makeCtx())).toBeUndefined();
  });
});

describe('recordClaudeRateLimitHeaders (bridge entry)', () => {
  beforeEach(() => {
    resetClaudeRateLimitHeadersDedup();
  });

  function fromFetchHeaders(init: Record<string, string>): Record<string, string> {
    return Object.fromEntries(new Headers(init));
  }

  it('parses headers that arrived as a Fetch Headers object, whatever case upstream used', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);

    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders({
        'Anthropic-RateLimit-Unified-5h-Utilization': '0.34',
        'ANTHROPIC-RATELIMIT-UNIFIED-5H-RESET': '1786447200',
        'anthropic-ratelimit-unified-7d-utilization': '0.09',
        'Anthropic-RateLimit-Unified-Status': 'allowed',
      }),
      requestHeaders: { authorization: 'Bearer sk-ant-oat01-live' },
    });

    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = listener.mock.calls[0][0];
    expect(snapshot.fiveHour.utilization).toBeCloseTo(34, 5);
    expect(snapshot.fiveHour.resetsAt).toBe(1786447200);
    expect(snapshot.sevenDay.utilization).toBeCloseTo(9, 5);
    expect(snapshot.rateLimitStatus).toBe('allowed');
    expect(snapshot.source).toBe('unified-headers');
    expect(listener.mock.calls[0][1]).toBe('sk-ant-oat01-live');
  });

  it('extracts the bearer regardless of request header casing', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);

    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders({ 'anthropic-ratelimit-unified-5h-utilization': '0.5' }),
      requestHeaders: { Authorization: 'Bearer sk-ant-oat01-mixed' },
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][1]).toBe('sk-ant-oat01-mixed');
  });

  it('clamps a utilization above 1.0 instead of overflowing', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);

    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders({
        'anthropic-ratelimit-unified-5h-utilization': '1.06',
        'anthropic-ratelimit-unified-status': 'rejected',
      }),
      requestHeaders: { authorization: 'Bearer sk-ant-oat01-live' },
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].fiveHour.utilization).toBe(100);
    expect(listener.mock.calls[0][0].rateLimitStatus).toBe('rejected');
  });

  it('skips non-anthropic upstreams and header-less responses', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);

    recordClaudeRateLimitHeaders({
      upstreamBase: XD_GATEWAY_BASE_URL,
      responseHeaders: fromFetchHeaders({ 'anthropic-ratelimit-unified-5h-utilization': '0.5' }),
      requestHeaders: { authorization: 'Bearer sk-ant-oat01-live' },
    });
    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders({ 'content-type': 'text/event-stream' }),
      requestHeaders: { authorization: 'Bearer sk-ant-oat01-live' },
    });

    expect(listener).not.toHaveBeenCalled();
  });

  it('shares one dedupe state with the transparent-proxy observer', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx());
    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders(makeCtx().responseHeaders as Record<string, string>),
      requestHeaders: makeCtx().requestHeaders as Record<string, string>,
    });

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('still reports across links when the account changed', () => {
    const listener = vi.fn();
    setClaudeRateLimitHeadersListener(listener);
    const observer = createClaudeRateLimitHeadersObserver();

    observer(makeCtx({ requestHeaders: { authorization: 'Bearer sk-ant-oat01-old' } }));
    recordClaudeRateLimitHeaders({
      upstreamBase: 'https://api.anthropic.com',
      responseHeaders: fromFetchHeaders(makeCtx().responseHeaders as Record<string, string>),
      requestHeaders: { authorization: 'Bearer sk-ant-oat01-new' },
    });

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1][1]).toBe('sk-ant-oat01-new');
  });
});
