import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const intercepted = vi.hoisted(() => ({ commands: [] as string[][], multibox: false }));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger')>();
  const createLogger: typeof original.createLogger = scope => scope === 'idleWorktreeCleanup'
    ? { ...original.createLogger(scope), warn } : original.createLogger(scope);
  return { ...original, createLogger };
});
vi.mock('../gitExec', async (importOriginal) => {
  const original = await importOriginal<typeof import('../gitExec')>();
  const gitExec: typeof original.gitExec = async (args, cwd, opts) => {
    if (args[0] === 'multibox' && args[1] === '--version') {
      if (intercepted.multibox) return { stdout: 'multibox 1.0.0', stderr: '' };
      throw new Error('multibox is not installed');
    }
    const changesWorktree = args.includes('multibox') || args[0] === 'branch'
      || (args.includes('worktree') && !args.includes('list'));
    if (changesWorktree) {
      intercepted.commands.push([...args]);
      throw new Error('synthetic refusal');
    }
    return original.gitExec(args, cwd, opts);
  };
  return { ...original, gitExec };
});
vi.mock('../removeDirectory', () => ({
  removeDirectoryWithBoundedRetries: async () => {
    intercepted.commands.push(['remove-directory']);
    throw new Error('synthetic refusal');
  },
}));

import {
  _setWorktreeAutoCleanupPolicyStoreForTest,
  cleanupIdleWorktrees,
  configureWorktreeCleanupFs,
  invalidateWorktreeSizeCache,
  listWorktreeCleanupCandidates,
  runIdleWorktreeAutoCleanupIfEnabled,
  setWorktreeAutoCleanupPolicy,
  type IdleCleanupDeps,
} from '../idleWorktreeCleanup';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';
import * as worktreeStore from '../worktreeStore';

type PolicyStore = NonNullable<Parameters<typeof _setWorktreeAutoCleanupPolicyStoreForTest>[0]>;
type Protection = 'none' | 'locked' | 'keep' | 'active' | 'running';

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-link-')));
  intercepted.commands.length = 0;
  intercepted.multibox = false;
  warn.mockClear();
  invalidateWorktreeSizeCache();
  const policy = new Map<string, unknown>();
  _setWorktreeAutoCleanupPolicyStoreForTest({
    get: (key: string, fallback?: unknown) => policy.has(key) ? policy.get(key) : fallback,
    set: (key: string, value: unknown) => { policy.set(key, value); },
  } as unknown as PolicyStore);
  worktreeStore._setStoreForTests({ get: () => ({}), set: () => {} });
});

afterEach(() => {
  configureWorktreeCleanupFs(fsPromises);
  _setWorktreeAutoCleanupPolicyStoreForTest(null);
  worktreeStore._setStoreForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture(link: 'own' | 'symlink', protection: Protection = 'none', ahead = link === 'symlink') {
  const repo = path.join(root, 'repo');
  const target = path.join(repo, '.cindy-worktrees', 'target');
  fs.mkdirSync(target, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', ...args,
  ], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'initial');
  const head = ahead ? git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'only in this worktree') : 'main';
  git('update-ref', 'refs/heads/cindy/target', head);
  const metadata = path.join(repo, '.git', 'worktrees', 'target');
  fs.mkdirSync(metadata, { recursive: true });
  fs.writeFileSync(path.join(metadata, 'HEAD'), 'ref: refs/heads/cindy/target\n');
  fs.writeFileSync(path.join(metadata, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(metadata, 'gitdir'), path.join(target, '.git').split(path.sep).join('/') + '\n');
  if (link === 'own') {
    fs.writeFileSync(path.join(target, '.git'), `gitdir: ${metadata}\n`);
    git('-C', target, 'read-tree', 'HEAD');
  } else fs.symlinkSync(path.join(repo, '.git'), path.join(target, '.git'), 'junction');
  if (protection === 'locked') fs.writeFileSync(path.join(metadata, 'locked'), '');
  const deps: IdleCleanupDeps = {
    probeScope: root,
    probeQueue: new WorktreeProbeQueue(() => false),
    readActiveSessionPaths: async () => protection === 'active' || protection === 'running'
      ? [{ path: target, running: protection === 'running' }] : [],
    listFailedRecyclePaths: async () => [],
    listKeptRecyclePaths: async () => [],
    hasKeepSentinel: () => protection === 'keep',
    readRuntimeLeasePaths: async () => new Set(),
    readRunningSessionPaths: async () => [],
    readDefaultRef: async () => 'refs/heads/main',
    estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
    captureRecoverySnapshot: async () => {},
    withLock: (_path, run) => run(),
    withLegacyGuard: run => run(() => true),
    listKnownBaseRepos: async () => [repo],
    now: () => Date.now() + 400 * 24 * 60 * 60 * 1000,
  };
  const preview = async () => (await listWorktreeCleanupCandidates(repo, deps, {
    demand: AbortSignal.timeout(20_000), includeSizeTimestamp: true, page: { forceRefresh: true },
  })).items;
  const clean = async (force = false) => (await cleanupIdleWorktrees({ baseRepo: repo, paths: [target], force }, deps)).results;
  return { repo, target, deps, preview, clean };
}

describe('managed worktree whose .git is a symbolic link', () => {
  for (const protection of ['none', 'locked', 'keep', 'active'] as const) {
    it(`is unchecked and never reaches a removal command (${protection})`, { timeout: 30_000 }, async () => {
      const { target, preview, clean } = fixture('symlink', protection);
      expect(await preview()).toEqual([expect.objectContaining({
        path: target, category: 'protected', protectedReason: 'check-unavailable', unchecked: true,
      })]);
      for (const force of [false, true]) {
        expect(await clean(force)).toEqual([expect.objectContaining({
          ok: false, skippedReason: protection === 'keep' ? 'keep-sentinel' : 'failed',
        })]);
      }
      expect(intercepted.commands).toEqual([]);
    });
  }

  it('still reports a running task first', { timeout: 30_000 }, async () => {
    const { preview, clean } = fixture('symlink', 'running');
    const [item] = await preview();
    expect(item).toMatchObject({ category: 'protected', protectedReason: 'running-session' });
    expect(item.unchecked).toBeUndefined();
    expect(await clean(true)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'active-session' })]);
    expect(intercepted.commands).toEqual([]);
  });

  it('is refused before multibox and automatic removal', { timeout: 30_000 }, async () => {
    const { repo, deps, clean } = fixture('symlink');
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    expect(await runIdleWorktreeAutoCleanupIfEnabled(deps)).toBe(0);
    expect(intercepted.commands).toEqual([]);
    fs.writeFileSync(path.join(repo, '.multibox.toml'), '[engines]\nsynthetic = true\n');
    intercepted.multibox = true;
    for (const force of [false, true]) await clean(force);
    expect(intercepted.commands).toEqual([]);
  });
});

