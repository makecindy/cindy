import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

import { TestDirectoryTemplate } from '../../../test/vitest/testDirectoryTemplate';
import { readDiffs, readFileDiff } from '../diffReader';
import { runGit, withGitReviewDispatchCheck } from '../gitRunner';
import { createReviewWriteCommands, parseTargets } from '../reviewWriteCommandsCore';
import { applyFileBatch, applyHunkSelection, discardFile, GitReviewStageError } from '../stageOps';
import { readStatus } from '../statusReader';
import type { DiffSelection, FileDiff, ReviewDiffReadOptions, ReviewFileTarget, ReviewScope } from '../types';

let repoPath: string;

const canLinkFile = (() => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'git-review-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fsSync.writeFileSync(target, 'probe');
    fsSync.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
})();

const repoTemplate = new TestDirectoryTemplate('xdt-git-review-stage-', async (dir) => {
  await runGit(['init'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@xdt.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'XDT Test'], { cwd: dir });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'file.txt'), 'one\ntwo\nthree\n');
  await runGit(['add', 'file.txt'], { cwd: dir });
  await runGit(['commit', '--no-gpg-sign', '-m', 'seed'], { cwd: dir });
});

function scope(): ReviewScope {
  return {
    sessionId: 's1',
    workdir: repoPath,
    worktreePath: repoPath,
    workingDir: repoPath,
    repoRoot: repoPath,
    branch: 'main',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'worktree',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
}

async function status() {
  return readStatus(scope());
}

async function diffs(options: ReviewDiffReadOptions = {}) {
  const current = await status();
  return readDiffs(current.scope, current, options);
}

function target(diff: FileDiff): ReviewFileTarget {
  return { path: diff.path, oldPath: diff.oldPath, source: diff.source === 'staged' ? 'staged' : 'unstaged' };
}

function selectLines(diff: FileDiff, count = 1): DiffSelection {
  const hunk = diff.hunks[0];
  return { lines: [{ hunkIndex: hunk.index, lineIndices: hunk.selectableLines.slice(0, count) }] };
}

function selectHunk(diff: FileDiff): DiffSelection {
  const hunk = diff.hunks[0];
  return { lines: [{ hunkIndex: hunk.index, lineIndices: hunk.selectableLines }] };
}

async function stageRenameThenModify(): Promise<void> {
  await runGit(['mv', 'file.txt', 'renamed.txt'], { cwd: repoPath });
  await runGit(['add', '-A'], { cwd: repoPath });
  await fs.writeFile(path.join(repoPath, 'renamed.txt'), 'one\nTWO\nthree\n');
}

async function seedWhitespaceFixture(): Promise<void> {
  await fs.writeFile(path.join(repoPath, 'file.txt'), [
    'one',
    'alpha',
    'keep = 1;',
    'beta',
    'gamma',
    'delta',
    'omega',
    '',
  ].join('\n'));
  await runGit(['add', 'file.txt'], { cwd: repoPath });
  await runGit(['commit', '--no-gpg-sign', '-m', 'whitespace fixture'], { cwd: repoPath });
}

async function writeSubstantiveAndWhitespaceChanges(): Promise<void> {
  await fs.writeFile(path.join(repoPath, 'file.txt'), [
    'one',
    'alpha',
    'keep = 2;',
    '  beta',
    'gamma',
    'delta',
    'omega',
    '',
  ].join('\n'));
}

async function tryCreateDirSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath, 'dir');
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') return false;
    throw err;
  }
}

beforeEach(async () => {
  repoPath = await repoTemplate.createCopy();
});

