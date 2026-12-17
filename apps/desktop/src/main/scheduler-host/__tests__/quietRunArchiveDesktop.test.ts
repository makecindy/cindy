import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
const h = vi.hoisted(() => ({
  busy: false, pending: false, action: 0, used: false, dirty: false,
  row: {} as Record<string, unknown>, query: vi.fn(), patch: vi.fn(), flushSnapshots: vi.fn(),
  isWorktreeDirty: vi.fn(), live: new Map<string, unknown>(),
}));
vi.mock('../../localDb/agentInputQueueSnapshots', () => ({
  awaitAgentInputQueueSnapshotPersistence: h.flushSnapshots,
}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => ({ queryOne: h.query }) }));
vi.mock('../../localDb/ipc/sessions', () => ({ patchSessionMetaInDb: h.patch }));
vi.mock('../../localDb/sessionRouteLock', () => ({ withSessionRouteLock: async (_id: string, fn: () => unknown) => fn() }));
vi.mock('../../worktree/dirty.js', () => ({
  isWorktreeDirty: (...args: unknown[]) => h.isWorktreeDirty(...args),
}));
vi.mock('../../maker-host/index.js', () => ({
  getMakerIfReady: () => ({ getSession: (id: string) => h.live.get(id) }),
}));
vi.mock('../../maker-ipc/register.js', () => ({
  getSessionLastUserActionAt: () => h.action,
  hasPendingSchedulerTargetInput: () => h.pending,
  isSchedulerTargetSessionBusy: () => h.busy,
}));
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator.js';
import { pendingTurnEndSnapshot, trackTurnEndSnapshot } from '../../git-snapshot/turnEndSnapshot.js';
import { operationCheckpoint } from '../../utils/operationBudget.js';
import {
  archiveQuietScheduledTarget,
  archiveQuietSilentTask,
  deleteUnusedScheduledTask,
  setInflightScheduledRunProbe,
} from '../quietRunArchive.desktop';
beforeEach(() => {
  h.busy = false; h.pending = false; h.action = 0; h.used = false; h.dirty = false;
  h.live.clear();
  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  setInflightScheduledRunProbe(null);
  h.isWorktreeDirty.mockReset().mockImplementation(async () => h.dirty);
  h.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('active_turn_started_at IS NOT NULL')) return h.used ? { hit: 1 } : null;
    return sql.includes('FROM sessions s') ? h.row : null;
  });
  h.flushSnapshots.mockReset().mockResolvedValue(undefined);
  h.patch.mockReset().mockImplementation(async (_id, _patch, options) => options.beforeWrite());
});
afterEach(() => {
  setInflightScheduledRunProbe(null);
  vi.useRealTimers();
});

const settleTurnEndWork = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
};

async function startQuietTurnEndSavepoint(snapshotTimeoutMs?: number) {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const git = new GitSnapshotCoordinator({
    snapshotTimeoutMs,
    readAutoSnapshotEnabled: () => true,
    getSessionContext: async () => ({ agentKind: 'claude-code', workingDir: process.cwd() }),
    detectRepoRoot: async dir => dir,
    createShadowSavepoint: async (_repo, input) => {
      const after = input.meta?.kind === 'after-edit';
      if (after) {
        entered.resolve();
        await gate.promise;
        operationCheckpoint();
      }
      events.push(after ? 'savepoint:after' : 'savepoint:baseline');
      return { commit: after ? 'after' : 'baseline', tree: 'tree', includedFiles: [], skippedFiles: [], skippedFingerprints: [] };
    },
    createShadowMarker: async () => 'marker',
    logger: log,
  });
  const session = { id: 'task' } as unknown as Session;
  h.live.set('task', session);
  await git.onTurnStart('task');
  const turnEnd = git.onTurnEnd('task', session, 1);
  await entered.promise;
  h.patch.mockImplementation(async (id: string, _patch, options) => {
    options.beforeWrite();
    events.push('archive');
    h.live.delete(id);
    git.onSessionClosed(id);
  });
  return { gate, events, log, session, turnEnd };
}

it.each([
  ['archiveQuietScheduledTarget', archiveQuietScheduledTarget],
  ['archiveQuietSilentTask', archiveQuietSilentTask],
] as const)('%s lets the quiet round finish its turn-end savepoint before archiving closes the runtime', async (_name, archive) => {
  const turn = await startQuietTurnEndSavepoint();
  const archiving = archive('task', 1000, null, 'run-quiet');
  await settleTurnEndWork();
  expect(h.patch).not.toHaveBeenCalled();

  turn.gate.resolve();
  await archiving;
  await turn.turnEnd;
  expect(turn.events).toEqual(['savepoint:baseline', 'savepoint:after', 'archive']);
  expect(turn.log.warn).not.toHaveBeenCalled();
});

