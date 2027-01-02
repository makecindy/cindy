import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

import { TestDirectoryTemplate } from '../../../test/vitest/testDirectoryTemplate';
import { discardTargetFromDiff } from '../../../shared/gitReviewDiscardSnapshot';
import { readCappedFileDiff, readDiffs, readFileDiff } from '../diffReader';
import { GitRunError, runGit, runLocalGit, runLocalGitBuffer, withGitExecutionBackend, withGitReviewDispatchCheck } from '../gitRunner';
import { createReviewWriteCommands } from '../reviewWriteCommandsCore';
import { applyFileBatch, applyHunkSelection, GitReviewStageError } from '../stageOps';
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
  await runGit(['config', 'core.hooksPath', '.git/hooks'], { cwd: dir });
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

  it.each([
    ['stages a renamed file', 'stage', false],
    ['unstages a file', 'unstage', false],
    ['unstages a file when git restore is unavailable', 'unstage', true],
    ['discards a file', 'discard', false],
    ['stages a hunk', 'stage-hunk', false],
  ] as const)('%s while a hook background process keeps running', async (_name, action, restoreUnavailable) => {
    const renamed = action === 'stage';
    if (renamed) {
      await runGit(['mv', 'file.txt', 'renamed.txt'], { cwd: repoPath });
      await runGit(['reset', '-q'], { cwd: repoPath });
      await runGit(['add', '-N', 'renamed.txt'], { cwd: repoPath });
    } else {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\nTWO\nthree\n');
      if (action === 'unstage') await runGit(['add', 'file.txt'], { cwd: repoPath });
    }
    const diff = (await diffs())[action === 'unstage' ? 'staged' : 'unstaged'][0];
    const finished = path.join(repoPath, '.git', 'hook-finished');
    await fs.writeFile(path.join(repoPath, '.git', 'hooks', 'post-index-change'), `#!/bin/sh
(i=0; while [ ! -f .git/hook-release ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
touch .git/hook-finished) &
`, { mode: 0o755 });

    const commands = createReviewWriteCommands({ resolveScope: async () => scope(), readStatus, readDiffs });
    const { operation } = await withGitExecutionBackend({
      runBuffer: runLocalGitBuffer,
      run: async (args, opts) => {
        if (restoreUnavailable && args[0] === 'restore') {
          throw new GitRunError({ args, exitCode: 1, stdout: '', stderr: 'restore unavailable' });
        }
        return runLocalGit(args, opts);
      },
    }, async () => action === 'stage-hunk'
      ? commands.runReviewHunkStageOperation('s1', 'stage', diff, 0)
      : commands.runReviewFileStageOperation('s1', action, [target(diff)]));

    await expect(fs.access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(path.join(repoPath, '.git', 'hook-release'), '');
    await vi.waitFor(() => fs.access(finished), { timeout: 5_000 });
    expect(operation.failed).toEqual([]);
    const changed = (await runGit(['status', '--porcelain'], { cwd: repoPath })).stdout;
    expect(changed).toBe({
      stage: 'R  file.txt -> renamed.txt\n',
      unstage: ' M file.txt\n',
      discard: '',
      'stage-hunk': 'M  file.txt\n',
    }[action]);
  });

  it('reads diffs while a hook background process started by the index refresh keeps running', async () => {
    const file = path.join(repoPath, 'file.txt');
    await fs.writeFile(path.join(repoPath, 'other.txt'), 'other\n');
    await runGit(['add', 'other.txt'], { cwd: repoPath });
    await runGit(['commit', '-m', 'other'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'other.txt'), 'other\nadded\n');
    const before = await readStatus(scope());
    await fs.utimes(file, 1, 1);
    const started = path.join(repoPath, '.git', 'hook-started');
    const finished = path.join(repoPath, '.git', 'hook-finished');
    await fs.writeFile(path.join(repoPath, '.git', 'hooks', 'post-index-change'), `#!/bin/sh
touch .git/hook-started
(i=0; while [ ! -f .git/hook-release ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
touch .git/hook-finished) &
`, { mode: 0o755 });

    const { unstaged } = await readDiffs(scope(), before);

    await fs.access(started);
    await expect(fs.access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(path.join(repoPath, '.git', 'hook-release'), '');
    await vi.waitFor(() => fs.access(finished), { timeout: 5_000 });
    expect(unstaged).toMatchObject([{ path: 'other.txt', additions: 1, deletions: 0 }]);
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

  describe.each(['stage', 'unstage', 'discard'] as const)('%s of part of a file', (action) => {
    const block = (value: string) => ['begin', 'a', 'b', 'c', value, 'd', 'e', 'f', 'end'];
    const text = (...blocks: string[][]) => `${blocks.flat().join('\n')}\n`;

    async function applyPart(before: string | null, after: string | null, pick: (diff: FileDiff) => number[][]) {
      const filePath = path.join(repoPath, 'part.txt');
      if (before !== null) await fs.writeFile(filePath, before);
      await runGit(['add', '-A'], { cwd: repoPath });
      await runGit(['commit', '--allow-empty', '--no-gpg-sign', '-m', 'before'], { cwd: repoPath });
      if (after === null) await fs.rm(filePath);
      else await fs.writeFile(filePath, after);
      if (action === 'unstage') await runGit(['add', '-A'], { cwd: repoPath });
      const all = await diffs();
      const diff = (action === 'unstage' ? all.staged : all.unstaged).find((item) => item.path === 'part.txt')!;
      const lines = pick(diff).flatMap((lineIndices, hunkIndex) => (lineIndices.length ? [{ hunkIndex, lineIndices }] : []));
      await applyHunkSelection(scope(), await status(), action, diff, { lines });
      return action === 'discard'
        ? fs.readFile(filePath, 'utf8')
        : (await runGit(['show', ':part.txt'], { cwd: repoPath })).stdout;
    }

    const added = Array.from({ length: 9 }, (_, i) => `added ${i}`);
    const before = [block('old'), block('new'), block('old'), block('old'), block('old'), block('old')];
    const after = [added, block('old'), block('new'), block('new'), block('old'), block('new'), block('old')];

    it('changes the selected block, not an identical one elsewhere', async () => {
      const result = await applyPart(text(...before), text(...after), (diff) => [[], diff.hunks[1].selectableLines, []]);
      const [b1, b2, , b4, b5, b6] = before;
      expect(result).toBe(action === 'stage'
        ? text(b1, b2, block('new'), b4, b5, b6)
        : text(added, b1, b2, block('old'), b4, block('new'), b6));
    });

    it('changes several blocks that are not next to each other', async () => {
      const result = await applyPart(text(...before), text(...after), (diff) => [
        diff.hunks[0].selectableLines, [], diff.hunks[2].selectableLines,
      ]);
      const [b1, b2, , b4, , b6] = before;
      expect(result).toBe(action === 'stage'
        ? text(added, b1, b2, block('old'), b4, block('new'), b6)
        : text(b1, b2, block('new'), b4, block('old'), b6));
    });

    it('changes only the selected lines of a block', async () => {
      const result = await applyPart('a\nb\nc\nd\ne\n', 'a\nB\nc\nD\ne\n', () => [[4, 5]]);
      expect(result).toBe(action === 'stage' ? 'a\nb\nc\nD\ne\n' : 'a\nB\nc\nd\ne\n');
    });

    it('does not join lines when the file ended without a newline', async () => {
      const result = await applyPart('a\nb', 'a\nB\nc\n', () => [[action === 'stage' ? 3 : 1]]);
      expect(result).toBe(action === 'stage' ? 'a\nb\nc\n' : 'a\nb\nB\nc\n');
    });

    it('changes only the selected lines of a new file', async () => {
      const result = await applyPart(null, 'a\nb\na\nc\na\n', () => [[1, 3, 4]]);
      expect(result).toBe(action === 'stage' ? 'b\nc\na\n' : 'a\na\n');
    });

    it('changes only the selected lines of a deleted file', async () => {
      const result = await applyPart('a\nb\na\nc\na\n', null, () => [[1, 3, 4]]);
      expect(result).toBe(action === 'stage' ? 'a\na\n' : 'b\nc\na\n');
    });

    it('keeps the preceding newline when diff.context is 0 and only the trailing no-newline line is removed', async () => {
      await runGit(['config', 'diff.context', '0'], { cwd: repoPath });
      const result = action === 'stage'
        ? await applyPart('a\nb\nb', 'a\nb\nb\n', () => [[0]])
        : await applyPart('a\nb\nb\n', 'a\nb\nb', () => [[1]]);
      expect(result).toBe('a\nb\n');
    });

    it('preserves CRLF when diff.context is 0 and trailing newlines change', async () => {
      await runGit(['config', 'diff.context', '0'], { cwd: repoPath });
      const removed = action === 'stage'
        ? await applyPart('a\r\nb\r\nb', 'a\r\nb\r\nb\r\n', () => [[0]])
        : await applyPart('a\r\nb\r\nb\r\n', 'a\r\nb\r\nb', () => [[1]]);
      expect(removed).toBe('a\r\nb\r\n');

      const inserted = await applyPart('a\r\nb', 'a\r\nB\r\nc\r\n', () => [[action === 'stage' ? 2 : 0]]);
      expect(inserted).toBe(action === 'stage' ? 'a\r\nb\r\nc\r\n' : 'a\r\nb\r\nB\r\nc\r\n');
    });

    it('matches adjacent LF instead of earlier CRLF when synthesizing a missing trailing newline', async () => {
      const result = await applyPart('h\r\ni\r\nj\nk\nb', 'h\r\ni\r\nj\nk\nB\nc\n', () => [[action === 'stage' ? 5 : 3]]);
      expect(result).toBe(action === 'stage' ? 'h\r\ni\r\nj\nk\nb\nc\n' : 'h\r\ni\r\nj\nk\nb\nB\nc\n');
    });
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

  const inRepo = (...parts: string[]) => path.join(repoPath, ...parts);
  const commitFile = async (gitPath: string, content: string) => {
    await fs.mkdir(path.dirname(inRepo(gitPath)), { recursive: true });
    await fs.writeFile(inRepo(gitPath), content);
    await runGit(['add', gitPath], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', gitPath], { cwd: repoPath });
  };
  const discardTracked = async (...gitPaths: string[]) => {
    const current = await status();
    return applyFileBatch(scope(), current, 'discard', gitPaths.map((gitPath) => {
      const file = current.files.find((item) => item.path === gitPath);
      return { path: gitPath, oldPath: file?.oldPath ?? null, source: 'unstaged' as const };
    }));
  };

  it('refuses to restore a file over a directory that now holds other files', async () => {
    await commitFile('config', 'committed\n');
    await fs.rm(inRepo('config'));
    await fs.mkdir(inRepo('config'));
    await fs.writeFile(inRepo('config', 'notes.txt'), 'untracked\n');
    await fs.writeFile(inRepo('config', 'local.env'), 'ignored\n');
    await fs.writeFile(inRepo('.git', 'info', 'exclude'), '*.env\n');

    const summary = await discardTracked('config');

    expect(summary.failed[0]?.error).toBe('restore blocked: config is a directory with files in it');
    await expect(fs.readFile(inRepo('config', 'notes.txt'), 'utf8')).resolves.toBe('untracked\n');
    await expect(fs.readFile(inRepo('config', 'local.env'), 'utf8')).resolves.toBe('ignored\n');
  });

  it.each([
    ['EACCES', 'permission denied', true],
    ['EIO', 'I/O error', false],
  ] as const)('handles %s while reading an occupied directory', async (code, reason, continues) => {
    await commitFile('nested/config', 'committed\n');
    await fs.unlink(inRepo('nested', 'config'));
    await fs.mkdir(inRepo('nested', 'config'));
    await fs.writeFile(inRepo('nested', 'config', 'keep.txt'), 'keep\n');
    await fs.writeFile(inRepo('file.txt'), 'modified\n');
    const occupied = inRepo('nested', 'config');
    const readError = Object.assign(new Error(code + ': ' + reason + ', scandir ' + occupied), { code });
    const realReaddir = fs.readdir;
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation(((...args: Parameters<typeof fs.readdir>) =>
      args[0] === occupied ? Promise.reject(readError) : Reflect.apply(realReaddir, fs, args)
    ) as typeof fs.readdir);

    const summary = await discardTracked('nested/config', 'file.txt').finally(() => readdir.mockRestore());

    expect(summary).toMatchObject({
      succeeded: continues ? ['file.txt'] : [],
      failed: [{
        path: 'nested/config',
        error: continues ? 'restore blocked: cannot read directory nested/config: permission denied (EACCES)' : readError.message,
      }],
      partial: continues,
    });
    await expect(fs.readFile(inRepo('nested', 'config', 'keep.txt'), 'utf8')).resolves.toBe('keep\n');
    await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe(continues ? 'one\ntwo\nthree\n' : 'modified\n');
  });

  it('continues past a path whose parent cannot be inspected', async () => {
    await commitFile('hidden/config', 'committed\n');
    await fs.writeFile(inRepo('hidden', 'config'), 'unreadable\n');
    await fs.writeFile(inRepo('file.txt'), 'modified\n');
    const hidden = inRepo('hidden');
    const realLstat = fs.lstat;
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation(((...args: Parameters<typeof fs.lstat>) =>
      args[0] === hidden
        ? Promise.reject(Object.assign(new Error('EPERM: lstat ' + hidden), { code: 'EPERM' }))
        : Reflect.apply(realLstat, fs, args)
    ) as typeof fs.lstat);

    const summary = await discardTracked('hidden/config', 'file.txt').finally(() => lstat.mockRestore());

    expect(summary).toMatchObject({
      succeeded: ['file.txt'],
      failed: [{ path: 'hidden/config', error: 'restore blocked: cannot inspect hidden: operation not permitted (EPERM)' }],
      partial: true,
    });
    await expect(fs.readFile(inRepo('hidden', 'config'), 'utf8')).resolves.toBe('unreadable\n');
    await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
  });

  it('refuses to restore a file below a directory that is now a file', async () => {
    await commitFile('config/nested/default.json', 'committed\n');
    await fs.rm(inRepo('config'), { recursive: true });
    await fs.writeFile(inRepo('config'), 'user file\n');

    const summary = await discardTracked('config/nested/default.json');

    expect(summary.failed[0]?.error).toBe('restore blocked: config is a file, not a directory');
    await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('user file\n');
  });

  it.skipIf(!canLinkFile)('refuses to restore a file below a directory that is now a link', async () => {
    await commitFile('config/default.json', 'committed\n');
    await fs.rm(inRepo('config'), { recursive: true });
    await fs.symlink('file.txt', inRepo('config'), 'file');

    const summary = await discardTracked('config/default.json');

    expect(summary.failed[0]?.error).toBe('restore blocked: config is a link, not a directory');
    await expect(fs.readlink(inRepo('config'))).resolves.toBe('file.txt');
  });

  it('continues a section discard past an occupied path', async () => {
    await commitFile('config', 'committed\n');
    await fs.rm(inRepo('config'));
    await fs.mkdir(inRepo('config'));
    await fs.writeFile(inRepo('config', 'notes.txt'), 'untracked\n');
    await fs.writeFile(inRepo('file.txt'), 'changed\n');

    const summary = await discardTracked('config', 'file.txt');

    expect(summary.succeeded).toEqual(['file.txt']);
    expect(summary.failed.map((item) => item.path)).toEqual(['config']);
    await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
    await expect(fs.readFile(inRepo('config', 'notes.txt'), 'utf8')).resolves.toBe('untracked\n');
  });

  it('restores on a second section discard once only empty directories are left', async () => {
    await commitFile('config', 'committed\n');
    await fs.rm(inRepo('config'));
    await fs.mkdir(inRepo('config', 'sub'), { recursive: true });
    await fs.writeFile(inRepo('config', 'keep.txt'), 'untracked\n');
    await fs.writeFile(inRepo('config', 'sub', 'deep.txt'), 'untracked\n');

    const first = await discardTracked('config', 'config/keep.txt', 'config/sub/deep.txt');
    const second = await discardTracked('config');

    expect(first.failed.map((item) => item.path)).toEqual(['config']);
    expect(second.failed).toEqual([]);
    await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('committed\n');
  });

  const commitNestedRepo = async (gitPath: string) => {
    await runGit(['init'], { cwd: await fs.mkdir(inRepo(gitPath), { recursive: true }).then(() => inRepo(gitPath)) });
    const commit = () => runGit(['-c', 'user.name=XDT Test', '-c', 'user.email=test@xdt.local', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-m', 'nested'], { cwd: inRepo(gitPath) });
    await commit();
    await runGit(['add', gitPath], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', gitPath], { cwd: repoPath });
    return commit;
  };

  it('does not block a submodule, whose path is a directory', async () => {
    const commit = await commitNestedRepo('lib/sub');
    await commit();
    await fs.writeFile(inRepo('lib', 'sub', 'local.txt'), 'local\n');

    const summary = await discardTracked('lib/sub');

    expect(summary.failed).toEqual([]);
    await expect(fs.readFile(inRepo('lib', 'sub', 'local.txt'), 'utf8')).resolves.toBe('local\n');
  });

  const commitInside = async (gitPath: string, name: string) => {
    await fs.writeFile(inRepo(gitPath, name), 'inner\n');
    await runGit(['add', name], { cwd: inRepo(gitPath) });
    await runGit(['-c', 'user.name=XDT Test', '-c', 'user.email=test@xdt.local', '-c', 'commit.gpgsign=false',
      'commit', '-m', name], { cwd: inRepo(gitPath) });
  };
  const replaceWithNestedRepo = async (gitPath: string) => {
    await commitFile(gitPath, 'committed\n');
    await fs.rm(inRepo(gitPath));
    await fs.mkdir(inRepo(gitPath));
    await runGit(['init'], { cwd: inRepo(gitPath) });
    await commitInside(gitPath, 'inner.txt');
  };
  const indexEntries = async () => (await runGit(['ls-files', '--stage'], { cwd: repoPath })).stdout;

  it.each(['a nested repository', 'a linked worktree', 'a submodule that the index records as a file'])(
    'refuses to restore over %s', async (shape) => {
      if (shape === 'a nested repository') {
        await replaceWithNestedRepo('config');
      } else if (shape === 'a linked worktree') {
        await commitFile('config', 'committed\n');
        await fs.rm(inRepo('config'));
        await runGit(['worktree', 'add', '--detach', 'config'], { cwd: repoPath });
      } else {
        await commitNestedRepo('config');
        const blob = (await runGit(['hash-object', '-w', 'file.txt'], { cwd: repoPath })).stdout.trim();
        await runGit(['update-index', '--replace', '--cacheinfo', `100644,${blob},config`], { cwd: repoPath });
      }
      await fs.writeFile(inRepo('config', 'work.txt'), 'only copy\n');
      const before = await indexEntries();

      const summary = await discardTracked('config');

      expect(summary.failed[0]?.error).toBe('restore blocked: config is a directory with files in it');
      await expect(fs.readFile(inRepo('config', 'work.txt'), 'utf8')).resolves.toBe('only copy\n');
      await expect(fs.stat(inRepo('config', '.git'))).resolves.toBeDefined();
      expect(await indexEntries()).toBe(before);
    });

  it('does not restore over a directory when the index cannot be read', async () => {
    await replaceWithNestedRepo('config');
    await fs.writeFile(inRepo('file.txt'), 'modified\n');
    const run: typeof runLocalGit = (args, opts) => args[0] === 'ls-files' && args.includes('--stage')
      ? Promise.reject(Object.assign(new Error('index unreadable'), { code: 'EACCES' }))
      : runLocalGit(args, opts);

    const summary = await withGitExecutionBackend({ run, runBuffer: runLocalGitBuffer }, () =>
      discardTracked('config', 'file.txt'));

    expect(summary.failed).toEqual([{ path: 'config', error: 'index unreadable' }]);
    expect(summary.succeeded).toEqual([]);
    expect(summary.partial).toBe(false);
    await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('modified\n');
    await expect(fs.readFile(inRepo('config', 'inner.txt'), 'utf8')).resolves.toBe('inner\n');
  });

  it.each(['edited inside', 'deleted'])('still restores a submodule that was %s', async (shape) => {
    await commitNestedRepo('lib/sub');
    await commitInside('lib/sub', 'tracked.txt');
    await runGit(['add', 'lib/sub'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'bump'], { cwd: repoPath });
    if (shape === 'deleted') await fs.rm(inRepo('lib', 'sub'), { recursive: true, force: true });
    else await fs.writeFile(inRepo('lib', 'sub', 'tracked.txt'), 'edited\n');

    const summary = await discardTracked('lib/sub');

    expect(summary.failed).toEqual([]);
    if (shape === 'deleted') await expect(fs.readdir(inRepo('lib', 'sub'))).resolves.toEqual([]);
    else await expect(fs.readFile(inRepo('lib', 'sub', 'tracked.txt'), 'utf8')).resolves.toBe('edited\n');
  });

  it('refuses to restore a submodule below a directory that is now a file', async () => {
    await commitNestedRepo('lib/sub');
    await fs.rm(inRepo('lib'), { recursive: true, force: true });
    await fs.writeFile(inRepo('lib'), 'user file\n');

    const summary = await discardTracked('lib/sub');

    expect(summary.failed[0]?.error).toBe('restore blocked: lib is a file, not a directory');
    await expect(fs.readFile(inRepo('lib'), 'utf8')).resolves.toBe('user file\n');
  });

  it.skipIf(!canLinkFile)('still restores a file that was replaced by a link to a directory', async () => {
    await commitFile('config', 'committed\n');
    await fs.mkdir(inRepo('elsewhere'));
    await fs.writeFile(inRepo('elsewhere', 'keep.txt'), 'kept\n');
    await fs.rm(inRepo('config'));
    await fs.symlink('elsewhere', inRepo('config'), 'dir');

    const summary = await discardTracked('config');

    expect(summary.failed).toEqual([]);
    await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('committed\n');
    await expect(fs.readFile(inRepo('elsewhere', 'keep.txt'), 'utf8')).resolves.toBe('kept\n');
  });

  it.each(['deleted file', 'deleted directory', 'empty directory'])('still restores a %s', async (shape) => {
    await commitFile('config/default.json', 'committed\n');
    await fs.rm(inRepo('config', 'default.json'));
    if (shape === 'deleted directory') await fs.rmdir(inRepo('config'));
    if (shape === 'empty directory') await fs.mkdir(inRepo('config', 'default.json'));

    const summary = await discardTracked('config/default.json');

    expect(summary.failed).toEqual([]);
    await expect(fs.readFile(inRepo('config', 'default.json'), 'utf8')).resolves.toBe('committed\n');
  });

  it.skipIf(!canLinkFile)('still restores a tracked link that was retargeted', async () => {
    await fs.symlink('file.txt', inRepo('alias'), 'file');
    await runGit(['add', 'alias'], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'alias'], { cwd: repoPath });
    await fs.rm(inRepo('alias'));
    await fs.symlink('other.txt', inRepo('alias'), 'file');

    const summary = await discardTracked('alias');

    expect(summary.failed).toEqual([]);
    await expect(fs.readlink(inRepo('alias'))).resolves.toBe('file.txt');
  });

  // symlink-platform-skip: Junctions exist only on Windows; other systems treat this as a plain symlink.
  describe.skipIf(process.platform !== 'win32')('a tracked file replaced by a junction', () => {
    async function replaceWithJunction(gitPath = 'config') {
      if (gitPath !== 'config') await runGit(['config', 'core.longpaths', 'true'], { cwd: repoPath });
      await commitFile(gitPath, 'committed\n');
      await fs.mkdir(inRepo('elsewhere'));
      await fs.writeFile(inRepo('elsewhere', 'keep.txt'), 'kept\n');
      await fs.unlink(inRepo(gitPath));
      await fs.symlink(inRepo('elsewhere'), inRepo(gitPath), 'junction');
    }
    const asideNames = async () => (await fs.readdir(repoPath)).filter((name) => name.includes('.cindy-link-'));
    const expectTargetKept = () => expect(fs.readFile(inRepo('elsewhere', 'keep.txt'), 'utf8')).resolves.toBe('kept\n');

    it('continues the batch when another process holds the junction without sharing deletion', async () => {
      await replaceWithJunction();
      const originalLink = await fs.readlink(inRepo('config'));
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const powershell = path.join(
        process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
      );
      const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (@(
  'using System;'
  'using System.Runtime.InteropServices;'
  'using Microsoft.Win32.SafeHandles;'
  'public static class CindyJunctionLockFixture {'
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]'
  '  public static extern SafeFileHandle CreateFile(string path, uint access, uint sharing,'
  '      IntPtr security, uint mode, uint flags, IntPtr template);'
  '}'
) -join [Environment]::NewLine)
$handle = [CindyJunctionLockFixture]::CreateFile($env:CINDY_JUNCTION_TEST_PATH, 1, 3, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
try {
  if ($handle.IsInvalid) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  [Console]::WriteLine('held')
  [Console]::Out.Flush()
  [void][Console]::ReadLine()
} finally {
  $handle.Dispose()
}
`;
      const lock = spawn(powershell, [
        '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
      ], { env: { ...process.env, CINDY_JUNCTION_TEST_PATH: inRepo('config') }, windowsHide: true });
      const closed = once(lock, 'close');
      const lines = createInterface({ input: lock.stdout });
      let stderr = '';
      lock.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      try {
        const [ready] = await Promise.race([
          once(lines, 'line', { signal: AbortSignal.timeout(15_000) }),
          closed.then(([code]) => { throw new Error('Junction fixture exited ' + code + ': ' + stderr); }),
        ]);
        expect(ready).toBe('held');

        const summary = await discardTracked('config', 'file.txt');

        expect(summary).toMatchObject({
          succeeded: ['file.txt'],
          failed: [{ path: 'config', error: 'restore blocked: cannot temporarily move the link at config: resource busy (EBUSY)' }],
          partial: true,
        });
        await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
        await expect(fs.readlink(inRepo('config'))).resolves.toBe(originalLink);
        await expectTargetKept();
        await expect(asideNames()).resolves.toEqual([]);
      } finally {
        lines.close();
        lock.stdin.end();
        const deadline = setTimeout(() => { lock.kill(); }, 5_000);
        try {
          await closed;
        } finally {
          clearTimeout(deadline);
        }
      }
    });

    it('continues when it cannot inspect a temporary link name', async () => {
      await replaceWithJunction();
      const originalLink = await fs.readlink(inRepo('config'));
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const realLstat = fs.lstat;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation(((...args: Parameters<typeof fs.lstat>) =>
        typeof args[0] === 'string' && args[0].startsWith(inRepo('.cindy-link-'))
          ? Promise.reject(Object.assign(new Error('EPERM: lstat ' + args[0]), { code: 'EPERM' }))
          : Reflect.apply(realLstat, fs, args)
      ) as typeof fs.lstat);

      const summary = await discardTracked('config', 'file.txt').finally(() => lstat.mockRestore());

      expect(summary).toMatchObject({
        succeeded: ['file.txt'],
        failed: [{ path: 'config', error: 'restore blocked: cannot check the temporary link name for config: operation not permitted (EPERM)' }],
        partial: true,
      });
      await expect(fs.readlink(inRepo('config'))).resolves.toBe(originalLink);
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([]);
    });

    it('restores the file and leaves what the junction points to', async () => {
      await replaceWithJunction();

      const summary = await discardTracked('config');

      expect(summary.failed).toEqual([]);
      await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('committed\n');
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([]);
    });

    it('puts the link back only after a failing filter\'s background job has finished', async () => {
      await commitFile('config', 'committed\n');
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'git-review-outside-'));
      try {
        await fs.writeFile(path.join(outside, 'keep.txt'), 'kept\n');
        await fs.unlink(inRepo('config'));
        await fs.symlink(outside, inRepo('config'), 'junction');
        const linked = await fs.readlink(inRepo('config'));
        await fs.writeFile(inRepo('.git', 'smudge.sh'), `cat >/dev/null
(i=0; while [ $i -lt 20 ]; do
  if [ -e config/keep.txt ]; then echo changed > config/keep.txt; break; fi
  sleep 0.1; i=$((i+1))
done
touch .git/job-finished) >/dev/null &
exit 1
`);
        await fs.writeFile(inRepo('.git', 'info', 'attributes'), 'config filter=probe\n');
        await runGit(['config', 'filter.probe.clean', 'cat'], { cwd: repoPath });
        await runGit(['config', 'filter.probe.smudge', 'sh .git/smudge.sh'], { cwd: repoPath });
        await runGit(['config', 'filter.probe.required', 'true'], { cwd: repoPath });

        const summary = await discardTracked('config');

        await vi.waitFor(() => fs.access(inRepo('.git', 'job-finished')), { timeout: 10_000 });
        await expect(fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).resolves.toBe('kept\n');
        await expect(fs.readlink(inRepo('config'))).resolves.toBe(linked);
        await expect(asideNames()).resolves.toEqual([]);
        expect(summary.failed).toMatchObject([{ path: 'config', error: expect.stringContaining('smudge filter') }]);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    it('keeps a submodule checked out through a junction connected', async () => {
      await commitNestedRepo('lib/sub');
      await commitInside('lib/sub', 'tracked.txt');
      await runGit(['add', 'lib/sub'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'bump'], { cwd: repoPath });
      await fs.rename(inRepo('lib', 'sub'), inRepo('checkout'));
      await fs.symlink(inRepo('checkout'), inRepo('lib', 'sub'), 'junction');
      const linked = await fs.readlink(inRepo('lib', 'sub'));
      await fs.writeFile(inRepo('lib', 'sub', 'tracked.txt'), 'edited\n');
      await fs.writeFile(inRepo('file.txt'), 'modified\n');

      const summary = await discardTracked('lib/sub', 'file.txt');

      expect(summary.failed).toEqual([]);
      expect(summary.succeeded).toEqual(['lib/sub', 'file.txt']);
      await expect(fs.readlink(inRepo('lib', 'sub'))).resolves.toBe(linked);
      await expect(fs.readFile(inRepo('lib', 'sub', 'tracked.txt'), 'utf8')).resolves.toBe('edited\n');
      await expect(fs.readdir(inRepo('lib'))).resolves.toEqual(['sub']);
    });

    it('does not move the link when the write stops being admitted while it is being prepared', async () => {
      await replaceWithJunction();
      const linked = await fs.readlink(inRepo('config'));
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const realLstat = fs.lstat;
      let admitted = true;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
        if (String(args[0]).includes('.cindy-link-')) admitted = false;
        return Reflect.apply(realLstat, fs, args);
      }) as typeof fs.lstat);
      const realRename = fs.rename;
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.cindy-link-')) throw new Error('rollback failed');
        return realRename.call(fs, from, to);
      });
      try {
        const summary = await withGitReviewDispatchCheck((_cwd, args) => {
          if (!admitted && args[0] === 'restore') throw new Error('write is no longer admitted');
        }, () => discardTracked('config', 'file.txt'));

        expect(summary.failed).toEqual([{ path: 'config', error: 'write is no longer admitted' }]);
        expect(summary.succeeded).toEqual([]);
        expect(rename).not.toHaveBeenCalled();
      } finally {
        lstat.mockRestore();
        rename.mockRestore();
      }
      await expect(fs.readlink(inRepo('config'))).resolves.toBe(linked);
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('modified\n');
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([]);
    });

    it('puts the link back when the write stops being admitted after it was moved', async () => {
      await replaceWithJunction();
      const linked = await fs.readlink(inRepo('config'));
      const realRename = fs.rename;
      let admitted = true;
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        await realRename.call(fs, from, to);
        if (String(to).includes('.cindy-link-')) admitted = false;
      });
      try {
        const summary = await withGitReviewDispatchCheck((_cwd, args) => {
          if (!admitted && args[0] === 'restore') throw new Error('write is no longer admitted');
        }, () => discardTracked('config'));

        expect(summary.failed).toEqual([{ path: 'config', error: 'write is no longer admitted' }]);
        expect(rename).toHaveBeenCalledTimes(2);
      } finally {
        rename.mockRestore();
      }
      await expect(fs.readlink(inRepo('config'))).resolves.toBe(linked);
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([]);
    });

    it.each([
      ['208 ASCII code units', 'a'.repeat(208)],
      ['255 ASCII code units', 'a'.repeat(255)],
      ['255 CJK code units', '\u754c'.repeat(255)],
      ['255 UTF-16 code units including surrogate pairs', '\u{1f9ea}'.repeat(127) + 'x'],
      ['deep full path', 'd'.repeat(86) + '/' + 'a'.repeat(255)],
    ])('restores a long Windows link with %s', async (_label, gitPath) => {
      await replaceWithJunction(gitPath);
      await fs.writeFile(inRepo('file.txt'), 'modified\n');

      const summary = await discardTracked(gitPath, 'file.txt');

      expect(summary.failed).toEqual([]);
      expect(summary.succeeded).toEqual([gitPath, 'file.txt']);
      await expect(fs.readFile(inRepo(gitPath), 'utf8')).resolves.toBe('committed\n');
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
      await expectTargetKept();
      const siblings = await fs.readdir(path.dirname(inRepo(gitPath)));
      expect(siblings.some((name) => name.startsWith('.cindy-link-'))).toBe(false);
    });

    it('puts the long junction back when git cannot restore', async () => {
      const gitPath = 'a'.repeat(255);
      await replaceWithJunction(gitPath);
      const linked = await fs.readlink(inRepo(gitPath));
      await fs.writeFile(inRepo('.git', 'index.lock'), '');
      await fs.writeFile(inRepo('file.txt'), 'modified\n');

      const summary = await discardTracked(gitPath, 'file.txt');

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0]?.error).toContain('index.lock');
      expect(summary.succeeded).toEqual([]);
      expect(summary.partial).toBe(false);
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('modified\n');
      await expect(fs.readlink(inRepo(gitPath))).resolves.toBe(linked);
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([]);
    });

    it('chooses another temporary link name if the first is occupied', async () => {
      await replaceWithJunction();
      let collision: string | undefined;
      const realLstat = fs.lstat;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
        const [file] = args;
        if (!collision && typeof file === 'string' && path.basename(file).startsWith('.cindy-link-')) {
          collision = file;
          await fs.writeFile(collision, 'other file', { flag: 'wx' });
        }
        return Reflect.apply(realLstat, fs, args);
      }) as typeof fs.lstat);
      const summary = await discardTracked('config').finally(() => lstat.mockRestore());

      expect(summary.failed).toEqual([]);
      expect(collision).toBeDefined();
      await expect(fs.readFile(collision!, 'utf8')).resolves.toBe('other file');
      await expectTargetKept();
      await expect(asideNames()).resolves.toEqual([path.basename(collision!)]);
    });

    it('continues the batch when all four temporary link names are occupied', async () => {
      await replaceWithJunction();
      const originalLink = await fs.readlink(inRepo('config'));
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const realLstat = fs.lstat;
      const lstat = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
        const [file] = args;
        if (typeof file === 'string' && path.basename(file).startsWith('.cindy-link-')) {
          await fs.writeFile(file, 'other file', { flag: 'wx' });
        }
        return Reflect.apply(realLstat, fs, args);
      }) as typeof fs.lstat);

      const summary = await discardTracked('config', 'file.txt').finally(() => lstat.mockRestore());

      expect(summary).toMatchObject({
        succeeded: ['file.txt'],
        failed: [{ path: 'config', error: 'restore blocked: could not find a free temporary link name' }],
        partial: true,
      });
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
      await expect(fs.readlink(inRepo('config'))).resolves.toBe(originalLink);
      const occupiedNames = await asideNames();
      expect(occupiedNames).toHaveLength(4);
      for (const name of occupiedNames) {
        await expect(fs.readFile(inRepo(name), 'utf8')).resolves.toBe('other file');
      }
      await expectTargetKept();
    });

    it('reports the restored file and retained link if temporary link cleanup fails', async () => {
      await replaceWithJunction();
      const originalLink = await fs.readlink(inRepo('config'));
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const unlink = vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('busy'));

      const summary = await discardTracked('config', 'file.txt').finally(() => unlink.mockRestore());

      const [aside] = await asideNames();
      expect(aside).toBeDefined();
      expect(summary).toMatchObject({
        succeeded: ['file.txt'],
        failed: [{ path: 'config', error: 'file restored, but the original link could not be removed and is kept as ' + aside + ': busy' }],
        partial: true,
      });
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('one\ntwo\nthree\n');
      await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('committed\n');
      await expect(fs.readlink(inRepo(aside!))).resolves.toBe(originalLink);
      await expectTargetKept();
      await fs.rmdir(inRepo(aside!));
    });

    it('reports both an occupied path and a parked link before stopping on a Git error', async () => {
      await replaceWithJunction();
      const originalLink = await fs.readlink(inRepo('config'));
      await commitFile('blocked.txt', 'committed\n');
      await fs.unlink(inRepo('blocked.txt'));
      await fs.mkdir(inRepo('blocked.txt'));
      await fs.writeFile(inRepo('blocked.txt', 'keep.txt'), 'keep\n');
      await fs.writeFile(inRepo('file.txt'), 'modified\n');
      const realRename = fs.rename;
      const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
        await realRename(from, to);
        await fs.writeFile(inRepo('config'), 'new occupant\n');
        await fs.writeFile(inRepo('.git', 'index.lock'), '');
      });

      const summary = await discardTracked('blocked.txt', 'config', 'file.txt').finally(() => rename.mockRestore());

      const [aside] = await asideNames();
      expect(aside).toBeDefined();
      expect(summary.succeeded).toEqual([]);
      expect(summary.failed).toEqual([
        { path: 'blocked.txt', error: 'restore blocked: blocked.txt is a directory with files in it' },
        {
          path: 'config',
          error: expect.stringContaining('the original link was not put back and is kept as ' + aside),
          stderr: expect.stringContaining('index.lock'),
        },
      ]);
      await expect(fs.readFile(inRepo('blocked.txt', 'keep.txt'), 'utf8')).resolves.toBe('keep\n');
      await expect(fs.readFile(inRepo('config'), 'utf8')).resolves.toBe('new occupant\n');
      await expect(fs.readFile(inRepo('file.txt'), 'utf8')).resolves.toBe('modified\n');
      await expect(fs.readlink(inRepo(aside!))).resolves.toBe(originalLink);
      await expectTargetKept();
      await fs.rmdir(inRepo(aside!));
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

  describe('partial patch bytes', () => {
    const name = 'café.txt';
    const bytes = (value: string) => Buffer.from(value, 'latin1');
    const index = async () => (await runLocalGitBuffer(['show', ':' + name], { cwd: repoPath })).stdout;

    async function seed(before: Buffer, after: Buffer, staged = false) {
      const file = path.join(repoPath, name);
      await fs.writeFile(file, before);
      await runGit(['add', '--', name], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed bytes'], { cwd: repoPath });
      await fs.writeFile(file, after);
      if (staged) await runGit(['add', '--', name], { cwd: repoPath });
      return file;
    }

    for (const ignoreWhitespace of [false, true]) {
      it.each(['stage', 'unstage', 'discard'] as const)(
        '%s preserves Latin-1, GBK, invalid UTF-8, mixed EOL and unterminated bytes (ignoreWhitespace=' + ignoreWhitespace + ')',
        async (action) => {
          const first = bytes('caf\xe9\r\n');
          const selected = bytes('\xd6\xd0\xce\xc4\n\xc3(\r\n');
          const last = bytes('keep\xff\nend\xe8');
          const other = bytes('other\xf8\r\n');
          const reverse = action !== 'stage';
          const before = Buffer.concat([first, ...(reverse ? [selected] : []), last]);
          const after = Buffer.concat([first, ...(reverse ? [] : [selected]), bytes('keep\xff\n'), other, bytes('end\xe8')]);
          const file = await seed(before, after, action === 'unstage');
          const current = await status();
          const source = action === 'unstage' ? 'staged' : 'unstaged';
          const options = { ignoreWhitespace };
          const diff = await readFileDiff(scope(), source, current.files[0]!, options);
          expect(diff.hunks[0].selectableLines).toHaveLength(3);
          await applyHunkSelection(scope(), current, action, diff, selectLines(diff, 2), options);
          const result = Buffer.concat([first, selected, ...(reverse ? [bytes('keep\xff\n'), other, bytes('end\xe8')] : [last])]);
          expect(await index()).toEqual(action === 'discard' ? before : result);
          expect(await fs.readFile(file)).toEqual(action === 'discard' ? result : after);
        },
      );
    }

    for (const [label, separator] of [['LS', '\u2028'], ['PS', '\u2029'], ['CR', '\r']] as const) {
      for (const encoding of ['latin1', 'utf8'] as const) {
        const contents = (first: string, second: string) => Buffer.concat([
          Buffer.from('Alpha' + separator + 'Beta\n  2\n  3\n  4\n'),
          Buffer.from(first + '-café\n', encoding),
          Buffer.from('  6\n  7\n  8\nSection\n  10\n  11\n  12\n' + second + '-second\n  14\n  15\n  16\n'),
        ]);
        for (const ignoreWhitespace of [false, true]) {
          it.each(['stage', 'unstage', 'discard'] as const)(
            '%s targets line 13 with ' + label + ' in a hunk header (' + encoding + ', ignoreWhitespace=' + ignoreWhitespace + ')',
            async (action) => {
              const before = contents('old', 'old');
              const after = contents('new', 'new');
              const file = await seed(before, after, action === 'unstage');
              const current = await status();
              const options = { ignoreWhitespace };
              const source = action === 'unstage' ? 'staged' : 'unstaged';
              const diff = await readFileDiff(scope(), source, current.files[0]!, options);
              expect(diff.hunks.map((hunk) => hunk.oldStart)).toEqual([2, 10]);
              const lines = diff.hunks.map((hunk) => ({
                hunkIndex: hunk.index,
                lineIndices: hunk.lines.filter((line) => line.selectable && line.originalLineNumber === 13)
                  .map((line) => line.index),
              })).filter((entry) => entry.lineIndices.length);
              expect(lines).toEqual([{ hunkIndex: 1, lineIndices: [3, 4] }]);
              await applyHunkSelection(scope(), current, action, diff, { lines }, options);
              const expected = action === 'stage' ? contents('old', 'new') : contents('new', 'old');
              expect(await index()).toEqual(action === 'discard' ? before : expected);
              expect(await fs.readFile(file)).toEqual(action === 'discard' ? expected : after);
            },
          );
        }
      }
    }

    it.each(['', '\ufeff'])('preserves UTF-8 with prefix %j and an unselected edit', async (prefix) => {
      const before = Buffer.from(prefix + '初始\r\n中间\n末尾');
      const after = Buffer.from(prefix + '初始\r\n写入😀\n中间\n其他\n末尾');
      const file = await seed(before, after);
      const current = await status();
      const diff = await readFileDiff(scope(), 'unstaged', current.files[0]!);
      await applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff));
      expect(await index()).toEqual(Buffer.from(prefix + '初始\r\n写入😀\n中间\n末尾'));
      expect(await fs.readFile(file)).toEqual(after);
    });

    it('hydrates ignored spacing from the original index bytes', async () => {
      const file = await seed(bytes('caf\xe9\nkeep\n'), bytes('  caf\xe9\nnew\xf8\nkeep\nextra\n'));
      const current = await status();
      const options = { ignoreWhitespace: true };
      const diff = await readFileDiff(scope(), 'unstaged', current.files[0]!, options);
      await applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff), options);
      expect(await index()).toEqual(bytes('caf\xe9\nnew\xf8\nkeep\n'));
      expect(await fs.readFile(file)).toEqual(bytes('  caf\xe9\nnew\xf8\nkeep\nextra\n'));
    });

    it('rejects forced-text UTF-16 before writing but lets Git unstage the whole file', async () => {
      const before = Buffer.from('\ufeffabc\n', 'utf16le');
      const after = Buffer.from('\ufeffabc\nxyz\n', 'utf16le');
      const file = await seed(before, after, true);
      await fs.writeFile(path.join(repoPath, '.git', 'info', 'attributes'), '*.txt diff\n');
      const current = await status();
      const diff = await readFileDiff(scope(), 'staged', current.files[0]!);
      expect(diff.kind).toBe('text');
      await expect(applyHunkSelection(scope(), current, 'unstage', diff, selectLines(diff)))
        .rejects.toThrow('partial unstage is not supported for binary files');
      expect(await index()).toEqual(after);
      expect(await fs.readFile(file)).toEqual(after);
      expect((await applyFileBatch(scope(), current, 'unstage', [target(diff)])).failed).toEqual([]);
      expect(await index()).toEqual(before);
    });

    it('rejects a byte change during refresh even when both bytes display as a replacement character', async () => {
      const before = bytes('one\n');
      const file = await seed(before, bytes('one\ncaf\xe9\n'));
      const current = await status();
      const diff = await readFileDiff(scope(), 'unstaged', current.files[0]!);
      const changed = bytes('one\ncaf\xe8\n');
      await expect(withGitExecutionBackend({
        run: runLocalGit,
        runBuffer: async (args, opts) => {
          if (args.includes('--patch-with-raw')) await fs.writeFile(file, changed);
          return runLocalGitBuffer(args, opts);
        },
      }, () => applyHunkSelection(scope(), current, 'stage', diff, selectLines(diff))))
        .rejects.toMatchObject({ kind: 'stale' });
      expect(await index()).toEqual(before);
      expect(await fs.readFile(file)).toEqual(changed);
    });
  });

  describe('ignoreWhitespace partial hunk operations', () => {
    async function seedAndApply(
      relPath: string,
      oldText: string,
      newText: string,
      action: 'stage' | 'unstage' | 'discard',
      pick: (diff: FileDiff) => DiffSelection = selectHunk,
      ignoreWhitespace = true,
    ): Promise<string> {
      const fullPath = path.join(repoPath, ...relPath.split('/'));
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, oldText);
      await runGit(['add', '--', relPath], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', `seed ${relPath}`], { cwd: repoPath });
      await fs.writeFile(fullPath, newText);
      if (action === 'unstage') {
        await runGit(['add', '--', relPath], { cwd: repoPath });
      }
      const current = await status();
      const all = await diffs({ ignoreWhitespace });
      const list = action === 'unstage' ? all.staged : all.unstaged;
      const diff = list.find((item) => item.path === relPath);
      if (!diff) throw new Error(`missing diff for ${relPath}`);
      await applyHunkSelection(scope(), current, action, diff, pick(diff), { ignoreWhitespace });
      return action === 'discard'
        ? fs.readFile(fullPath, 'utf8')
        : (await runGit(['show', `:${relPath}`], { cwd: repoPath })).stdout;
    }

    it.each(['stage', 'unstage', 'discard'] as const)('preserves line order when re-indenting and editing the first line (%s)', async (action) => {
      const oldText = '  first = 1;\n  second = 2;\n  third = 3;\n';
      const newText = '    first = 10;\n    second = 2;\n    third = 3;\n';
      const result = await seedAndApply('indent-first.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '    first = 10;\n  second = 2;\n  third = 3;\n'
        : '  first = 1;\n    second = 2;\n    third = 3;\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('applies edits inside a newly added if wrapper without dropping or reordering lines (%s)', async (action) => {
      const oldText = 'function f() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  return c;\n}\n';
      const newText = 'function f() {\n  if (ready) {\n    const a = 1;\n    const b = 20;\n    const c = 3;\n  }\n  return c;\n}\n';
      const result = await seedAndApply('wrap-if.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? 'function f() {\n  if (ready) {\n  const a = 1;\n    const b = 20;\n  const c = 3;\n  }\n  return c;\n}\n'
        : 'function f() {\n    const a = 1;\n  const b = 2;\n    const c = 3;\n  return c;\n}\n');
    });

    it('stages only the selected inner edit inside an if wrapper without pulling in wrapper or indentation', async () => {
      const oldText = 'function f() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n}\n';
      const newText = 'function f() {\n  if (ready) {\n    const a = 1;\n    const b = 20;\n    const c = 3;\n  }\n}\n';
      const result = await seedAndApply('wrap-if-line.ts', oldText, newText, 'stage', (diff) => {
        const hunk = diff.hunks[0]!;
        const lineIndices = hunk.lines
          .filter((line) => line.selectable && (line.content.includes('b = 2;') || line.content.includes('b = 20;')))
          .map((line) => line.index);
        return { lines: [{ hunkIndex: hunk.index, lineIndices }] };
      });
      expect(result).toBe('function f() {\n  const a = 1;\n    const b = 20;\n  const c = 3;\n}\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('preserves line order for middle and trailing edits inside re-indented code (%s)', async (action) => {
      const oldText = '  a = 1;\n  b = 2;\n  c = 3;\n  d = 4;\n';
      const newText = '    a = 1;\n    b = 20;\n    c = 3;\n    d = 40;\n';
      const result = await seedAndApply('mid-end.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '  a = 1;\n    b = 20;\n  c = 3;\n    d = 40;\n'
        : '    a = 1;\n  b = 2;\n    c = 3;\n  d = 4;\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('handles pure addition inside a re-indented block (%s)', async (action) => {
      const oldText = '  a = 1;\n  b = 2;\n  c = 3;\n';
      const newText = '    a = 1;\n    added = 9;\n    b = 2;\n    c = 3;\n';
      const result = await seedAndApply('pure-add.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '  a = 1;\n    added = 9;\n  b = 2;\n  c = 3;\n'
        : '    a = 1;\n    b = 2;\n    c = 3;\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('handles pure deletion inside a re-indented block (%s)', async (action) => {
      const oldText = '  a = 1;\n  drop = 2;\n  c = 3;\n';
      const newText = '    a = 1;\n    c = 3;\n';
      const result = await seedAndApply('pure-del.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '  a = 1;\n  c = 3;\n'
        : '    a = 1;\n  drop = 2;\n    c = 3;\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('preserves CRLF line endings with hidden indentation changes (%s)', async (action) => {
      const oldText = '  first = 1;\r\n  second = 2;\r\n  third = 3;\r\n';
      const newText = '    first = 10;\r\n    second = 2;\r\n    third = 3;\r\n';
      const result = await seedAndApply('crlf-indent.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '    first = 10;\r\n  second = 2;\r\n  third = 3;\r\n'
        : '  first = 1;\r\n    second = 2;\r\n    third = 3;\r\n');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('handles files without trailing newline when editing, appending, or deleting at EOF (%s)', async (action) => {
      const edited = await seedAndApply('no-eof-edit.ts', '  a = 1;\n  b = 2;', '    a = 10;\n    b = 2;', action);
      expect(edited).toBe(action === 'stage' ? '    a = 10;\n  b = 2;' : '  a = 1;\n    b = 2;');

      const appendedLf = await seedAndApply('no-eof-append-lf.ts', '  a\n  b', '    a\n    b\n    c\n', action);
      expect(appendedLf).toBe(action === 'stage' ? '  a\n  b\n    c\n' : '    a\n    b\n');

      const appendedCrlf = await seedAndApply('no-eof-append-crlf.ts', '  a\r\n  b', '    a\r\n    b\r\n    c\r\n', action);
      expect(appendedCrlf).toBe(action === 'stage' ? '  a\r\n  b\r\n    c\r\n' : '    a\r\n    b\r\n');

      const deletedEof = await seedAndApply('no-eof-del.ts', '  a\n  b\n  c', '    a\n    b', action);
      expect(deletedEof).toBe(action === 'stage' ? '  a\n  b\n' : '    a\n    b\n  c');

      const deletedEofCrlf = await seedAndApply('no-eof-del-crlf.ts', '  a\r\n  b\r\n  c', '    a\r\n    b', action);
      expect(deletedEofCrlf).toBe(action === 'stage' ? '  a\r\n  b\r\n' : '    a\r\n    b\r\n  c');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('preserves untouched trailing newline state when only whitespace changed on the last line (%s)', async (action) => {
      const addedNl = await seedAndApply('eof-added-nl.ts', '  a = 1;\n  b = 2;', '    a = 10;\n    b = 2;\n', action);
      expect(addedNl).toBe(action === 'stage' ? '    a = 10;\n  b = 2;' : '  a = 1;\n    b = 2;\n');

      const removedNl = await seedAndApply('eof-removed-nl.ts', '  a = 1;\n  b = 2;\n', '    a = 10;\n    b = 2;', action);
      expect(removedNl).toBe(action === 'stage' ? '    a = 10;\n  b = 2;\n' : '  a = 1;\n    b = 2;');
    });

    it.each(['stage', 'unstage', 'discard'] as const)('handles Chinese and space file paths with ignoreWhitespace (%s)', async (action) => {
      const oldText = '  const 名称 = 1;\n  const 保持 = 2;\n';
      const newText = '    const 名称 = 10;\n    const 保持 = 2;\n';
      const result = await seedAndApply('中文 目录/测试 文件.ts', oldText, newText, action);
      expect(result).toBe(action === 'stage'
        ? '    const 名称 = 10;\n  const 保持 = 2;\n'
        : '  const 名称 = 1;\n    const 保持 = 2;\n');
    });

    it('rejects an oversized index blob before reading its contents even when the worktree shrinks', async () => {
      const fullPath = path.join(repoPath, 'file.txt');
      const original = 'one\ntwo\nthree\nfour\nfive\nsix\n';
      const worktree = original.replace('one', 'ONE');
      await fs.writeFile(fullPath, original.trimEnd().padEnd(Math.floor(4.4 * 1024 * 1024), ' ') + '\n');
      await runGit(['add', 'file.txt'], { cwd: repoPath });
      const indexOid = async () => (await runGit(['rev-parse', ':file.txt'], { cwd: repoPath })).stdout;
      const before = await indexOid();
      await fs.writeFile(fullPath, worktree);
      const current = await status();
      const options = { ignoreWhitespace: true };
      const diff = await readFileDiff(scope(), 'unstaged', current.files[0]!, options);
      expect(diff.hunks).toHaveLength(1);
      const run = vi.fn(runLocalGit);
      await expect(withGitExecutionBackend({ run, runBuffer: runLocalGitBuffer }, () =>
        applyHunkSelection(scope(), current, 'stage', diff, selectHunk(diff), options),
      )).rejects.toMatchObject({
        name: 'GitReviewStageError',
        message: 'partial stage is not supported for large-text files',
      });
      expect(run.mock.calls.some(([args]) => args[0] === 'cat-file' && args[1] === 'blob')).toBe(false);
      expect(await indexOid()).toBe(before);
      expect(await fs.readFile(fullPath, 'utf8')).toBe(worktree);
    });

    it('fails closed without modifying the index when the old index blob cannot match the hidden-whitespace hunk', async () => {
      const oldText = '  first = 1;\n  second = 2;\n';
      const newText = '    first = 10;\n    second = 2;\n';
      const fullPath = path.join(repoPath, 'mismatch.ts');
      await fs.writeFile(fullPath, oldText);
      await runGit(['add', 'mismatch.ts'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed mismatch'], { cwd: repoPath });
      await fs.writeFile(fullPath, newText);

      const current = await status();
      const unstaged = (await diffs({ ignoreWhitespace: true })).unstaged.find((item) => item.path === 'mismatch.ts')!;
      const backend = {
        run: (args: readonly string[], opts?: Parameters<typeof runGit>[1]) => {
          if (args[0] === 'cat-file' && args[1] === 'blob') {
            return Promise.resolve({ stdout: '  first = 1;\n  DIFFERENT = 999;\n', stderr: '', exitCode: 0 });
          }
          return runLocalGit(args, opts);
        },
        runBuffer: (args: readonly string[], opts?: Parameters<typeof runLocalGitBuffer>[1]) => runLocalGitBuffer(args, opts),
      };

      await expect(
        withGitExecutionBackend(backend, () =>
          applyHunkSelection(scope(), current, 'stage', unstaged, selectHunk(unstaged), { ignoreWhitespace: true })),
      ).rejects.toMatchObject({
        name: 'GitReviewStageError',
        kind: 'stale',
        message: 'cannot map hidden-whitespace hunk to the current diff; refresh and retry',
      });
      expect((await runGit(['show', ':mismatch.ts'], { cwd: repoPath })).stdout).toBe(oldText);
    });

    it('keeps ignoreWhitespace false staging behavior unchanged', async () => {
      const oldText = '  first = 1;\n  second = 2;\n  third = 3;\n';
      const newText = '    first = 10;\n    second = 2;\n    third = 3;\n';
      const result = await seedAndApply('full-diff.ts', oldText, newText, 'stage', selectHunk, false);
      expect(result).toBe(newText);
    });
  });

  describe('whole-file discard snapshot and repository verification', () => {
    it('rejects tracked and untracked discard when disk content changes after snapshot', async () => {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\ntwo-seen\nthree\n');
      await fs.writeFile(path.join(repoPath, 'loose.txt'), 'seen-untracked\n');
      const seenDiffs = (await diffs()).unstaged;
      const trackedTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === 'file.txt')!);
      const untrackedTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === 'loose.txt')!);

      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\ntwo-seen\nthree\nexternal\n');
      await fs.writeFile(path.join(repoPath, 'loose.txt'), 'seen-untracked\nexternal\n');

      const current = await status();
      const summary = await applyFileBatch(scope(), current, 'discard', [trackedTarget, untrackedTarget]);
      expect(summary.succeeded).toEqual([]);
      expect(summary.partial).toBe(false);
      expect(summary.failed.map((item) => item.path)).toEqual(['file.txt', 'loose.txt']);
      expect(summary.failed.every((item) => item.error.includes('diff is stale'))).toBe(true);
      expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('one\ntwo-seen\nthree\nexternal\n');
      expect(await fs.readFile(path.join(repoPath, 'loose.txt'), 'utf8')).toBe('seen-untracked\nexternal\n');
    });

    it('reports partial completion even when the stale target appears before the unchanged target', async () => {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\ntwo-seen\nthree\n');
      await fs.writeFile(path.join(repoPath, 'clean-discard.txt'), 'unchanged-untracked\n');
      const seenDiffs = (await diffs()).unstaged;
      const trackedTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === 'file.txt')!);
      const untrackedTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === 'clean-discard.txt')!);

      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\ntwo-seen\nthree\nmore\n');

      const current = await status();
      const summary = await applyFileBatch(scope(), current, 'discard', [trackedTarget, untrackedTarget]);
      expect(summary.succeeded).toEqual(['clean-discard.txt']);
      expect(summary.failed).toMatchObject([{ path: 'file.txt', error: expect.stringContaining('diff is stale') }]);
      expect(summary.partial).toBe(true);
      expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('one\ntwo-seen\nthree\nmore\n');
      await expect(fs.access(path.join(repoPath, 'clean-discard.txt'))).rejects.toThrow();
    });

    it('blocks discarding modified binary files with identical size via content hash', async () => {
      const baseBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]);
      const seenBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x05]);
      const unseenBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x06]);
      await fs.writeFile(path.join(repoPath, 'asset.bin'), baseBytes);
      await runGit(['add', 'asset.bin'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed bin'], { cwd: repoPath });
      await fs.writeFile(path.join(repoPath, 'asset.bin'), seenBytes);

      const seen = (await diffs()).unstaged.find((item) => item.path === 'asset.bin')!;
      expect(seen.kind).toBe('binary');
      expect(seen.index.newOid).toMatch(/^[0-9a-f]{64}$/);
      const seenTarget = discardTargetFromDiff(seen);

      await fs.writeFile(path.join(repoPath, 'asset.bin'), unseenBytes);
      const staleSummary = await applyFileBatch(scope(), await status(), 'discard', [seenTarget]);
      expect(staleSummary.succeeded).toEqual([]);
      expect(staleSummary.failed[0]?.error).toContain('diff is stale');
      expect(Buffer.compare(await fs.readFile(path.join(repoPath, 'asset.bin')), unseenBytes)).toBe(0);

      const fresh = (await diffs()).unstaged.find((item) => item.path === 'asset.bin')!;
      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(fresh)]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['asset.bin']);
      expect(Buffer.compare(await fs.readFile(path.join(repoPath, 'asset.bin')), baseBytes)).toBe(0);
    });

    it('throws stale error without touching files when expectedRepoRoot mismatches', async () => {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'one\nchanged\nthree\n');
      const seen = (await diffs()).unstaged.find((item) => item.path === 'file.txt')!;
      const otherRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-review-other-repo-'));
      try {
        await expect(
          applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(seen)], {
            expectedRepoRoot: otherRepo,
          }),
        ).rejects.toMatchObject({
          name: 'GitReviewStageError',
          kind: 'stale',
        });
        expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('one\nchanged\nthree\n');
      } finally {
        await fs.rm(otherRepo, { recursive: true, force: true });
      }
    });

    it('discards an unchanged deleted file loaded as a capped too-large placeholder', async () => {
      const largeContent = 'line\n'.repeat(16_000);
      const largePath = path.join(repoPath, 'huge-deleted.txt');
      await fs.writeFile(largePath, largeContent);
      await runGit(['add', 'huge-deleted.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed huge deleted'], { cwd: repoPath });
      await fs.unlink(largePath);

      const current = await status();
      const cappedDiff = await readCappedFileDiff(scope(), current, 'unstaged', {
        path: 'huge-deleted.txt',
        oldPath: null,
      });
      expect(cappedDiff).not.toBeNull();
      expect(cappedDiff?.status).toBe('deleted');
      expect(cappedDiff?.kind).toBe('too-large');
      expect(cappedDiff?.size).toBe(Buffer.byteLength(largeContent));

      const summary = await applyFileBatch(scope(), current, 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(summary.failed).toEqual([]);
      expect(summary.succeeded).toEqual(['huge-deleted.txt']);
      expect(await fs.readFile(largePath, 'utf8')).toBe(largeContent);
    });

    it('rejects discarding a capped too-large deleted file when a new file is recreated at the same path', async () => {
      const largeContent = 'line\n'.repeat(16_000);
      const largePath = path.join(repoPath, 'huge-recreated.txt');
      await fs.writeFile(largePath, largeContent);
      await runGit(['add', 'huge-recreated.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed huge recreated'], { cwd: repoPath });
      await fs.unlink(largePath);

      const deletedStatus = await status();
      const cappedDiff = await readCappedFileDiff(scope(), deletedStatus, 'unstaged', {
        path: 'huge-recreated.txt',
        oldPath: null,
      });
      expect(cappedDiff?.status).toBe('deleted');
      expect(cappedDiff?.kind).toBe('too-large');

      await fs.writeFile(largePath, 'brand new content\n');
      const recreatedStatus = await status();
      const summary = await applyFileBatch(scope(), recreatedStatus, 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(summary.succeeded).toEqual([]);
      expect(summary.failed).toMatchObject([
        { path: 'huge-recreated.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect(await fs.readFile(largePath, 'utf8')).toBe('brand new content\n');

      const racedSummary = await applyFileBatch(scope(), deletedStatus, 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(racedSummary.succeeded).toEqual([]);
      expect(racedSummary.failed).toMatchObject([
        { path: 'huge-recreated.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect(await fs.readFile(largePath, 'utf8')).toBe('brand new content\n');

      await fs.unlink(largePath);
      await fs.mkdir(largePath);
      const dirSummary = await applyFileBatch(scope(), deletedStatus, 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(dirSummary.succeeded).toEqual([]);
      expect(dirSummary.failed).toMatchObject([
        { path: 'huge-recreated.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect((await fs.lstat(largePath)).isDirectory()).toBe(true);
    });

    it('discards unchanged capped too-large modified, binary, and untracked files and rejects stale edits', async () => {
      const filler = 'a'.repeat(3_200_000);
      const trackedBig = path.join(repoPath, 'capped-mod.txt');
      const trackedBin = path.join(repoPath, 'capped-mod.bin');
      const untrackedBig = path.join(repoPath, 'capped-new.txt');
      await fs.writeFile(trackedBig, 'base\n');
      await fs.writeFile(trackedBin, Buffer.from([0x00, 0x01, 0x02]));
      await runGit(['add', 'capped-mod.txt', 'capped-mod.bin'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed capped'], { cwd: repoPath });

      await fs.writeFile(trackedBig, `${filler}1\n`);
      const binSeen = Buffer.alloc(3_200_000, 1);
      binSeen[0] = 0;
      await fs.writeFile(trackedBin, binSeen);
      await fs.writeFile(untrackedBig, `${filler}u1\n`);

      const current = await status();
      const modDiff = await readCappedFileDiff(scope(), current, 'unstaged', { path: 'capped-mod.txt', oldPath: null });
      const binDiff = await readCappedFileDiff(scope(), current, 'unstaged', { path: 'capped-mod.bin', oldPath: null });
      const newDiff = await readCappedFileDiff(scope(), current, 'unstaged', { path: 'capped-new.txt', oldPath: null });
      expect(modDiff?.kind).toBe('too-large');
      expect(binDiff?.kind).toBe('too-large');
      expect(newDiff?.kind).toBe('too-large');

      await fs.writeFile(trackedBig, `${filler}2\n`);
      const staleSummary = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(modDiff!)]);
      expect(staleSummary.succeeded).toEqual([]);
      expect(staleSummary.failed[0]?.error).toContain('diff is stale');

      await fs.writeFile(trackedBig, `${filler}1\n`);
      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(modDiff!),
        discardTargetFromDiff(binDiff!),
        discardTargetFromDiff(newDiff!),
      ]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['capped-mod.txt', 'capped-mod.bin', 'capped-new.txt']);
      expect(await fs.readFile(trackedBig, 'utf8')).toBe('base\n');
      expect(Buffer.compare(await fs.readFile(trackedBin), Buffer.from([0x00, 0x01, 0x02]))).toBe(0);
      await expect(fs.access(untrackedBig)).rejects.toThrow();
    });

    it('discards untracked .gitattributes together with affected files in one batch without false stale', async () => {
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'base-a\n');
      await runGit(['add', 'a.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed a.txt'], { cwd: repoPath });

      await fs.writeFile(path.join(repoPath, '.gitattributes'), '*.txt -diff\n');
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'modified-a\n');

      const seenDiffs = (await diffs()).unstaged;
      const attrsDiff = seenDiffs.find((item) => item.path === '.gitattributes')!;
      const aDiff = seenDiffs.find((item) => item.path === 'a.txt')!;
      expect(attrsDiff.status).toBe('untracked');
      expect(aDiff.kind).toBe('binary');

      const summary = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(attrsDiff),
        discardTargetFromDiff(aDiff),
      ]);
      expect(summary.failed).toEqual([]);
      expect(summary.succeeded).toEqual(['.gitattributes', 'a.txt']);
      await expect(fs.access(path.join(repoPath, '.gitattributes'))).rejects.toThrow();
      expect(await fs.readFile(path.join(repoPath, 'a.txt'), 'utf8')).toBe('base-a\n');
    });

    it('still blocks an externally modified file alongside untracked .gitattributes during discard-all', async () => {
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'base-a\n');
      await runGit(['add', 'a.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed a.txt'], { cwd: repoPath });

      await fs.writeFile(path.join(repoPath, '.gitattributes'), '*.txt -diff\n');
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'seen-a\n');

      const seenDiffs = (await diffs()).unstaged;
      const attrsTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === '.gitattributes')!);
      const aTarget = discardTargetFromDiff(seenDiffs.find((item) => item.path === 'a.txt')!);

      await fs.writeFile(path.join(repoPath, 'a.txt'), 'unseen-external-a\n');

      const summary = await applyFileBatch(scope(), await status(), 'discard', [attrsTarget, aTarget]);
      expect(summary.succeeded).toEqual(['.gitattributes']);
      expect(summary.failed).toMatchObject([{ path: 'a.txt', error: expect.stringContaining('diff is stale') }]);
      expect(summary.partial).toBe(true);
      await expect(fs.access(path.join(repoPath, '.gitattributes'))).rejects.toThrow();
      expect(await fs.readFile(path.join(repoPath, 'a.txt'), 'utf8')).toBe('unseen-external-a\n');
    });

    it.skipIf(!canLinkFile)('discards an unchanged symlink-to-file capped too-large typechange and rejects external edits', async () => {
      await runGit(['config', 'core.symlinks', 'true'], { cwd: repoPath });
      await fs.writeFile(path.join(repoPath, 'target.txt'), 'link-target\n');
      const linkPath = path.join(repoPath, 'link-entry.txt');
      await fs.symlink('target.txt', linkPath, 'file');
      await runGit(['add', 'target.txt', 'link-entry.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed symlink'], { cwd: repoPath });

      const seenLarge = 'row\n'.repeat(16_000);
      await fs.unlink(linkPath);
      await fs.writeFile(linkPath, seenLarge);

      const current = await status();
      const cappedDiff = await readCappedFileDiff(scope(), current, 'unstaged', {
        path: 'link-entry.txt',
        oldPath: null,
      });
      expect(cappedDiff).not.toBeNull();
      expect(cappedDiff?.status).toBe('typechange');
      expect(cappedDiff?.kind).toBe('too-large');

      await fs.writeFile(linkPath, `${seenLarge}extra\n`);
      const staleSummary = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(staleSummary.succeeded).toEqual([]);
      expect(staleSummary.failed).toMatchObject([
        { path: 'link-entry.txt', error: expect.stringContaining('diff is stale') },
      ]);

      await fs.writeFile(linkPath, seenLarge);
      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['link-entry.txt']);
      expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(linkPath)).toBe('target.txt');
    });

    it('validates capped too-large discard targets without invoking unbounded git diff', async () => {
      const baseText = `${'a\n'.repeat(20_000)}`;
      const seenText = `${'b\n'.repeat(20_000)}`;
      const unseenSameSize = `c\n${'b\n'.repeat(19_999)}`;
      await fs.writeFile(path.join(repoPath, 'many-lines.txt'), baseText);
      await runGit(['add', 'many-lines.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed many lines'], { cwd: repoPath });

      await fs.writeFile(path.join(repoPath, 'many-lines.txt'), seenText);
      const current = await status();
      const cappedDiff = await readCappedFileDiff(scope(), current, 'unstaged', {
        path: 'many-lines.txt',
        oldPath: null,
      });
      expect(cappedDiff).not.toBeNull();
      expect(cappedDiff?.kind).toBe('too-large');

      const gitDiffCalls: string[][] = [];
      const trackingBackend = {
        run: (args: string[], opts: Parameters<typeof runLocalGit>[1]) => {
          if (args[0] === 'diff') gitDiffCalls.push(args);
          return runLocalGit(args, opts);
        },
        runBuffer: (args: string[], opts: Parameters<typeof runLocalGitBuffer>[1]) => {
          if (args[0] === 'diff') gitDiffCalls.push(args);
          return runLocalGitBuffer(args, opts);
        },
      };

      await fs.writeFile(path.join(repoPath, 'many-lines.txt'), unseenSameSize);
      const staleSummary = await withGitExecutionBackend(trackingBackend, async () =>
        applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]),
      );
      expect(staleSummary.succeeded).toEqual([]);
      expect(staleSummary.failed).toMatchObject([
        { path: 'many-lines.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect(gitDiffCalls).toEqual([]);

      await fs.writeFile(path.join(repoPath, 'many-lines.txt'), seenText);
      const okSummary = await withGitExecutionBackend(trackingBackend, async () =>
        applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]),
      );
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['many-lines.txt']);
      expect(gitDiffCalls).toEqual([]);
      expect(await fs.readFile(path.join(repoPath, 'many-lines.txt'), 'utf8')).toBe(baseText);
    });

    it('allows protected discards for tracked deleted and binary files whose names start with two dots', async () => {
      const originalBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
      const seenBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x04]);
      const unseenBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x05]);
      await fs.writeFile(path.join(repoPath, '..notes.txt'), 'note-base\n');
      await fs.mkdir(path.join(repoPath, '..dir'), { recursive: true });
      await fs.writeFile(path.join(repoPath, '..dir', '..blob.bin'), originalBin);
      await runGit(['add', '..notes.txt', '..dir/..blob.bin'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed double-dot paths'], { cwd: repoPath });

      await fs.rm(path.join(repoPath, '..notes.txt'));
      await fs.writeFile(path.join(repoPath, '..dir', '..blob.bin'), seenBin);

      const current = await status();
      const unstaged = (await diffs()).unstaged;
      const deletedDiff = unstaged.find((item) => item.path === '..notes.txt')!;
      const binaryDiff = unstaged.find((item) => item.path === '..dir/..blob.bin')!;
      expect(deletedDiff.status).toBe('deleted');
      expect(binaryDiff.kind).toBe('binary');

      await fs.writeFile(path.join(repoPath, '..notes.txt'), 'recreated\n');
      await fs.writeFile(path.join(repoPath, '..dir', '..blob.bin'), unseenBin);
      const staleSummary = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(deletedDiff),
        discardTargetFromDiff(binaryDiff),
      ]);
      expect(staleSummary.succeeded).toEqual([]);
      expect(staleSummary.failed).toHaveLength(2);

      await fs.rm(path.join(repoPath, '..notes.txt'));
      await fs.writeFile(path.join(repoPath, '..dir', '..blob.bin'), seenBin);
      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(deletedDiff),
        discardTargetFromDiff(binaryDiff),
      ]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['..notes.txt', '..dir/..blob.bin']);
      expect(await fs.readFile(path.join(repoPath, '..notes.txt'), 'utf8')).toBe('note-base\n');
      expect(Buffer.compare(await fs.readFile(path.join(repoPath, '..dir', '..blob.bin')), originalBin)).toBe(0);
    });

    it('restores a tracked file already replaced by an empty directory before preview while still blocking non-empty or changed directories', async () => {
      await fs.mkdir(path.join(repoPath, 'config'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'config', 'default.json'), 'committed-config\n');
      await fs.writeFile(path.join(repoPath, 'occupied.txt'), 'committed-occupied\n');
      await runGit(['add', 'config/default.json', 'occupied.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed empty dir replacement'], { cwd: repoPath });

      const emptyDirPath = path.join(repoPath, 'config', 'default.json');
      await fs.rm(emptyDirPath);
      await fs.mkdir(emptyDirPath);

      const nonEmptyDirPath = path.join(repoPath, 'occupied.txt');
      await fs.rm(nonEmptyDirPath);
      await fs.mkdir(nonEmptyDirPath);
      await fs.writeFile(path.join(nonEmptyDirPath, 'keep.txt'), 'do not delete\n');

      const preview = (await diffs()).unstaged;
      const emptyDirDiff = preview.find((item) => item.path === 'config/default.json')!;
      const nonEmptyDirDiff = preview.find((item) => item.path === 'occupied.txt')!;
      expect(emptyDirDiff.status).toBe('deleted');
      expect(nonEmptyDirDiff.status).toBe('deleted');

      const blockedNonEmpty = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(nonEmptyDirDiff),
      ]);
      expect(blockedNonEmpty.succeeded).toEqual([]);
      expect(blockedNonEmpty.failed).toMatchObject([
        { path: 'occupied.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect(await fs.readFile(path.join(nonEmptyDirPath, 'keep.txt'), 'utf8')).toBe('do not delete\n');

      await fs.writeFile(path.join(emptyDirPath, 'late.txt'), 'late arrival\n');
      const blockedLateFile = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(emptyDirDiff),
      ]);
      expect(blockedLateFile.succeeded).toEqual([]);
      expect(blockedLateFile.failed).toMatchObject([
        { path: 'config/default.json', error: expect.stringContaining('diff is stale') },
      ]);
      expect(await fs.readFile(path.join(emptyDirPath, 'late.txt'), 'utf8')).toBe('late arrival\n');
      await fs.rm(path.join(emptyDirPath, 'late.txt'));

      await fs.mkdir(path.join(emptyDirPath, 'nested-new'));
      const blockedNewSubdir = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(emptyDirDiff),
      ]);
      expect(blockedNewSubdir.succeeded).toEqual([]);
      expect(blockedNewSubdir.failed).toMatchObject([
        { path: 'config/default.json', error: expect.stringContaining('diff is stale') },
      ]);
      await fs.rmdir(path.join(emptyDirPath, 'nested-new'));

      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [
        discardTargetFromDiff(emptyDirDiff),
      ]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['config/default.json']);
      expect(await fs.readFile(emptyDirPath, 'utf8')).toBe('committed-config\n');
    });

    it('restores a capped too-large deleted file already replaced by an empty directory before preview', async () => {
      const largeContent = 'line\n'.repeat(16_000);
      const largePath = path.join(repoPath, 'huge-empty-dir.txt');
      await fs.writeFile(largePath, largeContent);
      await runGit(['add', 'huge-empty-dir.txt'], { cwd: repoPath });
      await runGit(['commit', '--no-gpg-sign', '-m', 'seed huge empty dir'], { cwd: repoPath });

      await fs.rm(largePath);
      await fs.mkdir(largePath);

      const current = await status();
      const cappedDiff = await readCappedFileDiff(scope(), current, 'unstaged', {
        path: 'huge-empty-dir.txt',
        oldPath: null,
      });
      expect(cappedDiff?.status).toBe('deleted');
      expect(cappedDiff?.kind).toBe('too-large');

      await fs.writeFile(path.join(largePath, 'inside.txt'), 'keep\n');
      const blocked = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(blocked.succeeded).toEqual([]);
      expect(blocked.failed).toMatchObject([
        { path: 'huge-empty-dir.txt', error: expect.stringContaining('diff is stale') },
      ]);
      expect(await fs.readFile(path.join(largePath, 'inside.txt'), 'utf8')).toBe('keep\n');
      await fs.rm(path.join(largePath, 'inside.txt'));

      const okSummary = await applyFileBatch(scope(), await status(), 'discard', [discardTargetFromDiff(cappedDiff!)]);
      expect(okSummary.failed).toEqual([]);
      expect(okSummary.succeeded).toEqual(['huge-empty-dir.txt']);
      expect(await fs.readFile(largePath, 'utf8')).toBe(largeContent);
    });
  });
});

describe('git-review discard of root names that begin with two dots', () => {
  const write = async (gitPath: string, body: string) => {
    const full = path.join(repoPath, gitPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body);
  };
  const discard = async (gitPath: string) =>
    applyFileBatch(scope(), await status(), 'discard', [{ path: gitPath, oldPath: null, source: 'unstaged' }]);

  it.each(['..notes', '..dir/a.txt', '..notes/a.txt'])('restores tracked %s after an edit or a deletion', async (gitPath) => {
    await write(gitPath, 'committed\n');
    await runGit(['add', '--', gitPath], { cwd: repoPath });
    await runGit(['commit', '--no-gpg-sign', '-m', 'dot-dot name'], { cwd: repoPath });
    const full = path.join(repoPath, gitPath);

    await write(gitPath, 'edited\n');
    expect((await discard(gitPath)).failed).toEqual([]);
    expect(await fs.readFile(full, 'utf8')).toBe('committed\n');

    await fs.rm(full);
    expect((await discard(gitPath)).failed).toEqual([]);
    expect(await fs.readFile(full, 'utf8')).toBe('committed\n');
  });

  it.each(['..notes', '..dir/a.txt'])('deletes untracked %s', async (gitPath) => {
    await write(gitPath, 'loose\n');

    expect((await discard(gitPath)).failed).toEqual([]);
    await expect(fs.lstat(path.join(repoPath, gitPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([false, true])('refuses forged status paths that leave the repository (untracked: %s)', async (isUntracked) => {
    const outside = `${repoPath}-outside.txt`;
    const name = path.basename(outside);
    await fs.writeFile(outside, 'keep\n');
    await write('file.txt', 'edited\n');
    const current = await status();
    const escapes = [
      `../${name}`,
      `missing/../../${name}`,
      'missing/../..',
      outside,
      ...(process.platform === 'win32' ? [`..\\${name}`] : []),
    ];
    try {
      for (const gitPath of escapes) {
        const forged = { ...current, files: [{ ...current.files[0]!, path: gitPath, oldPath: null, isUntracked }] };
        const summary = await applyFileBatch(scope(), forged, 'discard', [{ path: gitPath, oldPath: null, source: 'unstaged' }]);

        expect(summary.succeeded).toEqual([]);
        expect(summary.failed[0]?.error).toMatch(isUntracked
          ? /^invalid untracked path$/
          : /^(refusing to modify path outside repository|invalid git path): /);
        expect(await fs.readFile(outside, 'utf8')).toBe('keep\n');
      }
    } finally {
      await fs.rm(outside, { force: true });
    }
  });
});
