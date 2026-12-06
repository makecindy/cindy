/**
 * Test value (engineering-conventions §3.2)
 * - Production entry: `listWorktreeStorageOverview()`, `listWorktreeCleanupCandidates()`, and
 *   `runIdleWorktreeAutoCleanupIfEnabled()` without injected `deps`, keeping real `liveSessionRefs`
 *   and real `conflictSnapshot` (`hasActiveGitOperation`) unmocked.
 * - Bug/rule basis:
 *   1. Overlapping Settings overview refreshes must coalesce per owner/DB epoch while returning
 *      isolated per-owner data across account switches and never leaking in-flight promises.
 *   2. Each overview/candidate/auto-cleanup scan must call `readLocalWorktreeReferences` at most
 *      once (shared with `liveSessionRefs`) and fail closed (protect all worktrees) on DB failure.
 *   3. `conflictSnapshot.hasActiveGitOperation` `.git` symlink fallback must pass through the same
 *      global Git concurrency limiter (`<= 4` UI / `<= 2` auto-cleanup) and `5_000ms` timeout budget.
 * - Minimal failing inputs: deterministic Promise gates (no polling loops), real temp directories
 *   with symlinked `.git` pointers across 2 repos × 4 worktrees, and DB rejection error.
 * Tier: unit (no real Git subprocesses, no timers).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface GateEntry {
  release: () => void;
}

const state = vi.hoisted(() => ({
  snapshot: { userId: 'owner-a', clientEpoch: 1 } as { userId: string; clientEpoch: number },
  refsByOwner: new Map<string, Array<{
    id: string;
    status: string | null;
    workingDir: string | null;
    worktreePath: string | null;
    source: string | null;
    currentDatabase: boolean;
  }>>(),
  throwOnDbRead: false,
  porcelainByRepo: new Map<string, string>(),
  gitDirByWorktree: new Map<string, string>(),
  unpushedMode: false,
  holdWorktreeList: false,
  autoReleaseGates: false,
  listGates: [] as GateEntry[],
  gateWaiters: new Map<number, () => void>(),
  activeGitCalls: 0,
  peakGitConcurrency: 0,
  gitDirFallbackCalls: [] as Array<{ cwd?: string; timeoutMs?: number; repairSafeDirectory?: boolean }>,
  oldEpochSec: Math.floor(Date.UTC(2026, 10, 1, 0, 0, 0) / 1000),
}));

const readLocalWorktreeReferences = vi.hoisted(() =>
  vi.fn(async () => {
    if (state.throwOnDbRead) throw new Error('sqlite busy');
    return state.refsByOwner.get(state.snapshot.userId) ?? [];
  }),
);
const listRecycleRecords = vi.hoisted(() => vi.fn(async () => []));
const readWorktreeRuntimePaths = vi.hoisted(() => vi.fn(async () => new Set<string>()));
const readPiSubagentWorktreeReferences = vi.hoisted(() =>
  vi.fn(async () => new Map<string, readonly string[]>()),
);

vi.mock('../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => state.snapshot,
  getDbClient: () => ({ readLocalWorktreeReferences }),
}));

vi.mock('../recycleJournal', () => ({
  listRecycleRecords,
}));

vi.mock('../runtimeLeases', () => ({
  readWorktreeRuntimePaths,
}));

vi.mock('../piSubagentReferences', () => ({
  readPiSubagentWorktreeReferences,
}));

vi.mock('../gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitExec')>();
  return {
    ...actual,
    gitExec: vi.fn(async (args: readonly string[], cwd?: string, opts?: { timeoutMs?: number; repairSafeDirectory?: boolean }) => {
      state.activeGitCalls += 1;
      state.peakGitConcurrency = Math.max(state.peakGitConcurrency, state.activeGitCalls);
      try {
        // Yield once so concurrent workers genuinely overlap in-flight to expose limiter bypasses.
        await new Promise<void>((resolve) => setImmediate(resolve));

        if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
          return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
        }
        if (args[0] === 'rev-parse' && args.includes('--git-dir') && cwd) {
          state.gitDirFallbackCalls.push({
            cwd,
            timeoutMs: opts?.timeoutMs,
            repairSafeDirectory: opts?.repairSafeDirectory,
          });
          const resolvedGitDir = state.gitDirByWorktree.get(cwd) ?? path.join(cwd, '.git');
          return { stdout: `${resolvedGitDir}\n`, stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list' && cwd) {
          if (state.holdWorktreeList && !state.autoReleaseGates) {
            let release!: () => void;
            const hold = new Promise<void>((resolve) => { release = resolve; });
            const index = state.listGates.length;
            state.listGates.push({ release });
            const waiter = state.gateWaiters.get(index);
            if (waiter) {
              state.gateWaiters.delete(index);
              waiter();
            }
            await hold;
          }
          return { stdout: state.porcelainByRepo.get(cwd) ?? '', stderr: '' };
        }
        if (args[0] === 'symbolic-ref' && args[1] === 'refs/remotes/origin/HEAD') {
          return { stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
          return { stdout: 'deadbeef\n', stderr: '' };
        }
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'ls-files' && args.includes('-v')) {
          return { stdout: 'H tracked.txt\0', stderr: '' };
        }
        if (args[0] === 'merge-base') {
          if (state.unpushedMode) {
            throw new actual.GitExecError({ args, exitCode: 1, stdout: '', stderr: '' });
          }
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args.includes('@{u}')) {
          return { stdout: 'origin/main\n', stderr: '' };
        }
        if (args[0] === 'rev-list' && args.includes('--count')) {
          return { stdout: state.unpushedMode ? '1\n' : '0\n', stderr: '' };
        }
        if (args[0] === 'log') return { stdout: `${state.oldEpochSec}\n`, stderr: '' };
        if (args[0] === 'reflog') return { stdout: `HEAD@{${state.oldEpochSec}}\n`, stderr: '' };
        return { stdout: '', stderr: '' };
      } finally {
        state.activeGitCalls -= 1;
      }
    }),
  };
});

import {
  _setWorktreeAutoCleanupPolicyStoreForTest,
  listWorktreeCleanupCandidates,
  listWorktreeStorageOverview,
  runIdleWorktreeAutoCleanupIfEnabled,
} from '../idleWorktreeCleanup';
import * as worktreeStore from '../worktreeStore';

let root: string;
let repoA: string;
let wtA: string;
let repoB: string;
let wtB: string;
let pendingScans: Promise<unknown>[] = [];

function track<T>(promise: Promise<T>): Promise<T> {
  pendingScans.push(promise);
  return promise;
}

function waitForGate(index: number): Promise<void> {
  if (state.listGates.length > index) return Promise.resolve();
  return new Promise<void>((resolve) => {
    state.gateWaiters.set(index, resolve);
  });
}

function createRepoWithWorktrees(
  repoName: string,
  wtNames: string[],
  options: { symlinkDotGit?: boolean; mtimeDate?: Date } = {},
): { repo: string; worktrees: string[] } {
  const repo = path.join(root, repoName);
  const managedRoot = path.join(repo, '.cindy-worktrees');
  fs.mkdirSync(managedRoot, { recursive: true });
  const worktrees: string[] = [];
  const entries = [`worktree ${repo}\0HEAD aaa\0branch refs/heads/main\0\0`];
  for (const name of wtNames) {
    const wt = path.join(managedRoot, name);
    fs.mkdirSync(wt, { recursive: true });
    const realGitDir = path.join(root, `${repoName}-${name}-gitdir`);
    fs.mkdirSync(realGitDir, { recursive: true });
    const dotGitPath = path.join(wt, '.git');
    if (options.symlinkDotGit) {
      if (process.platform === 'win32') {
        // Regular `.git` file pointing at a non-fast-path target forces `resolveWorktreeGitDirFast`
        // to return null and fall back to `resolveWorktreeGitDir`, while allowing `utimesSync` without
        // junction/symlink privilege or lutimes quirks on Windows CI runners.
        fs.writeFileSync(dotGitPath, `gitdir: ${path.join(root, `${repoName}-${name}-missing-pointer`)}\n`);
      } else {
        // Real symlinked `.git` forces `resolveWorktreeGitDirFast` to return null and fall back
        // to `resolveWorktreeGitDir` (`git rev-parse --git-dir`).
        fs.symlinkSync(realGitDir, dotGitPath, 'dir');
      }
    } else {
      fs.writeFileSync(dotGitPath, `gitdir: ${realGitDir}\n`);
    }
    if (options.mtimeDate) {
      if (options.symlinkDotGit && process.platform !== 'win32') {
        fs.lutimesSync(dotGitPath, options.mtimeDate, options.mtimeDate);
      } else {
        fs.utimesSync(dotGitPath, options.mtimeDate, options.mtimeDate);
      }
      // Update directory mtime after creating `.git` inside `wt`.
      fs.utimesSync(wt, options.mtimeDate, options.mtimeDate);
    }
    state.gitDirByWorktree.set(wt, realGitDir);
    worktrees.push(wt);
    entries.push(`worktree ${wt}\0HEAD bbb\0branch refs/heads/cindy/${name}\0\0`);
  }
  state.porcelainByRepo.set(repo, entries.join(''));
  return { repo, worktrees };
}

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-overview-singleflight-')));
  const a = createRepoWithWorktrees('repo-owner-a', ['idle-a']);
  repoA = a.repo;
  wtA = a.worktrees[0];
  const b = createRepoWithWorktrees('repo-owner-b', ['idle-b']);
  repoB = b.repo;
  wtB = b.worktrees[0];
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  pendingScans = [];
  state.snapshot = { userId: 'owner-a', clientEpoch: 1 };
  state.refsByOwner = new Map([
    [
      'owner-a',
      [{ id: 's-a', status: 'archived', workingDir: wtA, worktreePath: wtA, source: 'desktop', currentDatabase: true }],
    ],
    [
      'owner-b',
      [{ id: 's-b', status: 'archived', workingDir: wtB, worktreePath: wtB, source: 'desktop', currentDatabase: true }],
    ],
  ]);
  state.throwOnDbRead = false;
  state.unpushedMode = false;
  state.holdWorktreeList = false;
  state.autoReleaseGates = false;
  state.listGates = [];
  state.gateWaiters.clear();
  state.activeGitCalls = 0;
  state.peakGitConcurrency = 0;
  state.gitDirFallbackCalls = [];
  readLocalWorktreeReferences.mockClear();
  listRecycleRecords.mockClear();
  readWorktreeRuntimePaths.mockClear();
  readPiSubagentWorktreeReferences.mockClear();
  worktreeStore._setStoreForTests({ get: () => ({}), set: () => {} });
  _setWorktreeAutoCleanupPolicyStoreForTest(null);
});

afterEach(async () => {
  state.autoReleaseGates = true;
  for (const gate of state.listGates) gate.release();
  for (const waiter of state.gateWaiters.values()) waiter();
  state.gateWaiters.clear();
  await Promise.allSettled(pendingScans);
  pendingScans = [];
  worktreeStore._setStoreForTests(null);
  _setWorktreeAutoCleanupPolicyStoreForTest(null);
});

describe('listWorktreeStorageOverview single-flight, DB snapshot sharing, and fallback concurrency', () => {
  it('coalesces concurrent same-owner calls, isolates distinct owner data, and reads DB once per scan', async () => {
    state.holdWorktreeList = true;

    const first = track(listWorktreeStorageOverview());
    const second = track(listWorktreeStorageOverview());

    await waitForGate(0);
    // Same-owner concurrent caller joins the in-flight scan without starting a second DB read or worktree list.
    expect(state.listGates).toHaveLength(1);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(1);

    // Account / DB epoch switch starts its own isolated scan returning owner-b's repository.
    state.snapshot = { userId: 'owner-b', clientEpoch: 2 };
    const otherOwner = track(listWorktreeStorageOverview());
    await waitForGate(1);
    expect(state.listGates).toHaveLength(2);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(2);

    state.listGates[0].release();
    state.listGates[1].release();

    const [r1, r2, rOther] = await Promise.all([first, second, otherOwner]);
    expect(r1).toBe(r2);
    expect(r1.repos.map((r) => r.baseRepo)).toEqual([repoA]);
    expect(rOther).not.toBe(r1);
    expect(rOther.repos.map((r) => r.baseRepo)).toEqual([repoB]);

    // After completion, the next call starts a fresh scan (no stale caching) with 1 DB read.
    const fresh = track(listWorktreeStorageOverview());
    await waitForGate(2);
    state.listGates[2].release();
    const rFresh = await fresh;
    expect(rFresh).not.toBe(rOther);
    expect(rFresh.repos.map((r) => r.baseRepo)).toEqual([repoB]);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(3);

    // Standalone per-repo candidate listing also shares 1 DB read with real liveSessionRefs.
    state.holdWorktreeList = false;
    const candidates = await listWorktreeCleanupCandidates(repoA);
    expect(candidates.items).toHaveLength(1);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(4);
  });

  it('fails closed and protects all worktrees in a single DB read when readLocalWorktreeReferences fails', async () => {
    worktreeStore._setStoreForTests({
      get: () => ({
        's-a': {
          sessionId: 's-a',
          path: wtA,
          baseRepo: repoA,
          name: 'idle-a',
          branch: 'cindy/idle-a',
          sourceBranch: 'main',
          createdAt: '2026-11-01T00:00:00.000Z',
        },
      }),
      set: () => {},
    });
    state.throwOnDbRead = true;

    const overview = await track(listWorktreeStorageOverview());
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(1);
    // DB failure must keep every worktree protected (0 idle/safe candidates exposed).
    expect(overview.repos).toEqual([]);

    const candidates = await listWorktreeCleanupCandidates(repoA);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(2);
    expect(candidates.items).toHaveLength(1);
    expect(candidates.items[0].category).toBe('protected');
  });

  it('bounds conflictSnapshot .git symlink fallback concurrency and timeout budget in overview and auto-cleanup', async () => {
    const oldDate = new Date(state.oldEpochSec * 1000);
    const r1 = createRepoWithWorktrees('symlink-repo-1', ['w1', 'w2', 'w3', 'w4'], {
      symlinkDotGit: true,
      mtimeDate: oldDate,
    });
    const r2 = createRepoWithWorktrees('symlink-repo-2', ['w1', 'w2', 'w3', 'w4'], {
      symlinkDotGit: true,
      mtimeDate: oldDate,
    });
    state.refsByOwner.set('owner-a', [
      { id: 's-r1', status: 'archived', workingDir: r1.repo, worktreePath: null, source: 'desktop', currentDatabase: true },
      { id: 's-r2', status: 'archived', workingDir: r2.repo, worktreePath: null, source: 'desktop', currentDatabase: true },
    ]);

    // 1. UI storage overview: 2 repos × 4 worktrees with symlinked `.git` must stay <= 4 concurrent git calls.
    const overview = await track(listWorktreeStorageOverview());
    expect(overview.repos).toHaveLength(2);
    expect(overview.repos.reduce((sum, r) => sum + r.safeCount, 0)).toBe(8);
    expect(state.gitDirFallbackCalls).toHaveLength(8);
    expect(state.gitDirFallbackCalls.every((c) => c.timeoutMs === 5_000 && c.repairSafeDirectory === false)).toBe(true);
    expect(state.peakGitConcurrency).toBeLessThanOrEqual(4);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(1);

    // 2. Background auto-cleanup scan: same 8 symlinked worktrees must stay <= 2 concurrent git calls
    //    and perform 1 DB read total. Mark commits unpushed so all 8 complete the full scan without deletion.
    state.unpushedMode = true;
    state.peakGitConcurrency = 0;
    state.gitDirFallbackCalls = [];
    readLocalWorktreeReferences.mockClear();

    const mockPolicyData: Record<string, unknown> = {
      overrides: { enabled: true, idleDays: 7, deleteMergedBranches: false },
    };
    _setWorktreeAutoCleanupPolicyStoreForTest({
      get: (key: string, fallback?: unknown) => (key in mockPolicyData ? mockPolicyData[key] : fallback),
      set: (key: string, value: unknown) => { mockPolicyData[key] = value; },
    } as never);

    const removed = await track(runIdleWorktreeAutoCleanupIfEnabled());
    expect(removed).toBe(0);
    expect(state.gitDirFallbackCalls).toHaveLength(8);
    expect(state.gitDirFallbackCalls.every((c) => c.timeoutMs === 5_000 && c.repairSafeDirectory === false)).toBe(true);
    expect(state.peakGitConcurrency).toBeLessThanOrEqual(2);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(1);
  });
});
