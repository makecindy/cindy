import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const h = vi.hoisted(() => ({
  binary: '/opt/cindy/claude' as string | null,
  envProxy: false,
  resolved: null as string | null,
  resolveError: null as Error | null,
  bridge: vi.fn(async () => 'http://127.0.0.1:5555'),
  spawn: vi.fn(),
  workers: [] as EventEmitter[],
  cloudExecution: undefined as { assertCurrent: () => void } | undefined,
}));

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => '/tmp/cindy-test-user-data' } }));
vi.mock('@cindy/maker-core', async () => {
  const actual = await vi.importActual<typeof import('@cindy/maker-core')>('@cindy/maker-core');
  return { cleanProcessEnv: () => ({ PATH: '/usr/bin' }), parseClaudeCliLoginStatus: actual.parseClaudeCliLoginStatus };
});
vi.mock('../../agent-binaries/index.js', () => ({ getReadyBinaryPath: () => h.binary }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../outbound-proxy-resolver.js', () => ({
  resolveDesktopOutboundProxy: async () => {
    if (h.resolveError) throw h.resolveError;
    return h.resolved;
  },
}));
vi.mock('@cindy/anthropic-compat-proxy', async (original) => ({
  ...(await original<typeof import('@cindy/anthropic-compat-proxy')>()),
  hasProxyEnvConfig: () => h.envProxy,
}));
vi.mock('../cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: h.bridge }));
vi.mock('node:child_process', () => ({ spawn: h.spawn, execFile: vi.fn() }));
vi.mock('../../host-settings/managementCalls.js', () => ({ cloudManagementExecution: () => h.cloudExecution }));
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor(_file: string, { workerData }: { workerData: { binary: string; env: NodeJS.ProcessEnv } }) {
      super();
      h.workers.push(this);
      const child = h.spawn(workerData.binary, ['auth', 'status', '--json'], { env: workerData.env });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.once('error', (error: Error) => this.emit('error', error));
      child.once('close', () => { this.emit('message', { status: parseClaudeCliLoginStatus(stdout) }); this.emit('exit', 0); });
    }
  },
}));

import {
  CLAUDE_LOGIN_ARGS_ENV,
  CLAUDE_LOGIN_CANCELLED_EXIT_CODE,
  CLAUDE_LOGIN_CLI_ENV,
  claudeCliNetworkEnv,
  claudeCliPlanUsageReadable,
  parseClaudeCliLoginStatus,
  parseClaudeCliPlanUsageLine,
  peekClaudeCliLoginStatus,
  quoteWindowsCommandLineArg,
  readClaudeCliPlanUsage,
  readClaudeCliLoginStatus,
  refreshClaudeCliLoginStatus,
  onClaudeCliLoginStatusChange,
  resetClaudeNativeCliForTest,
  runClaudeCliLogin,
} from '../claude-native-cli.desktop.js';
import { peekClaudeCliLoginStatusRevision, publishClaudeCliLoginStatus } from '../claude-native-cli-status.js';
import { claudeCliPlanUsageStartedAt } from '../claude-native-cli.js';
import { createClaudeSubscriptionUsageReader } from '../../usage/claudeSubscriptionUsageRefresh.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage.js';

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function fakeChild(result: { stdout?: string; code?: number; error?: Error } | 'hang'): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    setImmediate(() => child.emit('close', null));
    return true;
  });
  if (result !== 'hang') {
    setImmediate(() => {
      if (result.error) {
        child.emit('error', result.error);
        return;
      }
      if (result.stdout) child.stdout.emit('data', Buffer.from(result.stdout));
      child.emit('close', result.code ?? 0);
    });
  }
  return child;
}

const SUBSCRIPTION = JSON.stringify({
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'user@example.com',
  subscriptionType: 'max',
});
const API_KEY_LOGIN = JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' });
const LOGGED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' });

function argsOf(call: unknown[]): string[] {
  return call[1] as string[];
}

beforeEach(() => {
  resetClaudeNativeCliForTest();
  h.binary = '/opt/cindy/claude';
  h.envProxy = false;
  h.resolved = null;
  h.resolveError = null;
  h.bridge.mockClear();
  h.bridge.mockImplementation(async () => 'http://127.0.0.1:5555');
  h.spawn.mockReset();
  h.workers.length = 0;
});

