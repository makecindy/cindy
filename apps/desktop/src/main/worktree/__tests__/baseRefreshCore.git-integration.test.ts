import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiSubagentRunStatus } from '@cindy/maker-core/pi-subagent-runs';
import {
  getWorktreeBaseStatusForSession,
  refreshWorktreeBaseForSession,
} from '../baseRefreshCore';
import {
  _clearWorktreeBaseRefreshQuarantineForTests,
  markWorktreeBaseRefreshQuarantined,
} from '../baseRefreshFence';
import { createPiSubagentControl } from '../../maker-ipc/piSubagentControlCore';
import { configureUserDataDir } from '../../userDataPath';
import { ensureLocalTurnCheckoutReady } from '../WorktreeManager';
import type { WorktreeMeta } from '../types';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Demo Dev',
      GIT_AUTHOR_EMAIL: 'demo@example.test',
      GIT_COMMITTER_NAME: 'Demo Dev',
      GIT_COMMITTER_EMAIL: 'demo@example.test',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout.trim();
}

async function createWorktreeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-base-refresh-'));
  tempDirs.push(root);
  const remoteDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const baseRepo = path.join(root, 'repo');
  const wtDir = path.join(baseRepo, '.cindy-worktrees', 'calm-otter');

  await fs.mkdir(remoteDir, { recursive: true });
  await runGit(remoteDir, ['init', '--bare', '-b', 'main']);

  await fs.mkdir(seedDir, { recursive: true });
  await runGit(seedDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(seedDir, 'README.md'), 'v1\n', 'utf8');
  await runGit(seedDir, ['add', 'README.md']);
  await runGit(seedDir, ['commit', '-m', 'initial']);
  await runGit(seedDir, ['remote', 'add', 'origin', remoteDir]);
  await runGit(seedDir, ['push', '-u', 'origin', 'main']);
  const v1Commit = await runGit(seedDir, ['rev-parse', 'HEAD']);

  await runGit(root, ['clone', remoteDir, baseRepo]);
  await fs.mkdir(path.dirname(wtDir), { recursive: true });
  await runGit(baseRepo, ['worktree', 'add', '-b', 'cindy/calm-otter', wtDir, 'refs/remotes/origin/main']);

  const advanceRemote = async (filename: string, content: string, message: string) => {
    await fs.writeFile(path.join(seedDir, filename), content, 'utf8');
    await runGit(seedDir, ['add', filename]);
    await runGit(seedDir, ['commit', '-m', message]);
    await runGit(seedDir, ['push', 'origin', 'main']);
    return runGit(seedDir, ['rev-parse', 'HEAD']);
  };

  let stored: WorktreeMeta | null = {
    sessionId: 'sess-1',
    name: 'calm-otter',
    path: wtDir,
    baseRepo,
    branch: 'cindy/calm-otter',
    sourceBranch: 'refs/remotes/origin/main',
    createdAt: '2026-12-28T00:00:00.000Z',
    generation: 'gen-1',
    baseStale: {
      code: 'network',
      legacyReason: 'fetch-failed',
      remote: 'origin',
      remoteBranch: 'main',
      targetRef: 'refs/remotes/origin/main',
      baseCommit: v1Commit,
      errorSummary: "fatal: unable to access 'https://git.example.test/org/app.git': Could not resolve host",
      recordedAt: '2026-12-28T00:00:00.000Z',
    },
  };

  const onWorktreeChanged = vi.fn();
  const ports = {
    getMeta: (id: string) => (id === 'sess-1' ? stored : null),
    saveMeta: async (id: string, next: WorktreeMeta) => {
      if (id === 'sess-1') stored = next;
    },
    captureOwnerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    assertWriteAllowed: () => {},
    isTurnRunning: () => false,
    onWorktreeChanged,
  };

  return {
    root,
    remoteDir,
    seedDir,
    baseRepo,
    wtDir,
    v1Commit,
    advanceRemote,
    getStored: () => stored,
    setStored: (next: WorktreeMeta | null) => {
      stored = next;
    },
    onWorktreeChanged,
    ports,
  };
}

