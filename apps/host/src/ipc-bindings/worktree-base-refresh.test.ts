import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { isWorktreePathBusyInHost } from '../assembly/wiring/worktrees.js';
import { gitWorktreeIpcBindings } from './git-worktree.js';
import type { HostIpcHandlerContext } from './index.js';
import type { WorktreeBaseRefreshResult, WorktreeBaseStatus } from '../../../desktop/src/shared/worktreeBaseRefresh.js';

function createContext(): HostIpcHandlerContext {
  return {
    owner: { dataOwnerId: 'demo-owner', ownerGeneration: 1 },
    signal: new AbortController().signal,
  } as HostIpcHandlerContext;
}

test('worktree:base-status and worktree:refresh-base validate against Host IPC contracts', async (t) => {
  const fakeClient = {} as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(fakeClient, 'demo-owner');
  t.after(() => clearCurrentDbClient(fakeClient));

  const staleStatus: WorktreeBaseStatus = {
    state: 'stale',
    sourceBranch: 'refs/remotes/origin/main',
    branch: 'cindy/calm-otter',
    name: 'calm-otter',
    staleBase: {
      code: 'auth',
      remote: 'origin',
      remoteBranch: 'main',
      targetRef: 'refs/remotes/origin/main',
      baseCommit: '1111111111111111111111111111111111111111',
      errorSummary: 'fatal: Authentication failed',
      recordedAt: '2026-12-28T00:00:00.000Z',
    },
  };
  const refreshedResult: WorktreeBaseRefreshResult = {
    ok: true,
    status: 'updated',
    previousCommit: '1111111111111111111111111111111111111111',
    currentCommit: '2222222222222222222222222222222222222222',
    updatedCommits: 2,
    targetRef: 'refs/remotes/origin/main',
  };

  const changedCalls: string[] = [];
  const bindings = gitWorktreeIpcBindings({
    assertWritable() {},
    profileHoldGeneration: () => 1,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    isWorktreeTurnRunning: () => false,
    onWorktreeChanged: (id) => changedCalls.push(id),
    getWorktree: () => ({
      getForSession: async (id) => (id === 'sess-1' ? {
        sessionId: 'sess-1',
        name: 'calm-otter',
        path: '/tmp/repo/.cindy-worktrees/calm-otter',
        baseRepo: '/tmp/repo',
        branch: 'cindy/calm-otter',
        sourceBranch: 'refs/remotes/origin/main',
        createdAt: '2026-12-28T00:00:00.000Z',
      } : null),
      listAll: async () => [],
      browse: {} as never,
      restoreStatus: async () => ({ state: 'no-worktree' }),
      restore: async () => ({ ok: false, reason: 'no-worktree' }),
      baseStatus: async (id) => (id === 'sess-1' ? staleStatus : { state: 'fresh' }),
      refreshBase: async (id, _owner, assertCurrent, opts) => {
        assertCurrent();
        opts?.onWorktreeChanged?.(id);
        return refreshedResult;
      },
      branchSyncStatus: async () => ({ branch: 'main', remoteOnly: false, ahead: 0, behind: 0, dirtyFiles: 0 }),
    }),
  });

  const ctx = createContext();
  const baseStatusEntry = findHostIpcEntry('worktree:base-status')!;
  const refreshBaseEntry = findHostIpcEntry('worktree:refresh-base')!;
  assert.ok(baseStatusEntry);
  assert.ok(refreshBaseEntry);

  const statusReply = await bindings['worktree:base-status'](['sess-1'], ctx);
  assert.deepEqual(statusReply, staleStatus);
  assert.equal(checkHostIpcValue(baseStatusEntry.result, statusReply), null);

  const refreshReply = await bindings['worktree:refresh-base'](['sess-1'], ctx);
  assert.deepEqual(refreshReply, refreshedResult);
  assert.equal(checkHostIpcValue(refreshBaseEntry.result, refreshReply), null);
  assert.deepEqual(changedCalls, ['sess-1']);

  const unownedReply = await bindings['worktree:refresh-base'](['sess-other'], ctx);
  assert.deepEqual(unownedReply, {
    ok: false,
    status: 'fetched-not-fast-forwarded',
    blockedReason: 'no-worktree',
  });
  assert.equal(checkHostIpcValue(refreshBaseEntry.result, unownedReply), null);
});

test('isWorktreePathBusyInHost detects running workers sharing the target worktree directory', () => {
  const wtRoot = path.resolve('/tmp/demo-repo/.cindy-worktrees/calm-otter');
  const wtNested = path.join(wtRoot, 'packages', 'app');
  const otherDir = path.resolve('/tmp/demo-repo/.cindy-worktrees/other-otter');

  const makePorts = (sessions: Array<{
    id: string;
    workDir: string;
    remoteHostId?: string | null;
    running?: boolean;
    bgCount?: number;
  }>, queueRunningIds: readonly string[] = []) => ({
    inputQueue: {
      isTurnRunning: (id: string) => queueRunningIds.includes(id),
      hasPendingQueuedWork: () => false,
    },
    agentGraph: {
      maker: {
        getSession: (id: string) => {
          const found = sessions.find((s) => s.id === id);
          return found ? { isTurnRunning: () => Boolean(found.running) } : undefined;
        },
        listActiveSessions: () => sessions.map((s) => ({
          id: s.id,
          workDir: s.workDir,
          remoteHostId: s.remoteHostId ?? null,
          isTurnRunning: () => Boolean(s.running),
          listBackgroundTasks: () => Array.from({ length: s.bgCount ?? 0 }),
        })),
      },
    },
  }) as unknown as Parameters<typeof isWorktreePathBusyInHost>[0];

  assert.equal(
    isWorktreePathBusyInHost(
      makePorts([
        { id: 'lead-1', workDir: wtRoot, running: false },
        { id: 'worker-1', workDir: wtRoot, running: true },
      ]),
      'lead-1',
      wtRoot,
    ),
    true,
  );

  assert.equal(
    isWorktreePathBusyInHost(
      makePorts([
        { id: 'lead-1', workDir: wtRoot, running: false },
        { id: 'worker-sub', workDir: wtNested, running: false, bgCount: 1 },
      ]),
      'lead-1',
      wtRoot,
    ),
    true,
  );

  assert.equal(
    isWorktreePathBusyInHost(
      makePorts([
        { id: 'lead-1', workDir: wtRoot, running: false },
        { id: 'worker-other', workDir: otherDir, running: true },
        { id: 'worker-remote', workDir: wtRoot, remoteHostId: 'ssh-1', running: true },
      ]),
      'lead-1',
      wtRoot,
    ),
    false,
  );
});
