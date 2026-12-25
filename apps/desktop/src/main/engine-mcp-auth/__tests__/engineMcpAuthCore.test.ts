import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeMcpAuthConnection, type McpAuthConnection, type McpAuthLogin, type McpAuthRuntimeContext } from '@cindy/maker-core';
import { resolveRemoteInvokeTimeoutMs } from '@cindy/device-link';
import { createEngineMcpAuth, LOGIN_START_TIMEOUT_MS, type DismissedMcpAuth } from '../engineMcpAuthCore';

const URL_A = 'https://service.example/mcp';
const MOVED = { url: 'https://moved.example/mcp' };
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
  const warn = vi.fn();
  const auth = createEngineMcpAuth({
    captureScope: () => { const captured = owner; return { isCurrent: () => captured === owner }; },
    readDismissed: () => dismissed,
    updateDismissed: async mutate => { dismissed = mutate(dismissed); },
    canOpenBrowser: () => options.browser ?? true,
    openExternal,
    sshHostName: id => `host ${id}`,
    publish,
    warn,
  });
  const open = (sessionId: string, extra: Partial<McpAuthRuntimeContext> = {}, connection: Partial<McpAuthConnection> = {}) =>
    auth.openRuntime({
      sessionId, engine: 'codex', workingDir: '/work', processKey: {},
      resolveConnection: async () => ({ configHome: '/home', url: URL_A, isolated: false, ...connection }),
      ...extra,
    });
  return { auth, open, openExternal, publish, warn, dismissed: () => dismissed, switchOwner: () => { owner += 1; } };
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
    const { startLogin } = loginPort();
    const first = open('one', { startLogin });
    const second = open('two', { startLogin });
    first.report('docs', 'expired');
    second.report('docs', 'expired');
    await flush();
    expect(auth.list()).toMatchObject([{ service: 'docs', reason: 'expired', state: 'needs-login', action: 'login' }]);
    expect(auth.list()[0]!.sessionIds.sort()).toEqual(['one', 'two']);
    first.report('docs', 'ready');
    second.report('docs', 'ready');
    await flush();
    expect(auth.list()).toEqual([]);
  });

  it('keeps services apart when their address, config home, computer or private settings differ', async () => {
    const { auth, open } = setup();
    open('base').report('docs', 'expired');
    open('url', { workingDir: '/moved' }, MOVED).report('docs', 'expired');
    open('home', {}, { configHome: '/other' }).report('docs', 'expired');
    open('ssh', { remoteHostId: 'box' }).report('docs', 'expired');
    open('left', { workingDir: '/left' }, { isolated: true }).report('docs', 'expired');
    open('right', { workingDir: '/right' }, { isolated: true }).report('docs', 'expired');
    await flush();
    expect(auth.list()).toHaveLength(6);
    expect(new Set(auth.list().map(notice => notice.id)).size).toBe(6);
  });

  it('shows one notice for a service whose tool settings differ between folders', async () => {
    const { auth, open } = setup();
    const settings = [
      { startup_timeout_sec: 20, enabled_tools: ['search'], default_tools_approval_mode: 'prompt' },
      { required: true, startup_timeout_ms: 5_000, disabled_tools: ['write'], supports_parallel_tool_calls: true,
        tools: { search: { approval_mode: 'approve' } } },
    ];
    settings.forEach((extra, index) => open(`task-${index}`, { workingDir: `/work-${index}` },
      describeMcpAuthConnection({ url: URL_A, ...extra }, '/home')).report('docs', 'expired'));
    await flush();
    expect(auth.list()).toHaveLength(1);
    expect(auth.list()[0]!.sessionIds.sort()).toEqual(['task-0', 'task-1']);
    open('private', { workingDir: '/work-2' },
      describeMcpAuthConnection({ url: URL_A, http_headers: { 'X-Team': 'a' } }, '/home')).report('docs', 'expired');
    await flush();
    expect(auth.list()).toHaveLength(2);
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
    const closed = open('closed', { startLogin: loginPort().startLogin });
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

  it('records each failed login step by a fixed name, without the error or address', async () => {
    const { auth, open, openExternal, warn } = setup();
    const leak = new Error('https://login.example/authorize?code=private');
    const login = (completed: Promise<boolean>): McpAuthLogin =>
      ({ authorizationUrl: 'https://login.example/authorize', completed });
    const startLogin = vi.fn<NonNullable<McpAuthRuntimeContext['startLogin']>>();
    const runtime = open('one', { startLogin, resolveConnection: async () => { throw leak; } });
    runtime.report('docs', 'expired');
    await flush();
    expect(warn.mock.calls).toEqual([['resolve-connection']]);
    const { id } = auth.list()[0]!;
    const attempt = async (step: string) => {
      warn.mockClear();
      await auth.login(id);
      await flush();
      expect(warn.mock.calls).toEqual([[step]]);
      expect(auth.list()).toMatchObject([{ state: 'needs-login', loginFailed: true }]);
    };
    startLogin.mockRejectedValueOnce(leak);
    await attempt('login-start');
    startLogin.mockResolvedValueOnce(login(new Promise(() => {})));
    openExternal.mockRejectedValueOnce(leak);
    await attempt('open-browser');
    startLogin.mockResolvedValueOnce(login(Promise.resolve(false)));
    await attempt('login-complete');
    startLogin.mockResolvedValueOnce(login(Promise.reject(leak)));
    await attempt('login-complete');
    warn.mockClear();
    startLogin.mockResolvedValueOnce(login(Promise.resolve(true)));
    await auth.login(id);
    await flush();
    expect(auth.list()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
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

  it('never opens the browser when access ended before the engine returned the address', async () => {
    const { auth, open, openExternal } = setup();
    const started = deferred<McpAuthLogin>();
    const startLogin = vi.fn((_name: string, _signal: AbortSignal) => started.promise);
    open('one', { startLogin }).report('docs', 'expired');
    await flush();
    let allowed = true;
    const pending = auth.login(auth.list()[0]!.id, 'one', () => allowed);
    allowed = false;
    started.resolve({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) });
    await expect(pending).resolves.toEqual({ status: 'unavailable' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(startLogin.mock.calls[0]![1].aborted).toBe(true);
    expect(auth.list()).toMatchObject([{ state: 'needs-login', action: 'login' }]);
  });

  it.each([
    ['plain http', URL_A, 'http://login.example/authorize'],
    ['this computer over http', URL_A, 'http://127.0.0.1:8080/authorize'],
    ['this computer over https', URL_A, 'https://localhost:8443/authorize'],
    ['another loopback spelling', URL_A, 'https://[::ffff:127.0.0.1]/authorize'],
    ['a user name and password', URL_A, 'https://user:secret@login.example/authorize'],
    ['a user name only', URL_A, 'https://user@login.example/authorize'],
    ['another port on this computer', 'http://127.0.0.1:3000/mcp', 'http://127.0.0.1:8080/authorize'],
    ['another host name of this computer', 'http://127.0.0.1:3000/mcp', 'http://localhost:3000/authorize'],
    ['http elsewhere for a local service', 'http://localhost:3000/mcp', 'http://login.example/authorize'],
    ['a blob of a local service', 'http://localhost:3000/mcp', 'blob:http://localhost:3000/1b9d6bcd'],
    ['ftp for a local ftp service', 'ftp://localhost:2121/mcp', 'ftp://localhost:2121/authorize'],
    ['a blob of a service elsewhere', URL_A, 'blob:https://service.example/1b9d6bcd'],
    ['ftp for a service elsewhere', URL_A, 'ftp://login.example/authorize'],
  ])('refuses a login address with %s', async (_label, url, authorizationUrl) => {
    const { auth, open, openExternal } = setup();
    open('one', { startLogin: async () => ({ authorizationUrl, completed: new Promise(() => {}) }) }, { url })
      .report('docs', 'expired');
    await flush();
    await expect(auth.login(auth.list()[0]!.id)).resolves.toEqual({ status: 'unavailable' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(auth.list()).toMatchObject([{ state: 'needs-login', loginFailed: true }]);
  });

  it.each([
    ['http://localhost:3000/mcp', 'http://localhost:3000/authorize'],
    ['http://127.0.0.1:3000/mcp', 'http://127.0.0.1:3000/authorize'],
    ['http://[::1]:3000/mcp', 'http://[::1]:3000/authorize'],
    ['http://localhost:3000/mcp', 'https://login.example/authorize'],
  ])('opens the login page of a service on this computer (%s)', async (url, authorizationUrl) => {
    const { auth, open, openExternal } = setup();
    open('one', { startLogin: async () => ({ authorizationUrl, completed: new Promise(() => {}) }) }, { url })
      .report('docs', 'expired');
    await flush();
    await expect(auth.login(auth.list()[0]!.id)).resolves.toEqual({ status: 'opened' });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
  });

  it('offers a retry when an engine never says how the login ended', async () => {
    vi.useFakeTimers();
    try {
      const { auth, open } = setup();
      const { startLogin, signals } = loginPort();
      open('one', { startLogin }).report('docs', 'expired');
      await vi.advanceTimersByTimeAsync(0);
      const { id } = auth.list()[0]!;
      await expect(auth.login(id)).resolves.toEqual({ status: 'opened' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(auth.list()).toMatchObject([{ state: 'waiting' }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(auth.list()).toMatchObject([{ state: 'needs-login', action: 'login', loginFailed: true }]);
      expect(signals[0]!.aborted).toBe(true);
      await expect(auth.login(id)).resolves.toEqual({ status: 'opened' });
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['tasks sharing one engine process', true, []],
    ['tasks in separate processes', false, [{ state: 'reopen-task', sessionIds: ['third'] }]],
  ])('keeps waiting for the task that is logging in when another becomes ready: %s', async (_label, shared, left) => {
    const { auth, open } = setup();
    const { startLogin, completed, signals } = loginPort();
    const process = {};
    const extra = () => ({ startLogin, processKey: shared ? process : {} });
    open('source', extra()).report('docs', 'expired');
    const other = open('other', extra());
    other.report('docs', 'expired');
    open('third', extra()).report('docs', 'expired');
    await flush();
    await auth.login(auth.list()[0]!.id, 'source');
    other.report('docs', 'ready');
    await flush();
    expect(signals[0]!.aborted).toBe(false);
    expect(auth.list()).toHaveLength(1);
    expect(auth.list()).toMatchObject([{ state: 'waiting', action: 'none' }]);
    expect(auth.list()[0]!.sessionIds.sort()).toEqual(['source', 'third']);
    completed.resolve(true);
    await flush();
    expect(auth.list()).toMatchObject(left);
    expect(auth.list()).toHaveLength(left.length);
  });

  it.each([
    ['still open', false],
    ['closed', true],
  ])('drops the old notice when its %s task is deleted', async (_label, closed) => {
    const { auth, open, publish } = setup();
    const runtime = open('one');
    runtime.report('docs', 'expired');
    await flush();
    if (closed) runtime.close();
    expect(auth.list()).toHaveLength(1);
    publish.mockClear();
    auth.forgetSession('one');
    expect(auth.list()).toEqual([]);
    expect(publish).toHaveBeenCalled();
  });

  it.each(['ready', 'expired'] as const)(
    'drops the old notice after the service address changed and a new task reports %s', async state => {
      const { auth, open } = setup();
      const old = open('old');
      old.report('docs', 'expired');
      const elsewhere = open('elsewhere', { workingDir: '/elsewhere' });
      elsewhere.report('docs', 'expired');
      await flush();
      old.close();
      elsewhere.close();
      open('new', {}, { url: 'https://moved.example/mcp' }).report('docs', state);
      await flush();
      expect(auth.list().flatMap(notice => notice.sessionIds).sort())
        .toEqual(state === 'ready' ? ['elsewhere'] : ['elsewhere', 'new']);
    });

  describe('after a service address changed', () => {
    const tasks = (auth: ReturnType<typeof setup>['auth']) => auth.list().map(notice => [...notice.sessionIds].sort());

    it('keeps one steady notice while the old and the new task both run and keep reporting', async () => {
      const { auth, open, publish } = setup();
      const old = open('old');
      const next = open('new', {}, MOVED);
      old.report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['old']]);
      next.report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['new']]);
      const before = auth.list();
      publish.mockClear();
      for (let round = 0; round < 3; round += 1) {
        old.report('docs', 'expired');
        await flush();
        next.report('docs', 'expired');
        await flush();
        expect(auth.list()).toEqual(before);
      }
      expect(publish).not.toHaveBeenCalled();
    });

    it('keeps only the new notice after either task closes or the old one restarts', async () => {
      const { auth, open } = setup();
      const old = open('old');
      const next = open('new', {}, MOVED);
      old.report('docs', 'expired');
      next.report('docs', 'expired');
      await flush();
      old.close();
      next.report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['new']]);
      open('old', {}, MOVED).report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['new', 'old']]);
      next.close();
      expect(tasks(auth)).toEqual([['new', 'old']]);
    });

    it.each(['closed', 'deleted'] as const)('does not bring the old notice back once the new task is %s', async end => {
      const { auth, open } = setup();
      const old = open('old');
      const next = open('new', {}, MOVED);
      next.report('docs', 'expired');
      await flush();
      if (end === 'closed') next.close();
      else auth.forgetSession('new');
      old.report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual(end === 'closed' ? [['new']] : []);
    });

    it('clears the old notice when the new task is ready, and later old reports stay quiet', async () => {
      const { auth, open } = setup();
      const old = open('old');
      const next = open('new', {}, MOVED);
      old.report('docs', 'expired');
      await flush();
      next.report('docs', 'ready');
      await flush();
      expect(auth.list()).toEqual([]);
      old.report('docs', 'expired');
      await flush();
      expect(auth.list()).toEqual([]);
    });

    it('stays quiet when the new task was ready before the old address was even known', async () => {
      const { auth, open } = setup();
      const address = deferred<McpAuthConnection | null>();
      const old = open('old', { resolveConnection: () => address.promise });
      const next = open('new', {}, MOVED);
      old.report('docs', 'expired');
      next.report('docs', 'ready');
      await flush();
      address.resolve({ configHome: '/home', url: URL_A, isolated: false });
      await flush();
      expect(auth.list()).toEqual([]);
    });

    it('clears other tasks when one task moves to the new address and is ready there', async () => {
      const { auth, open } = setup();
      const { startLogin } = loginPort();
      const moving = open('moving', { startLogin });
      const staying = open('staying');
      moving.report('docs', 'expired');
      staying.report('docs', 'expired');
      await flush();
      moving.close();
      await expect(auth.login(auth.list()[0]!.id, 'moving')).resolves.toEqual({ status: 'task-not-running' });
      expect(startLogin).not.toHaveBeenCalled();
      open('moving', {}, MOVED).report('docs', 'ready');
      await flush();
      expect(auth.list()).toEqual([]);
      staying.report('docs', 'expired');
      await flush();
      expect(auth.list()).toEqual([]);
    });

    it('follows the address back once a newer task uses it again', async () => {
      const { auth, open } = setup();
      open('old').report('docs', 'expired');
      const moved = open('moved', {}, MOVED);
      moved.report('docs', 'expired');
      open('back').report('docs', 'expired');
      await flush();
      moved.report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['back']]);
    });

    it('goes by when the address was read, not by who reports last', async () => {
      const { auth, open } = setup();
      open('newer', {}, { ...MOVED, order: 1_000_002 }).report('docs', 'expired');
      await flush();
      open('older', {}, { order: 1_000_001 }).report('docs', 'expired');
      await flush();
      expect(tasks(auth)).toEqual([['newer']]);
    });

    it('does not compare a task whose address could not be read', async () => {
      const { auth, open } = setup();
      open('known').report('docs', 'expired');
      open('unknown', { resolveConnection: async () => null }).report('docs', 'expired');
      open('missing', {}, { url: null, isolated: true }).report('docs', 'expired');
      await flush();
      expect(tasks(auth).flat().sort()).toEqual(['known', 'missing', 'unknown']);
    });

    it('ends a login at the old address before the browser opens, and another folder can still log in', async () => {
      const { auth, open, openExternal } = setup();
      const started = deferred<McpAuthLogin>();
      open('old', { startLogin: () => started.promise }).report('docs', 'expired');
      open('elsewhere', { workingDir: '/elsewhere', startLogin: loginPort().startLogin }).report('docs', 'expired');
      await flush();
      const { id } = auth.list()[0]!;
      const pending = auth.login(id, 'old');
      open('new', {}, MOVED).report('docs', 'expired');
      await flush();
      started.resolve({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) });
      await expect(pending).resolves.toEqual({ status: 'unavailable' });
      expect(openExternal).not.toHaveBeenCalled();
      expect(auth.list().find(notice => notice.id === id))
        .toMatchObject({ state: 'needs-login', action: 'login', sessionIds: ['elsewhere'] });
      await expect(auth.login(id)).resolves.toEqual({ status: 'opened' });
    });
  });

  it.each([
    ['the only task', false, 'start-task'],
    ['one of two tasks', true, 'login'],
  ])('does not open the browser when %s closed before the engine returned the address', async (_label, second, action) => {
    const { auth, open, openExternal } = setup();
    const started = deferred<McpAuthLogin>();
    const startLogin = vi.fn((_name: string, _signal: AbortSignal) => started.promise);
    const source = open('source', { startLogin });
    source.report('docs', 'expired');
    if (second) open('other', { startLogin: loginPort().startLogin }).report('docs', 'expired');
    await flush();
    const { id } = auth.list()[0]!;
    const pending = auth.login(id, 'source');
    source.close();
    started.resolve({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) });
    await expect(pending).resolves.toEqual({ status: 'unavailable' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(startLogin.mock.calls[0]![1].aborted).toBe(true);
    expect(auth.list()).toMatchObject([{ state: 'needs-login', action }]);
    if (second) await expect(auth.login(id)).resolves.toEqual({ status: 'opened' });
  });

  it('still counts a login the engine confirms after its task closed with the browser already open', async () => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    const source = open('source', { startLogin });
    source.report('docs', 'expired');
    open('other', { startLogin }).report('docs', 'expired');
    await flush();
    await expect(auth.login(auth.list()[0]!.id, 'source')).resolves.toEqual({ status: 'opened' });
    source.close();
    completed.resolve(true);
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'reopen-task', sessionIds: ['other'] }]);
  });

  it.each([
    [true, { state: 'reopen-task', action: 'none' }],
    [false, { state: 'needs-login', action: 'login', loginFailed: true }],
  ])('lets only the login result settle other tasks, not the task merely becoming ready (success %s)', async (success, expected) => {
    const { auth, open } = setup();
    const { startLogin, completed, signals } = loginPort();
    const process = {};
    const source = open('source', { startLogin, processKey: process });
    source.report('docs', 'expired');
    if (success) open('sibling', { startLogin, processKey: process }).report('docs', 'expired');
    open('other', { startLogin }).report('docs', 'expired');
    await flush();
    await auth.login(auth.list()[0]!.id, 'source');
    source.report('docs', 'ready');
    await flush();
    expect(auth.list()).toMatchObject([{ state: 'waiting', action: 'none' }]);
    expect(auth.list()[0]!.sessionIds).toContain('other');
    expect(signals[0]!.aborted).toBe(false);
    completed.resolve(success);
    await flush();
    expect(auth.list()).toMatchObject([{ ...expected, sessionIds: ['other'] }]);
  });

  it('does not let a new process of the same task settle the login its old process started', async () => {
    const { auth, open } = setup();
    const { startLogin, completed } = loginPort();
    const source = open('source', { startLogin });
    source.report('docs', 'expired');
    open('other', { startLogin }).report('docs', 'expired');
    await flush();
    const { id } = auth.list()[0]!;
    await expect(auth.login(id, 'source')).resolves.toEqual({ status: 'opened' });
    source.close();
    open('source', { startLogin }).report('docs', 'ready');
    await flush();
    expect(auth.list()).toMatchObject([{ id, state: 'waiting', action: 'none', sessionIds: ['other'] }]);
    completed.resolve(false);
    await flush();
    expect(auth.list()).toMatchObject([{ id, state: 'needs-login', action: 'login', loginFailed: true, sessionIds: ['other'] }]);
  });

  it('announces a recovery even when the task closes right after reporting it', async () => {
    const { auth, open, publish } = setup();
    const runtime = open('one');
    runtime.report('docs', 'expired');
    await flush();
    publish.mockClear();
    runtime.report('docs', 'ready');
    runtime.report('docs', 'ready');
    runtime.close();
    await flush();
    expect(auth.list()).toEqual([]);
    expect(publish).toHaveBeenCalled();
  });

  it.each(['mobile', 'desktop'] as const)('lets a %s caller wait longer than this computer waits for the login page', platform => {
    expect(resolveRemoteInvokeTimeoutMs('engine-mcp-auth:login', [], platform)).toBeGreaterThanOrEqual(LOGIN_START_TIMEOUT_MS + 10_000);
  });

  it('explains instead of offering a button when the engine version cannot report how a login ended', async () => {
    const { auth, open } = setup();
    const runtime = open('one', { startLogin: undefined });
    runtime.report('docs', 'expired');
    await flush();
    expect(auth.list()).toMatchObject([{ action: 'other-computer', computer: null, overSsh: false }]);
    runtime.close();
    expect(auth.list()).toMatchObject([{ action: 'other-computer' }]);
  });

  it('offers no login button when this computer cannot complete it', async () => {
    const remote = setup();
    remote.open('ssh', { remoteHostId: 'box' }).report('docs', 'required');
    await flush();
    expect(remote.auth.list()).toMatchObject([{ action: 'other-computer', computer: 'host box', overSsh: true }]);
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
