import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from '../worktree/types';

const gitExecMock = vi.fn();
const unmatchedRoot = "error: pathspec '.' did not match any file(s) known to git";
const storeMap = new Map<string, WorktreeMeta>();
const storeSetMock = vi.fn();
const profile = vi.hoisted(() => ({ root: '' }));
const owner = vi.hoisted(() => ({ stamp: { dataOwnerId: 'test-owner' as string | null, ownerGeneration: 1 } }));
const checkoutLease = vi.hoisted(() => ({
  record: vi.fn(),
  release: vi.fn(),
  runtimePaths: new Set<string>(),
  trackActivePaths: false,
}));
vi.mock('electron', () => ({ app: { getPath: () => profile.root } }));
vi.mock('../localDb/client/current', () => ({ getDbClient: () => ({ readLocalWorktreeReferences: async () => [] }) }));
vi.mock('../worktree/piSubagentReferences', () => ({ readPiSubagentWorktreeReferences: async () => new Map() }));
vi.mock('../worktree/runtimeLeases', () => ({
  readWorktreeRuntimePaths: async () => new Set(checkoutLease.runtimePaths),
  acquireWorktreeRuntimeLease: async (_id: string, cwd: string) => {
    if (checkoutLease.trackActivePaths) checkoutLease.runtimePaths.add(cwd);
    return {};
  },
  recordWorktreeRuntimeLeaseChild: checkoutLease.record,
  releaseWorktreeRuntimeLease: (...args: unknown[]) => {
    if (checkoutLease.trackActivePaths) checkoutLease.runtimePaths.clear();
    return checkoutLease.release(...args);
  },
  reclaimOrphanedWorktreeRuntimeLeases: async () => 0,
  reapAbandonedWorktreeRuntimeLeases: async () => 0,
}));
const includeMock = vi.hoisted(() => vi.fn(async () => []));

vi.mock('../worktree/checkoutIndexCore', () => ({
  withCheckoutIndex: async (_cwd: string, options: unknown, guard: () => void, run: (options: unknown) => Promise<void>) => {
    guard();
    await run(options);
  },
}));

vi.mock('../worktree/gitExec', () => ({
  gitExec: (args: string[], ...rest: unknown[]) => gitExecMock(
    args[0] === '-c' && args[1] === 'core.hooksPath=.git' ? args.slice(2) : args, ...rest,
  ),
  GitExecError: class GitExecError extends Error {
    readonly cleanupUnconfirmed: boolean;
    constructor(opts?: { cleanupUnconfirmed?: boolean; stderr?: string } | string) {
      super(typeof opts === 'string' ? opts : (opts?.stderr ?? 'git failed'));
      if (typeof opts === 'object') Object.assign(this, opts);
      this.cleanupUnconfirmed = typeof opts === 'object' && opts !== null ? Boolean(opts.cleanupUnconfirmed) : false;
    }
  },
  withWorktreeGitAdmission: (_assert: () => void, run: () => Promise<unknown>) => run(),
  globalSafeDirectoryLockPath: () => path.join(profile.root, 'git-config.lock'),
  safeDirectorySpellings: (value: string) => [value],
}));

vi.mock('../worktree/includePatternsEngine', () => ({
  applyWorktreeIncludeFile: includeMock,
  listChangedWorktreeIncludeFiles: vi.fn(async () => []),
}));

vi.mock('../worktree/worktreeStore', () => ({
  get: (sessionId: string) => storeMap.get(sessionId) ?? null,
  getForRead: (sessionId: string) => storeMap.get(sessionId) ?? null,
  getAll: () => [...storeMap.values()],
  getAllPaths: () => [...storeMap.values()].map((meta) => meta.path),
  set: (...args: unknown[]) => storeSetMock(...args),
  captureOwnerStamp: () => owner.stamp,
  del: (sessionId: string) => storeMap.delete(sessionId),
  addPendingSafeDirectoryCleanups: async () => {},
  removePendingSafeDirectoryCleanups: async () => {},
}));

