import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { registerInboxHookBinding, isBoundInboxSession } from '../../hook-control/inboxBinding.js';
import Database from 'better-sqlite3';
import { providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../shared/ipc-errors.js';
import type { DbClient } from '../client/DbClient.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../archiveBusyGuard.js';
import { completeSessionsInCore, resolveInboxCompletionIntent } from '../completeSessionsCore.js';
import {
  botProfiles,
  botSessionLinks,
  orcaTeams,
  orcaWorkers,
  schedules,
  sessions,
} from '../schema.js';
import {
  queryFollowingSessionIds,
  queryVisibleOpenSessionTarget,
} from '../taskInboxViewCore.js';

describe('resolveInboxCompletionIntent', () => {
  const context = { controllerDeviceId: 'desktop' };
  const intent = { completeInbox: true };

  it('leaves ordinary metadata patches alone and returns the registered capability only for the standalone intent', () => {
    const complete = vi.fn();
    expect(resolveInboxCompletionIntent({ status: 'archived' }, null, undefined)).toBeNull();
    expect(resolveInboxCompletionIntent(intent, context, complete)).toEqual({ ...context, complete });
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...context, sharedTask: true },
    { controllerDeviceId: sharedTaskHostPeer('task', 'desktop') },
    { controllerDeviceId: providerShareHostPeer('share', 'desktop') },
  ])('rejects non-account callers before inspecting the intent or capability (%j)', source => {
    expect(() => resolveInboxCompletionIntent({ completeInbox: false }, source, undefined)).toThrow('[PERMISSION_DENIED]');
  });

  it.each([{ completeInbox: false }, { completeInbox: true, status: 'archived' }])('rejects malformed intents (%j)', patch => {
    expect(() => resolveInboxCompletionIntent(patch, context, undefined)).toThrow('[INVALID_PARAMS] Invalid inbox completion intent');
  });

  it('preserves the legacy unsupported-field response when the capability is absent', () => {
    expect(() => resolveInboxCompletionIntent(intent, context, undefined)).toThrow('[INVALID_PARAMS] field not allowed in patch-meta: completeInbox');
  });
});