describe('managed worktree with its own .git file', () => {
  it('keeps its preview and reaches the same commands', { timeout: 30_000 }, async () => {
    const { repo, target, deps, preview, clean } = fixture('own');
    expect(await preview()).toEqual([expect.objectContaining({ path: target, category: 'safe', merged: true })]);
    await clean();
    await clean(true);
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    await runIdleWorktreeAutoCleanupIfEnabled(deps);
    fs.writeFileSync(path.join(repo, '.multibox.toml'), '[engines]\nsynthetic = true\n');
    intercepted.multibox = true;
    await clean();
    expect(intercepted.commands).toEqual([
      ['worktree', 'remove', target],
      ['worktree', 'remove', '--force', target],
      ['worktree', 'remove', target],
      ['-c', 'core.longpaths=true', 'multibox', 'remove', target],
    ]);
  });

  it('keeps reporting its own unpushed commit', { timeout: 30_000 }, async () => {
    const { preview, clean } = fixture('own', 'none', true);
    expect(await preview()).toEqual([expect.objectContaining({ category: 'caution', merged: false, unpushedCommits: 1 })]);
    expect(await clean()).toEqual([expect.objectContaining({ ok: false, skippedReason: 'unpushed' })]);
    expect(intercepted.commands).toEqual([]);
  });

  for (const [protection, reason] of [['locked', 'locked'], ['keep', 'keep-sentinel'], ['active', 'active-session']] as const) {
    it(`keeps explicit force removal available (${protection})`, { timeout: 30_000 }, async () => {
      const { target, preview, clean } = fixture('own', protection);
      const [item] = await preview();
      expect(item).toMatchObject({ category: 'protected', protectedReason: reason });
      expect(item.unchecked).toBeUndefined();
      await clean();
      expect(intercepted.commands).toEqual([]);
      await clean(true);
      expect(intercepted.commands).toEqual([
        ['worktree', 'remove', '--force', ...(protection === 'locked' ? ['--force'] : []), target],
      ]);
    });
  }
});

function failGitLinkCheck(
  target: string, code: unknown,
  failure: unknown = Object.assign(new Error('synthetic check failure'), { code }),
) {
  const gitLink = path.join(target, '.git');
  const lstat = vi.fn(async (...args: Parameters<typeof fsPromises.lstat>) => {
    if (String(args[0]) === gitLink) throw failure;
    return fsPromises.lstat(...args);
  });
  configureWorktreeCleanupFs({ ...fsPromises, lstat: lstat as unknown as typeof fsPromises.lstat });
  return () => lstat.mock.calls.filter(([file]) => String(file) === gitLink).length;
}

