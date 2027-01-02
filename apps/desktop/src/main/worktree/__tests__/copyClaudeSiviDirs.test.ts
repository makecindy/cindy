import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lsFilesStdout: undefined as string | undefined,
  lsTreeStdout: undefined as string | undefined,
}));

vi.mock('../gitExec', () => ({
  gitExec: async (args: readonly string[]) => {
    if (args[0] === 'ls-files') {
      if (mocks.lsFilesStdout === undefined) throw new Error('ls-files failed');
      return { stdout: mocks.lsFilesStdout, stderr: '' };
    }
    if (args[0] === 'ls-tree') {
      if (mocks.lsTreeStdout === undefined) throw new Error('ls-tree failed');
      return { stdout: mocks.lsTreeStdout, stderr: '' };
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  },
}));

import { buildWorktreeAddArgs, copyClaudeSiviDirs } from '../WorktreeManager';

let baseRepo: string;
let worktree: string;

async function write(root: string, rel: string, content: string) {
  const p = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content, 'utf8');
}

async function read(root: string, rel: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(root, ...rel.split('/')), 'utf8');
  } catch {
    return null;
  }
}

beforeEach(async () => {
  baseRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'copy-cs-base-'));
  worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'copy-cs-wt-'));
  mocks.lsFilesStdout = undefined;
  mocks.lsTreeStdout = undefined;
});