afterEach(async () => {
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(async () => {
  await repoTemplate.dispose();
});

describe('git-review stageOps', () => {
  it('stages and unstages whole files', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\nTWO\nthree\n');
    let current = await status();
    let summary = await applyFileBatch(scope(), current, 'stage', [target((await diffs()).unstaged[0])]);
    expect(summary.failed).toHaveLength(0);
    expect((await status()).stagedCount).toBe(1);

    current = await status();
    summary = await applyFileBatch(scope(), current, 'unstage', [target((await diffs()).staged[0])]);
    expect(summary.failed).toHaveLength(0);
    expect((await status()).stagedCount).toBe(0);
    expect((await status()).unstagedCount).toBe(1);
  });

  it('stages and unstages hunks in the correct direction without losing worktree changes', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\ntwo\nthree\n');
    let current = await status();
    const unstaged = (await diffs()).unstaged[0];
    await applyHunkSelection(scope(), current, 'stage', unstaged, selectHunk(unstaged));
    expect((await runGit(['diff', '--cached', '--', 'file.txt'], { cwd: repoPath })).stdout).toContain('+ONE');

    current = await status();
    const staged = (await diffs()).staged[0];
    await applyHunkSelection(scope(), current, 'unstage', staged, selectHunk(staged));
    expect((await runGit(['diff', '--cached', '--', 'file.txt'], { cwd: repoPath })).stdout).toBe('');
    expect((await runGit(['diff', '--', 'file.txt'], { cwd: repoPath })).stdout).toContain('+ONE');
  });

  it('stages substantive hunks without dropping hidden whitespace-only edits', async () => {
    await seedWhitespaceFixture();
    await writeSubstantiveAndWhitespaceChanges();

    const current = await status();
    const unstaged = (await diffs({ ignoreWhitespace: true })).unstaged[0];
    expect(unstaged.hunks).toHaveLength(1);
    await applyHunkSelection(scope(), current, 'stage', unstaged, selectHunk(unstaged), { ignoreWhitespace: true });

    expect((await runGit(['diff', '--cached', '--', 'file.txt'], { cwd: repoPath })).stdout).toContain('+keep = 2;');
    const afterStageWorktree = (await runGit(['diff', '--', 'file.txt'], { cwd: repoPath })).stdout;
    expect(afterStageWorktree).not.toContain('+keep = 2;');
    expect(afterStageWorktree).toContain('+  beta');
  });

  it('unstages substantive hunks without dropping hidden whitespace-only edits', async () => {
    await seedWhitespaceFixture();
    await writeSubstantiveAndWhitespaceChanges();
    await runGit(['add', 'file.txt'], { cwd: repoPath });

    const current = await status();
    const staged = (await diffs({ ignoreWhitespace: true })).staged[0];
    await applyHunkSelection(scope(), current, 'unstage', staged, selectHunk(staged), { ignoreWhitespace: true });

    const cachedWhitespaceOnly = (await runGit(['diff', '--cached', '--', 'file.txt'], { cwd: repoPath })).stdout;
    expect(cachedWhitespaceOnly).not.toContain('+keep = 2;');
    expect(cachedWhitespaceOnly).toContain('+  beta');
    const worktree = (await runGit(['diff', '--', 'file.txt'], { cwd: repoPath })).stdout;
    expect(worktree).toContain('+keep = 2;');
    expect(worktree).not.toContain('+  beta');
  });

  it('discards substantive hunks without dropping hidden whitespace-only edits', async () => {
    await seedWhitespaceFixture();
    await writeSubstantiveAndWhitespaceChanges();

    const current = await status();
    const unstaged = (await diffs({ ignoreWhitespace: true })).unstaged[0];
    await applyHunkSelection(scope(), current, 'discard', unstaged, selectHunk(unstaged), { ignoreWhitespace: true });

    const afterDiscard = await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8');
    expect(afterDiscard).toContain('keep = 1;');
    expect(afterDiscard).toContain('  beta');
    const remainingDiff = (await runGit(['diff', '--', 'file.txt'], { cwd: repoPath })).stdout;
    expect(remainingDiff).not.toContain('+keep = 2;');
    expect(remainingDiff).toContain('+  beta');
  });

  it('supports partial staging and partial/full unstaging of new files', async () => {
    await fs.writeFile(path.join(repoPath, 'new.txt'), 'one\ntwo\nthree\n');
    let current = await status();
    let diff = (await diffs()).unstaged.find((item) => item.path === 'new.txt')!;
    await applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff, 2));
    expect((await runGit(['show', ':new.txt'], { cwd: repoPath })).stdout).toBe('one\ntwo\n');

    current = await status();
    diff = (await diffs()).staged.find((item) => item.path === 'new.txt')!;
    await applyHunkSelection(scope(), current, 'unstage', diff, selectLines(diff, 1));
    expect((await runGit(['show', ':new.txt'], { cwd: repoPath })).stdout).toBe('two\n');

    current = await status();
    diff = (await diffs()).staged.find((item) => item.path === 'new.txt')!;
    await applyHunkSelection(scope(), current, 'unstage', diff, selectLines(diff, 1));
    await expect(runGit(['show', ':new.txt'], { cwd: repoPath })).rejects.toThrow();
  });

  it('rejects untracked discard when an intermediate directory becomes an outside symlink', async () => {
    await fs.mkdir(path.join(repoPath, 'new-dir'));
    await fs.writeFile(path.join(repoPath, 'new-dir', 'file.txt'), 'inside\n');
    const current = await status();
    const staleTarget = current.files.find((file) => file.path === 'new-dir/file.txt');
    if (!staleTarget) throw new Error('missing stale untracked target');
    const outsideDir = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-outside-discard`);
    await fs.mkdir(outsideDir);
    const outsideFile = path.join(outsideDir, 'file.txt');
    await fs.writeFile(outsideFile, 'outside\n');
    await fs.rm(path.join(repoPath, 'new-dir'), { recursive: true, force: true });
    const linked = await tryCreateDirSymlink(outsideDir, path.join(repoPath, 'new-dir'));
    if (!linked) {
      await fs.rm(outsideDir, { recursive: true, force: true });
      return;
    }

    try {
      const summary = await applyFileBatch(scope(), current, 'discard', [{
        path: staleTarget.path,
        oldPath: staleTarget.oldPath,
        source: 'unstaged',
      }]);

      expect(summary.succeeded).toEqual([]);
      expect(summary.failed[0]).toMatchObject({
        path: 'new-dir/file.txt',
      });
      expect(summary.failed[0]?.error).toContain('outside repository');
      await expect(fs.readFile(outsideFile, 'utf8')).resolves.toBe('outside\n');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('stages renamed files without staging a new file at the old path', async () => {
    await runGit(['mv', 'file.txt', 'renamed.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'new occupant\n');
    const current = await status();
    const diff = (await diffs()).staged.find((item) => item.path === 'renamed.txt')!;

    await applyFileBatch(scope(), current, 'stage', [target(diff)]);

    const next = await status();
    const oldPath = next.files.find((file) => file.path === 'file.txt');
    expect(oldPath?.isUntracked).toBe(true);
    expect(next.files.find((file) => file.path === 'renamed.txt')?.indexStatus).toBe('renamed');
  });

  it('continues section batches after stale targets and reports partial completion', async () => {
    await fs.writeFile(path.join(repoPath, 'first.txt'), 'first\n');
    await fs.writeFile(path.join(repoPath, 'third.txt'), 'third\n');
    const current = await status();
    const summary = await applyFileBatch(scope(), current, 'stage', [
      { path: 'first.txt', oldPath: null, source: 'unstaged' },
      { path: 'missing.txt', oldPath: null, source: 'unstaged' },
      { path: 'third.txt', oldPath: null, source: 'unstaged' },
    ]);

    expect(summary.succeeded).toEqual(['first.txt', 'third.txt']);
    expect(summary.failed[0].path).toBe('missing.txt');
    expect(summary.failed[0].error).toContain('diff is stale');
    expect(summary.partial).toBe(true);
    const next = await status();
    expect(next.files.find((file) => file.path === 'first.txt')?.indexStatus).toBe('added');
    expect(next.files.find((file) => file.path === 'third.txt')?.indexStatus).toBe('added');
  });

  it('rejects stale staged and unstaged whole-file targets', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\ntwo\nthree\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    let current = await status();
    await expect(applyFileBatch(scope(), current, 'stage', [
      { path: 'file.txt', oldPath: null, source: 'unstaged' },
    ])).resolves.toMatchObject({
      failed: [{ path: 'file.txt', error: expect.stringContaining('diff is stale') }],
    });

    await runGit(['reset', '-q', 'HEAD', '--', 'file.txt'], { cwd: repoPath });
    current = await status();
    await expect(applyFileBatch(scope(), current, 'unstage', [
      { path: 'file.txt', oldPath: null, source: 'staged' },
    ])).resolves.toMatchObject({
      failed: [{ path: 'file.txt', error: expect.stringContaining('diff is stale') }],
    });
  });

  it('discards unstaged file changes while preserving staged changes on the same path', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\ntwo\nthree\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\nTWO\nthree\n');

    const current = await status();
    const unstaged = (await diffs()).unstaged[0];
    const summary = await applyFileBatch(scope(), current, 'discard', [target(unstaged)]);

    expect(summary.failed).toHaveLength(0);
    expect((await runGit(['diff', '--', 'file.txt'], { cwd: repoPath })).stdout).toBe('');
    expect((await runGit(['diff', '--cached', '--', 'file.txt'], { cwd: repoPath })).stdout).toContain('+ONE');
    expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('ONE\ntwo\nthree\n');
  });

  it('discards unstaged edits on top of a staged rename without touching the rename', async () => {
    await stageRenameThenModify();

    const current = await status();
    const unstaged = (await diffs()).unstaged.find((item) => item.path === 'renamed.txt')!;
    expect(unstaged.oldPath).toBe('file.txt');
    expect(unstaged.status).toBe('modified');
    const summary = await applyFileBatch(scope(), current, 'discard', [target(unstaged)]);

    expect(summary.failed).toHaveLength(0);
    expect((await runGit(['diff', '--', 'renamed.txt'], { cwd: repoPath })).stdout).toBe('');
    expect(await fs.readFile(path.join(repoPath, 'renamed.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    const cached = (await runGit(['diff', '--cached', '--', 'file.txt', 'renamed.txt'], { cwd: repoPath })).stdout;
    expect(cached).toContain('rename from file.txt');
    expect(cached).toContain('rename to renamed.txt');
  });

  it('stages hunk and whole-file edits on top of a staged rename via the current path', async () => {
    await stageRenameThenModify();
    let current = await status();
    let unstaged = (await diffs()).unstaged.find((item) => item.path === 'renamed.txt')!;
    await applyHunkSelection(scope(), current, 'stage', unstaged, selectHunk(unstaged));

    expect((await runGit(['show', ':renamed.txt'], { cwd: repoPath })).stdout).toBe('one\nTWO\nthree\n');
    expect((await runGit(['diff', '--', 'renamed.txt'], { cwd: repoPath })).stdout).toBe('');

    await runGit(['reset', '--hard', 'HEAD'], { cwd: repoPath });
    await stageRenameThenModify();
    current = await status();
    unstaged = (await diffs()).unstaged.find((item) => item.path === 'renamed.txt')!;
    const summary = await applyFileBatch(scope(), current, 'stage', [target(unstaged)]);

    expect(summary.failed).toHaveLength(0);
    expect((await runGit(['show', ':renamed.txt'], { cwd: repoPath })).stdout).toBe('one\nTWO\nthree\n');
    expect((await runGit(['diff', '--', 'renamed.txt'], { cwd: repoPath })).stdout).toBe('');
  });

  it.each(['loose.txt', 'nested/subdir/loose.txt'])('discards untracked files by deleting %s from the worktree', async (gitPath) => {
    const loosePath = path.join(repoPath, ...gitPath.split('/'));
    await fs.mkdir(path.dirname(loosePath), { recursive: true });
    await fs.writeFile(loosePath, 'loose\n');

    const current = await status();
    const unstaged = (await diffs()).unstaged.find((item) => item.path === gitPath)!;
    const summary = await applyFileBatch(scope(), current, 'discard', [target(unstaged)]);

    expect(summary.failed).toHaveLength(0);
    await expect(fs.access(loosePath)).rejects.toThrow();
    expect((await status()).files.find((file) => file.path === gitPath)).toBeUndefined();
  });

  it('discards a read-only untracked file', async () => {
    const roPath = path.join(repoPath, 'readonly-loose.txt');
    await fs.writeFile(roPath, 'readonly\n');
    await fs.chmod(roPath, 0o444);
    try {
      const current = await status();
      const summary = await applyFileBatch(scope(), current, 'discard', [
        { path: 'readonly-loose.txt', oldPath: null, source: 'unstaged' },
      ]);
      expect(summary.failed).toHaveLength(0);
      expect(summary.succeeded).toEqual(['readonly-loose.txt']);
      await expect(fs.access(roPath)).rejects.toThrow();
    } finally {
      await fs.chmod(roPath, 0o666).catch(() => {});
    }
  });

  it('discards a read-only hard link without clearing ReadOnly on the remaining sibling link', async () => {
    const linkPath = path.join(repoPath, 'readonly-link-a.txt');
    const siblingPath = path.join(repoPath, 'readonly-link-b.txt');
    await fs.writeFile(linkPath, 'shared-readonly\n');
    await fs.link(linkPath, siblingPath);
    await fs.chmod(linkPath, 0o444);
    try {
      const current = await status();
      const summary = await applyFileBatch(scope(), current, 'discard', [
        { path: 'readonly-link-a.txt', oldPath: null, source: 'unstaged' },
      ]);
      expect(summary.failed).toHaveLength(0);
      await expect(fs.access(linkPath)).rejects.toThrow();
      const siblingStat = await fs.stat(siblingPath);
      expect(siblingStat.mode & 0o222).toBe(0);
      await expect(fs.readFile(siblingPath, 'utf8')).resolves.toBe('shared-readonly\n');
    } finally {
      await fs.chmod(linkPath, 0o666).catch(() => {});
      await fs.chmod(siblingPath, 0o666).catch(() => {});
    }
  });

  it.skipIf(process.platform !== 'win32')('reports a dedicated error when a Windows untracked file is held open for writing', async () => {
    const lockedPath = path.join(repoPath, 'locked-loose.txt');
    await fs.writeFile(lockedPath, 'locked\n');
    const handle = await fs.open(lockedPath, 'r+');
    try {
      const current = await status();
      const summary = await applyFileBatch(scope(), current, 'discard', [
        { path: 'locked-loose.txt', oldPath: null, source: 'unstaged' },
      ]);

      expect(summary.succeeded).toEqual([]);
      expect(summary.failed[0]).toMatchObject({ path: 'locked-loose.txt' });
      expect(summary.failed[0]?.error).toBe('cannot discard file: it is in use, read-only, or you do not have permission to delete it');
      expect(summary.failed[0]?.error).not.toContain('outside repository');
      await expect(fs.readFile(lockedPath, 'utf8')).resolves.toBe('locked\n');
    } finally {
      await handle.close();
    }
  });

  it('rejects untracked discard when an intermediate directory is replaced with a junction', async () => {
    const nestedDir = path.join(repoPath, 'junc-dir');
    await fs.mkdir(nestedDir);
    await fs.writeFile(path.join(nestedDir, 'file.txt'), 'inside\n');
    const current = await status();
    const outsideDir = path.join(path.dirname(repoPath), `${path.basename(repoPath)}-outside-junc`);
    await fs.mkdir(outsideDir);
    const outsideFile = path.join(outsideDir, 'file.txt');
    await fs.writeFile(outsideFile, 'outside\n');
    await fs.rm(nestedDir, { recursive: true, force: true });
    await fs.symlink(outsideDir, nestedDir, 'junction');

    try {
      const summary = await applyFileBatch(scope(), current, 'discard', [
        { path: 'junc-dir/file.txt', oldPath: null, source: 'unstaged' },
      ]);
      expect(summary.succeeded).toEqual([]);
      expect(summary.failed[0]?.error).toContain('outside repository');
      await expect(fs.readFile(outsideFile, 'utf8')).resolves.toBe('outside\n');
    } finally {
      await fs.rmdir(nestedDir).catch(() => {});
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects discard writes while the repository is unborn', async () => {
    await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-git-review-stage-empty-'));
    await runGit(['init'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'loose.txt'), 'loose\n');

    const current = await status();
    expect(current.writeDisabledReasons).toContain('unborn');
    await expect(applyFileBatch(scope(), current, 'discard', [
      { path: 'loose.txt', oldPath: null, source: 'unstaged' },
    ])).rejects.toThrow(GitReviewStageError);
  });

  it('rejects partial staged rename+modified diffs', async () => {
    await runGit(['mv', 'file.txt', 'renamed.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'renamed.txt'), 'ONE\ntwo\nthree\n');
    await runGit(['add', '-A'], { cwd: repoPath });
    const current = await status();
    const diff = (await diffs()).staged.find((item) => item.path === 'renamed.txt')!;

    await expect(applyHunkSelection(scope(), current, 'unstage', diff, selectLines(diff))).rejects.toThrow(GitReviewStageError);
  });

  it.skipIf(!canLinkFile)('rejects partial typechange staging while whole-file staging remains valid', async () => {
    await runGit(['config', 'core.symlinks', 'true'], { cwd: repoPath });
    await fs.rm(path.join(repoPath, 'file.txt'));
    await fs.symlink('target.txt', path.join(repoPath, 'file.txt'));

    const current = await status();
    const diff = (await diffs()).unstaged.find((item) => item.path === 'file.txt')!;
    expect(diff.mode).toMatchObject({ old: '100644', new: '120000' });
    await expect(applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff))).rejects.toThrow(GitReviewStageError);

    const summary = await applyFileBatch(scope(), current, 'stage', [target(diff)]);
    expect(summary.failed).toHaveLength(0);
    expect((await runGit(['ls-files', '-s', '--', 'file.txt'], { cwd: repoPath })).stdout).toMatch(/^120000 /);
  });

  it('rejects stale patches after the diff changes', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\ntwo\nthree\n');
    const current = await status();
    const diff = (await diffs()).unstaged[0];
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\nTWO\nthree\n');

    await expect(applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff))).rejects.toMatchObject({
      kind: 'stale',
    });
  });

  it('rejects stale discard patches after the diff changes', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\ntwo\nthree\n');
    const current = await status();
    const diff = (await diffs()).unstaged[0];
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'ONE\nTWO\nthree\n');

    await expect(applyHunkSelection(scope(), current, 'discard', diff, selectLines(diff))).rejects.toMatchObject({
      kind: 'stale',
    });
  });

  it('rejects binary and large text partial staging', async () => {
    await fs.writeFile(path.join(repoPath, 'bin.dat'), Buffer.from([0, 1, 2, 0]));
    await runGit(['add', 'bin.dat'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'binary'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'bin.dat'), Buffer.from([0, 1, 3, 0]));
    let current = await status();
    let file = current.files.find((item) => item.path === 'bin.dat')!;
    let diff = await readFileDiff(current.scope, 'unstaged', file);
    await expect(applyHunkSelection(scope(), current, 'stage', diff, { lines: [{ hunkIndex: 0, lineIndices: [0] }] })).rejects.toThrow(GitReviewStageError);

    const large = `${'x'.repeat(5 * 1024 * 1024)}\n`;
    await fs.writeFile(path.join(repoPath, 'large.txt'), 'seed\n');
    await runGit(['add', 'large.txt'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'large seed'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'large.txt'), large);
    current = await status();
    file = current.files.find((item) => item.path === 'large.txt')!;
    diff = await readFileDiff(current.scope, 'unstaged', file);
    await expect(applyHunkSelection(scope(), current, 'stage', diff, { lines: [{ hunkIndex: 0, lineIndices: [0] }] })).rejects.toThrow(GitReviewStageError);
  });

  it('does not treat CRLF conversion warnings as failures', async () => {
    await runGit(['config', 'core.autocrlf', 'true'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'crlf.txt'), 'line\n');
    const current = await status();
    const diff = (await diffs()).unstaged.find((item) => item.path === 'crlf.txt')!;
    const summary = await applyFileBatch(scope(), current, 'stage', [target(diff)]);

    expect(summary.failed).toHaveLength(0);
    expect((await status()).files.find((file) => file.path === 'crlf.txt')?.indexStatus).toBe('added');
  });

  describe('discarding intent-to-add renames (.R and DR)', () => {
    const seedRenameFixtures = async () => {
      await runGit(['config', 'core.quotepath', 'false'], { cwd: repoPath });
      await fs.writeFile(path.join(repoPath, 'old.txt'), 'line1\nline2\nline3\nline4\nline5\n');
      await fs.writeFile(path.join(repoPath, 'other.txt'), 'other-a\nother-b\nother-c\n');
      await fs.writeFile(path.join(repoPath, '旧 文件.txt'), '第一行\n第二行\n第三行\n第四行\n');
      await runGit(['add', '--', 'old.txt', 'other.txt', '旧 文件.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed rename fixtures'], { cwd: repoPath });
    };

    const readFileState = async (relPath: string) => {
      try {
        const content = await fs.readFile(path.join(repoPath, ...relPath.split('/')), 'utf8');
        return { exists: true, bytes: Buffer.byteLength(content, 'utf8'), content };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { exists: false, bytes: 0, content: null };
        }
        throw err;
      }
    };

    const gitShortStatus = async () =>
      (await runGit(['-c', 'core.quotepath=false', 'status', '--short', '--untracked-files=all'], { cwd: repoPath })).stdout;

    const discardViaCommands = async (diff: FileDiff) => {
      const request = parseTargets({
        sessionId: 's1',
        targets: [{ path: diff.path, oldPath: diff.oldPath, source: 'unstaged' }],
      });
      const commands = createReviewWriteCommands({
        resolveScope: async () => scope(),
        readStatus,
        readDiffs,
      });
      return commands.runReviewFileStageOperation(request.sessionId, 'discard', request.targets);
    };

    it('restores old path and removes new path for a pure .R rename', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      expect(renameDiff.status).toBe('renamed');
      expect(renameDiff.oldPath).toBe('old.txt');

      const result = await discardViaCommands(renameDiff);
      expect(result.operation.succeeded).toEqual(['new.txt']);
      expect(result.operation.failed).toEqual([]);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 30, content: 'line1\nline2\nline3\nline4\nline5\n' });
      expect((await readFileState('new.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('');
    });

    it('discards unstaged edits on a renamed .R file and restores the index version at old path', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'line6-edited\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      expect(renameDiff.status).toBe('renamed');

      const result = await discardViaCommands(renameDiff);
      expect(result.operation.succeeded).toEqual(['new.txt']);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 30, content: 'line1\nline2\nline3\nline4\nline5\n' });
      expect((await readFileState('new.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('');
    });

    it('restores old path and removes moved path when renamed into a subdirectory', async () => {
      await seedRenameFixtures();
      await fs.mkdir(path.join(repoPath, 'sub', 'dir'), { recursive: true });
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'sub', 'dir', 'moved.txt'));
      await runGit(['add', '-N', '--', 'sub/dir/moved.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'sub/dir/moved.txt')!;
      expect(renameDiff.status).toBe('renamed');

      await discardViaCommands(renameDiff);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 30, content: 'line1\nline2\nline3\nline4\nline5\n' });
      expect((await readFileState('sub/dir/moved.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('');
    });

    it('keeps unstaged edits at old path untouched when both old and new paths have unstaged changes', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'line6-in-new\n');
      await fs.writeFile(path.join(repoPath, 'old.txt'), 'brand-new-old-content\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      expect(await gitShortStatus()).toBe(' A new.txt\n M old.txt\n');
      const newDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt') ?? null;
      expect(newDiff).toBeNull();
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 22, content: 'brand-new-old-content\n' });
    });

    it('restores staged edits at old path while preserving staged status after .R discard', async () => {
      await seedRenameFixtures();
      await fs.writeFile(path.join(repoPath, 'old.txt'), 'line1\nline2-staged\nline3\nline4\nline5\n');
      await runGit(['add', '--', 'old.txt'], { cwd: repoPath });
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'line6-unstaged\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      expect(renameDiff.status).toBe('renamed');

      await discardViaCommands(renameDiff);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 37, content: 'line1\nline2-staged\nline3\nline4\nline5\n' });
      expect((await readFileState('new.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('M  old.txt\n');
    });

    it('rejects a stale .R target via commands when old path is recreated after confirmation', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      await fs.writeFile(path.join(repoPath, 'old.txt'), 'recreated-old\n');

      const result = await discardViaCommands(renameDiff);
      expect(result.operation.succeeded).toEqual([]);
      expect(result.operation.failed).toHaveLength(1);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 14, content: 'recreated-old\n' });
      expect(await readFileState('new.txt')).toEqual({ exists: true, bytes: 30, content: 'line1\nline2\nline3\nline4\nline5\n' });
    });

    it('handles Chinese and space filenames in .R renames', async () => {
      await seedRenameFixtures();
      await fs.mkdir(path.join(repoPath, '子 目录'), { recursive: true });
      await fs.rename(path.join(repoPath, '旧 文件.txt'), path.join(repoPath, '子 目录', '新 文件.txt'));
      await runGit(['add', '-N', '--', '子 目录/新 文件.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === '子 目录/新 文件.txt')!;
      expect(renameDiff.status).toBe('renamed');
      expect(renameDiff.oldPath).toBe('旧 文件.txt');

      await discardViaCommands(renameDiff);
      expect(await readFileState('旧 文件.txt')).toEqual({ exists: true, bytes: 40, content: '第一行\n第二行\n第三行\n第四行\n' });
      expect((await readFileState('子 目录/新 文件.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('');
    });

    it('preserves staged deletion when discarding a DR rename onto a staged-deleted path', async () => {
      await seedRenameFixtures();
      await runGit(['rm', '--', 'other.txt'], { cwd: repoPath });
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'other.txt'));
      await runGit(['add', '-N', '--', 'other.txt'], { cwd: repoPath });

      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'other.txt')!;
      expect(renameDiff.status).toBe('renamed');
      expect(renameDiff.oldPath).toBe('old.txt');

      await discardViaCommands(renameDiff);
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 30, content: 'line1\nline2\nline3\nline4\nline5\n' });
      expect((await readFileState('other.txt')).exists).toBe(false);
      expect(await gitShortStatus()).toBe('D  other.txt\n');
    });

    it('refuses discardFile without touching files when old path becomes occupied after status read', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'unsaved-edit\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const current = await status();
      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      await fs.writeFile(path.join(repoPath, 'old.txt'), 'occupant-content\n');

      await expect(discardFile(scope(), current, target(renameDiff))).rejects.toMatchObject({ kind: 'stale' });
      expect(await readFileState('old.txt')).toEqual({ exists: true, bytes: 17, content: 'occupant-content\n' });
      expect(await readFileState('new.txt')).toEqual({
        exists: true,
        bytes: 43,
        content: 'line1\nline2\nline3\nline4\nline5\nunsaved-edit\n',
      });
    });

    it('refuses discardFile without touching files when status changes after confirmation', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'staged-after-confirm\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const current = await status();
      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      await runGit(['add', '--', 'new.txt'], { cwd: repoPath });

      await expect(discardFile(scope(), current, target(renameDiff))).rejects.toMatchObject({ kind: 'stale' });
      expect((await readFileState('old.txt')).exists).toBe(false);
      expect(await readFileState('new.txt')).toEqual({
        exists: true,
        bytes: 51,
        content: 'line1\nline2\nline3\nline4\nline5\nstaged-after-confirm\n',
      });
    });

    it('refuses without touching files when a file occupies the old parent directory', async () => {
      await seedRenameFixtures();
      await fs.mkdir(path.join(repoPath, 'dir'));
      await fs.writeFile(path.join(repoPath, 'dir', 'nested.txt'), 'n1\nn2\nn3\nn4\nn5\n');
      await runGit(['add', '--', 'dir/nested.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed nested'], { cwd: repoPath });
      await fs.rename(path.join(repoPath, 'dir', 'nested.txt'), path.join(repoPath, 'new.txt'));
      await fs.rmdir(path.join(repoPath, 'dir'));
      await fs.writeFile(path.join(repoPath, 'dir'), 'unrelated-notes\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const current = await status();
      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      await expect(discardFile(scope(), current, target(renameDiff))).rejects.toMatchObject({ kind: 'stale' });
      expect((await readFileState('dir')).content).toBe('unrelated-notes\n');
      expect((await readFileState('new.txt')).content).toBe('n1\nn2\nn3\nn4\nn5\n');
    });

    const seedEditedRename = async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'edited\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });
      const current = await status();
      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
      return (step: string, action: () => void) => {
        let ran = false;
        return withGitReviewDispatchCheck(
          (_cwd, args) => {
            if (ran || args[0] !== step) return;
            ran = true;
            action();
          },
          () => discardFile(scope(), current, target(renameDiff)),
        ).finally(() => expect(ran).toBe(true));
      };
    };
    const original = 'line1\nline2\nline3\nline4\nline5\n';
    const edited = original + 'edited\n';
    const indexLockExists = () => fsSync.existsSync(path.join(repoPath, '.git', 'index.lock'));
    const stagePatch = (content: string) => {
      const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoPath, input: content, encoding: 'utf8' }).trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${oid},new.txt`], { cwd: repoPath, stdio: 'ignore' });
    };

    it.each(['file', 'directory'])('does not overwrite a %s created at old path just before the restore', async (kind) => {
      const discardWith = await seedEditedRename();
      const oldFile = path.join(repoPath, 'old.txt');
      await expect(discardWith('checkout-index', () => {
        if (kind === 'directory') fsSync.mkdirSync(oldFile);
        fsSync.writeFileSync(kind === 'directory' ? path.join(oldFile, 'note.txt') : oldFile, 'just saved\n');
      })).rejects.toMatchObject({ kind: 'stale', message: 'refusing to overwrite existing file at old.txt' });
      expect((await readFileState(kind === 'directory' ? 'old.txt/note.txt' : 'old.txt')).content).toBe('just saved\n');
      expect((await readFileState('new.txt')).content).toBe(edited);
      expect(indexLockExists()).toBe(false);
    });

    it.each(['another patch\n', ''])('refuses when %j is staged at new path before the index is locked', async (content) => {
      const discardWith = await seedEditedRename();
      await expect(discardWith('lock-index', () => stagePatch(content))).rejects.toMatchObject({ kind: 'stale' });
      expect((await runGit(['show', ':new.txt'], { cwd: repoPath })).stdout).toBe(content);
      expect((await readFileState('new.txt')).content).toBe(edited);
      expect((await readFileState('old.txt')).exists).toBe(false);
      expect(indexLockExists()).toBe(false);
    });

    it.each(['checkout-index', 'rm', 'commit-index'])('keeps other processes from staging at %s', async (step) => {
      const discardWith = await seedEditedRename();
      await discardWith(step, () => expect(() => stagePatch('another patch\n')).toThrow());
      expect((await readFileState('old.txt')).content).toBe(original);
      expect(await gitShortStatus()).toBe('');
      stagePatch('another patch\n');
      expect((await runGit(['show', ':new.txt'], { cwd: repoPath })).stdout).toBe('another patch\n');
    });

    it('keeps content that another process stages after the index is unlocked', async () => {
      const discardWith = await seedEditedRename();
      await discardWith('discard-untracked', () => execFileSync('git', ['add', '--', 'new.txt'], { cwd: repoPath, stdio: 'ignore' }));
      expect((await runGit(['show', ':new.txt'], { cwd: repoPath })).stdout).toBe(edited);
      expect((await readFileState('old.txt')).content).toBe(original);
    });

    it.each(['rm', 'commit-index', 'discard-untracked'])('keeps both files when it fails at %s', async (step) => {
      const discardWith = await seedEditedRename();
      await expect(discardWith(step, () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
      expect((await readFileState('old.txt')).content).toBe(original);
      expect((await readFileState('new.txt')).content).toBe(edited);
      expect(await gitShortStatus()).toBe(step === 'discard-untracked' ? '?? new.txt\n' : ' A new.txt\n');
      expect(indexLockExists()).toBe(false);
    });

    it('leaves files and the lock alone when another process holds the index lock', async () => {
      const discardWith = await seedEditedRename();
      const lockPath = path.join(repoPath, '.git', 'index.lock');
      await expect(discardWith('lock-index', () => fsSync.writeFileSync(lockPath, 'theirs'))).rejects.toThrow('git index is locked');
      expect(await fs.readFile(lockPath, 'utf8')).toBe('theirs');
      expect((await readFileState('old.txt')).exists).toBe(false);
      expect((await readFileState('new.txt')).content).toBe(edited);
    });

    it('recovers from the nested lock that a killed git command leaves behind', async () => {
      const discardWith = await seedEditedRename();
      const nestedLock = path.join(repoPath, '.git', 'index.lock.lock');
      await expect(discardWith('checkout-index', () => {
        fsSync.writeFileSync(nestedLock, '');
        throw new Error('timed out');
      })).rejects.toThrow('timed out');
      expect(fsSync.existsSync(nestedLock)).toBe(false);
      expect(indexLockExists()).toBe(false);
      await discardWith('lock-index', () => fsSync.writeFileSync(nestedLock, ''));
      expect((await readFileState('old.txt')).content).toBe(original);
      expect(await gitShortStatus()).toBe('');
    });

    it('discards a rename in a linked worktree with a split index', async () => {
      await seedRenameFixtures();
      const main = repoPath;
      const linked = path.join(main, 'linked');
      await runGit(['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: main });
      repoPath = linked;
      try {
        await runGit(['update-index', '--split-index'], { cwd: linked });
        await fs.rename(path.join(linked, 'old.txt'), path.join(linked, 'new.txt'));
        await runGit(['add', '-N', '--', 'new.txt'], { cwd: linked });
        const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;
        await discardFile(scope(), await status(), target(renameDiff));
        expect(await gitShortStatus()).toBe('');
        expect((await readFileState('old.txt')).content).toBe(original);
      } finally {
        repoPath = main;
      }
    });

    it('preserves new file intact when restoring old path fails mid-way', async () => {
      await seedRenameFixtures();
      await fs.rename(path.join(repoPath, 'old.txt'), path.join(repoPath, 'new.txt'));
      await fs.appendFile(path.join(repoPath, 'new.txt'), 'keep-on-failure\n');
      await runGit(['add', '-N', '--', 'new.txt'], { cwd: repoPath });

      const current = await status();
      const renameDiff = (await diffs()).unstaged.find((d) => d.path === 'new.txt')!;

      await expect(
        withGitReviewDispatchCheck(
          (_cwd, args) => {
            if (args[0] === 'checkout-index') {
              throw new GitReviewStageError('simulated restore failure');
            }
          },
          () => discardFile(scope(), current, target(renameDiff)),
        ),
      ).rejects.toThrow('simulated restore failure');

      expect((await readFileState('old.txt')).exists).toBe(false);
      expect(await readFileState('new.txt')).toEqual({
        exists: true,
        bytes: 46,
        content: 'line1\nline2\nline3\nline4\nline5\nkeep-on-failure\n',
      });
    });
  });
});
