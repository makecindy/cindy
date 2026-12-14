import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { enqueueGitRepoWrite, type GitRepoWriteQueueTiming } from '../../git-snapshot/gitRepoWriteQueue';
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator';
import { gitExec, verifyGitDirectoryReady } from '../../worktree/gitExec';
import {
  assertGitDirectoryReady,
  ensureGitDirectoryReady,
  isGitDirectoryQuarantined,
  OperationBudget,
  quarantineGitDirectory,
  revalidateGitDirectory,
} from '../operationBudget';

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

const isolatedGitExtraEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
};

const isolatedGitEnv = {
  ...process.env,
  ...isolatedGitExtraEnv,
};

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-quarantine-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: isolatedGitEnv, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@cindy.invalid'], { cwd: dir, env: isolatedGitEnv, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Cindy Test'], { cwd: dir, env: isolatedGitEnv, stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env: isolatedGitEnv, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: isolatedGitEnv, stdio: 'ignore', windowsHide: true });
  return dir;
}

function spawnBlockingProcessGroup(): { child: ChildProcess; isStdioClosed: () => boolean } {
  const child = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000);'],
    { detached: process.platform !== 'win32', stdio: 'pipe', windowsHide: true },
  );
  spawnedChildren.push(child);
  let closed = false;
  child.once('close', () => {
    closed = true;
  });
  return { child, isStdioClosed: () => closed };
}