describe('parseClaudeCliLoginStatus', () => {
  it.each(['max_5x', 'max_20x', 'future_tier'])('preserves the upstream tier %s without guessing a product name', planTier => {
    expect(parseClaudeCliLoginStatus(JSON.stringify({ ...JSON.parse(SUBSCRIPTION), planTier })))
      .toMatchObject({ subscriptionType: 'max', planTier });
  });
  it.each(['2026-12-01T12:00:00.000Z', '2020-01-01T00:00:00.000Z'])('preserves a valid login deadline without signing the account out (%s)', (loginExpiresAt) => {
    expect(parseClaudeCliLoginStatus(JSON.stringify({ ...JSON.parse(SUBSCRIPTION), loginExpiresAt })))
      .toMatchObject({ loggedIn: true, loginExpiresAt });
  });
  it.each([undefined, null, '', 'not-a-date', 123])('omits an unknown login deadline (%s)', (loginExpiresAt) => {
    expect(parseClaudeCliLoginStatus(JSON.stringify({ ...JSON.parse(SUBSCRIPTION), loginExpiresAt })))
      .not.toHaveProperty('loginExpiresAt');
  });
  it('isolates concurrent custom profiles without publishing them as the default CLI login', async () => {
    h.spawn.mockImplementation((_binary: string, _args: string[], options: { env: Record<string, string> }) =>
      fakeChild({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: options.env.CLAUDE_CONFIG_DIR ?? 'default' }) }));
    const [a, b] = await Promise.all([
      refreshClaudeCliLoginStatus({ configDir: '/profiles/a' }),
      refreshClaudeCliLoginStatus({ configDir: '/profiles/b' }),
    ]);
    expect(a.email).toBe('/profiles/a');
    expect(b.email).toBe('/profiles/b');
    expect(peekClaudeCliLoginStatus()).toBeNull();
    await refreshClaudeCliLoginStatus();
    expect(peekClaudeCliLoginStatus()?.email).toBe('default');
    expect(h.spawn.mock.calls[2][2].env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });
  it('只把 Claude.ai 订阅账号的 OAuth 登录当作 Claude 订阅', () => {
    expect(parseClaudeCliLoginStatus(SUBSCRIPTION)).toEqual({
      loggedIn: true,
      authMethod: 'claude.ai',
      subscriptionType: 'max',
      email: 'user@example.com',
    });
  });

  it.each([
    ['Console 账号(managed key)', { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', apiKeySource: '/login managed key' }],
    ['API Key', { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }],
    ['apiKeyHelper', { loggedIn: true, authMethod: 'api_key_helper', apiProvider: 'firstParty' }],
    ['中转 token(ANTHROPIC_AUTH_TOKEN)', { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }],
    ['第三方云', { loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' }],
    ['订阅登录但指向第三方云', { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'vertex' }],
  ])('%s → 已登录但不是订阅', (_label, payload) => {
    expect(parseClaudeCliLoginStatus(JSON.stringify(payload))).toEqual({ loggedIn: false, notSubscription: true });
  });

  it('未登录与异常输出', () => {
    expect(parseClaudeCliLoginStatus(LOGGED_OUT)).toEqual({ loggedIn: false });
    expect(parseClaudeCliLoginStatus('not json')).toBeNull();
    expect(parseClaudeCliLoginStatus('[]')).toBeNull();
    expect(parseClaudeCliLoginStatus('{"authMethod":"claude.ai"}')).toBeNull();
  });
});

describe('claudeCliNetworkEnv', () => {
  it('代理 env 已给出 HTTP 代理:不动,子进程直接继承', async () => {
    h.envProxy = true;
    h.resolved = 'http://127.0.0.1:7890';
    await expect(claudeCliNetworkEnv()).resolves.toEqual({});
    expect(h.bridge).not.toHaveBeenCalled();
  });

  it.each([
    ['HTTP', 'http://127.0.0.1:7890'],
    ['SOCKS5', 'socks5://127.0.0.1:7891'],
  ])('系统 %s 代理:HTTPS_PROXY 指向按目标解析出口的本机桥,不下发 HTTP_PROXY', async (_kind, proxy) => {
    h.resolved = proxy;
    await expect(claudeCliNetworkEnv()).resolves.toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:5555',
      https_proxy: 'http://127.0.0.1:5555',
      CINDY_CLI_PROXY_BRIDGE_URL: 'http://127.0.0.1:5555',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    });
    expect(h.bridge).toHaveBeenCalledWith(expect.any(Function));
  });

  it('代理 env 只有 SOCKS5(如 ALL_PROXY):经桥覆盖 HTTPS_PROXY,保留用户自己的 NO_PROXY', async () => {
    h.envProxy = true;
    h.resolved = 'socks5://127.0.0.1:1080';
    await expect(claudeCliNetworkEnv()).resolves.toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:5555',
      https_proxy: 'http://127.0.0.1:5555',
      CINDY_CLI_PROXY_BRIDGE_URL: 'http://127.0.0.1:5555',
    });
  });

  it('直连、解析失败、桥起不来:都不下发', async () => {
    await expect(claudeCliNetworkEnv()).resolves.toEqual({});
    h.resolveError = new Error('resolver down');
    await expect(claudeCliNetworkEnv()).resolves.toEqual({});
    h.resolveError = null;
    h.resolved = 'socks5://127.0.0.1:7891';
    h.bridge.mockRejectedValueOnce(new Error('listen failed'));
    await expect(claudeCliNetworkEnv()).resolves.toEqual({});
  });
});