afterEach(async () => {
  _clearWorktreeBaseRefreshQuarantineForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('baseRefreshCore git integration', () => {
  it('fast-forwards a clean worktree with no local commits and clears baseStale', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');

    expect(getWorktreeBaseStatusForSession('sess-1', f.ports.getMeta)).toMatchObject({
      state: 'stale',
      staleBase: { code: 'network', baseCommit: f.v1Commit },
    });

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toEqual({
      ok: true,
      status: 'updated',
      previousCommit: f.v1Commit,
      currentCommit: v2Commit,
      updatedCommits: 1,
      targetRef: 'refs/remotes/origin/main',
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(v2Commit);
    expect(await fs.readFile(path.join(f.wtDir, 'README.md'), 'utf8')).toBe('v2\n');
    expect(f.getStored()?.baseStale).toBeUndefined();
    expect(f.onWorktreeChanged).toHaveBeenCalledWith('sess-1');
    expect(getWorktreeBaseStatusForSession('sess-1', f.ports.getMeta)).toEqual({ state: 'fresh' });
  });

  it('clears baseStale and returns up-to-date when remote has no newer commits', async () => {
    const f = await createWorktreeFixture();
    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toEqual({
      ok: true,
      status: 'up-to-date',
      previousCommit: f.v1Commit,
      currentCommit: f.v1Commit,
      updatedCommits: 0,
      targetRef: 'refs/remotes/origin/main',
    });
    expect(f.getStored()?.baseStale).toBeUndefined();
    expect(f.onWorktreeChanged).toHaveBeenCalledWith('sess-1');
  });

  it('refuses fast-forward when worktree has modified tracked files and preserves changes', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');
    await fs.writeFile(path.join(f.wtDir, 'README.md'), 'local dirty edit\n', 'utf8');

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'dirty',
      remoteCommit: v2Commit,
      currentCommit: f.v1Commit,
      behindCommits: 1,
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(f.v1Commit);
    expect(await fs.readFile(path.join(f.wtDir, 'README.md'), 'utf8')).toBe('local dirty edit\n');
    expect(await runGit(f.baseRepo, ['rev-parse', 'refs/remotes/origin/main'])).toBe(v2Commit);
  });

  it('refuses fast-forward when worktree has untracked files (including conflicting paths)', async () => {
    const f = await createWorktreeFixture();
    await f.advanceRemote('new-file.txt', 'from remote\n', 'add new file');
    await fs.writeFile(path.join(f.wtDir, 'new-file.txt'), 'local untracked content\n', 'utf8');

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'dirty',
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(f.v1Commit);
    expect(await fs.readFile(path.join(f.wtDir, 'new-file.txt'), 'utf8')).toBe('local untracked content\n');
  });

  it('refuses fast-forward when worktree branch has local commits beyond creation base', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('remote.txt', 'remote\n', 'remote commit');
    await fs.writeFile(path.join(f.wtDir, 'local.txt'), 'local work\n', 'utf8');
    await runGit(f.wtDir, ['add', 'local.txt']);
    await runGit(f.wtDir, ['commit', '-m', 'local work']);
    const localCommit = await runGit(f.wtDir, ['rev-parse', 'HEAD']);

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'local-commits',
      remoteCommit: v2Commit,
      currentCommit: localCommit,
      aheadCommits: 1,
      behindCommits: 1,
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(localCommit);
  });

  it('refuses fast-forward when HEAD is detached or branch was switched', async () => {
    const f = await createWorktreeFixture();
    await f.advanceRemote('remote.txt', 'remote\n', 'remote commit');

    await runGit(f.wtDir, ['checkout', '--detach', 'HEAD']);
    expect(await refreshWorktreeBaseForSession('sess-1', f.ports)).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'detached-head',
    });

    await runGit(f.wtDir, ['checkout', '-b', 'other-branch']);
    expect(await refreshWorktreeBaseForSession('sess-1', f.ports)).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'branch-changed',
    });
  });

  it('blocks refresh while a turn is running or worktree is pending checkout', async () => {
    const f = await createWorktreeFixture();
    expect(
      await refreshWorktreeBaseForSession('sess-1', { ...f.ports, isTurnRunning: () => true }),
    ).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'busy',
    });

    f.setStored({ ...f.getStored()!, pendingCommit: f.v1Commit });
    expect(await refreshWorktreeBaseForSession('sess-1', f.ports)).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'pending-checkout',
    });
  });

  it('persists sanitized failure info and preserves original baseCommit when retry fetch fails', async () => {
    const f = await createWorktreeFixture();
    await runGit(f.baseRepo, [
      'remote',
      'set-url',
      'origin',
      'https://demo-user:ghp_SecretToken1234567890@127.0.0.1:1/demo/repo.git',
    ]);

    const result = await refreshWorktreeBaseForSession('sess-1', {
      ...f.ports,
      fetchBudgetMs: 6_000,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('fetch-failed');
    if (!result.ok && result.status === 'fetch-failed') {
      expect(result.staleBase.baseCommit).toBe(f.v1Commit);
      expect(['network', 'timeout', 'unknown']).toContain(result.staleBase.code);
      expect(result.staleBase.errorSummary ?? '').not.toContain('ghp_SecretToken1234567890');
      expect(result.staleBase.errorSummary ?? '').not.toContain('demo-user');
    }
    expect(f.getStored()?.baseStale?.baseCommit).toBe(f.v1Commit);
    expect(f.onWorktreeChanged).toHaveBeenCalledWith('sess-1');
  });

  it('aborts before git fast-forward when account write guard fails during final async busy check', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');
    let allowWrites = true;
    let turnChecks = 0;
    const seenPaths: string[] = [];
    const assertWriteAllowed = vi.fn(() => {
      if (!allowWrites) {
        throw new Error('account boundary changed');
      }
    });
    const isTurnRunning = vi.fn(async (_sessionId: string, worktreePath: string) => {
      seenPaths.push(worktreePath);
      turnChecks += 1;
      await Promise.resolve();
      if (turnChecks >= 3) {
        allowWrites = false;
      }
      return false;
    });

    await expect(
      refreshWorktreeBaseForSession('sess-1', { ...f.ports, assertWriteAllowed, isTurnRunning }),
    ).rejects.toThrow('account boundary changed');

    expect(seenPaths).toEqual([f.wtDir, f.wtDir, f.wtDir]);
    expect(await runGit(f.baseRepo, ['rev-parse', 'refs/remotes/origin/main'])).toBe(v2Commit);
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(f.v1Commit);
    expect(f.getStored()?.baseStale?.code).toBe('network');
  });

  it('preserves fetch-failed result even when persisting stale metadata throws a chained error', async () => {
    const f = await createWorktreeFixture();
    await runGit(f.baseRepo, [
      'remote',
      'set-url',
      'origin',
      'https://demo-user:ghp_SecretToken1234567890@127.0.0.1:1/demo/repo.git',
    ]);
    const ioCause = Object.assign(new Error('disk full at /var/demo/worktrees.json'), {
      code: 'ENOSPC',
      syscall: 'write',
    });
    const wrapperError = Object.assign(new Error('atomic backup failed'), { cause: ioCause });

    const result = await refreshWorktreeBaseForSession('sess-1', {
      ...f.ports,
      fetchBudgetMs: 6_000,
      saveMeta: async () => {
        throw wrapperError;
      },
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('fetch-failed');
  });

  it('blocks new local turns on the same worktree or subdirectory until fast-forward finishes', async () => {
    const f = await createWorktreeFixture();
    configureUserDataDir(f.root);
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');

    let turnChecks = 0;
    let enteredCritical!: () => void;
    const criticalEntered = new Promise<void>((resolve) => {
      enteredCritical = resolve;
    });
    let allowContinue!: () => void;
    const continueGate = new Promise<void>((resolve) => {
      allowContinue = resolve;
    });

    const refreshPromise = refreshWorktreeBaseForSession('sess-1', {
      ...f.ports,
      isTurnRunning: async () => {
        turnChecks += 1;
        if (turnChecks === 3) {
          enteredCritical();
          await continueGate;
        }
        return false;
      },
    });

    await criticalEntered;

    const symlinkDir = path.join(f.root, 'linked-task');
    await fs.symlink(f.wtDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');

    let leadReady = false;
    let workerReady = false;
    let acpWorkerReady = false;
    let symlinkTurnReady = false;
    let piResumeReady = false;
    let leadSawHead = '';
    let leadSawStale: unknown = 'unset';
    const leadTurn = ensureLocalTurnCheckoutReady({
      id: 'sess-1',
      agentKind: 'claude-code',
      workDir: f.wtDir,
      agentDeviceId: null,
      remoteHostId: null,
    }).then(async () => {
      leadReady = true;
      leadSawStale = f.getStored()?.baseStale;
      leadSawHead = await runGit(f.wtDir, ['rev-parse', 'HEAD']);
    });
    const workerTurn = ensureLocalTurnCheckoutReady({
      id: 'worker-1',
      agentKind: 'claude-code',
      workDir: path.join(f.wtDir, 'nested'),
      agentDeviceId: null,
      remoteHostId: null,
    }).then(() => {
      workerReady = true;
    });
    const acpWorkerTurn = ensureLocalTurnCheckoutReady({
      id: 'acp-worker-1',
      agentKind: 'acp',
      workDir: path.join(f.wtDir, 'nested'),
      agentDeviceId: null,
      remoteHostId: null,
    }).then(() => {
      acpWorkerReady = true;
    });
    const symlinkTurn = ensureLocalTurnCheckoutReady({
      id: 'symlink-worker-1',
      agentKind: 'claude-code',
      workDir: path.join(symlinkDir, 'nested'),
      agentDeviceId: null,
      remoteHostId: null,
    }).then(() => {
      symlinkTurnReady = true;
    });
    const terminalRun: PiSubagentRunStatus = {
      version: 1,
      runId: 'run-1',
      taskId: 'task-1',
      parentSessionId: 'pi-worker-1',
      runnerInstanceId: 'runner-1',
      state: 'completed',
      startedAt: 1,
      updatedAt: 1,
      tasks: [{ childId: 'child-1', sessionId: 'pi-worker-1', agent: 'pi', status: 'completed' }],
    };
    let piListRunsResolved = false;
    const piControl = createPiSubagentControl({
      getUserDataDir: () => f.root,
      getLiveSession: () => ({
        agentKind: 'pi',
        workDir: symlinkDir,
        remoteHostId: null,
        agentDeviceId: null,
        resumeBackgroundTask: vi.fn(async () => {
          piResumeReady = true;
        }),
        stopBackgroundTask: vi.fn(async () => undefined),
      }),
      listRuns: async () => {
        piListRunsResolved = true;
        return [terminalRun];
      },
    });
    const piResume = piControl.control({
      sessionId: 'pi-worker-1',
      taskId: 'task-1',
      action: 'resume',
      message: 'continue',
    });

    const abortController = new AbortController();
    const cancelledTurn = ensureLocalTurnCheckoutReady(
      {
        id: 'worker-2',
        agentKind: 'claude-code',
        workDir: f.wtDir,
        agentDeviceId: null,
        remoteHostId: null,
      },
      abortController.signal,
    );

    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(piListRunsResolved).toBe(true);
    expect(leadReady).toBe(false);
    expect(workerReady).toBe(false);
    expect(acpWorkerReady).toBe(false);
    expect(symlinkTurnReady).toBe(false);
    expect(piResumeReady).toBe(false);

    const cancelReason = new Error('turn cancelled');
    abortController.abort(cancelReason);
    await expect(cancelledTurn).rejects.toBe(cancelReason);

    allowContinue();
    const [refreshResult] = await Promise.all([
      refreshPromise,
      leadTurn,
      workerTurn,
      acpWorkerTurn,
      symlinkTurn,
      piResume,
    ]);
    expect(refreshResult).toMatchObject({ ok: true, status: 'updated', currentCommit: v2Commit });
    expect(leadReady).toBe(true);
    expect(workerReady).toBe(true);
    expect(acpWorkerReady).toBe(true);
    expect(symlinkTurnReady).toBe(true);
    expect(piResumeReady).toBe(true);
    expect(leadSawStale).toBeUndefined();
    expect(leadSawHead).toBe(v2Commit);
  });

  it('clears branch-level squash mergeOptions and verifies HEAD reaches remote commit', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');
    await runGit(f.wtDir, ['config', 'branch.cindy/calm-otter.mergeOptions', '--squash']);

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toMatchObject({
      ok: true,
      status: 'updated',
      previousCommit: f.v1Commit,
      currentCommit: v2Commit,
      updatedCommits: 1,
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(v2Commit);
    expect(await runGit(f.wtDir, ['status', '--porcelain'])).toBe('');
    expect(f.getStored()?.baseStale).toBeUndefined();
  });

  it('quarantines worktree against subsequent refreshes and turns after unconfirmed cleanup', async () => {
    const f = await createWorktreeFixture();
    configureUserDataDir(f.root);
    await f.advanceRemote('README.md', 'v2\n', 'remote update');
    const symlinkDir = path.join(f.root, 'linked-quarantine');
    await fs.symlink(f.wtDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    markWorktreeBaseRefreshQuarantined(f.wtDir);

    const refreshResult = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(refreshResult).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'status-check-failed',
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(f.v1Commit);

    await expect(
      ensureLocalTurnCheckoutReady({
        id: 'sess-1',
        agentKind: 'claude-code',
        workDir: f.wtDir,
        agentDeviceId: null,
        remoteHostId: null,
      }),
    ).rejects.toThrow();

    await expect(
      ensureLocalTurnCheckoutReady({
        id: 'worker-sub',
        agentKind: 'claude-code',
        workDir: path.join(f.wtDir, 'nested'),
        agentDeviceId: null,
        remoteHostId: null,
      }),
    ).rejects.toThrow();

    await expect(
      ensureLocalTurnCheckoutReady({
        id: 'acp-worker-1',
        agentKind: 'acp',
        workDir: path.join(f.wtDir, 'nested'),
        agentDeviceId: null,
        remoteHostId: null,
      }),
    ).rejects.toThrow();

    await expect(
      ensureLocalTurnCheckoutReady({
        id: 'symlink-worker-1',
        agentKind: 'codex',
        workDir: path.join(symlinkDir, 'nested'),
        agentDeviceId: null,
        remoteHostId: null,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const terminalRun: PiSubagentRunStatus = {
      version: 1,
      runId: 'run-q',
      taskId: 'task-q',
      parentSessionId: 'pi-quarantine',
      runnerInstanceId: 'runner-q',
      state: 'completed',
      startedAt: 1,
      updatedAt: 1,
      tasks: [{ childId: 'child-q', sessionId: 'pi-quarantine', agent: 'pi', status: 'completed' }],
    };
    const piControl = createPiSubagentControl({
      getUserDataDir: () => f.root,
      getLiveSession: () => ({
        agentKind: 'pi',
        workDir: symlinkDir,
        remoteHostId: null,
        agentDeviceId: null,
        resumeBackgroundTask: vi.fn(async () => undefined),
        stopBackgroundTask: vi.fn(async () => undefined),
      }),
      listRuns: async () => [terminalRun],
    });
    await expect(
      piControl.control({
        sessionId: 'pi-quarantine',
        taskId: 'task-q',
        action: 'resume',
        message: 'continue',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('allows base refresh when orphan REBASE_HEAD remains while still blocking active rebase-merge', async () => {
    const f = await createWorktreeFixture();
    const v2Commit = await f.advanceRemote('README.md', 'v2\n', 'remote update');
    const wtGitDir = await runGit(f.wtDir, ['rev-parse', '--path-format=absolute', '--git-dir']);

    await fs.mkdir(path.join(wtGitDir, 'rebase-merge'), { recursive: true });
    expect(await refreshWorktreeBaseForSession('sess-1', f.ports)).toMatchObject({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'git-operation-in-progress',
    });

    await fs.rm(path.join(wtGitDir, 'rebase-merge'), { recursive: true, force: true });
    await fs.writeFile(path.join(wtGitDir, 'REBASE_HEAD'), `${f.v1Commit}\n`, 'utf8');

    const result = await refreshWorktreeBaseForSession('sess-1', f.ports);
    expect(result).toEqual({
      ok: true,
      status: 'updated',
      previousCommit: f.v1Commit,
      currentCommit: v2Commit,
      updatedCommits: 1,
      targetRef: 'refs/remotes/origin/main',
    });
    expect(await runGit(f.wtDir, ['rev-parse', 'HEAD'])).toBe(v2Commit);
  });
});