it.each(['action', 'busy', 'pending', 'scheduled-run'] as const)(
  'keeps the task open when a %s arrives while the quiet savepoint settles', async key => {
    const turn = await startQuietTurnEndSavepoint();
    const archiving = archiveQuietScheduledTarget('task', 1000, null, 'run-quiet');
    await settleTurnEndWork();
    if (key === 'action') h.action = 1001;
    else if (key === 'busy') h.busy = true;
    else if (key === 'pending') h.pending = true;
    else setInflightScheduledRunProbe((id, excludeRunId) => id === 'task' && excludeRunId !== 'run-next');

    turn.gate.resolve();
    await archiving;
    await turn.turnEnd;
    expect(h.patch).not.toHaveBeenCalled();
    expect(turn.events).toEqual(['savepoint:baseline', 'savepoint:after']);
    expect(turn.log.warn).not.toHaveBeenCalled();
  },
);

it('keeps the task open when a newer turn-end savepoint starts before the archive commits', async () => {
  const turn = await startQuietTurnEndSavepoint();
  const next = new AbortController();
  let release: (() => void) | undefined;
  h.patch.mockImplementationOnce(async (_id: string, _patch, options) => {
    release = trackTurnEndSnapshot(turn.session, 2, next.signal);
    options.beforeWrite();
    turn.events.push('archive');
  });
  const archiving = archiveQuietScheduledTarget('task', 1000, null, 'run-quiet');
  turn.gate.resolve();
  await archiving;
  await turn.turnEnd;
  expect(h.patch).toHaveBeenCalledOnce();
  expect(turn.events).toEqual(['savepoint:baseline', 'savepoint:after']);
  release?.();
  expect(pendingTurnEndSnapshot(turn.session)).toBeUndefined();
});

it('archives once the turn-end savepoint budget expires and leaves no tracker or timer behind', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const turn = await startQuietTurnEndSavepoint(8_000);
  const archiving = archiveQuietScheduledTarget('task', 1000, null, 'run-quiet');
  await vi.advanceTimersByTimeAsync(7_999);
  expect(h.patch).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  await archiving;
  expect(h.patch).toHaveBeenCalledOnce();
  expect(turn.events).toEqual(['savepoint:baseline', 'archive']);
  expect(pendingTurnEndSnapshot(turn.session)).toBeUndefined();
  turn.gate.resolve();
  await turn.turnEnd;
  expect(vi.getTimerCount()).toBe(0);
});
it('archives an untouched task but preserves explicit snooze, pins and queued input', async () => {
  await archiveQuietScheduledTarget('task', 1000, 500);
  expect(h.patch).toHaveBeenCalledWith(
    'task',
    { status: 'archived' },
    expect.objectContaining({ archivedAt: 500 }),
  );
  h.patch.mockClear();
  await archiveQuietScheduledTarget('task', 1000, null);
  expect(h.patch).toHaveBeenCalledWith(
    'task',
    { status: 'archived' },
    expect.objectContaining({ archivedAt: null }),
  );
  for (const row of [{ snoozedAt: 1000 }, { pinnedAt: 1001 }, { queued: 1 }]) {
    h.patch.mockClear(); Object.assign(h.row, { snoozedAt: null, pinnedAt: null, queued: 0 }, row);
    await archiveQuietScheduledTarget('task', 1000);
    expect(h.patch).not.toHaveBeenCalled();
  }
});
it.each(['busy', 'pending', 'action'] as const)('rejects a new %s after asynchronous preparation', async key => {
  let wrote = false;
  h.patch.mockImplementationOnce(async (_id, _patch, options) => {
    if (key === 'action') h.action = 1001; else h[key] = true;
    options.beforeWrite(); wrote = true;
  });
  await archiveQuietScheduledTarget('task', 1000);
  expect(wrote).toBe(false);
});
it('deletes an untouched unused per-round session with unusedOnly and skips used or racing tasks', async () => {
  await deleteUnusedScheduledTask('orphan', 1000);
  expect(h.patch).toHaveBeenCalledWith(
    'orphan',
    { status: 'deleted' },
    expect.objectContaining({ routeLockHeld: true, unusedOnly: true }),
  );

  h.patch.mockClear();
  h.used = true;
  await deleteUnusedScheduledTask('orphan', 1000);
  expect(h.patch).not.toHaveBeenCalled();
  h.used = false;

  for (const row of [{ snoozedAt: 1000 }, { pinnedAt: 1001 }, { queued: 1 }]) {
    h.patch.mockClear(); Object.assign(h.row, { snoozedAt: null, pinnedAt: null, queued: 0 }, row);
    await deleteUnusedScheduledTask('orphan', 1000);
    expect(h.patch).not.toHaveBeenCalled();
  }

  h.patch.mockClear();
  h.row = { status: 'active', pinnedAt: null, queued: 1, snoozedAt: null };
  h.flushSnapshots.mockImplementationOnce(async () => { h.row.queued = 0; });
  await deleteUnusedScheduledTask('orphan', 1000);
  expect(h.flushSnapshots).toHaveBeenCalledWith('orphan');
  expect(h.patch).toHaveBeenCalledWith(
    'orphan',
    { status: 'deleted' },
    expect.objectContaining({ routeLockHeld: true, unusedOnly: true }),
  );

  Object.assign(h.row, { snoozedAt: null, pinnedAt: null, queued: 0 });
  h.patch.mockRejectedValueOnce(Object.assign(new Error('Task is no longer unused'), { code: 'PRECONDITION_FAILED' }));
  await expect(deleteUnusedScheduledTask('orphan', 1000)).resolves.toBeUndefined();
});
it.each(['busy', 'pending', 'action'] as const)('skips deleteUnusedScheduledTask when %s arrives before commit', async key => {
  let wrote = false;
  h.patch.mockImplementationOnce(async (_id, _patch, options) => {
    if (key === 'action') h.action = 1001; else h[key] = true;
    options.beforeWrite(); wrote = true;
  });
  await deleteUnusedScheduledTask('orphan', 1000);
  expect(wrote).toBe(false);
});