describe('managed worktree whose .git cannot be checked', () => {
  for (const [code, link, protection] of [
    ['EIO', 'own', 'none'], ['EIO', 'symlink', 'none'], ['EACCES', 'own', 'none'], ['EACCES', 'symlink', 'none'],
    ['EIO', 'own', 'locked'],
  ] as const) {
    it(`is unchecked and never reaches a removal command (${code}, ${link}, ${protection})`, { timeout: 30_000 }, async () => {
      const { target, deps, preview, clean } = fixture(link, protection);
      const checks = failGitLinkCheck(target, code);
      const items = await preview();
      const results = [...await clean(), ...await clean(true)];
      setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
      const beforeAutomatic = checks();
      const removed = await runIdleWorktreeAutoCleanupIfEnabled(deps);
      expect(intercepted.commands).toEqual([]);
      expect(removed).toBe(0);
      expect(checks()).toBeGreaterThan(beforeAutomatic);
      expect(items).toEqual([expect.objectContaining({
        path: target, category: 'protected', protectedReason: 'check-unavailable', unchecked: true,
      })]);
      expect(results).toEqual([false, true].map(() => expect.objectContaining({ ok: false, skippedReason: 'failed' })));
    });
  }

  it('is refused when the check starts failing after the automatic scan', { timeout: 30_000 }, async () => {
    const { target, deps } = fixture('own');
    const lockCall = vi.fn<(lockedPath: string) => void>();
    const withLock: NonNullable<IdleCleanupDeps['withLock']> = (lockedPath, run) => {
      lockCall(lockedPath);
      failGitLinkCheck(target, 'EIO');
      return run();
    };
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    expect(await runIdleWorktreeAutoCleanupIfEnabled({ ...deps, withLock })).toBe(0);
    expect(lockCall).toHaveBeenCalledOnce();
    expect(intercepted.commands).toEqual([]);
  });

  it('still reports a running task first', { timeout: 30_000 }, async () => {
    const { target, preview, clean } = fixture('own', 'running');
    failGitLinkCheck(target, 'EIO');
    expect(await preview()).toEqual([expect.objectContaining({ category: 'protected', protectedReason: 'running-session' })]);
    expect(await clean(true)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'active-session' })]);
    expect(intercepted.commands).toEqual([]);
  });
});

describe('managed worktree whose .git is missing', () => {
  it('keeps its preview and explicit force removal', { timeout: 30_000 }, async () => {
    const { target, deps, preview, clean } = fixture('own');
    fs.unlinkSync(path.join(target, '.git'));
    const [item] = await preview();
    expect(item).toMatchObject({ path: target, category: 'caution', unchecked: true });
    expect(item.protectedReason).toBeUndefined();
    await clean();
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    await runIdleWorktreeAutoCleanupIfEnabled(deps);
    expect(intercepted.commands).toEqual([]);
    await clean(true);
    expect(intercepted.commands).toEqual([['remove-directory']]);
  });
});

