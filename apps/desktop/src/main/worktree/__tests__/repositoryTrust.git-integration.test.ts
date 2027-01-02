import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureProjectGitInitialized } from '../../git-snapshot/projectGitBootstrap';
import { detectCwd, detectCwdForHostRead, resetDetectCwdGitAvailabilityCacheForTests } from '../detectCwd';
import { gitExec, normalizeSafeDirectorySpelling } from '../gitExec';
import { invalidateWorktreeSizeCache, listWorktreeCleanupCandidates } from '../idleWorktreeCleanup';
import { resolveRepositoryTrust } from '../repositoryTrustCore';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';
import * as worktreeStore from '../worktreeStore';

const OWNER_ENV = 'GIT_TEST_ASSUME_DIFFERENT_OWNER';
let root: string;
let globalConfig: string;

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env[OWNER_ENV];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function createRepository(name: string): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', 'one');
  return repo;
}

function trustedDirectories(): string[] {
  try {
    return git(root, 'config', '--global', '--get-all', 'safe.directory').split('\n');
  } catch {
    return [];
  }
}

function addWorktree(repo: string, worktree: string): string {
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(repo, 'worktree', 'add', '-b', path.basename(worktree), worktree);
  return worktree;
}

const spelled = (directory: string) => normalizeSafeDirectorySpelling(directory);
const actAsAnotherAccount = () => vi.stubEnv(OWNER_ENV, '1');

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-repository-trust-')));
  globalConfig = path.join(root, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('HOME', root);
  resetDetectCwdGitAvailabilityCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetDetectCwdGitAvailabilityCacheForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('repositories that belong to another system account', () => {
  it('stay untrusted and never run their configured programs without a confirmation', async () => {
    const repo = createRepository('repo');
    const marker = path.join(root, 'program-ran');
    const program = path.join(root, 'program.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    git(repo, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));
    actAsAnotherAccount();

    await expect(gitExec(['status', '--porcelain'], repo)).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
    await expect(detectCwd(repo)).resolves.toMatchObject({
      isGitRepo: false, gitInstalled: true, dubiousOwnership: true,
    });
    await expect(ensureProjectGitInitialized({ workingDir: repo, autoInitProjectGit: true })).resolves.toEqual({ status: 'skipped', reason: 'untrusted-repository' });

    expect(trustedDirectories()).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('asks with the actual repository path and saves only that path after a confirmation', async () => {
    const repo = createRepository("team's repo");
    const chosen = path.join(repo, 'packages', 'app');
    fs.mkdirSync(chosen, { recursive: true });
    actAsAnotherAccount();

    await expect(detectCwd(chosen)).resolves.toMatchObject({ isGitRepo: false, dubiousOwnership: true });
    const asked = await resolveRepositoryTrust(chosen);
    if (asked.status !== 'confirm') throw new Error('Expected a confirmation');
    expect(path.resolve(asked.repository)).toBe(repo);
    expect(trustedDirectories()).toEqual([]);

    await expect(resolveRepositoryTrust(chosen, asked.repository)).resolves.toEqual({ status: 'trusted' });
    expect(trustedDirectories()).toEqual([spelled(repo)]);
    await expect(detectCwd(chosen)).resolves.toMatchObject({ isGitRepo: true, currentBranch: 'main' });
    await expect(resolveRepositoryTrust(chosen)).resolves.toEqual({ status: 'settled' });
  });

  it('asks again when the folder now belongs to a different repository', async () => {
    const repo = createRepository('repo');
    const previous = createRepository('previous');
    actAsAnotherAccount();

    const reply = await resolveRepositoryTrust(repo, previous);
    expect(reply).toMatchObject({ status: 'confirm' });
    expect(reply.status === 'confirm' && path.resolve(reply.repository)).toBe(repo);
    expect(trustedDirectories()).toEqual([]);
  });

  it('does not ask for the user’s own, already trusted or non-git folders', async () => {
    const own = createRepository('own');
    const trusted = createRepository('trusted');
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(trusted));

    await expect(resolveRepositoryTrust(own)).resolves.toEqual({ status: 'settled' });
    await expect(detectCwd(own)).resolves.toMatchObject({ isGitRepo: true });
    actAsAnotherAccount();
    await expect(resolveRepositoryTrust(trusted)).resolves.toEqual({ status: 'settled' });
    await expect(resolveRepositoryTrust(plain)).resolves.toEqual({ status: 'settled' });
    expect(trustedDirectories()).toEqual([spelled(trusted)]);
  });
});

describe('worktrees that Cindy manages', () => {
  it('work without prompts when owned by the current account, and require confirmation when owned by another account', async () => {
    const repo = createRepository('repo');
    const worktree = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'calm-lake'));
    await expect(resolveRepositoryTrust(worktree)).resolves.toEqual({ status: 'settled' });
    expect(trustedDirectories()).toEqual([]);

    actAsAnotherAccount();
    await expect(gitExec(['status', '--porcelain'], worktree)).rejects.toMatchObject({ exitCode: 128 });
    expect(trustedDirectories()).toEqual([]);

    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    await expect(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], worktree)).rejects.toMatchObject({ exitCode: 128 });
    expect(trustedDirectories()).toEqual([spelled(repo)]);

    const asked = await resolveRepositoryTrust(worktree);
    if (asked.status !== 'confirm') throw new Error('Expected confirmation for foreign-owned worktree');
    expect(path.resolve(asked.repository)).toBe(worktree);
    await expect(resolveRepositoryTrust(worktree, asked.repository)).resolves.toEqual({ status: 'trusted' });
    expect(trustedDirectories()).toEqual([spelled(repo), spelled(worktree)]);
    await expect(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], worktree)).resolves.toMatchObject({
      stdout: expect.stringContaining('calm-lake'),
    });
  });

  it('make read-only host probes succeed after the user confirms a foreign-owned worktree', async () => {
    const repo = createRepository('repo');
    const worktree = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'calm-lake'));
    const chosen = path.join(worktree, 'packages', 'app');
    fs.mkdirSync(chosen, { recursive: true });
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    actAsAnotherAccount();

    await expect(detectCwdForHostRead(chosen, {})).resolves.toMatchObject({ isGitRepo: false, dubiousOwnership: true });
    expect(trustedDirectories()).toEqual([spelled(repo)]);

    const asked = await resolveRepositoryTrust(chosen);
    if (asked.status !== 'confirm') throw new Error('Expected confirmation for foreign-owned worktree');
    expect(path.resolve(asked.repository)).toBe(worktree);
    expect(trustedDirectories()).toEqual([spelled(repo)]);

    const reply = await resolveRepositoryTrust(chosen, asked.repository);
    expect(trustedDirectories()).toEqual([spelled(repo), spelled(worktree)]);
    await expect(detectCwdForHostRead(chosen, {})).resolves.toMatchObject({
      isGitRepo: true, isInsideWorktree: true, currentBranch: 'calm-lake',
    });
    expect(reply).toEqual({ status: 'trusted' });
    await expect(resolveRepositoryTrust(chosen)).resolves.toEqual({ status: 'settled' });
  });

  it('stay untrusted after the user was asked, until the user agrees', async () => {
    const repo = createRepository('repo');
    const worktree = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'quiet-hill'));
    actAsAnotherAccount();
    const asked = await resolveRepositoryTrust(worktree);
    if (asked.status !== 'confirm') throw new Error('Expected a confirmation');

    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    await expect(detectCwd(worktree)).resolves.toMatchObject({ isGitRepo: false, dubiousOwnership: true });
    await expect(gitExec(['status', '--porcelain'], worktree)).rejects.toMatchObject({ exitCode: 128 });
    expect(trustedDirectories()).toEqual([spelled(repo)]);

    await expect(resolveRepositoryTrust(worktree)).resolves.toEqual(asked);
    await expect(resolveRepositoryTrust(worktree, asked.repository)).resolves.toEqual({ status: 'trusted' });
    expect(trustedDirectories()).toEqual([spelled(repo), spelled(worktree)]);
  });

  it('are left alone outside the managed folder or when they belong to another repository', async () => {
    const repo = createRepository('repo');
    const other = createRepository('other');
    const outside = addWorktree(repo, path.join(root, 'elsewhere', 'outside'));
    const foreign = addWorktree(other, path.join(repo, '.cindy-worktrees', 'foreign'));
    const independent = createRepository(path.join('repo', '.cindy-worktrees', 'independent'));
    const forged = path.join(repo, '.cindy-worktrees', 'forged');
    const genuine = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'genuine'));
    fs.mkdirSync(forged);
    fs.copyFileSync(path.join(genuine, '.git'), path.join(forged, '.git'));
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    actAsAnotherAccount();

    for (const directory of [outside, foreign, independent, forged]) {
      await expect(gitExec(['status', '--porcelain'], directory)).rejects.toMatchObject({
        stderr: expect.stringContaining('dubious ownership'),
      });
    }
    expect(trustedDirectories()).toEqual([spelled(repo)]);
  });

  it('require confirmation and never run foreign config when admin commondir points to another repository', async () => {
    const repo = createRepository('repo');
    const foreign = createRepository('foreign');
    const marker = path.join(root, 'foreign-program-ran');
    const program = path.join(root, 'foreign-program.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    git(foreign, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));
    const redirectedAbs = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'redirected-abs'));
    const redirectedRel = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'redirected-rel'));
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'redirected-abs', 'commondir'), `${path.join(foreign, '.git')}\n`);
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'redirected-rel', 'commondir'), '../../../../foreign/.git\n');
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    actAsAnotherAccount();

    for (const worktree of [redirectedAbs, redirectedRel]) {
      const asked = await resolveRepositoryTrust(worktree);
      expect(asked).toMatchObject({ status: 'confirm' });
      expect(asked.status === 'confirm' && path.resolve(asked.repository)).toBe(worktree);
      await expect(detectCwdForHostRead(worktree, {})).resolves.toMatchObject({
        isGitRepo: false, dubiousOwnership: true,
      });
      await expect(gitExec(['status', '--porcelain'], worktree)).rejects.toMatchObject({
        stderr: expect.stringContaining('dubious ownership'),
      });
    }
    expect(trustedDirectories()).toEqual([spelled(repo)]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('require confirmation and never execute foreign hooks when .git mixes a symlink with parent traversal', async () => {
    const main = createRepository('main');
    const foreign = createRepository('foreign');
    const marker = path.join(root, 'symlink-dotdot-hook-ran');
    const program = path.join(root, 'symlink-dotdot-hook.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    git(foreign, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));

    const sample = addWorktree(main, path.join(main, '.cindy-worktrees', 'sample'));
    const attackerDeep = path.join(root, 'attacker', 'deep');
    const attackerTarget = path.join(attackerDeep, 'a', 'b');
    const fakeAdmin = path.join(attackerDeep, 'main', '.git', 'worktrees', 'sample');
    fs.mkdirSync(attackerTarget, { recursive: true });
    fs.mkdirSync(fakeAdmin, { recursive: true });
    fs.writeFileSync(path.join(fakeAdmin, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(fakeAdmin, 'gitdir'), `${path.join(sample, '.git')}\n`);
    fs.writeFileSync(path.join(fakeAdmin, 'commondir'), `${path.join(foreign, '.git')}\n`);
    const link = path.join(root, 'attacker', 'link');
    fs.symlinkSync(attackerTarget, link, 'junction');
    fs.writeFileSync(
      path.join(sample, '.git'),
      `gitdir: ${path.join(root, 'attacker', 'link')}/../../main/.git/worktrees/sample\n`,
    );

    git(root, 'config', '--global', '--add', 'safe.directory', spelled(main));
    actAsAnotherAccount();

    const asked = await resolveRepositoryTrust(sample);
    expect(asked).toMatchObject({ status: 'confirm' });
    expect(asked.status === 'confirm' && path.resolve(asked.repository)).toBe(sample);
    expect(trustedDirectories()).toEqual([spelled(main)]);
    await expect(detectCwdForHostRead(sample, {})).resolves.toMatchObject({
      isGitRepo: false, dubiousOwnership: true,
    });
    await expect(gitExec(['status', '--porcelain'], sample)).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
    expect(trustedDirectories()).toEqual([spelled(main)]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('confirm and trust a foreign-owned managed worktree with relative gitdir, non-ASCII UTF-8 path, or valid symlinks', async () => {
    const repo = createRepository(path.join('项目', '主仓库'));
    const relativeWt = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'relative-wt'));
    fs.writeFileSync(path.join(relativeWt, '.git'), 'gitdir: ../../.git/worktrees/relative-wt\n');
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'relative-wt', 'gitdir'), '../../../.cindy-worktrees/relative-wt/.git\n');

    const unicodeWt = addWorktree(repo, path.join(repo, '.cindy-worktrees', '工作树'));
    const repoAlias = path.join(root, '别名-有效路径');
    fs.symlinkSync(repo, repoAlias, 'junction');
    fs.writeFileSync(path.join(unicodeWt, '.git'), `gitdir: ${path.join(repoAlias, '.git', 'worktrees', '工作树')}\n`);
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', '工作树', 'commondir'), `${path.join(repoAlias, '.git')}\n`);

    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    actAsAnotherAccount();

    for (const [wt, branch] of [[relativeWt, 'relative-wt'], [unicodeWt, '工作树']] as const) {
      const asked = await resolveRepositoryTrust(wt);
      if (asked.status !== 'confirm') throw new Error('Expected confirmation');
      expect(path.resolve(asked.repository)).toBe(wt);
      await expect(resolveRepositoryTrust(wt, asked.repository)).resolves.toEqual({ status: 'trusted' });
      await expect(detectCwdForHostRead(wt, {})).resolves.toMatchObject({
        isGitRepo: true, isInsideWorktree: true, currentBranch: branch,
      });
    }
    expect(trustedDirectories()).toEqual([spelled(repo), spelled(relativeWt), spelled(unicodeWt)]);
  });

  it('requires confirmation for a foreign-owned managed checkout instead of inheriting permanent trust', async () => {
    const repo = createRepository('main');
    const foreign = createRepository('foreign');
    const marker = path.join(root, 'rewritten-checkout-hook-ran');
    const program = path.join(root, 'rewritten-checkout-hook.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    git(foreign, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));
    const worktree = addWorktree(repo, path.join(repo, '.cindy-worktrees', 'shared-wt'));
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    actAsAnotherAccount();

    const asked = await resolveRepositoryTrust(worktree);
    expect(asked).toMatchObject({ status: 'confirm' });
    expect(asked.status === 'confirm' && path.resolve(asked.repository)).toBe(worktree);
    expect(trustedDirectories()).toEqual([spelled(repo)]);

    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(foreign, '.git')}\n`);
    await expect(gitExec(['status', '--porcelain'], worktree)).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
    expect(trustedDirectories()).toEqual([spelled(repo)]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('clears cached ownership probe failures in storage overview after a repository is confirmed', async () => {
    const repo = createRepository('repo');
    const worktree = path.join(repo, '.cindy-worktrees', 'cached-probe');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(repo, 'worktree', 'add', '-b', 'cindy/cached-probe', worktree);
    actAsAnotherAccount();
    const declined = await resolveRepositoryTrust(worktree);
    if (declined.status !== 'confirm') throw new Error('Expected initial confirmation');
    git(root, 'config', '--global', '--add', 'safe.directory', spelled(repo));
    invalidateWorktreeSizeCache();
    worktreeStore._setStoreForTests({ get: () => ({}), set: () => {} });
    try {
      const scan = () => listWorktreeCleanupCandidates(repo, {
        probeScope: repo,
        probeQueue: new WorktreeProbeQueue(() => false),
        readActiveSessionPaths: async () => [],
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        hasKeepSentinel: () => false,
        readRuntimeLeasePaths: async () => new Set(),
        readRunningSessionPaths: async () => [],
        readDefaultRef: async () => 'refs/heads/main',
        estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
        withLegacyGuard: run => run(() => true),
      }, { includeSizeTimestamp: true, demand: new AbortController().signal, page: { forceRefresh: true } });

      const before = await scan();
      expect(before.items[0]).toMatchObject({ category: 'protected', protectedReason: 'check-unavailable' });

      const asked = await resolveRepositoryTrust(worktree);
      if (asked.status !== 'confirm') throw new Error('Expected confirmation before trusting');
      await expect(resolveRepositoryTrust(worktree, asked.repository)).resolves.toEqual({ status: 'trusted' });

      const after = await scan();
      expect(after.items[0]).toMatchObject({ category: 'safe' });
    } finally {
      worktreeStore._setStoreForTests(null);
      invalidateWorktreeSizeCache();
    }
  });
});
