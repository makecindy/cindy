/**
 * Test value (engineering-conventions §3.2)
 * - Production entry: `listWorktreeStorageOverview()` (without injected deps, matching `worktree:storage-overview` IPC).
 * - Bug/rule basis: overlapping Settings overview scans previously launched duplicate multi-repo git fan-out
 *   storms; single-flight deduplication must coalesce concurrent callers for the same owner/epoch while
 *   isolating different accounts/DB epochs so an account switch never receives a peer owner's result.
 * - Minimal failing inputs: two concurrent calls on the same owner/epoch and one call after epoch switch
 *   held open by a deterministic Promise gate.
 * Tier: unit (no real Git subprocesses, no timers).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  snapshot: { userId: 'owner-a', clientEpoch: 1 } as { userId: string; clientEpoch: number },
  gitCalls: [] as Array<{ args: readonly string[]; cwd?: string }>,
  listGates: [] as Array<{ entered: Promise<void>; release: () => void }>,
  repoPath: '',
  wtPath: '',
}));

const readLocalWorktreeReferences = vi.hoisted(() => vi.fn(async () => []));
const listRecycleRecords = vi.hoisted(() => vi.fn(async () => []));
const loadLiveSessionPathKeys = vi.hoisted(() => vi.fn(async () => new Set<string>()));

vi.mock('../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => state.snapshot,
  getDbClient: () => ({ readLocalWorktreeReferences }),
}));

vi.mock('../recycleJournal', () => ({
  listRecycleRecords,
}));

vi.mock('../liveSessionRefs', () => ({
  loadLiveSessionPathKeys,
  hasLiveSessionReference: () => false,
}));

vi.mock('../gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitExec')>();
  return {
    ...actual,
    gitExec: vi.fn(async (args: readonly string[], cwd?: string) => {
      state.gitCalls.push({ args, cwd });
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
        return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        let releaseGate!: () => void;
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => { markEntered = resolve; });
        const hold = new Promise<void>((resolve) => { releaseGate = resolve; });
        state.listGates.push({ entered, release: releaseGate });
        markEntered();
        await hold;
        const porcelain = [
          `worktree ${state.repoPath}\0HEAD aaa\0branch refs/heads/main\0\0`,
          `worktree ${state.wtPath}\0HEAD bbb\0branch refs/heads/cindy/idle\0\0`,
        ].join('');
        return { stdout: porcelain, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }),
  };
});

import { listWorktreeStorageOverview } from '../idleWorktreeCleanup';
import * as worktreeStore from '../worktreeStore';

let root: string;

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-overview-singleflight-')));
  state.repoPath = path.join(root, 'repo');
  state.wtPath = path.join(state.repoPath, '.cindy-worktrees', 'idle');
  fs.mkdirSync(state.wtPath, { recursive: true });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  state.snapshot = { userId: 'owner-a', clientEpoch: 1 };
  state.gitCalls = [];
  state.listGates = [];
  readLocalWorktreeReferences.mockClear();
  listRecycleRecords.mockClear();
  loadLiveSessionPathKeys.mockClear();
  worktreeStore._setStoreForTests({
    get: () => ({
      s1: {
        sessionId: 's1',
        path: state.wtPath,
        baseRepo: state.repoPath,
        name: 'idle',
        branch: 'cindy/idle',
        sourceBranch: 'main',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    }),
    set: () => {},
  });
});

afterEach(() => {
  for (const gate of state.listGates) gate.release();
  worktreeStore._setStoreForTests(null);
});

async function waitForGateCount(expected: number): Promise<void> {
  for (let i = 0; i < 50 && state.listGates.length < expected; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(state.listGates.length).toBeGreaterThanOrEqual(expected);
  await state.listGates[expected - 1].entered;
}

describe('listWorktreeStorageOverview single-flight & owner isolation', () => {
  it('coalesces concurrent same-owner calls and isolates scans across owner/epoch switches', async () => {
    const first = listWorktreeStorageOverview();
    const second = listWorktreeStorageOverview();

    await waitForGateCount(1);
    // Same-owner concurrent caller joins the in-flight scan without starting a second worktree list.
    expect(state.listGates).toHaveLength(1);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(1);

    // Account / DB epoch switch starts its own isolated scan instead of borrowing owner-a's promise.
    state.snapshot = { userId: 'owner-b', clientEpoch: 2 };
    const otherOwner = listWorktreeStorageOverview();
    await waitForGateCount(2);
    expect(state.listGates).toHaveLength(2);
    expect(readLocalWorktreeReferences).toHaveBeenCalledTimes(2);

    state.listGates[0].release();
    state.listGates[1].release();

    const [r1, r2, rOther] = await Promise.all([first, second, otherOwner]);
    expect(r1).toBe(r2);
    expect(rOther).not.toBe(r1);
    expect(r1.repos).toHaveLength(1);

    // After completion, the next call starts a fresh scan (no stale caching).
    const fresh = listWorktreeStorageOverview();
    await waitForGateCount(3);
    state.listGates[2].release();
    const rFresh = await fresh;
    expect(rFresh).not.toBe(rOther);
  });
});
