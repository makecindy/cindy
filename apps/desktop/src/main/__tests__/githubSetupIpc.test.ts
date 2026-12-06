vi.mock('../git-context/githubAppAuthorization.desktop', () => ({ readGithubAppToken: vi.fn(async (): Promise<string | null> => null), onGithubAppAuthorizationChanged: () => () => {} }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../secrets/providerSecretStore', () => ({ readGhostSecret: vi.fn() }));
vi.mock('../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../appSessionState', () => ({
  activeOwnerScopeKey: () => 'test-owner', getActiveAppSession: () => ({ dataOwnerId: 'test-owner' }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: (callback: () => void) => {
    mocks.invalidateOwner = callback;
    return () => { mocks.invalidateOwner = undefined; };
  },
}));
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  guard: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(async () => ({ phase: 'cancelled' })),
  invalidateOwner: undefined as undefined | (() => void),
  connectGithub: vi.fn(),
  installGithub: vi.fn(),
  githubStatus: vi.fn(),
  openExternal: vi.fn(),
  invalidate: vi.fn(),
  send: vi.fn(),
  readToken: vi.fn(),
  readTokenDetailed: vi.fn(),
  disposers: [] as Array<() => void>,
  connected: undefined as undefined | (() => void),
  focused: null as null | { isDestroyed(): boolean; webContents: { send(channel: string): void } },
  secondary: null as null | { isDestroyed(): boolean; webContents: { send(channel: string): void } },
  main: null as null | { isDestroyed(): boolean; webContents: { send(channel: string): void } },
}));
vi.mock('../deepLink', () => ({ getDeepLinkMainWindow: () => mocks.main }));
vi.mock('../secondary-windows', () => ({ isSecondaryAppWindow: (win: unknown) => win === mocks.secondary }));
vi.mock('../scheduler-host/webhook/runtime.js', () => ({ getScheduleWebhookHost: () => ({
  connectGithub: mocks.connectGithub, installGithub: mocks.installGithub, githubStatus: mocks.githubStatus,
}) }));
vi.mock('electron', () => ({
  shell: { openExternal: mocks.openExternal },
  app: { getPath: () => '/test/userData', once: (_event: string, dispose: () => void) => mocks.disposers.push(dispose) },
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn),
  },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.send } }],
    getFocusedWindow: () => mocks.focused,
  },
}));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: mocks.guard }));
vi.mock('../git-context/ghBinary', () => ({
  configureManagedGhRoot: vi.fn(),
  exposeInstalledManagedGh: vi.fn(async () => undefined),
}));
vi.mock('../git-context/ghCliTokenSource', () => ({
  getSharedGhCliTokenSource: () => ({ invalidate: mocks.invalidate, readToken: mocks.readToken, readTokenDetailed: mocks.readTokenDetailed }),
}));
vi.mock('../git-context/githubSetup', () => ({
  createGithubSetup: (connected: () => void) => {
    mocks.connected = connected;
    return { start: mocks.start, snapshot: () => ({ phase: 'idle' }), cancel: mocks.cancel };
  },
}));
import { readGithubAppToken } from '../git-context/githubAppAuthorization.desktop';
import { openGithubSignIn, readGithubConnection, readLocalGithubToken, registerGithubSetupIpc } from '../git-context/githubSetupIpc';
import { readGhostSecret } from '../secrets/providerSecretStore';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readGhostSecret).mockReset();
  vi.mocked(outboundFetch).mockReset();
  mocks.readToken.mockResolvedValue(null);
  mocks.readTokenDetailed.mockResolvedValue({ ok: false, reason: 'gh-not-logged-in' });
});
afterEach(() => mocks.disposers.splice(0).forEach(dispose => dispose()));

