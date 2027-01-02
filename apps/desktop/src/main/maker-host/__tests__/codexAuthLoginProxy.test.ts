import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureOwnerContext } from '../../ownerContext.js';

const h = vi.hoisted(() => ({
  userDataDir: '',
  spawn: vi.fn(),
  bridge: vi.fn<() => Promise<string>>(),
  resolveProxy: vi.fn<(url: string) => Promise<string>>(),
  warn: vi.fn(),
}));

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: h.spawn,
}));
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, getAppPath: () => h.userDataDir, isPackaged: true, isReady: () => true },
  session: { defaultSession: { resolveProxy: h.resolveProxy } },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../userDataPath.js', () => ({
  getUserDataDir: () => h.userDataDir, userDataPath: (...parts: string[]) => path.join(h.userDataDir, ...parts),
}));
vi.mock('../../agent-binaries/index.js', () => ({
  getCachedBinaryStatus: () => ({ binaryReady: true, binaryPath: '/fixture/codex' }),
  isVettedAgentBinaryPath: () => true,
}));
vi.mock('../managed-skills.js', () => ({
  listCindyManagedSkills: async () => [], cindyManagedSkillRoots: async () => [],
}));
vi.mock('../logger-adapter.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../logger-adapter.js')>();
  return { ...actual, createMakerLogger: (scope?: string) => ({ ...actual.createMakerLogger(scope), warn: h.warn }) };
});
vi.mock('../cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: h.bridge }));
vi.mock('@cindy/maker-core', () => ({}));
configureOwnerContext({
  read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }),
  fallbackBaseDir: () => h.userDataDir,
});

import { DesktopCodexAuthAdapter } from '../auth-adapters.js';
import { resetOutboundProxyResolverStateForTest } from '../outbound-proxy-resolver.js';

const bridgeUrl = 'http://127.0.0.1:5555';
let root: string;

function createAdapter() {
  const adapter = new DesktopCodexAuthAdapter();
  vi.spyOn(adapter, 'ensureGlobalCodexAssets').mockResolvedValue();
  return adapter;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-login-proxy-'));
  h.userDataDir = path.join(root, 'user-data');
  fs.mkdirSync(path.join(h.userDataDir, 'codex-home'), { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'BROWSER'])
    vi.stubEnv(key, undefined);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  resetOutboundProxyResolverStateForTest();
  h.resolveProxy.mockReset().mockResolvedValue('PROXY system-proxy.test:8080');
  h.bridge.mockReset().mockResolvedValue(bridgeUrl);
  h.warn.mockReset();
  h.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => child.emit('exit', 1));
    return child;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('routes the default account login through the desktop bridge and keeps the local callback direct', async () => {
  await createAdapter().triggerLogin({ mode: 'browser' });
  expect(h.spawn).toHaveBeenCalledExactlyOnceWith('/fixture/codex', ['login'], expect.objectContaining({
    env: expect.objectContaining({
      CODEX_HOME: path.join(h.userDataDir, 'codex-home'),
      HTTPS_PROXY: bridgeUrl, https_proxy: bridgeUrl, CINDY_CLI_PROXY_BRIDGE_URL: bridgeUrl,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    }),
  }));
});

it.each(['environment', '.env', 'bridge failure'])('leaves the default account network unchanged for %s', async source => {
  if (source === 'environment') vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080');
  if (source === '.env') fs.writeFileSync(path.join(h.userDataDir, 'codex-home', '.env'), 'ALL_PROXY=socks5://127.0.0.1:1080\n');
  if (source === 'bridge failure') h.bridge.mockRejectedValue(new Error('bridge down'));
  await createAdapter().triggerLogin({ mode: 'browser' });
  expect(h.spawn).toHaveBeenCalledOnce();
  expect(h.spawn.mock.calls[0][2].env.HTTPS_PROXY).toBeUndefined();
});

