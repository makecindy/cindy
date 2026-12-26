import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  let statImpl: (p: string) => Promise<{ isDirectory(): boolean }> = async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const statSpy = vi.fn((p: string) => statImpl(p));
  return {
    setStat: (fn: (p: string) => Promise<{ isDirectory(): boolean }>) => {
      statImpl = fn;
    },
    statSpy,
  };
});

vi.mock('node:fs/promises', () => ({ stat: (p: string) => h.statSpy(p) }));
vi.mock('../../shared/workingDir', () => ({
  normalizeWorkingDirForStorage: (p: string | null | undefined) => {
    if (!p) return null;
    const n = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return n || null;
  },
}));
import {
  checkRemoteWorkingDir,
  createRemoteWorkingDirGuard,
  expandLocalHomeWorkingDir,
  isRemoteWorkingDirAllowed,
  probeRemoteDirectory,
} from '../device-link/remote-workdir-guard.js';

const asDir = async () => ({ isDirectory: () => true });
const asFile = async () => ({ isDirectory: () => false });

beforeEach(() => {
  h.statSpy.mockClear();
  h.setStat(async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  });
});

describe('isRemoteWorkingDirAllowed', () => {
  it('空 / 非法路径 → 拒', async () => {
    expect(await isRemoteWorkingDirAllowed('')).toBe(false);
  });

  it('曾使用的本地路径仍探测当前可访问性', async () => {
    h.setStat(asDir);
    expect(await isRemoteWorkingDirAllowed('/proj/a/', { stat: h.statSpy })).toBe(true);
    expect(h.statSpy).toHaveBeenCalledWith('/proj/a/');
  });

  it('本地会话目录不因历史记录绕过探测', async () => {
    h.setStat(asDir);
    expect(await isRemoteWorkingDirAllowed('/proj/b', { stat: h.statSpy })).toBe(true);
    expect(h.statSpy).toHaveBeenCalledWith('/proj/b');
  });

  it('命中断线的已知本地目录时仍按业务超时拒绝', async () => {
    h.setStat(() => new Promise(() => undefined));

    await expect(checkRemoteWorkingDir('/disconnected/share', {
      stat: h.statSpy,
      timeoutMs: 20,
    })).resolves.toEqual({
      allowed: false,
      reason: 'timeout',
    });
  });

  it('被控端真实存在且是目录 → 放行(远程浏览新目录)', async () => {
    h.setStat(asDir);
    expect(await isRemoteWorkingDirAllowed('/freshly/browsed/dir', { stat: h.statSpy })).toBe(true);
  });

  it('真实存在的 Cindy 托管 worktree → 放行', async () => {
    h.setStat(asDir);
    expect(
      await isRemoteWorkingDirAllowed('/repo/.cindy-worktrees/auto-test', { stat: h.statSpy }),
    ).toBe(true);
  });

  it('路径不存在 → 拒(挡伪造/笔误路径)', async () => {
    expect(await isRemoteWorkingDirAllowed('/does/not/exist', { stat: h.statSpy })).toBe(false);
  });

  it('路径存在但是文件(非目录)→ 拒', async () => {
    h.setStat(asFile);
    expect(await isRemoteWorkingDirAllowed('/some/file.txt', { stat: h.statSpy })).toBe(false);
  });

  it('异步探测 pending 时主线程仍可执行 timer,且按业务超时收敛', async () => {
    h.setStat(() => new Promise(() => undefined));

    const check = checkRemoteWorkingDir('/disconnected/share', {
      stat: h.statSpy,
      timeoutMs: 20,
    });
    let eventLoopAdvanced = false;
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        eventLoopAdvanced = true;
        resolve();
      }, 0);
    });

    expect(eventLoopAdvanced).toBe(true);
    await expect(check).resolves.toEqual({ allowed: false, reason: 'timeout' });
  });

  it('区分不存在、非目录与网络不可达', async () => {
    await expect(
      probeRemoteDirectory('/missing', {
        stat: async () => {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
      }),
    ).resolves.toEqual({ allowed: false, reason: 'not-found' });
    await expect(
      probeRemoteDirectory('/file/child', {
        stat: async () => {
          throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
        },
      }),
    ).resolves.toEqual({ allowed: false, reason: 'not-directory' });
    await expect(probeRemoteDirectory('/file', { stat: asFile })).resolves.toEqual({
      allowed: false,
      reason: 'not-directory',
    });
    for (const code of ['ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE']) {
      await expect(
        probeRemoteDirectory('/invalid', {
          stat: async () => {
            throw Object.assign(new TypeError('invalid argument'), { code });
          },
        }),
      ).resolves.toEqual({ allowed: false, reason: 'invalid' });
    }
    await expect(
      probeRemoteDirectory('/offline', {
        stat: async () => {
          throw Object.assign(new Error('offline'), { code: 'EHOSTUNREACH' });
        },
      }),
    ).resolves.toEqual({ allowed: false, reason: 'unavailable' });
  });

  it.each([
    { label: 'POSIX ~', raw: '~', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice' },
    { label: 'POSIX ~/', raw: '~/', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice' },
    { label: 'POSIX ~/.dotfiles', raw: '~/.dotfiles', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/.dotfiles' },
    { label: 'POSIX ~//etc stays under home', raw: '~//etc', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/etc' },
    { label: 'POSIX ~/ preserves leading backslashes', raw: '~/\\qa-backslash', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/\\qa-backslash' },
    { label: 'POSIX repeated slashes preserve both literal backslashes', raw: '~//\\\\qa-backslash', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/\\\\qa-backslash' },
    { label: 'Windows ~\\repo', raw: '~\\repo', homeDir: 'C:\\Users\\alice', pathApi: path.win32, expected: 'C:\\Users\\alice\\repo' },
    { label: 'Windows ~/repo', raw: '~/repo', homeDir: 'C:\\Users\\alice', pathApi: path.win32, expected: 'C:\\Users\\alice\\repo' },
    { label: 'Windows mixed separators stay under home', raw: '~//\\repo', homeDir: 'C:\\Users\\alice', pathApi: path.win32, expected: 'C:\\Users\\alice\\repo' },
    { label: 'other user ~bob/proj untouched', raw: '~bob/proj', homeDir: '/Users/alice', pathApi: path.posix, expected: '~bob/proj' },
    { label: 'relative path untouched', raw: 'sub/dir', homeDir: '/Users/alice', pathApi: path.posix, expected: 'sub/dir' },
    { label: 'trailing space in the directory name is kept', raw: '~/proj ', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/proj ' },
    { label: 'Windows trailing space is ignored', raw: '~/proj ', homeDir: 'C:\\Users\\alice', pathApi: path.win32, expected: 'C:\\Users\\alice\\proj' },
    { label: 'leading space is ignored', raw: '  ~/proj', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice/proj' },
    { label: 'padded ~ is home', raw: ' ~ ', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice' },
    { label: 'blank remainder is home', raw: '~/ ', homeDir: '/Users/alice', pathApi: path.posix, expected: '/Users/alice' },
    { label: 'trailing control char path untouched', raw: '~/bad\n', homeDir: '/Users/alice', pathApi: path.posix, expected: '~/bad\n' },
    { label: 'control char path untouched', raw: '~/bad\0dir', homeDir: '/Users/alice', pathApi: path.posix, expected: '~/bad\0dir' },
  ])('expandLocalHomeWorkingDir: $label', ({ raw, homeDir, pathApi, expected }) => {
    expect(expandLocalHomeWorkingDir(raw, { homeDir, pathApi })).toBe(expected);
  });

  it('checkRemoteWorkingDir 展开本机 ~/ 路径探测并回传绝对 workingDir，普通绝对路径不额外附带 workingDir', async () => {
    h.setStat(asDir);
    await expect(
      checkRemoteWorkingDir('~/.dotfiles', {
        stat: h.statSpy,
        homeDir: '/Users/alice',
        pathApi: path.posix,
      }),
    ).resolves.toEqual({
      allowed: true,
      source: 'filesystem',
      workingDir: '/Users/alice/.dotfiles',
    });
    expect(h.statSpy).toHaveBeenCalledWith('/Users/alice/.dotfiles');

    h.statSpy.mockClear();
    await expect(
      checkRemoteWorkingDir('/Users/alice/.dotfiles', {
        stat: h.statSpy,
        homeDir: '/Users/alice',
        pathApi: path.posix,
      }),
    ).resolves.toEqual({
      allowed: true,
      source: 'filesystem',
    });
  });

  it.each([
    { input: '/srv/proj ', probed: '/srv/proj ', workingDir: undefined },
    { input: '~/proj ', probed: '/Users/alice/proj ', workingDir: '/Users/alice/proj ' },
  ])('probes $input without falling back to its trimmed sibling', async ({ input, probed, workingDir }) => {
    const options = { stat: h.statSpy, homeDir: '/Users/alice', pathApi: path.posix };
    h.setStat(async (dir) => {
      if (dir !== probed) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isDirectory: () => true };
    });
    const allowed = { allowed: true, source: 'filesystem', ...(workingDir ? { workingDir } : {}) };
    await expect(checkRemoteWorkingDir(input, options)).resolves.toEqual(allowed);
    const findSshHosts = vi.fn(async () => []);
    const guard = createRemoteWorkingDirGuard({ findSshHosts, probeSshWorkingDirectory: vi.fn() }, options);
    await expect(guard(input, { channel: 'maker:create-session' })).resolves.toEqual(allowed);
    expect(h.statSpy.mock.calls).toEqual([[probed], [probed]]);
    expect(findSshHosts).toHaveBeenCalledWith(probed);

    h.setStat(async (dir) => {
      if (dir === probed) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isDirectory: () => true };
    });
    await expect(checkRemoteWorkingDir(input, options)).resolves.toEqual({ allowed: false, reason: 'not-found' });
  });

  it('createRemoteWorkingDirGuard 隐式端点用展开后绝对路径反查 SSH 归属防歧义，显式 SSH 仍保留原始 ~', async () => {
    h.setStat(asDir);
    const findSshHosts = vi.fn(async (dir: string) =>
      dir === '/Users/alice/repo' ? ['host-a'] : [],
    );
    const probeSshWorkingDirectory = vi.fn(async (_hostId: string, dir: string) => dir);
    const guard = createRemoteWorkingDirGuard(
      { findSshHosts, probeSshWorkingDirectory },
      { stat: h.statSpy, homeDir: '/Users/alice', pathApi: path.posix },
    );

    await expect(
      guard('~/repo', { channel: 'maker:create-session' }),
    ).resolves.toEqual({ allowed: false, reason: 'ambiguous' });
    expect(findSshHosts).toHaveBeenCalledWith('/Users/alice/repo');
    expect(probeSshWorkingDirectory).not.toHaveBeenCalled();

    findSshHosts.mockClear();
    await expect(
      guard('~/repo', { channel: 'maker:create-session', remoteHostId: 'host-a' }),
    ).resolves.toEqual({
      allowed: true,
      source: 'ssh',
      remoteHostId: 'host-a',
      workingDir: '~/repo',
    });
    expect(findSshHosts).not.toHaveBeenCalled();
    expect(probeSshWorkingDirectory).toHaveBeenCalledWith('host-a', '~/repo');
  });
});