it('archiveQuietSilentTask archives clean tasks, excludes silentInput from owner-message SQL, and keeps dirty worktrees open', async () => {
  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: '/repo/.cindy-worktrees/w1' };
  h.dirty = false;
  await archiveQuietSilentTask('silent-task', 1000, null);
  expect(h.isWorktreeDirty).toHaveBeenCalledWith('/repo/.cindy-worktrees/w1');
  expect(h.patch).toHaveBeenCalledWith(
    'silent-task',
    { status: 'archived' },
    expect.objectContaining({ archivedAt: null }),
  );
  const ownerMessageSql = h.query.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes("role = 'user'"))?.[0] as string;
  expect(ownerMessageSql).toContain("$.silentInput");

  h.patch.mockClear();
  h.dirty = true;
  await archiveQuietSilentTask('silent-task', 1000, null);
  expect(h.patch).not.toHaveBeenCalled();

  h.isWorktreeDirty.mockRejectedValueOnce(new Error('git failed'));
  await archiveQuietSilentTask('silent-task', 1000, null);
  expect(h.patch).not.toHaveBeenCalled();
});

it('skips quiet archival and unused cleanup when another scheduled run is in-flight for the task', async () => {
  const inflight = new Set<string>(['run-active']);
  setInflightScheduledRunProbe((sessionId, excludeRunId) =>
    sessionId === 'task' && [...inflight].some(runId => runId !== excludeRunId),
  );

  h.busy = true;
  await archiveQuietSilentTask('task', 1000, null);
  expect(h.patch).not.toHaveBeenCalled();

  h.busy = false;
  await archiveQuietScheduledTarget('task', 1000, null, 'run-other');
  expect(h.patch).not.toHaveBeenCalled();

  await deleteUnusedScheduledTask('task', 1000, 'run-other');
  expect(h.patch).not.toHaveBeenCalled();

  await archiveQuietScheduledTarget('task', 1000, 500, 'run-active');
  expect(h.patch).toHaveBeenCalledWith(
    'task',
    { status: 'archived' },
    expect.objectContaining({ archivedAt: 500 }),
  );

  h.patch.mockClear();
  inflight.clear();
  let wrote = false;
  h.patch.mockImplementationOnce(async (_id, _patch, options) => {
    inflight.add('run-raced');
    options.beforeWrite();
    wrote = true;
  });
  await archiveQuietSilentTask('task', 1000, null);
  expect(wrote).toBe(false);
});
