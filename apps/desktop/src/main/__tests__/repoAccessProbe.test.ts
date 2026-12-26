import { describe, expect, it, vi } from 'vitest';
import { classifyRepoAccessFailure, createRepoAccessProbe } from '../git-context/repoAccessProbe';

const Q = { owner: 'makecindy', repo: 'cindy' };

function failing(error: unknown): typeof fetch {
  return (async () => { throw error; }) as unknown as typeof fetch;
}

describe('repoAccessProbe', () => {
  it('classifies controlled diagnostic reasons and exempts normal branches', () => {
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { status: 404 }))).toBeNull();
    expect(classifyRepoAccessFailure(new DOMException('aborted', 'AbortError'))).toBeNull();
    expect(classifyRepoAccessFailure(new DOMException('timed out', 'TimeoutError'))).toBe('timeout');
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { status: 403, code: 'GITHUB_SAML_SSO_REQUIRED' }))).toBe('sso-required');
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { status: 403 }))).toBe('forbidden');
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { status: 429 }))).toBe('rate-limited');
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { code: 'GITHUB_RATE_LIMITED' }))).toBe('rate-limited');
    expect(classifyRepoAccessFailure(new Error('GITHUB_AUTH_CHANGED'))).toBeNull();
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { code: 'GITHUB_AUTH_CHANGED' }))).toBeNull();
    expect(classifyRepoAccessFailure(Object.assign(new Error('x'), { status: 502 }))).toBe('server-error');
    expect(classifyRepoAccessFailure(new TypeError('fetch failed'))).toBe('network-error');
  });

  it('logs one throttled warn with phase and reason, and exempts 404/abort', async () => {
    let now = 1_000;
    const warn = vi.fn();
    const probe = createRepoAccessProbe({
      now: () => now,
      warn,
      fetchImpl: () => failing(Object.assign(new Error('secret-token-xyz'), { status: 503 })),
    });

    expect(await probe('secret-token-xyz', Q, 'precheck')).toBe('unknown');
    expect(await probe('secret-token-xyz', Q, 'candidate')).toBe('unknown');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('github repo access probe failed', { phase: 'precheck', reason: 'server-error' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-xyz');

    now += 60_000;
    expect(await probe('secret-token-xyz', Q, 'candidate')).toBe('unknown');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith('github repo access probe failed', { phase: 'candidate', reason: 'server-error' });
  });

  it('returns false for 404 and unknown without logging for aborts', async () => {
    const warn = vi.fn();
    const notFound = createRepoAccessProbe({ warn, fetchImpl: () => failing(Object.assign(new Error('nf'), { status: 404 })) });
    const aborted = createRepoAccessProbe({ warn, fetchImpl: () => failing(new DOMException('aborted', 'AbortError')) });
    expect(await notFound('t', Q, 'candidate')).toBe(false);
    expect(await aborted('t', Q, 'candidate')).toBe('unknown');
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns true when the repository probe succeeds', async () => {
    const ok = (async () => new Response(JSON.stringify({ id: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
    const probe = createRepoAccessProbe({ fetchImpl: () => ok });
    expect(await probe('token', Q, 'candidate')).toBe(true);
  });

  it('passes the recovery signal to the fetch factory', async () => {
    const controller = new AbortController();
    const factory = vi.fn(() => failing(new DOMException('aborted', 'AbortError')));
    const probe = createRepoAccessProbe({ fetchImpl: factory });
    expect(await probe('token', Q, 'candidate', controller.signal)).toBe('unknown');
    expect(factory).toHaveBeenCalledWith('token', controller.signal);
  });
});
