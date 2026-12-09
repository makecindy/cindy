import { describe, expect, it, vi } from 'vitest';
import {
  BACKOFF_INITIAL_MS,
  BACKOFF_MAX_MS,
  ConnectionTokenError,
  ConnectionTokenProvider,
  DENIAL_CACHE_MS,
  INVALIDATION_STORM_LIMIT,
  PLUGIN_IDENTITY_DENIAL_CODES,
  PLUGIN_IDENTITY_REJECTED_BY_PLUGIN,
  connectionTokenRequestFor,
} from '../connectionTokenProvider.js';

describe('ConnectionTokenProvider', () => {
  it('caches per membership/audience and single-flights concurrent issuance', async () => {
    let now = 1_000_000;
    const issue = vi.fn(async (audience: string) => ({
      token: `token-for-${audience}`,
      expiresIn: 1_800,
      audience,
    }));
    const provider = new ConnectionTokenProvider({ issue, now: () => now });
    const input = { membershipId: 'membership-1', audience: 'org-example:plugin-a' };

    const tokens = await Promise.all([
      provider.getToken(input),
      provider.getToken(input),
      provider.getToken(input),
    ]);
    expect(tokens).toEqual(Array(3).fill('token-for-org-example:plugin-a'));
    expect(issue).toHaveBeenCalledTimes(1);
    await provider.getToken(input);
    expect(issue).toHaveBeenCalledTimes(1);

    await provider.getToken({ ...input, audience: 'org-example:plugin-b' });
    await provider.getToken({ ...input, membershipId: 'membership-2' });
    expect(issue).toHaveBeenCalledTimes(3);

    now += 1_741_000;
    await provider.getToken(input);
    expect(issue).toHaveBeenCalledTimes(4);
  });

  it('invalidate and clearAll force re-issuance without persisting tokens', async () => {
    let serial = 0;
    const provider = new ConnectionTokenProvider({
      issue: async (audience) => ({ token: `token-${++serial}`, expiresIn: 1_800, audience }),
    });
    const a = { membershipId: 'membership-1', audience: 'org-example:plugin-a' };
    const b = { membershipId: 'membership-1', audience: 'org-example:plugin-b' };
    expect(await provider.getToken(a)).toBe('token-1');
    expect(await provider.getToken(b)).toBe('token-2');
    provider.invalidate(a);
    expect(await provider.getToken(a)).toBe('token-3');
    provider.clearAll();
    expect(await provider.getToken(a)).toBe('token-4');
    expect(await provider.getToken(b)).toBe('token-5');
  });

  it('rejects malformed issuer responses and does not cache them', async () => {
    const issue = vi
      .fn()
      .mockResolvedValueOnce({ token: '', expiresIn: 1_800, audience: 'org-example:plugin-a' })
      .mockResolvedValue({ token: 'valid', expiresIn: 1_800, audience: 'org-example:plugin-a' });
    const provider = new ConnectionTokenProvider({ issue });
    const input = { membershipId: 'membership-1', audience: 'org-example:plugin-a' };
    await expect(provider.getToken(input)).rejects.toThrow(/invalid response/);
    await expect(provider.getToken(input)).resolves.toBe('valid');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('rejects an old in-flight result after an account boundary', async () => {
    let resolveFirst!: (value: {
      token: string;
      expiresIn: number;
      audience: string;
    }) => void;
    const issue = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(async (audience: string) => ({
        token: 'new-token',
        expiresIn: 1_800,
        audience,
      }));
    const provider = new ConnectionTokenProvider({ issue });
    const input = { membershipId: 'membership-1', audience: 'org-example:plugin-a' };

    const stale = provider.getToken(input);
    provider.clearAll();
    await expect(provider.getToken(input)).resolves.toBe('new-token');
    resolveFirst({ token: 'old-token', expiresIn: 1_800, audience: input.audience });
    await expect(stale).rejects.toThrow(/account change/);
    await expect(provider.getToken(input)).resolves.toBe('new-token');
    expect(issue).toHaveBeenCalledTimes(2);
  });
});

class IssueFailure extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    public readonly retryAt?: number,
  ) {
    super(`failed ${statusCode}`);
  }
}

const PUBLIC_INPUT = {
  kind: 'public' as const,
  membershipId: 'membership-1',
  audience: 'cindy:public:plugin-a',
  hostname: 'api.example.com',
  releaseId: 'release-1',
};

function publicProvider(issueImpl?: (audience: string) => Promise<unknown>) {
  let now = 10_000_000;
  const issue = vi.fn(async (audience: string) =>
    (issueImpl ? issueImpl(audience) : { token: `token-${audience}`, expiresIn: 600, audience }) as never,
  );
  const provider = new ConnectionTokenProvider({ issue, now: () => now });
  return {
    provider,
    issue,
    advance: (ms: number) => {
      now += ms;
    },
    clock: () => now,
  };
}