describe('diagnostics when a managed .git cannot be checked', () => {
  const refusal = (code: string) => ['managed worktree check failed; cleanup refused', { stage: 'git-link-lstat', code }];

  for (const code of ['EIO', 'EACCES', 'EPERM', 'ELOOP']) {
    it(`records only the fixed stage and ${code}`, { timeout: 30_000 }, async () => {
      const { target, clean } = fixture('own');
      failGitLinkCheck(target, code, Object.assign(new Error(`${code}: lstat '${target}'`), { code, path: target, user: 'fixture-user' }));
      expect(await clean()).toEqual([expect.objectContaining({ ok: false, skippedReason: 'failed' })]);
      expect(warn.mock.calls).toEqual([refusal(code)]);
      expect(intercepted.commands).toEqual([]);
    });
  }

  for (const [name, failure] of [
    ['custom code', { code: 'EPRIVATE_FIXTURE' }], ['path as code', { code: '/fixture/private/.git' }],
    ['code with trailing text', { code: 'EIO /fixture/private' }], ['lowercase code', { code: 'eio' }],
    ['numeric code', { code: 5 }], ['missing code', new Error('/fixture/private/.git')],
    ['string rejection', '/fixture/private/.git'], ['null rejection', null],
  ] as const) {
    it(`refuses and records UNKNOWN for a ${name}`, { timeout: 30_000 }, async () => {
      const { target, preview, clean } = fixture('own');
      failGitLinkCheck(target, undefined, failure);
      expect(await preview()).toEqual([expect.objectContaining({ protectedReason: 'check-unavailable', unchecked: true })]);
      expect(await clean(true)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'failed' })]);
      expect(warn.mock.calls).toEqual([refusal('UNKNOWN')]);
      expect(intercepted.commands).toEqual([]);
    });
  }

  it('records an automatic scan', { timeout: 30_000 }, async () => {
    const { target, deps } = fixture('own');
    failGitLinkCheck(target, 'EIO');
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    expect(await runIdleWorktreeAutoCleanupIfEnabled(deps)).toBe(0);
    expect(warn.mock.calls).toEqual([refusal('EIO')]);
    expect(intercepted.commands).toEqual([]);
  });

  it('records an old Git lock whose link cannot be checked', { timeout: 30_000 }, async () => {
    const { repo, target, clean } = fixture('own', 'locked');
    fs.utimesSync(path.join(repo, '.git', 'worktrees', 'target', 'locked'), new Date(0), new Date(0));
    failGitLinkCheck(target, 'EIO');
    for (const force of [false, true]) {
      expect(await clean(force)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'failed' })]);
    }
    expect(warn.mock.calls).toEqual([refusal('EIO')]);
    expect(intercepted.commands).toEqual([]);
  });

  it('merges a burst across worktrees and entry points', { timeout: 30_000 }, async () => {
    const { repo, target, deps, preview, clean } = fixture('own');
    const names = ['target', 'second', 'third'];
    for (const name of names.slice(1)) {
      const metadata = path.join(repo, '.git', 'worktrees', name);
      const checkout = path.join(repo, '.cindy-worktrees', name);
      fs.mkdirSync(checkout);
      fs.cpSync(path.join(repo, '.git', 'worktrees', 'target'), metadata, { recursive: true });
      fs.writeFileSync(path.join(metadata, 'gitdir'), path.join(checkout, '.git').split(path.sep).join('/') + '\n');
      fs.writeFileSync(path.join(checkout, '.git'), `gitdir: ${metadata}\n`);
    }
    const links = new Set(names.map(name => path.join(path.dirname(target), name, '.git')));
    const failed = new Set<string>();
    configureWorktreeCleanupFs({ ...fsPromises, lstat: (async (...args: Parameters<typeof fsPromises.lstat>) => {
      const file = String(args[0]);
      if (!links.has(file)) return fsPromises.lstat(...args);
      failed.add(file);
      throw Object.assign(new Error('synthetic check failure'), { code: 'EIO' });
    }) as unknown as typeof fsPromises.lstat });
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
    await Promise.all([preview(), preview(), clean(), clean(true), runIdleWorktreeAutoCleanupIfEnabled(deps)]);
    expect(failed).toEqual(links);
    expect(warn.mock.calls).toEqual([refusal('EIO')]);
    expect(intercepted.commands).toEqual([]);
  });

  it('limits repeats by time and keeps codes and owners separate', { timeout: 30_000 }, async () => {
    const { target, deps, clean } = fixture('own');
    let now = deps.now!();
    deps.now = () => now;
    const refuse = async (code: string) => {
      failGitLinkCheck(target, code);
      expect(await clean()).toEqual([expect.objectContaining({ ok: false, skippedReason: 'failed' })]);
    };
    await refuse('EIO');
    now += 10 * 60_000 - 1;
    await refuse('EIO');
    expect(warn.mock.calls).toEqual([refusal('EIO')]);
    await refuse('EACCES');
    expect(warn.mock.calls).toEqual([refusal('EIO'), refusal('EACCES')]);
    now += 1;
    await refuse('EIO');
    await refuse('EACCES');
    expect(warn.mock.calls).toEqual([refusal('EIO'), refusal('EACCES'), refusal('EIO')]);
    deps.probeScope = `${root}:other-owner`;
    await refuse('EIO');
    expect(warn).toHaveBeenCalledTimes(4);
    now -= 24 * 60 * 60_000;
    await refuse('EIO');
    expect(warn).toHaveBeenCalledTimes(5);
    expect(intercepted.commands).toEqual([]);
  });

  for (const [name, link, code] of [['a symbolic link', 'symlink', undefined], ['a missing link', 'own', 'ENOENT']] as const) {
    it(`stays quiet for ${name}`, { timeout: 30_000 }, async () => {
      const { target, deps, preview, clean } = fixture(link);
      if (code) failGitLinkCheck(target, code);
      await preview();
      await clean();
      setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 30 });
      await runIdleWorktreeAutoCleanupIfEnabled(deps);
      expect(warn).not.toHaveBeenCalled();
      expect(intercepted.commands).toEqual([]);
    });
  }

  it('does not blame the link when a task is running or the cleanup lock is lost', { timeout: 30_000 }, async () => {
    const { target, deps, preview, clean } = fixture('own', 'running');
    failGitLinkCheck(target, 'EIO');
    expect(await preview()).toEqual([expect.objectContaining({ protectedReason: 'running-session' })]);
    expect(await clean(true)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'active-session' })]);
    deps.withLegacyGuard = run => run(() => false);
    expect(await clean(true)).toEqual([expect.objectContaining({ ok: false, skippedReason: 'failed' })]);
    expect(warn).not.toHaveBeenCalled();
    expect(intercepted.commands).toEqual([]);
  });
});