it.each([
  { route: 'DIRECT' },
  { route: 'SOCKS4 system-proxy.test:1080' },
  { route: 'HTTPS system-proxy.test:443' },
  { route: 'failure' },
  { route: 'timeout' },
])('keeps the default account login direct when the system proxy route is $route', async ({ route }) => {
  if (route === 'failure') h.resolveProxy.mockRejectedValue(new Error('resolver down'));
  else if (route === 'timeout') {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.resolveProxy.mockReturnValue(new Promise(() => {}));
  } else h.resolveProxy.mockResolvedValue(route);
  const login = createAdapter().triggerLogin({ mode: 'browser' });
  if (route === 'timeout') {
    await vi.waitUntil(() => h.resolveProxy.mock.calls.length === 1 || h.spawn.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(2_000);
  }
  await login;
  expect(h.spawn.mock.calls[0][2].env).toEqual({ ...process.env, CODEX_HOME: path.join(h.userDataDir, 'codex-home') });
  expect(h.bridge).not.toHaveBeenCalled();
});

it.each([
  { failure: 'resolver', reason: undefined },
  { failure: 'bridge', reason: 'proxy_prepare_failed' },
  { failure: 'timeout', reason: 'proxy_prepare_timeout' },
])('logs only a fixed code when the login proxy fails: $failure', async ({ failure, reason }) => {
  const error = new Error('connect failed http://fixture-user:fixture-pass@proxy.test:8080/path');
  if (failure === 'resolver') h.resolveProxy.mockRejectedValue(error);
  else if (failure === 'bridge') h.bridge.mockRejectedValue(error);
  else {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    h.bridge.mockReturnValue(new Promise(() => {}));
  }
  const login = createAdapter().triggerLogin({ mode: 'browser' });
  if (failure === 'timeout') {
    await vi.waitUntil(() => h.bridge.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(3_000);
  }
  await login;
  expect(h.warn.mock.calls.filter(([message]) => message === 'Codex login continues without the proxy bridge').map(([, meta]) => meta))
    .toEqual(reason ? [{ reason }] : []);
  expect(h.warn).toHaveBeenCalled();
  expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/fixture-user|fixture-pass|proxy\.test/);
});

it.each([
  { setup: 'xdg-open is installed', injected: true },
  { setup: 'the user has set BROWSER', injected: false },
  { setup: 'xdg-open is missing', injected: false },
])('handles the Linux browser environment when $setup', async ({ setup, injected }) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  if (setup !== 'xdg-open is missing') fs.writeFileSync(path.join(root, 'xdg-open'), '', { mode: 0o755 });
  if (setup === 'the user has set BROWSER') vi.stubEnv('BROWSER', 'firefox:chromium %s');
  vi.stubEnv('PATH', root);
  await createAdapter().triggerLogin({ mode: 'browser' });
  const env = h.spawn.mock.calls[0][2].env;
  if (injected) {
    expect(env.HTTPS_PROXY).toBe(bridgeUrl);
    expect(env.BROWSER).toBe('env -u HTTPS_PROXY -u https_proxy -u CINDY_CLI_PROXY_BRIDGE_URL -u NO_PROXY -u no_proxy -u BROWSER xdg-open');
  } else {
    expect(env).toEqual({ ...process.env, CODEX_HOME: path.join(h.userDataDir, 'codex-home') });
  }
});

it('joins a second click and starts nothing when cancelled while waiting for the bridge, then can retry', async () => {
  let ready!: (url: string) => void;
  h.bridge.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
  const adapter = createAdapter();
  const first = adapter.triggerLogin({ mode: 'browser' });
  expect(adapter.triggerLogin({ mode: 'browser' })).toBe(first);
  await vi.waitFor(() => expect(h.bridge).toHaveBeenCalledOnce());
  adapter.cancelLogin();
  ready(bridgeUrl);
  await expect(first).resolves.toEqual({ authenticated: false, errorReason: 'login_cancelled' });
  expect(h.spawn).not.toHaveBeenCalled();
  await adapter.triggerLogin({ mode: 'browser' });
  expect(h.spawn).toHaveBeenCalledOnce();
});
