import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentOperationBudget, operationCheckpoint, SnapshotOperationDeadlineError } from '../utils/operationBudget';

import {
  GitSnapshotCoordinator,
  type GitSnapshotCoordinatorDeps,
} from '../git-snapshot/gitSnapshotCoordinator';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { SnapshotGitIsolationError } from '../git-snapshot/isolatedGitExec';
import { SnapshotCaptureBudgetExceededError } from '../git-snapshot/snapshotFileFilter';
import { GitExecError } from '../worktree/gitExec';
import type {
  CreateShadowSavepointInput,
  ShadowSavepointResult,
} from '../git-snapshot/gitSnapshotService';

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function savepointResult(
  commit: string | null,
  skippedPaths: string[] = [],
  fingerprintSeed = 1,
  ctimeSeed = fingerprintSeed,
): ShadowSavepointResult {
  return {
    commit,
    tree: 'tree1',
    includedFiles: [],
    skippedFiles: skippedPaths.map((path) => ({
      path,
      reason: 'sensitive-path' as const,
    })),
    skippedFingerprints: skippedPaths.map((path) => ({
      path,
      sizeBytes: 100 * fingerprintSeed,
      mtimeMs: 1_000 * fingerprintSeed,
      ctimeMs: 2_000 * ctimeSeed,
      ino: 10 * ctimeSeed,
    })),
  };
}

function makeDeps(overrides: Partial<GitSnapshotCoordinatorDeps> = {}): GitSnapshotCoordinatorDeps {
  return {
    readAutoSnapshotEnabled: () => true,
    detectRepoRoot: vi.fn().mockResolvedValue('/repo'),
    getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'claude-code' }),
    resolveAnchor: vi.fn().mockResolvedValue('msg-1'),
    createShadowSavepoint: vi.fn().mockResolvedValue(savepointResult('hash1')),
    createShadowMarker: vi.fn().mockResolvedValue('marker1'),
    logger,
    ...overrides,
  };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

