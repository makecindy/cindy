import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
const h = vi.hoisted(() => ({
  busy: false, pending: false, action: 0, used: false, dirty: false,
  row: {} as Record<string, unknown>, query: vi.fn(), patch: vi.fn(), flushSnapshots: vi.fn(),
  isWorktreeDirty: vi.fn(), owner: {}, live: new Map<string, Session>(),
}));
vi.mock('../../localDb/agentInputQueueSnapshots', () => ({
  awaitAgentInputQueueSnapshotPersistence: h.flushSnapshots,
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({ queryOne: h.query }),
  getCurrentDbClientSnapshot: () => h.owner,
}));
vi.mock('../../localDb/ipc/sessions', () => ({ patchSessionMetaInDb: h.patch }));
vi.mock('../../localDb/sessionRouteLock', () => ({ withSessionRouteLock: async (_id: string, fn: () => unknown) => fn() }));
vi.mock('../../worktree/dirty.js', () => ({
  isWorktreeDirty: (...args: unknown[]) => h.isWorktreeDirty(...args),
}));
vi.mock('../../maker-ipc/register.js', () => ({
  getSchedulerTargetLiveSession: (id: string) => h.live.get(id),
  getSessionLastUserActionAt: () => h.action,
  hasPendingSchedulerTargetInput: () => h.pending,
  isSchedulerTargetSessionBusy: () => h.busy,
}));
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator.js';
import { pendingTurnEndSnapshot, trackTurnEndSnapshot } from '../../git-snapshot/turnEndSnapshot.js';
import { trackPendingPrPublishFallback } from '../../cindy-brain/prPublishFallback.js';
import { operationCheckpoint } from '../../utils/operationBudget.js';
import {
  archiveQuietScheduledTarget,
  archiveQuietSilentTask,
  deleteUnusedScheduledTask,
  setInflightScheduledRunProbe,
} from '../quietRunArchive.desktop';
beforeEach(() => {
  h.busy = false; h.pending = false; h.action = 0; h.used = false; h.dirty = false;
  h.owner = {};
  h.live.clear();
  h.row = { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null };
  setInflightScheduledRunProbe(null);
  h.isWorktreeDirty.mockReset().mockImplementation(async () => h.dirty);
  h.query.mockReset().mockImplementation(async (sql: string, [id]: unknown[]) => {
    if (sql.includes('active_turn_started_at IS NOT NULL')) return h.used ? { hit: 1 } : null;
    return sql.includes('FROM sessions s') ? { ...h.row, id } : null;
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

it('keeps a quiet Lead open until the team and its active workers have ended', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
      CREATE TABLE orca_workers (team_id TEXT, session_id TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT);
      INSERT INTO orca_teams VALUES ('team', 'lead', 'active');
      INSERT INTO orca_workers VALUES ('team', 'worker');
      INSERT INTO sessions VALUES ('worker', 'active');
    `);
    const queryCandidate = h.query.getMockImplementation()!;
    h.query.mockImplementation(async (sql: string, params: string[]) => {
      if (sql.includes('orca_teams')) return db.prepare(sql).get(...params) ?? null;
      return queryCandidate(sql, params);
    });

    const attempt = { afterCollaboration: false, isCurrent: () => true, finish: vi.fn() };
    await archiveQuietSilentTask('lead', 1000, null, undefined, attempt);

    expect(h.patch).not.toHaveBeenCalled();
    expect(attempt.finish).toHaveBeenLastCalledWith('collaboration');

    db.exec("UPDATE orca_teams SET status = 'completed'");
    await archiveQuietSilentTask('lead', 1000, null, undefined, attempt);
    expect(h.patch).not.toHaveBeenCalled();
    expect(attempt.finish.mock.calls).toEqual([['collaboration'], ['collaboration']]);

    db.exec("UPDATE sessions SET status = 'archived'");
    await archiveQuietSilentTask('lead', 1000, null, undefined, attempt);
    expect(h.patch).toHaveBeenCalledOnce();
    expect(attempt.finish).toHaveBeenLastCalledWith('archived');

    db.exec("UPDATE orca_teams SET status = 'active'; DELETE FROM orca_workers");
    h.patch.mockClear();
    await archiveQuietSilentTask('lead', 1000);
    expect(h.patch).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it.each(['read failure', 'owner change'])('keeps a quiet task open after a collaboration %s', async reason => {
  const queryCandidate = h.query.getMockImplementation()!;
  h.query.mockImplementation(async (sql: string, params: string[]) => {
    if (!sql.includes('orca_teams')) return queryCandidate(sql, params);
    if (reason === 'read failure') throw new Error('Collaboration data not available');
    h.owner = {};
    return null;
  });

  if (reason === 'owner change') {
    await expect(archiveQuietSilentTask('lead', 1000)).rejects.toThrow('Task owner changed');
  } else {
    await archiveQuietSilentTask('lead', 1000);
  }
  expect(h.patch).not.toHaveBeenCalled();
});

it('recognizes a stored Host Worker report only on a previously deferred attempt', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT, completed_at INTEGER);
      CREATE TABLE orca_workers (team_id TEXT, session_id TEXT, created_at INTEGER);
      CREATE TABLE sessions (id TEXT, status TEXT);
      INSERT INTO orca_teams VALUES ('team', 'lead', 'completed', 1600);
      INSERT INTO orca_workers VALUES ('team', 'worker', 1100);
      INSERT INTO sessions VALUES ('worker', 'archived');
    `);
    const addMessage = db.prepare('INSERT INTO messages VALUES (\'lead\', ?, ?, NULL, ?)');
    addMessage.run('user', 1500, JSON.stringify({ origin: { kind: 'orca', senderSessionId: 'worker' } }));
    const queryCandidate = h.query.getMockImplementation()!;
    h.query.mockImplementation(async (sql: string, params: string[]) =>
      sql.includes('FROM messages') || sql.includes('SELECT 1 FROM orca_teams')
        ? db.prepare(sql).get(...params) ?? null
        : queryCandidate(sql, params));

    const attempt = { afterCollaboration: false, isCurrent: () => true, finish: vi.fn() };
    await archiveQuietSilentTask('lead', 1000, null, undefined, attempt);
    expect(h.patch).not.toHaveBeenCalled();

    const retry = { ...attempt, afterCollaboration: true };
    await archiveQuietSilentTask('lead', 1000, null, undefined, retry);
    expect(h.patch).toHaveBeenCalledOnce();

    h.patch.mockClear();
    addMessage.run('user', 1700, JSON.stringify({ origin: { kind: 'orca', senderSessionId: 'worker' } }));
    await archiveQuietSilentTask('lead', 1000, null, undefined, retry);
    expect(h.patch).not.toHaveBeenCalled();

    db.exec('DELETE FROM messages WHERE created_at = 1700');
    addMessage.run('user', 1500, JSON.stringify({ origin: { kind: 'orca', senderSessionId: 'unrelated' } }));
    await archiveQuietSilentTask('lead', 1000, null, undefined, retry);
    expect(h.patch).not.toHaveBeenCalled();

    db.exec("DELETE FROM messages WHERE json_extract(agent_meta, '$.origin.senderSessionId') = 'unrelated'");
    addMessage.run('ask_user', 1500, JSON.stringify({ origin: { kind: 'orca', senderSessionId: 'worker' } }));
    await archiveQuietSilentTask('lead', 1000, null, undefined, retry);
    expect(h.patch).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it.each(['dirty', 'read failure', 'owner activity', 'in-flight run', 'superseded attempt', 'takeover before write'])(
  'cannot confirm a collaboration deferral on %s',
  async reason => {
    h.row.worktreePath = '/repo/.cindy-worktrees/w1';
    h.dirty = reason === 'dirty';
    if (reason === 'in-flight run') setInflightScheduledRunProbe(() => true);
    let current = true;
    const attempt = { afterCollaboration: false, isCurrent: () => current, finish: vi.fn() };
    const queryCandidate = h.query.getMockImplementation()!;
    h.query.mockImplementation(async (sql: string, params: string[]) => {
      if (!sql.includes('orca_teams')) return queryCandidate(sql, params);
      if (reason === 'read failure') throw new Error('Could not read collaboration');
      if (reason === 'owner activity') h.action = 1001;
      if (reason === 'superseded attempt') current = false;
      return reason === 'takeover before write' ? null : { hit: 1 };
    });
    let wrote = false;
    h.patch.mockImplementationOnce(async (_id, _patch, options) => {
      current = false;
      options.beforeWrite();
      wrote = true;
    });
    await archiveQuietSilentTask('lead', 1000, null, undefined, attempt);
    expect(attempt.finish).not.toHaveBeenCalled();
    expect(wrote).toBe(false);
  },
);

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

it('waits for pending turn-end PR publish fallback before archiving and keeps tasks with active bound schedules open', async () => {
  const fallback = Promise.withResolvers<void>();
  trackPendingPrPublishFallback('pr-task', fallback.promise);

  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at INTEGER,
        last_activity_at INTEGER,
        user_send_at INTEGER,
        created_at INTEGER,
        pinned_at INTEGER,
        snoozed_until INTEGER,
        snoozed_at INTEGER,
        hidden_at INTEGER,
        source TEXT,
        working_dir TEXT,
        worktree_path TEXT,
        remote_host_id TEXT,
        agent_device_id TEXT,
        orca_role TEXT,
        orca_remote_lead TEXT,
        active_turn_started_at INTEGER,
        last_turn_ended_at INTEGER,
        im_channel TEXT
      );
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        target_session_id TEXT,
        status TEXT NOT NULL,
        pr_trigger TEXT
      );
      CREATE INDEX idx_schedules_target_session ON schedules(target_session_id);
      CREATE TABLE session_goals (session_id TEXT, status TEXT);
      CREATE TABLE shared_task_events (
        shared_task_id TEXT, session_id TEXT, revision INTEGER,
        kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER
      );
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
      CREATE TABLE im_bindings (target_session_id TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT, completed_at INTEGER);
      CREATE TABLE orca_workers (team_id TEXT, session_id TEXT, created_at INTEGER);
      INSERT INTO sessions (id, status, created_at, source, worktree_path)
      VALUES ('pr-task', 'active', 500, 'desktop', '/repo/.cindy-worktrees/upbeat-euclid');
    `);

    const candidatePlan = db.prepare(
      `EXPLAIN QUERY PLAN SELECT EXISTS(SELECT 1 FROM schedules a WHERE a.target_session_id = s.id AND a.status = 'active') AS automation
       FROM sessions s WHERE s.id = ?`,
    ).all('pr-task') as Array<{ detail: string }>;
    expect(candidatePlan.some((row) => row.detail.includes('idx_schedules_target_session'))).toBe(true);

    h.query.mockImplementation(async (sql: string, params: unknown[]) => db.prepare(sql).get(...params) ?? null);

    const archiving = archiveQuietSilentTask('pr-task', 1000, null);
    await settleTurnEndWork();
    expect(h.patch).not.toHaveBeenCalled();

    db.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?)').run(
      'sched-pr-1',
      'pr-task',
      'active',
      JSON.stringify({ url: 'https://github.com/xd/xd-games/pull/2377', change: 'any' }),
    );
    fallback.resolve();
    await archiving;
    expect(h.patch).not.toHaveBeenCalled();

    db.prepare("UPDATE schedules SET status = 'paused' WHERE id = 'sched-pr-1'").run();
    db.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?)').run(
      'sched-oneshot-1',
      'pr-task',
      'active',
      null,
    );
    await archiveQuietSilentTask('pr-task', 1000, null);
    expect(h.patch).not.toHaveBeenCalled();

    db.prepare("UPDATE schedules SET status = 'expired' WHERE id = 'sched-oneshot-1'").run();
    await archiveQuietSilentTask('pr-task', 1000, null);
    expect(h.patch).toHaveBeenCalledOnce();
  } finally {
    db.close();
  }
});

it('re-archives a restored bound target with its original archivedAt even when an active pr_trigger schedule is bound', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at INTEGER,
        last_activity_at INTEGER,
        user_send_at INTEGER,
        created_at INTEGER,
        pinned_at INTEGER,
        snoozed_until INTEGER,
        snoozed_at INTEGER,
        hidden_at INTEGER,
        source TEXT,
        working_dir TEXT,
        worktree_path TEXT,
        remote_host_id TEXT,
        agent_device_id TEXT,
        orca_role TEXT,
        orca_remote_lead TEXT,
        active_turn_started_at INTEGER,
        last_turn_ended_at INTEGER,
        im_channel TEXT
      );
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        target_session_id TEXT,
        status TEXT NOT NULL,
        pr_trigger TEXT
      );
      CREATE TABLE session_goals (session_id TEXT, status TEXT);
      CREATE TABLE shared_task_events (
        shared_task_id TEXT, session_id TEXT, revision INTEGER,
        kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER
      );
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
      CREATE TABLE im_bindings (target_session_id TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT, completed_at INTEGER);
      CREATE TABLE orca_workers (team_id TEXT, session_id TEXT, created_at INTEGER);
      INSERT INTO sessions (id, status, created_at, source, worktree_path)
      VALUES ('pr-bound-restored', 'active', 500, 'desktop', '/repo/.cindy-worktrees/pr-bound');
      INSERT INTO schedules VALUES (
        'sched-pr-bound',
        'pr-bound-restored',
        'active',
        '{"url":"https://github.com/makecindy/cindy/pull/28604","change":"any"}'
      );
    `);

    h.query.mockImplementation(async (sql: string, params: unknown[]) => db.prepare(sql).get(...params) ?? null);

    await archiveQuietScheduledTarget('pr-bound-restored', 1000, 500);
    expect(h.patch).toHaveBeenCalledExactlyOnceWith(
      'pr-bound-restored',
      { status: 'archived' },
      expect.objectContaining({ routeLockHeld: true, archivedAt: 500 }),
    );
  } finally {
    db.close();
  }
});