describe('ConnectionTokenProvider public and debug identity', () => {
  it('passes kind, host and release to the issuer and never passes them for the organization kind', async () => {
    const { provider, issue } = publicProvider();
    await provider.getToken(PUBLIC_INPUT);
    expect(issue).toHaveBeenLastCalledWith('cindy:public:plugin-a', {
      kind: 'public',
      hostname: 'api.example.com',
      releaseId: 'release-1',
    });
    await provider.getToken({ membershipId: 'membership-1', audience: 'org-example:plugin-a' });
    expect(issue).toHaveBeenLastCalledWith('org-example:plugin-a');
  });

  it('caches for the 10 minute lifetime minus the safety margin', async () => {
    const { provider, issue, advance } = publicProvider();
    await provider.getToken(PUBLIC_INPUT);
    advance(539_000);
    await provider.getToken(PUBLIC_INPUT);
    expect(issue).toHaveBeenCalledTimes(1);
    advance(2_000);
    await provider.getToken(PUBLIC_INPUT);
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['host', { hostname: 'other.example.com' }],
    ['release', { releaseId: 'release-2' }],
    ['membership', { membershipId: 'membership-2' }],
    ['kind', { kind: 'debug' as const, releaseId: undefined }],
    ['audience', { audience: 'cindy:public:plugin-b' }],
  ])('does not reuse a cached token across a different %s', async (_name, change) => {
    const { provider, issue } = publicProvider();
    await provider.getToken(PUBLIC_INPUT);
    await provider.getToken({ ...PUBLIC_INPUT, ...change });
    expect(issue).toHaveBeenCalledTimes(2);
    await provider.getToken(PUBLIC_INPUT);
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('invalidate drops only the matching key', async () => {
    const { provider, issue } = publicProvider();
    await provider.getToken(PUBLIC_INPUT);
    await provider.getToken({ ...PUBLIC_INPUT, hostname: 'other.example.com' });
    provider.invalidate(PUBLIC_INPUT);
    await provider.getToken(PUBLIC_INPUT);
    await provider.getToken({ ...PUBLIC_INPUT, hostname: 'other.example.com' });
    expect(issue).toHaveBeenCalledTimes(3);
  });

  it('caches a 403 per membership, audience and host for five minutes without calling the server again', async () => {
    const { provider, issue, advance } = publicProvider(async () => {
      throw new IssueFailure('ORG_NOT_ADOPTED', 403);
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code: 'ORG_NOT_ADOPTED', cached: false });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code: 'ORG_NOT_ADOPTED', cached: true });
    expect(issue).toHaveBeenCalledTimes(1);
    advance(DENIAL_CACHE_MS - 1_000);
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    expect(issue).toHaveBeenCalledTimes(1);
    advance(2_000);
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: false });
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('does not extend a 403 to another host, audience or membership', async () => {
    const { provider, issue } = publicProvider(async (audience) => {
      if (audience === 'cindy:public:plugin-a') throw new IssueFailure('HOST_NOT_DECLARED', 403);
      return { token: 't', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    await expect(provider.getToken({ ...PUBLIC_INPUT, hostname: 'other.example.com' })).rejects.toBeInstanceOf(ConnectionTokenError);
    expect(issue).toHaveBeenCalledTimes(2);
    await expect(provider.getToken({ ...PUBLIC_INPUT, audience: 'cindy:public:plugin-b' })).resolves.toBe('t');
  });

  it('clears the 403 cache when the installed release changes', async () => {
    let allow = false;
    const { provider, issue } = publicProvider(async (audience) => {
      if (!allow) throw new IssueFailure('RELEASE_NOT_APPROVED', 403);
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    allow = true;
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: true });
    await expect(provider.getToken({ ...PUBLIC_INPUT, releaseId: 'release-2' })).resolves.toBe('ok');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('clears the 403 cache when the installed manifest revision changes', async () => {
    let allow = false;
    const { provider, issue } = publicProvider(async (audience) => {
      if (!allow) throw new IssueFailure('HOST_NOT_DECLARED', 403);
      return { token: 'ok', expiresIn: 600, audience };
    });
    const debug = { ...PUBLIC_INPUT, kind: 'debug' as const, releaseId: undefined, revision: 'manifest-1' };
    await expect(provider.getToken(debug)).rejects.toBeInstanceOf(ConnectionTokenError);
    allow = true;
    await expect(provider.getToken(debug)).rejects.toMatchObject({ cached: true });
    await expect(provider.getToken({ ...debug, revision: 'manifest-2' })).resolves.toBe('ok');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('clearAll drops cached denials', async () => {
    let allow = false;
    const { provider } = publicProvider(async (audience) => {
      if (!allow) throw new IssueFailure('PLUGIN_NOT_LISTED', 403);
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    allow = true;
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: true });
    provider.clearAll();
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toBe('ok');
  });

  it.each(PLUGIN_IDENTITY_DENIAL_CODES)('caches the identity denial %s for five minutes', async (code) => {
    const { provider, issue, advance } = publicProvider(async () => {
      throw new IssueFailure(code, 403);
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code, cached: false });
    advance(DENIAL_CACHE_MS - 1_000);
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code, cached: true });
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['PERMISSION_DENIED', new IssueFailure('PERMISSION_DENIED', 403), 'PERMISSION_DENIED'],
    ['MEMBERSHIP_DISABLED', new IssueFailure('MEMBERSHIP_DISABLED', 403), 'MEMBERSHIP_DISABLED'],
    ['an unknown code', new IssueFailure('SOMETHING_ELSE', 403), 'SOMETHING_ELSE'],
    ['a gateway 403 without a code', Object.assign(new Error('forbidden'), { statusCode: 403 }), 'FORBIDDEN'],
  ])('does not cache %s as an identity denial and retries after the normal backoff', async (_name, failure, code) => {
    let fail = true;
    const { provider, issue, advance } = publicProvider(async (audience) => {
      if (fail) throw failure;
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code, cached: false });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: 'denied', code, cached: true });
    expect(issue).toHaveBeenCalledTimes(1);
    fail = false;
    advance(BACKOFF_INITIAL_MS + 1);
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toBe('ok');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('keeps a non-identity 403 to its audience backoff and does not block another host after the backoff', async () => {
    let fail = true;
    const { provider, issue, advance } = publicProvider(async (audience) => {
      if (fail) throw new IssueFailure('PERMISSION_DENIED', 403);
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    fail = false;
    advance(BACKOFF_INITIAL_MS + 1);
    await expect(provider.getToken({ ...PUBLIC_INPUT, hostname: 'other.example.com' })).resolves.toBe('ok');
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toBe('ok');
    expect(issue).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['503', new IssueFailure('PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE', 503), 'unavailable', 'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE'],
    ['key not ready 503', new IssueFailure('PLUGIN_IDENTITY_KEY_NOT_READY', 503), 'unavailable', 'PLUGIN_IDENTITY_KEY_NOT_READY'],
    ['issuance paused 503', new IssueFailure('PLUGIN_IDENTITY_DISABLED', 503), 'unavailable', 'PLUGIN_IDENTITY_DISABLED'],
    ['eligibility quota 429', new IssueFailure('RATE_LIMITED', 429, undefined), 'rate-limited', 'RATE_LIMITED'],
    ['429', new IssueFailure('RATE_LIMITED', 429), 'rate-limited', 'RATE_LIMITED'],
    ['network', new Error('fetch failed'), 'unavailable', 'NETWORK'],
    ['401', new IssueFailure('UNAUTHORIZED', 401), 'unauthorized', 'UNAUTHORIZED'],
  ])('treats %s as a backoff and not as a denial', async (_name, failure, kind, code) => {
    let fail = true;
    const { provider, issue, advance } = publicProvider(async (audience) => {
      if (fail) throw failure;
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: kind, code });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ failure: kind, cached: true });
    expect(issue).toHaveBeenCalledTimes(1);
    fail = false;
    advance(BACKOFF_INITIAL_MS + 1);
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toBe('ok');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('backs off per audience: another audience and another host of a healthy audience keep working', async () => {
    const { provider } = publicProvider(async (audience) => {
      if (audience === 'cindy:public:plugin-a') throw new IssueFailure('RATE_LIMITED', 429);
      return { token: 'ok', expiresIn: 600, audience };
    });
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    await expect(provider.getToken({ ...PUBLIC_INPUT, hostname: 'other.example.com' })).rejects.toMatchObject({ cached: true });
    await expect(provider.getToken({ ...PUBLIC_INPUT, audience: 'cindy:public:plugin-b' })).resolves.toBe('ok');
  });

  it('doubles the backoff on repeated failures and caps it', async () => {
    const { provider, issue, advance } = publicProvider(async () => {
      throw new IssueFailure('PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE', 503);
    });
    let expected = BACKOFF_INITIAL_MS;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: false });
      expect(issue).toHaveBeenCalledTimes(attempt);
      advance(expected - 1);
      await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: true });
      advance(2);
      expected = Math.min(BACKOFF_MAX_MS, expected * 2);
    }
    expect(expected).toBe(BACKOFF_MAX_MS);
  });

  it('honors a retry-at hint longer than the computed backoff', async () => {
    const { provider, issue, advance, clock } = publicProvider();
    issue.mockRejectedValueOnce(new IssueFailure('RATE_LIMITED', 429, clock() + 30_000));
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    advance(20_000);
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({ cached: true });
    advance(11_000);
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toContain('token-');
  });

  it('resets the backoff after a success', async () => {
    const { provider, issue, advance } = publicProvider();
    issue.mockRejectedValueOnce(new IssueFailure('RATE_LIMITED', 429));
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    advance(BACKOFF_INITIAL_MS + 1);
    await provider.getToken(PUBLIC_INPUT);
    provider.invalidate(PUBLIC_INPUT);
    issue.mockRejectedValueOnce(new IssueFailure('RATE_LIMITED', 429));
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    advance(BACKOFF_INITIAL_MS + 1);
    await expect(provider.getToken(PUBLIC_INPUT)).resolves.toContain('token-');
  });

  it('backs off an audience whose plugin backend keeps rejecting fresh tokens', async () => {
    const { provider, issue } = publicProvider();
    for (let round = 0; round < INVALIDATION_STORM_LIMIT; round += 1) {
      await provider.getToken(PUBLIC_INPUT);
      provider.invalidate(PUBLIC_INPUT);
    }
    await provider.getToken(PUBLIC_INPUT);
    provider.invalidate(PUBLIC_INPUT);
    expect(issue).toHaveBeenCalledTimes(INVALIDATION_STORM_LIMIT + 1);
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toMatchObject({
      failure: 'unauthorized', code: PLUGIN_IDENTITY_REJECTED_BY_PLUGIN, cached: true,
    });
    expect(issue).toHaveBeenCalledTimes(INVALIDATION_STORM_LIMIT + 1);
  });

  it('clearAll resets backoff so a new account is not blocked by the old one', async () => {
    const { provider, issue } = publicProvider();
    issue.mockRejectedValueOnce(new IssueFailure('RATE_LIMITED', 429));
    await expect(provider.getToken(PUBLIC_INPUT)).rejects.toBeInstanceOf(ConnectionTokenError);
    provider.clearAll();
    await expect(provider.getToken({ ...PUBLIC_INPUT, membershipId: 'membership-2' })).resolves.toContain('token-');
  });

  it('leaves organization errors untouched and never caches them as denials or backoff', async () => {
    const failure = new IssueFailure('PERMISSION_DENIED', 403);
    const issue = vi.fn().mockRejectedValue(failure);
    const provider = new ConnectionTokenProvider({ issue });
    const input = { membershipId: 'membership-1', audience: 'org-example:plugin-a' };
    await expect(provider.getToken(input)).rejects.toBe(failure);
    await expect(provider.getToken(input)).rejects.toBe(failure);
    expect(issue).toHaveBeenCalledTimes(2);
  });
});

describe('connectionTokenRequestFor', () => {
  it('keeps the organization request on the existing endpoint with the audience only', () => {
    expect(connectionTokenRequestFor('org-example:plugin-a')).toEqual({
      path: '/api/auth/connections/token',
      body: { audience: 'org-example:plugin-a' },
      allowedErrorCodes: [],
    });
    expect(connectionTokenRequestFor('org-example:plugin-a', { kind: 'organization' }).path).toBe('/api/auth/connections/token');
  });

  it('sends the public request with release id and host to the plugin identity endpoint', () => {
    const request = connectionTokenRequestFor('cindy:public:plugin-a', {
      kind: 'public',
      hostname: 'api.example.com',
      releaseId: 'release-1',
    });
    expect(request.path).toBe('/api/auth/plugin-identity/token');
    expect(request.body).toEqual({ audience: 'cindy:public:plugin-a', host: 'api.example.com', releaseId: 'release-1' });
    expect(request.allowedErrorCodes).toContain('ORG_NOT_ADOPTED');
    expect(request.allowedErrorCodes).toContain('PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE');
    expect(request.allowedErrorCodes).toContain('PLUGIN_IDENTITY_DISABLED');
    expect(request.allowedErrorCodes).toContain('RATE_LIMITED');
  });

  it('sends the debug request without a release id even when one is supplied', () => {
    const request = connectionTokenRequestFor('cindy:dev:plugin-a', {
      kind: 'debug',
      hostname: 'api.example.com',
      releaseId: 'release-1',
    });
    expect(request.body).toEqual({ audience: 'cindy:dev:plugin-a', host: 'api.example.com' });
  });

  it('refuses to build a plugin identity request without a target host', () => {
    expect(() => connectionTokenRequestFor('cindy:public:plugin-a', { kind: 'public' })).toThrow(/target host/);
  });
});
