import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpAuthConnection, McpAuthLogin, McpAuthRuntimeContext } from '@cindy/maker-core';
import { createEngineMcpAuth, type DismissedMcpAuth } from '../engineMcpAuthCore';

const URL_A = 'https://service.example/mcp';
const flush = () => new Promise<void>(resolve => { setImmediate(resolve); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(options: { dismissed?: DismissedMcpAuth; browser?: boolean } = {}) {
  let dismissed: DismissedMcpAuth = options.dismissed ?? {};
  let owner = 1;
  const openExternal = vi.fn(async (_url: string) => {});
  const publish = vi.fn();
  const auth = createEngineMcpAuth({
    captureScope: () => { const captured = owner; return { isCurrent: () => captured === owner }; },
    readDismissed: () => dismissed,
    updateDismissed: async mutate => { dismissed = mutate(dismissed); },
    canOpenBrowser: () => options.browser ?? true,
    openExternal,
    sshHostName: id => `host ${id}`,
    publish,
    warn: vi.fn(),
  });
  const open = (sessionId: string, extra: Partial<McpAuthRuntimeContext> = {}, connection: Partial<McpAuthConnection> = {}) =>
    auth.openRuntime({
      sessionId, engine: 'codex', workingDir: '/work', processKey: {},
      resolveConnection: async () => ({ configHome: '/home', url: URL_A, isolated: false, ...connection }),
      ...extra,
    });
  return { auth, open, openExternal, publish, dismissed: () => dismissed, switchOwner: () => { owner += 1; } };
}

function loginPort() {
  const completed = deferred<boolean>();
  const signals: AbortSignal[] = [];
  const startLogin = vi.fn(async (_name: string, signal: AbortSignal): Promise<McpAuthLogin> => {
    signals.push(signal);
    return { authorizationUrl: 'https://login.example/authorize', completed: completed.promise };
  });
  return { completed, startLogin, signals };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('engine MCP authorization notices', () => {
  it('shows one notice per service across tasks and clears it on recovery', async () => {
    const { auth, open } = setup();
    const first = open('one');
    const second = open('two');
    first.report('docs', 'expired');
    second.report('docs', 'expired');
    await flush();
    expect(auth.list()).toMatchObject([{ service: 'docs', reason: 'expired', state: 'needs-login', action: 'start-task' }]);
    expect(auth.list()[0]!.sessionIds.sort()).toEqual(['one', 'two']);
    first.report('docs', 'ready');
    second.report('docs', 'ready');
    await flush();
    expect(auth.list()).toEqual([]);
  });

  it('keeps services apart when their address, config home, computer or private settings differ', async () => {
    const { auth, open } = setup();
    open('base').report('docs', 'expired');
    open('url', {}, { url: 'https://other.example/mcp' }).report('docs', 'expired');
    open('home', {}, { configHome: '/other' }).report('docs', 'expired');
    open('ssh', { remoteHostId: 'box' }).report('docs', 'expired');
    open('left', { workingDir: '/left' }, { isolated: true }).report('docs', 'expired');
    open('right', { workingDir: '/right' }, { isolated: true }).report('docs', 'expired');
    await flush();
    expect(auth.list()).toHaveLength(6);
    expect(new Set(auth.list().map(notice => notice.id)).size).toBe(6);
  });

  it('never exposes the service address, config path or working directory', async () => {
    const { auth, open } = setup();
    open('one', { workingDir: '/private/work' }, { configHome: '/private/home' }).report('do\u0007cs', 'expired');
    await flush();
    const text = JSON.stringify(auth.list());
    expect(text).not.toMatch(/service\.example|private/);
    expect(auth.list()[0]!.service).toBe('docs');
  });

  it('dismisses for the whole lapse, across restarts, and reminds again only after a recovery', async () => {
    const first = setup();
    const runtime = first.open('one');
    runtime.report('docs', 'expired');
    await flush();
    await expect(first.auth.dismiss(first.auth.list()[0]!.id)).resolves.toEqual({ dismissed: true });
    expect(first.auth.list()).toEqual([]);
    runtime.report('docs', 'expired');
    first.open('two').report('docs', 'expired');
    await flush();
    expect(first.auth.list()).toEqual([]);

    const restarted = setup({ dismissed: first.dismissed() });
    const again = restarted.open('one');
    again.report('docs', 'expired');
    await flush();
    expect(restarted.auth.list()).toEqual([]);
    again.report('docs', 'ready');
    await flush();
    expect(restarted.dismissed()).toEqual({});
    again.report('docs', 'expired');
    await flush();
    expect(restarted.auth.list()).toHaveLength(1);
  });

  it('forgets a saved dismissal when the first report after a restart is a recovery', async () => {
    const first = setup();
    first.open('one').report('docs', 'expired');
    await flush();
    await first.auth.dismiss(first.auth.list()[0]!.id);
    const restarted = setup({ dismissed: first.dismissed() });
    restarted.open('one').report('docs', 'ready');
    await flush();
    expect(restarted.dismissed()).toEqual({});
  });

  it('does not treat one task being ready as proof that another live task recovered', async () => {
    const { auth, open } = setup();
    open('stale').report('docs', 'expired');
    await flush();
    open('fresh').report('docs', 'ready');
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'needs-login', sessionIds: ['stale'] }]);
  });

  it('keeps the notice after the task closes and clears it when a later task is ready', async () => {
    const { auth, open } = setup();
    const closed = open('closed');
    closed.report('docs', 'expired');
    await flush();
    closed.close();
    expect(auth.list()).toMatchObject([{ action: 'start-task' }]);
    open('fresh').report('docs', 'ready');
    await flush();
    expect(auth.list()).toEqual([]);
  });

  it('opens the browser once, shows waiting, and tells other processes to open a new task', async () => {
    const { auth, open, openExternal } = setup();
    const { startLogin, completed, signals } = loginPort();
    const process = {};
    open('source', { startLogin, processKey: process }).report('docs', 'expired');
    open('sibling', { startLogin, processKey: process }).report('docs', 'expired');
    open('other', { startLogin }).report('docs', 'expired');
    await flush();
    const { id, action } = auth.list()[0]!;
    expect(action).toBe('login');
    await expect(auth.login(id, 'source')).resolves.toEqual({ status: 'opened' });
    await expect(auth.login(id, 'source')).resolves.toEqual({ status: 'waiting' });
    expect(openExternal).toHaveBeenCalledOnce();
    expect(startLogin).toHaveBeenCalledOnce();
    expect(auth.list()).toMatchObject([{ state: 'waiting', action: 'none' }]);
    completed.resolve(true);
    await flush();
    expect(auth.list()).toMatchObject([{ id: `${id}:reopen`, state: 'reopen-task', action: 'none', sessionIds: ['other'] }]);
    expect(signals[0]!.aborted).toBe(true);
    await auth.dismiss(`${id}:reopen`);
    expect(auth.list()).toEqual([]);
  });

  it('keeps the new-task advice, and its dismissal, while an open task still cannot connect', async () => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    open('source', { startLogin }).report('docs', 'required');
    const other = open('other', { startLogin });
    other.report('docs', 'required');
    await flush();
    const { id } = auth.list()[0]!;
    await auth.login(id, 'source');
    completed.resolve(true);
    await flush();
    other.report('docs', 'required');
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'reopen-task', sessionIds: ['other'] }]);
    await auth.dismiss(`${id}:reopen`);
    other.report('docs', 'required');
    await flush();
    expect(auth.list()).toEqual([]);
    other.report('docs', 'expired');
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'needs-login', reason: 'expired' }]);
  });

  it.each([
    [true, { state: 'reopen-task', action: 'none' }],
    [false, { state: 'needs-login', action: 'login', loginFailed: true }],
  ])('settles a login whose task was removed while another task waits (success %s)', async (success, expected) => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    open('source', { startLogin }).report('docs', 'expired');
    open('other', { startLogin }).report('docs', 'expired');
    await flush();
    await auth.login(auth.list()[0]!.id, 'source');
    auth.forgetSession('source');
    completed.resolve(success);
    await flush();
    expect(auth.list()).toMatchObject([{ ...expected, sessionIds: ['other'] }]);
  });

  it('gives up on an engine that never answers the login request', async () => {
    vi.useFakeTimers();
    try {
      const { auth, open } = setup();
      open('one', { startLogin: () => new Promise(() => {}) }).report('docs', 'expired');
      await vi.advanceTimersByTimeAsync(0);
      const pending = auth.login(auth.list()[0]!.id);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toEqual({ status: 'unavailable' });
      expect(auth.list()).toMatchObject([{ state: 'needs-login', loginFailed: true }]);
    } finally { vi.useRealTimers(); }
  });

  it('offers a retry after a failed login and drops the failure on recovery', async () => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    const runtime = open('one', { startLogin });
    runtime.report('docs', 'expired');
    await flush();
    await auth.login(auth.list()[0]!.id);
    completed.resolve(false);
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'needs-login', action: 'login', loginFailed: true }]);
    runtime.report('docs', 'ready');
    await flush();
    runtime.report('docs', 'expired');
    await flush();
    expect(auth.list()).toMatchObject([{ loginFailed: false }]);
  });

  it('ignores a login result that arrives after the service already recovered', async () => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    const runtime = open('one', { startLogin });
    runtime.report('docs', 'expired');
    await flush();
    await auth.login(auth.list()[0]!.id);
    runtime.report('docs', 'ready');
    await flush();
    runtime.report('docs', 'expired');
    await flush();
    completed.resolve(false);
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'needs-login', loginFailed: false }]);
  });

  it('reports a browser that cannot open and never opens a non-web address', async () => {
    const { auth, open, openExternal } = setup();
    const { startLogin } = loginPort();
    open('one', { startLogin }).report('docs', 'expired');
    await flush();
    const { id } = auth.list()[0]!;
    openExternal.mockRejectedValueOnce(new Error('no browser'));
    await expect(auth.login(id)).resolves.toEqual({ status: 'open-failed' });
    startLogin.mockResolvedValueOnce({ authorizationUrl: 'file:///etc/hosts', completed: new Promise(() => {}) });
    await expect(auth.login(id)).resolves.toEqual({ status: 'unavailable' });
    expect(openExternal).toHaveBeenCalledOnce();
  });

  it('offers no login button when this computer cannot complete it', async () => {
    const remote = setup();
    remote.open('ssh', { remoteHostId: 'box' }).report('docs', 'required');
    await flush();
    expect(remote.auth.list()).toMatchObject([{ action: 'other-computer', computer: 'host box' }]);
    const headless = setup({ browser: false });
    const { startLogin } = loginPort();
    headless.open('one', { startLogin }).report('docs', 'expired');
    await flush();
    expect(headless.auth.list()).toMatchObject([{ action: 'other-computer', computer: null }]);
    await expect(headless.auth.login(headless.auth.list()[0]!.id)).resolves.toEqual({ status: 'open-failed' });
    expect(startLogin).not.toHaveBeenCalled();
  });

  it('drops reports from a replaced runtime, a removed task and a previous account', async () => {
    const { auth, open, switchOwner, openExternal } = setup();
    const connection = deferred<McpAuthConnection | null>();
    const old = open('one', { resolveConnection: () => connection.promise });
    old.report('docs', 'expired');
    open('one');
    connection.resolve(null);
    await flush();
    expect(auth.list()).toEqual([]);

    open('two').report('docs', 'expired');
    await flush();
    auth.forgetSession('two');
    expect(auth.list()).toEqual([]);

    const started = deferred<McpAuthLogin>();
    open('three', { startLogin: () => started.promise }).report('docs', 'expired');
    await flush();
    const pending = auth.login(auth.list()[0]!.id);
    switchOwner();
    started.resolve({ authorizationUrl: 'https://login.example/authorize', completed: Promise.resolve(true) });
    await pending;
    expect(openExternal).not.toHaveBeenCalled();
    expect(auth.list()).toEqual([]);
  });
});
