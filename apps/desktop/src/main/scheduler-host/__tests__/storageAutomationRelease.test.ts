import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';

const h = vi.hoisted(() => ({
  captureSessionRecycleScope: vi.fn(),
  isSessionRecycleScopeCurrent: vi.fn(() => true),
  assertSessionRecycleScopeCurrent: vi.fn(),
  scheduleWorktreeRecycleAfterAutomationRelease: vi.fn(),
  withAutomationBindingWorktreeLock: vi.fn(async (_db: unknown, _id: string | null | undefined, work: () => Promise<unknown>) => work()),
  broadcastSessionPatched: vi.fn(),
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  assertSessionRecycleScopeCurrent: h.assertSessionRecycleScopeCurrent,
  broadcastSessionPatched: h.broadcastSessionPatched,
  captureSessionRecycleScope: h.captureSessionRecycleScope,
  isSessionRecycleScopeCurrent: h.isSessionRecycleScopeCurrent,
  scheduleWorktreeRecycleAfterAutomationRelease: h.scheduleWorktreeRecycleAfterAutomationRelease,
  withAutomationBindingWorktreeLock: h.withAutomationBindingWorktreeLock,
}));

import { DrizzleScheduleStorage } from '../storage.desktop';

function createSqlite() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'prompt',
      job_config TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'agent',
      script_config TEXT,
      webhook_trigger TEXT,
      pr_trigger TEXT,
      source TEXT DEFAULT 'user',
      project_config_id TEXT,
      legacy_session_fallback INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'cron',
      cron_expr TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 1,
      manual INTEGER NOT NULL DEFAULT 0,
      interval_ms INTEGER,
      agent_kind TEXT NOT NULL,
      model_agent_kind TEXT,
      model_agent_device_id TEXT,
      inherited_project_dir TEXT,
      model TEXT,
      provider_id TEXT,
      agent_device_id TEXT,
      effort TEXT,
      model_group TEXT,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      use_worktree INTEGER NOT NULL DEFAULT 0,
      target_session_id TEXT,
      persistent_session INTEGER NOT NULL DEFAULT 0,
      silent_when_idle INTEGER NOT NULL DEFAULT 0,
      pre_run_hook_command TEXT,
      pre_run_hook_timeout_ms INTEGER,
      pre_run_plugin_id TEXT,
      primary_host_key TEXT,
      pre_run_plugin_on_failure TEXT,
      skip_log_session_id TEXT,
      notify_desktop INTEGER NOT NULL DEFAULT 1,
      notify_feishu INTEGER NOT NULL DEFAULT 0,
      notify_wecom_group INTEGER NOT NULL DEFAULT 0,
      group_delivery TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      schedule_revision INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER,
      last_finished_at INTEGER,
      next_fire_at INTEGER,
      expire_at INTEGER
    );
  `);
  return { sqlite, db: drizzle(sqlite, { schema }) };
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch-1',
    scheduleRevision: 0,
    name: 'Watch PR',
    prompt: 'check',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/5 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    executionMode: 'agent',
    workspaceKind: 'project',
    workingDir: path.join(path.resolve('/repo'), '.cindy-worktrees', 'task-1'),
    useWorktree: false,
    targetSessionId: 'task-1',
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('DrizzleScheduleStorage worktree recycle trigger on automation release', () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof createSqlite>['db'];
  let storage: DrizzleScheduleStorage;
  let scope: { ownerScope: null; mediaDb: unknown };

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createSqlite();
    sqlite = created.sqlite;
    db = created.db;
    scope = { ownerScope: null, mediaDb: db };
    h.captureSessionRecycleScope.mockReturnValue(scope);
    h.isSessionRecycleScopeCurrent.mockReturnValue(true);
    h.assertSessionRecycleScopeCurrent.mockImplementation(() => {});
    h.withAutomationBindingWorktreeLock.mockImplementation(
      async (_db: unknown, _id: string | null | undefined, work: () => Promise<unknown>) => work(),
    );
    setCurrentDbClient({ drizzle: db } as unknown as DbClient, 'owner-a');
    storage = new DrizzleScheduleStorage(() => db as never);
  });

  afterEach(() => {
    clearCurrentDbClient();
    sqlite.close();
  });

  it.each([
    { label: 'paused', patch: { status: 'paused' as const } },
    { label: 'expired', patch: { status: 'expired' as const } },
    { label: 'retargeted', patch: { targetSessionId: 'task-2' } },
    { label: 'unbound', patch: { targetSessionId: undefined } },
  ])('triggers worktree recycle release when an active schedule is $label', async ({ patch }) => {
    await storage.insert(makeSchedule());
    await storage.update('sch-1', patch);
    expect(h.scheduleWorktreeRecycleAfterAutomationRelease).toHaveBeenCalledExactlyOnceWith('task-1', scope);
  });

  it('triggers worktree recycle release when an active schedule is deleted', async () => {
    await storage.insert(makeSchedule());
    await storage.delete('sch-1');
    expect(h.scheduleWorktreeRecycleAfterAutomationRelease).toHaveBeenCalledExactlyOnceWith('task-1', scope);
  });

  it('does not trigger release for unrelated updates, paused schedules, or mismatched account scopes', async () => {
    await storage.insert(makeSchedule());
    await storage.update('sch-1', { prompt: 'updated prompt', nextFireAt: 1_700_000_060_000 });
    expect(h.scheduleWorktreeRecycleAfterAutomationRelease).not.toHaveBeenCalled();

    await storage.insert(makeSchedule({ id: 'sch-paused', status: 'paused', targetSessionId: 'task-paused' }));
    await storage.delete('sch-paused');
    expect(h.scheduleWorktreeRecycleAfterAutomationRelease).not.toHaveBeenCalled();

    h.captureSessionRecycleScope.mockReturnValue({ ownerScope: null, mediaDb: {} });
    await storage.update('sch-1', { status: 'paused' });
    expect(h.scheduleWorktreeRecycleAfterAutomationRelease).not.toHaveBeenCalled();

    h.captureSessionRecycleScope.mockImplementationOnce(() => {
      throw new Error('Unexpected recycle scope failure');
    });
    await expect(storage.update('sch-1', { prompt: 'should-propagate' })).rejects.toThrow(
      'Unexpected recycle scope failure',
    );
  });

  it('triggers release outside the active write context and acquires the binding worktree lock when activating', async () => {
    const otherDb = createSqlite();
    try {
      let currentDb = db;
      const switchingStorage = new DrizzleScheduleStorage(() => currentDb as never);
      await switchingStorage.insert(makeSchedule({ id: 'sch-active', status: 'active', targetSessionId: 'task-a' }));
      expect(h.withAutomationBindingWorktreeLock).toHaveBeenCalledWith(db, 'task-a', expect.any(Function));
      h.withAutomationBindingWorktreeLock.mockClear();

      let lookupOutsideContext: Promise<Schedule | null> | null = null;
      h.scheduleWorktreeRecycleAfterAutomationRelease.mockImplementationOnce(() => {
        currentDb = otherDb.db;
        lookupOutsideContext = switchingStorage.get('sch-active');
      });
      await switchingStorage.update('sch-active', { targetSessionId: 'task-b' });
      expect(h.withAutomationBindingWorktreeLock).toHaveBeenCalledWith(db, 'task-b', expect.any(Function));
      expect(lookupOutsideContext).not.toBeNull();
      expect(await lookupOutsideContext!).toBeNull();
      expect(h.scheduleWorktreeRecycleAfterAutomationRelease).toHaveBeenCalledExactlyOnceWith('task-a', scope);
    } finally {
      otherDb.sqlite.close();
    }
  });
});