describe('completeSessionsInCore + taskInboxViewCore DB queries', () => {
  let sqlite: Database.Database;
  let db: DbClient['drizzle'];

  beforeEach(() => {
    sqlite = new Database(':memory:');
    for (const table of [sessions, schedules, orcaTeams, orcaWorkers, botSessionLinks, botProfiles]) {
      sqlite.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }
    db = drizzle(sqlite) as unknown as DbClient['drizzle'];
  });

  afterEach(() => {
    sqlite.close();
  });

  function insertSession(
    id: string,
    overrides: Partial<{
      title: string;
      status: string;
      source: string;
      working_dir: string | null;
      pinned_at: number | null;
      last_activity_at: number | null;
      user_send_at: number | null;
      hidden_at: number | null;
      orca_role: string | null;
      remote_host_id: string | null;
    }> = {},
  ) {
    const now = Date.parse('2026-12-11T08:00:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO sessions (
          id, title, status, source, working_dir, pinned_at, last_activity_at, user_send_at,
          hidden_at, orca_role, remote_host_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        overrides.title ?? `Task ${id}`,
        overrides.status ?? 'active',
        overrides.source ?? 'desktop',
        overrides.working_dir ?? '/repo',
        overrides.pinned_at ?? null,
        overrides.last_activity_at ?? now,
        overrides.user_send_at ?? now - 1000,
        overrides.hidden_at ?? null,
        overrides.orca_role ?? null,
        overrides.remote_host_id ?? null,
        now - 10_000,
        now,
      );
  }

  it('returns the same active conversation to the inbox after ten completions and follow-ups', async () => {
    insertSession('conversation', { source: 'feishu', working_dir: '/repo/.cindy-worktrees/change' });
    const release = registerInboxHookBinding(id => id === 'conversation');
    const archiveSession = vi.fn(async () => ({ title: null, workingDir: '/repo' }));
    const section = async () => {
      const [row] = await db.select().from(sessions);
      expect(row).toMatchObject({ id: 'conversation', status: 'active', workingDir: '/repo/.cindy-worktrees/change' });
      return taskInboxSection({
        status: row.status, imInboxBound: isBoundInboxSession(row),
        inboxHandledAt: row.inboxHandledAt ? new Date(row.inboxHandledAt).toISOString() : null,
        lastActivityAt: new Date(row.lastActivityAt!).toISOString(),
      }, { waiting: false, running: false }, Date.now());
    };
    try {
      for (let turn = 0; turn < 10; turn++) {
        const result = await completeSessionsInCore(['conversation'], {
          db, archiveSession,
          patchInboxHandled: async (id, activity) => {
            const stamp = Date.parse(activity!);
            const changed = sqlite.prepare('UPDATE sessions SET inbox_handled_at = ? WHERE id = ? AND last_activity_at = ?')
              .run(stamp, id, stamp);
            expect(changed.changes).toBe(1);
            return { title: null, workingDir: '/repo/.cindy-worktrees/change', inboxHandledAt: activity };
          },
        });
        expect(result.changed[0]?.mode).toBe('handled');
        expect(await section()).toBe('archived');
        sqlite.prepare('UPDATE sessions SET last_activity_at = last_activity_at + 1000 WHERE id = ?').run('conversation');
        expect(await section()).toBe('inbox');
      }
      expect(archiveSession).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('keeps bound official and personal conversations while archiving disconnected and ordinary tasks', async () => {
    for (const id of ['official', 'personal', 'disconnected']) insertSession(id, { source: 'feishu' });
    insertSession('ordinary');
    insertSession('slack');
    sqlite.prepare("UPDATE sessions SET im_channel = ? WHERE id = ?").run('slack', 'slack');
    sqlite.prepare("UPDATE sessions SET feishu_open_id = ?, feishu_bot_app_id = ? WHERE id = ?")
      .run('sender', 'app', 'personal');
    const release = registerInboxHookBinding(id => id === 'official' || id === 'slack');
    try {
      const receipt = { title: null, workingDir: '/repo' };
      const result = await completeSessionsInCore(['official', 'personal', 'disconnected', 'ordinary', 'slack'], {
        db,
        patchInboxHandled: async (_id, activity) => ({ ...receipt, inboxHandledAt: activity }),
        archiveSession: async () => receipt,
      });
      expect(result.changed.map(row => row.mode)).toEqual(['handled', 'handled', 'archived', 'archived', 'handled']);
    } finally {
      release();
    }
  });

  it('marks worktree tasks handled with markSilent instead of archiving and reopens on new activity', async () => {
    insertSession('wt-task', { working_dir: '/repo/.cindy-worktrees/feat-x' });
    sqlite.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run('/repo/.cindy-worktrees/feat-x', 'wt-task');
    const archiveSession = vi.fn(async () => ({ title: null, workingDir: '/repo/.cindy-worktrees/feat-x' }));
    const handledOpts: Array<{ markSilent?: boolean } | undefined> = [];
    const result = await completeSessionsInCore(['wt-task'], {
      db,
      archiveSession,
      patchInboxHandled: async (id, activity, options) => {
        handledOpts.push(options);
        const stamp = Date.parse(activity!);
        sqlite.prepare("UPDATE sessions SET inbox_handled_at = ?, last_turn_inbox_policy = 'silent' WHERE id = ?")
          .run(stamp, id);
        return { title: 'Task wt-task', workingDir: '/repo/.cindy-worktrees/feat-x', inboxHandledAt: activity };
      },
    });
    expect(result.changed).toEqual([
      {
        sessionId: 'wt-task',
        title: 'Task wt-task',
        workingDir: '/repo/.cindy-worktrees/feat-x',
        mode: 'handled',
        inboxHandledAt: expect.any(String),
      },
    ]);
    expect(handledOpts).toEqual([{ markSilent: true }]);
    expect(archiveSession).not.toHaveBeenCalled();
    const [row] = await db.select().from(sessions);
    expect(
      taskInboxSection(
        {
          status: row!.status,
          worktreePath: row!.worktreePath,
          lastTurnInboxPolicy: row!.lastTurnInboxPolicy,
          inboxHandledAt: row!.inboxHandledAt ? new Date(row!.inboxHandledAt).toISOString() : null,
          lastActivityAt: new Date(row!.lastActivityAt!).toISOString(),
        },
        { waiting: false, running: false },
        Date.now(),
      ),
    ).toBe('archived');
  });

  it('resolves following session IDs from direct schedules and active local Orca worker schedules', async () => {
    insertSession('direct-followed');
    insertSession('lead-1', { orca_role: 'lead' });
    insertSession('worker-local', { orca_role: 'worker' });
    insertSession('worker-remote', { orca_role: 'worker' });
    insertSession('lead-remote-only', { orca_role: 'lead' });

    sqlite.prepare(`INSERT INTO orca_teams (id, lead_session_id, status) VALUES (?, ?, ?)`).run('team-1', 'lead-1', 'active');
    sqlite.prepare(`INSERT INTO orca_teams (id, lead_session_id, status) VALUES (?, ?, ?)`).run('team-2', 'lead-remote-only', 'active');
    sqlite
      .prepare(`INSERT INTO orca_workers (id, team_id, session_id, status, execution_device_id) VALUES (?, ?, ?, ?, ?)`)
      .run('w-1', 'team-1', 'worker-local', 'active', null);
    sqlite
      .prepare(`INSERT INTO orca_workers (id, team_id, session_id, status, execution_device_id) VALUES (?, ?, ?, ?, ?)`)
      .run('w-2', 'team-2', 'worker-remote', 'active', 'studio');

    sqlite
      .prepare(`INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)`)
      .run('sch-direct', 'active', 'direct-followed');
    sqlite
      .prepare(`INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)`)
      .run('sch-worker-local', 'active', 'worker-local');
    sqlite
      .prepare(`INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)`)
      .run('sch-worker-remote', 'active', 'worker-remote');
    sqlite
      .prepare(`INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)`)
      .run('sch-paused', 'paused', 'paused-session');

    const following = await queryFollowingSessionIds(db);
    expect(following.has('direct-followed')).toBe(true);
    expect(following.has('worker-local')).toBe(true);
    expect(following.has('lead-1')).toBe(true);
    expect(following.has('lead-remote-only')).toBe(false);
    expect(following.has('paused-session')).toBe(false);
  });

  it('keeps pinned and followed tasks active via inboxHandled CAS while archiving ordinary tasks', async () => {
    const activityMs = Date.parse('2026-12-11T08:00:00.000Z');
    insertSession('pinned-1', { pinned_at: activityMs - 5000, last_activity_at: activityMs });
    insertSession('followed-1', { last_activity_at: activityMs });
    insertSession('ordinary-1', { last_activity_at: activityMs });
    insertSession('already-archived', { status: 'archived' });
    sqlite.prepare(`INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)`).run('sch-1', 'active', 'followed-1');

    const patchInboxHandled = vi.fn(async (id: string) => ({
      title: `Task ${id}`,
      workingDir: '/repo',
      inboxHandledAt: '2026-12-11T08:05:00.000Z',
    }));
    const onMarkedHandled = vi.fn();
    const archiveSession = vi.fn(async (id: string) => ({ title: `Task ${id}`, workingDir: '/repo' }));

    const result = await completeSessionsInCore(
      ['pinned-1', 'followed-1', 'ordinary-1', 'already-archived'],
      {
        db,
        callerSessionId: 'pinned-1',
        patchInboxHandled,
        onMarkedHandled,
        archiveSession,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.changed).toEqual([
      {
        sessionId: 'pinned-1',
        title: 'Task pinned-1',
        workingDir: '/repo',
        mode: 'handled',
        inboxHandledAt: '2026-12-11T08:05:00.000Z',
      },
      {
        sessionId: 'followed-1',
        title: 'Task followed-1',
        workingDir: '/repo',
        mode: 'handled',
        inboxHandledAt: '2026-12-11T08:05:00.000Z',
      },
      {
        sessionId: 'ordinary-1',
        title: 'Task ordinary-1',
        workingDir: '/repo',
        mode: 'archived',
      },
      {
        sessionId: 'already-archived',
        title: 'Task already-archived',
        workingDir: '/repo',
        mode: 'archived',
      },
    ]);
    expect(patchInboxHandled).toHaveBeenCalledWith('pinned-1', '2026-12-11T08:00:00.000Z');
    expect(patchInboxHandled).toHaveBeenCalledWith('followed-1', '2026-12-11T08:00:00.000Z');
    expect(onMarkedHandled).toHaveBeenCalledTimes(2);
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith('ordinary-1');
  });

  it('rejects deleted, canonical companion, and unpinned callerSessionId up front without mutating', async () => {
    insertSession('ok-1');
    insertSession('deleted-1', { status: 'deleted' });
    insertSession('caller-ordinary');
    insertSession('canonical-bot', { source: 'bot', pinned_at: 1000 });
    sqlite
      .prepare(`INSERT INTO bot_session_links (session_id, bot_id, role) VALUES (?, ?, ?)`)
      .run('canonical-bot', 'bot-1', 'canonical');

    const patchInboxHandled = vi.fn();
    const archiveSession = vi.fn();

    await expect(
      completeSessionsInCore(['ok-1', 'deleted-1'], { db, patchInboxHandled, archiveSession }),
    ).resolves.toMatchObject({ changed: [], error: {
      sessionId: 'deleted-1', beforeWrites: true, cause: { code: 'PRECONDITION_FAILED' },
    } });

    await expect(
      completeSessionsInCore(['ok-1', 'caller-ordinary'], {
        db,
        callerSessionId: 'caller-ordinary',
        patchInboxHandled,
        archiveSession,
      }),
    ).resolves.toMatchObject({ changed: [], error: {
      sessionId: 'caller-ordinary', beforeWrites: true, cause: { code: 'PRECONDITION_FAILED' },
    } });

    await expect(
      completeSessionsInCore(['ok-1', 'canonical-bot'], { db, patchInboxHandled, archiveSession }),
    ).resolves.toMatchObject({ changed: [], error: {
      sessionId: 'canonical-bot', beforeWrites: true, cause: { code: 'PRECONDITION_FAILED' },
    } });

    expect(patchInboxHandled).not.toHaveBeenCalled();
    expect(archiveSession).not.toHaveBeenCalled();
  });

  it('does not fall back to archiving a lead when reading its worker bindings fails', async () => {
    insertSession('lead', { orca_role: 'lead' });
    insertSession('worker', { orca_role: 'worker' });
    sqlite.prepare('INSERT INTO schedules (id, status, target_session_id) VALUES (?, ?, ?)')
      .run('worker-schedule', 'active', 'worker');
    sqlite.exec('DROP TABLE orca_workers');
    const patchInboxHandled = vi.fn();
    const archiveSession = vi.fn();

    await expect(completeSessionsInCore(['lead'], { db, patchInboxHandled, archiveSession })).rejects.toThrow();
    expect(patchInboxHandled).not.toHaveBeenCalled();
    expect(archiveSession).not.toHaveBeenCalled();
  });

  it('stops batch on busy pinned task or CAS conflict and returns partial changed items', async () => {
    insertSession('pinned-1', { pinned_at: 1000 });
    insertSession('pinned-busy', { pinned_at: 1000 });
    insertSession('pinned-cas', { pinned_at: 1000 });

    const onMarkedHandled = vi.fn();
    const busyRes = await completeSessionsInCore(['pinned-1', 'pinned-busy'], {
      db,
      isBusyForArchive: (id) => id === 'pinned-busy',
      patchInboxHandled: vi.fn(async (id) => ({ title: id, workingDir: null, inboxHandledAt: '2026-12-11T08:05:00.000Z' })),
      onMarkedHandled,
      archiveSession: vi.fn(),
    });
    expect(busyRes.changed.map((c) => c.sessionId)).toEqual(['pinned-1']);
    expect(busyRes.error?.sessionId).toBe('pinned-busy');
    expect((busyRes.error?.cause as Error).message).toContain(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
    expect(onMarkedHandled).toHaveBeenCalledExactlyOnceWith('pinned-1');

    const casRes = await completeSessionsInCore(['pinned-1', 'pinned-cas'], {
      db,
      patchInboxHandled: vi.fn(async (id) => {
        if (id === 'pinned-cas') throw createIpcError('PRECONDITION_FAILED', 'Inbox activity changed before completion');
        return { title: id, workingDir: null, inboxHandledAt: '2026-12-11T08:05:00.000Z' };
      }),
      onMarkedHandled,
      archiveSession: vi.fn(),
    });
    expect(casRes.changed.map((c) => c.sessionId)).toEqual(['pinned-1']);
    expect(casRes.error?.sessionId).toBe('pinned-cas');
    expect((casRes.error?.cause as Error).message).toContain('Inbox activity changed before completion');
  });

  it('filters visible open_session targets excluding deleted, hidden, and worker sessions', async () => {
    insertSession('open-ok', { title: 'Openable' });
    insertSession('open-archived', { status: 'archived', title: 'Archived' });
    insertSession('open-deleted', { status: 'deleted' });
    insertSession('open-hidden', { hidden_at: 1000 });
    insertSession('open-worker', { orca_role: 'worker' });

    expect(await queryVisibleOpenSessionTarget(db, 'open-ok')).toMatchObject({ id: 'open-ok', title: 'Openable' });
    expect(await queryVisibleOpenSessionTarget(db, 'open-archived')).toMatchObject({ id: 'open-archived' });
    expect(await queryVisibleOpenSessionTarget(db, 'open-deleted')).toBeNull();
    expect(await queryVisibleOpenSessionTarget(db, 'open-hidden')).toBeNull();
    expect(await queryVisibleOpenSessionTarget(db, 'open-worker')).toBeNull();
  });
});
