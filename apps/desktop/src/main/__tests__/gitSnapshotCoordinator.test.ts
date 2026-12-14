import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentOperationBudget, operationCheckpoint, SnapshotOperationDeadlineError } from '../utils/operationBudget';

import {
  GitSnapshotCoordinator,
  type GitSnapshotCoordinatorDeps,
} from '../git-snapshot/gitSnapshotCoordinator';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { SnapshotGitIsolationError } from '../git-snapshot/isolatedGitExec';
import { SnapshotCaptureBudgetExceededError } from '../git-snapshot/snapshotFileFilter';
import { gitExec, GitExecError } from '../worktree/gitExec';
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

describe('durable snapshot dispatch intent', () => {
  it('rejects a stalled intent and never starts Git after its late resolution', async () => {
    vi.useFakeTimers();
    const pending = deferred<{ attemptId: string; anchor: string }>();
    const deps = makeDeps({ snapshotTimeoutMs: 50, recordTurnAttempt: () => pending.promise });
    const coordinator = new GitSnapshotCoordinator(deps);
    const result = coordinator.onTurnStart('s1');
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

  it('gives dispatch intent its own budget separate from turn-start snapshot capture', async () => {
    vi.useFakeTimers();
    const pendingIntent = deferred<{ attemptId: string; anchor: string }>();
    const snapshotStarted = deferred<void>();
    const pendingSnapshot = deferred<ShadowSavepointResult>();
    const deps = makeDeps({
      dispatchIntentTimeoutMs: 120,
      snapshotTimeoutMs: 50,
      recordTurnAttempt: () => pendingIntent.promise,
      createShadowSavepoint: vi.fn(() => {
        snapshotStarted.resolve();
        return pendingSnapshot.promise;
      }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);
    const start = coordinator.onTurnStart('s1');
    await vi.advanceTimersByTimeAsync(80);
    pendingIntent.resolve({ attemptId: 'a1', anchor: 'm1' });
    await snapshotStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    pendingSnapshot.resolve(savepointResult('commit-1'));
    await start;
    expect(deps.createShadowSavepoint).toHaveBeenCalledOnce();
  });

  it('logs stage diagnostics when dispatch intent times out', async () => {
    vi.useFakeTimers();
    const pending = deferred<{ attemptId: string; anchor: string }>();
    const deps = makeDeps({
      dispatchIntentTimeoutMs: 50,
      recordTurnAttempt: (_sessionId, _options, trace) => {
        if (trace) {
          trace.anchorSource = 'caller';
          trace.stage = 'attempt-write';
        }
        return pending.promise;
      },
    });
    const coordinator = new GitSnapshotCoordinator(deps);
    const result = coordinator.onTurnStart('s1', undefined, { anchor: 'm1' });
    const rejected = expect(result).rejects.toThrow(/^\[SNAPSHOT_DISPATCH_INTENT_TIMEOUT\]/);
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] dispatch intent unavailable; send not authorized',
      expect.objectContaining({
        sessionId: 's1',
        stage: 'attempt-write',
        anchorSource: 'caller',
        timeoutMs: 50,
      }),
    );
  });

  it('skips dispatch intent and snapshot capture when shouldSkipDispatchIntent is true', async () => {
    const recordTurnAttempt = vi.fn();
    const deps = makeDeps({
      shouldSkipDispatchIntent: () => true,
      recordTurnAttempt,
    });
    const coordinator = new GitSnapshotCoordinator(deps);
    await coordinator.onTurnStart('s1', undefined, { anchor: 'm1' });
    expect(recordTurnAttempt).not.toHaveBeenCalled();
    expect(deps.getSessionContext).not.toHaveBeenCalled();
    expect(deps.createShadowSavepoint).not.toHaveBeenCalled();
    expect(coordinator.hasPendingTurnStart('s1')).toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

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
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s2');
    await coordinator.onTurnEnd('s1');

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

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
    expect(deps.createShadowMarker).not.toHaveBeenCalled();
  });

  it('unregisters in-flight turn records when the session is closed mid-turn', async () => {
    const deps = makeDeps({
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/repo', agentKind: 'codex' }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    coordinator.onSessionClosed('s1');
    await coordinator.onTurnStart('s2');
    await coordinator.onTurnEnd('s2');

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

      await coordinator.onTurnStart('s1');
      await coordinator.onTurnEnd('s1');
      expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_000);
      vi.mocked(deps.createShadowMarker).mockClear();
      await coordinator.onTurnStart('s1');
      await coordinator.onTurnEnd('s1');
      expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);
      expect(deps.createShadowMarker).toHaveBeenCalledOnce();
      expect(vi.mocked(deps.createShadowMarker).mock.calls[0][1].meta.kind).toBe('rewind-blocked');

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

    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(4);
  });

  it('escalates backoff exponentially up to 15 minutes and resets after a successful savepoint', async () => {
    vi.useFakeTimers();
    let shouldTimeout = true;
    const deps = makeDeps({
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        if (shouldTimeout) throw timeoutGitError();
        return savepointResult('recovered');
      }),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(119_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(2);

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

    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(5);

    shouldTimeout = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');
    expect(deps.createShadowSavepoint).toHaveBeenCalledTimes(7);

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

  it('logs sanitized queue-wait and per-stage timing diagnostics on timeout and slow snapshots', async () => {
    vi.useFakeTimers();
    const release = deferred<void>();
    const blocker = enqueueGitRepoWrite('/diag-repo', () => release.promise);
    const deps = makeDeps({
      snapshotTimeoutMs: 50,
      detectRepoRoot: vi.fn().mockResolvedValue('/diag-repo'),
    });
    const coordinator = new GitSnapshotCoordinator(deps);

    const start = coordinator.onTurnStart('s-queue-timeout');
    await vi.advanceTimersByTimeAsync(50);
    await start;
    release.resolve();
    await blocker;

    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-queue-timeout',
        phase: 'turn-start',
        stage: 'queue-wait',
        queuedBehindActive: true,
        queueWaitMs: expect.any(Number),
        elapsedMs: expect.any(Number),
      }),
    );

    expect(
      JSON.stringify(
        vi.mocked(deps.logger.warn).mock.calls.filter(([msg]) => msg === '[git-snapshot] onTurnStart failed (swallowed)'),
      ),
    ).not.toContain('/diag-repo');

    const slowDeps = makeDeps({
      snapshotTimeoutMs: 5_000,
      slowSnapshotThresholdMs: 40,
      detectRepoRoot: vi.fn().mockResolvedValue('/slow-repo'),
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        currentOperationBudget()?.recordGitCommand('status', 15, 'ok');
        currentOperationBudget()?.recordGitCommand('write-tree', 45, 'ok');
        await new Promise((resolve) => setTimeout(resolve, 60));
        return savepointResult('slow-hash');
      }),
    });
    const slowCoordinator = new GitSnapshotCoordinator(slowDeps);
    const slowStart = slowCoordinator.onTurnStart('s-slow');
    await vi.advanceTimersByTimeAsync(60);
    await slowStart;

    expect(slowDeps.logger.info).toHaveBeenCalledWith(
      '[git-snapshot] slow snapshot diagnostic',
      expect.objectContaining({
        sessionId: 's-slow',
        phase: 'turn-start',
        stage: 'completed',
        queueWaitMs: expect.any(Number),
        savepointMs: expect.any(Number),
        elapsedMs: expect.any(Number),
        gitCommandCount: 2,
        gitTotalMs: 60,
        lastGitCommand: 'write-tree',
        gitSubcommands: {
          status: { count: 1, totalMs: 15 },
          'write-tree': { count: 1, totalMs: 45 },
        },
      }),
    );
    expect(
      JSON.stringify(
        vi.mocked(slowDeps.logger.info).mock.calls.filter(([msg]) => msg === '[git-snapshot] slow snapshot diagnostic'),
      ),
    ).not.toContain('/slow-repo');

    const savepointTimeoutDeps = makeDeps({
      snapshotTimeoutMs: 50,
      detectRepoRoot: vi.fn().mockResolvedValue('/savepoint-timeout-repo'),
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        currentOperationBudget()?.recordGitCommand('add', 45, 'timed-out');
        await new Promise(() => {});
        return savepointResult('never');
      }),
    });
    const savepointTimeoutCoordinator = new GitSnapshotCoordinator(savepointTimeoutDeps);
    const savepointTimeoutStart = savepointTimeoutCoordinator.onTurnStart('s-savepoint-timeout');
    await vi.advanceTimersByTimeAsync(50);
    await savepointTimeoutStart;

    expect(savepointTimeoutDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] snapshot timed out; entering repo timeout backoff',
      expect.objectContaining({
        sessionId: 's-savepoint-timeout',
        phase: 'turn-start',
        stage: 'savepoint',
        queuedBehindActive: false,
        queueWaitMs: 0,
        lastGitCommand: 'add',
        lastGitOutcome: 'timed-out',
      }),
    );
    expect(savepointTimeoutDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-savepoint-timeout',
        phase: 'turn-start',
        stage: 'savepoint',
        queuedBehindActive: false,
        queueWaitMs: 0,
        savepointMs: expect.any(Number),
        lastGitCommand: 'add',
      }),
    );

    const codexTimeoutDeps = makeDeps({
      snapshotTimeoutMs: 50,
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/codex-timeout-repo', agentKind: 'codex' }),
      detectRepoRoot: vi.fn().mockResolvedValue('/codex-timeout-repo'),
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        currentOperationBudget()?.recordGitCommand('mktree', 45, 'timed-out');
        await new Promise(() => {});
        return savepointResult('never');
      }),
    });
    const codexTimeoutCoordinator = new GitSnapshotCoordinator(codexTimeoutDeps);
    const codexTimeoutStart = codexTimeoutCoordinator.onTurnStart('s-codex-timeout');
    await vi.advanceTimersByTimeAsync(50);
    await codexTimeoutStart;

    expect(codexTimeoutDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] snapshot timed out; entering repo timeout backoff',
      expect.objectContaining({
        sessionId: 's-codex-timeout',
        phase: 'turn-start',
        stage: 'savepoint',
        lastGitCommand: 'mktree',
      }),
    );
    expect(codexTimeoutDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-codex-timeout',
        phase: 'turn-start',
        stage: 'savepoint',
        savepointMs: expect.any(Number),
        lastGitCommand: 'mktree',
      }),
    );

    const codexErrorDeps = makeDeps({
      snapshotTimeoutMs: 5_000,
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/codex-err-repo', agentKind: 'codex' }),
      detectRepoRoot: vi.fn().mockResolvedValue('/codex-err-repo'),
      createShadowSavepoint: vi.fn().mockRejectedValue(new Error('savepoint boom')),
      createShadowMarker: vi.fn().mockResolvedValue('marker-hash'),
    });
    const codexErrorCoordinator = new GitSnapshotCoordinator(codexErrorDeps);
    await codexErrorCoordinator.onTurnStart('s-codex-error');

    expect(codexErrorDeps.createShadowMarker).toHaveBeenCalledOnce();
    expect(codexErrorDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-codex-error',
        phase: 'turn-start',
        stage: 'savepoint',
        savepointMs: expect.any(Number),
        markerMs: expect.any(Number),
        error: 'savepoint boom',
      }),
    );

    const codexMarkerFailDeps = makeDeps({
      snapshotTimeoutMs: 5_000,
      getSessionContext: vi.fn().mockResolvedValue({ workingDir: '/codex-marker-repo', agentKind: 'codex' }),
      detectRepoRoot: vi.fn().mockResolvedValue('/codex-marker-repo'),
      createShadowSavepoint: vi.fn().mockResolvedValue({ commit: null, skippedFingerprints: [] }),
      createShadowMarker: vi.fn().mockRejectedValue(new Error('marker boom')),
    });
    const codexMarkerFailCoordinator = new GitSnapshotCoordinator(codexMarkerFailDeps);
    await codexMarkerFailCoordinator.onTurnStart('s-codex-marker-fail');

    expect(codexMarkerFailDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-codex-marker-fail',
        phase: 'turn-start',
        stage: 'rewind-marker',
        markerMs: expect.any(Number),
        error: 'marker boom',
      }),
    );
  });

  it('forwards runMs, drainMs, and drain failure stage into snapshot diagnostics', async () => {
    vi.useFakeTimers();
    const slowDrainDeps = makeDeps({
      snapshotTimeoutMs: 5_000,
      slowSnapshotThresholdMs: 40,
      detectRepoRoot: vi.fn().mockResolvedValue('/slow-drain-repo'),
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        const budget = currentOperationBudget();
        budget?.track(new Promise((resolve) => setTimeout(resolve, 60)));
        await new Promise((resolve) => setTimeout(resolve, 20));
        return savepointResult('slow-drain-hash');
      }),
    });
    const slowDrainCoordinator = new GitSnapshotCoordinator(slowDrainDeps);
    const slowDrainStart = slowDrainCoordinator.onTurnStart('s-slow-drain');
    await vi.advanceTimersByTimeAsync(100);
    await slowDrainStart;

    expect(slowDrainDeps.logger.info).toHaveBeenCalledWith(
      '[git-snapshot] slow snapshot diagnostic',
      expect.objectContaining({
        sessionId: 's-slow-drain',
        phase: 'turn-start',
        stage: 'completed',
        runMs: expect.any(Number),
        drainMs: expect.any(Number),
      }),
    );

    const drainTimeoutDeps = makeDeps({
      snapshotTimeoutMs: 50,
      detectRepoRoot: vi.fn().mockResolvedValue('/drain-timeout-repo'),
      createShadowSavepoint: vi.fn().mockImplementation(async () => {
        const budget = currentOperationBudget();
        const pendingDrain = deferred<void>();
        budget?.track(pendingDrain.promise);
        setTimeout(() => pendingDrain.resolve(), 200);
        return savepointResult('before-drain-timeout');
      }),
    });
    const drainTimeoutCoordinator = new GitSnapshotCoordinator(drainTimeoutDeps);
    const drainTimeoutStart = drainTimeoutCoordinator.onTurnStart('s-drain-timeout');
    await vi.advanceTimersByTimeAsync(250);
    await drainTimeoutStart;

    expect(drainTimeoutDeps.logger.warn).toHaveBeenCalledWith(
      '[git-snapshot] onTurnStart failed (swallowed)',
      expect.objectContaining({
        sessionId: 's-drain-timeout',
        phase: 'turn-start',
        stage: 'drain',
        runMs: expect.any(Number),
        drainMs: expect.any(Number),
      }),
    );
  });

  it('reports the active stalled git subcommand through the real gitExec timeout path', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-snap-git-timeout-'));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
    };
    const extraEnv = {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
    };
    let hungGitPromise: Promise<unknown> | undefined;
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@cindy.invalid'], { cwd: repo, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Cindy Test'], { cwd: repo, env: gitEnv, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'before\n', 'utf8');
      execFileSync('git', ['add', 'tracked.txt'], { cwd: repo, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, env: gitEnv, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after\n', 'utf8');

      const hangScript = path.join(repo, 'hang-diff.mjs');
      fs.writeFileSync(hangScript, "process.on('SIGTERM', () => {});\nsetInterval(() => {}, 60_000);\n", 'utf8');
      const externalDiffCmd = `"${process.execPath.replaceAll('\\', '/')}" "${hangScript.replaceAll('\\', '/')}"`;

      const deps = makeDeps({
        snapshotTimeoutMs: 800,
        detectRepoRoot: vi.fn().mockResolvedValue(repo),
        createShadowSavepoint: vi.fn().mockImplementation(async (targetRepo: string) => {
          await gitExec(['rev-parse', '--show-toplevel'], targetRepo, { extraEnv });
          hungGitPromise = gitExec(['-c', `diff.external=${externalDiffCmd}`, 'diff'], targetRepo, { extraEnv });
          await hungGitPromise;
          return savepointResult('never');
        }),
      });
      const coordinator = new GitSnapshotCoordinator(deps);
      await coordinator.onTurnStart('s-real-git-timeout');

      expect(deps.logger.warn).toHaveBeenCalledWith(
        '[git-snapshot] snapshot timed out; entering repo timeout backoff',
        expect.objectContaining({
          sessionId: 's-real-git-timeout',
          phase: 'turn-start',
          stage: 'savepoint',
          lastGitCommand: 'diff',
          activeGitCommand: 'diff',
          lastGitOutcome: 'in-flight',
        }),
      );
      expect(deps.logger.warn).toHaveBeenCalledWith(
        '[git-snapshot] onTurnStart failed (swallowed)',
        expect.objectContaining({
          sessionId: 's-real-git-timeout',
          phase: 'turn-start',
          stage: 'savepoint',
          runMs: expect.any(Number),
          drainMs: expect.any(Number),
          lastGitCommand: 'diff',
          activeGitCommand: 'diff',
          lastGitOutcome: 'in-flight',
        }),
      );
    } finally {
      await hungGitPromise?.catch(() => undefined);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);
});