describe('登录态读取', () => {
  it('publishes an official display-name change from the worker result', async () => {
    const listener = vi.fn();
    onClaudeCliLoginStatusChange(listener);
    h.spawn.mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
    await refreshClaudeCliLoginStatus();
    h.spawn.mockImplementationOnce(() => fakeChild({ stdout: JSON.stringify({ ...JSON.parse(SUBSCRIPTION), planDisplayName: 'Ultra' }) }));
    await refreshClaudeCliLoginStatus({ requireFresh: true });
    expect(peekClaudeCliLoginStatus()).toMatchObject({ subscriptionType: 'max', planDisplayName: 'Ultra' });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ planDisplayName: 'Ultra' }));
  });
  it('requires a fresh default identity while ordinary display retains its fallback', async () => {
    h.spawn.mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
    await refreshClaudeCliLoginStatus();
    h.spawn.mockImplementationOnce(() => fakeChild({ error: new Error('offline') }));
    await expect(refreshClaudeCliLoginStatus({ requireFresh: true })).rejects.toThrow('unavailable');
    await expect(refreshClaudeCliLoginStatus()).resolves.toMatchObject({ loggedIn: true });
  });
  it.each([undefined, '/profiles/second'])('does not reuse an in-flight status as a fresh identity (%s)', async configDir => {
    const child = fakeChild('hang');
    h.spawn.mockImplementationOnce(() => child)
      .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT, code: 1 }));
    const previous = refreshClaudeCliLoginStatus({ configDir });
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));
    const fresh = refreshClaudeCliLoginStatus({ configDir, requireFresh: true });
    child.stdout.emit('data', Buffer.from(SUBSCRIPTION));
    child.emit('close', 0);
    await expect(previous).resolves.toMatchObject({ loggedIn: true });
    await expect(fresh).resolves.toEqual({ loggedIn: false });
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });
  it('worker 提前退出时保留上次状态，force 可以重新查询', async () => {
    h.spawn.mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
    await refreshClaudeCliLoginStatus();
    h.spawn.mockImplementationOnce(() => fakeChild('hang'));
    const pending = refreshClaudeCliLoginStatus({ force: true });
    await vi.waitFor(() => expect(h.workers).toHaveLength(2));
    h.workers[1]!.emit('exit', 1);
    await expect(pending).resolves.toMatchObject({ loggedIn: true });
    h.spawn.mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT, code: 1 }));
    await expect(refreshClaudeCliLoginStatus({ force: true })).resolves.toMatchObject({ loggedIn: false });
  });
  it('读失败后退避,期间不再反复拉起 CLI;force 绕过退避', async () => {
    h.spawn.mockImplementation(() => fakeChild({ error: new Error('ENOENT') }));
    await expect(refreshClaudeCliLoginStatus()).resolves.toEqual({ loggedIn: false });
    await expect(refreshClaudeCliLoginStatus()).resolves.toEqual({ loggedIn: false });
    expect(h.spawn).toHaveBeenCalledTimes(1);
    h.spawn.mockImplementation(() => fakeChild({ stdout: SUBSCRIPTION }));
    await expect(refreshClaudeCliLoginStatus({ force: true })).resolves.toMatchObject({ loggedIn: true });
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(argsOf(h.spawn.mock.calls[1])).toEqual(['auth', 'status', '--json']);
  });

  it('内置 CLI 尚未就绪不算失败:不进退避,就绪后下一次读取立即拉起', async () => {
    h.binary = null;
    await expect(refreshClaudeCliLoginStatus()).resolves.toEqual({ loggedIn: false });
    expect(h.spawn).not.toHaveBeenCalled();
    h.binary = '/opt/cindy/claude';
    h.spawn.mockImplementation(() => fakeChild({ stdout: SUBSCRIPTION }));
    await expect(readClaudeCliLoginStatus()).resolves.toMatchObject({ loggedIn: true });
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });

  it('staleWhileRevalidate:没有缓存时不等 CLI,后台读完再更新缓存', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.spawn.mockImplementation(() => {
      const child = fakeChild('hang');
      void gate.then(() => {
        child.stdout.emit('data', Buffer.from(SUBSCRIPTION));
        child.emit('close', 0);
      });
      return child;
    });
    await expect(readClaudeCliLoginStatus({ maxAgeMs: 30_000, staleWhileRevalidate: true })).resolves.toEqual({
      loggedIn: false,
    });
    expect(h.spawn).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(peekClaudeCliLoginStatus()).toMatchObject({ loggedIn: true }));
    await expect(readClaudeCliLoginStatus({ maxAgeMs: 30_000, staleWhileRevalidate: true })).resolves.toMatchObject({
      loggedIn: true,
    });
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });
});

