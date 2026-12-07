import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { GithubSetupStartOptions, GithubSetupState } from '../../shared/githubSetup';
import { GithubSetup, deviceCodeFromOutput } from '../git-context/githubSetup';
import { exposeManagedGhOnPath, systemGhBinary } from '../git-context/ghBinary';
import { ghArtifact } from '../git-context/ghArtifact';
import { createGhCliTokenSource } from '../git-context/ghCliTokenSource';
import { PrStatusService } from '../git-context/prStatusService';

function fixture() {
  const deps = {
    resolveBinary: vi.fn(async () => '/existing/gh'),
    available: vi.fn(async () => true),
    authenticated: vi.fn(async () => true),
    install: vi.fn(async (_signal: AbortSignal, _update: (state: GithubSetupState) => void) => '/managed/gh'),
    login: vi.fn(async (
      _binary: string,
      _signal: AbortSignal,
      _update: (state: GithubSetupState) => void,
      _options?: GithubSetupStartOptions,
    ) => {}),
    connected: vi.fn(),
  };
  return { deps, setup: new GithubSetup(deps) };
}
describe('GitHub setup', () => {
  it('reuses existing authentication and refreshes consumers without installing or logging in', async () => {
    const { setup, deps } = fixture();
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.login).not.toHaveBeenCalled();
    expect(deps.connected).toHaveBeenCalledOnce();
  });
  it('installs once, authorizes the selected binary and verifies before publishing success', async () => {
    const { setup, deps } = fixture();
    deps.available.mockResolvedValue(false);
    deps.authenticated.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setup.start();
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
    expect(deps.install).toHaveBeenCalledOnce();
    expect(deps.login.mock.calls[0][0]).toBe('/managed/gh');
    expect(deps.authenticated).toHaveBeenCalledTimes(2);
  });
  it('never treats successful process exit with unusable auth as connected', async () => {
    const { setup, deps } = fixture();
    deps.authenticated.mockResolvedValue(false);
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot()).toEqual({ phase: 'error', error: 'login' }));
    expect(deps.connected).not.toHaveBeenCalled();
  });
  it('sanitizes install errors and permits retry', async () => {
    const { setup, deps } = fixture();
    deps.available.mockResolvedValue(false);
    deps.install.mockRejectedValueOnce(new Error('/private/path?token=secret'));
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot()).toEqual({ phase: 'error', error: 'install' }));
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
  });
  it('cancellation prevents a late installer from starting login', async () => {
    const { setup, deps } = fixture();
    deps.available.mockResolvedValue(false);
    let finish!: (binary: string) => void;
    deps.install.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    setup.start();
    await vi.waitFor(() => expect(deps.install).toHaveBeenCalledOnce());
    const cancelled = setup.cancel();
    let settled = false;
    void cancelled.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    setup.start();
    finish('/managed/gh');
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('cancelled'));
    expect(deps.login).not.toHaveBeenCalled();
    expect(deps.connected).not.toHaveBeenCalled();
    await cancelled;
    deps.available.mockResolvedValue(true);
    setup.start();
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
  });
  it('reads only a complete device code, including the clipboard configuration variant', () => {
    expect(deviceCodeFromOutput('! First copy your one-time code: ABCD-123')).toBeUndefined();
    expect(deviceCodeFromOutput('! First copy your one-time code: ABCD-1234\n')).toBe('ABCD-1234');
    expect(deviceCodeFromOutput('! One-time code (ABCD-1234) copied to clipboard')).toBe(
      'ABCD-1234',
    );
    expect(deviceCodeFromOutput('secret gho_test')).toBeUndefined();
  });
  it.each(['darwin', 'linux', 'win32'])(
    'finds home-local gh on %s even when the GUI PATH is stale',
    (platform) => {
      const home = path.resolve('test-home');
      const expected = path.join(home, '.local', 'bin', platform === 'win32' ? 'gh.exe' : 'gh');
      expect(systemGhBinary(platform, (p) => p === expected, home)).toBe(expected);
    },
  );
  // Onboarding installed gh privately, so PR follow-up checks and tasks (which run `gh`
  // by name from process.env) reported "gh not found" while setup said connected.
  it.each([
    {
      name: 'appends after a user-installed gh so it keeps precedence',
      platform: 'darwin' as const,
      env: { PATH: '/opt/homebrew/bin:/usr/bin' },
      executable: '/data/managed-tools/tools/gh-2-mac/gen-b/gh_mac/bin/gh',
      expected: { PATH: '/opt/homebrew/bin:/usr/bin:/data/managed-tools/tools/gh-2-mac/gen-b/gh_mac/bin' },
    },
    {
      name: 'replaces the entry of a previous managed generation, once',
      platform: 'darwin' as const,
      env: { PATH: '/usr/bin:/data/managed-tools/tools/gh-1-mac/gen-a/gh_mac/bin' },
      executable: '/data/managed-tools/tools/gh-2-mac/gen-b/gh_mac/bin/gh',
      expected: { PATH: '/usr/bin:/data/managed-tools/tools/gh-2-mac/gen-b/gh_mac/bin' },
    },
    {
      name: 'uses the Windows Path key and separator, and adds no empty entry',
      platform: 'win32' as const,
      env: { Path: '' },
      executable: 'C:\\data\\managed-tools\\tools\\gh-2-win\\gen-b\\bin\\gh.exe',
      expected: { Path: 'C:\\data\\managed-tools\\tools\\gh-2-win\\gen-b\\bin' },
    },
  ])('exposes the managed gh to child processes: $name', ({ platform, env, executable, expected }) => {
    const root = platform === 'win32' ? 'C:\\data\\managed-tools' : '/data/managed-tools';
    exposeManagedGhOnPath(root, executable, env, platform);
    exposeManagedGhOnPath(root, executable, env, platform);
    expect(env).toEqual(expected);
  });
  it('supports pinned macOS, Windows and Linux archives, rejects unknown hosts', () => {
    for (const os of ['darwin', 'win32', 'linux'])
      for (const arch of ['arm64', 'x64']) {
        expect(ghArtifact(os, arch)?.sha256).toMatch(/^[a-f0-9]{64}$/);
      }
    expect(ghArtifact('linux', 'ia32')).toBeUndefined();
  });
  it('invalidates negative token reads without letting an old flight re-poison the cache', async () => {
    const callbacks: Array<(err: Error | null, stdout: string, stderr: string) => void> = [];
    const source = createGhCliTokenSource({
      existsFn: () => false,
      execFileFn: (_f, _a, _o, cb) => {
        callbacks.push(cb);
      },
    });
    const old = source.readToken();
    source.invalidate();
    const fresh = source.readToken();
    callbacks[1](null, 'new', '');
    expect(await fresh).toBe('new');
    callbacks[0](new Error('not logged in'), '', '');
    await old;
    expect(await source.readToken()).toBe('new');
    expect(callbacks).toHaveLength(2);
  });
  it('does not let a PR response started before login populate the new cache', async () => {
    const query = { owner: 'owner', repo: 'repo', prNumber: 1 };
    let finish!: (value: {
      state: 'closed';
      title: string;
      html_url: string;
      branch: string;
    }) => void;
    const fetchPr = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ state: 'open', title: 'fresh', html_url: '', branch: '' });
    const service = new PrStatusService({
      readToken: async () => ({ ok: true, token: 'test' }),
      fetchPr,
    });
    const old = service.getStatuses([query]);
    await vi.waitFor(() => expect(fetchPr).toHaveBeenCalledOnce());
    service.invalidate();
    expect(await service.getStatuses([query])).toMatchObject([{ title: 'fresh' }]);
    finish({ state: 'closed', title: 'old', html_url: '', branch: '' });
    await old;
    expect(await service.getStatuses([query])).toMatchObject([{ title: 'fresh' }]);
  });

  // Production entry: GithubSetup.start({ mode: 'refresh', organization }) & waitForChallenge.
  // Bug/rule: an already-authenticated gh token missing SAML SSO still passes `gh api user` (200),
  // so login mode short-circuited without refreshing. Coverage gap: prior tests only covered login mode.
  // Minimal failing input: authenticated() returns true + start({ mode: 'refresh', organization: 'acme' }) (tier: unit).
  it('forces device refresh for an already-authenticated gh account and exposes the device code via waitForChallenge', async () => {
    const { setup, deps } = fixture();
    let finishLogin!: () => void;
    deps.login.mockImplementationOnce(async (_binary, _signal, update) => {
      update({ phase: 'authorizing', userCode: 'ABCD-1234', verificationUrl: 'https://github.com/login/device' });
      await new Promise<void>((resolve) => { finishLogin = resolve; });
    });
    const challenge = await setup.startDeviceFlow({ mode: 'refresh', organization: 'acme' });
    expect(challenge).toEqual({ status: 'challenge', userCode: 'ABCD-1234' });
    expect(deps.login).toHaveBeenCalledWith(
      '/existing/gh',
      expect.any(AbortSignal),
      expect.any(Function),
      { mode: 'refresh', organization: 'acme' },
    );
    await expect(setup.startDeviceFlow({ organization: 'acme' })).resolves.toEqual({ status: 'busy' });
    await expect(setup.startDeviceFlow({ mode: 'refresh', organization: 'other-org' })).resolves.toEqual({ status: 'busy' });
    const otherRequest = new AbortController();
    await expect(setup.startDeviceFlow({ mode: 'refresh', organization: 'ACME' }, otherRequest.signal)).resolves.toEqual({ status: 'busy' });
    otherRequest.abort();
    expect(deps.login.mock.calls[0][1].aborted).toBe(false);
    expect(deps.login).toHaveBeenCalledOnce();
    finishLogin();
    await vi.waitFor(() => expect(setup.snapshot()).toEqual({
      phase: 'connected',
      mode: 'refresh',
      organization: 'acme',
    }));
    expect(deps.connected).toHaveBeenCalledOnce();
  });
  it('does not give a device-only caller the code from an install-enabled desktop operation', async () => {
    const { setup, deps } = fixture();
    setup.start({ mode: 'refresh', organization: 'acme' });
    await expect(setup.startDeviceFlow({ mode: 'refresh', organization: 'acme' })).resolves.toEqual({ status: 'busy' });
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
    expect(deps.login).toHaveBeenCalledOnce();
  });
  it.each([false, true])('aborts the owning gh login and suppresses late output (code delivered: %s)', async (deliverCode) => {
    const { setup, deps } = fixture();
    const request = new AbortController();
    deps.login.mockImplementationOnce(async (_binary, signal, update) => {
      const publish = () => update({ phase: 'authorizing', userCode: 'ABCD-1234' });
      if (deliverCode) publish();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        publish();
        resolve();
      }, { once: true }));
    });
    const flow = setup.startDeviceFlow({ mode: 'refresh' }, request.signal);
    await vi.waitFor(() => expect(deps.login).toHaveBeenCalledOnce());
    if (deliverCode) await expect(flow).resolves.toMatchObject({ status: 'challenge' });
    request.abort();
    if (!deliverCode) await expect(flow).resolves.toEqual({ status: 'cancelled' });
    await vi.waitFor(() => expect(setup.snapshot()).toEqual({ phase: 'cancelled', mode: 'refresh' }));
    expect(deps.connected).not.toHaveBeenCalled();
    await expect(setup.startDeviceFlow()).resolves.toEqual({ status: 'connected' });
  });
  it('stops a device login which fails to produce a code by the deadline', async () => {
    vi.useFakeTimers();
    try {
      const { setup, deps } = fixture();
      deps.login.mockImplementationOnce(async (_binary, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      });
      const flow = setup.startDeviceFlow({ mode: 'refresh' });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(flow).resolves.toEqual({ status: 'timeout' });
      expect(deps.login.mock.calls[0][1].aborted).toBe(true);
      await expect(setup.startDeviceFlow()).resolves.toEqual({ status: 'connected' });
    } finally {
      vi.useRealTimers();
    }
  });

  // Coverage gap: refresh requested when gh is not yet authenticated must fall back to login mode,
  // and background auto-start (`allowInstall: false`) must not download gh without user action (tier: unit).
  it('falls back to login mode when refreshing an unauthenticated gh account and skips install when allowInstall is false', async () => {
    const { setup, deps } = fixture();
    deps.available.mockResolvedValueOnce(false);
    expect(await setup.startDeviceFlow({ mode: 'refresh', organization: 'acme' })).toEqual({ status: 'missing-cli' });
    expect(deps.install).not.toHaveBeenCalled();

    deps.available.mockResolvedValue(true);
    deps.authenticated.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    setup.start({ mode: 'refresh', organization: 'acme' });
    await vi.waitFor(() => expect(setup.snapshot().phase).toBe('connected'));
    expect(deps.login).toHaveBeenCalledWith(
      '/existing/gh',
      expect.any(AbortSignal),
      expect.any(Function),
      { mode: 'login', organization: 'acme' },
    );
  });
});
