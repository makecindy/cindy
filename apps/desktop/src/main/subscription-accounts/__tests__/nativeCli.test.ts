import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  binary: '/fixture/codex' as string | null,
  spawn: vi.fn(),
  bridge: vi.fn<(resolve: unknown) => Promise<string>>(),
  resolveProxy: vi.fn(),
  proxyKeys: ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'],
  execFile: vi.fn(),
  catalog: vi.fn<() => Promise<string[]>>(),
  bundled: vi.fn(),
  error: false,
  errorMessage: 'fixture-secret-must-not-leak',
  usageReply: undefined as 'close' | { error?: { message: string }; result?: object } | undefined,
  hold: false,
  accountResult: undefined as unknown,
  oldAuthenticated: false,
  oldReason: 'oauth_expired',
  oldLogin: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean; reason?: string }>>(async () => ({ ok: true })),
  oldCancel: vi.fn(),
  unreadable: '',
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: (...args: Parameters<typeof actual.readFile>) => h.unreadable && String(args[0]).endsWith(h.unreadable)
    ? Promise.reject(Object.assign(new Error('fixture-secret-must-not-leak'), { code: 'EACCES' })) : actual.readFile(...args) };
});
vi.mock('../../maker-host/codex-custom-context-catalog.js', () => ({
  prepareCodexAccountReadCatalog: h.catalog, prepareCodexNativeIsolationCatalog: h.bundled,
}));
vi.mock('../../maker-host/cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: h.bridge }));
vi.mock('../../maker-host/outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: h.resolveProxy }));
vi.mock('node:child_process', () => ({ spawn: h.spawn, execFile: h.execFile }));
vi.mock('@cindy/maker-core', () => ({
  cleanProcessEnv: () => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => h.proxyKeys.includes(key) && value)),
    PATH: '/fixture/bin',
    OPENAI_API_KEY: 'fixture-key',
    CODEX_API_KEY: 'fixture-key',
    CODEX_HOME: '/wrong-profile',
  }),
}));
vi.mock('../../agent-binaries/index.js', () => ({ getReadyBinaryPath: () => h.binary }));
vi.mock('../../maker-host/codex-account-auth.desktop.js', () => ({
  codexAccountState: () => ({ authenticated: h.oldAuthenticated, errorReason: h.oldAuthenticated ? undefined : h.oldReason }),
  loginCodexAccount: h.oldLogin,
  cancelCodexAccountLogin: h.oldCancel,
}));
vi.mock('../../maker-host/claude-native-cli.desktop.js', () => ({
  refreshClaudeCliLoginStatus: vi.fn(),
  readClaudeCliPlanUsage: vi.fn(),
  runClaudeCliLogin: vi.fn(),
}));
import {
  codexAccountRpc,
  readNativeAccount,
  readNativeCodexAccountAndRateLimits,
  readNativeAccountUsage,
  loginNativeAccount,
  readNativeCodexTokens,
  readCodexWebTokens,
  readLegacyCodexProviderAccount,
  loginLegacyCodexProviderAccount,
} from '../nativeCli.js';
import { CodexAccountReadClosedError, CodexAccountReadRefusedError, isAccountServiceUnreachable } from '../accountServiceError.js';
import { readClaudeCliPlanUsage, refreshClaudeCliLoginStatus, runClaudeCliLogin } from '../../maker-host/claude-native-cli.desktop.js';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { getUserDataDir } from '../../userDataPath.js';
import { subscriptionUsageView } from '../usageView.js';

it('retains an extra-usage-only reading without publishing a synthetic time window', async () => {
  vi.mocked(readClaudeCliPlanUsage).mockResolvedValueOnce({
    rateLimits: { extra_usage: { is_enabled: true, used_credits: 0 } },
  });
  const { claudeUsage } = await readNativeAccountUsage('anthropic', '/fixture/enterprise');
  expect(claudeUsage).toMatchObject({
    extraUsage: { isEnabled: true, usedCredits: 0, monthlyLimit: null, utilization: null },
    fiveHour: null, sevenDay: null, scoped: [], updatedAt: expect.any(Number),
  });
  expect(subscriptionUsageView({
    provider: 'anthropic', providerId: 'anthropic', accountId: 'fixture',
    authenticated: true, usage: { claude: claudeUsage ?? undefined },
  }, Date.now())).toMatchObject({ windows: [], updatedAt: null, usageStatus: 'unavailable' });
});

it.each([
  { is_enabled: false, used_credits: 0 },
  { is_enabled: true, monthly_limit: 10 },
  { is_enabled: true, used_credits: false, utilization: [] },
])('ignores disabled or missing standalone readings (%j)', async extra_usage => {
  vi.mocked(readClaudeCliPlanUsage).mockResolvedValueOnce({ rateLimits: { extra_usage } });
  await expect(readNativeAccountUsage('anthropic', '/fixture/enterprise')).resolves.toEqual({ claudeUsage: null });
});

let nextChildPid = 1000;

function createChild(pid: number | undefined = ++nextChildPid) {
  return Object.assign(new EventEmitter(), {
    pid: pid as number | undefined,
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() }),
    stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
    stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(),
    unref: vi.fn(),
  });
}

const children: ReturnType<typeof createChild>[] = [];

function expectSuccessfulProbeCleanup(child: ReturnType<typeof createChild>) {
  expect(child.stdin.end).toHaveBeenCalledTimes(process.platform === 'win32' ? 1 : 0);
  expect(child.kill).toHaveBeenCalledTimes(process.platform === 'win32' ? 0 : 1);
  if (process.platform === 'win32' && child.pid !== undefined) {
    expect(
      h.execFile.mock.calls.filter(([file, args]) => file === 'taskkill' && Array.isArray(args) && args[1] === String(child.pid)),
    ).toHaveLength(0);
  }
}

function expectImmediateCleanup(child: ReturnType<typeof createChild>) {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const calls = h.execFile.mock.calls.filter(
      ([file, args]) => file === 'taskkill' && Array.isArray(args) && args[1] === String(child.pid),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      'taskkill',
      ['/PID', String(child.pid), '/T', '/F'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function),
    ]);
    expect(child.kill).not.toHaveBeenCalled();
  } else {
    expect(child.kill).toHaveBeenCalledTimes(1);
  }
}

it('does not dispatch a reset after its credential guard expires during startup', async () => {
  await expect(codexAccountRpc('/second', 'account/rateLimitResetCredit/consume',
    { idempotencyKey: 'key' }, () => false)).rejects.toThrow('changed before dispatch');
  const methods = children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method);
  expect(methods).toEqual(['initialize', 'initialized']);
});

it('preserves synchronous guarded dispatch before the next microtask', async () => {
  let methodsAtNextMicrotask: string[] = [];
  await codexAccountRpc('/second', 'account/rateLimitResetCredit/consume', { idempotencyKey: 'key' }, () => {
    queueMicrotask(() => {
      methodsAtNextMicrotask = children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method);
    });
    return true;
  });
  expect(methodsAtNextMicrotask).toEqual(['initialize', 'initialized', 'account/rateLimitResetCredit/consume']);
});

it.each([true, false])('waits for an asynchronous dispatch proof (allowed: %s)', async (allowed) => {
  let decide!: (allowed: boolean) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const proof = new Promise<boolean>(resolve => { decide = resolve; });
  const pending = codexAccountRpc('/second', 'account/rateLimitResetCredit/consume',
    { idempotencyKey: 'key' }, () => { entered(); return proof; });
  const observed = allowed ? expect(pending).resolves.toBeDefined()
    : expect(pending).rejects.toThrow('changed before dispatch');
  await started;
  try {
    expect(children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method))
      .toEqual(['initialize', 'initialized']);
  } finally {
    decide(allowed);
    await observed;
  }
  expect(children[0].stdin.write.mock.calls.some(([line]) =>
    JSON.parse(line).method === 'account/rateLimitResetCredit/consume')).toBe(allowed);
});