describe('runClaudeCliLogin', () => {
  const realPlatform = process.platform;
  beforeEach(() => Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true }));
  afterEach(() => Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }));

  it('renews only the selected profile and checks its identity and new deadline', async () => {
    const loginExpiresAt = '2026-12-12T00:00:00.000Z';
    h.spawn
      .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }))
      .mockImplementationOnce(() => fakeChild({ code: 0 }))
      .mockImplementationOnce(() => fakeChild({ stdout: JSON.stringify({ ...JSON.parse(SUBSCRIPTION), loginExpiresAt }) }));
    await expect(runClaudeCliLogin(new AbortController().signal, '/profiles/second', {
      renew: true, expectedEmail: 'user@example.com',
    })).resolves.toMatchObject({ ok: true, status: { email: 'user@example.com', loginExpiresAt } });
    expect(argsOf(h.spawn.mock.calls[1])).toEqual(['auth', 'login', '--claudeai', '--email', 'user@example.com']);
    expect(h.spawn.mock.calls.map(call => call[2].env.CLAUDE_CONFIG_DIR)).toEqual([
      '/profiles/second', '/profiles/second', '/profiles/second',
    ]);
    expect(peekClaudeCliLoginStatus()).toBeNull();
  });
  it.each(['another@example.com', undefined])('rejects renewal when the resulting identity is not the selected account (%s)', async email => {
    h.spawn
      .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }))
      .mockImplementationOnce(() => fakeChild({ code: 0 }))
      .mockImplementationOnce(() => fakeChild({ stdout: JSON.stringify({ ...JSON.parse(SUBSCRIPTION), email }) }));
    await expect(runClaudeCliLogin(new AbortController().signal, '/profiles/second', {
      renew: true, expectedEmail: 'user@example.com',
    })).resolves.toEqual({ ok: false, reason: 'account_mismatch' });
  });
  it('does not call a cached default login proof of successful renewal after the status read fails', async () => {
    h.spawn
      .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }))
      .mockImplementationOnce(() => fakeChild({ code: 0 }))
      .mockImplementationOnce(() => fakeChild({ error: new Error('status unavailable') }));
    await expect(runClaudeCliLogin(new AbortController().signal, undefined, {
      renew: true, expectedEmail: 'user@example.com',
    })).resolves.toEqual({ ok: false, reason: 'local_unavailable' });
  });
  it('已登录直接返回,不拉起登录', async () => {
    h.spawn.mockImplementation(() => fakeChild({ stdout: SUBSCRIPTION }));
    await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toMatchObject({ ok: true });
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });

  it('CLI 用非订阅方式登录:返回 not_a_subscription,不替用户改 CLI 的登录', async () => {
    h.spawn.mockImplementation(() => fakeChild({ stdout: API_KEY_LOGIN }));
    await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toEqual({
      ok: false,
      reason: 'not_a_subscription',
    });
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(argsOf(h.spawn.mock.calls[0])).toEqual(['auth', 'status', '--json']);
  });

  it('拉起 `claude auth login --claudeai`,完成后以重读的登录态为结论(macOS / Linux 直接拉起)', async () => {
    h.spawn
      .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
      .mockImplementationOnce(() => fakeChild({ stdout: 'Login successful.', code: 0 }))
      .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
    await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toMatchObject({
      ok: true,
      status: { loggedIn: true },
    });
    expect(argsOf(h.spawn.mock.calls[1])).toEqual(['auth', 'login', '--claudeai']);
  });

  it('取消时结束登录子进程', async () => {
    const login = fakeChild('hang');
    h.spawn
      .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
      .mockImplementationOnce(() => login);
    const abort = new AbortController();
    const pending = runClaudeCliLogin(abort.signal);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
    abort.abort();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    expect(login.kill).toHaveBeenCalled();
  });

  describe('Windows 可见控制台登录', () => {
    const SUPERVISOR_EXE = /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i;
    const decodeSupervisor = (args: string[]) => Buffer.from(args[args.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le');
    const supervisorChild = (onEnd: (child: FakeChild) => void) => {
      const child = Object.assign(fakeChild('hang'), { stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
      child.stdin.end.mockImplementation(() => onEnd(child));
      return child;
    };
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      h.binary = 'C:\\Users\\a%OS%b!c\\AppData\\Roaming\\Cindy\\claude.exe';
    });

    it('经隐藏的 PowerShell 看护进程用 Start-Process 打开官方 CLI 的可见控制台,CLI 路径与实参只经环境变量传入', async () => {
      h.spawn
        .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
        .mockImplementationOnce(() => fakeChild({ code: 0 }))
        .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
      await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toMatchObject({ ok: true });
      expect(h.spawn.mock.calls[0]![0]).toBe(h.binary);
      const [file, args, options] = h.spawn.mock.calls[1]! as [string, string[], { env: Record<string, string> }];
      expect(file).toMatch(SUPERVISOR_EXE);
      expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      expect(args.join(' ')).not.toContain('%OS%');
      const script = decodeSupervisor(args);
      expect(script).toContain(`Start-Process -FilePath $env:${CLAUDE_LOGIN_CLI_ENV} -ArgumentList $env:${CLAUDE_LOGIN_ARGS_ENV} -WindowStyle Normal -PassThru`);
      expect(script).toContain('$p.Kill()');
      expect(script).toContain(`exit ${CLAUDE_LOGIN_CANCELLED_EXIT_CODE}`);
      expect(options).toMatchObject({ stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      expect(options.env).toMatchObject({ [CLAUDE_LOGIN_CLI_ENV]: h.binary, [CLAUDE_LOGIN_ARGS_ENV]: 'auth login --claudeai' });
      expect(options).not.toHaveProperty('windowsVerbatimArguments');
    });

    it('续签时的 --email 按 Windows 命令行规则加引号后只经环境变量传给 CLI,不经过 cmd', async () => {
      const email = 'a&calc|b^c"d%OS%@example.com';
      h.spawn
        .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
        .mockImplementationOnce(() => fakeChild({ code: 0 }))
        .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
      await runClaudeCliLogin(new AbortController().signal, undefined, { expectedEmail: email });
      const [file, args, options] = h.spawn.mock.calls[1]! as [string, string[], { env: Record<string, string> }];
      expect(file).not.toMatch(/cmd\.exe$/i);
      expect(args.join(' ')).not.toContain('example.com');
      expect(options.env[CLAUDE_LOGIN_ARGS_ENV]).toBe('auth login --claudeai --email "a&calc|b^c\\"d%OS%@example.com"');
    });

    it.each([
      ['claude.exe', 'claude.exe'],
      ['', '""'],
      ['x y', '"x y"'],
      ['a"b', '"a\\"b"'],
      ['a\\"b', '"a\\\\\\"b"'],
      ['x y\\', '"x y\\\\"'],
      ['C:\\a b\\', '"C:\\a b\\\\"'],
    ])('quoteWindowsCommandLineArg(%j) → %s', (arg, quoted) => {
      expect(quoteWindowsCommandLineArg(arg)).toBe(quoted);
    });

    it('取消时关闭看护进程的标准输入,由它按进程句柄结束 CLI;不直接结束看护进程,也不按 PID 拉起 taskkill', async () => {
      const login = supervisorChild((child) => setImmediate(() => child.emit('close', CLAUDE_LOGIN_CANCELLED_EXIT_CODE)));
      h.spawn
        .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
        .mockImplementationOnce(() => login);
      const abort = new AbortController();
      const pending = runClaudeCliLogin(abort.signal);
      await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
      abort.abort();
      await expect(pending).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
      expect(login.stdin.end).toHaveBeenCalledOnce();
      expect(login.kill).not.toHaveBeenCalled();
      expect(h.spawn).toHaveBeenCalledTimes(2);
    });

    it('看护进程 5 秒内没有退出时才结束看护进程本身', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const login = supervisorChild(() => {});
        h.spawn
          .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
          .mockImplementationOnce(() => login);
        const abort = new AbortController();
        const pending = runClaudeCliLogin(abort.signal);
        await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(2));
        abort.abort();
        expect(login.stdin.end).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(login.kill).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(login.kill).toHaveBeenCalledOnce();
        await expect(pending).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('云端执行时不开可见控制台:直接拉起 CLI 并保留管道,授权码才能经 stdin 回写', async () => {
      h.cloudExecution = { assertCurrent: () => {} };
      onTestFinished(() => { h.cloudExecution = undefined; });
      h.spawn
        .mockImplementationOnce(() => fakeChild({ stdout: LOGGED_OUT }))
        .mockImplementationOnce(() => fakeChild({ code: 0 }))
        .mockImplementationOnce(() => fakeChild({ stdout: SUBSCRIPTION }));
      await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toMatchObject({ ok: true });
      const [file, args, options] = h.spawn.mock.calls[1]!;
      expect(file).toBe(h.binary);
      expect(args).toEqual(['auth', 'login', '--claudeai']);
      expect(options).toMatchObject({ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    });
  });

  it('内置 CLI 不可用 → local_unavailable', async () => {
    h.binary = null;
    await expect(runClaudeCliLogin(new AbortController().signal)).resolves.toEqual({
      ok: false,
      reason: 'local_unavailable',
    });
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

type FakeSdkChild = FakeChild & {
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
};

function fakeSdkChild(reply: (requestId: string) => unknown, exitOnEof = true): FakeSdkChild {
  const child = fakeChild('hang') as FakeSdkChild;
  const stdin = new EventEmitter() as FakeSdkChild['stdin'];
  stdin.end = vi.fn(() => {
    if (exitOnEof) setImmediate(() => child.emit('close', 0));
  });
  stdin.write = vi.fn((line: string) => {
    const message = JSON.parse(line) as { request_id: string; request: { subtype: string } };
    if (message.request.subtype !== 'get_usage') return true;
    const response = reply(message.request_id);
    if (response !== null) {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(`{"type":"system","subtype":"init"}\n${JSON.stringify(response)}\n`));
      });
    }
    return true;
  });
  child.stdin = stdin;
  return child;
}

const RATE_LIMITS = { limits: [{ kind: 'session', percent: 5, resets_at: '2026-09-26T04:00:00Z' }] };

describe('readClaudeCliPlanUsage', () => {
  it('读取 get_usage 后立即返回额度并发送 EOF 让 CLI 收尾;隔离项目设置 / MCP / 会话记录', async () => {
    const child = fakeSdkChild((id) => ({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: { subscription_type: 'max', rate_limits_available: true, rate_limits: RATE_LIMITS },
      },
    }), false);
    h.spawn.mockReturnValue(child);
    await expect(readClaudeCliPlanUsage()).resolves.toEqual({ rateLimits: RATE_LIMITS, subscriptionType: 'max' });
    expect(child.stdin.end).toHaveBeenCalledOnce();
    child.emit('close', 0);
    const args = argsOf(h.spawn.mock.calls[0]!);
    expect(args).toEqual(expect.arrayContaining([
      '--input-format', 'stream-json', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user',
    ]));
    const request = JSON.parse(child.stdin.write.mock.calls[1]![0] as string);
    expect(request.request).toEqual({ subtype: 'get_usage', skip_behaviors: true });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('收到 EOF 后允许 CLI 用 >3s 完成退出与 OAuth 凭证落盘而不强杀', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const child = fakeSdkChild((id) => ({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
      }), false);
      h.spawn.mockReturnValue(child);
      await expect(readClaudeCliPlanUsage()).resolves.toEqual({ rateLimits: RATE_LIMITS });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('已返回额度后仍卡死的 CLI 先在 25s 宽限后发 SIGTERM，5s 后仍未退出才 SIGKILL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stubborn = fakeSdkChild((id) => ({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
      }), false);
      stubborn.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        if (signal === 'SIGKILL') setImmediate(() => stubborn.emit('close', null));
        return true;
      });
      h.spawn.mockReturnValueOnce(stubborn);
      await expect(readClaudeCliPlanUsage()).resolves.toEqual({ rateLimits: RATE_LIMITS });
      await vi.advanceTimersByTimeAsync(24_999);
      expect(stubborn.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stubborn.kill).toHaveBeenCalledTimes(1);
      expect(stubborn.kill).toHaveBeenLastCalledWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(stubborn.kill).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(stubborn.kill).toHaveBeenLastCalledWith('SIGKILL');
      await new Promise((resolve) => setImmediate(resolve));

      const polite = fakeSdkChild((id) => ({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
      }), false);
      h.spawn.mockReturnValueOnce(polite);
      await expect(readClaudeCliPlanUsage()).resolves.toEqual({ rateLimits: RATE_LIMITS });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(polite.kill).toHaveBeenCalledTimes(1);
      expect(polite.kill).toHaveBeenCalledWith('SIGTERM');
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(polite.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超时或控制请求报错时也先发 EOF 让 CLI 收尾，不立即强杀', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const slow = fakeSdkChild(() => null, false);
      h.spawn.mockReturnValueOnce(slow);
      const pending = readClaudeCliPlanUsage();
      const timedOut = expect(pending).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(20_000);
      await timedOut;
      expect(slow.stdin.end).toHaveBeenCalledOnce();
      expect(slow.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(slow.kill).not.toHaveBeenCalled();
      slow.emit('close', 0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(slow.kill).not.toHaveBeenCalled();

      const errored = fakeSdkChild((id) => ({
        type: 'control_response',
        response: { subtype: 'error', request_id: id, error: 'temporary upstream error' },
      }), false);
      h.spawn.mockReturnValueOnce(errored);
      await expect(readClaudeCliPlanUsage()).rejects.toThrow('temporary upstream error');
      expect(errored.stdin.end).toHaveBeenCalledOnce();
      expect(errored.kill).not.toHaveBeenCalled();
      errored.emit('close', 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同配置目录并发调用复用同一进程，收尾未结束时串行等待；不同目录互不阻塞', async () => {
    let releaseFirst!: () => void;
    const first = fakeSdkChild(() => null, false);
    first.stdin.write = vi.fn((line: string) => {
      const message = JSON.parse(line) as { request_id: string; request: { subtype: string } };
      if (message.request.subtype === 'get_usage') {
        releaseFirst = () => first.stdout.emit('data', Buffer.from(`${JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: message.request_id, response: { rate_limits: RATE_LIMITS } },
        })}\n`));
      }
      return true;
    });
    const second = fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
    }), false);
    const otherProfile = fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
    }), false);
    h.spawn
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(otherProfile)
      .mockReturnValueOnce(second);

    const callA = readClaudeCliPlanUsage();
    const callB = readClaudeCliPlanUsage(path.join(homedir(), '.claude'));
    const callOther = readClaudeCliPlanUsage('/profiles/other');
    await expect(callOther).resolves.toEqual({ rateLimits: RATE_LIMITS });
    expect(h.spawn).toHaveBeenCalledTimes(2);
    otherProfile.emit('close', 0);

    releaseFirst();
    await expect(Promise.all([callA, callB])).resolves.toEqual([
      { rateLimits: RATE_LIMITS },
      { rateLimits: RATE_LIMITS },
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(2);

    const callAfter = readClaudeCliPlanUsage();
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.spawn).toHaveBeenCalledTimes(2);

    first.emit('close', 0);
    await expect(callAfter).resolves.toEqual({ rateLimits: RATE_LIMITS });
    expect(h.spawn).toHaveBeenCalledTimes(3);
    second.emit('close', 0);
  });

  it('records the original probe start time for callers joining an in-flight plan usage read', async () => {
    vi.useFakeTimers();
    try {
      const startTime = 1_700_000_000_000;
      vi.setSystemTime(startTime);
      let releaseFirst!: () => void;
      const first = fakeSdkChild(() => null, false);
      first.stdin.write.mockImplementation((raw: string) => {
        const msg = JSON.parse(raw.trim());
        if (msg.request?.subtype === 'get_usage') {
          releaseFirst = () => {
            first.stdout.emit('data', Buffer.from(`${JSON.stringify({
              type: 'control_response',
              response: { subtype: 'success', request_id: msg.request_id, response: { rate_limits: RATE_LIMITS } },
            })}\n`));
          };
        }
      });
      h.spawn.mockReturnValueOnce(first);

      const firstCall = readClaudeCliPlanUsage();
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(startTime + 5_000);
      const joinedCall = readClaudeCliPlanUsage();
      vi.setSystemTime(startTime + 6_000);
      releaseFirst();

      const [firstResult, joinedResult] = await Promise.all([firstCall, joinedCall]);
      expect(claudeCliPlanUsageStartedAt(firstResult)).toBe(startTime);
      expect(claudeCliPlanUsageStartedAt(joinedResult)).toBe(startTime);
      first.emit('close', 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['默认账号', undefined],
    ['独立配置目录', '/profiles/p1'],
  ])('%s在额度查询未返回前换号，新账号等待旧进程退出且不复用旧账号额度', async (_label, configDir) => {
    const rateLimitsA = { limits: [{ kind: 'session', percent: 12, resets_at: '2026-09-26T04:00:00Z' }] };
    const rateLimitsB = { limits: [{ kind: 'session', percent: 87, resets_at: '2026-09-26T08:00:00Z' }] };
    h.spawn.mockReturnValueOnce(fakeChild({
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'a@example.com', subscriptionType: 'max' }),
    }));
    await refreshClaudeCliLoginStatus({ force: true, ...(configDir ? { configDir } : {}) });

    let releaseA!: () => void;
    const childA = fakeSdkChild(() => null, false);
    childA.stdin.write = vi.fn((line: string) => {
      const message = JSON.parse(line) as { request_id: string; request: { subtype: string } };
      if (message.request.subtype === 'get_usage') {
        releaseA = () => childA.stdout.emit('data', Buffer.from(`${JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: message.request_id, response: { rate_limits: rateLimitsA } },
        })}\n`));
      }
      return true;
    });
    const childB = fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits: rateLimitsB } },
    }), false);
    h.spawn.mockReturnValueOnce(childA);

    const readA = readClaudeCliPlanUsage(configDir);
    await vi.waitFor(() => expect(releaseA).toBeTypeOf('function'));

    h.spawn.mockReturnValueOnce(fakeChild({
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'b@example.com', subscriptionType: 'max' }),
    }));
    await refreshClaudeCliLoginStatus({ force: true, ...(configDir ? { configDir } : {}) });

    h.spawn.mockReturnValueOnce(childB);
    const spawnCountBeforeB = h.spawn.mock.calls.length;
    const readB1 = readClaudeCliPlanUsage(configDir);
    const readB2 = readClaudeCliPlanUsage(configDir ?? path.join(homedir(), '.claude'));

    releaseA();
    await expect(readA).resolves.toEqual({ rateLimits: rateLimitsA });
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.spawn).toHaveBeenCalledTimes(spawnCountBeforeB);

    childA.emit('close', 0);
    await expect(Promise.all([readB1, readB2])).resolves.toEqual([
      { rateLimits: rateLimitsB },
      { rateLimits: rateLimitsB },
    ]);
    expect(h.spawn).toHaveBeenCalledTimes(spawnCountBeforeB + 1);
    childB.emit('close', 0);
  });

  it('排队等待上一进程退出期间普通登录失效时，唤醒后拒绝且不拉起新进程', async () => {
    const first = fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits: RATE_LIMITS } },
    }), false);
    h.spawn.mockReturnValueOnce(first);
    await expect(readClaudeCliPlanUsage()).resolves.toEqual({ rateLimits: RATE_LIMITS });

    const queued = readClaudeCliPlanUsage();
    await new Promise((resolve) => setImmediate(resolve));

    publishClaudeCliLoginStatus({
      loggedIn: true,
      email: 'a@example.com',
      longLivedToken: 'settings',
      storedLogin: false,
    });
    const spawnCountBeforeClose = h.spawn.mock.calls.length;

    first.emit('close', 0);
    await expect(queued).rejects.toThrow('stored login unavailable');
    expect(h.spawn).toHaveBeenCalledTimes(spawnCountBeforeClose);
  });

  it('账号没有套餐余量 → null;控制请求报错 / CLI 提前退出 → 抛错', async () => {
    h.spawn.mockReturnValueOnce(fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits_available: false, rate_limits: null } },
    })));
    await expect(readClaudeCliPlanUsage()).resolves.toBeNull();

    h.spawn.mockReturnValueOnce(fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'error', request_id: id, error: 'get_usage is not supported in this context' },
    })));
    await expect(readClaudeCliPlanUsage()).rejects.toThrow('not supported');

    const exiting = fakeSdkChild(() => null);
    h.spawn.mockReturnValueOnce(exiting);
    const pending = readClaudeCliPlanUsage();
    setImmediate(() => exiting.emit('close', 1));
    await expect(pending).rejects.toThrow('exited');
  });

  it('内置 CLI 不可用时不拉起进程', async () => {
    h.binary = null;
    await expect(readClaudeCliPlanUsage()).rejects.toThrow('unavailable');
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

describe('默认账号用量刷新遇到只剩长期令牌的登录', () => {
  const LIVE: ClaudeSubscriptionUsageSnapshot = {
    fiveHour: { utilization: 40, resetsAt: 1 },
    sevenDay: { utilization: 10, resetsAt: 2 },
    scoped: [],
    source: 'oauth-endpoint',
    updatedAt: 0,
  };
  const STORED = { loggedIn: true, authMethod: 'oauth_token', longLivedToken: 'settings', storedLogin: true, email: 'a@example.com' } as const;
  const TOKEN_ONLY = { loggedIn: true, authMethod: 'oauth_token', longLivedToken: 'settings', storedLogin: false } as const;
  const usageChild = () => fakeSdkChild((id) => ({
    type: 'control_response',
    response: { subtype: 'success', request_id: id, response: { rate_limits_available: true, rate_limits: RATE_LIMITS } },
  }));

  function usageReader(options: Parameters<typeof createClaudeSubscriptionUsageReader>[1] = {
    throttleMs: 1_000_000, failureBackoffInitialMs: 10_000, failureBackoffMaxMs: 40_000,
  }) {
    const state = { now: 10_000_000, cached: null as ClaudeSubscriptionUsageSnapshot | null };
    const fetches = vi.fn(() => readClaudeCliPlanUsage());
    const deps = {
      readAccount: vi.fn(() => peekClaudeCliLoginStatus()?.email ?? ''),
      canFetchSnapshot: claudeCliPlanUsageReadable,
      readLoginRevision: peekClaudeCliLoginStatusRevision,
      fetchSnapshot: async () => ((await fetches()) ? LIVE : 'empty' as const),
      recordSnapshot: vi.fn(async (snapshot: ClaudeSubscriptionUsageSnapshot) => { state.cached = snapshot; }),
      clearSnapshot: vi.fn(async () => { state.cached = null; }),
      readCachedSnapshot: async () => state.cached,
      now: () => state.now,
      onRefreshError: vi.fn(),
    };
    const reader = createClaudeSubscriptionUsageReader(deps, options);
    return { state, fetches, deps, reader };
  }

  it('只剩长期令牌时每次刷新都不再发起注定失败的读取，面板继续显示已有用量；补回普通登录后立即恢复读取', async () => {
    const { state, fetches, deps, reader } = usageReader();
    publishClaudeCliLoginStatus(STORED);
    h.spawn.mockReturnValueOnce(usageChild());
    const shown = await reader.read({ fresh: true });
    expect(shown).toMatchObject(LIVE);
    expect(fetches).toHaveBeenCalledOnce();

    publishClaudeCliLoginStatus(TOKEN_ONLY);
    for (let i = 0; i < 5; i += 1) {
      state.now += 60_000;
      await expect(reader.read({ fresh: true })).resolves.toEqual(shown);
      reader.triggerRefresh({ activity: true });
      await reader.syncForCredentialChange();
    }
    expect(fetches).toHaveBeenCalledOnce();
    expect(deps.onRefreshError).not.toHaveBeenCalled();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledOnce();

    h.spawn.mockReturnValueOnce(usageChild());
    publishClaudeCliLoginStatus(STORED);
    state.now += 1;
    await expect(reader.read({ fresh: true })).resolves.toMatchObject(LIVE);
    expect(fetches).toHaveBeenCalledTimes(2);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(deps.onRefreshError).not.toHaveBeenCalled();
  });

  it('没有邮箱的普通登录经过只剩令牌再恢复后，按默认节奏照旧读到新用量', async () => {
    const NO_EMAIL = { loggedIn: true, authMethod: 'claude.ai' } as const;
    const { state, deps, reader } = usageReader({});
    h.spawn.mockImplementation(() => usageChild());
    publishClaudeCliLoginStatus(NO_EMAIL);
    await reader.read({ fresh: true });
    expect(deps.recordSnapshot).toHaveBeenCalledOnce();

    state.now += 20_000;
    publishClaudeCliLoginStatus(TOKEN_ONLY);
    await reader.syncForCredentialChange();
    reader.triggerRefresh({ manual: true });
    await new Promise((resolve) => setImmediate(resolve));

    state.now += 310_000;
    publishClaudeCliLoginStatus(NO_EMAIL);
    await reader.syncForCredentialChange();
    reader.triggerRefresh({ activity: false });
    await vi.waitFor(() => expect(deps.recordSnapshot).toHaveBeenCalledTimes(2));
    expect(deps.clearSnapshot).not.toHaveBeenCalled();
  });

  it('排队读取时普通登录掉线、读取器没看到就又恢复，这次失败不挡住恢复后的下一次读取', async () => {
    const { state, fetches, deps, reader } = usageReader({});
    publishClaudeCliLoginStatus(STORED);
    const first = fakeSdkChild((id) => ({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: { rate_limits_available: true, rate_limits: RATE_LIMITS } },
    }), false);
    h.spawn.mockReturnValueOnce(first);
    await reader.read({ fresh: true });
    expect(deps.recordSnapshot).toHaveBeenCalledOnce();

    state.now += 20_000;
    reader.triggerRefresh({ manual: true });
    await new Promise((resolve) => setImmediate(resolve));
    publishClaudeCliLoginStatus(TOKEN_ONLY);
    first.emit('close', 0);
    await vi.waitFor(() => expect(deps.onRefreshError).toHaveBeenCalledOnce());

    publishClaudeCliLoginStatus(STORED);
    h.spawn.mockReturnValueOnce(usageChild());
    state.now += 1;
    reader.triggerRefresh({ activity: false });
    await vi.waitFor(() => expect(deps.recordSnapshot).toHaveBeenCalledTimes(2));
    expect(fetches).toHaveBeenCalledTimes(3);
  });

  it('冷启动就只剩长期令牌时，重复的轮询不读账号绑定、不发起读取', async () => {
    publishClaudeCliLoginStatus(TOKEN_ONLY);
    const { state, fetches, deps, reader } = usageReader({});
    for (let i = 0; i < 10; i += 1) {
      reader.triggerRefresh({ activity: false });
      state.now += 1_000;
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.readAccount).not.toHaveBeenCalled();
    expect(fetches).not.toHaveBeenCalled();
    expect(deps.onRefreshError).not.toHaveBeenCalled();
  });
});

describe('parseClaudeCliPlanUsageLine', () => {
  it('忽略非本请求的行与无法解析的行', () => {
    expect(parseClaudeCliPlanUsageLine('not json')).toBeNull();
    expect(parseClaudeCliPlanUsageLine('{"type":"system"}')).toBeNull();
    expect(parseClaudeCliPlanUsageLine(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cindy-init', response: {} },
    }))).toBeNull();
  });

  it('只有 rate_limits_available=false 才算没有余量;缺 rate_limits 按形状变化报错', () => {
    const line = (response: unknown) => JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cindy-plan-usage', response },
    });
    expect(parseClaudeCliPlanUsageLine(line({ rate_limits_available: false }))).toEqual({ usage: null });
    expect(parseClaudeCliPlanUsageLine(line({ rate_limits_available: true }))?.error).toMatch('no rate_limits');
    expect(parseClaudeCliPlanUsageLine(line({}))?.error).toMatch('no rate_limits');
  });
});