function posixGroupToken(
  child: ChildProcess,
  isStdioClosed: () => boolean,
  verifyDirectoryReady: (dir: string) => Promise<boolean> = verifyGitDirectoryReady,
) {
  const pid = child.pid!;
  return {
    confirmProcessTreeExited: async () => {
      if (!isStdioClosed()) return false;
      try {
        process.kill(process.platform === 'win32' ? pid : -pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    },
    verifyDirectoryReady,
  };
}

async function killAndWaitForClose(child: ChildProcess): Promise<void> {
  const closed = once(child, 'close');
  if (child.pid !== undefined) {
    try {
      process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
      }
    }
  }
  await closed;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      await killAndWaitForClose(child).catch(() => {});
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('git directory quarantine lifecycle and revalidation', () => {
  it('stays fail-closed while real child process is alive or lock files linger, then recovers once exited and unlocked', async () => {
    const repo = createTempGitRepo();
    const { child, isStdioClosed } = spawnBlockingProcessGroup();
    quarantineGitDirectory(repo, posixGroupToken(child, isStdioClosed));

    expect(isGitDirectoryQuarantined(repo)).toBe(true);
    expect(() => assertGitDirectoryReady(repo)).toThrow('cleanup unconfirmed');
    const blockedWrite = vi.fn(async () => 'ran');
    await expect(enqueueGitRepoWrite(repo, blockedWrite)).rejects.toThrow('cleanup unconfirmed');
    expect(blockedWrite).not.toHaveBeenCalled();

    const budget = new OperationBudget(5_000);
    await expect(budget.run(() => gitExec(['status', '--porcelain'], repo))).rejects.toThrow('cleanup unconfirmed');

    const indexLock = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(indexLock, 'locked', 'utf8');
    await killAndWaitForClose(child);

    await expect(enqueueGitRepoWrite(repo, blockedWrite)).rejects.toThrow('cleanup unconfirmed');
    expect(isGitDirectoryQuarantined(repo)).toBe(true);

    fs.rmSync(indexLock, { force: true });
    const savepointLockDir = path.join(repo, '.git', 'refs', 'cindy-savepoints');
    fs.mkdirSync(savepointLockDir, { recursive: true });
    const savepointLock = path.join(savepointLockDir, 'session-1.lock');
    fs.writeFileSync(savepointLock, 'locked', 'utf8');

    await expect(enqueueGitRepoWrite(repo, blockedWrite)).rejects.toThrow('cleanup unconfirmed');
    expect(isGitDirectoryQuarantined(repo)).toBe(true);

    fs.rmSync(savepointLock, { force: true });
    const status = await enqueueGitRepoWrite(repo, () =>
      new OperationBudget(5_000).run(() => gitExec(['status', '--porcelain'], repo)),
    );
    expect(status.stdout).toBe('');
    expect(isGitDirectoryQuarantined(repo)).toBe(false);
    expect(() => assertGitDirectoryReady(repo)).not.toThrow();
  });

  it('checks common-dir locks on linked git worktrees before releasing quarantine', async () => {
    const repo = createTempGitRepo();
    const worktreeDir = path.join(os.tmpdir(), `cindy-wt-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    tempDirs.push(worktreeDir);
    execFileSync('git', ['worktree', 'add', '-b', 'wt-quarantine', worktreeDir], {
      cwd: repo,
      env: isolatedGitEnv,
      stdio: 'ignore',
      windowsHide: true,
    });

    const { child, isStdioClosed } = spawnBlockingProcessGroup();
    quarantineGitDirectory(worktreeDir, posixGroupToken(child, isStdioClosed));
    const packedRefsLock = path.join(repo, '.git', 'packed-refs.lock');
    fs.writeFileSync(packedRefsLock, 'locked', 'utf8');
    await killAndWaitForClose(child);

    await expect(ensureGitDirectoryReady(worktreeDir)).rejects.toThrow('cleanup unconfirmed');
    expect(isGitDirectoryQuarantined(worktreeDir)).toBe(true);

    fs.rmSync(packedRefsLock, { force: true });
    await expect(ensureGitDirectoryReady(worktreeDir)).resolves.toBeUndefined();
    expect(isGitDirectoryQuarantined(worktreeDir)).toBe(false);
  });

  it('keeps repository quarantined until every tracked unconfirmed child token exits', async () => {
    const repo = createTempGitRepo();
    const first = spawnBlockingProcessGroup();
    const second = spawnBlockingProcessGroup();
    quarantineGitDirectory(repo, posixGroupToken(first.child, first.isStdioClosed));
    quarantineGitDirectory(repo, posixGroupToken(second.child, second.isStdioClosed));

    await killAndWaitForClose(first.child);
    await expect(revalidateGitDirectory(repo)).resolves.toBe(false);
    expect(isGitDirectoryQuarantined(repo)).toBe(true);

    await killAndWaitForClose(second.child);
    await expect(revalidateGitDirectory(repo)).resolves.toBe(true);
    expect(isGitDirectoryQuarantined(repo)).toBe(false);
  });

  it('keeps unowned quarantine permanent when called without a lifecycle token', async () => {
    const repo = createTempGitRepo();
    quarantineGitDirectory(repo);
    await expect(revalidateGitDirectory(repo)).resolves.toBe(false);
    await expect(ensureGitDirectoryReady(repo)).rejects.toThrow('cleanup unconfirmed');
    expect(isGitDirectoryQuarantined(repo)).toBe(true);
  });

  it('coalesces concurrent revalidations and preserves quarantine if a new token arrives mid-revalidation', async () => {
    const repo = createTempGitRepo();
    let releaseVerify!: (ready: boolean) => void;
    const verifyCalls = vi.fn(
      () => new Promise<boolean>((resolve) => {
        releaseVerify = resolve;
      }),
    );
    quarantineGitDirectory(repo, {
      confirmProcessTreeExited: async () => true,
      verifyDirectoryReady: verifyCalls,
    });

    const first = revalidateGitDirectory(repo);
    const second = revalidateGitDirectory(repo);
    await vi.waitFor(() => expect(verifyCalls).toHaveBeenCalledTimes(1));

    let secondAlive = true;
    quarantineGitDirectory(repo, {
      confirmProcessTreeExited: async () => !secondAlive,
      verifyDirectoryReady: async () => true,
    });
    releaseVerify(true);

    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(isGitDirectoryQuarantined(repo)).toBe(true);

    secondAlive = false;
    await expect(revalidateGitDirectory(repo)).resolves.toBe(true);
    expect(isGitDirectoryQuarantined(repo)).toBe(false);
  });

  it('records sanitized git subcommand timings in OperationBudget and queue wait timings in enqueueGitRepoWrite', async () => {
    const repo = createTempGitRepo();
    const budget = new OperationBudget(5_000);
    const timings: GitRepoWriteQueueTiming[] = [];

    const blockerGate = Promise.withResolvers<void>();
    const blocker = enqueueGitRepoWrite(repo, () => blockerGate.promise);

    const queued = budget.run(() =>
      enqueueGitRepoWrite(
        repo,
        async () => {
          await gitExec(['status', '--porcelain'], repo);
          await gitExec(['mktree'], repo, { input: '' });
          await gitExec(['rev-parse', 'HEAD'], repo);
          await gitExec(['multibox'], repo).catch(() => undefined);
        },
        { onTiming: (timing) => timings.push(timing) },
      ),
    );

    blockerGate.resolve();
    await Promise.all([blocker, queued]);

    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      queuedBehindActive: true,
      queueWaitMs: expect.any(Number),
      revalidateMs: expect.any(Number),
      runMs: expect.any(Number),
      drainMs: expect.any(Number),
      totalMs: expect.any(Number),
    });

    const summary = budget.getGitCommandSummary();
    expect(summary).toMatchObject({
      gitCommandCount: 4,
      lastGitCommand: 'other',
      lastGitOutcome: 'error',
    });
    expect(summary?.gitSubcommands).toEqual({
      status: { count: 1, totalMs: expect.any(Number) },
      mktree: { count: 1, totalMs: expect.any(Number) },
      'rev-parse': { count: 1, totalMs: expect.any(Number) },
      other: { count: 1, totalMs: expect.any(Number) },
    });
    expect(JSON.stringify(summary)).not.toContain(repo);
  });

  it('reports the active stalled git subcommand through the real gitExec timeout path', async () => {
    const repo = createTempGitRepo();
    let hungGitPromise: Promise<unknown> | undefined;
    try {
      fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n', 'utf8');
      const hangScript = path.join(repo, 'hang-diff.mjs');
      fs.writeFileSync(hangScript, "process.on('SIGTERM', () => {});\nsetInterval(() => {}, 60_000);\n", 'utf8');
      const externalDiffCmd = `"${process.execPath.replaceAll('\\', '/')}" "${hangScript.replaceAll('\\', '/')}"`;
      const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const coordinator = new GitSnapshotCoordinator({
        readAutoSnapshotEnabled: () => true,
        detectRepoRoot: vi.fn().mockResolvedValue(repo),
        getSessionContext: vi.fn().mockResolvedValue({ workingDir: repo, agentKind: 'claude-code' }),
        resolveAnchor: vi.fn().mockResolvedValue('msg-1'),
        createShadowSavepoint: vi.fn().mockImplementation(async (targetRepo: string) => {
          await gitExec(['rev-parse', '--show-toplevel'], targetRepo, { extraEnv: isolatedGitExtraEnv });
          hungGitPromise = gitExec(['-c', `diff.external=${externalDiffCmd}`, 'diff'], targetRepo, {
            extraEnv: isolatedGitExtraEnv,
          });
          await hungGitPromise;
          return {
            commit: 'never',
            tree: 'tree1',
            includedFiles: [],
            skippedFiles: [],
            skippedFingerprints: [],
          };
        }),
        createShadowMarker: vi.fn().mockResolvedValue('marker1'),
        logger,
        snapshotTimeoutMs: 800,
      });

      await coordinator.onTurnStart('s-real-git-timeout');

      expect(logger.warn).toHaveBeenCalledWith(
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
      expect(logger.warn).toHaveBeenCalledWith(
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
    }
  }, 15_000);
});
