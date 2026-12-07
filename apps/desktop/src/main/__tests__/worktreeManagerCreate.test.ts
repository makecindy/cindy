import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from '../worktree/types';

const gitExecMock = vi.fn();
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
}));
const includeMock = vi.hoisted(() => vi.fn(async () => []));

vi.mock('../worktree/gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
  GitExecError: class GitExecError extends Error {
    readonly cleanupUnconfirmed: boolean;
    constructor(opts?: { cleanupUnconfirmed?: boolean; stderr?: string } | string) {
      super(typeof opts === 'string' ? opts : (opts?.stderr ?? 'git failed'));
      this.cleanupUnconfirmed = typeof opts === 'object' && opts !== null ? Boolean(opts.cleanupUnconfirmed) : false;
    }
  },
  globalSafeDirectoryLockPath: () => path.join(profile.root, 'git-config.lock'),
  safeDirectorySpellings: (value: string) => [value],
}));

vi.mock('../worktree/includePatternsEngine', () => ({
  applyWorktreeIncludeFile: includeMock,
  listChangedWorktreeIncludeFiles: vi.fn(async () => []),
}));

vi.mock('../worktree/worktreeStore', () => ({
  get: (sessionId: string) => storeMap.get(sessionId) ?? null,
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
      if (args.includes('core.sparseCheckout')) return { stdout: 'false\n', stderr: '' };
      if (args[0] === 'symbolic-ref') {
        const meta = [...storeMap.values()].find((value) => value.path === cwd);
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

  // #7259: creation must keep managed checkouts out of the parent's untracked scan.
  // Existing naming tests do not inspect the local exclude file. Two creates with an
  // existing rule and no final newline cover preservation and idempotence (unit tier).
  // Windows 2026-10-26: this file alone took 3.05s wall clock (Vitest 1.43s).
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

  // A read/write failure in this optimization must not prevent starting a task.
  it('still creates the worktree when the local exclude cannot be updated', async () => {
    const exclude = path.join(baseRepo, '.git', 'info', 'exclude');
    fs.mkdirSync(exclude, { recursive: true });
    await expect(create('exclude-unavailable')).resolves.toMatchObject({ ok: true });
    expect(fs.statSync(exclude).isDirectory()).toBe(true);
  });

  // #14532: one failed config probe in the normal staged entry must stop creation
  // before checkout. The integration fixture covers valid rules only (unit, fake Git).
  it('refuses to populate a worktree whose sparse scope cannot be determined', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args.includes('core.sparseCheckout')) throw new Error('cannot read Git config');
      return previousGit(args, ...rest);
    });
    await expect(create('unknown-scope')).resolves.toMatchObject({ ok: false });
    expect(storeMap.size).toBe(0);
    // Rollback legitimately uses read-tree HEAD with a temporary GIT_INDEX_FILE.
    // Reject any checkout, index write to the real worktree, or worktree update.
    expect(gitExecMock.mock.calls.some(([args, , opts]) => args[0] === 'checkout'
      || (args[0] === 'read-tree' && (args.includes('-u') || !opts?.extraEnv?.GIT_INDEX_FILE)))).toBe(false);
  });

  // #14547: a saturated native checkout queue must keep a future Git writer from
  // outliving handoff. The existing lease tests exercise only immediately acquired slots.
  // Unit tier: two deferred slots, a fake Git writer and an in-memory registry.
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
      if (args[0] === 'checkout' && args.includes('.')) {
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

  it('records the background checkout child and holds its lease until completion', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishCheckout = () => resolve({ stdout: '', stderr: '' });
    });
    const stagedPids = [4241, 4242, 4243];
    let stagedIndex = 0;
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { onSpawn?: (pid: number) => void }) => {
      if (opts?.onSpawn && (args[0] === 'ls-tree' || args[0] === 'checkout')) {
        opts.onSpawn(stagedPids[stagedIndex++]!);
      }
      if (args[0] === 'ls-tree') return { stdout: 'AGENTS.md\\n', stderr: '' };
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return checkout;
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

  // #14274: createWorktree and discard must preserve a competing task's path.
  // The store-only test covers initial publication, not the second write after
  // a delayed checkout. Unit tier: real registry writes with fake Git and DB.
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
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return checkout;
      if (args[0] === 'worktree' && args[1] === 'move') fs.renameSync(args[2]!, args[3]!);
      if (args[0] === 'worktree' && args[1] === 'remove') fs.rmdirSync(args.at(-1)!);
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'abc123\n', stderr: '' };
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

  // Privacy boundary: the Host lists registry entries by their owner stamp, so a
  // checkout requested by account A must never be stamped as account B's. The
  // Desktop IPC and pool paths pass no owner guard of their own. Unit tier: real
  // registry writes with fake Git; the switch lands during setup, before publication.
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

  // A caller that hands the directory to a running agent must not get it before the tree is complete.
  it('awaitFullCheckout returns only after the full checkout, and fails with a rollback if it fails', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let enteredCheckout!: () => void;
    const checkoutStarted = new Promise<void>((resolve) => { enteredCheckout = resolve; });
    let finishCheckout!: (fail: boolean) => void;
    const checkout = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      finishCheckout = (fail) => (fail ? reject(new Error('checkout failed')) : resolve({ stdout: '', stderr: '' }));
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes('.')) {
        enteredCheckout();
        return checkout;
      }
      return previousGit(args, ...rest);
    });
    let settled = false;
    const creating = manager.createWorktree({ sessionId: 'full-checkout', baseRepo, name: 'full', sourceBranch: 'main' }, { awaitFullCheckout: true })
      .finally(() => { settled = true; });
    try {
      // Reaching checkout includes real temporary-directory I/O. Its latency
      // is not the wait/rollback contract; synchronize on the actual Git edge.
      await checkoutStarted;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
    } finally {
      // Do not leak the writer into the next test if an assertion fails.
      finishCheckout(true);
      await creating;
    }
    await expect(creating).resolves.toMatchObject({ ok: false });
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(true);
  });

  // A slow awaitFullCheckout (e.g. large repo / slow Git LFS) must release the
  // repo-level create queue once `git worktree add` + checkout lease succeed,
  // so other creates on the same baseRepo proceed without colliding on branch/path,
  // and non-interactive checkouts must never block on terminal credential prompts.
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
      if (args[0] === 'checkout' && cwd === firstPath && args.includes('.')) {
        fullCheckoutEnv = opts?.extraEnv;
        enteredFirstCheckout();
        return firstCheckout;
      }
      if (args[0] === 'checkout' && args.includes('AGENTS.md')) {
        selectiveCheckoutEnv = opts?.extraEnv;
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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

  // Worker failure compensation must wait for checkout; successful creation must not.
  // Existing lease tests do not exercise the new opt-in wait handle (unit tier, fake I/O).
  it.each([false, true])('tracks checkout without delaying success; setup failure=%s waits before rollback', async (failSetup) => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishCheckout!: () => void;
    const checkout = new Promise<{stdout: string; stderr: string}>(resolve => {
      finishCheckout = () => resolve({stdout: '', stderr: ''});
    });
    let reachedSetup!: () => void;
    const setup = new Promise<void>(resolve => { reachedSetup = resolve; });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return checkout;
      return previousGit(args, ...rest);
    });
    // #11157 removes the hooks write; keep exercising failure compensation at
    // the remaining fatal metadata-persistence boundary (unit tier).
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

  // 测试价值
  // - 生产入口与可观察结果：WorktreeManager.createWorktree({ trackBackgroundCheckout: true, strictSelectiveCheckout }) +
  //   ensureBackgroundCheckoutReady(sessionId, signal) + removeWorktreeForSession；验证 ACP 延迟
  //   检出后，正常等待、提前失败保留错误、AbortSignal 取消不破坏底层检出、保留目录时不误清失败记录、
  //   确认删除后才清理，以及 strictSelectiveCheckout 传播选择性检出错误并回滚。
  // - 规则依据：ACP 延迟全量检出绝不能在缺失规则或检出失败的半检出树上静默放行。
  // - 现有覆盖缺口：awaitBackgroundCheckout 是 fail-soft，不覆盖失败保留、未删保错、strictSelectiveCheckout 与 AbortSignal。
  // - 最小失败输入：后台 full checkout 在调用前 reject、存在 .worktree-keep 阻止删除、或选择性检出 .claude reject。
  // - tier：unit（进程内 mock gitExec）。
  it('ensureBackgroundCheckoutReady waits, supports abort, and retains failures until removal succeeds', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishOk!: () => void;
    const okCheckout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishOk = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return okCheckout;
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

    // Even if background checkout rejects before the caller awaits readiness, the failure is retained.
    const failSession = 'deferred-ready-fail';
    const failBranch = 'cindy/deferred-fail';
    gitExecMock.mockImplementation(async (args: string[], cwd?: string, ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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

    // A preserved removal (.worktree-keep) must keep the retained failure so reopening does not run on a broken tree.
    const keepSentinel = path.join(createdFail.meta.path, '.worktree-keep');
    fs.writeFileSync(keepSentinel, '');
    await manager.removeWorktreeForSession(failSession, { preserveDirty: true, canRemove: async () => true });
    expect(storeMap.has(failSession)).toBe(true);
    await expect(manager.ensureBackgroundCheckoutReady(failSession)).rejects.toThrow('smudge filter failed');

    // Once removal actually deletes the worktree, the failure record is cleared.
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
      if (args[0] === 'checkout' && args.includes('.claude') && !args.includes(':(exclude).sivi')) {
        throw new Error('required smudge filter failed on .claude');
      }
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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

  // 测试价值
  // - 生产入口与可观察结果：WorktreeManager.createWorktree + ensureBackgroundCheckoutReady；模拟
  //   进程重启清空内存态（保留持久化 store.backgroundCheckoutPending）以及未传 trackBackgroundCheckout
  //   的检出失败，验证重启或内存逐出后仍 fail-closed 抛错，不在半检出/失败工作树上放行。
  // - 规则依据：PR #13429 独立审查 P1（discussion_r4722629833）——跨进程重启不破坏「不在半检出树运行」不变量。
  // - 现有覆盖缺口：上方用例仅在单进程内存 Map 有效期内校验。
  // - 最小失败输入：后台检出未完成或失败后清空进程内 Map，仅留持久化 backgroundCheckoutPending: true。
  // - tier：unit（进程内 mock gitExec + 持久化 storeMap）。
  it('fails closed after simulated process restart when backgroundCheckoutPending remains persisted', async () => {
    const previousGit = gitExecMock.getMockImplementation()!;
    let finishPending!: () => void;
    const pendingCheckout = new Promise<{ stdout: string; stderr: string }>((resolve) => {
      finishPending = () => resolve({ stdout: '', stderr: '' });
    });
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return pendingCheckout;
      return previousGit(args, ...rest);
    });

    const pendingSession = 'restart-while-pending';
    await expect(
      manager.createWorktree(
        { sessionId: pendingSession, baseRepo, name: 'restart-pending', sourceBranch: 'main' },
        { trackBackgroundCheckout: true },
      ),
    ).resolves.toMatchObject({ ok: true, meta: { backgroundCheckoutPending: true } });

    // Simulate process exit/crash before background checkout completes: in-memory maps are gone,
    // while persisted worktreeStore still has backgroundCheckoutPending: true.
    manager._resetInMemoryBackgroundCheckoutStateForTests();
    await expect(manager.ensureBackgroundCheckoutReady(pendingSession)).rejects.toThrow(/did not complete/i);
    finishPending();

    // Also cover failed checkout -> restart, and non-tracked (e.g. worktree:create IPC) failures.
    gitExecMock.mockImplementation((args: string[], ...rest: unknown[]) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) return checkout;
      return previousGit(args, ...rest);
    });
    let reachedPersist!: () => void;
    const persist = new Promise<void>((resolve) => { reachedPersist = resolve; });
    storeSetMock.mockImplementation(async (...args: unknown[]) => {
      reachedPersist();
      // The real store invokes this under its registry lock.
      await (args[2] as (() => Promise<void>) | undefined)?.();
    });
    let guardCalls = 0;
    let settled = false;
    const creating = manager.createWorktree({
      sessionId: 'locked-rejection', baseRepo, name: 'guarded', sourceBranch: 'main',
    }, {
      assertWriteAllowed: () => {
        guardCalls++;
        if (guardCalls === 3) throw new Error('profile held');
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
    // Independent module instances model separate process-local queues. The
    // profile lock and cancellation marker are real shared filesystem state.
    const creator = manager;
    vi.resetModules();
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
      args[0] === 'checkout' && args.includes(':(exclude).sivi') ? checkout : previousGit(args, ...rest));
    let marked!: () => void;
    const markReady = new Promise<void>((resolve) => { marked = resolve; });
    includeMock.mockImplementationOnce(async () => {
      // A peer on an older version may not participate in the new lock yet.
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

  // Multibox backend (worktree/multibox.ts). Rule: use `git multibox add` only when the repo
  // has .multibox.toml AND the command is installed; it must not carry --no-checkout (multibox
  // then silently degrades to a plain worktree without caches) and must not be followed by the
  // deferred checkout. Existing tests only cover the native path. Unit tier, Git faked.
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
          '-c', 'core.longpaths=true', 'multibox', 'add', '--json', '--no-track', '-b', 'cindy/mb', worktreePath, 'main',
        ]]);
        const addCall = gitExecMock.mock.calls.find(([args]) => isMultiboxAdd(args as string[]));
        const addEnv = (addCall?.[2] as { extraEnv?: Record<string, string> } | undefined)?.extraEnv;
        expect(addEnv).toBeDefined();
        const addCount = Number.parseInt(addEnv?.GIT_CONFIG_COUNT ?? '', 10);
        expect(addEnv?.[`GIT_CONFIG_KEY_${addCount - 1}`]).toBe('core.fsmonitor');
        expect(addEnv?.[`GIT_CONFIG_VALUE_${addCount - 1}`]).toBe('false');
        expect(calls.some(isWorktreeAdd)).toBe(false);
        // Multibox returns a complete tree: no staged or background checkout afterwards.
        expect(calls.some((args) => args[0] === 'checkout')).toBe(false);
        expect(includeMock).toHaveBeenCalledWith(baseRepo, worktreePath, { overwriteExisting: false });
      } else {
        expect(calls.some(isMultiboxAdd)).toBe(false);
        expect(calls.filter(isWorktreeAdd)[0]).toContain('--no-checkout');
        // Ordinary repositories (no config file) pay no extra Git process for the probe.
        if (!config) expect(calls.some((args) => args[0] === 'multibox')).toBe(false);
      }
    });

    // Choose by "enabled", not by "failed": a -b retry through plain git would hit the
    // branch multibox may already have created and hide the real error from the user.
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

    // Compensation after a later setup failure must keep the dirty check (no -f) and use
    // Multibox's atomic-detach removal (no --wait so background __purge stays throttled).
    // The carried engine caches came from the base checkout in this same create, so they
    // must not block it nor be compared byte by byte.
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

      // Untracked relative symlink is preserved verbatim (still relative, resolves inside worktree, not baseRepo).
      const copiedSymlinkPath = path.join(worktreePath, '.claude', 'skills', 'shared-skill');
      const copiedTarget = fs.readlinkSync(copiedSymlinkPath);
      expect(path.isAbsolute(copiedTarget)).toBe(false);
      expect(path.normalize(copiedTarget)).toBe(expectedSharedTarget);
      expect(fs.realpathSync(copiedSymlinkPath)).toBe(
        fs.realpathSync(path.join(worktreePath, '.agents', 'skills', 'shared-skill')),
      );
      // Tracked directory is NOT replaced by baseRepo's symlink.
      const trackedDirStat = fs.lstatSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill'));
      expect(trackedDirStat.isDirectory()).toBe(true);
      expect(trackedDirStat.isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(worktreePath, '.claude', 'skills', 'tracked-skill', 'SKILL.md'), 'utf8')).toBe(
        '# tracked\n',
      );
    });
  });

  // Regression: an abandoned remote precreated worktree whose staged background checkout is
  // still running previously self-blocked its own discard because its own `checkout:` lease
  // triggered live-session preservation and its partial checkout looked dirty to plain `git status`.
  // Unit tier, fake Git I/O.
  it('discardPrecreatedWorktreeByRecoveryKey aborts an in-flight staged checkout only when unclaimed and removes the incomplete worktree', async () => {
    checkoutLease.trackActivePaths = true;
    const { GitExecError } = await import('../worktree/gitExec');
    const previousGit = gitExecMock.getMockImplementation()!;
    let capturedSignal: AbortSignal | undefined;
    gitExecMock.mockImplementation((args: string[], cwd?: string, opts?: { signal?: AbortSignal }) => {
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
        capturedSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new GitExecError({ stderr: 'cancelled; process tree terminated', cleanupUnconfirmed: false } as unknown as ConstructorParameters<typeof GitExecError>[0]));
          }, { once: true });
        });
      }
      if (args[0] === 'status' && args[1] === '--porcelain') {
        // Real partial --no-checkout state appears dirty to plain `git status --porcelain`.
        return Promise.resolve({ stdout: 'D  README.md\n', stderr: '' });
      }
      if (args[0] === 'status' && args[1] === '--porcelain=v1') {
        // Temp HEAD index shows only working-tree-missing tracked files.
        return Promise.resolve({ stdout: ' D README.md\0', stderr: '' });
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.resolve({ stdout: 'abc123\n', stderr: '' });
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

    // If a session already claimed the worktree, discard must NOT abort its background checkout.
    await expect(
      manager.discardPrecreatedWorktreeByRecoveryKey('bg-session', recoveryKey, {
        canRemove: async () => false,
      }),
    ).resolves.toEqual({ status: 'preserved', reason: 'claimed' });
    expect(capturedSignal?.aborted).toBe(false);
    expect(checkoutLease.release).not.toHaveBeenCalled();

    // Unclaimed discard aborts the background checkout, releases its lease, and removes the directory.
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
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new GitExecError({ stderr: 'cancelled', cleanupUnconfirmed: false } as unknown as ConstructorParameters<typeof GitExecError>[0]));
          }, { once: true });
        });
      }
      if (args[0] === 'status' && args[1] === '--porcelain=v1') {
        statusCalls += 1;
        // First check (at live path) looks clean; after quarantine move, a concurrent write is present.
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
    expect(gitExecMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['worktree', 'remove', '--force']),
      baseRepo,
    );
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

    // Math.random is mocked to 0 -> first pick is 'pensive-lederberg'; collision avoidance must append -2.
    await expect(manager.resolveAvailableWorktreeName(baseRepo, 'pensive-lederberg')).resolves.toBe('pensive-lederberg-2');
    await expect(manager.suggestName(baseRepo)).resolves.toBe('pensive-lederberg-2');
  });

  // Mobile offline outbox retries worktree:create with the same (sessionId, recoveryKey)
  // when a previous remote reply was dropped on weak network. Replay must reuse the
  // existing worktree without spawning a second branch/checkout, fail closed on a
  // failed background checkout when awaitFullCheckout is set, and refuse mismatched keys
  // or cross-owner records. Unit tier, fake Git I/O.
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

    // Replay with the same (sessionId, recoveryKey, baseRepo, sourceBranch): reuses existing meta, zero new worktrees.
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

    // Different recoveryKey for the same sessionId is rejected without clobbering.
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

    // Different sourceBranch with same recoveryKey is also rejected without clobbering.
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

    // Cross-owner record must never be replayed across accounts.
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
      if (args[0] === 'checkout' && args.includes(':(exclude).sivi')) {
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
    // Failed replay must not destroy the existing store entry.
    expect(storeMap.has('idem-checkout')).toBe(true);
  });
});
