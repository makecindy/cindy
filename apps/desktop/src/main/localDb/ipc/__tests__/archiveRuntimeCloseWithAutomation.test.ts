import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../schema.js';

const BASE_REPO = path.resolve('/repo');
const WORKTREE_PATH = path.join(BASE_REPO, '.cindy-worktrees', 'auto-wt');

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  closeSession: vi.fn(async () => undefined),
  isSessionAlive: vi.fn(() => true),
  settleTasksForSession: vi.fn(async () => undefined),
  recycleCindyMakeTask: vi.fn(async () => undefined),
  removeSessionRefs: vi.fn(async () => 0),
  removeWorktreeForSession: vi.fn(async () => true),
  worktrees: new Map<string, {
    sessionId: string;
    name: string;
    path: string;
    baseRepo: string;
    branch: string;
    sourceBranch: string;
    createdAt: string;
  }>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
}));
vi.mock('../../../maker-host/index.js', () => ({
  getMakerIfReady: () => ({
    closeSession: h.closeSession,
    isSessionAlive: h.isSessionAlive,
  }),
}));
vi.mock('../../../cindy-make/manager.js', () => ({
  cindyMakeManager: {
    settleTasksForSession: h.settleTasksForSession,
  },
}));
vi.mock('../../../cindy-make/taskManagement.js', () => ({
  recycleCindyMakeTask: h.recycleCindyMakeTask,
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeSessionRefsIfDeleted: h.removeSessionRefs,
}));
vi.mock('../../../worktree/WorktreeManager', () => ({
  removeWorktreeForSession: h.removeWorktreeForSession,
}));
vi.mock('../../../worktree/worktreeStore', () => ({
  get: (id: string) => h.worktrees.get(id) ?? null,
  getAll: () => [...h.worktrees.values()],
}));
vi.mock('../../../worktree/recycleMaintenance', () => ({
  auditRegisteredWorktrees: vi.fn(),
}));
vi.mock('../../../worktree/runtimeLeases', () => ({
  readWorktreeRuntimePaths: vi.fn(async () => new Set<string>()),
}));
vi.mock('../../../worktree/piSubagentReferences', () => ({
  readPiSubagentWorktreeReferences: vi.fn(async () => new Map<string, string[]>()),
}));

import {
  recycleSessionWorktreeForStatusChange,
  withAutomationBindingWorktreeLock,
} from '../sessions.js';
import { withWorktreeResourceLock } from '../../../worktree/resourceLock.js';

describe('archive runtime close with active bound automations', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    vi.clearAllMocks();
    h.worktrees.clear();
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'desktop',
        working_dir TEXT,
        worktree_path TEXT,
        remote_host_id TEXT
      );
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        target_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
    h.db = drizzle(sqlite, { schema });
  });

  afterEach(() => {
    sqlite.close();
  });

  it('closes Maker runtime and settles Cindy-make tasks while preserving the git worktree on archive with active automation', async () => {
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('task-wt', 'archived', 'desktop', WORKTREE_PATH, WORKTREE_PATH);
    sqlite.prepare('INSERT INTO schedules (id, target_session_id, status) VALUES (?, ?, ?)')
      .run('sch-wt', 'task-wt', 'active');
    h.worktrees.set('task-wt', {
      sessionId: 'task-wt',
      name: 'auto-wt',
      path: WORKTREE_PATH,
      baseRepo: BASE_REPO,
      branch: 'cindy/auto-wt',
      sourceBranch: 'main',
      createdAt: '2026-12-08T00:00:00Z',
    });

    await recycleSessionWorktreeForStatusChange('task-wt', 'archived', {
      ownerScope: null,
      mediaDb: h.db as never,
    });

    expect(h.settleTasksForSession).toHaveBeenCalledExactlyOnceWith('task-wt');
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith('task-wt');
    expect(h.recycleCindyMakeTask).toHaveBeenCalledOnce();
    expect(h.removeWorktreeForSession).not.toHaveBeenCalled();

    sqlite.prepare("UPDATE schedules SET status = 'paused' WHERE id = 'sch-wt'").run();
    await recycleSessionWorktreeForStatusChange('task-wt', 'archived', {
      ownerScope: null,
      mediaDb: h.db as never,
    });
    expect(h.removeWorktreeForSession).toHaveBeenCalledExactlyOnceWith('task-wt', expect.anything());
  });

  it('closes Maker runtime and settles Cindy-make tasks for an archived active-automation task without a worktree', async () => {
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('task-no-wt', 'archived', 'desktop', BASE_REPO, null);
    sqlite.prepare('INSERT INTO schedules (id, target_session_id, status) VALUES (?, ?, ?)')
      .run('sch-no-wt', 'task-no-wt', 'active');

    await recycleSessionWorktreeForStatusChange('task-no-wt', 'archived', {
      ownerScope: null,
      mediaDb: h.db as never,
    });

    expect(h.settleTasksForSession).toHaveBeenCalledExactlyOnceWith('task-no-wt');
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith('task-no-wt');
    expect(h.recycleCindyMakeTask).toHaveBeenCalledOnce();
    expect(h.removeWorktreeForSession).not.toHaveBeenCalled();
  });

  it.each(['archived', 'active'] as const)('serializes active automation binding writes against in-flight worktree resource locks on %s tasks', async (status) => {
    const taskId = `task-lock-${status}`;
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, status, 'desktop', WORKTREE_PATH, WORKTREE_PATH, null);

    const events: string[] = [];
    const lockAcquired = Promise.withResolvers<void>();
    const releaseRecycle = Promise.withResolvers<void>();

    const recycleHolder = withWorktreeResourceLock(WORKTREE_PATH, async () => {
      events.push('recycle:start');
      lockAcquired.resolve();
      await releaseRecycle.promise;
      events.push('recycle:end');
    });

    await lockAcquired.promise;
    const activation = withAutomationBindingWorktreeLock(h.db as never, taskId, async () => {
      events.push('activate:write');
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['recycle:start']);

    releaseRecycle.resolve();
    await Promise.all([recycleHolder, activation]);
    expect(events).toEqual(['recycle:start', 'recycle:end', 'activate:write']);
  });
});