describe('createWorktree naming authority', () => {
  let manager: typeof import('../worktree/WorktreeManager');
  let tmpRoot: string;
  let baseRepo: string;
  let randomSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-create-'));
    profile.root = path.join(tmpRoot, 'profile');
    fs.mkdirSync(profile.root);
    (await import('../userDataPath')).configureUserDataDir(profile.root);
    baseRepo = path.join(tmpRoot, 'repo');
    fs.mkdirSync(baseRepo, { recursive: true });
    storeMap.clear();
    owner.stamp = { dataOwnerId: 'test-owner', ownerGeneration: 1 };
    checkoutLease.runtimePaths.clear();
    checkoutLease.trackActivePaths = false;
    includeMock.mockReset().mockResolvedValue([]);
    storeSetMock.mockReset().mockImplementation(async (sessionId: string, meta: WorktreeMeta) => {
      storeMap.set(sessionId, meta);
    });
    randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    gitExecMock.mockReset().mockImplementation(async (args: string[], cwd?: string) => {
      if (args[0] === '--list-cmds=builtins') return { stdout: 'hook\n', stderr: '' };
      if (args.includes('core.sparseCheckout')) return { stdout: 'false\n', stderr: '' };
      if (args[0] === 'symbolic-ref') {
        const meta = [...storeMap.values()].find((value) => value.path === cwd || (cwd !== undefined && value.quarantinePath === cwd));
        return { stdout: `refs/heads/${meta?.branch ?? 'main'}\n`, stderr: '' };
      }
      if (args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { stdout: `${baseRepo}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return { stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: '.git/info/exclude\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && (args.includes('--git-dir') || args.includes('--git-common-dir'))) {
        return { stdout: `${path.join(cwd ?? baseRepo, '.git')}\n`, stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--format=%(refname:short)') {
        return { stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--all') {
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    await import('../worktree/WorktreeManagerPorts.desktop');
    manager = await import('../worktree/WorktreeManager');
  });

  afterEach(() => {
    randomSpy.mockRestore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  async function create(name: string, sessionId = 'session-1') {
    return manager.createWorktree({
      sessionId,
      baseRepo,
      name,
      sourceBranch: 'main',
    });
  }

  it('bounds partial clone probes while materialization uses the progress idle timeout', async () => {
    const queue = await import('../worktree/worktreeConcurrency');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const admission = vi.spyOn(queue, 'withCheckoutQueue').mockImplementationOnce(async (run) => {
      now += 125_000;
      return run();
    });
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('--get-regexp')) return { stdout: 'remote.origin.promisor', stderr: '' };
      if (args.includes('--missing=print')) {
        now += 3_000;
        return { stdout: '?missing', stderr: '' };
      }
      if (args[0] === '--list-cmds=builtins') return { stdout: 'hook', stderr: '' };
      if (args[0] === 'read-tree') now += 2_000;
      return previousGit(args, ...rest);
    });
    try {
      await expect(manager.createWorktree({
        sessionId: 'partial', baseRepo, name: 'partial', sourceBranch: 'main',
      }, { awaitFullCheckout: true })).resolves.toMatchObject({ ok: true });
      const calls = gitExecMock.mock.calls;
      const start = calls.findIndex(([args]) => args.includes('--missing=print'));
      const probes = calls.slice(start, start + 2).map(([args, , opts]) => [args[0], opts?.deadlineAtMs]);
      expect(probes).toEqual([
        ['rev-list', 120_000], ['--list-cmds=builtins', 120_000],
      ]);
      const materialization = calls.slice(start + 2, start + 5).map(([args, , opts]) => [
        args[0], opts?.deadlineAtMs, opts?.idleTimeoutMs,
      ]);
      expect(materialization).toEqual([
        ['rev-parse', undefined, 120_000], ['read-tree', undefined, 120_000], ['hook', undefined, 120_000],
      ]);
    } finally {
      admission.mockRestore();
      clock.mockRestore();
    }
  });

  it('reports the occupied managed directory without modifying the conflicting file', async () => {
    const occupied = path.join(baseRepo, '.cindy-worktrees');
    fs.writeFileSync(occupied, 'keep');
    await expect(create('first')).resolves.toEqual({
      ok: false, error: { kind: 'unknown', message: '项目中的 .cindy-worktrees 已被占用，无法创建工作树目录' },
    });
    expect(fs.readFileSync(occupied, 'utf8')).toBe('keep');
  });

  it('appends the managed directory exclusion once without changing existing rules or .gitignore', async () => {
    const exclude = path.join(baseRepo, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.writeFileSync(exclude, '# user rules\r\nlocal-cache/');
    fs.writeFileSync(path.join(baseRepo, '.gitignore'), 'build/\n');

    await expect(create('first')).resolves.toMatchObject({ ok: true });
    await expect(create('second', 'session-2')).resolves.toMatchObject({ ok: true });

    expect(fs.readFileSync(exclude, 'utf8')).toBe('# user rules\r\nlocal-cache/\r\n/.cindy-worktrees/\r\n');
    expect(fs.readFileSync(path.join(baseRepo, '.gitignore'), 'utf8')).toBe('build/\n');
  });

  it('still creates the worktree when the local exclude cannot be updated', async () => {
    const exclude = path.join(baseRepo, '.git', 'info', 'exclude');
    fs.mkdirSync(exclude, { recursive: true });
    await expect(create('exclude-unavailable')).resolves.toMatchObject({ ok: true });
    expect(fs.statSync(exclude).isDirectory()).toBe(true);
  });

  it('enables long paths for inherited sparse checkout without changing hook options', async () => {
    const patterns = path.join(tmpRoot, 'sparse-checkout');
    fs.writeFileSync(patterns, '/longdir/\n');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('core.sparseCheckout')) return { stdout: 'true\n', stderr: '' };
      if (args.includes('info/sparse-checkout')) return { stdout: patterns, stderr: '' };
      if (args[0] === 'rev-parse' && args.includes('--verify')) return { stdout: 'inherited-head\n', stderr: '' };
      return previousGit(args, ...rest);
    });

    await expect(create('inherited')).resolves.toMatchObject({ ok: true });
    const materialization = gitExecMock.mock.calls.filter(([args]) => args[0] === 'read-tree' || args[0] === 'hook');
    expect(materialization.map(([args, , opts]) => [args, opts?.enableLongPaths])).toEqual([
      [['read-tree', '-m', '-u', '--no-recurse-submodules', '-v', 'inherited-head'], true],
      [['hook', 'run', '--ignore-missing', 'post-checkout', '--', 'inherited-head', 'inherited-head', '0'], undefined],
    ]);
  });

  it('enables long paths for every sparse profile fallback and the final read-tree', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    fs.mkdirSync(path.join(baseRepo, '.cindy'));
    fs.writeFileSync(path.join(baseRepo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      schema_version: 1, profiles: { longpath: { sparse_paths: ['longdir'] } },
    }));
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'sparse-checkout' && args.some(arg => arg.endsWith('sparse-index'))) {
        throw new GitExecError({ args, exitCode: 129, stderr: 'unknown option', stdout: '' });
      }
      return previousGit(args, ...rest);
    });

    await expect(manager.createWorktree({
      sessionId: 'profile', baseRepo, name: 'profile', sourceBranch: 'main', sparseProfile: 'longpath',
    })).resolves.toMatchObject({ ok: true });
    const materialization = gitExecMock.mock.calls.filter(([args]) => ['sparse-checkout', 'read-tree', 'hook'].includes(args[0]));
    expect(materialization.map(([args, , opts]) => [args[0], args[3], opts?.enableLongPaths])).toEqual([
      ['sparse-checkout', '--sparse-index', true],
      ['sparse-checkout', '--no-sparse-index', true],
      ['sparse-checkout', '--', true],
      ['read-tree', '--no-recurse-submodules', true],
      ['hook', 'post-checkout', undefined],
    ]);
  });

  it('refuses to populate a worktree whose sparse scope cannot be determined', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('core.sparseCheckout')) throw new Error('cannot read Git config');
      return previousGit(args, ...rest);
    });
    await expect(create('unknown-scope')).resolves.toMatchObject({ ok: false });
    expect(storeMap.size).toBe(0);
    expect(gitExecMock.mock.calls.some(([args, , opts]) => args[0] === 'checkout'
      || (args[0] === 'read-tree' && (args.includes('-u') || !opts?.extraEnv?.GIT_INDEX_FILE)))).toBe(false);
  });

  it.each([
    { rules: '', fail: false },
    { rules: 'AGENTS.md', fail: false },
    { rules: '', fail: true },
  ])('hands off a queued tree only after materialization (rules=$rules, fail=$fail)', async ({ rules, fail }) => {
    const queue = await import('../worktree/worktreeConcurrency');
    const hold = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const enqueue = queue.withCheckoutQueue;
    const holders = [enqueue(() => hold.promise), enqueue(() => hold.promise)];
    const observer = vi.spyOn(queue, 'withCheckoutQueue').mockImplementation((fn, signal, onWait) =>
      enqueue(fn, signal, () => { onWait?.(); queued.resolve(); }));
    const previousGit = gitExecMock.getMockImplementation()!;
    let tracked = '';
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args[0] === 'ls-tree') return { stdout: rules, stderr: '' };
      if (args[0] === 'read-tree' || (args[0] === 'checkout' && !args.includes('--'))) {
        if (fail) throw new Error('checkout failed');
        tracked = 'HEAD';
      }
      return previousGit(args, ...rest);
    });
    const creation = create('queued-editor');
    try {
      await Promise.race([queued.promise, creation.then(() => { throw new Error('handoff before queue wait'); })]);
      expect(storeMap.size).toBe(0);
      hold.resolve();
      const result = await creation;
      expect(result.ok).toBe(!fail);
      if (result.ok) {
        expect(result.meta.backgroundCheckoutPending).toBeUndefined();
        expect(tracked).toBe('HEAD');
        tracked = 'user edit';
        await manager.ensureBackgroundCheckoutReady('session-1');
        expect(tracked).toBe('user edit');
      } else {
        expect(storeMap.size).toBe(0);
      }
    } finally {
      hold.resolve();
      await Promise.allSettled([creation, ...holders]);
      observer.mockRestore();
    }
  });

  it.each(['checkout-error', 'cleanup', 'mixed-error', 'other-error'] as const)(
    'propagates background checkout failures without treating them as an empty checkout: %s',
    async (scenario) => {
      const { GitExecError } = await import('../worktree/gitExec');
      const previousGit = gitExecMock.getMockImplementation()!;
      const sessionId = `checkout-proof-${scenario}`;
      const stderr = scenario === 'other-error' ? 'error: permission denied' : unmatchedRoot;
      const failure = new GitExecError({
        args: ['checkout'], exitCode: 1, stdout: '', cleanupUnconfirmed: scenario === 'cleanup',
        stderr: scenario === 'mixed-error' ? `${stderr}\nerror: permission denied` : stderr,
      });
      gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
        if (args[0] === 'checkout' && !args.includes('--')) throw failure;
        return previousGit(args, ...rest);
      });
      const created = await manager.createWorktree(
        { sessionId, baseRepo, name: scenario, sourceBranch: 'main' }, { trackBackgroundCheckout: true },
      );
      expect(created.ok).toBe(true);
      await manager.awaitBackgroundCheckout(sessionId);
      await expect(manager.ensureBackgroundCheckoutReady(sessionId)).rejects.toBe(failure);
      const probed = gitExecMock.mock.calls.some(([args]) => args[0] === 'ls-tree' && args.includes('-z'));
      expect(probed).toBe(false);
      expect(storeMap.get(sessionId)?.backgroundCheckoutPending).toBe(true);
      expect(checkoutLease.release).toHaveBeenCalledTimes(scenario === 'cleanup' ? 0 : 1);
    },
  );

  it('requests long paths for both selective and background checkout', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\n', stderr: '' };
      return previousGit(args, ...rest);
    });

    await expect(create('long-paths')).resolves.toMatchObject({ ok: true });
    await manager.ensureBackgroundCheckoutReady('session-1');
    const checkouts = gitExecMock.mock.calls.filter(([args]) => args[0] === 'checkout' || args[0] === 'read-tree');
    expect(checkouts.map(([args, , opts]) => [args, opts?.enableLongPaths])).toEqual([
      [['checkout', '--no-recurse-submodules', 'HEAD', '--', 'AGENTS.md'], true],
      [['read-tree', '-m', '-u', '-v', '--no-recurse-submodules', 'HEAD'], true],
    ]);
  });

  it('allows a slow background full checkout to finish after 120s and still bounds real timeouts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    const checkoutTimeouts = new Map<string, { selective?: number; full?: number }>();
    const probeTimeouts: Array<number | undefined> = [];
    const timeoutError = (args: string[]) => new GitExecError({
      args,
      exitCode: null,
      stdout: '',
      stderr: 'checkout timed out after process cleanup',
      timedOut: true,
    });
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { timeoutMs?: number; idleTimeoutMs?: number }) => {
      if (args[0] === 'ls-tree' || (args[0] === 'config' && args.includes('core.sparseCheckout'))) {
        probeTimeouts.push(opts?.timeoutMs);
      }
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\n', stderr: '' };
      if (args[0] === 'checkout' || args[0] === 'read-tree') {
        const name = path.basename(cwd ?? '');
        const phase = args.includes('AGENTS.md') ? 'selective' : 'full';
        const recorded = checkoutTimeouts.get(name) ?? {};
        expect(opts?.timeoutMs).toBeUndefined();
        recorded[phase] = opts?.idleTimeoutMs;
        checkoutTimeouts.set(name, recorded);
        if (phase === 'full' && name !== 'after-timeout') {
          const durationMs = name === 'slow-success' ? 180_000 : Number.POSITIVE_INFINITY;
          const limitMs = opts?.idleTimeoutMs ?? 0;
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              if (durationMs > limitMs) reject(timeoutError(args));
              else resolve({ stdout: '', stderr: '' });
            }, Math.min(durationMs, limitMs));
          });
        }
      }
      return previousGit(args, cwd, opts);
    });

    try {
      await expect(create('slow-success', 'slow-success')).resolves.toMatchObject({
        ok: true,
        meta: { backgroundCheckoutPending: true },
      });
      let slowOutcome: 'ready' | 'failed' | undefined;
      const slowReady = manager.ensureBackgroundCheckoutReady('slow-success').then(
        () => { slowOutcome = 'ready'; },
        () => { slowOutcome = 'failed'; },
      );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(slowOutcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      await slowReady;
      expect(slowOutcome).toBe('ready');
      expect(storeMap.get('slow-success')?.backgroundCheckoutPending).toBeUndefined();

      await expect(create('stalled-one', 'stalled-one')).resolves.toMatchObject({ ok: true });
      await expect(create('stalled-two', 'stalled-two')).resolves.toMatchObject({ ok: true });
      const next = create('after-timeout', 'after-timeout');
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(next).resolves.toMatchObject({ ok: true });
      await expect(manager.ensureBackgroundCheckoutReady('after-timeout')).resolves.toBeUndefined();
      expect(checkoutLease.release).toHaveBeenCalledTimes(4);
      await expect(manager.ensureBackgroundCheckoutReady('stalled-one')).rejects.toMatchObject({
        message: expect.stringContaining('checkout timed out'),
        timedOut: true,
      });
      await expect(manager.ensureBackgroundCheckoutReady('stalled-two')).rejects.toMatchObject({
        message: expect.stringContaining('checkout timed out'),
        timedOut: true,
      });

      expect(checkoutTimeouts.get('slow-success')).toEqual({ selective: 120_000, full: 300_000 });
      expect(checkoutTimeouts.get('stalled-one')).toEqual({ selective: 120_000, full: 300_000 });
      expect(checkoutTimeouts.get('stalled-two')).toEqual({ selective: 120_000, full: 300_000 });
      expect(checkoutTimeouts.get('after-timeout')).toEqual({ selective: 120_000, full: 300_000 });
      expect(probeTimeouts.length).toBeGreaterThan(0);
      expect(probeTimeouts.every((timeout) => timeout === 120_000)).toBe(true);
      expect(checkoutLease.release).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('streams checkout progress and uses an idle timeout for full checkout', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    const progress: Array<import('../../shared/worktreeProvisioning').WorktreeProvisioningProgress> = [];
    const checkoutCalls: Array<{ args: string[]; opts?: Record<string, unknown> }> = [];
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: Record<string, unknown>) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        checkoutCalls.push({ args, opts });
        const onStderrLine = opts?.onStderrLine as ((line: string) => void) | undefined;
        onStderrLine?.('Updating files:  35% (350/1000)');
        onStderrLine?.('Checking out files:  70% (700/1000), 12.5 MiB | 3.0 MiB/s');
        onStderrLine?.('Updating files: 100% (1000/1000), done.');
        return { stdout: '', stderr: '' };
      }
      return previousGit(args, cwd, opts);
    });

    await expect(manager.createWorktree(
      { sessionId: 'full-progress', baseRepo, name: 'full-progress', sourceBranch: 'main' },
      { awaitFullCheckout: true, onProgress: (update) => progress.push(update) },
    )).resolves.toMatchObject({ ok: true });

    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0]!.args).toEqual([
      'checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD',
    ]);
    expect(checkoutCalls[0]!.opts).toMatchObject({ idleTimeoutMs: 120_000 });
    expect(checkoutCalls[0]!.opts?.timeoutMs).toBeUndefined();
    expect(checkoutCalls[0]!.opts?.deadlineAtMs).toBeUndefined();
    expect(progress).toEqual([
      { phase: 'checkout', percent: 35, filesDone: 350, filesTotal: 1000 },
      { phase: 'checkout', percent: 70, filesDone: 700, filesTotal: 1000, bytesText: '12.5 MiB | 3.0 MiB/s' },
      { phase: 'checkout', percent: 100, filesDone: 1000, filesTotal: 1000 },
    ]);
  });

  it('streams checkout progress and uses an idle timeout for background checkout', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    const progress: Array<import('../../shared/worktreeProvisioning').WorktreeProvisioningProgress> = [];
    const checkoutCalls: Array<{ args: string[]; opts?: Record<string, unknown> }> = [];
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: Record<string, unknown>) => {
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\n', stderr: '' };
      if (args[0] === 'checkout' || args[0] === 'read-tree') {
        checkoutCalls.push({ args, opts });
        if (!args.includes('--')) {
          const onStderrLine = opts?.onStderrLine as ((line: string) => void) | undefined;
          onStderrLine?.('Updating files:  25% (250/1000)');
          onStderrLine?.('Updating files:  75% (750/1000)');
        }
        return { stdout: '', stderr: '' };
      }
      return previousGit(args, cwd, opts);
    });

    await expect(manager.createWorktree(
      { sessionId: 'bg-progress', baseRepo, name: 'bg-progress', sourceBranch: 'main' },
      { onProgress: (update) => progress.push(update) },
    )).resolves.toMatchObject({ ok: true });
    await manager.ensureBackgroundCheckoutReady('bg-progress');

    expect(checkoutCalls.map(({ args }) => args)).toEqual([
      ['checkout', '--no-recurse-submodules', 'HEAD', '--', 'AGENTS.md'],
      ['read-tree', '-m', '-u', '-v', '--no-recurse-submodules', 'HEAD'],
    ]);
    for (const { args, opts } of checkoutCalls) {
      expect(opts).toMatchObject({ idleTimeoutMs: args[0] === 'read-tree' ? 300_000 : 120_000 });
      expect(opts?.timeoutMs).toBeUndefined();
      expect(opts?.deadlineAtMs).toBeUndefined();
    }
    expect(progress.map((update) => update.percent)).toEqual([25, 75]);
  });

  it('records the background checkout child and holds its lease until completion', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    const stagedPids = [4241, 4242, 4243];
    let stagedIndex = 0;
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { onSpawn?: (pid: number) => void }) => {
      if (opts?.onSpawn && (args[0] === 'ls-tree' || args[0] === 'checkout' || args[0] === 'read-tree')) {
        opts.onSpawn(stagedPids[stagedIndex++]!);
      }
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\\n', stderr: '' };
      if (args[0] === 'read-tree') return checkout;
      return previousGit(args, cwd, opts);
    });
    try {
      await expect(create('background')).resolves.toMatchObject({ ok: true });
      expect(checkoutLease.record).toHaveBeenCalledTimes(3);
      expect(checkoutLease.record.mock.calls.map((call) => call[1])).toEqual(stagedPids);
      expect(checkoutLease.release).not.toHaveBeenCalled();
    } finally {
      finishCheckout();
    }
    await vi.waitFor(() => expect(checkoutLease.release).toHaveBeenCalledExactlyOnceWith({}));
  });

  it('keeps DB sync deferred when a background checkout finishes after a competing task claims the id', async () => {
    const registry = await import('../worktree/worktreeStoreCore');
    const sessionId = 'competing-task';
    const originalPath = path.join(baseRepo, 'existing-worktree');
    const sessionPaths = new Map<string, string | null>();
    registry.configureWorktreeStorePorts({
      getStore: () => ({
        get: () => Object.fromEntries(storeMap),
        set: (_key, records) => {
          storeMap.clear();
          for (const [id, meta] of Object.entries(records)) storeMap.set(id, meta);
        },
      }),
      getSnapshotStore: () => ({ get: () => Object.fromEntries(storeMap) }),
      getCleanupStore: () => ({ get: () => [], set: () => {} }),
      getOwnerStamp: () => owner.stamp,
    });
    registry.configureWorktreeStoreDbSync(async (id, worktreePath) => {
      if (sessionPaths.has(id)) sessionPaths.set(id, worktreePath);
    });
    storeSetMock.mockImplementation(registry.set);
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) return checkout;
      if (args[0] === 'worktree' && args[1] === 'move') fs.renameSync(args[2]!, args[3]!);
      if (args[0] === 'worktree' && args[1] === 'remove') fs.rmdirSync(args.at(-1)!);
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'abc123\n', stderr: '' };
      if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') return { stdout: `${args[2]}\0abc123\0\0\n`, stderr: '' };
      if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
      return previousGit(args, ...rest);
    });

    const managedPath = path.join(baseRepo, '.cindy-worktrees', 'unclaimed');
    try {
      await expect(manager.createWorktree({ sessionId, baseRepo, name: 'unclaimed', sourceBranch: 'main' }, {
        deferDbSync: true,
        trackBackgroundCheckout: true,
      })).resolves.toMatchObject({ ok: true, meta: { path: managedPath, backgroundCheckoutPending: true } });
      sessionPaths.set(sessionId, originalPath);
    } finally {
      finishCheckout();
      await manager.awaitBackgroundCheckout(sessionId);
    }

    expect(storeMap.get(sessionId)?.backgroundCheckoutPending).toBeUndefined();
    expect(sessionPaths.get(sessionId)).toBe(originalPath);
    fs.mkdirSync(managedPath, { recursive: true });
    await expect(manager.discardPrecreatedWorktree(sessionId, managedPath, {
      canRemove: async () => sessionPaths.get(sessionId) !== managedPath,
    })).resolves.toEqual({ status: 'discarded', branchDeleted: true });
    expect(sessionPaths.get(sessionId)).toBe(originalPath);
    expect(storeMap.has(sessionId)).toBe(false);
    expect(fs.readdirSync(path.dirname(managedPath))).toEqual([]);
  });

  it('refuses to register a worktree whose account switched while it was being created', async () => {
    const registry = await import('../worktree/worktreeStoreCore');
    registry.configureWorktreeStorePorts({
      getStore: () => ({
        get: () => Object.fromEntries(storeMap),
        set: (_key, records) => {
          storeMap.clear();
          for (const [id, meta] of Object.entries(records)) storeMap.set(id, meta);
        },
      }),
      getSnapshotStore: () => ({ get: () => Object.fromEntries(storeMap) }),
      getCleanupStore: () => ({ get: () => [], set: () => {} }),
      getOwnerStamp: () => owner.stamp,
    });
    const dbSynced: string[] = [];
    registry.configureWorktreeStoreDbSync(async (id) => { dbSynced.push(id); });
    storeSetMock.mockImplementation(registry.set);
    includeMock.mockImplementationOnce(async () => {
      owner.stamp = { dataOwnerId: 'account-b', ownerGeneration: 2 };
      return [];
    });

    await expect(create('switched', 'account-a-task')).resolves.toMatchObject({ ok: false });

    expect(storeMap.has('account-a-task')).toBe(false);
    expect(dbSynced).toEqual([]);
    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', path.join(baseRepo, '.cindy-worktrees', 'switched')], baseRepo);
  });

  it('checks the source directly and only lists branches for name collisions', async () => {
    const result = await manager.createWorktree(
      { sessionId: 'direct-source', baseRepo, name: 'direct', sourceBranch: 'main' },
      { awaitFullCheckout: true },
    );
    expect(result.ok).toBe(true);
    const commands = gitExecMock.mock.calls.map(([args]) => args);
    expect(commands.filter(args => args.includes('--verify'))).toEqual([
      ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/main^{commit}'],
    ]);
    expect(commands.find(args => args.includes('add'))?.at(-1)).toBe('refs/heads/main');
    expect(commands.filter(args => args[0] === 'branch')).toEqual([['branch', '--all', '--format=%(refname)']]);
    expect(commands.some(args => args.includes('.sivi'))).toBe(false);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'],
      expect.any(String),
      expect.objectContaining({ enableLongPaths: true }),
    );
  });

  it('rejects a missing source before adding any worktree', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('--verify')) throw new GitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      return previousGit(args, ...rest);
    });
    await expect(manager.createWorktree({
      sessionId: 'no-source', baseRepo, name: 'missing', sourceBranch: 'missing',
    })).resolves.toMatchObject({ ok: false, error: { message: '源分支 "missing" 不存在' } });
    expect(gitExecMock.mock.calls.some(([args]) => args.includes('add'))).toBe(false);
  });

  it.each([
    { exitCode: 1, stderr: 'ambiguous object name', expected: { rawStderr: 'ambiguous object name' } },
    { exitCode: 128, stderr: 'permission denied', expected: { kind: 'permission-denied' } },
    { exitCode: null, stderr: 'timed out', timedOut: true, expected: { rawStderr: 'timed out' } },
    { exitCode: null, stderr: 'aborted', aborted: true, expected: { rawStderr: 'aborted' } },
  ])('preserves source probe failure: $stderr', async ({ expected, ...failure }) => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('--verify')) throw new GitExecError({ args, stdout: '', ...failure });
      return previousGit(args, ...rest);
    });
    await expect(create('broken')).resolves.toMatchObject({ ok: false, error: expected });
    expect(gitExecMock.mock.calls.filter(([args]) => args.includes('--verify'))).toHaveLength(1);
    expect(gitExecMock.mock.calls.some(([args]) => args.includes('add'))).toBe(false);
  });

  it('still accepts a tag when there is no local branch with that name', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('refs/heads/v1^{commit}')) throw new GitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      return previousGit(args, ...rest);
    });
    await expect(manager.createWorktree({
      sessionId: 'tag-source', baseRepo, name: 'from-tag', sourceBranch: 'v1',
    }, { awaitFullCheckout: true })).resolves.toMatchObject({ ok: true });
    expect(gitExecMock.mock.calls.find(([args]) => args.includes('add'))?.[0].at(-1)).toBe('v1');
  });

  it('checks a local origin alias only once and uses its qualified branch for the receipt', async () => {
    const result = await manager.createWorktree({
      sessionId: 'origin-alias', baseRepo, name: 'alias', sourceBranch: 'origin/main',
    }, { refreshDefaultSource: true, awaitFullCheckout: true });
    expect(result).toMatchObject({ ok: true, meta: { sourceBranch: 'refs/heads/origin/main' } });
    expect(gitExecMock.mock.calls.filter(([args]) => args.includes('--verify'))).toHaveLength(1);
    expect(gitExecMock.mock.calls.find(([args]) => args.includes('add'))?.[0].at(-1)).toBe('refs/heads/origin/main');
  });

  it('honours cancellation even if the source disappeared at the same time', async () => {
    const controller = new AbortController();
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('--verify')) {
        controller.abort();
        throw new GitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      return previousGit(args, ...rest);
    });
    await expect(manager.createWorktree({
      sessionId: 'cancelled', baseRepo, name: 'cancelled', sourceBranch: 'main',
    }, { signal: controller.signal })).resolves.toMatchObject({ ok: false, error: { rawStderr: 'Worktree creation aborted' } });
    expect(gitExecMock.mock.calls.some(([args]) => args.includes('add'))).toBe(false);
  });

  it('awaitFullCheckout returns only after the full checkout, and fails with a rollback if it fails', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let enteredCheckout!: () => void;
    const checkoutStarted = new Promise<void>((resolve) => { enteredCheckout = resolve; });
    let finishCheckout!: (fail: boolean) => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      finishCheckout = (fail) => (fail ? reject(new Error('checkout failed')) : resolve({ stdout: '', stderr: '' }));
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        enteredCheckout();
        return checkout;
      }
      return previousGit(args, ...rest);
    });
    let settled = false;
    const creating = manager.createWorktree({ sessionId: 'full-checkout', baseRepo, name: 'full', sourceBranch: 'main' }, { awaitFullCheckout: true })
      .finally(() => { settled = true; });
    try {
      await checkoutStarted;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
    } finally {
      finishCheckout(true);
      await creating;
    }
    await expect(creating).resolves.toMatchObject({ ok: false });
    expect(gitExecMock).toHaveBeenCalledWith(
      ['worktree', 'remove', '--force', expect.stringContaining('full.xdt-removing-')],
      baseRepo,
      expect.objectContaining({ enableLongPaths: true }),
    );
  });

  it('rolls back a failed full checkout without probing HEAD for an empty tree', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout') {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: unmatchedRoot });
      }
      return previousGit(args, ...rest);
    });
    const result = await manager.createWorktree(
      { sessionId: 'probe', baseRepo, name: 'probe', sourceBranch: 'main' },
      { awaitFullCheckout: true },
    );
    expect(result.ok).toBe(false);
    expect(storeMap.has('probe')).toBe(false);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'ls-tree' && args.includes('-z'))).toBe(false);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(true);
  });

  it('keeps a selective checkout failure visible without overwriting partial files', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args[0] === 'ls-tree') return { stdout: '.claude\n', stderr: '' };
      if (args[0] === 'checkout') {
        throw new GitExecError({ args, exitCode: 1, stdout: '', stderr: 'checkout failed' });
      }
      return previousGit(args, ...rest);
    });
    const result = await create('background', 'background');
    expect(result.ok).toBe(true);
    await expect(manager.ensureBackgroundCheckoutReady('background')).rejects.toThrow('checkout failed');
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'ls-tree' && args.includes('-z'))).toBe(false);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'read-tree')).toBe(false);
    expect(storeMap.get('background')?.backgroundCheckoutPending).toBe(true);
  });

  it('releases the repo create queue before awaitFullCheckout runs and disables terminal prompts', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    const createdRefs: string[] = [];
    let enteredFirstCheckout!: () => void;
    const firstCheckoutStarted = new Promise<void>((resolve) => { enteredFirstCheckout = resolve; });
    let finishFirstCheckout!: () => void;
    const firstCheckout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishFirstCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    const firstPath = path.join(baseRepo, '.cindy-worktrees', 'shared');
    let fullCheckoutEnv: Record<string, string> | undefined;
    let selectiveCheckoutEnv: Record<string, string> | undefined;
    let backgroundCheckoutEnv: Record<string, string> | undefined;

    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { extraEnv?: Record<string, string> }) => {
      const wtIdx = args.indexOf('worktree');
      if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
        const bIdx = args.indexOf('-b');
        if (bIdx >= 0 && args[bIdx + 1]) createdRefs.push(`refs/heads/${args[bIdx + 1]}`);
        const targetDir = args[bIdx >= 0 ? bIdx + 2 : wtIdx + 2];
        if (targetDir) fs.mkdirSync(targetDir, { recursive: true });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--all') {
        return { stdout: createdRefs.join('\n'), stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        return { stdout: 'AGENTS.md\n', stderr: '' };
      }
      if (args[0] === 'checkout' && cwd === firstPath && !args.includes('--')) {
        fullCheckoutEnv = opts?.extraEnv;
        enteredFirstCheckout();
        return firstCheckout;
      }
      if (args[0] === 'checkout' && args.includes('AGENTS.md')) {
        selectiveCheckoutEnv = opts?.extraEnv;
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'read-tree') {
        backgroundCheckoutEnv = opts?.extraEnv;
        return { stdout: '', stderr: '' };
      }
      return previousGit(args, cwd, opts);
    });

    const first = manager.createWorktree(
      { sessionId: 'slow-full-checkout', baseRepo, name: 'shared', sourceBranch: 'main' },
      { awaitFullCheckout: true },
    );
    try {
      await firstCheckoutStarted;
      const second = await manager.createWorktree({
        sessionId: 'concurrent-staged',
        baseRepo,
        name: 'shared',
        sourceBranch: 'main',
      });
      expect(second).toMatchObject({
        ok: true,
        meta: {
          name: 'shared-2',
          branch: 'cindy/shared-2',
          path: path.join(baseRepo, '.cindy-worktrees', 'shared-2'),
        },
      });
      expect(fullCheckoutEnv).toMatchObject({ LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' });
      expect(selectiveCheckoutEnv).toMatchObject({ LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' });
      expect(backgroundCheckoutEnv).toMatchObject({ LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' });
    } finally {
      finishFirstCheckout();
      await first;
    }

    await expect(first).resolves.toMatchObject({
      ok: true,
      meta: { name: 'shared', branch: 'cindy/shared', path: firstPath },
    });
  });

  it.each([false, true])('tracks checkout without delaying success; setup failure=%s waits before rollback', async (failSetup) => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{stdout: string; stderr: string}>(resolve => {
      finishCheckout = () => resolve({stdout: '', stderr: ''});
    });
    let reachedSetup!: () => void;
    const setup = new Promise<void>(resolve => { reachedSetup = resolve; });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) return checkout;
      return previousGit(args, ...rest);
    });
    const previousSet = storeSetMock.getMockImplementation()!;
    storeSetMock.mockImplementation((...args: unknown[]) => {
      reachedSetup();
      if (failSetup) return Promise.reject(new Error('metadata failed'));
      return previousSet(...args);
    });
    const sessionId = `tracked-${failSetup}`;
    const creating = manager.createWorktree({sessionId, baseRepo, name: 'tracked', sourceBranch: 'main'}, {trackBackgroundCheckout: true});
    await setup;
    let waited = false;
    const waiting = manager.awaitBackgroundCheckout(sessionId).then(() => { waited = true; });
    try {
      if (!failSetup) await expect(creating).resolves.toMatchObject({ok: true});
      await Promise.resolve();
      expect(waited).toBe(false);
      expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(false);
    } finally {
      finishCheckout();
      await waiting;
    }
    await expect(creating).resolves.toMatchObject({ok: !failSetup});
    expect(checkoutLease.release).toHaveBeenCalledOnce();
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(failSetup);
    await manager.awaitBackgroundCheckout(sessionId);
  });

  it('waits only for the matching live checkout and lets local turns cancel or continue after success', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    const checkout = Promise.withResolvers<{ stdout: string; stderr: string }>();
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) =>
      args[0] === 'checkout' && !args.includes('--') ? checkout.promise : previousGit(args, ...rest));
    const id = 'live-checkout';
    const created = await manager.createWorktree({ sessionId: id, baseRepo, name: id, sourceBranch: 'main' });
    expect(created).toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });
    if (!created.ok) return;
    const local = { id, workDir: created.meta.path, agentDeviceId: null, remoteHostId: null };
    const abort = new AbortController();
    try {
      const acp = manager.ensureLocalTurnCheckoutReady({ ...local, agentKind: 'acp' }, abort.signal);
      const codex = manager.ensureLocalTurnCheckoutReady({ ...local, agentKind: 'codex' }, abort.signal);
      await manager.ensureLocalTurnCheckoutReady({ ...local, agentKind: 'codex', workDir: local.workDir + '-other' });
      expect(manager.hasActiveBackgroundCheckout(id)).toBe(true);
      abort.abort(new Error('cancel waiting'));
      await expect(acp).rejects.toBe(abort.signal.reason);
      await expect(codex).rejects.toBe(abort.signal.reason);
    } finally {
      checkout.resolve({ stdout: '', stderr: '' });
      await manager.awaitBackgroundCheckout(id);
    }
    expect(storeMap.get(id)?.backgroundCheckoutPending).toBeUndefined();
    await expect(manager.ensureLocalTurnCheckoutReady({ ...local, agentKind: 'codex' })).resolves.toBeUndefined();
  });

  it('blocks only local turns using the failed checkout and never exposes the Git error', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) throw new Error('filter failed in ' + baseRepo);
      return previousGit(args, ...rest);
    });
    const id = 'broken-checkout';
    const created = await manager.createWorktree({ sessionId: id, baseRepo, name: id, sourceBranch: 'main' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await manager.awaitBackgroundCheckout(id);
    const local = { id, workDir: created.meta.path, agentKind: 'pi', agentDeviceId: null, remoteHostId: null } as const;
    for (const agentKind of ['pi', 'claude-code', 'codex'] as const) {
      await expect(manager.ensureLocalTurnCheckoutReady({ ...local, agentKind, workDir: path.join(local.workDir, 'src') }))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringMatching(/工作区检出未完成.*Git/) });
    }
    await expect(manager.ensureLocalTurnCheckoutReady(local)).rejects.not.toThrow(baseRepo);
    await manager.ensureLocalTurnCheckoutReady({ ...local, remoteHostId: 'ssh' });
    await manager.ensureLocalTurnCheckoutReady({ ...local, agentDeviceId: 'device' });
    await manager.ensureLocalTurnCheckoutReady({ ...local, workDir: baseRepo });
    await manager.ensureLocalTurnCheckoutReady({ ...local, workDir: local.workDir + '-other' });
    const cancelled = AbortSignal.abort(new Error('cancel turn'));
    await expect(manager.ensureLocalTurnCheckoutReady(local, cancelled)).rejects.toBe(cancelled.reason);
  });

  it('ensureBackgroundCheckoutReady waits, supports abort, and retains failures until removal succeeds', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishOk!: () => void;
    const okCheckout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishOk = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) return okCheckout;
      return previousGit(args, ...rest);
    });
    const okSession = 'deferred-ready-ok';
    await expect(
      manager.createWorktree({ sessionId: okSession, baseRepo, name: 'deferred-ok', sourceBranch: 'main' }, { trackBackgroundCheckout: true }),
    ).resolves.toMatchObject({ ok: true });

    const abortController = new AbortController();
    const abortedWait = manager.ensureBackgroundCheckoutReady(okSession, abortController.signal);
    abortController.abort(new Error('turn stopped'));
    await expect(abortedWait).rejects.toThrow('turn stopped');

    let ready = false;
    const waiting = manager.ensureBackgroundCheckoutReady(okSession).then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    finishOk();
    await waiting;
    expect(ready).toBe(true);
    await expect(manager.ensureBackgroundCheckoutReady(okSession)).resolves.toBeUndefined();

    const failSession = 'deferred-ready-fail';
    const failBranch = 'cindy/deferred-fail';
    gitExecMock.mockImplementation(async (args: string[], cwd?: string, ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        throw new Error('smudge filter failed');
      }
      if (args[0] === 'symbolic-ref' && args.includes('--short') && args.includes('HEAD')) {
        return { stdout: `${failBranch}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'move') {
        fs.renameSync(args[2]!, args[3]!);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        const target = args[args.length - 1]!;
        fs.rmSync(target, { recursive: true, force: true });
        return { stdout: '', stderr: '' };
      }
      return previousGit(args, cwd, ...rest);
    });
    const createdFail = await manager.createWorktree(
      { sessionId: failSession, baseRepo, name: 'deferred-fail', sourceBranch: 'main' },
      { trackBackgroundCheckout: true },
    );
    expect(createdFail).toMatchObject({ ok: true });
    if (!createdFail.ok) return;
    fs.mkdirSync(createdFail.meta.path, { recursive: true });
    await manager.awaitBackgroundCheckout(failSession);
    await expect(manager.ensureBackgroundCheckoutReady(failSession)).rejects.toThrow('smudge filter failed');

    const keepSentinel = path.join(createdFail.meta.path, '.worktree-keep');
    fs.writeFileSync(keepSentinel, '');
    await manager.removeWorktreeForSession(failSession, { preserveDirty: true, canRemove: async () => true });
    expect(storeMap.has(failSession)).toBe(true);
    await expect(manager.ensureBackgroundCheckoutReady(failSession)).rejects.toThrow('smudge filter failed');

    fs.rmSync(keepSentinel, { force: true });
    await manager.removeWorktreeForSession(failSession, { preserveDirty: true, canRemove: async () => true });
    expect(storeMap.has(failSession)).toBe(false);
    await expect(manager.ensureBackgroundCheckoutReady(failSession)).resolves.toBeUndefined();
  });

  it('propagates selective checkout failures and rolls back when strictSelectiveCheckout is set', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let bgStarted = false;
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args[0] === 'ls-tree') {
        return { stdout: '.claude\nAGENTS.md\n', stderr: '' };
      }
      if (args[0] === 'checkout' && args.includes('.claude')) {
        throw new Error('required smudge filter failed on .claude');
      }
      if (args[0] === 'checkout' && !args.includes('--')) {
        bgStarted = true;
      }
      return previousGit(args, ...rest);
    });
    const result = await manager.createWorktree(
      { sessionId: 'strict-selective-fail', baseRepo, name: 'strict-sel', sourceBranch: 'main' },
      { trackBackgroundCheckout: true, strictSelectiveCheckout: true },
    );
    expect(result.ok).toBe(false);
    expect(bgStarted).toBe(false);
    expect(storeMap.has('strict-selective-fail')).toBe(false);
  });

  it('retains the ordinary branch and checkout lease when selective checkout cleanup is unconfirmed', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
      if (args.includes('--verify')) return { stdout: 'a'.repeat(40), stderr: '' };
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\n', stderr: '' };
      if (args[0] === 'checkout') throw new GitExecError({
        args, stdout: '', stderr: 'checkout cleanup unconfirmed', exitCode: null, timedOut: true, cleanupUnconfirmed: true,
      });
      return previousGit(args, ...rest);
    });
    await expect(manager.createWorktree(
      { sessionId: 'unconfirmed', baseRepo, name: 'unconfirmed', sourceBranch: 'main' },
      { strictSelectiveCheckout: true, trackBackgroundCheckout: true },
    )).resolves.toMatchObject({ ok: false, error: { rawStderr: 'checkout cleanup unconfirmed' } });
    expect(checkoutLease.release).not.toHaveBeenCalled();
    expect(gitExecMock.mock.calls.some(([args]) => args.includes('remove') || args.includes('move') || args.includes('update-ref'))).toBe(false);
  });

  it('fails closed after simulated process restart when backgroundCheckoutPending remains persisted', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishPending!: () => void;
    const pendingCheckout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishPending = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) return pendingCheckout;
      return previousGit(args, ...rest);
    });

    const pendingSession = 'restart-while-pending';
    await expect(
      manager.createWorktree(
        { sessionId: pendingSession, baseRepo, name: 'restart-pending', sourceBranch: 'main' },
        { trackBackgroundCheckout: true },
      ),
    ).resolves.toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });

    manager._resetInMemoryBackgroundCheckoutStateForTests();
    await expect(manager.ensureBackgroundCheckoutReady(pendingSession)).rejects.toThrow(/did not complete/i);
    finishPending();

    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        return Promise.reject(new Error('checkout filter failed'));
      }
      return previousGit(args, ...rest);
    });

    const untrackedFailSession = 'restart-after-untracked-fail';
    await expect(
      manager.createWorktree({ sessionId: untrackedFailSession, baseRepo, name: 'untracked-fail', sourceBranch: 'main' }),
    ).resolves.toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });
    await manager.awaitBackgroundCheckout(untrackedFailSession);
    await expect(manager.ensureBackgroundCheckoutReady(untrackedFailSession)).rejects.toThrow('checkout filter failed');

    manager._resetInMemoryBackgroundCheckoutStateForTests();
    await expect(manager.ensureBackgroundCheckoutReady(untrackedFailSession)).rejects.toThrow(/did not complete/i);
  });

  it('waits for checkout before rolling back an unpublished registry rejection', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && !args.includes('--')) return checkout;
      return previousGit(args, ...rest);
    });
    let reachedPersist!: () => void;
    const persist = new Promise<void>((resolve) => { reachedPersist = resolve; });
    let rejectInRegistryLock = false;
    storeSetMock.mockImplementation(async (...args: unknown[]) => {
      reachedPersist();
      rejectInRegistryLock = true;
      await (args[2] as (() => Promise<void>) | undefined)?.();
    });
    let settled = false;
    const creating = manager.createWorktree({
      sessionId: 'locked-rejection', baseRepo, name: 'guarded', sourceBranch: 'main',
    }, {
      assertWriteAllowed: () => {
        if (!rejectInRegistryLock) return;
        rejectInRegistryLock = false;
        throw new Error('profile held');
      },
    }).finally(() => { settled = true; });
    await persist;
    try {
      expect(settled).toBe(false);
      expect(storeMap.has('locked-rejection')).toBe(false);
    } finally {
      finishCheckout();
    }
    await expect(creating).resolves.toMatchObject({ ok: false });
    expect(storeMap.has('locked-rejection')).toBe(false);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(true);
  });

  it.each(['', '   \t'])('generates a meaningful final name for blank input %j', async (name) => {
    const result = await create(name);

    expect(result).toMatchObject({
      ok: true,
      meta: {
        name: 'pensive-lederberg',
        path: path.join(baseRepo, '.cindy-worktrees', 'pensive-lederberg'),
        branch: 'cindy/pensive-lederberg',
      },
    });
  });

  it('preserves an explicit legal auto-* name', async () => {
    const result = await create('auto-abc123');

    expect(result).toMatchObject({
      ok: true,
      meta: {
        name: 'auto-abc123',
        path: path.join(baseRepo, '.cindy-worktrees', 'auto-abc123'),
        branch: 'cindy/auto-abc123',
      },
    });
    expect(storeMap.get('session-1')).toEqual(result.ok ? result.meta : undefined);
  });

  it('preserves an explicit legal name and still rejects an explicit illegal name', async () => {
    await expect(create('fix-login')).resolves.toMatchObject({
      ok: true,
      meta: {
        name: 'fix-login',
        path: path.join(baseRepo, '.cindy-worktrees', 'fix-login'),
        branch: 'cindy/fix-login',
      },
    });

    gitExecMock.mockClear();
    await expect(create('Bad Name', 'session-2')).resolves.toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('worktree 名称非法') },
    });
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('generates against getTakenNames and avoids a meaningful-name collision', async () => {
    const takenName = 'pensive-lederberg';
    storeMap.set('existing-session', {
      sessionId: 'existing-session',
      name: takenName,
      path: path.join(baseRepo, '.cindy-worktrees', takenName),
      baseRepo,
      branch: `cindy/${takenName}`,
      sourceBranch: 'main',
      createdAt: '2026-08-09T00:00:00.000Z',
    });

    const result = await create('');

    expect(result).toMatchObject({
      ok: true,
      meta: {
        name: 'pensive-lederberg-2',
        path: path.join(baseRepo, '.cindy-worktrees', 'pensive-lederberg-2'),
        branch: 'cindy/pensive-lederberg-2',
      },
    });
  });

  it.each(['setup', 'metadata'])('serializes cancellation from a separate manager while creation awaits %s', async (stage) => {
    const creator = manager;
    vi.resetModules();
    (await import('../userDataPath')).configureUserDataDir(profile.root);
    await import('../worktree/WorktreeManagerPorts.desktop');
    const canceller = await import('../worktree/WorktreeManager');
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const pause = new Promise<void>((resolve) => { release = resolve; });
    if (stage === 'setup') {
      includeMock.mockImplementationOnce(async () => { entered(); await pause; return []; });
    } else {
      storeSetMock.mockImplementationOnce(async (id: string, meta: WorktreeMeta) => {
        entered(); await pause; storeMap.set(id, meta);
      });
    }
    const request = { sessionId: 'cross-process', baseRepo, name: 'race', sourceBranch: 'main', recoveryKey: 'cross-process-recovery' };
    const creating = creator.createWorktree(request);
    await ready;
    let cancellation: ReturnType<typeof manager.cancelPrecreatedWorktree> | undefined;
    try {
      cancellation = canceller.cancelPrecreatedWorktree(request.sessionId,
        { recoveryKey: request.recoveryKey }, { canRemove: async () => true });
      expect(await Promise.race([
        cancellation.then(() => 'cancelled'),
        new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 100)),
      ])).toBe('waiting');
      await expect(canceller.createWorktree({ ...request, sessionId: 'other-task', name: 'other' }))
        .resolves.toMatchObject({ ok: true });
    } finally {
      release();
      await creating;
      await cancellation;
    }
    expect(await creating).toMatchObject({ ok: true });
    expect(await cancellation).toMatchObject({ status: 'discarded' });
    expect(storeMap.has(request.sessionId)).toBe(false);
    expect(storeMap.has('other-task')).toBe(true);
    await expect(creator.createWorktree(request)).rejects.toThrow('PRECONDITION_FAILED');
  });

  it('rechecks a cancellation published during setup before registering metadata', async () => {
    const { sealPrecreatedSessionCancellation } = await import('../worktree/precreatedCancellation');
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) =>
      args[0] === 'checkout' && !args.includes('--') ? checkout : previousGit(args, ...rest));
    let marked!: () => void;
    const markReady = new Promise<void>((resolve) => { marked = resolve; });
    includeMock.mockImplementationOnce(async () => {
      sealPrecreatedSessionCancellation('cancel-during-setup');
      marked();
      return [];
    });
    const creating = create('cancelled', 'cancel-during-setup');
    await markReady;
    try {
      expect(await Promise.race([
        creating.then(() => 'completed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 100)),
      ])).toBe('waiting');
      expect(gitExecMock).not.toHaveBeenCalledWith(['worktree', 'remove', path.join(baseRepo, '.cindy-worktrees', 'cancelled')], baseRepo);
    } finally {
      finishCheckout();
      await creating;
    }
    expect(await creating).toMatchObject({ ok: false });
    expect(storeSetMock).not.toHaveBeenCalled();
    expect(storeMap.has('cancel-during-setup')).toBe(false);
    expect(gitExecMock).toHaveBeenCalledWith(['worktree', 'remove', path.join(baseRepo, '.cindy-worktrees', 'cancelled')], baseRepo);
  });

  describe('multibox backend', () => {
    const isMultiboxAdd = (args: string[]) => args.includes('multibox') && args.includes('add');
    const isWorktreeAdd = (args: string[]) => args[0] === '-c' && args[2] === 'worktree' && args[3] === 'add';

    function useMultiboxRepo({ config = true, installed = true, addError }: { config?: boolean; installed?: boolean; addError?: string } = {}) {
      if (config) fs.writeFileSync(path.join(baseRepo, '.multibox.toml'), '[carry]\n');
      const previousGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
        if (args[0] === 'multibox' && args[1] === '--version') {
          if (!installed) throw new Error("git: 'multibox' is not a git command");
          return { stdout: 'git-multibox 0.1.3\n', stderr: '' };
        }
        if (isMultiboxAdd(args)) {
          if (addError) throw new Error(addError);
          return { stdout: '{"method":"reflink","seconds":1.5,"environment":{"UNITY_PROJECT_PATH":"x"},"warnings":[]}\n', stderr: '' };
        }
        return previousGit(args, ...rest);
      });
    }

    it.each([
      { config: true, installed: true, expected: 'multibox' },
      { config: true, installed: false, expected: 'worktree' },
      { config: false, installed: true, expected: 'worktree' },
    ])('config=$config installed=$installed creates with git $expected', async ({ config, installed, expected }) => {
      useMultiboxRepo({ config, installed });

      await expect(create('mb')).resolves.toMatchObject({ ok: true, meta: { branch: 'cindy/mb' } });

      const calls = gitExecMock.mock.calls.map(([args]) => args as string[]);
      const worktreePath = path.join(baseRepo, '.cindy-worktrees', 'mb');
      if (expected === 'multibox') {
        expect(calls.filter(isMultiboxAdd)).toEqual([[
          '-c', 'core.longpaths=true', 'multibox', 'add', '--json', '--no-track', '-b', 'cindy/mb', worktreePath, 'refs/heads/main',
        ]]);
        const addCall = gitExecMock.mock.calls.find(([args]) => isMultiboxAdd(args as string[]));
        const addEnv = (addCall?.[2] as { extraEnv?: Record<string, string> } | undefined)?.extraEnv;
        expect(addEnv).toBeDefined();
        const addCount = Number.parseInt(addEnv?.GIT_CONFIG_COUNT ?? '', 10);
        expect(addEnv?.[`GIT_CONFIG_KEY_${addCount - 1}`]).toBe('core.fsmonitor');
        expect(addEnv?.[`GIT_CONFIG_VALUE_${addCount - 1}`]).toBe('false');
        expect(calls.some(isWorktreeAdd)).toBe(false);
        expect(calls.some((args) => args[0] === 'checkout')).toBe(false);
        expect(includeMock).toHaveBeenCalledWith(baseRepo, worktreePath, { overwriteExisting: false });
      } else {
        expect(calls.some(isMultiboxAdd)).toBe(false);
        expect(calls.filter(isWorktreeAdd)[0]).toContain('--no-checkout');
        if (!config) expect(calls.some((args) => args[0] === 'multibox')).toBe(false);
      }
    });

    it('returns the multibox error as-is without retrying through git worktree add', async () => {
      useMultiboxRepo({ addError: 'is on another volume' });

      await expect(create('mb-fail')).resolves.toMatchObject({
        ok: false,
        error: { kind: 'unknown', rawStderr: expect.stringContaining('is on another volume') },
      });
      const calls = gitExecMock.mock.calls.map(([args]) => args as string[]);
      expect(calls.some(isWorktreeAdd)).toBe(false);
      expect(storeSetMock).not.toHaveBeenCalled();
    });

    it('rolls back a failed setup with multibox remove without force or --wait, despite carried caches', async () => {
      useMultiboxRepo();
      storeSetMock.mockRejectedValueOnce(new Error('metadata failed'));
      const previousGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
        if (args[0] === 'ls-files' && args.includes('--ignored')) {
          return { stdout: 'client/Library/ArtifactDB\0', stderr: '' };
        }
        return previousGit(args, ...rest);
      });

      await expect(create('mb-rollback')).resolves.toMatchObject({ ok: false });
      const removeCall = gitExecMock.mock.calls.find(
        ([args, cwd]) =>
          Array.isArray(args) &&
          args.join(' ') ===
            `-c core.longpaths=true multibox remove ${path.join(baseRepo, '.cindy-worktrees', 'mb-rollback')}` &&
          cwd === baseRepo,
      );
      expect(removeCall).toBeDefined();
      const removeEnv = (removeCall?.[2] as { extraEnv?: Record<string, string> } | undefined)?.extraEnv;
      const removeCount = Number.parseInt(removeEnv?.GIT_CONFIG_COUNT ?? '', 10);
      expect(removeEnv?.[`GIT_CONFIG_KEY_${removeCount - 1}`]).toBe('core.fsmonitor');
      expect(removeEnv?.[`GIT_CONFIG_VALUE_${removeCount - 1}`]).toBe('false');
    });

    it('persists multibox metadata/env/warnings and streams stderr progress via onProgress', async () => {
      useMultiboxRepo();
      const previousGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: { onStderrLine?: (line: string) => void }) => {
        if (isMultiboxAdd(args)) {
          opts?.onStderrLine?.('multibox: cloning 100000 files ...');
          opts?.onStderrLine?.('multibox: 42.4%  42400/100000 files  12.3/30.0 GiB  8s');
          return {
            stdout: '{"method":"reflink","seconds":1.5,"environment":{"UNITY_PROJECT_PATH":"/wt/Client"},"warnings":["Unity Client/Library/ left behind: source 2022.3 vs target 2020.3"]}\n',
            stderr: '',
          };
        }
        return previousGit(args, cwd, opts);
      });

      const progress: Array<import('../../shared/worktreeProvisioning').WorktreeProvisioningProgress> = [];
      const resp = await manager.createWorktree(
        { sessionId: 'sess-mb-env', baseRepo, name: 'mb-env', sourceBranch: 'main' },
        { onProgress: (p) => progress.push(p) },
      );

      expect(resp).toMatchObject({
        ok: true,
        meta: {
          multibox: true,
          multiboxEnv: { UNITY_PROJECT_PATH: '/wt/Client' },
          multiboxWarnings: ['Unity Client/Library/ left behind: source 2022.3 vs target 2020.3'],
        },
      });
      expect(progress).toEqual([
        { phase: 'cloning', filesTotal: 100000 },
        { phase: 'cloning', percent: 42, filesDone: 42400, filesTotal: 100000, bytesText: '12.3/30.0 GiB' },
      ]);
    });

    it.each([
      { registration: 'listed', removes: true },
      { registration: 'unavailable', removes: false },
    ])('rolls back an aborted multibox worktree in a Unicode path when registration is $registration (removes=$removes)', async ({ registration, removes }) => {
      const unicodeRepo = path.join(tmpRoot, '中文仓库');
      fs.renameSync(baseRepo, unicodeRepo);
      baseRepo = unicodeRepo;
      useMultiboxRepo();
      const wtPath = path.join(baseRepo, '.cindy-worktrees', 'mb-aborted');
      const sourceCommit = '1111111111111111111111111111111111111111';
      let branchTip: string | null = null;
      let registered = false;
      const previousGit = gitExecMock.getMockImplementation()!;
      const { GitExecError } = await import('../worktree/gitExec');

      gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet') {
          return { stdout: branchTip ? `${branchTip}\n` : '', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'refs/heads/main^{commit}') {
          return { stdout: `${sourceCommit}\n`, stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list' && args[2] === '--porcelain') {
          if (registration === 'unavailable') throw new Error('worktree registration lookup failed');
          return {
            stdout: registered ? `worktree ${baseRepo}\0\0worktree ${wtPath}\0\0` : `worktree ${baseRepo}\0\0`,
            stderr: '',
          };
        }
        if (isMultiboxAdd(args)) {
          fs.mkdirSync(wtPath, { recursive: true });
          fs.writeFileSync(path.join(wtPath, '.git'), 'gitdir: /fake/.git/worktrees/mb-aborted\n');
          registered = true;
          branchTip = sourceCommit;
          throw new GitExecError({
            args,
            exitCode: null,
            stdout: '',
            stderr: 'cancelled; process tree terminated',
            aborted: true,
            cleanupUnconfirmed: false,
          });
        }
        if (args.includes('multibox') && args.includes('remove')) {
          registered = false;
          fs.rmSync(wtPath, { recursive: true, force: true });
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'for-each-ref' && args[2] === 'refs/heads/cindy/mb-aborted') {
          return { stdout: branchTip ? `${args[2]}\0${branchTip}\0\0${registered ? wtPath : ''}\n` : '', stderr: '' };
        }
        if (args[0] === 'update-ref' && args[1] === '-d' && args[2] === 'refs/heads/cindy/mb-aborted') {
          if (args[3] === branchTip) branchTip = null;
          return { stdout: '', stderr: '' };
        }
        return previousGit(args, cwd, opts);
      });

      await expect(create('mb-aborted')).resolves.toMatchObject({ ok: false });

      const removeCall = gitExecMock.mock.calls.find(
        ([args, cwd]) =>
          Array.isArray(args) &&
          args.join(' ') === `-c core.longpaths=true multibox remove -f ${wtPath}` &&
          cwd === baseRepo,
      );
      if (!removes) {
        expect(removeCall).toBeUndefined();
        expect(fs.existsSync(wtPath)).toBe(true);
        expect(registered).toBe(true);
        expect(branchTip).toBe(sourceCommit);
        return;
      }
      expect(removeCall).toBeDefined();
      expect(gitExecMock.mock.calls.some(([args, cwd]) =>
        Array.isArray(args) && args.join(' ') === 'worktree list --porcelain -z' && cwd === baseRepo,
      )).toBe(true);
      const removeEnv = (removeCall?.[2] as { extraEnv?: Record<string, string> } | undefined)?.extraEnv;
      const removeCount = Number.parseInt(removeEnv?.GIT_CONFIG_COUNT ?? '', 10);
      expect(removeEnv?.[`GIT_CONFIG_KEY_${removeCount - 1}`]).toBe('core.fsmonitor');
      expect(removeEnv?.[`GIT_CONFIG_VALUE_${removeCount - 1}`]).toBe('false');
      expect(fs.existsSync(wtPath)).toBe(false);
      expect(registered).toBe(false);
      expect(branchTip).toBeNull();
    });

    it('preserves partial multibox worktree and branch when child process cleanup is unconfirmed', async () => {
      useMultiboxRepo();
      const wtPath = path.join(baseRepo, '.cindy-worktrees', 'mb-unconfirmed');
      const sourceCommit = '2222222222222222222222222222222222222222';
      let branchTip: string | null = null;
      const previousGit = gitExecMock.getMockImplementation()!;
      const { GitExecError } = await import('../worktree/gitExec');

      gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet') {
          return { stdout: branchTip ? `${branchTip}\n` : '', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'refs/heads/main^{commit}') {
          return { stdout: `${sourceCommit}\n`, stderr: '' };
        }
        if (isMultiboxAdd(args)) {
          fs.mkdirSync(wtPath, { recursive: true });
          branchTip = sourceCommit;
          throw new GitExecError({
            args,
            exitCode: null,
            stdout: '',
            stderr: 'cancelled',
            aborted: true,
            cleanupUnconfirmed: true,
          });
        }
        return previousGit(args, cwd, opts);
      });

      await expect(create('mb-unconfirmed')).resolves.toMatchObject({ ok: false });

      expect(gitExecMock.mock.calls.some(([args]) => Array.isArray(args) && args.includes('remove'))).toBe(false);
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(branchTip).toBe(sourceCommit);
    });

    it('removes an unregistered partial directory left by failed multibox add unless .worktree-keep exists', async () => {
      useMultiboxRepo();
      const removablePath = path.join(baseRepo, '.cindy-worktrees', 'mb-unregistered');
      const keptPath = path.join(baseRepo, '.cindy-worktrees', 'mb-kept');
      const previousGit = gitExecMock.getMockImplementation()!;
      const { GitExecError } = await import('../worktree/gitExec');

      gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
        if (isMultiboxAdd(args)) {
          const targetPath = args[args.length - 2]!;
          fs.mkdirSync(targetPath, { recursive: true });
          fs.writeFileSync(path.join(targetPath, 'partial.txt'), 'half-cloned');
          if (targetPath === keptPath) {
            fs.writeFileSync(path.join(targetPath, '.worktree-keep'), '');
          }
          throw new GitExecError({
            args,
            exitCode: null,
            stdout: '',
            stderr: 'cancelled',
            aborted: true,
            cleanupUnconfirmed: false,
          });
        }
        return previousGit(args, cwd, opts);
      });

      await expect(create('mb-unregistered')).resolves.toMatchObject({ ok: false });
      expect(fs.existsSync(removablePath)).toBe(false);

      await expect(create('mb-kept', 'session-2')).resolves.toMatchObject({ ok: false });
      expect(fs.existsSync(keptPath)).toBe(true);
    });

    it('copyClaudeSiviDirs preserves relative symlinks verbatim and protects tracked directories from symlink clobber', async () => {
      const worktreePath = path.join(baseRepo, '.cindy-worktrees', 'symlink-check');
      const expectedSharedTarget = path.join('..', '..', '.agents', 'skills', 'shared-skill');
      const expectedTrackedTarget = path.join('..', '..', '.agents', 'skills', 'tracked-skill');
      fs.mkdirSync(path.join(baseRepo, '.agents', 'skills', 'shared-skill'), { recursive: true });
      fs.mkdirSync(path.join(baseRepo, '.agents', 'skills', 'tracked-skill'), { recursive: true });
      fs.mkdirSync(path.join(baseRepo, '.claude', 'skills'), { recursive: true });
      fs.symlinkSync(expectedSharedTarget, path.join(baseRepo, '.claude', 'skills', 'shared-skill'));
      fs.symlinkSync(expectedTrackedTarget, path.join(baseRepo, '.claude', 'skills', 'tracked-skill'));

      fs.mkdirSync(path.join(worktreePath, '.agents', 'skills', 'shared-skill'), { recursive: true });
      fs.mkdirSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill'), { recursive: true });
      fs.writeFileSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill', 'SKILL.md'), '# tracked\n');

      const previousGit = gitExecMock.getMockImplementation()!;
      gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
        if (args[0] === 'ls-tree' && args.includes('.claude')) {
          return { stdout: '.claude/skills/tracked-skill/SKILL.md\0', stderr: '' };
        }
        return previousGit(args, cwd, opts);
      });

      await manager.copyClaudeSiviDirs(baseRepo, worktreePath);

      const copiedSymlinkPath = path.join(worktreePath, '.claude', 'skills', 'shared-skill');
      const copiedTarget = fs.readlinkSync(copiedSymlinkPath);
      expect(path.isAbsolute(copiedTarget)).toBe(false);
      expect(path.normalize(copiedTarget)).toBe(expectedSharedTarget);
      expect(fs.realpathSync(copiedSymlinkPath)).toBe(
        fs.realpathSync(path.join(worktreePath, '.agents', 'skills', 'shared-skill')),
      );
      const trackedDirStat = fs.lstatSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill'));
      expect(trackedDirStat.isDirectory()).toBe(true);
      expect(trackedDirStat.isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill', 'SKILL.md'), 'utf8')).toBe(
        '# tracked\n',
      );
    });
  });

  it('discardPrecreatedWorktreeByRecoveryKey aborts an in-flight staged checkout only when unclaimed and removes the incomplete worktree', async () => {
    checkoutLease.trackActivePaths = true;
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    let capturedSignal: AbortSignal | undefined;
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { signal?: AbortSignal }) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        capturedSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new GitExecError({ stderr: 'cancelled; process tree terminated', cleanupUnconfirmed: false } as unknown as ConstructorParameters<typeof GitExecError>[0]));
          }, { once: true });
        });
      }
      if (args[0] === 'status' && args[1] === '--porcelain') {
        return Promise.resolve({ stdout: 'D  README.md\n', stderr: '' });
      }
      if (args[0] === 'status' && args[1] === '--porcelain=v1') {
        return Promise.resolve({ stdout: ' D README.md\0', stderr: '' });
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.resolve({ stdout: 'abc123\n', stderr: '' });
      }
      if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') {
        return Promise.resolve({ stdout: `${args[2]}\0abc123\0\0\n`, stderr: '' });
      }
      if (args[0] === 'rev-list') {
        return Promise.resolve({ stdout: '0\n', stderr: '' });
      }
      return previousGit(args, cwd, opts);
    });

    const recoveryKey = 'bg-discard-recovery-key';
    const created = await manager.createWorktree({
      sessionId: 'bg-session',
      baseRepo,
      name: 'bg-stuck',
      sourceBranch: 'main',
      recoveryKey,
    });
    expect(created).toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });
    expect(capturedSignal?.aborted).toBe(false);
    expect(checkoutLease.runtimePaths.size).toBe(1);

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('bg-session', recoveryKey, {
        canRemove: async () => false,
      }),
    ).resolves.toEqual({ status: 'preserved', reason: 'claimed' });
    expect(capturedSignal?.aborted).toBe(false);
    expect(checkoutLease.release).not.toHaveBeenCalled();

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('bg-session', recoveryKey, {
        canRemove: async () => true,
      }),
    ).resolves.toEqual({ status: 'discarded', branchDeleted: true });
    expect(capturedSignal?.aborted).toBe(true);
    expect(checkoutLease.release).toHaveBeenCalledTimes(1);
    expect(storeMap.has('bg-session')).toBe(false);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['worktree', 'remove', '--force', path.join(baseRepo, '.cindy-worktrees', 'bg-stuck')],
      baseRepo,
    );
  });

  it('keeps the checkout lease protective and preserves the worktree when abort cleanup is unconfirmed', async () => {
    checkoutLease.trackActivePaths = true;
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { signal?: AbortSignal }) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new GitExecError({ stderr: 'cancelled; process tree cleanup unconfirmed', cleanupUnconfirmed: true } as unknown as ConstructorParameters<typeof GitExecError>[0]));
          }, { once: true });
        });
      }
      return previousGit(args, cwd, opts);
    });

    const recoveryKey = 'bg-unconfirmed-recovery';
    await expect(manager.createWorktree({
      sessionId: 'bg-unconfirmed',
      baseRepo,
      name: 'bg-unconfirmed',
      sourceBranch: 'main',
      recoveryKey,
    })).resolves.toMatchObject({ ok: true });

    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('bg-unconfirmed', recoveryKey, {
        canRemove: async () => true,
      }),
    ).resolves.toEqual({ status: 'preserved', reason: 'live-reference' });
    expect(checkoutLease.release).not.toHaveBeenCalled();
    expect(storeMap.has('bg-unconfirmed')).toBe(true);
    expect(gitExecMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['worktree', 'remove']),
      baseRepo,
    );
  });

  it('quarantines an incomplete-checkout rollback before force removal and restores if files appear', async () => {
    const { GitExecError } = await import('../worktree/gitExec');
    const wp = path.join(baseRepo, '.cindy-worktrees', 'rb-race');
    const previousGit = gitExecMock.getMockImplementation()!;
    let statusCalls = 0;

    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { signal?: AbortSignal }) => {
      if (args[0] === 'checkout' && !args.includes('--')) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new GitExecError({ stderr: 'cancelled', cleanupUnconfirmed: false } as unknown as ConstructorParameters<typeof GitExecError>[0]));
          }, { once: true });
        });
      }
      if (args[0] === 'status' && args[1] === '--porcelain=v1') {
        statusCalls += 1;
        return Promise.resolve({
          stdout: statusCalls === 1 ? ' D README.md\0' : ' D README.md\0?? concurrent.txt\0',
          stderr: '',
        });
      }
      return previousGit(args, cwd, opts);
    });
    storeSetMock.mockRejectedValueOnce(new Error('persist failed'));

    await expect(create('rb-race', 'rb-race-session')).resolves.toMatchObject({ ok: false });

    const moveCalls = gitExecMock.mock.calls.filter(([args]) => args[0] === 'worktree' && args[1] === 'move');
    expect(moveCalls).toHaveLength(2);
    const quarantinePath = moveCalls[0]?.[0]?.[3];
    expect(moveCalls[0]?.[0]).toEqual(['worktree', 'move', wp, quarantinePath]);
    expect(moveCalls[1]?.[0]).toEqual(['worktree', 'move', quarantinePath, wp]);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(false);
  });

  it('reserves names from restorable recycle records even after a clean branch was deleted', async () => {
    const { configureUserDataDir, configureAppDataDir } = await import('../userDataPath');
    const { newRecycleRecord, writeRecycleRecord } = await import('../worktree/recycleJournal');
    configureUserDataDir(profile.root);
    configureAppDataDir(path.join(tmpRoot, 'app-data'));
    const archivedMeta: WorktreeMeta = {
      sessionId: 'archived-clean',
      generation: 'archived-clean:1',
      name: 'pensive-lederberg',
      path: path.join(baseRepo, '.cindy-worktrees', 'pensive-lederberg'),
      baseRepo,
      branch: 'cindy/pensive-lederberg',
      sourceBranch: 'main',
      createdAt: '2026-11-30T00:00:00Z',
    };
    const record = await newRecycleRecord(archivedMeta);
    record.phase = 'removed';
    record.snapshot = {
      head: 'a'.repeat(40),
      headRef: 'refs/heads/cindy/pensive-lederberg',
      tree: 'b'.repeat(40),
      indexTree: 'b'.repeat(40),
      commit: 'a'.repeat(40),
      ref: '',
      indexHash: 'c'.repeat(64),
      untracked: true,
    };
    await writeRecycleRecord(record);

    await expect(manager.resolveAvailableWorktreeName(baseRepo, 'pensive-lederberg')).resolves.toBe('pensive-lederberg-2');
    await expect(manager.suggestName(baseRepo)).resolves.toBe('pensive-lederberg-2');
  });

  it('reuses an existing worktree idempotently on matching (sessionId, recoveryKey) and rejects mismatches', async () => {
    const ownerId = owner.stamp.dataOwnerId ?? 'test-owner';
    storeSetMock.mockImplementation(async (sessionId: string, meta: WorktreeMeta) => {
      storeMap.set(sessionId, { ...meta, ownerStamp: { dataOwnerId: ownerId } });
    });
    const previousGit = gitExecMock.getMockImplementation()!;
    let worktreeAddCount = 0;
    gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
      if (args.includes('worktree') && args.includes('add')) {
        worktreeAddCount += 1;
        const bIdx = args.indexOf('-b');
        const targetDir = args[bIdx + 2];
        if (targetDir) fs.mkdirSync(targetDir, { recursive: true });
        return { stdout: '', stderr: '' };
      }
      return previousGit(args, cwd, opts);
    });

    const recoveryKey = 'idempotent-replay-key-001';
    const first = await manager.createWorktree({
      sessionId: 'idem-session',
      baseRepo,
      name: 'idem-wt',
      sourceBranch: 'main',
      recoveryKey,
    });
    expect(first).toMatchObject({ ok: true, meta: { name: 'idem-wt', recoveryKey } });
    if (!first.ok) return;
    expect(worktreeAddCount).toBe(1);

    const replay = await manager.createWorktree({
      sessionId: 'idem-session',
      baseRepo,
      name: '',
      sourceBranch: 'main',
      recoveryKey,
    });
    const registered = { ...first.meta, ownerStamp: { dataOwnerId: ownerId } };
    expect(replay).toEqual({ ok: true, meta: registered });
    expect(worktreeAddCount).toBe(1);

    const wrongKey = await manager.createWorktree({
      sessionId: 'idem-session',
      baseRepo,
      name: 'other-wt',
      sourceBranch: 'main',
      recoveryKey: 'different-recovery-key-002',
    });
    expect(wrongKey).toMatchObject({ ok: false });
    expect(worktreeAddCount).toBe(1);
    expect(storeMap.get('idem-session')).toEqual(registered);

    const wrongBranch = await manager.createWorktree({
      sessionId: 'idem-session',
      baseRepo,
      name: 'idem-wt',
      sourceBranch: 'feature/other',
      recoveryKey,
    });
    expect(wrongBranch).toMatchObject({ ok: false });
    expect(worktreeAddCount).toBe(1);

    fs.rmdirSync(first.meta.path);
    const noCheckout = await manager.createWorktree({ sessionId: 'idem-session', baseRepo, name: '', sourceBranch: 'main', recoveryKey }, { awaitFullCheckout: true });
    expect(noCheckout).toMatchObject({ ok: false });
    expect(worktreeAddCount).toBe(1);
    expect(storeMap.get('idem-session')).toEqual(registered);
    fs.mkdirSync(first.meta.path);

    storeMap.set('idem-session', { ...registered, ownerStamp: undefined });
    const unstamped = await manager.createWorktree({ sessionId: 'idem-session', baseRepo, name: '', sourceBranch: 'main', recoveryKey });
    expect(unstamped).toMatchObject({ ok: false });
    expect(worktreeAddCount).toBe(1);

    storeMap.set('idem-session', {
      ...first.meta,
      ownerStamp: { dataOwnerId: 'other-account' },
    });
    const wrongOwner = await manager.createWorktree({
      sessionId: 'idem-session',
      baseRepo,
      name: 'idem-wt',
      sourceBranch: 'main',
      recoveryKey,
    });
    expect(wrongOwner).toMatchObject({ ok: false });
    expect(worktreeAddCount).toBe(1);
  });

  it('idempotent replay honors awaitFullCheckout and surfaces prior background checkout failure', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: (fail: boolean) => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      finishCheckout = (fail) => (fail ? reject(new Error('replay checkout failed')) : resolve({ stdout: '', stderr: '' }));
    });
    gitExecMock.mockImplementation(async (args: string[], cwd?: string, opts?: unknown) => {
      if (args.includes('worktree') && args.includes('add')) {
        const bIdx = args.indexOf('-b');
        const targetDir = args[bIdx + 2];
        if (targetDir) fs.mkdirSync(targetDir, { recursive: true });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'checkout' && !args.includes('--')) {
        return checkout;
      }
      return previousGit(args, cwd, opts);
    });

    const recoveryKey = 'idempotent-replay-checkout-key';
    const first = await manager.createWorktree({
      sessionId: 'idem-checkout',
      baseRepo,
      name: 'idem-co',
      sourceBranch: 'main',
      recoveryKey,
    });
    expect(first).toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });

    const replay = manager.createWorktree(
      { sessionId: 'idem-checkout', baseRepo, name: '', sourceBranch: 'main', recoveryKey },
      { awaitFullCheckout: true },
    );
    finishCheckout(true);
    await expect(replay).resolves.toMatchObject({ ok: false });
    expect(storeMap.has('idem-checkout')).toBe(true);
  });

  describe('branch existence before creation', () => {
    const sha = 'a'.repeat(40);
    function setup(exists: boolean, failFirstRead: boolean, claimed = false) {
      fs.writeFileSync(path.join(baseRepo, '.multibox.toml'), '[carry]\n');
      const previous = gitExecMock.getMockImplementation()!;
      const state = { exists, reads: 0, adds: 0, deletes: 0 };
      gitExecMock.mockImplementation(async (args: string[], ...rest: unknown[]) => {
        const { GitExecError } = await import('../worktree/gitExec');
        const fail = (exitCode: number, stderr: string) => new GitExecError({ args, exitCode, stderr, stdout: '' });
        if (args[0] === 'multibox' && args[1] === '--version') return { stdout: 'git-multibox 0.1.3\n', stderr: '' };
        if (args.includes('multibox') && args.includes('add')) {
          state.adds++;
          const had = state.exists;
          state.exists = true;
          throw fail(128, had ? 'fatal: a branch already exists' : 'fatal: synthetic partial add');
        }
        if (args[0] === 'for-each-ref' && args[1] === '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)') {
          return { stdout: state.exists ? [args[2], sha, '', claimed ? 'other' : ''].join('\0') + '\n' : '', stderr: '' };
        }
        if (args[0] === 'update-ref' && args[1] === '-d') { state.deletes++; state.exists = false; return { stdout: '', stderr: '' }; }
        if (args[0] === 'rev-parse' && args.includes('--verify')) {
          if (args.some(a => a.startsWith('refs/heads/cindy/'))) {
            if (++state.reads === 1 && failFirstRead) throw fail(128, 'fatal: synthetic read failure');
            if (!state.exists) throw fail(1, '');
          }
          return { stdout: sha + '\n', stderr: '' };
        }
        return previous(args, ...rest);
      });
      return state;
    }

    it('keeps an existing branch when its first read fails', async () => {
      const state = setup(true, true);
      await expect(create('mb')).resolves.toMatchObject({ ok: false });
      expect({ exists: state.exists, deletes: state.deletes, adds: state.adds }).toEqual({ exists: true, deletes: 0, adds: 0 });
    });

    it('keeps a branch confirmed to exist', async () => {
      const state = setup(true, false);
      await expect(create('mb')).resolves.toMatchObject({ ok: false });
      expect({ exists: state.exists, deletes: state.deletes }).toEqual({ exists: true, deletes: 0 });
    });

    it('preserves a branch claimed by another checkout while add fails', async () => {
      const state = setup(false, false, true);
      await expect(create('mb')).resolves.toMatchObject({ ok: false });
      expect({ exists: state.exists, deletes: state.deletes, adds: state.adds }).toEqual({ exists: true, deletes: 0, adds: 1 });
    });

    it('still removes a branch left by a failed add when it was confirmed absent', async () => {
      const state = setup(false, false);
      await expect(create('mb')).resolves.toMatchObject({ ok: false });
      expect({ exists: state.exists, deletes: state.deletes, adds: state.adds }).toEqual({ exists: false, deletes: 1, adds: 1 });
    });
  });
});