// #7259, unit: Git failures degrade, but unrecorded dispatches cannot be made
// safe after restart. A stalled intent must reject within the same total budget.
describe('durable snapshot dispatch intent', () => {
  it('rejects a stalled intent and never starts Git after its late resolution', async () => {
    vi.useFakeTimers();
    const pending = deferred<{ attemptId: string; anchor: string }>();
    const deps = makeDeps({ snapshotTimeoutMs: 50, recordTurnAttempt: () => pending.promise });
    const coordinator = new GitSnapshotCoordinator(deps);
    const result = coordinator.onTurnStart('s1');
    // #10161 / unit: the stalled intent previously surfaced a generic snapshot
    // deadline. The display error must name the send failure and keep its retry type.
    const rejected = Promise.all([
      expect(result).rejects.toBeInstanceOf(SnapshotOperationDeadlineError),
      expect(result).rejects.toThrow(/^\[SNAPSHOT_DISPATCH_INTENT_TIMEOUT\]/),
    ]);
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(coordinator.hasPendingTurnStart('s1')).toBe(false);
    pending.resolve({ attemptId: 'late', anchor: 'm1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.getSessionContext).not.toHaveBeenCalled();
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
  });

  it('pins one durable identity to both boundaries without borrowing a later message', async () => {
    const deps = makeDeps({ recordTurnAttempt: vi.fn().mockResolvedValue({ attemptId: 'a1', anchor: 'original' }) });
    const coordinator = new GitSnapshotCoordinator(deps);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    const inputs = vi.mocked(deps.createShadowSavepoint).mock.calls.map((call) => call[1].meta);
    expect(inputs).toEqual([
      expect.objectContaining({ kind: 'turn-start', attemptId: 'a1', anchor: 'original' }),
      expect.objectContaining({ kind: 'after-edit', attemptId: 'a1', anchor: 'original' }),
    ]);
    expect(deps.recordTurnAttempt).toHaveBeenCalledOnce();
    expect(deps.resolveAnchor).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// #7259 / #6901: existing tests covered successful snapshots, not stalled
// dependencies or cancellation. Minimal inputs are one suspended stage/two
// queued turns. Unit tier, fake timers (no real deadline waits).
describe('automatic snapshot total budget', () => {
  it.each(['context', 'root', 'bootstrap', 'anchor', 'savepoint'] as const)(
    'bounds a stalled %s and fences late completion', async (stage) => {
      vi.useFakeTimers();
      const entered = deferred<void>();
      const release = deferred<void>();
      const deps = makeDeps({ snapshotTimeoutMs: 50 });
      const stall = async <T>(result: T) => { entered.resolve(); await release.promise; return result; };
      if (stage === 'context') deps.getSessionContext = vi.fn(() => stall({ workingDir: '/repo', agentKind: 'codex' as const }));
      if (stage === 'root') deps.detectRepoRoot = vi.fn(() => stall('/repo'));
      if (stage === 'bootstrap') {
        deps.detectRepoRoot = vi.fn().mockResolvedValue(null);
        deps.initializeProjectGit = vi.fn(() => stall({ repoRoot: '/repo' }));
      }
      if (stage === 'anchor') deps.resolveAnchor = vi.fn(() => stall('msg-1'));
      const published = vi.fn();
      if (stage === 'savepoint') deps.createShadowSavepoint = vi.fn(async () => {
        await stall(undefined);
        operationCheckpoint();
        published();
        return savepointResult('late');
      });
      const coordinator = new GitSnapshotCoordinator(deps);
      const start = coordinator.onTurnStart('s1');
      await entered.promise;
      await vi.advanceTimersByTimeAsync(50);
      await start;
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(published).not.toHaveBeenCalled();
      if (stage !== 'savepoint') expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
      coordinator.onSessionClosed('s1');
    },
  );

  it('counts metadata and repo queue waiting in the same budget, and skips expired jobs', async () => {
    vi.useFakeTimers();
    const release = deferred<void>();
    const blocker = enqueueGitRepoWrite('/budget-repo', () => release.promise);
    const deps = makeDeps({ snapshotTimeoutMs: 50, detectRepoRoot: vi.fn().mockResolvedValue('/budget-repo') });
    const coordinator = new GitSnapshotCoordinator(deps);
    const start = coordinator.onTurnStart('s1');
    await vi.advanceTimersByTimeAsync(30);
    // A different repository remains independent while the first one is stuck.
    const other = new GitSnapshotCoordinator(makeDeps());
    await other.onTurnStart('other');
    await vi.advanceTimersByTimeAsync(20);
    await start;
    release.resolve();
    await blocker;
    await enqueueGitRepoWrite('/budget-repo', async () => {});
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    coordinator.onSessionClosed('s1');
    other.onSessionClosed('other');
  });

  it('does not reset the budget after context resolution', async () => {
    vi.useFakeTimers();
    const context = deferred<{ workingDir: string; agentKind: 'codex' }>();
    const root = deferred<string>();
    const deps = makeDeps({ snapshotTimeoutMs: 50, getSessionContext: () => context.promise, detectRepoRoot: () => root.promise });
    const coordinator = new GitSnapshotCoordinator(deps);
    const start = coordinator.onTurnStart('s1');
    await vi.advanceTimersByTimeAsync(30);
    context.resolve({ workingDir: '/repo', agentKind: 'codex' });
    await vi.advanceTimersByTimeAsync(20);
    await start;
    root.resolve('/repo');
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    coordinator.onSessionClosed('s1');
  });

  it.each(['signal', 'close', 'abort'] as const)('cancels a waiting start through %s without late writes', async (kind) => {
    const entered = deferred<void>();
    const release = deferred<string | null>();
    const deps = makeDeps({ detectRepoRoot: async () => { entered.resolve(); return release.promise; } });
    const coordinator = new GitSnapshotCoordinator(deps);
    const controller = new AbortController();
    const start = coordinator.onTurnStart('s1', controller.signal);
    await entered.promise;
    if (kind === 'signal') controller.abort();
    else if (kind === 'close') coordinator.onSessionClosed('s1');
    else coordinator.onTurnAbort('s1');
    await start;
    release.resolve('/repo');
    await Promise.resolve();
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    coordinator.onSessionClosed('s1');
  });

  it('waits for child cleanup before releasing the repository write slot', async () => {
    vi.useFakeTimers();
    const entered = deferred<void>();
    const cleanup = deferred<void>();
    const deps = makeDeps({ snapshotTimeoutMs: 50, createShadowSavepoint: async () => {
      currentOperationBudget()!.track(cleanup.promise);
      entered.resolve();
      return new Promise<ShadowSavepointResult>(() => {});
    } });
    const coordinator = new GitSnapshotCoordinator(deps);
    let settled = false;
    const start = coordinator.onTurnStart('s1').then(() => { settled = true; });
    await entered.promise;
    const following = vi.fn(async () => {});
    const next = enqueueGitRepoWrite('/repo', following);
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    expect(following).not.toHaveBeenCalled();
    cleanup.resolve();
    await Promise.all([start, next]);
    expect(following).toHaveBeenCalledOnce();
    coordinator.onSessionClosed('s1');
  });

  it('bounds stalled after-edit savepoints and never publishes a late result', async () => {
    vi.useFakeTimers();
    const entered = deferred<void>();
    const release = deferred<void>();
    const published = vi.fn();
    const deps = makeDeps({ snapshotTimeoutMs: 50 });
    vi.mocked(deps.createShadowSavepoint).mockImplementation(async (_repo, input) => {
      if (typeof input.label === 'function') {
        entered.resolve();
        await release.promise;
        operationCheckpoint();
        published();
      }
      return savepointResult('baseline');
    });
    const coordinator = new GitSnapshotCoordinator(deps);
    await coordinator.onTurnStart('s1');
    const end = coordinator.onTurnEnd('s1');
    await entered.promise;
    await vi.advanceTimersByTimeAsync(50);
    await end;
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(published).not.toHaveBeenCalled();
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

describe('GitSnapshotCoordinator', () => {
  it('creates a turn-start baseline and an after-edit savepoint for a full turn', async () => {
    const deps = makeDeps();
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    expect(deps.createShadowSavepoint).toHaveBeenNthCalledWith(1, '/repo', {
      sessionId: 's1',
      captureBudget: expect.objectContaining({
        maxFiles: expect.any(Number), maxTotalBytes: expect.any(Number), timeoutMs: expect.any(Number),
      }),
      label: '本轮开始时的工作区基线',
      meta: { kind: 'turn-start', anchor: 'msg-1' },
    });
    const [repoPath, afterEditInput] = vi.mocked(deps.createShadowSavepoint).mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(repoPath).toBe('/repo');
    expect(afterEditInput.sessionId).toBe('s1');
    expect(afterEditInput.meta).toMatchObject({
      kind: 'after-edit',
      anchor: 'msg-1',
      baselineCommit: 'hash1',
    });
    expect(afterEditInput.skipIfTreeEquals).toBe('hash1');
    expect(afterEditInput.captureBudget).toEqual(vi.mocked(deps.createShadowSavepoint).mock.calls[0][1].captureBudget);
    expect(typeof afterEditInput.label).toBe('function');
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('unconditionally creates a turn-start baseline even without pending changes', async () => {
    // Shadow 链上的 turn-start 是每轮统一的恢复基线:clean 工作区也要建。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
    expect(deps.resolveAnchor).toHaveBeenCalledOnce();
    expect(deps.logger.info).toHaveBeenCalledWith(
      '[git-snapshot] turn-start baseline created',
      expect.objectContaining({ sessionId: 's1', repoRoot: '/repo', commit: 'hash1', anchor: 'msg-1' }),
    );
  });

  it('bootstraps an empty local project after Git safety is enabled', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({
        workingDir: '/new-project',
        agentKind: 'codex',
        workspaceKind: 'project',
        remoteHostId: null,
      }),
      detectRepoRoot: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue('/new-project'),
      initializeProjectGit: vi.fn().mockResolvedValue({
        status: 'initialized',
        repoRoot: '/new-project',
      }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');

    expect(deps.initializeProjectGit).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        workingDir: '/new-project',
        workspaceKind: 'project',
        remoteHostId: null,
      }),
      { autoSnapshotEnabled: true, autoInitProjectGit: true },
    );
    expect(deps.detectRepoRoot).toHaveBeenCalledOnce();
    expect(deps.createShadowSavepoint).toHaveBeenCalledWith(
      '/new-project',
      expect.objectContaining({
        sessionId: 's1',
        meta: expect.objectContaining({ kind: 'turn-start' }),
      }),
    );
    expect(coordinator.hasPendingTurnStart('s1')).toBe(true);
  });

  it('does not retroactively enable snapshots for a turn that started disabled', async () => {
    let enabled = false;
    const deps = makeDeps({
      readAutoSnapshotEnabled: vi.fn(() => enabled),
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    enabled = true;
    await coordinator.onTurnEnd('s1');

    expect(deps.readAutoSnapshotEnabled).toHaveBeenCalledOnce();
    expect(deps.detectRepoRoot).not.toHaveBeenCalled();
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('does not retroactively disable after-edit snapshots for a turn that started enabled', async () => {
    let enabled = true;
    const deps = makeDeps({
      readAutoSnapshotEnabled: vi.fn(() => enabled),
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    enabled = false;
    await coordinator.onTurnEnd('s1');

    expect(deps.readAutoSnapshotEnabled).toHaveBeenCalledOnce();
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    const [, input] = vi.mocked(deps.createShadowSavepoint).mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(input.sessionId).toBe('s1');
    expect(input.meta).toMatchObject({ kind: 'after-edit', anchor: 'msg-1', baselineCommit: 'hash1' });
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('appends a rewind gap marker when the Codex turn-start baseline fails', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockRejectedValueOnce(new Error('git conflict'))
        .mockResolvedValueOnce(savepointResult('hash-after')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    // turn-start 失败即缺基线:after-edit 不再尝试,只补 gap marker。
    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn-start baseline unavailable',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
    expect(deps.logger.debug).toHaveBeenCalledWith(
      '[git-snapshot] missing turn-start baseline, skip',
      { sessionId: 's1', repoRoot: '/repo' },
    );
  });

  it('treats a turn-start savepoint without a commit as a missing baseline', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn().mockResolvedValue(savepointResult(null)),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] turn-start baseline missing commit',
      { sessionId: 's1', repoRoot: '/repo' },
    );
    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn-start baseline unavailable',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  // #6901 unit: a budget failure followed by Stop never reaches onTurnEnd.
  // Existing baseline-failure coverage only exercised completed turns.
  it('fences an over-budget baseline before dispatch even when the turn is later aborted', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'pi' }),
      createShadowSavepoint: vi.fn().mockRejectedValueOnce(new SnapshotCaptureBudgetExceededError('file-count'))
        .mockResolvedValue(savepointResult('recovered')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);
    await coordinator.onTurnStart('s1');
    expect(deps.createShadowMarker).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.createShadowMarker).mock.calls[0][1].meta.kind).toBe('rewind-blocked');
    coordinator.onTurnAbort('s1');
    expect(coordinator.hasPendingTurnStart('s1')).toBe(false);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowMarker).toHaveBeenCalledOnce();
  });

  it('appends a rewind gap marker when the turn introduces newly filtered paths', async () => {
    // 本轮新出现的被过滤文件(如 Agent 写入 .env):其改动没进任何快照,
    // 覆盖本轮的回退必须降级,链上补 gap 标记。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1'))
        .mockResolvedValueOnce(savepointResult('hash2', ['.env'])),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn changes were partially filtered',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('appends a rewind gap marker when a baseline-filtered path leaves the filter set', async () => {
    // turn-start 时被过滤的文件(如 11MB untracked)本轮被缩小到可纳入快照:
    // 基线树里没有它的原始内容,回退会删掉/覆盖它且无法恢复 → 必须打 gap。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1', ['big.bin']))
        .mockResolvedValueOnce(savepointResult('hash2')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn changes were partially filtered',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('does not append a gap marker for filtered paths that predate the turn unchanged', async () => {
    // session 全程躺着一个大文件/敏感文件(两端都 skip 且 lstat 指纹一致):
    // 不是本轮改动,不打 gap,否则常驻 dirty 的过滤文件会永久禁用文件回退。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1', ['big.bin']))
        .mockResolvedValueOnce(savepointResult('hash2', ['big.bin'])),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('appends a rewind gap marker when a persistently filtered file changes fingerprint', async () => {
    // 两端都被过滤但 lstat 指纹变化(如超限文件被 Agent 重写后仍超限):
    // 该轮改动没有任何快照可恢复,必须打 gap。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1', ['big.bin'], 1))
        .mockResolvedValueOnce(savepointResult('hash2', ['big.bin'], 2)),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn changes were partially filtered',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('skips the filtered-paths gap marker for agents that do not consume the chain', async () => {
    const deps = makeDeps({
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1'))
        .mockResolvedValueOnce(savepointResult('hash2', ['.env'])),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('appends a rewind gap marker when a persistent filter entry changes only ctime/inode', async () => {
    // 等长且保留 mtime 的改写(或 replace-by-rename):size/mtime 全同,
    // 只有 ctime/inode 变——必须同样打 gap。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1', ['big.bin'], 1, 1))
        .mockResolvedValueOnce(savepointResult('hash2', ['big.bin'], 1, 2)),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn changes were partially filtered',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('degrades overlapping turns of different sessions on the same repo to gaps', async () => {
    // 同一仓库上两个 session 并发跑 turn:全工作区树无法归属改动,
    // 双方的 after-edit 都必须降级为 gap 标记。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s2');
    await coordinator.onTurnEnd('s1');

    // 只有两次 turn-start,零 after-edit。
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    expect(deps.createShadowMarker).toHaveBeenCalledTimes(2);
    for (const sid of ['s1', 's2']) {
      expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
        sessionId: sid,
        label: 'File rewind gap: concurrent session activity in the same repository',
        meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
        deadlineAtMs: expect.any(Number),
      });
    }
  });

  it('keeps sequential turns of different sessions on the same repo unaffected', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s2');

    // 两轮各自 turn-start + after-edit,无 gap。
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('unregisters in-flight turn records when the session is closed mid-turn', async () => {
    // s1 开了 turn 却在 done/error 前被关闭(运行中切 Agent / 宿主回收):
    // onSessionClosed 必须注销同仓并发记账,否则悬空 record 会让 s2 之后的
    // 每一轮都被误判为并发、永久降级为 gap。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    coordinator.onSessionClosed('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s2');

    // s1 turn-start + s2 turn-start + s2 after-edit,零 gap 标记。
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(3);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('does not treat concurrent turns on different repos as overlapping', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockImplementation(async (sessionId: string) => ({
        workingDir: sessionId === 's1' ? '/repo-a' : '/repo-b',
        agentKind: 'codex',
      })),
      detectRepoRoot: vi.fn().mockImplementation(async (dir: string) => dir),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s1');
    await coordinator.onTurnEnd('s2');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('appends a rewind gap marker when the after-edit savepoint itself fails', async () => {
    // turn-start 成功、after-edit 失败:该轮增量没有记录,后续轮次的回退会用
    // 更晚的 baseline 做部分恢复——必须像缺基线一样在链上截断。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1'))
        .mockRejectedValueOnce(new Error('index locked')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: after-edit savepoint failed',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] after-edit savepoint failed',
      expect.objectContaining({ sessionId: 's1', repoRoot: '/repo', error: 'index locked' }),
    );
  });

  it('skips the after-edit failure gap marker for agents that do not consume the chain', async () => {
    const deps = makeDeps({
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1'))
        .mockRejectedValueOnce(new Error('index locked')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('marks Codex turns as rewind-blocked when the turn-start baseline is missing', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });

    await new GitSnapshotCoordinator(deps).onTurnEnd('s1');

    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn-start baseline unavailable',
      meta: { kind: 'rewind-blocked' },
      deadlineAtMs: expect.any(Number),
    });
    expect(deps.resolveAnchor).not.toHaveBeenCalled();
    expect(deps.logger.debug).toHaveBeenCalledWith(
      '[git-snapshot] missing turn-start baseline, skip',
      { sessionId: 's1', repoRoot: '/repo' },
    );
    expect(deps.logger.info).toHaveBeenCalledWith(
      '[git-snapshot] rewind gap marker created',
      expect.objectContaining({ sessionId: 's1', repoRoot: '/repo', commit: 'marker1' }),
    );
  });

  it('marks pi turns as rewind-blocked when the turn-start baseline is missing', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'pi' }),
    });

    await new GitSnapshotCoordinator(deps).onTurnEnd('s1');

    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: turn-start baseline unavailable',
      meta: { kind: 'rewind-blocked' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('marks Claude Code turns as rewind-blocked when its agent runs on another computer', async () => {
    // 那台没有本机的文件检查点，文件回退走保存点链，缺口必须像 Codex / Pi 一样记下。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'claude-code', savepointRewind: true }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash1'))
        .mockRejectedValueOnce(new Error('index locked')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowMarker).toHaveBeenCalledWith('/repo', {
      sessionId: 's1',
      label: 'File rewind gap: after-edit savepoint failed',
      meta: { kind: 'rewind-blocked', anchor: 'msg-1' },
      deadlineAtMs: expect.any(Number),
    });
  });

  it('skips the rewind gap marker for agents that do not consume the savepoint chain', async () => {
    // 默认 agentKind 为 claude-code:缺基线只打 debug 日志,不建 marker,
    // 也不提前解析可选 metadata。
    const deps = makeDeps();

    await new GitSnapshotCoordinator(deps).onTurnEnd('s1');

    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
    expect(deps.resolveAnchor).not.toHaveBeenCalled();
    expect(deps.logger.debug).toHaveBeenCalledWith(
      '[git-snapshot] missing turn-start baseline, skip',
      { sessionId: 's1', repoRoot: '/repo' },
    );
  });

  it('waits for an in-flight turn-start baseline before turn-end snapshotting', async () => {
    let releaseContext: (() => void) | undefined;
    const deps = makeDeps({
      getSessionContext: vi.fn()
        .mockImplementationOnce(() =>
          new Promise((resolve) => {
            releaseContext = () => resolve({ workingDir: '/repo', agentKind: 'codex' });
          }),
        )
        .mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    const turnStart = coordinator.onTurnStart('s1');
    await waitFor(() => Boolean(releaseContext));
    const turnEnd = coordinator.onTurnEnd('s1');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    releaseContext?.();
    await Promise.all([turnStart, turnEnd]);

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    const [, afterEditInput] = vi.mocked(deps.createShadowSavepoint).mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(afterEditInput.meta.kind).toBe('after-edit');
    expect(afterEditInput.meta.baselineCommit).toBe('hash1');
  });

  it('keeps overlapping turn-start baselines isolated by turn order', async () => {
    let releaseFirstBaseline: (() => void) | undefined;
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockImplementationOnce(() =>
          new Promise<ShadowSavepointResult>((resolve) => {
            releaseFirstBaseline = () => resolve(savepointResult('hash-t1'));
          }),
        )
        .mockResolvedValueOnce(savepointResult('hash-a1'))
        .mockResolvedValueOnce(savepointResult('hash-t2'))
        .mockResolvedValue(savepointResult('hash-a2')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    const turnStart1 = coordinator.onTurnStart('s1');
    await waitFor(() => Boolean(releaseFirstBaseline));
    const turnEnd1 = coordinator.onTurnEnd('s1');
    const turnStart2 = coordinator.onTurnStart('s1');

    await new Promise((resolve) => setTimeout(resolve, 20));
    // 第一轮 turn-start 尚未完成:同 repo 写队列挡住后续所有保存点写入。
    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
    expect(deps.createShadowMarker).not.toHaveBeenCalled();

    releaseFirstBaseline?.();
    await Promise.all([turnStart1, turnStart2, turnEnd1]);

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(3);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();

    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
    const calls = vi.mocked(deps.createShadowSavepoint).mock.calls as unknown as [
      string,
      CreateShadowSavepointInput,
    ][];
    // 两个 after-edit 各自绑定所属轮次的 turn-start 基线。
    expect(calls[1][1].meta).toMatchObject({ kind: 'after-edit', baselineCommit: 'hash-t1' });
    expect(calls[1][1].skipIfTreeEquals).toBe('hash-t1');
    expect(calls[3][1].meta).toMatchObject({ kind: 'after-edit', baselineCommit: 'hash-t2' });
    expect(calls[3][1].skipIfTreeEquals).toBe('hash-t2');
  });

  it('consumes an aborted turn baseline before the next successful turn', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash-t1'))
        .mockResolvedValueOnce(savepointResult('hash-t2'))
        .mockResolvedValue(savepointResult('hash-a')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    coordinator.onTurnAbort('s1');
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(3);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
    const [, afterEditInput] = vi.mocked(deps.createShadowSavepoint).mock.calls[2] as [
      string,
      CreateShadowSavepointInput,
    ];
    // 被中止轮次的基线已消费:after-edit 绑定第二轮的 turn-start。
    expect(afterEditInput.meta).toMatchObject({ kind: 'after-edit', baselineCommit: 'hash-t2' });
  });

  it('uses the turn-start anchor and deterministic label for the matching after-edit savepoint', async () => {
    let label = '';
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      resolveAnchor: vi.fn().mockResolvedValueOnce('msg-1').mockResolvedValueOnce('msg-2'),
      createShadowSavepoint: vi.fn().mockImplementation(
        async (_repo: string, input: CreateShadowSavepointInput) => {
          if (typeof input.label === 'function') {
            label = await input.label({ diffStat: ' a.ts | 1 +', diffText: '+x' });
          }
          return savepointResult('hash');
        },
      ),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.resolveAnchor).toHaveBeenCalledOnce();
    const [, afterEditInput] = vi.mocked(deps.createShadowSavepoint).mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(afterEditInput.sessionId).toBe('s1');
    expect(afterEditInput.meta).toMatchObject({ kind: 'after-edit', anchor: 'msg-1' });
    expect(label).toBe('改动 a.ts');
  });

  it('only logs a debug skip when the worktree is unchanged since turn start', async () => {
    const deps = makeDeps({
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash-t1'))
        .mockResolvedValueOnce(savepointResult(null)),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    const [, afterEditInput] = vi.mocked(deps.createShadowSavepoint).mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(afterEditInput.skipIfTreeEquals).toBe('hash-t1');
    expect(deps.logger.debug).toHaveBeenCalledWith(
      '[git-snapshot] worktree unchanged since turn start, skip',
      { sessionId: 's1', repoRoot: '/repo' },
    );
    expect(deps.logger.info).not.toHaveBeenCalledWith(
      '[git-snapshot] after-edit savepoint created',
      expect.anything(),
    );
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('treats non-git dirs as best-effort no-op and does not cache null roots', async () => {
    const deps = makeDeps({
      detectRepoRoot: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('/repo'),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await expect(coordinator.onTurnStart('s1')).resolves.toBeUndefined();
    await expect(coordinator.onTurnStart('s1')).resolves.toBeUndefined();

    expect(deps.detectRepoRoot).toHaveBeenCalledTimes(2);
    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
  });

  it('swallows savepoint failures and logs a warning', async () => {
    const deps = makeDeps({
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash-t1'))
        .mockRejectedValueOnce(new Error('git lock')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await expect(coordinator.onTurnEnd('s1')).resolves.toBeUndefined();

    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] after-edit savepoint failed',
      expect.objectContaining({ sessionId: 's1', error: 'git lock' }),
    );
  });

  it('swallows gap marker failures without breaking the turn', async () => {
    // after-edit 失败 → 补 gap marker,marker 也失败 → 由外层 onTurnEnd 吞掉。
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash-t1'))
        .mockRejectedValueOnce(new Error('git lock')),
      createShadowMarker: vi.fn().mockRejectedValue(new Error('marker failed')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await expect(coordinator.onTurnEnd('s1')).resolves.toBeUndefined();

    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnEnd failed (swallowed)',
      expect.objectContaining({ sessionId: 's1', error: 'marker failed' }),
    );
  });

  it('serializes concurrent savepoints for the same repo', async () => {
    let active = 0;
    let maxActive = 0;
    const deps = makeDeps({
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return savepointResult('hash');
      }),
    });

    const coordinator = new GitSnapshotCoordinator(deps);
    await Promise.all([
      coordinator.onTurnStart('s1'),
      coordinator.onTurnStart('s2'),
      coordinator.onTurnStart('s3'),
    ]);

    expect(maxActive).toBe(1);
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(3);
  });

  it('shares the repo write queue with external git write tasks', async () => {
    let release: (() => void) | undefined;
    const blocker = enqueueGitRepoWrite('/repo', () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await waitFor(() => Boolean(release));

    const deps = makeDeps();
    const turnStart = new GitSnapshotCoordinator(deps).onTurnStart('s1');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    release?.();
    await Promise.all([blocker, turnStart]);
    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
  });

  it('passes a synchronous deterministic label factory into createShadowSavepoint', async () => {
    let label: string | Promise<string> = '';
    const deps = makeDeps({
      createShadowSavepoint: vi
        .fn()
        .mockImplementation(async (_repo: string, input: CreateShadowSavepointInput) => {
          if (typeof input.label !== 'function') {
            return savepointResult('hash-t1');
          }
          label = input.label({
            diffStat: ' src/a.ts | 1 +\n src/b.ts | 2 +-\n 2 files changed',
            diffText: '+x',
          });
          return savepointResult('hash-after');
        }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(label).toBe('改动 2 个文件: a.ts, b.ts');
  });

  it('clears positive repo root cache on session close', async () => {
    const deps = makeDeps();
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnEnd('s1');
    await coordinator.onTurnEnd('s1');
    coordinator.onSessionClosed('s1');
    await coordinator.onTurnEnd('s1');

    expect(deps.detectRepoRoot).toHaveBeenCalledTimes(2);
    expect(deps.getSessionContext).toHaveBeenCalledTimes(2);
  });
});

describe('per-repo snapshot timeout backoff', () => {
  function timeoutGitError(): GitExecError {
    return new GitExecError({
      args: ['status', '--porcelain=v1', '-z'],
      exitCode: null,
      stderr: '',
      stdout: '',
      timedOut: true,
    });
  }

  it.each([
    ['GitExecError(timedOut)', () => timeoutGitError()],
    ['SnapshotCaptureBudgetExceededError(deadline)', () => new SnapshotCaptureBudgetExceededError('deadline')],
    ['SnapshotOperationDeadlineError', () => new SnapshotOperationDeadlineError()],
  ] as const)(
    'backs off the timed-out repo on %s while preserving rewind-blocked markers and isolating other repos',
    async (_label, makeError) => {
      vi.useFakeTimers();
      const deps = makeDeps({
        getSessionContext: vi.fn().mockImplementation(async (sid: string) => ({
          workingDir: sid === 'other' ? '/other-repo' : '/huge-repo',
          agentKind: 'codex',
        })),
        detectRepoRoot: vi.fn().mockImplementation(async (dir: string) => dir),
        createShadowSavepoint: vi.fn().mockImplementation(async (repo: string) => {
          if (repo === '/huge-repo') throw makeError();
          return savepointResult('other-ok');
        }),
      });
      const coordinator = new GitSnapshotCoordinator(deps);

      // Turn 1 on /huge-repo times out → triggers 60s backoff.
      await coordinator.onTurnStart('s1');
      await coordinator.onTurnEnd('s1');
      expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

      // Turn 2 on /huge-repo 10s later skips createShadowSavepoint completely,
      // yet still writes a rewind-blocked marker for codex.
      await vi.advanceTimersByTimeAsync(10_000);
      vi.mocked(deps.createShadowMarker).mockClear();
      await coordinator.onTurnStart('s1');
      await coordinator.onTurnEnd('s1');
      expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);
      expect(deps.createShadowMarker).toHaveBeenCalledOnce();
      expect(vi.mocked(deps.createShadowMarker).mock.calls[0][1].meta.kind).toBe('rewind-blocked');

      // A different repo is completely unaffected by /huge-repo's backoff.
      await coordinator.onTurnStart('other');
      await coordinator.onTurnEnd('other');
      expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(3);
    },
  );

  it('does not trigger timeout backoff for non-timeout failures', async () => {
    vi.useFakeTimers();
    const deps = makeDeps({
      createShadowSavepoint: vi.fn()
        .mockRejectedValueOnce(new SnapshotCaptureBudgetExceededError('file-count'))
        .mockRejectedValueOnce(new GitExecError({ args: ['status'], exitCode: 128, stderr: 'bad', stdout: '', timedOut: false }))
        .mockResolvedValue(savepointResult('ok')),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    // Every turn attempted createShadowSavepoint immediately (turn 3 succeeded for both start + after-edit).
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
  });

  it('escalates backoff exponentially up to 10 minutes and resets after a successful savepoint', async () => {
    vi.useFakeTimers();
    let shouldTimeout = true;
    const deps = makeDeps({
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        if (shouldTimeout) throw timeoutGitError();
        return savepointResult('recovered');
      }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    // Timeout #1 → 1 min backoff.
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

    // 59s later → still backed off.
    await vi.advanceTimersByTimeAsync(59_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

    // +1s (60s total) → probe runs and times out (#2) → 2 min backoff.
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);

    // 119s later → still backed off.
    await vi.advanceTimersByTimeAsync(119_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);

    // +1s → probe #3 times out (4 min), #4 times out (8 min), #5 times out (10 min cap).
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(5);

    // Still backed off at 9m59s, probes right at 10m cap and succeeds → resets backoff.
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(5);

    shouldTimeout = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(7);

    // Next timeout starts fresh at 1 min (not 10 min).
    shouldTimeout = true;
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(8);

    await vi.advanceTimersByTimeAsync(60_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(9);
  });

  it('enters repo backoff when an after-edit savepoint times out', async () => {
    vi.useFakeTimers();
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn()
        .mockResolvedValueOnce(savepointResult('hash-t1'))
        .mockRejectedValueOnce(timeoutGitError()),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);

    // Next turn immediately skips turn-start savepoint during backoff.
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);
    expect(deps.createShadowMarker).toHaveBeenCalledTimes(2);
  });

  it('forwards the active OperationBudget deadlineAtMs into createShadowMarker', async () => {
    let observedBudgetDeadline: number | undefined;
    let observedInputDeadline: number | undefined;
    const deps = makeDeps({
      snapshotTimeoutMs: 4_321,
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn().mockRejectedValueOnce(timeoutGitError()),
      createShadowMarker: vi.fn().mockImplementation(async (_repo, input) => {
        observedBudgetDeadline = currentOperationBudget()?.deadlineAtMs;
        observedInputDeadline = input.deadlineAtMs;
        return 'marker-deadline';
      }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');

    expect(observedBudgetDeadline).toEqual(expect.any(Number));
    expect(observedInputDeadline).toBe(observedBudgetDeadline);
  });

  it('enters repo backoff when config enumeration times out inside SnapshotGitIsolationError', async () => {
    vi.useFakeTimers();
    const isolationTimeout = new SnapshotGitIsolationError(
      'snapshot git isolation could not read repository config; aborting automatic snapshot',
      { cause: timeoutGitError() },
    );
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
      createShadowSavepoint: vi.fn().mockRejectedValueOnce(isolationTimeout),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);
    expect(deps.createShadowMarker).toHaveBeenCalledTimes(2);
  });
});