afterEach(async () => {
  await fs.rm(baseRepo, { recursive: true, force: true });
  await fs.rm(worktree, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('buildWorktreeAddArgs', () => {
  it('带 --no-track:远端引用为起点时不给 cindy/* 分支挂 branch.<name>.remote/merge 跟踪配置', () => {
    const args = buildWorktreeAddArgs(
      'cindy/auto-x1',
      '/repo/.cindy-worktrees/auto-x1',
      'refs/remotes/origin/main',
    );
    expect(args).toContain('--no-track');
    const noTrackIdx = args.indexOf('--no-track');
    const bIdx = args.indexOf('-b');
    expect(noTrackIdx).toBeGreaterThan(-1);
    expect(noTrackIdx).toBeLessThan(bIdx);
    expect(args.slice(-3)).toEqual([
      'cindy/auto-x1',
      '/repo/.cindy-worktrees/auto-x1',
      'refs/remotes/origin/main',
    ]);
  });
});

describe('copyClaudeSiviDirs', () => {
  it('被跟踪的受控文件不复制:worktree 保留新基底(sourceBranch)检出的版本,不产生 dirty', async () => {
    await write(baseRepo, '.claude/settings.json', 'old-base-content');
    await write(baseRepo, '.sivi/souls.json', 'old-souls');
    await write(worktree, '.claude/settings.json', 'fresh-source-branch-content');
    await write(worktree, '.sivi/souls.json', 'fresh-souls');
    mocks.lsFilesStdout = '.claude/settings.json\0.sivi/souls.json\0';

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(await read(worktree, '.claude/settings.json')).toBe('fresh-source-branch-content');
    expect(await read(worktree, '.sivi/souls.json')).toBe('fresh-souls');
  });

  it('基底上已删除的跟踪文件不被补回(否则一创建就 dirty)', async () => {
    await write(baseRepo, '.claude/removed-on-main.md', 'stale');
    mocks.lsFilesStdout = '.claude/removed-on-main.md\0';

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(await read(worktree, '.claude/removed-on-main.md')).toBeNull();
  });

  it('baseRepo 未跟踪但 sourceBranch 已开始跟踪 → 本地旧配置不覆盖新基底检出内容', async () => {
    await write(baseRepo, '.claude/team-rule.md', 'my-old-local-draft');
    await write(worktree, '.claude/team-rule.md', 'now-tracked-on-source-branch');
    mocks.lsFilesStdout = '';
    mocks.lsTreeStdout = '.claude/team-rule.md\0';

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(await read(worktree, '.claude/team-rule.md')).toBe('now-tracked-on-source-branch');
  });

  it('未跟踪的本地配置照常补复制', async () => {
    await write(baseRepo, '.claude/settings.json', 'tracked-old');
    await write(baseRepo, '.claude/settings.local.json', 'my-local-secrets-free-config');
    await write(worktree, '.claude/settings.json', 'tracked-new');
    mocks.lsFilesStdout = '.claude/settings.json\0';

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(await read(worktree, '.claude/settings.local.json')).toBe(
      'my-local-secrets-free-config',
    );
    expect(await read(worktree, '.claude/settings.json')).toBe('tracked-new');
  });

  it('跟踪清单查询失败 → 退回全量复制的旧行为(fail-open)', async () => {
    await write(baseRepo, '.claude/settings.json', 'base-content');
    mocks.lsFilesStdout = undefined;

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(await read(worktree, '.claude/settings.json')).toBe('base-content');
  });

  it('overwriteExisting:false(restore 路径)与跟踪跳过叠加:已有文件一律不覆盖', async () => {
    await write(baseRepo, '.claude/settings.local.json', 'base-local');
    await write(worktree, '.claude/settings.local.json', 'restored-local');
    mocks.lsFilesStdout = '';

    await copyClaudeSiviDirs(baseRepo, worktree, { overwriteExisting: false });

    expect(await read(worktree, '.claude/settings.local.json')).toBe('restored-local');
  });

  it.each([
    ['新建', { assertWriteAllowed: () => {} }],
    ['复用', {}],
    ['恢复', { overwriteExisting: false }],
  ] as const)('Windows %s工作树时用 junction 复制目录链接', async (_, options) => {
    await write(baseRepo, 'shared/guide.md', 'shared guide');
    await fs.mkdir(path.join(baseRepo, '.claude'));
    const shared = path.join(baseRepo, 'shared');
    const source = path.join(baseRepo, '.claude', 'skills');
    const dest = path.join(worktree, '.claude', 'skills');
    await fs.symlink(shared, source, 'junction');
    const link = vi.spyOn(fs, 'symlink');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await copyClaudeSiviDirs(baseRepo, worktree, options);

    expect(link).toHaveBeenCalledWith(await fs.readlink(source), dest, 'junction');
    expect(await read(worktree, '.claude/skills/guide.md')).toBe('shared guide');
  });

  it('Windows 复用工作树时保留仓库内相对目录链接', async () => {
    await write(baseRepo, 'shared/guide.md', 'base');
    await write(worktree, 'shared/guide.md', 'worktree');
    await fs.mkdir(path.join(baseRepo, '.claude'));
    const target = path.join('..', 'shared');
    const dest = path.join(worktree, '.claude', 'skills');
    await fs.symlink(target, path.join(baseRepo, '.claude', 'skills'), 'dir');
    const link = vi.spyOn(fs, 'symlink');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await copyClaudeSiviDirs(baseRepo, worktree);

    expect(link).not.toHaveBeenCalledWith(target, dest, 'junction');
    expect(await fs.readlink(dest)).toBe(target);
    expect(await read(worktree, '.claude/skills/guide.md')).toBe('worktree');
  });

  it.each([
    ['复用', {}, '\\\\server\\share\\skills'],
    ['恢复', { overwriteExisting: false }, '\\\\?\\UNC\\server\\share\\skills'],
  ] as const)('Windows %s工作树时用普通目录符号链接复制 UNC 目标', async (_, options, target) => {
    await fs.mkdir(path.join(baseRepo, '.claude'));
    const shared = path.join(baseRepo, 'shared');
    await fs.mkdir(shared);
    await fs.symlink(shared, path.join(baseRepo, '.claude', 'skills'), 'junction');
    vi.spyOn(fs, 'readlink').mockResolvedValueOnce(target);
    const link = vi.spyOn(fs, 'symlink').mockResolvedValueOnce(undefined);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    await copyClaudeSiviDirs(baseRepo, worktree, options);

    expect(link).toHaveBeenCalledWith(target, path.join(worktree, '.claude', 'skills'), 'dir');
  });

  it('copies directory links inside .claude using junction on Windows when assertWriteAllowed is enabled', async () => {
    const sharedSkills = await fs.mkdtemp(path.join(os.tmpdir(), 'copy-cs-skills-'));
    try {
      await write(sharedSkills, 'guide.md', 'shared-skill-doc');
      await fs.mkdir(path.join(baseRepo, '.claude'), { recursive: true });
      await fs.symlink(sharedSkills, path.join(baseRepo, '.claude', 'skills'), 'junction');
      mocks.lsFilesStdout = '';

      let writeChecks = 0;
      await copyClaudeSiviDirs(baseRepo, worktree, {
        assertWriteAllowed: () => {
          writeChecks += 1;
        },
      });

      const copiedLink = path.join(worktree, '.claude', 'skills');
      expect((await fs.lstat(copiedLink)).isSymbolicLink()).toBe(true);
      expect((await fs.stat(copiedLink)).isDirectory()).toBe(true);
      expect(await read(worktree, '.claude/skills/guide.md')).toBe('shared-skill-doc');
      expect(writeChecks).toBeGreaterThan(0);
    } finally {
      await fs.rm(sharedSkills, { recursive: true, force: true });
    }
  });
});
