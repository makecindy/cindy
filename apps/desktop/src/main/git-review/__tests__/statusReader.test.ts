import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runGitMock = vi.hoisted(() => vi.fn());

vi.mock('../gitRunner.js', () => ({
  runGit: runGitMock,
}));

import {
  getPorcelainObjectOids,
  parsePorcelainV2Status,
  readFileStatus,
  readInProgressState,
  readStatus,
} from '../statusReader';
import type { ReviewScope } from '../types';

const scope: ReviewScope = {
  sessionId: 's1',
  workdir: '/repo',
  worktreePath: '/repo',
  workingDir: '/repo',
  repoRoot: '/repo',
  branch: null,
  headOid: null,
  isDetached: false,
  isUnborn: false,
  source: 'worktree',
  aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
  disabledReason: null,
  disabledMessage: null,
  resolutionChain: [],
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runGitMock.mockReset();
});

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('git-review statusReader', () => {
  it('keeps staged and unstaged state for the same path', () => {
    const status = parsePorcelainV2Status(
      [
        '# branch.oid abcdef',
        '# branch.head main',
        '# branch.upstream origin/main',
        '# branch.ab +2 -1',
        '1 MM N... 100644 100644 100644 abcdef1 abcdef2 src/app.ts',
        '',
      ].join('\0'),
      scope,
    );

    expect(status.scope.branch).toBe('main');
    expect(status.scope.aheadBehind).toMatchObject({ ahead: 2, behind: 1, upstream: 'origin/main' });
    expect(status.files[0]).toMatchObject({
      path: 'src/app.ts',
      indexStatus: 'modified',
      worktreeStatus: 'modified',
      sources: ['staged', 'unstaged'],
    });
    expect(status.stagedCount).toBe(1);
    expect(status.unstagedCount).toBe(1);
  });

  it('parses untracked and unmerged entries', () => {
    const status = parsePorcelainV2Status(
      [
        '? new file.txt',
        '? new-dir/',
        'u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc conflict.txt',
        '',
      ].join('\0'),
      scope,
    );

    expect(status.files.map((f) => f.path)).toEqual(['new file.txt', 'conflict.txt']);
    expect(status.untrackedCount).toBe(1);
    expect(status.unmergedCount).toBe(1);
    expect(status.writeDisabledReasons).toContain('unmerged');
    const conflict = status.files.find((f) => f.path === 'conflict.txt');
    expect(conflict?.isSubmodule).toBe(false);
    expect(conflict?.rawXY).toBe('UU');
  });

  it('keeps submodule identity on unmerged gitlink records (#2463 review)', () => {
    const status = parsePorcelainV2Status(
      [
        'u AA S... 160000 160000 160000 160000 aaaaaaa bbbbbbb ccccccc vendor/lib',
        '',
      ].join('\0'),
      scope,
    );

    const gitlink = status.files.find((f) => f.path === 'vendor/lib');
    expect(gitlink?.isSubmodule).toBe(true);
    expect(gitlink?.isUnmerged).toBe(true);
    expect(gitlink?.rawXY).toBe('AA');
  });

  it('marks SSH workspace status as view-only', () => {
    const status = parsePorcelainV2Status('# branch.head main\0', { ...scope, source: 'remote' });

    expect(status.writeDisabledReasons).toContain('remote-ssh');
  });

  it('guards git status stdout collection with the large diff stdout limit', async () => {
    runGitMock.mockImplementation(async (args: readonly string[]) => {
      if (args[0] === 'status') {
        return {
          stdout: [
            '# branch.oid abcdef',
            '# branch.head main',
            '',
          ].join('\0'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'rev-parse') {
        return { stdout: `/repo/.git/${args.at(-1) ?? 'marker'}\n`, stderr: '', exitCode: 0 };
      }
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });

    await readStatus(scope);

    const statusCall = runGitMock.mock.calls.find(([args]) => (args as readonly string[])[0] === 'status');
    expect(statusCall?.[1]).toMatchObject({
      cwd: '/repo',
      maxStdoutBytes: 128 * 1024 * 1024,
    });
  });

  it('passes --ignore-submodules=none so ignore-configured submodules stay visible (#2463 review)', async () => {
    runGitMock.mockImplementation(async (args: readonly string[]) => {
      if (args[0] === 'status') {
        return {
          stdout: ['# branch.oid abcdef', '# branch.head main', ''].join('\0'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'rev-parse') {
        return { stdout: `/repo/.git/${args.at(-1) ?? 'marker'}\n`, stderr: '', exitCode: 0 };
      }
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    });

    await readStatus(scope);

    const statusCall = runGitMock.mock.calls.find(([args]) => (args as readonly string[])[0] === 'status');
    expect(statusCall?.[0]).toContain('--ignore-submodules=none');
  });

  it('records porcelain v2 head and index object oids while ignoring zero oids and submodules', () => {
    const status = parsePorcelainV2Status(
      [
        '1 MM N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 src/app.ts',
        '1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 3333333333333333333333333333333333333333 src/new.ts',
        '1 D. N... 100644 000000 000000 4444444444444444444444444444444444444444 0000000000000000000000000000000000000000 src/del.ts',
        '2 R. N... 100644 100644 100644 5555555555555555555555555555555555555555 6666666666666666666666666666666666666666 R100 src/renamed.ts',
        'src/old.ts',
        'u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc conflict.txt',
        '1 M. SC.. 160000 160000 160000 7777777777777777777777777777777777777777 8888888888888888888888888888888888888888 vendor/sub',
        '',
      ].join('\0'),
      scope,
    );

    const oids = getPorcelainObjectOids(status);
    expect(oids?.get('src/app.ts')).toEqual({
      headOid: '1111111111111111111111111111111111111111',
      indexOid: '2222222222222222222222222222222222222222',
    });
    expect(oids?.get('src/new.ts')).toEqual({
      headOid: null,
      indexOid: '3333333333333333333333333333333333333333',
    });
    expect(oids?.get('src/del.ts')).toEqual({
      headOid: '4444444444444444444444444444444444444444',
      indexOid: null,
    });
    expect(oids?.get('src/renamed.ts')).toEqual({
      headOid: '5555555555555555555555555555555555555555',
      indexOid: '6666666666666666666666666666666666666666',
    });
    expect(oids?.get('conflict.txt')).toEqual({
      headOid: 'aaaaaaa',
      indexOid: 'ccccccc',
    });
    expect(oids?.has('vendor/sub')).toBe(false);
  });

  it('reads in-progress markers directly from a local .git directory without spawning git', async () => {
    const repo = await makeTempDir('cindy-status-direct-');
    const gitDir = path.join(repo, '.git');
    await fs.mkdir(path.join(gitDir, 'rebase-merge'), { recursive: true });
    await fs.writeFile(path.join(gitDir, 'MERGE_HEAD'), 'deadbeef\n');
    await fs.writeFile(path.join(gitDir, 'SQUASH_MSG'), 'squash\n');

    const states = await readInProgressState(repo);

    expect(runGitMock).not.toHaveBeenCalled();
    expect(states).toEqual([
      { kind: 'merge', marker: 'MERGE_HEAD', path: path.join(gitDir, 'MERGE_HEAD') },
      { kind: 'rebase', marker: 'rebase-merge', path: path.join(gitDir, 'rebase-merge') },
      { kind: 'squash', marker: 'SQUASH_MSG', path: path.join(gitDir, 'SQUASH_MSG') },
    ]);
  });

  it('ignores orphan REBASE_HEAD while still reporting active rebase-merge and rebase-apply', async () => {
    const repo = await makeTempDir('cindy-status-orphan-rebase-');
    const gitDir = path.join(repo, '.git');
    await fs.mkdir(gitDir, { recursive: true });
    await fs.writeFile(path.join(gitDir, 'REBASE_HEAD'), 'deadbeef\n');

    expect(await readInProgressState(repo)).toEqual([]);

    await fs.mkdir(path.join(gitDir, 'rebase-merge'), { recursive: true });
    expect(await readInProgressState(repo)).toEqual([
      { kind: 'rebase', marker: 'rebase-merge', path: path.join(gitDir, 'rebase-merge') },
    ]);

    await fs.rm(path.join(gitDir, 'rebase-merge'), { recursive: true, force: true });
    await fs.mkdir(path.join(gitDir, 'rebase-apply'), { recursive: true });
    expect(await readInProgressState(repo)).toEqual([
      { kind: 'rebase', marker: 'rebase-apply', path: path.join(gitDir, 'rebase-apply') },
    ]);
    expect(runGitMock).not.toHaveBeenCalled();
  });

  it('resolves linked worktree gitfiles with both relative and absolute gitdir targets without spawning git', async () => {
    const base = await makeTempDir('cindy-status-worktree-');
    const mainGitDir = path.join(base, 'main', '.git', 'worktrees', 'wt-rel');
    const relWorktree = path.join(base, 'wt-rel');
    await fs.mkdir(mainGitDir, { recursive: true });
    await fs.mkdir(relWorktree, { recursive: true });
    await fs.writeFile(path.join(relWorktree, '.git'), 'gitdir: ../main/.git/worktrees/wt-rel\n');
    await fs.writeFile(path.join(mainGitDir, 'CHERRY_PICK_HEAD'), 'abcdef\n');

    const absGitDir = path.join(base, 'main', '.git', 'worktrees', 'wt-abs');
    const absWorktree = path.join(base, 'wt-abs');
    await fs.mkdir(absGitDir, { recursive: true });
    await fs.mkdir(absWorktree, { recursive: true });
    await fs.writeFile(path.join(absWorktree, '.git'), `gitdir: ${absGitDir.replace(/\\/g, '/')}\r\n`);
    await fs.mkdir(path.join(absGitDir, 'rebase-apply'), { recursive: true });

    const relStates = await readInProgressState(relWorktree);
    const absStates = await readInProgressState(absWorktree);

    expect(runGitMock).not.toHaveBeenCalled();
    expect(relStates).toEqual([
      { kind: 'cherry-pick', marker: 'CHERRY_PICK_HEAD', path: path.join(mainGitDir, 'CHERRY_PICK_HEAD') },
    ]);
    expect(absStates).toEqual([
      { kind: 'rebase', marker: 'rebase-apply', path: path.join(absGitDir, 'rebase-apply') },
    ]);
  });

  it('falls back to one batched rev-parse call when gitfile is malformed or GIT_DIR is overridden', async () => {
    const base = await makeTempDir('cindy-status-fallback-');
    const customGitDir = path.join(base, 'custom-gitdir');
    await fs.mkdir(customGitDir, { recursive: true });
    await fs.writeFile(path.join(customGitDir, 'MERGE_HEAD'), 'deadbeef\n');

    const malformedRepo = path.join(base, 'malformed');
    await fs.mkdir(malformedRepo, { recursive: true });
    await fs.writeFile(path.join(malformedRepo, '.git'), 'not-a-gitdir-header\n');

    runGitMock.mockImplementation(async (args: readonly string[]) => {
      const markers = args.filter((_, idx) => args[idx - 1] === '--git-path');
      return {
        stdout: `${markers.map((marker) => path.join(customGitDir, marker)).join('\n')}\n`,
        stderr: '',
        exitCode: 0,
      };
    });

    const malformedStates = await readInProgressState(malformedRepo);
    expect(runGitMock).toHaveBeenCalledTimes(1);
    expect(runGitMock.mock.calls[0]?.[0]).toEqual([
      'rev-parse',
      '--git-path', 'MERGE_HEAD',
      '--git-path', 'rebase-merge',
      '--git-path', 'rebase-apply',
      '--git-path', 'CHERRY_PICK_HEAD',
      '--git-path', 'SQUASH_MSG',
    ]);
    expect(malformedStates).toEqual([
      { kind: 'merge', marker: 'MERGE_HEAD', path: path.join(customGitDir, 'MERGE_HEAD') },
    ]);

    runGitMock.mockClear();
    const realRepo = path.join(base, 'env-override');
    await fs.mkdir(path.join(realRepo, '.git'), { recursive: true });
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = customGitDir;
    try {
      const envStates = await readInProgressState(realRepo);
      expect(runGitMock).toHaveBeenCalledTimes(1);
      expect(envStates).toEqual([
        { kind: 'merge', marker: 'MERGE_HEAD', path: path.join(customGitDir, 'MERGE_HEAD') },
      ]);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  });

  it('scopes readFileStatus to literal target pathspecs without querying in-progress state', async () => {
    runGitMock.mockResolvedValue({
      stdout: [
        '# branch.oid abcdef',
        '# branch.head main',
        '2 R. N... 100644 100644 100644 1111111 2222222 R100 src/new.ts',
        'src/old.ts',
        '',
      ].join('\0'),
      stderr: '',
      exitCode: 0,
    });

    const status = await readFileStatus(scope, { path: 'src/new.ts', oldPath: 'src/old.ts' });

    expect(runGitMock).toHaveBeenCalledTimes(1);
    expect(runGitMock.mock.calls[0]?.[0]).toEqual([
      'status',
      '--porcelain=2',
      '-z',
      '--branch',
      '--renames',
      '--untracked-files=all',
      '--ignore-submodules=none',
      '--',
      ':(top,literal)src/old.ts',
      ':(top,literal)src/new.ts',
    ]);
    expect(status.scope.branch).toBe('main');
    expect(status.files[0]).toMatchObject({ path: 'src/new.ts', oldPath: 'src/old.ts', indexStatus: 'renamed' });
  });

  it('recovers staged rename origin and head OID when readFileStatus omits oldPath', async () => {
    runGitMock
      .mockResolvedValueOnce({
        stdout: [
          '# branch.oid abcdef1234567890abcdef1234567890abcdef12',
          '# branch.head main',
          '1 AM N... 000000 100644 100644 0000000000000000000000000000000000000000 2222222222222222222222222222222222222222 src/new.ts',
          '',
        ].join('\0'),
        stderr: '',
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout: [
          ':100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 R090',
          'src/old.ts',
          'src/new.ts',
          '',
        ].join('\0'),
        stderr: '',
        exitCode: 0,
      });

    const status = await readFileStatus(scope, { path: 'src/new.ts', oldPath: null });

    expect(runGitMock).toHaveBeenCalledTimes(2);
    expect(runGitMock.mock.calls[1]?.[0]).toEqual([
      'diff',
      '--cached',
      '--raw',
      '--no-abbrev',
      '--no-ext-diff',
      '-z',
      '-M',
      '--ignore-submodules=none',
      '--diff-filter=RC',
    ]);
    expect(status.files[0]).toMatchObject({
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      indexStatus: 'renamed',
      worktreeStatus: 'modified',
      rawXY: 'RM',
    });
    expect(getPorcelainObjectOids(status)?.get('src/new.ts')).toEqual({
      headOid: '1111111111111111111111111111111111111111',
      indexOid: '2222222222222222222222222222222222222222',
    });
  });

  it('skips rename origin lookup for unborn repos and non-added files when oldPath is omitted', async () => {
    runGitMock
      .mockResolvedValueOnce({
        stdout: [
          '# branch.oid (initial)',
          '# branch.head main',
          '1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 2222222222222222222222222222222222222222 src/first.ts',
          '',
        ].join('\0'),
        stderr: '',
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout: [
          '# branch.oid abcdef1234567890abcdef1234567890abcdef12',
          '# branch.head main',
          '1 M. N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 src/mod.ts',
          '',
        ].join('\0'),
        stderr: '',
        exitCode: 0,
      });

    const unbornStatus = await readFileStatus(scope, { path: 'src/first.ts', oldPath: null });
    const modifiedStatus = await readFileStatus(scope, { path: 'src/mod.ts', oldPath: null });

    expect(runGitMock).toHaveBeenCalledTimes(2);
    expect(unbornStatus.files[0]).toMatchObject({ path: 'src/first.ts', oldPath: null, indexStatus: 'added' });
    expect(modifiedStatus.files[0]).toMatchObject({ path: 'src/mod.ts', oldPath: null, indexStatus: 'modified' });
  });
});