it('does not dispatch after the connection closes while an asynchronous proof is pending', async () => {
  let decide!: (allowed: boolean) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const proof = new Promise<boolean>(resolve => { decide = resolve; });
  const pending = expect(codexAccountRpc('/second', 'account/rateLimitResetCredit/consume',
    { idempotencyKey: 'key' }, () => { entered(); return proof; })).rejects.toThrow('codex_cli_exited');
  await started;
  children[0].emit('close', null);
  await pending;
  decide(true);
  await Promise.resolve();
  expect(children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method))
    .toEqual(['initialize', 'initialized']);
});

it('rejects a failed asynchronous proof without sending or exposing its error details', async () => {
  await expect(codexAccountRpc('/second', 'account/rateLimitResetCredit/consume',
    { idempotencyKey: 'key' }, async () => { throw new Error('fixture-secret-must-not-leak'); }))
    .rejects.toThrow('Codex account changed before dispatch');
  expect(children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method))
    .toEqual(['initialize', 'initialized']);
});

const accountArgs = ['app-server', '--disable', 'plugins', '--disable', 'remote_plugin'];
const localCatalogArgs = ['-c', 'model_catalog_json="/fixture/shared catalog.json"'];
const bridgeUrl = 'http://127.0.0.1:5555';
const bridgeEnv = {
  HTTPS_PROXY: bridgeUrl, https_proxy: bridgeUrl, CINDY_CLI_PROXY_BRIDGE_URL: bridgeUrl,
  NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
};

const usageNotSent = 'failed to fetch codex rate limits: error sending request for url (https://chatgpt.com/backend-api/wham/usage)';
const usageRefused = (status: string) =>
  `failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: ${status}; content-type=text/html; body=network connect timeout error sending request`;

