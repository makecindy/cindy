/**
 * git-context/headReader 单测 — 真实 fs tmpdir fixture,覆盖:
 *   - 普通 checkout(.git 目录)分支解析
 *   - linked worktree(.git 文件 gitdir 间接,绝对/相对路径)
 *   - detached HEAD(裸 sha)
 *   - 子目录向上查找、非 git 目录、异常 HEAD 内容
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  mayBeInsideLinkedWorktree,
  parseHeadContent,
  readGitHead,
  resolveGitCommonDir,
  resolveHeadLocation,
} from '../git-context/headReader';
import { MainProcessWorkdirProbeError } from '../workdir-probe-host/MainProcessWorkdirProbeClient';
import { workdirProbeHostClient } from '../workdir-probe-host/index';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-context-test-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** 造一个最小普通 checkout:<dir>/.git/HEAD */
function makeRepo(dir: string, headContent: string): void {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), headContent);
}

describe('parseHeadContent', () => {
  it('解析分支 ref', () => {
    expect(parseHeadContent('ref: refs/heads/main\n')).toEqual({
      kind: 'branch',
      branch: 'main',
      shortSha: null,
    });
  });

  it('解析带斜杠的分支名', () => {
    expect(parseHeadContent('ref: refs/heads/feat/session-git-pr-context\n')).toEqual({
      kind: 'branch',
      branch: 'feat/session-git-pr-context',
      shortSha: null,
    });
  });

  it('解析 detached HEAD(裸 40 位 sha)', () => {
    const sha = 'a'.repeat(40);
    expect(parseHeadContent(`${sha}\n`)).toEqual({
      kind: 'detached',
      branch: null,
      shortSha: 'aaaaaaaa',
    });
  });

  it('非法内容返回 null(refs/tags、空串、半截 sha)', () => {
    expect(parseHeadContent('ref: refs/tags/v1.0.0\n')).toBeNull();
    expect(parseHeadContent('')).toBeNull();
    expect(parseHeadContent('abc123\n')).toBeNull();
  });
});

