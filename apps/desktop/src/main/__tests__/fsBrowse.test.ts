import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const HOME = path.resolve('/Users/cindy');
const homePath = (...parts: string[]) => path.join(HOME, ...parts);

const h = vi.hoisted(() => ({
  readdir: vi.fn(),
  realpath: vi.fn(),
  stat: vi.fn(),
  mkdir: vi.fn(),
  homedir: vi.fn(() => HOME),
}));

vi.mock('node:fs', () => ({
  promises: { realpath: h.realpath, readdir: h.readdir, stat: h.stat, mkdir: h.mkdir },
}));
vi.mock('node:os', () => ({ homedir: h.homedir }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { checkRemoteWorkingDir, expandLocalHomeWorkingDir } from '../device-link/remote-workdir-guard.js';
import { expandHome, listDir, statPath, mkdirP } from '../fsBrowse/ipc.js';
import { buildDriveOptions } from '../fsBrowse/windowsDrives.js';
import { readCreateSessionOpts } from '../maker-ipc/sessionRequest.js';

function dirent(name: string, kind: 'dir' | 'file' | 'symlink') {
  return {
    name,
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.homedir.mockReturnValue(HOME);
});

describe('expandHome', () => {
  it('~ / 空串 → home;~/x → home/x;绝对路径归一;非 ~ 相对路径归到 home 下', () => {
    expect(expandHome('~')).toBe(HOME);
    expect(expandHome('')).toBe(HOME);
    expect(expandHome('~/Code')).toBe(homePath('Code'));
    expect(expandHome('relative/proj')).toBe(homePath('relative', 'proj'));
    expect(expandHome('~other/proj')).toBe(homePath('~other', 'proj'));
    expect(expandHome('/tmp/../var')).toBe(path.resolve('/tmp/../var'));
  });

  it('前导 ~// / ~\\\\ 与 expandLocalHomeWorkingDir 保持一致，不跳出主目录', () => {
    const posixOpts = { homeDir: '/Users/alice', pathApi: path.posix };
    for (const input of ['~', '~/', '~///', '~/projects', '~//projects']) {
      expect(expandHome(input, posixOpts)).toBe(expandLocalHomeWorkingDir(input, posixOpts));
    }
    expect(expandHome('~//projects', posixOpts)).toBe('/Users/alice/projects');

    const winOpts = { homeDir: 'C:\\Users\\alice', pathApi: path.win32 };
    for (const input of ['~', '~\\', '~\\\\', '~\\projects', '~\\\\projects']) {
      expect(expandHome(input, winOpts)).toBe(expandLocalHomeWorkingDir(input, winOpts));
    }
    expect(expandHome('~\\\\projects', winOpts)).toBe('C:\\Users\\alice\\projects');
  });

  it('保留目录名末尾空格，忽略前导空格，空白输入仍回到主目录', () => {
    const options = { homeDir: '/Users/alice', pathApi: path.posix };
    expect(expandHome('/srv/proj ', options)).toBe('/srv/proj ');
    expect(expandHome('~/proj ', options)).toBe('/Users/alice/proj ');
    expect(expandHome('proj ', options)).toBe('/Users/alice/proj ');
    expect(expandHome('  /srv/proj', options)).toBe('/srv/proj');
    for (const input of ['   ', ' ~ ', '~/ ']) expect(expandHome(input, options)).toBe('/Users/alice');
  });

  it('Windows 目录名不能以空格结尾，仍去掉路径末尾空格', () => {
    const options = { homeDir: 'C:\\Users\\alice', pathApi: path.win32 };
    expect(expandHome('D:\\proj ', options)).toBe('D:\\proj');
    expect(expandHome('~\\proj ', options)).toBe('C:\\Users\\alice\\proj');
  });

  it('无法展开的前导 ~ 路径（含控制字符或空 homeDir）→ throwIpcError(INVALID_PARAMS) 且不触及 fs', async () => {
    expect(() => expandHome('~/foo\nbar')).toThrow('[INVALID_PARAMS]');
    expect(() => expandHome('~/foo\0bar')).toThrow('[INVALID_PARAMS]');
    expect(() => expandHome('~/projects', { homeDir: '' })).toThrow('[INVALID_PARAMS]');

    await expect(statPath('~/foo\nbar')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(listDir('~/foo\nbar')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(mkdirP('~/foo\nbar')).rejects.toThrow('[INVALID_PARAMS]');
    expect(h.stat).not.toHaveBeenCalled();
    expect(h.readdir).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
  });
});

describe('listDir', () => {
  it('只回目录 + 指向目录的 symlink(文件 / dangling symlink 跳过),每项带绝对 path,按名排序', async () => {
    h.readdir.mockResolvedValueOnce([
      dirent('Code', 'dir'),
      dirent('.config', 'dir'),
      dirent('readme.md', 'file'),
      dirent('Applications', 'dir'),
      dirent('linkToDir', 'symlink'),
      dirent('linkToFile', 'symlink'),
    ]);
    h.stat.mockImplementation(async (p: string) => ({
      isDirectory: () => p.endsWith('linkToDir'),
    }));

    const res = await listDir('~');
    expect(res.resolvedPath).toBe(HOME);
    expect(res.entries.map((e) => e.name)).toEqual(['.config', 'Applications', 'Code', 'linkToDir']);
    expect(res.entries.find((e) => e.name === 'Code')).toMatchObject({
      kind: 'dir',
      path: homePath('Code'),
    });
    expect(res.entries.find((e) => e.name === 'linkToDir')?.kind).toBe('symlink');
    expect(res.parent).toBe(path.dirname(HOME));
  });

  it.runIf(process.platform !== 'win32')('browses and selects the POSIX project with the literal backslash', async () => {
    const input = '~/\\qa-backslash';
    const exact = homePath('\\qa-backslash');
    const plain = homePath('qa-backslash');
    h.readdir.mockImplementationOnce(async (dir: string) => [
      dirent(dir === plain ? 'plain-child' : 'with-backslash', 'dir'),
    ]);
    h.stat.mockResolvedValueOnce({ isDirectory: () => true });

    expect(await listDir(input)).toEqual({
      resolvedPath: exact,
      parent: HOME,
      entries: [{ name: 'with-backslash', kind: 'dir', path: path.join(exact, 'with-backslash') }],
    });
    expect(await statPath(input)).toEqual({ kind: 'dir', resolvedPath: exact });
  });

  it('根目录 parent=null', async () => {
    h.readdir.mockResolvedValueOnce([]);
    const root = path.parse(process.cwd()).root;
    const res = await listDir(root);
    expect(res.resolvedPath).toBe(root);
    expect(res.parent).toBeNull();
  });

  it('readdir 失败 → throwIpcError(FS_BROWSE_FAILED)', async () => {
    h.readdir.mockRejectedValueOnce(new Error('EACCES'));
    await expect(listDir('/root/secret', { platform: 'darwin' })).rejects.toThrow('[FS_BROWSE_FAILED]');
  });

  it('Windows:追加 drives(盘符根 + 当前盘标记由 buildDriveOptions 生成)', async () => {
    h.readdir.mockResolvedValueOnce([]);
    const roots = ['C:\\', 'D:\\'];
    const listDriveRoots = vi.fn().mockResolvedValue(roots);
    const res = await listDir('~', { platform: 'win32', listDriveRoots });
    expect(listDriveRoots).toHaveBeenCalledTimes(1);
    expect(res.drives).toEqual(buildDriveOptions(roots, res.resolvedPath));
    expect(res.drives?.map((d) => d.path)).toEqual(expect.arrayContaining(roots));
    expect(res).not.toHaveProperty('drivesPending');
  });

  it('非 Windows 不枚举盘符,也不带 drives 字段', async () => {
    h.readdir.mockResolvedValueOnce([]);
    const listDriveRoots = vi.fn().mockResolvedValue(['C:\\']);
    const res = await listDir('~', { platform: 'darwin', listDriveRoots });
    expect(listDriveRoots).not.toHaveBeenCalled();
    expect(res).not.toHaveProperty('drives');
  });

  it('Windows 盘符枚举为空 / 失败 → 省略 drives,目录列表照常返回', async () => {
    h.readdir.mockResolvedValue([dirent('Code', 'dir')]);
    const empty = await listDir('~', { platform: 'win32', listDriveRoots: async () => [] });
    expect(empty).not.toHaveProperty('drives');
    expect(empty).not.toHaveProperty('drivesPending');
    const failed = await listDir('~', {
      platform: 'win32',
      listDriveRoots: () => Promise.reject(new Error('boom')),
    });
    expect(failed.entries.map((e) => e.name)).toEqual(['Code']);
    expect(failed).not.toHaveProperty('drives');
    expect(failed).not.toHaveProperty('drivesPending');
  });

  it('Windows 盘符枚举超出等待预算 → 先不带 drives 返回,并标记 pending 供控制端刷新', async () => {
    vi.useFakeTimers();
    try {
      h.readdir.mockResolvedValueOnce([]);
      const pending = listDir('~', { platform: 'win32', listDriveRoots: () => new Promise<string[]>(() => {}) });
      await vi.advanceTimersByTimeAsync(1_500);
      const res = await pending;
      expect(res.resolvedPath).toBe(HOME);
      expect(res).not.toHaveProperty('drives');
      expect(res.drivesPending).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('statPath', () => {
  it('目录 → dir', async () => {
    h.stat.mockResolvedValueOnce({ isDirectory: () => true });
    expect(await statPath('~/Code')).toEqual({ kind: 'dir', resolvedPath: homePath('Code') });
  });
  it('文件 → file', async () => {
    h.stat.mockResolvedValueOnce({ isDirectory: () => false });
    expect((await statPath('~/x.txt')).kind).toBe('file');
  });
  it('ENOENT → missing(不抛)', async () => {
    h.stat.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'ENOENT' }));
    expect(await statPath('~/new-proj')).toEqual({ kind: 'missing', resolvedPath: homePath('new-proj') });
  });
  it('其它错误 → throwIpcError', async () => {
    h.stat.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(statPath('/root/x')).rejects.toThrow('[FS_BROWSE_FAILED]');
  });

  it('同一 ~// 输入在 statPath、checkRemoteWorkingDir 与 readCreateSessionOpts 中解析一致', async () => {
    for (const [input, expected] of [
      ['~//projects', homePath('projects')],
      ['~/.dotfiles', homePath('.dotfiles')],
    ] as const) {
      h.stat.mockResolvedValueOnce({ isDirectory: () => true });
      const statResult = await statPath(input);
      const probedPaths: string[] = [];
      const guardResult = await checkRemoteWorkingDir(input, {
        stat: async (dir) => {
          probedPaths.push(dir);
          return { isDirectory: () => true };
        },
      });
      const createOpts = readCreateSessionOpts({
        agentKind: 'claude-code',
        model: 'sonnet',
        workingDir: input,
      });

      expect(statResult).toEqual({ kind: 'dir', resolvedPath: expected });
      expect(probedPaths).toEqual([expected]);
      expect(guardResult).toEqual({
        allowed: true,
        source: 'filesystem',
        workingDir: expected,
      });
      expect(createOpts.workingDir).toBe(expected);
    }
  });
});

describe('mkdirP', () => {
  it('成功 → 返回 resolvedPath', async () => {
    h.mkdir.mockResolvedValueOnce(undefined);
    expect(await mkdirP('~/new-proj')).toEqual({ resolvedPath: homePath('new-proj') });
    expect(h.mkdir).toHaveBeenCalledWith(homePath('new-proj'), { recursive: true });
  });
  it('失败 → throwIpcError', async () => {
    h.mkdir.mockRejectedValueOnce(new Error('EROFS'));
    await expect(mkdirP('/readonly/x')).rejects.toThrow('[FS_BROWSE_FAILED]');
  });
});

it('shows the canonical directory to project pickers while keeping ordinary browsing lexical', async () => {
  const target = homePath('Art');
  h.realpath.mockResolvedValue(target);
  h.readdir.mockResolvedValue([]);
  h.stat.mockResolvedValue({ isDirectory: () => true });
  expect((await listDir('~/link', { canonicalDirectory: true, platform: 'linux' })).resolvedPath).toBe(target);
  expect((await statPath('~/link', true)).resolvedPath).toBe(target);
  expect((await statPath('~/link')).resolvedPath).toBe(homePath('link'));
});