beforeEach(() => {
  for (const key of h.proxyKeys) vi.stubEnv(key, undefined);
  vi.stubEnv('BROWSER', undefined);
  h.bridge.mockReset().mockResolvedValue(bridgeUrl);
  h.resolveProxy.mockReset().mockResolvedValue('http://system-proxy.test:8080');
  h.bundled.mockReset();
  h.catalog.mockReset().mockResolvedValue(localCatalogArgs);
  h.binary = '/fixture/codex';
  h.error = false;
  h.errorMessage = 'fixture-secret-must-not-leak';
  h.usageReply = undefined;
  h.hold = false;
  h.accountResult = undefined;
  h.oldAuthenticated = false;
  h.oldReason = 'oauth_expired';
  h.oldLogin.mockReset().mockResolvedValue({ ok: true });
  h.oldCancel.mockReset();
  children.length = 0;
  nextChildPid = 1000;
  h.execFile.mockReset().mockImplementation((file: string, args: string[], _options: unknown, cb?: (error: Error | null, stdout: string, stderr: string) => void) => {
    if (file !== 'taskkill') throw new Error(`unexpected execFile in test: ${file}`);
    const targetPid = Number(args[1]);
    const target = children.find(child => child.pid === targetPid);
    if (target && target.exitCode === null && target.signalCode === null) {
      target.exitCode = 1;
      target.emit('exit', 1, null);
      target.emit('close', 1, null);
    }
    cb?.(null, '', '');
    return { unref: vi.fn() };
  });
  h.spawn.mockReset().mockImplementation((_binary, args, options) => {
    const child = createChild();
    child.stdin.end.mockImplementation(() => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    child.kill.mockImplementation(() => {
      child.signalCode = 'SIGTERM';
      child.emit('close', null, 'SIGTERM');
    });
    child.stdin.write.mockImplementation((line: string) => {
      const request = JSON.parse(line);
      if (!request.id || h.hold) return;
      if (request.method === 'account/rateLimits/read' && h.usageReply) {
        if (h.usageReply === 'close') queueMicrotask(() => child.emit('close', 1, null));
        else child.stdout.emit('data', Buffer.from(JSON.stringify({ id: request.id, ...h.usageReply }) + '\n'));
        return;
      }
      queueMicrotask(() =>
        child.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify(
              request.id === 1
                ? { id: 1, result: {} }
                : h.error
                  ? { id: request.id, error: { message: h.errorMessage } }
                  : {
                      id: request.id,
                      result: h.accountResult ?? {
                        account: {
                          type: 'chatgpt',
                          email: options.env.CODEX_HOME + '@example.test',
                          planType: 'plus',
                        },
                      },
                    },
            ) + '\n',
          ),
        ),
      );
    });
    children.push(child);
    if (args[0] === 'login' && !h.hold) queueMicrotask(() => child.emit('close', 0));
    return child;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Windows Codex account probe cleanup', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    vi.useFakeTimers();
  });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); });

  function configureProbe(configure: (child: ReturnType<typeof createChild>) => void) {
    const spawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementationOnce((...args) => {
      const child = spawn(...args);
      configure(child);
      return child;
    });
  }

  it('returns quota immediately and cancels the fallback on exit before the pipes close', async () => {
    h.accountResult = { rateLimits: { planType: 'plus' } };
    configureProbe(child => child.stdin.end.mockReset());
    await expect(readNativeAccountUsage('openai', '/fixture/second')).resolves.toMatchObject({ codexPlan: 'plus' });
    const child = children[0];
    expectSuccessfulProbeCleanup(child);
    child.stdin.emit('error', new Error('EPIPE'));
    child.stdout.emit('error', new Error('ECONNRESET'));
    child.stderr.emit('error', new Error('ECONNRESET'));
    child.emit('error', new Error('late process error'));
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(15_000);
    child.emit('close', 0, null);
    expect(child.kill).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stall', 'throw', 'pipe error'])('bounds cleanup after EOF without retrying a successful read (%s)', async mode => {
    configureProbe(child => child.stdin.end.mockImplementation(() => {
      if (mode === 'throw') throw new Error('EPIPE');
      if (mode === 'pipe error') child.stdin.emit('error', new Error('EPIPE'));
    }));
    await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
    const child = children[0];
    await vi.advanceTimersByTimeAsync(1_499);
    expectSuccessfulProbeCleanup(child);
    await vi.advanceTimersByTimeAsync(1);
    expectImmediateCleanup(child);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.execFile).toHaveBeenCalledOnce();
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(child.unref).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses graceful EOF exit for successful model/list probes on Windows', async () => {
    h.accountResult = { data: [{ id: 'fixture-model' }], nextCursor: null };
    configureProbe(child => child.stdin.end.mockReset());
    await expect(codexAccountRpc('/fixture/second', 'model/list', {})).resolves.toEqual(h.accountResult);
    const child = children[0];
    expectSuccessfulProbeCleanup(child);
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.execFile).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not signal an exited process whose last response was still buffered', async () => {
    configureProbe(child => { child.exitCode = 0; });
    await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
    expect(children[0].stdin.end).not.toHaveBeenCalled();
    expect(h.execFile).not.toHaveBeenCalled();
    expect(children[0].kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to direct kill when Windows taskkill fails and never signals after release', async () => {
    const warn = vi.spyOn(desktopMakerLogger, 'warn').mockImplementation(() => {});
    try {
      h.execFile.mockImplementationOnce((_file: string, _args: string[], _options: unknown, cb?: (error: Error | null) => void) => {
        cb?.(new Error('taskkill unavailable'));
        return { unref: vi.fn() };
      });
      configureProbe(child => {
        child.stdin.end.mockReset();
        child.kill.mockImplementation(() => { throw new Error('fixture-private'); });
      });
      await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
      const child = children[0];
      await vi.advanceTimersByTimeAsync(1_999);
      expect(h.execFile).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledOnce();
      expect(child.unref).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) expect(pipe.destroy).toHaveBeenCalledOnce();
      expect(child.unref).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith('Codex account probe exit was not confirmed after termination');
      child.emit('close', null);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores late taskkill errors once an unconfirmed probe has been released', async () => {
    const warn = vi.spyOn(desktopMakerLogger, 'warn').mockImplementation(() => {});
    let finishTaskkill!: (error: Error | null) => void;
    try {
      h.execFile.mockImplementationOnce((_file: string, _args: string[], _options: unknown, cb?: (error: Error | null) => void) => {
        finishTaskkill = cb!;
        return { unref: vi.fn() };
      });
      configureProbe(child => child.stdin.end.mockReset());
      await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
      const child = children[0];
      await vi.advanceTimersByTimeAsync(2_000);
      expect(child.unref).toHaveBeenCalledOnce();
      finishTaskkill(new Error('taskkill timed out'));
      expect(child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps immediate tree cleanup for failed probes, refresh, and reset RPCs on Windows', async () => {
    h.error = true;
    await expect(readNativeAccountUsage('openai', '/fixture/second')).rejects.toThrow('codex_rpc_error');
    h.error = false;
    await codexAccountRpc('/fixture/second', 'account/read', { refreshToken: true });
    await codexAccountRpc('/fixture/second', 'account/rateLimitResetCredit/consume', {});
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.stdin.end).not.toHaveBeenCalled();
      expectImmediateCleanup(child);
    }
  });

  it('falls back to child.kill on Windows when pid is unavailable and skips already-exited children', async () => {
    configureProbe(child => { child.pid = undefined; });
    await codexAccountRpc('/fixture/second', 'account/read', { refreshToken: true });
    expect(h.execFile).not.toHaveBeenCalled();
    expect(children[0].kill).toHaveBeenCalledOnce();

    configureProbe(child => { child.exitCode = 1; });
    await codexAccountRpc('/fixture/second', 'account/read', { refreshToken: true });
    expect(h.execFile).not.toHaveBeenCalled();
    expect(children[1].kill).not.toHaveBeenCalled();
  });

  it('uses child.kill without spawning taskkill on non-Windows platforms', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    await codexAccountRpc('/fixture/second', 'model/list', {});
    expect(h.execFile).not.toHaveBeenCalled();
    expect(children[0].stdin.end).not.toHaveBeenCalled();
    expect(children[0].kill).toHaveBeenCalledOnce();
  });
});
describe('Claude profile renewal', () => {
  it('reads the selected profile expiry and forwards a verified renewal request', async () => {
    vi.mocked(refreshClaudeCliLoginStatus).mockResolvedValueOnce({ loggedIn: true,
      email: 'second@example.test', loginExpiresAt: '2030-01-05T00:00:00.000Z',
      subscriptionType: 'pro', planTier: 'pro', planDisplayName: 'Ultra' });
    expect(await readNativeAccount('anthropic', '/fixture/claude-second', { force: true })).toMatchObject({
      authenticated: true, identity: 'second@example.test', loginExpiresAt: '2030-01-05T00:00:00.000Z',
      plan: 'pro', planTier: 'pro', planDisplayName: 'Ultra',
    });
    expect(refreshClaudeCliLoginStatus).toHaveBeenLastCalledWith({ configDir: '/fixture/claude-second', force: true, requireFresh: true });
    const signal = new AbortController().signal;
    vi.mocked(runClaudeCliLogin).mockResolvedValueOnce({ ok: true, status: { loggedIn: true, email: 'second@example.test' } });
    await loginNativeAccount('anthropic', '/fixture/claude-second', signal, { renew: true, expectedEmail: 'second@example.test' });
    expect(runClaudeCliLogin).toHaveBeenLastCalledWith(signal, '/fixture/claude-second', { renew: true, expectedEmail: 'second@example.test' });
    vi.mocked(runClaudeCliLogin).mockResolvedValueOnce({ ok: false, reason: 'account_mismatch' });
    await expect(loginNativeAccount('anthropic', '/fixture/claude-second', signal, { renew: true, expectedEmail: 'second@example.test' }))
      .rejects.toThrow('account_mismatch');
  });
});
describe('official Codex profiles', () => {
  it('routes identity, quota and model reads through the desktop per-target bridge only in the child', async () => {
    vi.stubEnv('no_proxy', 'internal.test,localhost');
    await readNativeAccount('openai', '/fixture/second');
    await readNativeAccountUsage('openai', '/fixture/second');
    await codexAccountRpc('/fixture/second', 'model/list', {});
    expect(h.bridge).toHaveBeenCalledWith(h.resolveProxy);
    const exclusions = 'internal.test,localhost,127.0.0.1,::1';
    expect(h.spawn.mock.calls.map(([, , options]) => options.env)).toEqual(Array(3).fill({
      PATH: '/fixture/bin', CODEX_HOME: '/fixture/second', ...bridgeEnv,
      NO_PROXY: exclusions, no_proxy: exclusions,
    }));
    expect(process.env.HTTPS_PROXY).toBeUndefined();
    expect(process.env.no_proxy).toBe('internal.test,localhost');
  });

  it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'http_proxy'])('keeps explicit %s and its bypass list', async key => {
    vi.stubEnv(key, 'http://127.0.0.1:8080');
    vi.stubEnv('NO_PROXY', 'chatgpt.com');
    await readNativeAccount('openai', '/fixture/second');
    expect(h.bridge).not.toHaveBeenCalled();
    expect(h.spawn.mock.calls[0][2].env).toMatchObject({ [key]: 'http://127.0.0.1:8080', NO_PROXY: 'chatgpt.com' });
    expect(h.spawn.mock.calls[0][2].env.CINDY_CLI_PROXY_BRIDGE_URL).toBeUndefined();
  });

  it('routes browser login through the bridge but keeps token refresh and credit consumption outside it', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    await loginNativeAccount('openai', '/fixture/second', new AbortController().signal).finally(() => platform.mockRestore());
    await codexAccountRpc('/fixture/second', 'account/read', { refreshToken: true });
    await codexAccountRpc('/fixture/second', 'account/rateLimitResetCredit/consume', {});
    const profile = { PATH: '/fixture/bin', CODEX_HOME: '/fixture/second' };
    expect(h.spawn.mock.calls.map(([, , options]) => options.env)).toEqual([
      { ...profile, ...bridgeEnv }, { ...profile, ...bridgeEnv }, profile, profile,
    ]);
    expect(h.bridge).toHaveBeenCalledTimes(2);
  });

  describe('browser login proxy', () => {
    let platform: { mockReturnValue(value: NodeJS.Platform): unknown; mockRestore(): void };
    beforeEach(() => { platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin'); });
    afterEach(() => { platform.mockRestore(); });
    const profile = { PATH: '/fixture/bin', CODEX_HOME: '/fixture/second' };
    const signIn = (directory = '/fixture/second', signal = new AbortController().signal) =>
      loginNativeAccount('openai', directory, signal);
    const loginEnvs = () => h.spawn.mock.calls.filter(([, args]) => args[0] === 'login').map(([, , options]) => options.env);

    it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'http_proxy'])('keeps explicit %s', async key => {
      vi.stubEnv(key, 'http://127.0.0.1:8080');
      await signIn();
      expect(h.bridge).not.toHaveBeenCalled();
      expect(loginEnvs()).toEqual([{ ...profile, [key]: 'http://127.0.0.1:8080' }]);
    });

    it.each(['ALL_PROXY=socks5://127.0.0.1:1080', 'export https_proxy = http://127.0.0.1:8080', 'BROWSER=/fixture/browser', '# HTTPS_PROXY=http://127.0.0.1:8080'])(
      'respects the account folder .env: %s', async line => {
        const directory = await mkdtemp(path.join(tmpdir(), 'cindy-codex-login-proxy-'));
        try {
          await writeFile(path.join(directory, '.env'), `SSL_CERT_FILE=/fixture/ca.pem\n${line}\n`);
          await signIn(directory);
          expect(loginEnvs()).toEqual([{ ...profile, CODEX_HOME: directory, ...(line.startsWith('#') ? bridgeEnv : {}) }]);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });

    it('signs in directly without starting the bridge when no system proxy is usable', async () => {
      h.resolveProxy.mockResolvedValueOnce(null);
      await signIn();
      expect(loginEnvs()).toEqual([profile]);
      expect(h.bridge).toHaveBeenCalledTimes(1);
    });

    it('starts the Linux browser without the bridge variables', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'cindy-codex-login-browser-'));
      try {
        await writeFile(path.join(directory, 'xdg-open'), '', { mode: 0o755 });
        vi.stubEnv('PATH', directory);
        platform.mockReturnValue('linux');
        await signIn();
        expect(loginEnvs()).toEqual([{ ...profile, ...bridgeEnv, BROWSER: expect.stringMatching(/^env -u HTTPS_PROXY .* xdg-open$/) }]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('signs in directly when the bridge cannot start', async () => {
      h.bridge.mockRejectedValueOnce(new Error('bridge down'));
      await expect(signIn()).resolves.toBeUndefined();
      expect(loginEnvs()).toEqual([profile]);
    });

    it('signs in directly after a short wait when the bridge never answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      h.bridge.mockReturnValueOnce(new Promise(() => {}));
      const pending = signIn();
      await vi.waitUntil(() => h.bridge.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toBeUndefined();
      expect(loginEnvs()).toEqual([profile]);
    });

    it.each(['answers', 'never answers'])('never starts Codex when cancelled while the bridge %s', async ending => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let ready!: (url: string) => void;
      h.bridge.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
      const abort = new AbortController();
      const cancelled = expect(signIn('/fixture/second', abort.signal)).rejects.toThrow('login_cancelled');
      await vi.waitUntil(() => h.bridge.mock.calls.length === 1);
      abort.abort();
      if (ending === 'answers') ready(bridgeUrl);
      else await vi.advanceTimersByTimeAsync(3_000);
      await cancelled;
      expect(h.spawn).not.toHaveBeenCalled();
    });
  });

  it('reports an unavailable bridge without dispatching directly and recovers on the next read', async () => {
    h.bridge.mockRejectedValueOnce(new Error('fixture-secret-must-not-leak'));
    const failure = await readNativeAccount('openai', '/fixture/second').catch((error: unknown) => error);
    expect(isAccountServiceUnreachable(failure)).toBe(true);
    expect(failure).toMatchObject({ message: 'Codex account request failed' });
    expect(h.spawn).not.toHaveBeenCalled();
    await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
    expect(h.spawn.mock.calls[0][2].env.HTTPS_PROXY).toBe(bridgeUrl);
  });

  it.each([false, true])('uses one bounded probe and rejects a replaced credential (%s)', async replace => {
    const profile = await mkdtemp(path.join(tmpdir(), 'codex-reset-profile-'));
    const authFile = path.join(profile, 'auth.json');
    try {
      await writeFile(authFile, JSON.stringify({
        tokens: { access_token: 'invalid-fixture', account_id: 'fixture-account' },
      }));
      let checks = 0;
      const read = readNativeCodexAccountAndRateLimits(profile, async () => {
        if (++checks !== 3 || !replace) return;
        const next = path.join(profile, 'auth-next.json');
        await writeFile(next, JSON.stringify({
          tokens: { access_token: 'invalid-replacement', account_id: 'other-account' },
        }));
        await rename(next, authFile);
      });
      if (replace) await expect(read).rejects.toThrow('changed before dispatch');
      else await expect(read).resolves.toMatchObject({
        identity: { email: profile + '@example.test', accountId: 'fixture-account' },
      });
      expect(h.spawn.mock.calls[0][1]).toEqual([...accountArgs, ...localCatalogArgs]);
      expect(children).toHaveLength(1);
      const requests = children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line).method);
      expect(requests).toEqual(replace
        ? ['initialize', 'initialized', 'account/read']
        : ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
      if (replace) expectImmediateCleanup(children[0]);
      else expectSuccessfulProbeCleanup(children[0]);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it('skips plugin catalogs for an identity-only probe of the selected Codex profile', async () => {
    await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({
      authenticated: true, identity: '/fixture/second@example.test', plan: 'plus', planType: 'plus',
    });
    expect(h.spawn).toHaveBeenCalledExactlyOnceWith(
      h.binary, [...accountArgs, ...localCatalogArgs],
      expect.objectContaining({ env: { PATH: '/fixture/bin', CODEX_HOME: '/fixture/second', ...bridgeEnv } }),
    );
    expect(children[0].stdin.write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({ id: 1, method: 'initialize' }),
      { method: 'initialized', params: {} },
      { id: 2, method: 'account/read', params: { refreshToken: false } },
    ]);
    expectSuccessfulProbeCleanup(children[0]);
  });

  it('uses the app directory for the account catalog and recovers when preparation failed', async () => {
    const warn = vi.spyOn(desktopMakerLogger, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(desktopMakerLogger, 'info').mockImplementation(() => {});
    try {
      const unavailable = new Error('private catalog path must not escape');
      h.catalog.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
      for (let i = 0; i < 3; i++) {
        await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({ authenticated: true });
      }
      expect(h.catalog).toHaveBeenCalledTimes(3);
      expect(h.catalog).toHaveBeenCalledWith(getUserDataDir());
      expect(h.spawn.mock.calls.map(([, args]) => args)).toEqual([accountArgs, accountArgs, [...accountArgs, ...localCatalogArgs]]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toContain(unavailable.message);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('disables plugins without pinning a catalog while refreshing credentials', async () => {
    await codexAccountRpc('/fixture/second', 'account/read', { refreshToken: true });
    expect(h.catalog).not.toHaveBeenCalled();
    expect(h.spawn.mock.calls[0][1]).toEqual(accountArgs);
  });

  it('disables plugins without pinning a catalog when account/read omits the refresh policy', async () => {
    await codexAccountRpc('/fixture/second', 'account/read', {});
    expect(h.catalog).not.toHaveBeenCalled();
    expect(h.spawn.mock.calls[0][1]).toEqual(accountArgs);
  });

  it('disables plugins without pinning a catalog for model/list and retries with plugins disabled', async () => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    let spawns = 0;
    h.accountResult = { data: [{ id: 'fixture-model' }], nextCursor: null };
    h.spawn.mockImplementation((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      if (++spawns === 1) {
        child.stdin.write.mockImplementationOnce(() => {
          queueMicrotask(() => child.emit('close', 1, null));
        });
      }
      return child;
    });
    const pending = codexAccountRpc('/fixture/second', 'model/list', {});
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toEqual(h.accountResult);
    expect(h.catalog).not.toHaveBeenCalled();
    expect(h.spawn.mock.calls.map(([, args]) => args)).toEqual([accountArgs, accountArgs]);
    expectImmediateCleanup(children[0]);
    expectSuccessfulProbeCleanup(children[1]);
  });

  it('disables plugins without pinning a catalog for rate-limit reset credit consume RPCs', async () => {
    await codexAccountRpc('/fixture/second', 'account/rateLimitResetCredit/consume', { idempotencyKey: 'key' });
    expect(h.catalog).not.toHaveBeenCalled();
    expect(h.spawn.mock.calls[0][1]).toEqual(accountArgs);
  });

  it('preserves the selected profile plan alongside its sanitized Codex quota', async () => {
    h.accountResult = { rateLimits: { planType: 'pro', primary: {
      usedPercent: 20, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 3600,
    } } };
    expect(await readNativeAccountUsage('openai', '/fixture/legacy')).toMatchObject({
      codexPlan: 'pro', codexUsage: { appServerBuckets: { __default__: { primary: { usedPercent: 20 } } } },
    });
    expect(h.spawn.mock.calls[0][1]).toEqual([...accountArgs, ...localCatalogArgs]);
    expect(h.spawn.mock.calls[0][2].env.CODEX_HOME).toBe('/fixture/legacy');
  });

  it('keeps only the expiry times of available expiring Codex reset cards', async () => {
    const card = (id: string, status: string, expiresAt: number | null) => ({
      id, resetType: 'codexRateLimits', status, grantedAt: 1_795_000_000, expiresAt, title: null, description: null,
    });
    h.accountResult = {
      rateLimits: { planType: 'pro', primary: { usedPercent: 54, windowDurationMins: 10080, resetsAt: Date.now() / 1000 + 86400 } },
      rateLimitResetCredits: { availableCount: 3, credits: [
        card('card-late', 'available', 1_798_276_455),
        card('card-redeemed', 'redeemed', 1_797_000_000),
        card('card-soon', 'available', 1_797_121_320),
        card('card-forever', 'available', null),
      ] },
    };
    const usage = await readNativeAccountUsage('openai', '/fixture/second');
    expect(usage).toMatchObject({ codexResetCreditExpiries: [1_797_121_320_000, 1_798_276_455_000] });
    expect(JSON.stringify(usage)).not.toContain('card-');
  });

  it('honors the old connection revocation before reading its native account', async () => {
    expect(await readLegacyCodexProviderAccount('openai-old', '/fixture/imported')).toMatchObject({ authenticated: false, errorReason: 'oauth_expired' });
    expect(h.spawn).not.toHaveBeenCalled();
    h.oldAuthenticated = true;
    expect(await readLegacyCodexProviderAccount('openai-old', '/fixture/imported')).toMatchObject({ authenticated: true, plan: 'plus' });
    expect(h.spawn.mock.calls[0][2].env.CODEX_HOME).toBe('/fixture/imported');
  });

  it('reports a connection missing from the catalog as a failed read, not a signed-out account', async () => {
    h.oldReason = 'provider_unavailable';
    await expect(readLegacyCodexProviderAccount('openai-old', '/fixture/imported')).rejects.toThrow('not loaded');
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('uses the original login cancellation path for an imported connection', async () => {
    const controller = new AbortController();
    h.oldLogin.mockImplementation(async (_id, isCurrent) => {
      controller.abort();
      expect((isCurrent as () => boolean)()).toBe(false);
      return { ok: true };
    });
    await expect(loginLegacyCodexProviderAccount('openai-old', controller.signal)).rejects.toThrow('login_cancelled');
    expect(h.oldCancel).toHaveBeenCalledWith('openai-old');
  });
  it.each([
    { account: null, requiresOpenaiAuth: false, reason: 'codex_provider_managed_auth' },
    { account: null, requiresOpenaiAuth: true, reason: undefined },
    { account: null, requiresOpenaiAuth: undefined, reason: undefined },
    { account: { type: 'chatgpt' }, requiresOpenaiAuth: false, reason: undefined },
  ])('classifies account=$account with requiresOpenaiAuth=$requiresOpenaiAuth', async ({ account, requiresOpenaiAuth, reason }) => {
    h.accountResult = { account, requiresOpenaiAuth };
    const result = await readNativeAccount('openai', '/fixture/custom-provider');
    expect(result.authenticated).toBe(account?.type === 'chatgpt');
    expect(result.errorReason).toBe(reason);
  });

  it('keeps the provider diagnosis if configuration changes while browser login is open', async () => {
    h.accountResult = { account: null, requiresOpenaiAuth: false };
    await expect(loginNativeAccount('openai', '/fixture/second', new AbortController().signal))
      .rejects.toThrow('codex_provider_managed_auth');
  });

  it('distinguishes an unavailable component from an unconfirmed ChatGPT login', async () => {
    const login = () => loginNativeAccount('openai', '/fixture/second', new AbortController().signal);
    h.binary = null;
    await expect(login()).rejects.toThrow('codex_binary_missing');
    expect(h.spawn).not.toHaveBeenCalled();
    h.binary = '/fixture/codex';
    h.accountResult = { account: null, requiresOpenaiAuth: true };
    await expect(login()).rejects.toThrow('not_a_subscription');
  });

  it('expires a selected-profile dispatch proof when that profile is replaced or removed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-subscription-proof-'));
    const authPath = path.join(dir, 'auth.json');
    try {
      await writeFile(
        authPath,
        JSON.stringify({
          tokens: { access_token: 'fixture-token-a', account_id: 'fixture-account-a' },
        }),
      );
      const [first, concurrent] = await Promise.all([
        readNativeCodexTokens(dir, true),
        readNativeCodexTokens(dir, true),
      ]);
      expect(h.spawn).toHaveBeenCalledTimes(1);
      expect(h.spawn.mock.calls[0][1]).toEqual(accountArgs);
      expect(concurrent.accessToken).toBe(first.accessToken);
      expect(first.chatgptAccountId).toBe('fixture-account-a');
      expect(first.canDispatch()).toBe(true);
      await writeFile(
        authPath,
        JSON.stringify({
          tokens: { access_token: 'fixture-longer-token-b', account_id: 'fixture-account-b' },
        }),
      );
      expect(first.canDispatch()).toBe(false);
      const second = await readNativeCodexTokens(dir);
      expect(second.chatgptAccountId).toBe('fixture-account-b');
      await writeFile(authPath, JSON.stringify({ tokens: { access_token: 'fixture-token-only' } }));
      expect((await readCodexWebTokens(dir))?.chatgptAccountId).toBeNull();
      await expect(readNativeCodexTokens(dir)).rejects.toThrow('authentication bridge');
      await writeFile(authPath, JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }));
      const apiKey = await readCodexWebTokens(dir);
      expect(apiKey.accessToken).toBeNull();
      expect(apiKey.canDispatch()).toBe(true);
      await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: 'fixture-old-key', tokens: {} }));
      expect(apiKey.canDispatch()).toBe(false);
      await expect(readCodexWebTokens(dir)).rejects.toThrow('authentication bridge');
      await writeFile(authPath, JSON.stringify({ auth_mode: 'apikey' }));
      await expect(readCodexWebTokens(dir)).rejects.toThrow('authentication bridge');
      await rm(authPath);
      expect(second.canDispatch()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('queries separate homes concurrently without changing process.env or passing API credentials', async () => {
    const inherited = process.env.CODEX_HOME;
    const result = await Promise.all([
      readNativeAccount('openai', '/fixture/default'),
      readNativeAccount('openai', '/fixture/second'),
    ]);
    expect(result.map((r) => r.identity)).toEqual([
      '/fixture/default@example.test',
      '/fixture/second@example.test',
    ]);
    expect(result.every((r) => r.authenticated)).toBe(true);
    expect(process.env.CODEX_HOME).toBe(inherited);
    expect(h.spawn.mock.calls.map((c) => c[2].env)).toEqual([
      { PATH: '/fixture/bin', CODEX_HOME: '/fixture/default', ...bridgeEnv },
      { PATH: '/fixture/bin', CODEX_HOME: '/fixture/second', ...bridgeEnv },
    ]);
    children.forEach(expectSuccessfulProbeCleanup);
  });
  it('classifies API-key account replies without interrupting sign-in preflight', async () => {
    h.accountResult = { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
    await expect(readNativeAccount('openai', '/fixture/second')).resolves.toMatchObject({
      authenticated: false, errorReason: 'codex_auth_mode_apikey',
    });
    await expect(loginNativeAccount('openai', '/fixture/second', new AbortController().signal))
      .rejects.toThrow('codex_auth_mode_apikey');
  });

  it('classifies failed login stderr without exposing credentials or paths', async () => {
    const warn = vi.spyOn(desktopMakerLogger, 'warn').mockImplementation(() => {});
    const baseSpawn = h.spawn.getMockImplementation()!;
    h.hold = true;
    h.spawn.mockImplementationOnce((binary, args, options) => {
      const child = baseSpawn(binary, args, options);
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('Error loading con'));
        child.stderr.emit('data', Buffer.from('fig.toml: /fixture/secret-path fixture-secret-key'));
        child.emit('close', 1);
      });
      return child;
    });
    try {
      await expect(loginNativeAccount('openai', '/fixture/second', new AbortController().signal))
        .rejects.toThrow('codex_config_invalid');
      expect(warn.mock.calls).toContainEqual(['Codex subscription account operation failed',
        { reason: 'codex_config_invalid' }]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret-path|secret-key/);
    } finally {
      warn.mockRestore();
    }
  });

  it('never returns CLI response details in errors and closes failed control processes', async () => {
    h.error = true;
    await expect(codexAccountRpc('/fixture/second', 'account/read', {})).rejects.toThrow(
      'codex_rpc_error',
    );
    expectImmediateCleanup(children[0]);
  });
  it.each([
    { message: 'workspace routing discovery timed out', unreachable: true },
    { message: 'error sending request for url (https://chatgpt.com/backend-api/x)', unreachable: true },
    { message: 'workspace routing discovery failed', unreachable: true },
    { message: 'workspace routing discovery unauthorized (401)', unreachable: false },
    { message: 'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.', unreachable: false },
    { message: 'selected workspace missing from routing discovery', unreachable: false },
    { message: 'fixture-secret-must-not-leak', unreachable: false },
  ])('classifies a CLI account error as unreachable=$unreachable', async ({ message, unreachable }) => {
    h.error = true;
    h.errorMessage = message;
    h.usageReply = { error: { message: usageNotSent } };
    const error = await codexAccountRpc('/fixture/second', 'account/read', {}).catch((e: unknown) => e);
    expect(isAccountServiceUnreachable(error)).toBe(unreachable);
    expect((error as Error).message).toBe(unreachable ? 'Codex account request failed' : 'codex_rpc_error');
  });

  describe('when Codex does not say why workspace routing failed', () => {
    beforeEach(() => {
      h.error = true;
      h.errorMessage = 'workspace routing discovery failed';
    });
    const readError = (params: object = { refreshToken: false }, canDispatch?: () => boolean) =>
      codexAccountRpc('/fixture/second', 'account/read', params, canDispatch)
        .then(() => { throw new Error('the account read succeeded'); }, (e: unknown) => e as Error);
    const methods = () => children.flatMap(child => child.stdin.write.mock.calls.map(([line]) => JSON.parse(line).method));

    it.each([{ refreshToken: false }, { refreshToken: true }])('is unreachable when the usage request in the same process was not sent either: %j', async params => {
      h.usageReply = { error: { message: usageNotSent } };
      expect(isAccountServiceUnreachable(await readError(params))).toBe(true);
      expect(children).toHaveLength(1);
      expect(methods()).toEqual(['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
      expectImmediateCleanup(children[0]);
    });

    it.each(['401 Unauthorized', '403 Forbidden', '404 Not Found', '429 Too Many Requests', '500 Internal Server Error', '502 Bad Gateway', '503 Service Unavailable'])(
      'is not unreachable when the service answered %s', async status => {
        h.usageReply = { error: { message: usageRefused(status) } };
        const error = await readError();
        expect(error).toBeInstanceOf(CodexAccountReadRefusedError);
        expect(error.message).toBe('codex_rpc_error');
        expect(isAccountServiceUnreachable(error)).toBe(false);
        expect(children).toHaveLength(1);
      });

    it.each([
      ['an unreadable page', { error: { message: 'failed to fetch codex rate limits: Decode error for https://chatgpt.com/backend-api/wham/usage: network' } }],
      ['a successful read', { result: {} }],
      ['a closed process', 'close' as const],
    ])('is not unreachable after %s', async (_name, reply) => {
      h.usageReply = reply;
      expect((await readError()).message).toBe('codex_rpc_error');
      expect(children).toHaveLength(1);
    });

    it.each([[0, 3_000], [13_000, 15_000]])('gives up on a silent usage request (asked after %i ms) at %i ms', async (askedAt, endsAt) => {
      vi.useFakeTimers();
      h.hold = true;
      const settled = vi.fn();
      const pending = readError().finally(settled);
      const reply = (body: object) => children[0].stdout.emit('data', Buffer.from(JSON.stringify(body) + '\n'));
      await vi.advanceTimersByTimeAsync(0);
      reply({ id: 1, result: {} });
      await vi.advanceTimersByTimeAsync(askedAt);
      reply({ id: 2, error: { message: h.errorMessage } });
      await vi.advanceTimersByTimeAsync(endsAt - askedAt - 1);
      expect(methods()).toContain('account/rateLimits/read');
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBeInstanceOf(CodexAccountReadRefusedError);
      expectImmediateCleanup(children[0]);
    });

    it('does not send the usage request after the account changed', async () => {
      const canDispatch = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
      expect((await readError(undefined, canDispatch)).message).toBe('Codex account changed before dispatch');
      expect(methods()).not.toContain('account/rateLimits/read');
    });
  });

  it.each(['timed out', 'failed'])('does not fail a finished browser login when only the confirming read is unreachable: %s', async ending => {
    h.error = true;
    h.errorMessage = `workspace routing discovery ${ending}`;
    h.usageReply = { error: { message: usageNotSent } };
    await expect(loginNativeAccount('openai', '/fixture/second', new AbortController().signal)).resolves.toBeUndefined();
    h.errorMessage = 'fixture-secret-must-not-leak';
    await expect(loginNativeAccount('openai', '/fixture/second', new AbortController().signal))
      .rejects.toThrow('codex_rpc_error');
  });

  it('bounds a stalled CLI read and cancels a browser login without querying another profile', async () => {
    vi.useFakeTimers();
    h.hold = true;
    const pending = codexAccountRpc('/fixture/second', 'account/read', {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(15_000);
    const stalled = await pending;
    expect((stalled as Error).message).toMatch('timed out');
    expect(isAccountServiceUnreachable(stalled)).toBe(true);
    const abort = new AbortController();
    const login = expect(
      loginNativeAccount('openai', '/fixture/second', abort.signal),
    ).rejects.toThrow('login_cancelled');
    await vi.waitUntil(() => children.length === 2);
    abort.abort();
    await login;
    expect(h.spawn.mock.calls.map((c) => c[1])).toEqual([accountArgs, ['login']]);
    expectImmediateCleanup(children[0]);
    expect(children[1].kill).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'stdin error'])('retries a read-only quota RPC once on unexpected %s and succeeds on attempt 2', async event => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    let spawns = 0;
    h.spawn.mockImplementation((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      if (++spawns === 1) {
        child.stdin.write.mockImplementationOnce(() => {
          queueMicrotask(() => {
            if (event === 'close') child.emit('close', 1, null);
            else child.stdin.emit('error', new Error('EPIPE'));
          });
        });
      }
      return child;
    });
    const pending = codexAccountRpc('/fixture/second', 'account/rateLimits/read', {});
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toMatchObject({
      account: { email: '/fixture/second@example.test' },
    });
    expect(h.catalog).toHaveBeenCalledTimes(1);
    expect(h.spawn.mock.calls.map(([, args]) => args)).toEqual([[...accountArgs, ...localCatalogArgs], accountArgs]);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expectImmediateCleanup(children[0]);
    expectSuccessfulProbeCleanup(children[1]);
  });

  it('aborts read-only retry without spawning a second process if credential proof flips during backoff', async () => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    let allowed = true;
    h.spawn.mockImplementationOnce((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      child.stdin.write.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit('close', 1, null));
      });
      return child;
    });
    const pending = expect(
      codexAccountRpc('/fixture/second', 'account/rateLimits/read', {}, () => allowed),
    ).rejects.toThrow('Codex account changed before dispatch');
    await Promise.resolve();
    allowed = false;
    await vi.advanceTimersByTimeAsync(150);
    await pending;
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['', 'codex_cli_exited'],
    ['Error loading config.toml: /fixture/private-config', 'codex_config_invalid'],
  ])('classifies unexpected app-server closes as %s → %s', async (stderr, reason) => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      const write = child.stdin.write.getMockImplementation()!;
      child.stdin.write.mockImplementation((line: string) => {
        if (JSON.parse(line).method !== 'account/read') return write(line);
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from(stderr));
          child.emit('close', 1, null);
        });
      });
      return child;
    });
    const pending = readNativeAccount('openai', '/fixture/second').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(150);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    children.forEach(expectImmediateCleanup);
    const error = await pending;
    expect(error).toBeInstanceOf(CodexAccountReadClosedError);
    expect(error).toMatchObject({ message: reason });
  });

  it('rejects with connection closed after both read-only attempts close unexpectedly', async () => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      child.stdin.write.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit('close', 1, null));
      });
      return child;
    });
    const pending = expect(
      codexAccountRpc('/fixture/second', 'account/rateLimits/read', {}),
    ).rejects.toThrow('codex_cli_exited');
    await vi.advanceTimersByTimeAsync(150);
    await pending;
    expect(h.spawn).toHaveBeenCalledTimes(2);
    children.forEach(expectImmediateCleanup);
  });

  it.each([
    ['account/rateLimitResetCredit/consume', { idempotencyKey: 'key' }],
    ['account/read', { refreshToken: true }],
  ])('never retries mutating RPC %s on unexpected app-server close', async (method, params) => {
    vi.useFakeTimers();
    const baseSpawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementationOnce((binary: string, args: string[], options: unknown) => {
      const child = baseSpawn(binary, args, options);
      child.stdin.write.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit('close', 1, null));
      });
      return child;
    });
    const pending = expect(codexAccountRpc('/fixture/second', method, params))
      .rejects.toThrow('codex_cli_exited');
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['keyring', 'auto', 'file'])('preserves %s store identity for isolated account and model reads', async store => {
    const profile = await mkdtemp(path.join(tmpdir(), 'codex-store-'));
    try {
      await writeFile(path.join(profile, 'config.toml'), [
        'profile = "work"', '[profiles.work]', `cli_auth_credentials_store = "${store}"`,
        'openai_base_url = "http://localhost:3425/v1"', 'model_catalog_json = "external.json"',
      ].join('\n'));
      const args = ['-c', 'model_catalog_json="/fixture/bundled.json"'];
      const modelCatalog = { models: [{ slug: 'gpt-6.2-sol' }] };
      h.bundled.mockResolvedValueOnce({ extraArgs: args, modelCatalog });
      const isolated = vi.fn();
      await codexAccountRpc(profile, 'account/read', { refreshToken: false });
      await codexAccountRpc(profile, 'account/rateLimits/read', {});
      await codexAccountRpc(profile, 'model/list', {}, undefined, undefined, isolated);
      expect(h.spawn).toHaveBeenCalledTimes(3);
      for (const [, argv, options] of h.spawn.mock.calls) {
        expect(options.env.CODEX_HOME).toBe(profile);
        expect(argv).toContain('openai_base_url="https://chatgpt.com/backend-api/codex"');
      }
      expect(h.spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(localCatalogArgs));
      expect(h.spawn.mock.calls[1][1]).toEqual(expect.arrayContaining(localCatalogArgs));
      expect(h.spawn.mock.calls[2][1]).toEqual(expect.arrayContaining(args));
      expect(isolated).toHaveBeenCalledWith(modelCatalog);
      h.bundled.mockRejectedValueOnce(new Error('private path'));
      await expect(codexAccountRpc(profile, 'model/list', {})).rejects.toThrow('Codex model catalog unavailable');
      expect(h.spawn).toHaveBeenCalledTimes(3);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it.each([false, true])('keeps implicit model/list rotations in the account store (retry: %s)', async retry => {
    const profile = await mkdtemp(path.join(tmpdir(), 'codex-hijacked-profile-'));
    try {
      const authPath = path.join(profile, 'auth.json');
      const previous = JSON.stringify({ last_refresh: '2024-01-01T00:00:00Z', tokens: { account_id: 'fixture' } });
      const rotated = JSON.stringify({
        last_refresh: '2026-01-01T00:00:00Z', tokens: { account_id: 'fixture', refresh_token: 'rotated' },
      });
      await writeFile(authPath, previous);
      const config = [
        'chatgpt_base_url = "http://127.0.0.1:3425/backend-api"',
        'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
        'model_catalog_json = "magpie-desktop-models.json"',
        'model_provider = "magpie"',
      ].join('\n');
      await writeFile(path.join(profile, 'config.toml'), config);
      await writeFile(path.join(profile, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'group/coding' }] }));
      const modelCatalog = { models: [{ slug: 'gpt-6.2-sol', context_window: 272000 }] };
      const extraArgs = ['-c', 'model_catalog_json="/fixture/bundled.json"'];
      h.bundled.mockResolvedValue({ extraArgs, modelCatalog });
      h.accountResult = { data: [{ id: 'gpt-6.2-sol' }], nextCursor: null };
      const observed: string[] = [];
      const baseSpawn = h.spawn.getMockImplementation()!;
      h.spawn.mockImplementation((binary: string, args: string[], options: { env: Record<string, string> }) => {
        const child = baseSpawn(binary, args, options);
        const file = path.join(options.env.CODEX_HOME, 'auth.json');
        observed.push(readFileSync(file, 'utf8'));
        const send = child.stdin.write.getMockImplementation()!;
        child.stdin.write.mockImplementation((line: string) => {
          if (JSON.parse(line).method === 'model/list' && observed.length === 1) {
            writeFileSync(file, rotated);
            if (retry) return queueMicrotask(() => child.emit('close', 1, null));
          }
          return send(line);
        });
        return child;
      });
      const onIsolatedProbe = vi.fn();
      await expect(codexAccountRpc(profile, 'model/list', {}, undefined, undefined, onIsolatedProbe))
        .resolves.toEqual(h.accountResult);
      expect(readFileSync(authPath, 'utf8')).toBe(rotated);
      expect(observed).toEqual(retry ? [previous, rotated] : [previous]);
      expect(readFileSync(path.join(profile, 'config.toml'), 'utf8')).toBe(config);
      expect(onIsolatedProbe).toHaveBeenCalledTimes(1);
      expect(onIsolatedProbe).toHaveBeenCalledWith(modelCatalog);
      for (const [, args, options] of h.spawn.mock.calls) {
        expect(options.env.CODEX_HOME).toBe(profile);
        expect(args).toEqual(expect.arrayContaining([
          'chatgpt_base_url="https://chatgpt.com/backend-api"',
          ...extraArgs, 'model_provider="openai"', 'openai_base_url="https://chatgpt.com/backend-api/codex"',
        ]));
      }
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it('requires a trusted catalog for explicit refresh with an external catalog', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'codex-refresh-'));
    try {
      await writeFile(path.join(profile, 'config.toml'), [
        'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
        'model_catalog_json = "magpie-desktop-models.json"',
        'model_provider = "magpie"',
      ].join('\n'));
      h.catalog.mockRejectedValueOnce(new Error('private catalog failure'));
      await expect(codexAccountRpc(profile, 'account/read', { refreshToken: true }))
        .rejects.toThrow('Codex account catalog unavailable');
      expect(h.spawn).not.toHaveBeenCalled();
      h.accountResult = { account: { type: 'chatgpt', email: 'user@example.test', planType: 'pro' } };
      await codexAccountRpc(profile, 'account/read', { refreshToken: true });
      expect(h.spawn.mock.calls[0][2].env.CODEX_HOME).toBe(profile);
      expect(h.spawn.mock.calls[0][1]).toEqual(expect.arrayContaining([
        'app-server',
        '-c', 'model_provider="openai"',
        '-c', 'openai_base_url="https://chatgpt.com/backend-api/codex"',
        ...localCatalogArgs,
      ]));
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
});

describe('renewing a ChatGPT login that is already saved', () => {
  const login = (token: string) => JSON.stringify({ tokens: { access_token: token, account_id: 'fixture-account' } });
  const settings = 'cli_auth_credentials_store = "file"\nmodel = "fixture-model"\n';
  const proxy = 'HTTPS_PROXY=http://proxy.example.test:8080\nSSL_CERT_FILE=/fixture/ca.pem\n';
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let directory: string;
  let homes: string[];
  let finishLogin: (child: ReturnType<typeof createChild>, authPath: string) => void;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cindy-codex-renewal-'));
    await writeFile(path.join(directory, 'auth.json'), login('fixture-token-old'));
    await writeFile(path.join(directory, 'config.toml'), settings);
    await writeFile(path.join(directory, '.env'), proxy, { mode: 0o644 });
    homes = [];
    const answer = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((binary, args, options) => {
      if (args[0] !== 'login') return answer(binary, args, options);
      const child = createChild();
      child.kill.mockImplementation(() => { child.emit('close', null, 'SIGTERM'); });
      const authPath = path.join(options.env.CODEX_HOME, 'auth.json');
      homes.push(options.env.CODEX_HOME);
      rmSync(authPath, { force: true });
      queueMicrotask(() => finishLogin(child, authPath));
      return child;
    });
  });
  afterEach(async () => {
    h.unreadable = '';
    Object.defineProperty(process, 'platform', platform);
    await rm(directory, { recursive: true, force: true });
  });

  const renew = (signal = new AbortController().signal) => loginNativeAccount('openai', directory, signal, { renew: true });
  const saved = async () => ({
    files: (await readdir(directory)).sort(),
    auth: await readFile(path.join(directory, 'auth.json'), 'utf8').catch(() => 'signed out'),
    settings: await readFile(path.join(directory, 'config.toml'), 'utf8'),
    proxy: await readFile(path.join(directory, '.env'), 'utf8').catch(() => 'none'),
  });
  const kept = { files: ['.env', 'auth.json', 'config.toml'], auth: login('fixture-token-old'), settings, proxy };
  const signsIn = () => {
    const seen: { settings: unknown; proxy?: string; modes: string[] } = { settings: null, modes: [] };
    finishLogin = (child, authPath) => {
      const file = (name: string) => path.join(path.dirname(authPath), name);
      seen.settings = parse(readFileSync(file('config.toml'), 'utf8'));
      if (existsSync(file('.env'))) seen.proxy = readFileSync(file('.env'), 'utf8');
      seen.modes = ['config.toml', '.env'].filter(name => existsSync(file(name))).map(name => (statSync(file(name)).mode & 0o777).toString(8));
      writeFileSync(authPath, login('fixture-token-new'));
      child.emit('close', 0);
    };
    return seen;
  };

  it.each([
    { ending: 'is cancelled', reason: 'login_cancelled' },
    { ending: 'fails', reason: 'login_failed' },
    { ending: 'is never finished', reason: 'login_failed' },
    { ending: 'finishes without a ChatGPT login', reason: 'not_a_subscription' },
    { ending: 'is cancelled just as it finishes', reason: 'login_cancelled' },
  ])('keeps the saved login when the new one $ending', async ({ ending, reason }) => {
    const abort = new AbortController();
    if (ending === 'is never finished') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    finishLogin = (child, authPath) => {
      if (ending === 'is cancelled') abort.abort();
      else if (ending === 'fails') child.emit('close', 1);
      else if (ending === 'is never finished') vi.advanceTimersByTime(5 * 60_000);
      else {
        writeFileSync(authPath, ending === 'finishes without a ChatGPT login' ? '{"OPENAI_API_KEY":"fixture-key"}' : login('fixture-token-new'));
        child.emit('close', 0);
        if (ending === 'is cancelled just as it finishes') abort.abort();
      }
    };
    await expect(renew(abort.signal)).rejects.toThrow(reason);
    expect(homes).toHaveLength(1);
    expect(await saved()).toEqual(kept);
  });

  it('replaces the saved login once the new one is confirmed', async () => {
    const seen = signsIn();
    await expect(renew()).resolves.toBeUndefined();
    expect(homes[0]).not.toBe(directory);
    expect(seen).toMatchObject({ settings: { cli_auth_credentials_store: 'file' }, proxy });
    if (process.platform !== 'win32') expect(seen.modes).toEqual(['600', '600']);
    expect(await saved()).toEqual({ ...kept, auth: login('fixture-token-new') });
  });

  it('signs in with only the settings that decide who may sign in and how the network is reached', async () => {
    await writeFile(path.join(directory, 'config.toml'), [
      'model = "fixture-model"', 'model_instructions_file = "missing.md"', 'forced_login_method = "chatgpt"',
      'forced_chatgpt_workspace_id = ["fixture-workspace"]', '[features]', 'respect_system_proxy = true',
      'system_proxy_fallback = false', 'plugins = true', '',
    ].join('\n'));
    const seen = signsIn();
    await expect(renew()).resolves.toBeUndefined();
    expect(seen.settings).toEqual({ cli_auth_credentials_store: 'file', forced_login_method: 'chatgpt',
      forced_chatgpt_workspace_id: ['fixture-workspace'], features: { respect_system_proxy: true, system_proxy_fallback: false } });
  });

  it.each([
    { system: 'win32', features: { respect_system_proxy: true, system_proxy_fallback: false } },
    { system: 'darwin', features: { system_proxy_fallback: false } },
  ])('follows managed settings in the account folder on $system the way Codex does', async ({ system, features }) => {
    await writeFile(path.join(directory, 'config.toml'), '[features]\nsystem_proxy_fallback = false\n');
    await writeFile(path.join(directory, 'managed_config.toml'), '[features]\nrespect_system_proxy = true\n');
    const seen = signsIn();
    Object.defineProperty(process, 'platform', { ...platform, value: system });
    await expect(renew()).resolves.toBeUndefined();
    expect(seen.settings).toEqual({ cli_auth_credentials_store: 'file', features });
  });

  it('signs in without an environment file when the account folder has none', async () => {
    await rm(path.join(directory, '.env'));
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    const seen = signsIn();
    await expect(renew()).resolves.toBeUndefined();
    expect(seen.proxy).toBeUndefined();
    expect(h.spawn.mock.calls.find(([, args]) => args[0] === 'login')![2].env).toMatchObject(bridgeEnv);
    expect((await saved()).auth).toBe(login('fixture-token-new'));
  });

  it.each(['.env', 'config.toml'])('reports an unreadable %s before signing in and keeps the saved login', async name => {
    signsIn();
    h.unreadable = name;
    await expect(renew()).rejects.toThrow('codex_config_invalid');
    h.unreadable = '';
    expect(homes).toEqual([]);
    expect(await saved()).toEqual(kept);
  });

  it('still signs a new account in inside its own folder', async () => {
    await rm(path.join(directory, 'auth.json'));
    finishLogin = (child, authPath) => {
      writeFileSync(authPath, login('fixture-token-first'));
      child.emit('close', 0);
    };
    await expect(loginNativeAccount('openai', directory, new AbortController().signal)).resolves.toBeUndefined();
    expect(homes).toEqual([directory]);
    expect((await saved()).auth).toBe(login('fixture-token-first'));
  });
});
