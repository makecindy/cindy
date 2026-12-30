import { describe, expect, it, vi } from 'vitest';
import { connectGithubSignInResult, githubConnection } from '../git-context/githubConnection';

describe('GitHub account verification', () => {
  it('prefers App user authorization over backup PAT after local gh', async () => {
    const readApp = vi.fn(async () => 'synthetic-app');
    const readFallback = vi.fn(() => 'synthetic-pat');
    const deps = { readGh: async () => null, readFallback, readApp,
      fetch: vi.fn(async () => Response.json({ login: 'app-user' })) };
    expect(await githubConnection(deps)).toEqual({ status: 'connected', source: 'github-app', login: 'app-user' });
    expect(JSON.stringify(await githubConnection(deps))).not.toContain('synthetic-app');
    expect(readFallback).not.toHaveBeenCalled();
    expect(await githubConnection({ ...deps, readApp: async () => null })).toEqual({
      status: 'connected',
      source: 'token',
      login: 'app-user',
    });
    expect(readFallback).toHaveBeenCalledOnce();
  });

  it('falls back to backup PAT when App token refresh throws, and reports network when no PAT exists', async () => {
    const fetcher = vi.fn(async () => Response.json({ login: 'pat-user' }));
    await expect(
      githubConnection({
        readGh: async () => null,
        readApp: async () => { throw new Error('GITHUB_AUTHORIZATION_REFRESH_FAILED'); },
        readFallback: () => 'synthetic-pat',
        fetch: fetcher,
      }),
    ).resolves.toEqual({ status: 'connected', source: 'token', login: 'pat-user' });
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.github.com/user',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer synthetic-pat' }) }),
    );

    fetcher.mockClear();
    await expect(
      githubConnection({
        readGh: async () => null,
        readApp: async () => { throw new Error('GITHUB_AUTHORIZATION_REFRESH_FAILED'); },
        readFallback: () => null,
        fetch: fetcher,
      }),
    ).resolves.toEqual({ status: 'network', source: 'github-app' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reports auth when App grant has an expired pending refresh, while still falling back to backup PAT', async () => {
    const fetcher = vi.fn(async () => Response.json({ login: 'pat-user' }));
    await expect(
      githubConnection({
        readGh: async () => null,
        readApp: async () => { throw new Error('GITHUB_AUTHORIZATION_REFRESH_PENDING'); },
        readFallback: () => 'synthetic-pat',
        fetch: fetcher,
      }),
    ).resolves.toEqual({ status: 'connected', source: 'token', login: 'pat-user' });

    fetcher.mockClear();
    await expect(
      githubConnection({
        readGh: async () => null,
        readApp: async () => { throw new Error('GITHUB_AUTHORIZATION_REFRESH_PENDING'); },
        readFallback: () => null,
        fetch: fetcher,
      }),
    ).resolves.toEqual({ status: 'auth', source: 'github-app' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('verifies the selected credential without returning secrets or unrelated user data', async () => {
    const fallback = vi.fn(() => 'fake-fallback');
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ login: 'test-user', email: 'private' })),
    );
    expect(
      await githubConnection({
        readGh: async () => 'fake-gh',
        readFallback: fallback,
        fetch: fetcher,
      }),
    ).toEqual({ status: 'connected', source: 'gh-cli', login: 'test-user' });
    expect(fallback).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.github.com/user',
      expect.objectContaining({ redirect: 'error' }),
    );
  });
  it('uses the fallback only when no local credential is available', async () => {
    expect(
      await githubConnection({
        readGh: async () => null,
        readFallback: () => 'fake',
        fetch: async () => new Response('{"login":"test"}'),
      }),
    ).toEqual({ status: 'connected', source: 'token', login: 'test' });
    const fetcher = vi.fn();
    expect(
      await githubConnection({
        readGh: async () => null,
        readFallback: () => null,
        fetch: fetcher,
      }),
    ).toEqual({ status: 'missing' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('silently rechecks network failures and prompts only when the credential is rejected', async () => {
    const readConnection = vi.fn<Parameters<typeof connectGithubSignInResult>[2]['readConnection']>();
    const openSignIn = vi.fn(() => true);
    const connect = () => connectGithubSignInResult('github', false, { readConnection, openSignIn });
    readConnection.mockResolvedValueOnce({ status: 'network' }).mockResolvedValueOnce({ status: 'connected', login: 'octo', source: 'gh-cli' });
    expect(await connect()).toMatchObject({ ok: true });
    readConnection.mockResolvedValue({ status: 'network' });
    expect(await connect()).toMatchObject({ connection: 'network', signInOpened: false });
    readConnection.mockResolvedValueOnce({ status: 'forbidden' });
    expect(await connect()).toMatchObject({ connection: 'forbidden', signInOpened: false });
    expect(openSignIn).not.toHaveBeenCalled();
    readConnection.mockResolvedValueOnce({ status: 'auth' });
    expect(await connect()).toMatchObject({ signInOpened: true });
  });

  it('reports HTTP 429 after a single credential check', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 429,
      headers: { 'Retry-After': '60' },
    }));
    const openSignIn = vi.fn(() => true);
    const result = await connectGithubSignInResult('github', false, {
      readConnection: () => githubConnection({
        readGh: async () => 'fake-gh',
        readFallback: () => null,
        fetch: fetcher,
      }),
      openSignIn,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'GITHUB_ACCESS_FORBIDDEN',
      signInOpened: false,
    });
    expect(openSignIn).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'auth'],
    [403, 'forbidden'],
    [500, 'network'],
  ] as const)('classifies HTTP %s without exposing its body', async (code, status) => {
    expect(
      await githubConnection({
        readGh: async () => 'fake',
        readFallback: () => null,
        fetch: async () => new Response('private server message', { status: code }),
      }),
    ).toEqual({ status, source: 'gh-cli' });
  });

  it('starts refresh device flow only for IM and opens the refresh dialog for Desktop', async () => {
    const readConnection = vi.fn(async () => ({ status: 'connected' as const, login: 'octo', source: 'gh-cli' as const }));
    const openSignIn = vi.fn(() => true);
    const startDeviceFlow = vi.fn(async () => ({
      status: 'challenge' as const,
      userCode: 'WXYZ-5678',
    }));

    const imResult = await connectGithubSignInResult('cindy-github', true, {
      readConnection,
      openSignIn,
      startDeviceFlow,
      preferDeviceFlow: true,
      organization: 'acme',
    });
    expect(openSignIn).not.toHaveBeenCalled();
    expect(startDeviceFlow).toHaveBeenCalledWith({ mode: 'refresh', organization: 'acme' });
    expect(imResult).toMatchObject({
      ok: false,
      errorCode: 'GITHUB_SIGN_IN_REQUIRED',
      signInOpened: false,
      deviceAuthorization: {
        verificationUrl: 'https://github.com/login/device',
        userCode: 'WXYZ-5678',
        mode: 'refresh',
        organization: 'acme',
      },
    });
    expect(String(imResult.message)).toContain('WXYZ-5678');
    expect(String(imResult.message)).toContain('acme');

    startDeviceFlow.mockClear();
    const desktopResult = await connectGithubSignInResult('cindy-github', true, {
      readConnection,
      openSignIn,
      startDeviceFlow,
      organization: 'acme',
    });
    expect(openSignIn).toHaveBeenCalledWith({ mode: 'refresh', organization: 'acme' });
    expect(desktopResult).toMatchObject({
      ok: false,
      errorCode: 'GITHUB_SIGN_IN_REQUIRED',
      signInOpened: true,
    });
    expect(desktopResult).not.toHaveProperty('deviceAuthorization');
    expect(startDeviceFlow).not.toHaveBeenCalled();
  });
  it('reports a fallback device timeout without reopening the Desktop dialog', async () => {
    const openSignIn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const startDeviceFlow = vi.fn(async () => ({ status: 'timeout' as const }));
    const result = await connectGithubSignInResult('cindy-github', true, {
      readConnection: async () => ({ status: 'missing' }),
      startDeviceFlow,
      openSignIn,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'GITHUB_DEVICE_FLOW_TIMEOUT', signInOpened: false });
    expect(openSignIn).toHaveBeenCalledOnce();
    expect(startDeviceFlow).toHaveBeenCalledOnce();
  });
  it.each([
    ['missing-cli', 'GITHUB_CLI_MISSING'],
    ['busy', 'GITHUB_DEVICE_FLOW_BUSY'],
    ['failed', 'GITHUB_DEVICE_FLOW_FAILED'],
    ['timeout', 'GITHUB_DEVICE_FLOW_TIMEOUT'],
    ['cancelled', 'SETUP_CANCELLED'],
    ['unavailable', 'GITHUB_DEVICE_FLOW_UNAVAILABLE'],
  ] as const)('reports a headless %s result without asking for a device code', async (status, errorCode) => {
    const openSignIn = vi.fn(() => true);
    const result = await connectGithubSignInResult('cindy-github', true, {
      readConnection: async () => ({ status: 'missing' }),
      startDeviceFlow: async () => ({ status }),
      preferDeviceFlow: true,
      openSignIn,
    });
    expect(result).toMatchObject({ ok: false, errorCode, signInOpened: false });
    expect(result).not.toHaveProperty('deviceAuthorization');
    expect(openSignIn).not.toHaveBeenCalled();
  });
});
