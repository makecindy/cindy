import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  parseMergeTreeConflictFiles,
  readBranchSyncStatus,
  readOriginDefaultBranch,
  syncBranch,
  tryFastForwardDefaultBranchAfterMerge,
} from '../branchSync';
import * as gitModule from '../gitExec';
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
let root: string;
let remote: string;
let seed: string;
let sequence = 0;
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Cindy Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}
function commit(cwd: string, file: string, content: string) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-branch-sync-'));
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  seed = path.join(root, 'seed');
  remote = path.join(root, 'remote.git');
  fs.mkdirSync(seed);
  git(seed, 'init', '-b', 'main');
  commit(seed, 'base', 'base');
  git(root, 'clone', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const branch = `case-${++sequence}`;
  const repo = path.join(root, branch);
  git(root, 'clone', remote, repo);
  git(repo, 'config', 'user.name', 'Cindy Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'checkout', '-b', branch);
  git(repo, 'push', '-u', 'origin', branch);
  git(seed, 'checkout', '-B', branch, 'main');
  return {
    repo,
    branch,
    req: { baseRepo: repo, branch },
    advance: (file = 'base') => {
      const sha = commit(seed, file, `remote-${branch}`);
      git(seed, 'push', 'origin', branch);
      return sha;
    },
  };
}
it('fetches and fast-forwards the checked-out branch while preserving unrelated dirty files', async () => {
  const f = fixture();
  const sha = f.advance();
  fs.writeFileSync(path.join(f.repo, 'keep'), 'uncommitted');
  const result = await syncBranch(f.req);
  expect(result.updated).toBe(1);
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(sha);
  expect(fs.readFileSync(path.join(f.repo, 'base'), 'utf8')).toBe(`remote-${f.branch}`);
  expect(fs.readFileSync(path.join(f.repo, 'keep'), 'utf8')).toBe('uncommitted');
  expect(result.status.dirtyFiles).toBe(1);
});
it('reports receiving progress for a small object count instead of silently unpacking it', async () => {
  const f = fixture();
  f.advance();
  const original = gitModule.gitExec;
  const progress: string[] = [];
  const spy = vi.spyOn(gitModule, 'gitExec').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[0].includes('--progress')) progress.push(result.stderr);
    return result;
  });
  try {
    expect((await syncBranch(f.req)).updated).toBe(1);
    expect(progress.join('')).toMatch(/Receiving objects:.*100%/);
  } finally {
    spy.mockRestore();
  }
});
it('updates an unchecked local ref without changing the current checkout', async () => {
  const f = fixture();
  const sha = f.advance();
  git(f.repo, 'checkout', 'main');
  const before = git(f.repo, 'rev-parse', 'HEAD');
  expect((await syncBranch(f.req)).updated).toBe(1);
  expect(git(f.repo, 'rev-parse', f.branch)).toBe(sha);
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
});
it('fast-forwards the directory where the selected branch is checked out, including linked worktrees', async () => {
  const f = fixture();
  git(f.repo, 'checkout', 'main');
  const checkout = path.join(root, 'linked');
  git(f.repo, 'worktree', 'add', checkout, f.branch);
  const sha = f.advance();
  const result = await syncBranch(f.req);
  expect(result.status.checkoutPath).toBe(fs.realpathSync(checkout).replaceAll('\\', '/'));
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(sha);
  expect(fs.readFileSync(path.join(checkout, 'base'), 'utf8')).toBe(`remote-${f.branch}`);
});
it('leaves divergent branches unchanged', async () => {
  const f = fixture();
  const local = commit(f.repo, 'local', 'local');
  f.advance();
  const result = await syncBranch(f.req);
  expect(result.status).toMatchObject({ blocked: 'diverged', ahead: 1, behind: 1 });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(local);
});
it.each(['tracked', 'untracked'])(
  'blocks overlapping %s changes and keeps their bytes',
  async (kind) => {
    const f = fixture();
    const file = kind === 'tracked' ? 'base' : 'new-file';
    f.advance(file);
    fs.writeFileSync(path.join(f.repo, file), 'user changes');
    const before = git(f.repo, 'rev-parse', 'HEAD');
    expect((await syncBranch(f.req)).status.blocked).toBe('conflict');
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(fs.readFileSync(path.join(f.repo, file), 'utf8')).toBe('user changes');
  },
);
it('retains unpushed local commits and reports already-current on the next fetch', async () => {
  const f = fixture();
  const local = commit(f.repo, 'local', 'local');
  expect(await syncBranch(f.req)).toMatchObject({ updated: 0, status: { ahead: 1, behind: 0 } });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(local);
  git(f.repo, 'push');
  expect(await syncBranch(f.req)).toMatchObject({ updated: 0, status: { ahead: 0, behind: 0 } });
});
it('fetches a remote-only source without touching a same-named local branch', async () => {
  const f = fixture();
  const before = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'branch', `origin/${f.branch}`);
  const sha = f.advance();
  const result = await syncBranch({ baseRepo: f.repo, branch: `refs/remotes/origin/${f.branch}` });
  expect(result.updated).toBe(1);
  expect(git(f.repo, 'rev-parse', `refs/remotes/origin/${f.branch}`)).toBe(sha);
  expect(git(f.repo, 'rev-parse', `refs/heads/origin/${f.branch}`)).toBe(before);
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
});
it('honors a configured tracking remote and branch rather than origin/same-name', async () => {
  const f = fixture();
  const sha = f.advance();
  git(f.repo, 'remote', 'rename', 'origin', 'upstream');
  git(f.repo, 'branch', '-m', 'renamed');
  const result = await syncBranch({ baseRepo: f.repo, branch: 'renamed' });
  expect(result.status).toMatchObject({ remote: 'upstream', remoteBranch: f.branch });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(sha);
});
it('falls back to origin/same-name without upstream configuration; disables missing refs and remotes', async () => {
  const f = fixture();
  git(f.repo, 'branch', '--unset-upstream');
  expect(await readBranchSyncStatus(f.req)).toMatchObject({
    remote: 'origin',
    remoteBranch: f.branch,
  });
  git(f.repo, 'update-ref', '-d', `refs/remotes/origin/${f.branch}`);
  expect((await readBranchSyncStatus(f.req)).blocked).toBeUndefined();
  expect((await syncBranch(f.req)).status.blocked).toBeUndefined();
  git(f.repo, 'push', 'origin', '--delete', f.branch);
  expect((await syncBranch(f.req)).status.blocked).toBe('missing-remote');
  git(f.repo, 'remote', 'remove', 'origin');
  fs.writeFileSync(path.join(f.repo, 'dirty-without-remote'), 'user changes');
  expect((await syncBranch(f.req)).status).toMatchObject({ blocked: 'no-remote', dirtyFiles: 1 });
});
it('runs checkout authorization before Git probes that checkout', async () => {
  const fixtureRepo = fixture();
  const denied = new Error('checkout authorization denied');
  const resolveAuthorizedCheckout = vi.fn(async () => { throw denied; });
  const gitExec = vi.spyOn(gitModule, 'gitExec');
  try {
    await expect(readBranchSyncStatus(fixtureRepo.req, { readOnly: true, resolveAuthorizedCheckout })).rejects.toBe(denied);
    expect(resolveAuthorizedCheckout).toHaveBeenCalledOnce();
    expect(gitExec.mock.calls.some(([args]) => args.includes('status') || args.includes('--git-common-dir'))).toBe(false);
  } finally {
    gitExec.mockRestore();
  }
});
it('uses a valid origin/HEAD, otherwise main then master, and never upstream', async () => {
  const f = fixture();
  git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${f.branch}`);
  expect(await readOriginDefaultBranch(f.repo)).toBe(`refs/remotes/origin/${f.branch}`);
  git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/missing');
  expect(await readOriginDefaultBranch(f.repo)).toBe('refs/remotes/origin/main');
  git(f.repo, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  expect(await readOriginDefaultBranch(f.repo)).toBe('refs/remotes/origin/main');
  git(f.repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  git(f.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  expect(await readOriginDefaultBranch(f.repo)).toBe('refs/remotes/origin/master');
  git(f.repo, 'update-ref', '-d', 'refs/remotes/origin/master');
  git(f.repo, 'update-ref', 'refs/remotes/upstream/main', 'HEAD');
  expect(await readOriginDefaultBranch(f.repo)).toBeUndefined();
});

it('keeps HEAD, staged content and dirty bytes when Git discovers an overlap after the preflight', async () => {
  const f = fixture();
  f.advance();
  const before = git(f.repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'staged'), 'staged change');
  git(f.repo, 'add', 'staged');
  git(f.repo, 'config', 'merge.autostash', 'true');
  const index = git(f.repo, 'ls-files', '--stage');
  const realGit = gitModule.gitExec;
  const spy = vi.spyOn(gitModule, 'gitExec').mockImplementation(async (args, cwd, opts) => {
    if (args[0] === 'merge') fs.writeFileSync(path.join(f.repo, 'base'), 'arrived during fetch');
    return realGit(args, cwd, opts);
  });
  try {
    expect((await syncBranch(f.req)).status.blocked).toBe('conflict');
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(f.repo, 'ls-files', '--stage')).toBe(index);
    expect(fs.readFileSync(path.join(f.repo, 'base'), 'utf8')).toBe('arrived during fetch');
    expect(fs.readFileSync(path.join(f.repo, 'staged'), 'utf8')).toBe('staged change');
    expect(git(f.repo, 'stash', 'list')).toBe('');
  } finally {
    spy.mockRestore();
  }
});
it('disables a branch with no upstream when only a non-origin remote is configured', async () => {
  const f = fixture();
  git(f.repo, 'branch', '--unset-upstream');
  git(f.repo, 'remote', 'rename', 'origin', 'upstream');
  expect((await readBranchSyncStatus(f.req)).blocked).toBe('no-remote');
});

it('refuses a branch forced into multiple worktrees without changing either checkout', async () => {
  const f = fixture();
  const checkout = path.join(root, 'duplicate-checkout');
  git(f.repo, 'worktree', 'add', '--force', checkout, f.branch);
  f.advance();
  const snapshot = (cwd: string) => ({
    head: git(cwd, 'rev-parse', 'HEAD'),
    index: git(cwd, 'ls-files', '--stage'),
    bytes: fs.readFileSync(path.join(cwd, 'base'), 'utf8'),
  });
  const before = [snapshot(f.repo), snapshot(checkout)];
  expect((await readBranchSyncStatus(f.req)).blocked).toBe('multiple-checkouts');
  expect(await syncBranch(f.req)).toMatchObject({
    updated: 0,
    status: { blocked: 'multiple-checkouts' },
  });
  expect([snapshot(f.repo), snapshot(checkout)]).toEqual(before);
  expect(git(f.repo, 'rev-parse', f.branch)).toBe(before[0].head);
});

it('refuses to overwrite an ignored file with a remotely tracked file', async () => {
  const f = fixture();
  f.advance('config.json');
  fs.appendFileSync(
    path.resolve(f.repo, git(f.repo, 'rev-parse', '--git-path', 'info/exclude')),
    '\nconfig.json\n',
  );
  fs.writeFileSync(path.join(f.repo, 'config.json'), 'local ignored configuration');
  const before = git(f.repo, 'rev-parse', 'HEAD');
  const index = git(f.repo, 'ls-files', '--stage');
  expect(git(f.repo, 'status', '--porcelain')).toBe('');
  expect(await syncBranch(f.req)).toMatchObject({ updated: 0, status: { blocked: 'conflict' } });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(f.repo, 'ls-files', '--stage')).toBe(index);
  expect(fs.readFileSync(path.join(f.repo, 'config.json'), 'utf8')).toBe(
    'local ignored configuration',
  );
});

it('refuses an unchecked-branch write if another worktree checks it out after preflight', async () => {
  const f = fixture();
  f.advance();
  const before = git(f.repo, 'rev-parse', f.branch);
  git(f.repo, 'checkout', 'main');
  const checkout = path.join(root, 'late-checkout');
  let index: string | undefined;
  const realGit = gitModule.gitExec;
  const spy = vi.spyOn(gitModule, 'gitExec').mockImplementation(async (args, cwd, opts) => {
    if (args[0] === 'fetch' && args.includes('.')) {
      git(f.repo, 'worktree', 'add', checkout, f.branch);
      index = git(checkout, 'ls-files', '--stage');
    }
    return realGit(args, cwd, opts);
  });
  try {
    expect(await syncBranch(f.req)).toMatchObject({ updated: 0, status: { blocked: 'changed' } });
    expect(index).toBeDefined();
    expect(git(f.repo, 'rev-parse', f.branch)).toBe(before);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(checkout, 'ls-files', '--stage')).toBe(index);
    expect(fs.readFileSync(path.join(checkout, 'base'), 'utf8')).toBe('base');
  } finally {
    spy.mockRestore();
  }
});

it('detects conflict-free divergence with merge-tree and rebases cleanly when strategy=rebase', async () => {
  const f = fixture();
  f.advance('remote-file');
  commit(f.repo, 'local-file', 'local non-overlapping commit');
  git(f.repo, 'fetch', 'origin');

  const preflight = await readBranchSyncStatus(f.req);
  expect(preflight).toMatchObject({
    blocked: 'diverged',
    ahead: 1,
    behind: 1,
    divergedConflict: false,
  });

  expect(await syncBranch(f.req)).toMatchObject({ updated: 0, status: { blocked: 'diverged' } });

  const synced = await syncBranch({ ...f.req, strategy: 'rebase' });
  expect(synced).toMatchObject({
    updated: 1,
    syncedMode: 'rebase',
    status: { ahead: 1, behind: 0 },
  });
  expect(synced.status.blocked).toBeUndefined();
  expect(fs.existsSync(path.join(f.repo, 'remote-file'))).toBe(true);
  expect(fs.existsSync(path.join(f.repo, 'local-file'))).toBe(true);
});

it('reports conflicting paths via merge-tree and refuses rebase without leaving rebase in progress', async () => {
  const f = fixture();
  f.advance('base');
  const before = commit(f.repo, 'base', 'local conflicting change');
  git(f.repo, 'fetch', 'origin');

  const preflight = await readBranchSyncStatus(f.req);
  expect(preflight).toMatchObject({
    blocked: 'diverged',
    divergedConflict: true,
    divergedConflictFiles: ['base'],
  });

  const attempted = await syncBranch({ ...f.req, strategy: 'rebase' });
  expect(attempted).toMatchObject({
    updated: 0,
    status: { blocked: 'diverged', divergedConflict: true },
  });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(before);
  expect(fs.existsSync(path.join(f.repo, '.git', 'rebase-merge'))).toBe(false);
});

it('keeps an ignored file when the remote starts tracking its path', async () => {
  const f = fixture();
  commit(f.repo, '.gitignore', 'config.json\n');
  fs.writeFileSync(path.join(f.repo, 'config.json'), 'private local config');
  f.advance('config.json');
  const local = commit(f.repo, 'local-file', 'local change');
  git(f.repo, 'fetch', 'origin');
  expect(await readBranchSyncStatus(f.req)).toMatchObject({ blocked: 'diverged', divergedConflict: true });
  expect(await syncBranch({ ...f.req, strategy: 'rebase' })).toMatchObject({ updated: 0 });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(local);
  expect(fs.readFileSync(path.join(f.repo, 'config.json'), 'utf8')).toBe('private local config');
});

function checkoutBeforeRemoteChange(scenario: string, name: string) {
  const upstream = path.join(root, 'upstream-' + scenario);
  const repo = path.join(root, 'checkout-' + scenario);
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-b', 'main');
  commit(upstream, name, 'sample');
  git(root, 'clone', upstream, repo);
  git(repo, 'config', 'user.name', 'Cindy Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  commit(upstream, 'README.md', 'unrelated change');
  git(repo, 'fetch', 'origin');
  return repo;
}

it.each(['untrack', 'rename', 'leading-space', 'no-copy'] as const)(
  'checks locally removed files still tracked upstream before automatic rebase: %s',
  async scenario => {
    const name = scenario === 'leading-space' ? ' settings.json' : 'settings.json';
    const repo = checkoutBeforeRemoteChange(scenario, name);
    if (scenario === 'rename') git(repo, 'mv', name, 'settings.sample.json');
    else if (scenario !== 'no-copy') git(repo, 'rm', '--cached', name);
    else git(repo, 'rm', name);
    commit(repo, '.gitignore', name + '\n');
    const local = path.join(repo, name);
    if (scenario !== 'no-copy') fs.writeFileSync(local, 'private configuration');
    const req = { baseRepo: repo, branch: 'main' };
    const original = git(repo, 'rev-parse', 'HEAD');
    const status = await readBranchSyncStatus(req, { readOnly: true });
    expect(status).toMatchObject({ blocked: 'diverged', ahead: 1, behind: 1, dirtyFiles: 0 });
    const result = await syncBranch({ ...req, strategy: 'rebase' });
    if (scenario === 'no-copy') {
      expect(status.divergedConflict).toBe(false);
      expect(result).toMatchObject({ updated: 1, syncedMode: 'rebase' });
      expect(fs.existsSync(local)).toBe(false);
    } else {
      expect.soft(status.divergedConflict).toBe(true);
      expect.soft(result).toMatchObject({ updated: 0, status: { blocked: 'diverged', divergedConflict: true } });
      expect.soft(git(repo, 'rev-parse', 'HEAD')).toBe(original);
      expect(fs.existsSync(local) && fs.readFileSync(local, 'utf8')).toBe('private configuration');
    }
  },
  30_000,
);

it.each(['tracked-only', 'ignored-child', 'literal-directory'] as const)(
  'checks directory replacements before automatic rebase: %s',
  async scenario => {
    const name = scenario === 'literal-directory' ? 'settings[1].json' : 'settings.json';
    const repo = checkoutBeforeRemoteChange(scenario, name);
    git(repo, 'rm', '--', name);
    fs.mkdirSync(path.join(repo, name));
    const tracked = path.join(name, 'public.txt');
    const hidden = scenario === 'ignored-child' ? path.join(name, 'hidden.txt') : 'settings1.json';
    if (scenario !== 'tracked-only') {
      fs.writeFileSync(path.join(repo, '.gitignore'), hidden.split(path.sep).join('/') + '\n');
      git(repo, 'add', '.gitignore');
      fs.writeFileSync(path.join(repo, hidden), 'private local');
    }
    commit(repo, tracked, 'tracked local');
    const req = { baseRepo: repo, branch: 'main' };
    const original = git(repo, 'rev-parse', 'HEAD');
    const blocked = scenario === 'ignored-child';
    for (const readOnly of [true, false]) {
      expect.soft(await readBranchSyncStatus(req, { readOnly })).toMatchObject({
        blocked: 'diverged', ahead: 1, behind: 1, dirtyFiles: 0, divergedConflict: blocked,
      });
    }
    const result = await syncBranch({ ...req, strategy: 'rebase' });
    if (blocked) {
      expect.soft(result).toMatchObject({ updated: 0, status: { blocked: 'diverged', divergedConflict: true } });
      expect.soft(git(repo, 'rev-parse', 'HEAD')).toBe(original);
    } else {
      expect.soft(result).toMatchObject({ updated: 1, syncedMode: 'rebase' });
    }
    expect(fs.readFileSync(path.join(repo, tracked), 'utf8')).toBe('tracked local');
    if (scenario !== 'tracked-only') expect(fs.readFileSync(path.join(repo, hidden), 'utf8')).toBe('private local');
  },
  30_000,
);

it('refuses automatic rebase of local merge commits', async () => {
  const f = fixture();
  git(f.repo, 'checkout', '-b', 'side');
  commit(f.repo, 'side-file', 'side change');
  git(f.repo, 'checkout', f.branch);
  git(f.repo, 'merge', '--no-ff', 'side', '-m', 'merge side');
  const local = git(f.repo, 'rev-parse', 'HEAD');
  f.advance('remote-file');
  git(f.repo, 'fetch', 'origin');
  expect(await readBranchSyncStatus(f.req)).toMatchObject({ blocked: 'diverged', divergedConflict: true });
  expect(await syncBranch({ ...f.req, strategy: 'rebase' })).toMatchObject({ updated: 0 });
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(local);
});

it('auto fast-forwards clean default branch after merge and skips dirty or ahead checkouts', async () => {
  const repo = path.join(root, `auto-ff-${++sequence}`);
  git(root, 'clone', remote, repo);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

  git(seed, 'checkout', 'main');
  const nextSha = commit(seed, 'merged-pr.txt', 'merged PR commit');
  git(seed, 'push', 'origin', 'main');

  const dirtyBefore = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'uncommitted');
  expect(await tryFastForwardDefaultBranchAfterMerge(repo)).toEqual({
    status: 'skipped',
    reason: 'dirty',
  });
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(dirtyBefore);

  fs.unlinkSync(path.join(repo, 'scratch.txt'));
  expect(await tryFastForwardDefaultBranchAfterMerge(repo, async () => true)).toEqual({
    status: 'skipped', reason: 'busy',
  });
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(dirtyBefore);
  expect(await tryFastForwardDefaultBranchAfterMerge(repo)).toEqual({
    status: 'updated',
    branch: 'main',
    updated: 1,
  });
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(nextSha);

  const aheadSha = commit(repo, 'local-unpushed.txt', 'unpushed');
  expect(await tryFastForwardDefaultBranchAfterMerge(repo)).toEqual({
    status: 'skipped',
    reason: 'ahead',
  });
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(aheadSha);
});

it('protects an ignored file with a case-only upstream name difference', async ({ skip }) => {
  const probe = path.join(root, 'case-probe');
  fs.writeFileSync(probe, '');
  if (!fs.existsSync(path.join(root, 'CASE-PROBE'))) skip();
  const { repo, req, advance } = fixture();
  const head = commit(repo, '.gitignore', 'config.json\n');
  const local = path.join(repo, 'config.json');
  fs.writeFileSync(local, 'local settings');
  advance('Config.json');
  const result = await syncBranch({ ...req, strategy: 'rebase' });
  expect.soft(result).toMatchObject({ updated: 0, status: { blocked: 'diverged', divergedConflict: true } });
  expect.soft(git(repo, 'rev-parse', 'HEAD')).toBe(head);
  expect(fs.readFileSync(local, 'utf8')).toBe('local settings');
});

it.each(['move 201 files', 'ignored ancestor file'] as const)(
  'checks paths below a locally removed directory: %s',
  async scenario => {
    const moving = scenario === 'move 201 files';
    const upstream = path.join(root, 'source-' + scenario);
    const repo = path.join(root, 'local-' + scenario);
    fs.mkdirSync(path.join(upstream, 'old'), { recursive: true });
    git(upstream, 'init', '-b', 'main');
    const files = Array.from({ length: moving ? 201 : 1 }, (_, i) => 'file-' + i);
    for (const file of files) fs.writeFileSync(path.join(upstream, 'old', file), file);
    git(upstream, 'add', 'old');
    git(upstream, 'commit', '-m', 'initial directory');
    git(root, 'clone', upstream, repo);
    git(repo, 'config', 'user.name', 'Cindy Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    if (moving) {
      git(repo, 'mv', 'old', 'new');
      git(repo, 'commit', '-m', 'move directory');
    } else {
      git(repo, 'rm', '-r', 'old');
      commit(repo, '.gitignore', '/old\n');
      fs.writeFileSync(path.join(repo, 'old'), 'local settings');
    }
    const head = git(repo, 'rev-parse', 'HEAD');
    commit(upstream, 'README.md', 'remote change');
    const result = await syncBranch({ baseRepo: repo, branch: 'main', strategy: 'rebase' });
    if (moving) {
      expect.soft(result).toMatchObject({ updated: 1, syncedMode: 'rebase' });
      expect(files.map(file => fs.readFileSync(path.join(repo, 'new', file), 'utf8'))).toEqual(files);
      expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('remote change');
    } else {
      expect.soft(result).toMatchObject({ updated: 0, status: { blocked: 'diverged', divergedConflict: true } });
      expect.soft(git(repo, 'rev-parse', 'HEAD')).toBe(head);
      const local = path.join(repo, 'old');
      expect(fs.existsSync(local) && fs.readFileSync(local, 'utf8')).toBe('local settings');
    }
  },
);

it.for(['ignored', 'outside', 'nested', 'tracked', 'directory'] as const)(
  'checks ancestors of incoming files before automatic rebase: %s',
  async (scenario, { skip }) => {
    const { repo, req, advance } = fixture();
    const parent = scenario === 'nested' ? 'profiles/work/config' : 'config';
    const child = scenario === 'nested' ? 'settings/app.json' : 'app.json';
    const file = path.join(parent, child);
    const entry = path.join(repo, parent);
    const tracked = scenario === 'tracked';
    const directory = scenario === 'directory';
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    advance(file);
    if (tracked) {
      git(repo, 'pull', '--ff-only');
      git(repo, 'rm', '-r', parent);
      advance('remote-change');
    }
    const target = scenario === 'ignored' ? path.join(repo, 'private') : path.join(root, req.branch + '-private');
    fs.mkdirSync(path.dirname(path.join(target, child)), { recursive: true });
    fs.writeFileSync(path.join(target, child), 'local');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    if (directory) {
      fs.mkdirSync(entry);
    } else {
      try {
        fs.symlinkSync(target, entry, 'dir');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip();
        throw error;
      }
      git(repo, 'config', 'core.symlinks', 'true');
    }
    if (tracked) git(repo, 'add', parent);
    const head = commit(repo, '.gitignore', '/private\n/' + parent + '\n');
    git(repo, 'fetch', 'origin');
    const blocked = !tracked && !directory;
    expect.soft(await readBranchSyncStatus(req, { readOnly: true })).toMatchObject({
      blocked: 'diverged', dirtyFiles: 0, divergedConflict: blocked,
    });
    const result = await syncBranch({ ...req, strategy: 'rebase' });
    if (blocked) {
      expect.soft(result.updated).toBe(0);
      expect.soft(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    } else {
      expect(result).toMatchObject({ updated: 1, syncedMode: 'rebase' });
    }
    if (directory) expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe('remote-' + req.branch);
    else expect(fs.readlinkSync(entry)).toBe(target);
    expect(fs.readFileSync(path.join(target, child), 'utf8')).toBe('local');
  },
);

it('returns original conflict names with Unicode and spaces on diverged branches', async () => {
  const repo = path.join(root, 'conflict-names');
  fs.mkdirSync(repo);
  const names = ['说明.txt', ' a b.txt'];
  const addBoth = (text: string) => {
    for (const name of names) fs.writeFileSync(path.join(repo, name), text + '\n');
    git(repo, 'add', '--', ...names);
    git(repo, 'commit', '-m', text);
  };
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'core.quotePath', 'true');
  git(repo, 'remote', 'add', 'origin', '.');
  addBoth('common');
  git(repo, 'checkout', '-b', 'other');
  addBoth('remote');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'checkout', 'main');
  addBoth('local');
  const status = await readBranchSyncStatus({ baseRepo: repo, branch: 'main' });
  expect(status).toMatchObject({ blocked: 'diverged', divergedConflict: true, ahead: 1, behind: 1 });
  expect(status.divergedConflictFiles).toEqual([' a b.txt', '说明.txt']);
}, 60_000);

it('preserves quotes and newlines, drops duplicates and limits the conflict preview', () => {
  const paths = ['a"b', 'line\nbreak', 'trailing ', 'a"b', '4', '5', '6', '7'];
  expect(parseMergeTreeConflictFiles(['a'.repeat(40), ...paths, ''].join('\0')))
    .toEqual(['a"b', 'line\nbreak', 'trailing ', '4', '5', '6']);
  expect(parseMergeTreeConflictFiles('a'.repeat(64) + '\0')).toEqual([]);
});

it.for([
  { stop: 'the hidden file itself conflicts', incoming: 'private.conf', local: 'private.conf' },
  { stop: 'another file conflicts', incoming: 'shared.txt', local: 'shared.txt' },
  { stop: 'commit signing fails', incoming: 'remote.txt', local: 'local.txt', signing: true },
  { stop: 'commit signing fails after its directory became a file', incoming: 'remote.txt', local: 'local.txt', signing: true, hidden: 'conf/private.conf' },
  { stop: 'commit signing fails after a binary gained a carriage return', incoming: 'remote.txt', local: 'local.txt', signing: true, attributes: 'private.conf -text\n', content: '\x11\n"\0', edit: '\x11\r\n"\0' },
  { stop: 'commit signing fails after a file became a link to the same bytes', incoming: 'remote.txt', local: 'local.txt', signing: true, content: 'shared', edit: 'shared', link: 'disk' },
  { stop: 'commit signing fails after a link became a file with the same bytes', incoming: 'remote.txt', local: 'local.txt', signing: true, content: 'shared', edit: 'shared', link: 'index' },
])('keeps an assume-unchanged edit when replay would stop because $stop', async ({ incoming, local, signing, hidden = 'private.conf', attributes = '', content = 'base', edit = 'private', link }, { skip }) => {
  const write = (file: string, text: string, asLink: boolean) => {
    if (!asLink) return fs.writeFileSync(file, text);
    try {
      fs.symlinkSync(text, file, 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('requires permission to create symlinks');
      throw error;
    }
  };
  const f = fixture();
  const edited = path.join(f.repo, hidden.split('/')[0]!);
  fs.writeFileSync(path.join(f.repo, '.gitignore'), 'private.conf\nconf\n');
  fs.mkdirSync(path.dirname(path.join(f.repo, hidden)), { recursive: true });
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), attributes);
  write(path.join(f.repo, hidden), content, link === 'index');
  git(f.repo, 'add', '-f', '.gitignore', '.gitattributes', hidden);
  git(f.repo, 'commit', '-m', 'tracked config');
  git(f.repo, 'push');
  git(seed, 'pull', '--ff-only', 'origin', f.branch);
  const change = (cwd: string, file: string, content: string) => {
    fs.writeFileSync(path.join(cwd, file), content);
    git(cwd, 'add', '-f', '--', file);
    git(cwd, 'commit', '-m', content);
  };
  change(seed, incoming, 'final');
  git(seed, 'push', 'origin', f.branch);
  change(f.repo, local, 'early');
  change(f.repo, local, 'final');
  if (signing) {
    git(f.repo, 'config', 'commit.gpgSign', 'true');
    git(f.repo, 'config', 'gpg.program', 'false');
  }
  git(f.repo, 'update-index', '--assume-unchanged', hidden);
  fs.rmSync(edited, { recursive: true });
  write(edited, edit, link === 'disk');
  git(f.repo, 'fetch', 'origin');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'merge-tree', '--write-tree', 'HEAD', `origin/${f.branch}`);

  const result = await syncBranch({ ...f.req, strategy: 'rebase' });

  const kept = fs.lstatSync(edited);
  expect(kept.isSymbolicLink()).toBe(link === 'disk');
  expect(kept.isSymbolicLink() ? fs.readlinkSync(edited) : kept.isFile() && fs.readFileSync(edited, 'utf8')).toBe(edit);
  expect(result.status).toMatchObject({ blocked: 'diverged', divergedConflict: true });
  expect(result.updated).toBe(0);
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
});

it.for([
  { name: 'a file that local commits removed and restored', mode: '100644', early: null },
  { name: 'a link replaced by a file', mode: '120000', early: 'early' },
  { name: 'a link pointing somewhere else', mode: '120000', early: 'early', link: true },
])('keeps a skip-worktree edit to $name when replay would conflict', async ({ mode, early, link }, { skip }) => {
  const f = fixture();
  const edited = path.join(f.repo, 'private.conf');
  const record = (cwd: string, content: string | null) => {
    if (content === null) {
      git(cwd, 'rm', '--cached', 'private.conf');
    } else {
      fs.writeFileSync(path.join(root, 'blob'), content);
      const blob = git(cwd, 'hash-object', '-w', '--no-filters', path.join(root, 'blob'));
      git(cwd, 'update-index', '--add', '--cacheinfo', `${mode},${blob},private.conf`);
    }
    git(cwd, 'commit', '-m', content ?? 'remove');
    git(cwd, 'reset', '--hard');
  };
  record(f.repo, 'base');
  git(f.repo, 'push');
  git(seed, 'pull', '--ff-only', 'origin', f.branch);
  record(seed, 'final');
  git(seed, 'push', 'origin', f.branch);
  record(f.repo, early);
  record(f.repo, 'final');
  git(f.repo, 'update-index', '--skip-worktree', 'private.conf');
  fs.unlinkSync(edited);
  if (link) {
    try {
      fs.symlinkSync('private', edited, 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip('requires permission to create symlinks');
      throw error;
    }
  } else {
    fs.writeFileSync(edited, 'private');
  }
  git(f.repo, 'fetch', 'origin');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'merge-tree', '--write-tree', 'HEAD', `origin/${f.branch}`);

  const result = await syncBranch({ ...f.req, strategy: 'rebase' });

  expect(link ? fs.readlinkSync(edited) : fs.lstatSync(edited).isFile() && fs.readFileSync(edited, 'utf8')).toBe('private');
  expect(result.status).toMatchObject({ blocked: 'diverged', divergedConflict: true });
  expect(result.updated).toBe(0);
  expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
});

it.each(['same timestamp', 'present outside sparse patterns', 'absent outside sparse patterns'])(
  'checks skip-worktree paths changed upstream: %s',
  async scenario => {
    const f = fixture();
    const file = path.join(f.repo, 'private.conf');
    commit(f.repo, 'private.conf', 'shared\n');
    git(f.repo, 'push');
    git(seed, 'pull', '--ff-only', 'origin', f.branch);
    const head = commit(f.repo, 'local.txt', 'local\n');
    const absent = scenario === 'absent outside sparse patterns';
    if (absent) {
      f.advance('private.conf');
    } else {
      git(seed, 'rm', 'private.conf');
      f.advance('other.txt');
      git(f.repo, 'config', 'commit.gpgSign', 'true');
      git(f.repo, 'config', 'gpg.program', 'false');
    }
    if (scenario === 'same timestamp') {
      git(f.repo, 'update-index', '--skip-worktree', 'private.conf');
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, 'sharee\n');
      fs.utimesSync(file, atime, mtime);
    } else {
      git(f.repo, 'config', 'core.sparseCheckout', 'true');
      fs.writeFileSync(path.join(f.repo, '.git/info/sparse-checkout'), '/*\n!/private.conf\n');
      git(f.repo, 'read-tree', '-mu', 'HEAD');
      expect(fs.existsSync(file)).toBe(false);
      if (!absent) {
        git(f.repo, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true');
        fs.writeFileSync(file, 'private\n');
      }
    }
    expect(git(f.repo, 'ls-files', '-v', 'private.conf')).toMatch(/^S private\.conf$/i);

    const result = await syncBranch({ ...f.req, strategy: 'rebase' });

    if (absent) {
      expect(result.updated).toBe(1);
      expect(git(f.repo, 'rev-parse', 'HEAD^')).toBe(git(seed, 'rev-parse', 'HEAD'));
      expect(fs.existsSync(file)).toBe(false);
    } else {
      expect(result.status).toMatchObject({ blocked: 'diverged', divergedConflict: true });
      expect(result.updated).toBe(0);
      expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
      expect(fs.readFileSync(file, 'utf8')).toBe(scenario === 'same timestamp' ? 'sharee\n' : 'private\n');
    }
  },
);

it('rebases when all 201 files changed upstream are absent from a sparse checkout', async () => {
  const f = fixture();
  const files = Array.from({ length: 201 }, (_, i) => 'excluded-' + i);
  for (const file of files) fs.writeFileSync(path.join(f.repo, file), 'base');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-m', 'before sparse checkout');
  git(f.repo, 'push');
  git(seed, 'pull', '--ff-only', 'origin', f.branch);
  git(f.repo, 'config', 'core.sparseCheckout', 'true');
  fs.writeFileSync(path.join(f.repo, '.git/info/sparse-checkout'), '/*\n!/excluded-*\n');
  git(f.repo, 'read-tree', '-mu', 'HEAD');
  commit(f.repo, 'local.txt', 'local');
  for (const file of files) fs.writeFileSync(path.join(seed, file), 'changed');
  git(seed, 'commit', '-am', 'change excluded files');
  git(seed, 'push', 'origin', f.branch);
  expect(git(f.repo, 'ls-files', '-v').match(/^S excluded-/gm)).toHaveLength(201);
  expect(files.every(file => !fs.existsSync(path.join(f.repo, file)))).toBe(true);

  const result = await syncBranch({ ...f.req, strategy: 'rebase' });

  expect(result).toMatchObject({ updated: 1, syncedMode: 'rebase' });
  expect(git(f.repo, 'rev-parse', 'HEAD^')).toBe(git(seed, 'rev-parse', 'HEAD'));
  expect(files.every(file => !fs.existsSync(path.join(f.repo, file)))).toBe(true);
});

it('keeps an ignored private.env added and untracked by successive local commits', async () => {
  const f = fixture();
  const config = path.join(f.repo, 'private.env');
  commit(f.repo, '.gitignore', 'private.env\n');
  git(f.repo, 'push');
  git(seed, 'pull', '--ff-only', 'origin', f.branch);
  fs.writeFileSync(config, 'committed\n');
  git(f.repo, 'add', '-f', 'private.env');
  git(f.repo, 'commit', '-m', 'track private config');
  git(f.repo, 'rm', '--cached', 'private.env');
  git(f.repo, 'commit', '-m', 'stop tracking private config');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(config, 'private\n');
  expect(git(f.repo, 'status', '--porcelain')).toBe('');
  f.advance('other.txt');

  const result = await syncBranch({ ...f.req, strategy: 'rebase' });

  expect.soft(result.updated).toBe(0);
  expect.soft(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
  expect(fs.readFileSync(config, 'utf8')).toBe('private\n');
  expect(result.status).toMatchObject({ blocked: 'diverged', divergedConflict: true });
});
