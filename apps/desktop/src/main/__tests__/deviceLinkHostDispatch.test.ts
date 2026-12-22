import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: { remoteControlEnabled: true, revokedControllers: [] as string[] },
  userDataDir: process.env.TMPDIR ?? process.env.TEMP ?? '/tmp',
}));

vi.mock('electron', () => ({
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => h.userDataDir,
    getVersion: () => '1.0.0-test',
    isPackaged: false,
  },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../device-link/settings-store.desktop', () => ({
  readDeviceLinkSettings: () => h.settings,
}));
import {
  markRemoteSettingPersistedInsideHandler,
  runInvoke,
  setRemoteWorkingDirGuard,
  setRemoteSettingsPersist,
  __testing as dispatchTesting,
} from '../device-link/dispatch.desktop';
import { createRemoteWorkingDirGuard } from '../device-link/remote-workdir-guard';
import { createIpcError } from '../../shared/ipc-errors';
import { __testing as registry } from '../device-link/invoke-registry';
import type { InvokeResultPayload } from '@cindy/device-link';

const SRC = 'controller-device';
const zhipuRead = vi.hoisted(() => vi.fn());
const remoteAllowed = vi.hoisted(() => vi.fn(() => false));
vi.mock('../maker-host/remote-provider-access-store.js', async (original) => ({
  ...await original<typeof import('../maker-host/remote-provider-access-store.js')>(),
  isRemoteProviderInvocationAllowed: remoteAllowed,
}));
const kimiRead = vi.hoisted(() => vi.fn());
const opencodeGoRead = vi.hoisted(() => vi.fn());
vi.mock('../maker-host/provider-account-usage.js', () => ({
  readZhipuCodingPlanAccountUsage: zhipuRead,
  readKimiCodingAccountUsage: kimiRead,
  readOpenCodeGoAccountUsage: opencodeGoRead,
}));
const TMP_DIR = os.tmpdir();
let managedWorktreeTestRoot = '';
let managedWorktreeDir = '';
const localStat = vi.fn((dir: string) => stat(dir));
const findSshHosts = vi.fn<(dir: string) => Promise<readonly string[]>>();
const probeSshWorkingDirectory = vi.fn<(hostId: string, dir: string) => Promise<string>>();

beforeAll(() => {
  managedWorktreeTestRoot = mkdtempSync(path.join(os.tmpdir(), 'device-link-worktree-'));
  managedWorktreeDir = path.join(managedWorktreeTestRoot, '.cindy-worktrees', 'auto-test');
  mkdirSync(managedWorktreeDir, { recursive: true });
});

afterAll(() => {
  rmSync(managedWorktreeTestRoot, { recursive: true, force: true });
});

let persistSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  registry.reset();
  h.settings.remoteControlEnabled = true;
  h.settings.revokedControllers = [];
  findSshHosts.mockReset().mockResolvedValue([]);
  probeSshWorkingDirectory.mockReset().mockImplementation(async (_hostId, dir) => dir);
  localStat.mockClear();
  setRemoteWorkingDirGuard(createRemoteWorkingDirGuard({
    findSshHosts,
    probeSshWorkingDirectory,
  }, { stat: localStat }));
  persistSpy = vi.fn();
  setRemoteSettingsPersist(persistSpy);
});

afterEach(() => {
  dispatchTesting.reset();
  setRemoteSettingsPersist(null);
  vi.clearAllMocks();
});

function registerHandler(channel: string, impl: (...args: unknown[]) => unknown): ReturnType<typeof vi.fn> {
  const fn = vi.fn((_event: unknown, ...args: unknown[]) => impl(...args));
  registry.register(channel, fn as never);
  return fn;
}