describe('resolveHeadLocation / readGitHead', () => {
  it('普通 checkout:.git 目录直读 HEAD', async () => {
    makeRepo(tmpRoot, 'ref: refs/heads/main\n');
    const head = await readGitHead(tmpRoot);
    expect(head).toEqual({ kind: 'branch', branch: 'main', shortSha: null });
  });

  it('从子目录向上查找 .git', async () => {
    makeRepo(tmpRoot, 'ref: refs/heads/dev\n');
    const nested = path.join(tmpRoot, 'src', 'deep', 'dir');
    fs.mkdirSync(nested, { recursive: true });
    const head = await readGitHead(nested);
    expect(head?.branch).toBe('dev');
  });

  it('linked worktree:.git 文件 gitdir 绝对路径间接', async () => {
    // 主仓 + worktrees/<name>/HEAD
    const mainRepo = path.join(tmpRoot, 'main-repo');
    makeRepo(mainRepo, 'ref: refs/heads/main\n');
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/x\n');
    // worktree checkout 目录:.git 是文件
    const wtDir = path.join(tmpRoot, 'wt-checkout');
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);

    const loc = await resolveHeadLocation(wtDir);
    expect(loc?.headPath).toBe(path.join(wtGitDir, 'HEAD'));
    const head = await readGitHead(wtDir);
    expect(head?.branch).toBe('feat/x');
  });

  it('linked worktree:gitdir 相对路径以 .git 文件所在目录为基准', async () => {
    const wtGitDir = path.join(tmpRoot, 'gitmeta');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/rel\n');
    const wtDir = path.join(tmpRoot, 'checkout');
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), 'gitdir: ../gitmeta\n');

    const head = await readGitHead(wtDir);
    expect(head?.branch).toBe('rel');
  });

  it('非 git 目录返回 null', async () => {
    expect(await resolveHeadLocation(tmpRoot)).toBeNull();
    expect(await readGitHead(tmpRoot)).toBeNull();
  });

  it('HEAD 文件缺失返回 null', async () => {
    fs.mkdirSync(path.join(tmpRoot, '.git'), { recursive: true });
    expect(await readGitHead(tmpRoot)).toBeNull();
  });

  // Regression: the `.git` pointer and commondir are read before / during Host authorization,
  // so an oversized file must be refused like an oversized HEAD instead of loaded into memory.
  it('超限的 .git 指针与 commondir 按不可读处理,不放行', async () => {
    const wtGitDir = path.join(tmpRoot, 'main-repo', '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/x\n');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    const wtDir = path.join(tmpRoot, 'wt-checkout');
    fs.mkdirSync(wtDir, { recursive: true });
    const padding = `\n${'#'.repeat(8192)}\n`;
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}${padding}`);
    const authorizeGitDir = async () => true;

    expect(await resolveHeadLocation(wtDir)).toBeNull();
    expect(await readGitHead(wtDir)).toBeNull();
    expect(await readGitHead(wtDir, { authorizeGitDir })).toBeNull();

    expect(await resolveGitCommonDir(wtGitDir)).toBe(path.join(tmpRoot, 'main-repo', '.git'));
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), `../..${padding}`);
    await expect(resolveGitCommonDir(wtGitDir)).rejects.toThrow();
  });

  // Regression: only an absent commondir means "plain checkout". A read that fails verification
  // (EIO when the file changes mid-read) or permission must reach the Host's denial path instead
  // of silently re-authorizing the gitdir as its own common dir.
  it('commondir 仅在缺失时回退 gitdir,其余读取错误向上抛出', async () => {
    const gitDir = path.join(tmpRoot, '.git');
    fs.mkdirSync(gitDir, { recursive: true });
    expect(await resolveGitCommonDir(gitDir)).toBe(gitDir);

    fs.writeFileSync(path.join(gitDir, 'commondir'), '../other\n');
    const realOpen = fs.promises.open;
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      for (const code of ['EIO', 'EACCES']) {
        openSpy.mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
          if (String(args[0]).endsWith('commondir')) throw Object.assign(new Error(code), { code });
          return realOpen(...args);
        }) as typeof fs.promises.open);
        await expect(resolveGitCommonDir(gitDir)).rejects.toMatchObject({ code });
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  // Regression (unit tier): pure-FS pre-check prevents sessionDirResolver from
  // spawning `git` for non-git dirs and ordinary main checkouts on focus/switch.
  it('mayBeInsideLinkedWorktree distinguishes non-git, main checkout, linked worktree, and GIT_DIR', async () => {
    // Non-git directory -> false (no git spawn needed)
    expect(await mayBeInsideLinkedWorktree(tmpRoot)).toBe(false);
    // Missing directory -> false
    expect(await mayBeInsideLinkedWorktree(path.join(tmpRoot, 'does-not-exist'))).toBe(false);

    // Ordinary main checkout (.git directory) + nested subdir -> false
    const mainRepo = path.join(tmpRoot, 'main-repo');
    makeRepo(mainRepo, 'ref: refs/heads/main\n');
    const nested = path.join(mainRepo, 'src', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    expect(await mayBeInsideLinkedWorktree(mainRepo)).toBe(false);
    expect(await mayBeInsideLinkedWorktree(nested)).toBe(false);

    // Linked worktree (.git file) + nested subdir -> true (defer to detectCwd)
    const wtDir = path.join(tmpRoot, 'wt-checkout');
    const wtSub = path.join(wtDir, 'sub');
    fs.mkdirSync(wtSub, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt1')}\n`);
    expect(await mayBeInsideLinkedWorktree(wtDir)).toBe(true);
    expect(await mayBeInsideLinkedWorktree(wtSub)).toBe(true);

    // Custom GIT_DIR env -> conservatively true
    const prevGitDir = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = path.join(mainRepo, '.git');
      expect(await mayBeInsideLinkedWorktree(tmpRoot)).toBe(true);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    // Probe timeout / pool unavailable -> conservatively true (preserve unknown for detectCwd)
    const runBoundedSpy = vi.spyOn(workdirProbeHostClient, 'runBounded');
    try {
      runBoundedSpy.mockRejectedValueOnce(
        new MainProcessWorkdirProbeError('WORKDIR_PROBE_TIMEOUT', 'timed out'),
      );
      expect(await mayBeInsideLinkedWorktree(mainRepo)).toBe(true);

      runBoundedSpy.mockRejectedValueOnce(
        new MainProcessWorkdirProbeError('WORKDIR_PROBE_UNAVAILABLE', 'queue full'),
      );
      expect(await mayBeInsideLinkedWorktree(mainRepo)).toBe(true);
    } finally {
      runBoundedSpy.mockRestore();
    }
  });
});
