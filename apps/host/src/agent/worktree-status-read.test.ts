import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GitProbeSkippedError } from '../../../desktop/src/main/worktree/gitProbeBreaker.ts';
import { createReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.ts';
import { readOnlyWorktreeStatusArgs } from './worktree-status-read.ts';

test('shared status pre-queries start no further Git process once a scan withdraws spawn admission', { timeout: 30_000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-status-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'initial');
  const gitDir = path.join(repo, '.git');
  const checkout = { physical: repo, gitDir, commonDir: gitDir, root: repo };

  const tracePath = path.join(root, 'git-trace.log');
  const previousTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = tracePath;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  });
  const spawnedSubcommands = () => {
    if (!fs.existsSync(tracePath)) return [];
    const subcommands = fs.readFileSync(tracePath, 'utf8').split('\n')
      .map(line => /trace: built-in: git (\S+)/.exec(line)?.[1])
      .filter((subcommand): subcommand is string => subcommand !== undefined);
    fs.rmSync(tracePath);
    return subcommands;
  };

  let admittedSpawns = 0;
  const statusArgs = await readOnlyWorktreeStatusArgs(checkout, createReadOnlyGitBudget({
    assertBeforeSpawn: () => { admittedSpawns += 1; },
  }));
  assert.deepEqual(statusArgs.slice(-2), ['status', '--ignore-submodules=dirty']);
  assert.deepEqual(spawnedSubcommands(), ['rev-parse', 'config', 'ls-files']);
  assert.equal(admittedSpawns, 3);

  let checks = 0;
  await assert.rejects(
    readOnlyWorktreeStatusArgs(checkout, createReadOnlyGitBudget({
      assertBeforeSpawn: () => {
        checks += 1;
        if (checks > 1) throw new GitProbeSkippedError();
      },
    })),
    GitProbeSkippedError,
  );
  assert.deepEqual(spawnedSubcommands(), ['rev-parse']);
  assert.equal(checks, 2);
});
