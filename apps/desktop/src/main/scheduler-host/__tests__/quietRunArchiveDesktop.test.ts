import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  busy: false, pending: false, action: 0, used: false, dirty: false,
  row: {} as Record<string, unknown>, query: vi.fn(), patch: vi.fn(), flushSnapshots: vi.fn(),
  isWorktreeDirty: vi.fn(), routeLock: vi.fn(),
}));
vi.mock('../../localDb/agentInputQueueSnapshots', () => ({
  awaitAgentInputQueueSnapshotPersistence: h.flushSnapshots,
}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => ({ queryOne: h.query }) }));
vi.mock('../../localDb/ipc/sessions', () => ({ patchSessionMetaInDb: h.patch }));
vi.mock('../../localDb/sessionRouteLock', () => ({
  withSessionRouteLock: (id: string, fn: () => unknown, signal?: AbortSignal, getStage?: () => string | undefined) =>
    h.routeLock(id, fn, signal, getStage),
}));
vi.mock('../../worktree/dirty.js', () => ({
  isWorktreeDirty: (...args: unknown[]) => h.isWorktreeDirty(...args),
}));
vi.mock('../../maker-ipc/register.js', () => ({
  getSessionLastUserActionAt: () => h.action,
  hasPendingSchedulerTargetInput: () => h.pending,
  isSchedulerTargetSessionBusy: () => h.busy,
}));
import { archiveQuietScheduledTarget, archiveQuietSilentTask, deleteUnusedScheduledTask } from '../quietRunArchive.desktop';
beforeEach(() => {
  h.busy = false; h.pending = false; h.action = 0; h.used = false; h.dirty = false;
  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  h.isWorktreeDirty.mockReset().mockImplementation(async () => h.dirty);
  h.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('active_turn_started_at IS NOT NULL')) return h.used ? { hit: 1 } : null;
    return sql.includes('FROM sessions s') ? h.row : null;
  });
  h.flushSnapshots.mockReset().mockResolvedValue(undefined);
  h.routeLock.mockReset().mockImplementation(async (_id: string, fn: () => unknown) => fn());
  h.patch.mockReset().mockImplementation(async (_id, _patch, options) => options.beforeWrite());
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

it('skips settlement, snapshot flush, and route lock when target is already archived, and labels lock stage when active', async () => {
  h.row = { status: 'archived', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  await archiveQuietScheduledTarget('already-archived', 1000, 500);
  expect(h.flushSnapshots).not.toHaveBeenCalled();
  expect(h.routeLock).not.toHaveBeenCalled();
  expect(h.patch).not.toHaveBeenCalled();

  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  await archiveQuietScheduledTarget('active-task', 1000, 500);
  expect(h.routeLock).toHaveBeenCalledOnce();
  const getStage = h.routeLock.mock.calls[0]?.[3] as (() => string | undefined) | undefined;
  expect(getStage?.()).toBe('scheduler:quiet-run-archive:commit');
});

it('fences archiveQuietScheduledTarget with caller assertOwner under route lock and beforeWrite', async () => {
  let ownerCurrent = true;
  const assertOwner = () => {
    if (!ownerCurrent) throw new Error('Account switched');
  };
  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  let wrote = false;
  h.patch.mockImplementationOnce(async (_id, _patch, options) => {
    ownerCurrent = false;
    options.beforeWrite();
    wrote = true;
  });
  await expect(archiveQuietScheduledTarget('active-task', 1000, 500, assertOwner)).rejects.toThrow('Account switched');
  expect(wrote).toBe(false);
});
