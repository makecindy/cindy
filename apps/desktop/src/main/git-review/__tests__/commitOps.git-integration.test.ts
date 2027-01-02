import { promises as fs } from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
}));
import { TestDirectoryTemplate } from '../../../test/vitest/testDirectoryTemplate';
import { commitStagedChanges, GitReviewCommitError } from '../commitOps';
import { readDiffs } from '../diffReader';
import { runGit } from '../gitRunner';
import { createReviewWriteCommands } from '../reviewWriteCommandsCore';
import { readStatus } from '../statusReader';
import type { ReviewScope } from '../types';

let repoPath: string;

const repoTemplate = new TestDirectoryTemplate('xdt-git-review-commit-op-', async (dir) => {
  await runGit(['init'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@xdt.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'XDT Test'], { cwd: dir });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await runGit(['config', 'core.hooksPath', '.git/hooks'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'file.txt'), 'one\n');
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

beforeEach(async () => {
  repoPath = await repoTemplate.createCopy();
});

afterEach(async () => {
  await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

afterAll(async () => {
  await repoTemplate.dispose();
});

async function installBackgroundHook(name: 'post-commit' | 'pre-push' | 'clean-filter') {
  const filter = name === 'clean-filter';
  const release = path.join(repoPath, '.git', `${name}-release`);
  const finished = path.join(repoPath, '.git', `${name}-finished`);
  await fs.writeFile(path.join(repoPath, '.git', 'hooks', name), `#!/bin/sh
(i=0; while [ ! -f .git/${name}-release ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
echo background; touch .git/${name}-finished) ${filter ? '>/dev/null &\ncat' : '&'}
`, { mode: 0o755 });
  return {
    async expectStillRunning() {
      await expect(fs.access(finished)).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.writeFile(release, '');
      await vi.waitFor(() => fs.access(finished), { timeout: 5_000 });
    },
  };
}

describe('git-review commitOps', () => {
  it('commits staged changes with stdin message', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'two\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    const result = await commitStagedChanges(scope(), await readStatus(scope()), 'update file\n\nbody');

    expect(result.commitOid).toMatch(/[0-9a-f]{40}/);
    expect((await runGit(['log', '-1', '--format=%s%n%b'], { cwd: repoPath })).stdout).toContain('update file');
  });

  it('rejects empty staged changes and empty messages', async () => {
    await expect(commitStagedChanges(scope(), await readStatus(scope()), 'message')).rejects.toThrow(GitReviewCommitError);
    await expect(commitStagedChanges(scope(), await readStatus(scope()), 'message', { includeUnstaged: true }))
      .rejects.toThrow(GitReviewCommitError);
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'two\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    await expect(commitStagedChanges(scope(), await readStatus(scope()), '   ')).rejects.toThrow(GitReviewCommitError);
  });

  it('commits untracked files when includeUnstaged is enabled', async () => {
    await fs.writeFile(path.join(repoPath, 'new file.txt'), 'new\n');

    const result = await commitStagedChanges(scope(), await readStatus(scope()), 'add untracked', {
      includeUnstaged: true,
    });

    expect(result.commitOid).toMatch(/[0-9a-f]{40}/);
    const { stdout } = await runGit(['show', '--name-status', '--format=', 'HEAD'], { cwd: repoPath });
    expect(stdout).toContain('A\tnew file.txt');
  });

  it('commits unstaged deletions when includeUnstaged is enabled', async () => {
    await fs.rm(path.join(repoPath, 'file.txt'));

    await commitStagedChanges(scope(), await readStatus(scope()), 'delete file', {
      includeUnstaged: true,
    });

    const { stdout } = await runGit(['show', '--name-status', '--format=', 'HEAD'], { cwd: repoPath });
    expect(stdout).toContain('D\tfile.txt');
  });

  it('commits staged and unstaged changes together when includeUnstaged is enabled', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'two\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    await fs.writeFile(path.join(repoPath, 'extra.txt'), 'extra\n');

    await commitStagedChanges(scope(), await readStatus(scope()), 'mixed changes', {
      includeUnstaged: true,
    });

    const { stdout } = await runGit(['show', '--name-status', '--format=', 'HEAD'], { cwd: repoPath });
    expect(stdout).toContain('M\tfile.txt');
    expect(stdout).toContain('A\textra.txt');
  });

  it('keeps staged-only semantics when includeUnstaged is disabled', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'two\n');

    await expect(commitStagedChanges(scope(), await readStatus(scope()), 'unstaged only', {
      includeUnstaged: false,
    })).rejects.toThrow(GitReviewCommitError);
  });

  it('rejects unmerged or in-progress states', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'two\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    const unmergedStatus = await readStatus(scope());
    unmergedStatus.writeDisabledReasons.push('unmerged');
    await expect(commitStagedChanges(scope(), unmergedStatus, 'message')).rejects.toThrow(GitReviewCommitError);

    const inProgressStatus = await readStatus(scope());
    inProgressStatus.writeDisabledReasons.push('in-progress');
    await expect(commitStagedChanges(scope(), inProgressStatus, 'message')).rejects.toThrow(GitReviewCommitError);
  });

  it('runs repository hooks for explicit commits', async () => {
    const hookPath = path.join(repoPath, '.git', 'hooks', 'pre-commit');
    const marker = path.join(repoPath, 'hook-ran');
    await fs.writeFile(hookPath, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\n`);
    await fs.chmod(hookPath, 0o755);
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'hook\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });

    await commitStagedChanges(scope(), await readStatus(scope()), 'hook commit');

    await expect(fs.readFile(marker, 'utf8')).resolves.toContain('ran');
  });

  it('reports a hook rejection separately from a commit that never ran', async () => {
    const hookPath = path.join(repoPath, '.git', 'hooks', 'pre-commit');
    await fs.writeFile(hookPath, '#!/bin/sh\necho "checking files"\necho "lint error in file.txt" >&2\nexit 1\n');
    await fs.chmod(hookPath, 0o755);
    const commands = createReviewWriteCommands({ resolveScope: async () => scope(), readStatus, readDiffs });

    await expect(commands.runReviewCommit('s1', 'nothing staged')).rejects.toThrow('[PRECONDITION_FAILED]');

    await fs.writeFile(path.join(repoPath, 'file.txt'), 'rejected\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    const rejected = commands.runReviewCommit('s1', 'rejected by hook');

    await expect(rejected).rejects.toThrow(/\[COMMIT_FAILED\] checking files\r?\nlint error in file\.txt/);
    expect((await runGit(['log', '-1', '--format=%s'], { cwd: repoPath })).stdout.trim()).toBe('seed');
  });

  it('returns once git exits while a post-commit background process keeps running', async () => {
    const hook = await installBackgroundHook('post-commit');
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'background\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });

    const result = await commitStagedChanges(scope(), await readStatus(scope()), 'background hook');

    await hook.expectStillRunning();
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim()).toBe(result.commitOid);
  });

  it('stages and commits while a clean filter background process keeps running', async () => {
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'filtered\n');
    const status = await readStatus(scope());
    const filter = await installBackgroundHook('clean-filter');
    await fs.writeFile(path.join(repoPath, '.git', 'info', 'attributes'), 'file.txt filter=background\n');
    await runGit(['config', 'filter.background.clean', 'sh .git/hooks/clean-filter'], { cwd: repoPath });

    const result = await commitStagedChanges(scope(), status, 'filtered', { includeUnstaged: true });

    await filter.expectStillRunning();
    expect((await runGit(['show', `${result.commitOid}:file.txt`], { cwd: repoPath })).stdout).toBe('filtered\n');
  });

  it('commits then pushes while hook background processes keep running', async () => {
    await runGit(['branch', '-M', 'main'], { cwd: repoPath });
    const remote = path.join(repoPath, '.git', 'test-remote.git');
    await runGit(['init', '--bare', remote], { cwd: repoPath });
    await runGit(['remote', 'add', 'origin', remote], { cwd: repoPath });
    const postCommit = await installBackgroundHook('post-commit');
    const prePush = await installBackgroundHook('pre-push');
    await fs.writeFile(path.join(repoPath, 'file.txt'), 'commit and push\n');
    await runGit(['add', 'file.txt'], { cwd: repoPath });
    const commands = createReviewWriteCommands({ resolveScope: async () => scope(), readStatus, readDiffs });

    const { commitOid } = await commands.runReviewCommit('s1', 'commit and push');
    await postCommit.expectStillRunning();
    await expect(commands.runReviewPush('s1')).resolves.toMatchObject({ kind: 'pushed' });
    await prePush.expectStillRunning();
    expect((await runGit(['rev-parse', 'refs/heads/main'], { cwd: remote })).stdout.trim()).toBe(commitOid);
  });
});