describe('device-link host dispatch (runInvoke) — real gate + async fs guard + routing', () => {
  it('preserves the desktop IPC error when the local handler is missing', async () => {
    const channel = 'model-groups:get';
    expect(await runInvoke(SRC, { channel, args: [] })).toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: `[NOT_FOUND] no local IPC handler for channel '${channel}'` },
    });
  });

  it('#7117:SSH 新建任务保留主机归属,不被本机目录探测拦截', async () => {
    registerHandler('maker:create-session', (opts: unknown) => opts);
    const opts = { workingDir: '/home/user/project', remoteHostId: 'wsl-host' };
    const res = await runInvoke(SRC, { channel: 'maker:create-session', args: [opts] });
    expect(res).toEqual({ ok: true, result: opts });
    expect(localStat).not.toHaveBeenCalled();
    expect(findSshHosts).not.toHaveBeenCalled();
    expect(probeSshWorkingDirectory).toHaveBeenCalledWith('wsl-host', opts.workingDir);
  });

  it('#7117:旧控制端缺主机时将唯一 SSH 归属和远端规范化目录传给创建 handler', async () => {
    findSshHosts.mockResolvedValue(['wsl-host']);
    probeSshWorkingDirectory.mockResolvedValue('/home/user/canonical-project');
    registerHandler('maker:create-session', (opts: unknown) => opts);
    const opts = { id: 'new-task', workingDir: '/home/user/project' };
    expect(await runInvoke(SRC, { channel: 'maker:create-session', args: [opts] })).toEqual({
      ok: true,
      result: { ...opts, remoteHostId: 'wsl-host', workingDir: '/home/user/canonical-project' },
    });
    expect(opts).toEqual({ id: 'new-task', workingDir: '/home/user/project' });
  });

  it.each([
    { name: '本地目录与 SSH 同时命中', workingDir: TMP_DIR, hosts: ['wsl-host'] },
    { name: '多个 SSH 主机有同路径', workingDir: '/home/user/project', hosts: ['wsl-host', 'another-host'] },
  ])('#7117:$name 时拒绝猜测执行位置', async ({ workingDir, hosts }) => {
    findSshHosts.mockResolvedValue(hosts);
    const handler = registerHandler('maker:create-session', () => 'must not create');
    expect(await runInvoke(SRC, { channel: 'maker:create-session', args: [{ workingDir }] })).toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: expect.stringContaining('[REMOTE_WORKDIR_INVALID]') },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(probeSshWorkingDirectory).not.toHaveBeenCalled();
  });

  it.each([{ remoteHostId: null }, { agentDeviceId: 'agent-device' }])(
    '#7117:显式本地/另一电脑 Agent 的任务保留本地文件归属 %j', async (route) => {
      findSshHosts.mockResolvedValue(['wsl-host']);
      registerHandler('maker:create-session', (opts: unknown) => opts);
      const opts = { workingDir: TMP_DIR, ...route };
      expect(await runInvoke(SRC, { channel: 'maker:create-session', args: [opts] })).toEqual({ ok: true, result: opts });
      expect(findSshHosts).not.toHaveBeenCalled();
      expect(probeSshWorkingDirectory).not.toHaveBeenCalled();
    },
  );

  it.each([
    { error: createIpcError('SSH_HOST_NOT_FOUND', 'Unknown SSH host'), code: 'SSH_HOST_NOT_FOUND' },
    { error: createIpcError('SSH_CONNECT_FAILED', 'SSH connection failed'), code: 'SSH_CONNECT_FAILED' },
    { error: new Error('remote stderr with private/path'), code: 'REMOTE_WORKDIR_UNAVAILABLE' },
  ])('#7117:SSH 探测失败返回 $code,不回落本机创建', async ({ error, code }) => {
    probeSshWorkingDirectory.mockRejectedValue(error);
    const handler = registerHandler('maker:create-session', () => 'must not create');
    const res = await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '/home/user/project', remoteHostId: 'wsl-host' }],
    });
    expect(res).toEqual({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining(`[${code}]`) } });
    expect(JSON.stringify(res)).not.toContain('private/path');
    expect(handler).not.toHaveBeenCalled();
    expect(localStat).not.toHaveBeenCalled();
  });

  it.each([
    { remoteHostId: '' },
    { remoteHostId: 123 },
    { remoteHostId: 'wsl-host', agentDeviceId: 'agent-device' },
  ])('#7117:非法或冲突的执行端参数在连接 SSH 前拒绝 %j', async (route) => {
    const handler = registerHandler('maker:create-session', () => 'must not create');
    expect(await runInvoke(SRC, {
      channel: 'maker:create-session', args: [{ workingDir: TMP_DIR, ...route }],
    })).toEqual({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[REMOTE_WORKDIR_INVALID]') } });
    expect(handler).not.toHaveBeenCalled();
    expect(probeSshWorkingDirectory).not.toHaveBeenCalled();
  });

  it('#7117:归属查询失败不猜测端点或泄露数据库错误', async () => {
    findSshHosts.mockRejectedValue(new Error('private database path'));
    const handler = registerHandler('maker:create-session', () => 'must not create');
    const res = await runInvoke(SRC, { channel: 'maker:create-session', args: [{ workingDir: TMP_DIR }] });
    expect(res).toEqual({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[REMOTE_WORKDIR_UNAVAILABLE]') } });
    expect(JSON.stringify(res)).not.toContain('private database path');
    expect(handler).not.toHaveBeenCalled();
  });

  it('#7117:探测期间撤回远控授权后不再创建任务', async () => {
    probeSshWorkingDirectory.mockImplementation(async (_hostId, dir) => {
      h.settings.remoteControlEnabled = false;
      return dir;
    });
    const handler = registerHandler('maker:create-session', () => 'must not create');
    expect(await runInvoke(SRC, {
      channel: 'maker:create-session', args: [{ workingDir: '/home/user/project', remoteHostId: 'wsl-host' }],
    })).toEqual({ ok: false, error: { code: 'ACCESS_REVOKED', message: expect.any(String) } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('#7117:worktree:create 不能借 SSH 参数绕过本地目录检查', async () => {
    findSshHosts.mockResolvedValue(['wsl-host']);
    const handler = registerHandler('worktree:create', () => 'must not create');
    expect(await runInvoke(SRC, {
      channel: 'worktree:create', args: [{ baseRepo: '/home/user/project', remoteHostId: 'wsl-host' }],
    })).toEqual({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[REMOTE_WORKDIR_NOT_FOUND]') } });
    expect(handler).not.toHaveBeenCalled();
    expect(findSshHosts).not.toHaveBeenCalled();
    expect(probeSshWorkingDirectory).not.toHaveBeenCalled();
  });

  it('Bug1:create-session 的 workingDir 是真实存在的新目录 → 放行到 handler', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 's-new' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: TMP_DIR, workspaceKind: 'project' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ sessionId: 's-new' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('create-session 的 workingDir 是刚创建的 Cindy 托管 worktree → 放行到 handler', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 's-worktree' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ id: 's-worktree', workingDir: managedWorktreeDir, workspaceKind: 'project' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ sessionId: 's-worktree' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('create-session 与 worktree:create 的本机 ~/ 路径在被控端展开并传绝对路径给 handler，显式 SSH 保持原样', async () => {
    setRemoteWorkingDirGuard(createRemoteWorkingDirGuard({
      findSshHosts,
      probeSshWorkingDirectory,
    }, { stat: localStat, homeDir: managedWorktreeTestRoot }));

    const createHandler = registerHandler('maker:create-session', (opts: unknown) => opts);
    const createRes = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '~/.cindy-worktrees/auto-test', workspaceKind: 'project' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(createRes.ok).toBe(true);
    expect(createRes.result).toEqual({
      workingDir: managedWorktreeDir,
      workspaceKind: 'project',
    });
    expect(createHandler).toHaveBeenCalledTimes(1);

    const worktreeHandler = registerHandler('worktree:create', (opts: unknown) => opts);
    const worktreeRes = (await runInvoke(SRC, {
      channel: 'worktree:create',
      args: [{ baseRepo: '~/.cindy-worktrees/auto-test' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(worktreeRes.ok).toBe(true);
    expect(worktreeRes.result).toEqual({ baseRepo: managedWorktreeDir });
    expect(worktreeHandler).toHaveBeenCalledTimes(1);

    probeSshWorkingDirectory.mockResolvedValue('/remote/home/.dotfiles');
    const sshRes = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '~/.dotfiles', remoteHostId: 'wsl-host' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(sshRes.ok).toBe(true);
    expect(probeSshWorkingDirectory).toHaveBeenCalledWith('wsl-host', '~/.dotfiles');
    expect(sshRes.result).toEqual({
      workingDir: '/remote/home/.dotfiles',
      remoteHostId: 'wsl-host',
    });
  });

  it('Bug1:create-session 的 workingDir 不存在 → 结构化拒绝,不落到 handler', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 'should-not-happen' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '/definitely/not/a/real/dir/xyz123' }],
    })) as Extract<InvokeResultPayload, { ok: false }>;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('IPC_ERROR');
    expect(res.error.message).toContain('REMOTE_WORKDIR_NOT_FOUND');
    expect(handler).not.toHaveBeenCalled();
  });

  it('create-session 的历史 recent 路径当前不存在 → 拒绝', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 's2' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '/seeded/recent/proj' }],
    })) as Extract<InvokeResultPayload, { ok: false }>;
    expect(res.ok).toBe(false);
    expect(res.error.message).toContain('REMOTE_WORKDIR_NOT_FOUND');
    expect(handler).not.toHaveBeenCalled();
  });

  it('create-session 的历史 session 路径当前不存在 → 拒绝', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 's3' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: '/existing/session/dir' }],
    })) as Extract<InvokeResultPayload, { ok: false }>;
    expect(res.ok).toBe(false);
    expect(res.error.message).toContain('REMOTE_WORKDIR_NOT_FOUND');
    expect(handler).not.toHaveBeenCalled();
  });

  it('create-session 的 workingDir 是文件(存在但非目录)→ 拒', async () => {
    const handler = registerHandler('maker:create-session', () => ({ sessionId: 'nope' }));
    const res = (await runInvoke(SRC, {
      channel: 'maker:create-session',
      args: [{ workingDir: __filename }],
    })) as Extract<InvokeResultPayload, { ok: false }>;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('IPC_ERROR');
    expect(res.error.message).toContain('REMOTE_WORKDIR_NOT_DIRECTORY');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['worktree:create', 'worktree:sync-branch', 'worktree:checkout'])('%s 的 baseRepo 是真实存在目录 → 放行到 handler', async (channel) => {
    const handler = registerHandler(channel, () => ({ ok: true }));
    const res = (await runInvoke(SRC, {
      channel,
      args: [{ sessionId: 's-wt', baseRepo: TMP_DIR, name: 'auto-x1', sourceBranch: 'main' }],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(['worktree:create', 'worktree:sync-branch', 'worktree:checkout'])('%s 的 baseRepo 不存在 → 结构化拒绝,不落到 handler', async (channel) => {
    const handler = registerHandler(channel, () => ({ ok: true }));
    const res = (await runInvoke(SRC, {
      channel,
      args: [{ sessionId: 's-wt', baseRepo: '/definitely/not/a/real/repo/xyz123', name: 'auto-x1', sourceBranch: 'main' }],
    })) as Extract<InvokeResultPayload, { ok: false }>;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('IPC_ERROR');
    expect(res.error.message).toContain('REMOTE_WORKDIR_NOT_FOUND');
    expect(handler).not.toHaveBeenCalled();
  });

  it('双层门禁第一道:remoteControlEnabled=false → REMOTE_DISABLED(不查 allowlist/guard)', async () => {
    h.settings.remoteControlEnabled = false;
    const handler = registerHandler('maker:list-active', () => []);
    const res = (await runInvoke(SRC, { channel: 'maker:list-active', args: [] })) as Extract<
      InvokeResultPayload,
      { ok: false }
    >;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('REMOTE_DISABLED');
    expect(handler).not.toHaveBeenCalled();
  });

  it('逐设备黑名单:src 已撤销访问权限 → ACCESS_REVOKED(不查 allowlist/guard、不落 handler)', async () => {
    h.settings.revokedControllers = [SRC];
    const handler = registerHandler('maker:list-active', () => []);
    const res = (await runInvoke(SRC, { channel: 'maker:list-active', args: [] })) as Extract<
      InvokeResultPayload,
      { ok: false }
    >;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('ACCESS_REVOKED');
    expect(handler).not.toHaveBeenCalled();
  });

  it('双层门禁第二道:channel 不在 allowlist → CHANNEL_NOT_ALLOWED', async () => {
    const handler = registerHandler('maker:evil-not-allowed', () => 'pwned');
    const res = (await runInvoke(SRC, { channel: 'maker:evil-not-allowed', args: [] })) as Extract<
      InvokeResultPayload,
      { ok: false }
    >;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('CHANNEL_NOT_ALLOWED');
    expect(handler).not.toHaveBeenCalled();
  });

  it('set-* 成功后回流持久化(args[1] 作为字段值,以被控端为准)', async () => {
    registerHandler('maker:set-model', () => undefined);
    const res = (await runInvoke(SRC, {
      channel: 'maker:set-model',
      args: ['sess-1', 'claude-opus-4-8'],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(persistSpy).toHaveBeenCalledWith('sess-1', { model: 'claude-opus-4-8' });
  });

  it('set-extra-dirs 回流持久化 handler 实际应用的子集(剔除被拒目录,非原始请求值)', async () => {
    registerHandler('maker:set-extra-dirs', (_sessionId: unknown, dirs: unknown) =>
      (dirs as string[]).filter((d) => d !== '/rejected'),
    );
    const res = (await runInvoke(SRC, {
      channel: 'maker:set-extra-dirs',
      args: ['sess-1', ['/ok/a', '/rejected', '/ok/b']],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(persistSpy).toHaveBeenCalledWith('sess-1', { extraDirs: ['/ok/a', '/ok/b'] });
  });

  it('set-extra-dirs handler no-op(返回 undefined)→ 不持久化', async () => {
    registerHandler('maker:set-extra-dirs', () => undefined);
    const res = (await runInvoke(SRC, {
      channel: 'maker:set-extra-dirs',
      args: ['sess-1', ['/some/dir']],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it('set-writable-dirs 回流持久化 handler 实际应用的可写目录子集', async () => {
    registerHandler('maker:set-writable-dirs', (_sessionId: unknown, dirs: unknown) =>
      (dirs as string[]).filter((d) => d !== '/rejected'),
    );
    const res = (await runInvoke(SRC, {
      channel: 'maker:set-writable-dirs',
      args: ['sess-1', ['/output/a', '/rejected', '/output/b']],
    })) as Extract<InvokeResultPayload, { ok: true }>;
    expect(res.ok).toBe(true);
    expect(persistSpy).toHaveBeenCalledWith('sess-1', {
      writableDirs: ['/output/a', '/output/b'],
    });
  });

  it('目录 handler 已在 session 锁内持久化时不再做锁外尾写', async () => {
    registerHandler('maker:set-writable-dirs', () => {
      const applied: string[] = [];
      markRemoteSettingPersistedInsideHandler(applied);
      return applied;
    });
    const res = await runInvoke(SRC, {
      channel: 'maker:set-writable-dirs',
      args: ['sess-1', []],
    });

    expect(res.ok).toBe(true);
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it('非 set-* channel 不触发回流', async () => {
    registerHandler('maker:list-active', () => []);
    await runInvoke(SRC, { channel: 'maker:list-active', args: [] });
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it('被控端 handler 抛 throwIpcError → invoke-result 透传 [CODE] message(控制端可解码)', async () => {
    registerHandler('maker:send', () => {
      throw new Error('[BUSY] turn already in progress');
    });
    const res = (await runInvoke(SRC, { channel: 'maker:send', args: ['s', 'hi'] })) as Extract<
      InvokeResultPayload,
      { ok: false }
    >;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('IPC_ERROR');
    expect(res.error.message).toContain('[BUSY]');
  });

  it('allowlist 内但无本机 handler → dispatchLocalInvoke 抛 NOT_FOUND → IPC_ERROR 透传', async () => {
    const res = (await runInvoke(SRC, { channel: 'maker:list-active', args: [] })) as Extract<
      InvokeResultPayload,
      { ok: false }
    >;
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('IPC_ERROR');
    expect(res.error.message).toContain('[NOT_FOUND]');
  });
});

describe('Kimi same-account quota read', () => {
  it('forwards only the validated query and preserves the read-only result', async () => {
    kimiRead.mockResolvedValueOnce({ status: 'unavailable', error: 'auth' });
    const result = await runInvoke(SRC, { channel: 'maker:usage:kimi-coding', args: [{ providerId: 'kimi', agent: 'pi', forceRefresh: true, endpoint: 'https://untrusted.invalid', token: 'untrusted' }] });
    expect(result).toEqual({ ok: true, result: { status: 'unavailable', error: 'auth' } });
    expect(kimiRead).toHaveBeenLastCalledWith({ providerId: 'kimi', agent: 'pi', forceRefresh: true });
  });
  it('rejects malformed queries and disabled remote access before querying', async () => {
    kimiRead.mockClear();
    expect(await runInvoke(SRC, { channel: 'maker:usage:kimi-coding', args: [{ providerId: 'kimi', agent: 'invalid' }] })).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
    h.settings.remoteControlEnabled = false;
    expect(await runInvoke(SRC, { channel: 'maker:usage:kimi-coding', args: [{ providerId: 'kimi' }] })).toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(kimiRead).not.toHaveBeenCalled();
  });
});

it('checks current GLM permission and returns only the quota summary', async () => {
  const query = { channel: 'maker:usage:zhipu-coding-plan', args: [{ providerId: 'glm' }] };
  expect(await runInvoke(SRC, query)).toEqual({ ok: true, result: { status: 'unsupported' } });
  expect(zhipuRead).not.toHaveBeenCalled();
  remoteAllowed.mockReturnValue(true);
  const window = { usedPercent: 12, resetsAt: null };
  const snapshot = { kind: 'zhipu-coding-plan-quota', level: 'pro', noPlan: false, fiveHour: window, weekly: null, fetchedAt: 123 };
  zhipuRead.mockResolvedValue({ status: 'ready', stale: false, dashboardUrl: 'private', snapshot: {
    ...snapshot, fiveHour: { ...window, extra: 'private' }, extra: 'private',
  } });
  expect(await runInvoke(SRC, query)).toEqual({ ok: true, result: { status: 'ready', stale: false, snapshot } });
  expect(zhipuRead).toHaveBeenCalledWith({ providerId: 'glm' });
  remoteAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(await runInvoke(SRC, query)).toEqual({ ok: true, result: { status: 'unsupported' } });
  remoteAllowed.mockReset();
});

describe('OpenCode Go same-account quota read', () => {
  it('forwards only the validated query and preserves the read-only result', async () => {
    opencodeGoRead.mockResolvedValueOnce({ status: 'unavailable', error: 'auth' });
    const result = await runInvoke(SRC, {
      channel: 'maker:usage:opencode-go',
      args: [{ providerId: 'opencode-go', agent: 'codex', forceRefresh: true, token: 'untrusted' }],
    });
    expect(result).toEqual({ ok: true, result: { status: 'unavailable', error: 'auth' } });
    expect(opencodeGoRead).toHaveBeenLastCalledWith({ providerId: 'opencode-go', agent: 'codex', forceRefresh: true });
  });
});

it('advertises coding-plan engines only from official routes in the redacted remote catalog', async () => {
  registerHandler('maker:provider:list', async () => ({ providers: [
    { id: 'glm', connected: true, remoteInvocationEnabled: true, auth: { method: 'apiKey' }, routing: {
      'claude-code': { upstream: 'https://api.z.ai/api/anthropic' },
      codex: { upstream: 'https://api.z.ai/api/coding/paas/v4', disabled: true },
      pi: { upstream: 'https://api.z.ai/api/paas/v4' },
    } },
    { id: 'kimi', name: 'Kimi', auth: { method: 'apiKey' }, agents: ['pi'], models: {}, routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' } } },
    { id: 'proxy', name: 'Proxy', auth: { method: 'apiKey' }, agents: ['pi'], models: {}, kimiCodingUsageAgents: ['pi'], zhipuCodingPlanUsageAgents: ['pi'], routing: { pi: { upstream: 'https://proxy.example/coding/v1' } } },
    { id: 'opencode-go', name: 'OpenCode Go', source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], models: {}, routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } } },
    { id: 'fake-opencode', name: 'Fake OpenCode', source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], models: {}, opencodeGoUsageAgents: ['codex'], routing: { codex: { upstream: 'https://proxy.example/zen/go/v1' } } },
  ] }));
  const result = await runInvoke(SRC, { channel: 'maker:provider:list', args: [] });
  expect(result).toMatchObject({ ok: true, result: { providers: [
    { id: 'glm', zhipuCodingPlanUsage: true, zhipuCodingPlanUsageAgents: ['claude-code'] },
    { id: 'kimi', kimiCodingUsageAgents: ['pi'] }, { id: 'proxy' },
    { id: 'opencode-go', opencodeGoUsageAgents: ['codex'] }, { id: 'fake-opencode' },
  ] } });
  const text = JSON.stringify(result);
  expect(text).not.toContain('api.z.ai');
  expect(text).not.toContain('api.kimi.com');
  expect(text).not.toContain('proxy.example');
  expect(text.match(/kimiCodingUsageAgents/g)).toHaveLength(1);
  expect(text.match(/opencodeGoUsageAgents/g)).toHaveLength(1);
  expect(text.match(/zhipuCodingPlanUsageAgents/g)).toHaveLength(1);
});