describe('GitHub setup IPC boundary', () => {
  it('cancels the active Desktop setup on owner invalidation', () => {
    registerGithubSetupIpc(vi.fn());
    mocks.invalidateOwner?.();
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });
  it.each(['cindy-github', '_root__cindy-github'])(
    'verifies the PAT and refreshes connected windows for %s', async (instanceId) => {
      const invalidate = vi.fn();
      vi.mocked(readGhostSecret).mockImplementation((id) => id === instanceId ? 'synthetic-pat' : null);
      vi.mocked(outboundFetch).mockResolvedValue(new Response('{"login":"test-user"}'));
      registerGithubSetupIpc(invalidate);
      const connection = mocks.handlers.get('git-context:github-setup:connection')!;
      await expect(connection({})).resolves.toEqual({ status: 'connected', source: 'token', login: 'test-user' });
      expect(outboundFetch).toHaveBeenCalledWith('https://api.github.com/user',
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer synthetic-pat' }) }));
      getGhostSetupChangeBus().emit(instanceId, { source: 'secret', ref: 'github_pat' });
      expect(invalidate).toHaveBeenCalledOnce();
      expect(mocks.send).toHaveBeenCalledWith('git-context:github-connected');
    },
  );
  it('preserves a local CLI timeout as inconclusive and still verifies a configured fallback', async () => {
    mocks.readTokenDetailed.mockResolvedValue({ ok: false, reason: 'gh-timeout' });
    expect(await readGithubConnection()).toEqual({ status: 'network', source: 'gh-cli' });
    vi.mocked(readGhostSecret).mockReturnValue('fake-fallback');
    vi.mocked(outboundFetch).mockResolvedValue(new Response('{"login":"test-user"}'));
    expect(await readGithubConnection()).toMatchObject({ status: 'connected', source: 'token' });
  });
  it('does not verify or subscribe to a same-name enterprise credential', async () => {
    const instanceId = '_ns__acme__cindy-github';
    vi.mocked(readGhostSecret).mockImplementation((id) => id === instanceId ? 'synthetic-enterprise-pat' : null);
    registerGithubSetupIpc(vi.fn());
    const connection = mocks.handlers.get('git-context:github-setup:connection')!;
    await expect(connection({})).resolves.toEqual({ status: 'missing' });
    getGhostSetupChangeBus().emit(instanceId, { source: 'secret', ref: 'github_pat' });
    expect(outboundFetch).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it('rejects untrusted callers and arbitrary payloads before invoking the installer', () => {
    registerGithubSetupIpc(vi.fn());
    const start = mocks.handlers.get('git-context:github-setup:start')!;
    mocks.guard.mockImplementationOnce(() => {
      throw new Error('untrusted');
    });
    expect(() => start({})).toThrow('untrusted');
    expect(() => start({}, { url: 'https://attacker.test/tool' })).toThrow();
    expect(mocks.start).not.toHaveBeenCalled();
    start({});
    expect(mocks.start).toHaveBeenCalledOnce();
  });
  it('opens only fixed GitHub authorization and installation paths for trusted callers', async () => {
    registerGithubSetupIpc(vi.fn());
    const connect = mocks.handlers.get('git-context:github-app:connect')!;
    mocks.connectGithub.mockResolvedValue('https://github.com/login/oauth/authorize?state=synthetic');
    await connect({});
    expect(mocks.openExternal).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=synthetic');
    mocks.installGithub.mockResolvedValue('https://github.com/apps/example-app/installations/new');
    await mocks.handlers.get('git-context:github-app:install')!({});
    expect(mocks.installGithub).toHaveBeenCalledOnce();
    expect(mocks.openExternal).toHaveBeenLastCalledWith('https://github.com/apps/example-app/installations/new');
    mocks.openExternal.mockClear();
    mocks.connectGithub.mockResolvedValue('https://attacker.test/login/oauth/authorize');
    await expect(connect({})).rejects.toThrow();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(() => connect({}, { url: 'https://github.com' })).toThrow();
    mocks.guard.mockImplementationOnce(() => { throw new Error('untrusted'); });
    expect(() => connect({})).toThrow('untrusted');
  });
  // Star is a local fixed-target action: arbitrary payloads and untrusted frames cannot write.
  it('guards the Star endpoints and uses the existing GitHub credential source', async () => {
    registerGithubSetupIpc(vi.fn());
    const star = mocks.handlers.get('git-context:github-star:add')!;
    const check = mocks.handlers.get('git-context:github-star:check')!;
    expect(() => star({}, { repo: 'other/repo' })).toThrow();
    mocks.guard.mockImplementationOnce(() => { throw new Error('untrusted'); });
    expect(() => star({})).toThrow('untrusted');
    expect(outboundFetch).not.toHaveBeenCalled();
    mocks.readToken.mockResolvedValue('fake-cli-token');
    vi.mocked(outboundFetch).mockImplementation(async url => url === 'https://api.github.com/user'
      ? new Response(JSON.stringify({ login: 'test-user' })) : new Response(null, { status: 204 }));
    expect(await check({})).toBe(true);
    expect(await star({})).toBe(true);
    expect(outboundFetch).toHaveBeenLastCalledWith(
      'https://api.github.com/user/starred/makecindy/cindy',
      expect.objectContaining({ method: 'PUT', headers: expect.objectContaining({ Authorization: 'Bearer fake-cli-token' }) }),
    );
  });
  it('clears both caches before notifying every window', () => {
    const invalidate = vi.fn();
    registerGithubSetupIpc(invalidate);
    mocks.connected!();
    expect(mocks.invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(mocks.send).toHaveBeenCalledWith('git-context:github-connected');
    expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.send.mock.invocationCallOrder[0],
    );
  });
});

// Rule (2026-11-06, plan D): connect_account for the GitHub plugin opens Cindy's sign-in in the window
// the user is looking at, else the main window; with no window it reports that nothing opened (unit).
it('opens the GitHub sign-in in the focused window, then the main window', () => {
  const focusedSend = vi.fn();
  const mainSend = vi.fn();
  mocks.main = { isDestroyed: () => false, webContents: { send: mainSend } };
  mocks.focused = { isDestroyed: () => false, webContents: { send: focusedSend } };
  mocks.secondary = mocks.focused;
  expect(openGithubSignIn()).toBe(true);
  expect(focusedSend).toHaveBeenCalledWith('git-context:github-setup:open');
  // Review (Codex P2 on #9022): a focused window that does not mount the App (a detached sidebar window)
  // would swallow the request, so it goes to the main window instead; a secondary App window is fine.
  focusedSend.mockClear();
  mainSend.mockClear();
  expect(openGithubSignIn()).toBe(true);
  expect(focusedSend).toHaveBeenCalledTimes(1);
  mocks.secondary = null;
  const sidebarSend = vi.fn();
  mocks.focused = { isDestroyed: () => false, webContents: { send: sidebarSend } };
  expect(openGithubSignIn()).toBe(true);
  expect(sidebarSend).not.toHaveBeenCalled();
  expect(mainSend).toHaveBeenCalledTimes(1);
  mocks.focused = null;
  expect(openGithubSignIn()).toBe(true);
  expect(mainSend).toHaveBeenCalledWith('git-context:github-setup:open');
  mocks.main = null;
  expect(openGithubSignIn()).toBe(false);
});

// Review (Codex P2 on #9022): with no gh login, the fallback token read must be the requested
// plugin's own secret, never the GitHub plugin's. Minimal input: a token only under the GitHub plugin (unit).
it('reads only the requested plugin\'s fallback token when one is given', async () => {
  vi.mocked(readGhostSecret).mockImplementation(((id: string, key: string) =>
    id === 'cindy-github' && key === 'github_pat' ? 'ghp_github_plugin' : null) as never);
  expect(await readGithubConnection({ instanceId: 'other-plugin', key: 'token' })).toEqual({ status: 'missing' });
  expect(outboundFetch).not.toHaveBeenCalled();
  expect(readGhostSecret).toHaveBeenCalledWith('other-plugin', 'token');
  expect(readGhostSecret).not.toHaveBeenCalledWith('cindy-github', 'github_pat');
});

// Unit / trusted local IPC. A legacy gh login cannot stand in for an App grant;
// failure to read one repository count must preserve the granted scope and permissions.
it('reads the installation scope with the App grant only when explicitly requested', async () => {
  registerGithubSetupIpc(vi.fn());
  const read = mocks.handlers.get('git-context:github-app:access')!;
  await expect(read({})).resolves.toEqual({ status: 'missing' });
  expect(mocks.readToken).not.toHaveBeenCalled();
  expect(outboundFetch).not.toHaveBeenCalled();
  vi.mocked(readGithubAppToken).mockResolvedValueOnce('synthetic-grant');
  vi.mocked(outboundFetch)
    .mockResolvedValueOnce(Response.json({ installations: [{
      id: 7, app_slug: 'example-app', account: { login: 'example' }, repository_selection: 'all',
      permissions: { contents: 'write' }, suspended_at: null,
    }] }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(read({})).resolves.toEqual({ status: 'ready', installations: [{
    id: 7, app: 'example-app', owner: 'example', selection: 'all', visibleRepositories: null,
    permissions: { contents: 'write' }, suspended: false,
  }] });
  expect(outboundFetch).toHaveBeenLastCalledWith('https://api.github.com/user/installations/7/repositories?per_page=1',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer synthetic-grant' }) }));
});

// Unit regression: readLocalGithubToken aligns with unified precedence (gh-cli -> GitHub App -> backup PAT).
// Gap: previously missed GitHub App fallback, breaking release installs for App-only users.
it('readLocalGithubToken falls back to GitHub App before backup PAT when gh CLI is unavailable', async () => {
  vi.mocked(readGithubAppToken).mockResolvedValueOnce('synthetic-app-token');
  vi.mocked(readGhostSecret).mockReturnValue('synthetic-backup-pat');
  await expect(readLocalGithubToken()).resolves.toBe('synthetic-app-token');
  expect(readGhostSecret).not.toHaveBeenCalled();

  vi.mocked(readGithubAppToken).mockResolvedValueOnce(null);
  await expect(readLocalGithubToken()).resolves.toBe('synthetic-backup-pat');
});

// Unit / trusted IPC boundary: start accepts validated refresh/org options and rejects unknown/malformed payloads;
// openGithubSignIn forwards sanitized refresh/org options without changing zero-arg calls.
it('validates GitHub setup start options and forwards refresh/organization requests cleanly', () => {
  registerGithubSetupIpc(vi.fn());
  const start = mocks.handlers.get('git-context:github-setup:start')!;
  start({}, { mode: 'refresh', organization: 'acme-corp' });
  expect(mocks.start).toHaveBeenLastCalledWith({ mode: 'refresh', organization: 'acme-corp' });
  expect(() => start({}, { mode: 'invalid' })).toThrow();
  expect(() => start({}, { organization: '../bad' })).toThrow();
  expect(() => start({}, { mode: 'refresh', extra: true })).toThrow();

  const mainSend = vi.fn();
  mocks.main = { isDestroyed: () => false, webContents: { send: mainSend } };
  mocks.focused = null;
  expect(openGithubSignIn({ mode: 'refresh', organization: 'acme-corp' })).toBe(true);
  expect(mainSend).toHaveBeenLastCalledWith('git-context:github-setup:open', {
    mode: 'refresh',
    organization: 'acme-corp',
  });
});
