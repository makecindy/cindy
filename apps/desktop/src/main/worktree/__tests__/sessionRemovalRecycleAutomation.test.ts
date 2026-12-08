import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../localDb/schema.js';
import type { LocalWorktreeReference } from '../../localDb/worker/worktreeReferences.js';

const BASE_REPO = path.resolve('/repo');
const WORKTREE_PATH = path.join(BASE_REPO, '.cindy-worktrees', 'task-1');

const h = vi.hoisted(() => ({
  removeWorktreeForSession: vi.fn(),
  storeGet: vi.fn(),
  storeGetAll: vi.fn(() => []),
  db: null as ReturnType<typeof drizzle> | null,
}));

vi.mock('../WorktreeManager', () => ({
  removeWorktreeForSession: h.removeWorktreeForSession,
}));
vi.mock('../worktreeStore', () => ({
  get: h.storeGet,
  getAll: h.storeGetAll,
}));
vi.mock('../recycleMaintenance', () => ({
  auditRegisteredWorktrees: vi.fn(),
}));
vi.mock('../runtimeLeases', () => ({
  readWorktreeRuntimePaths: vi.fn(async () => new Set<string>()),
}));
vi.mock('../piSubagentReferences', () => ({
  readPiSubagentWorktreeReferences: vi.fn(async () => new Map<string, string[]>()),
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
}));

import {
  hasActiveBoundAutomationForSession,
  isSessionStillRemovable,
  isSessionWorktreeStillRecyclable,
  recycleWorktreeForRemovedSession,
} from '../sessionRemovalRecycle';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from '../liveSessionRefs';

describe('sessionRemovalRecycle active automation retention', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    vi.clearAllMocks();
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'desktop',
        working_dir TEXT,
        worktree_path TEXT
      );
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        target_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
    h.db = drizzle(sqlite, { schema });
    h.storeGet.mockReturnValue({
      sessionId: 'task-1',
      name: 'task-1',
      path: WORKTREE_PATH,
      baseRepo: BASE_REPO,
      branch: 'cindy/task-1',
      sourceBranch: 'main',
      createdAt: '2026-12-08T00:00:00Z',
    });
  });

  afterEach(() => {
    sqlite.close();
  });

  it('retains archived worktree while any bound automation is active and allows recycle once paused or deleted', async () => {
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('task-1', 'archived', 'desktop', WORKTREE_PATH, WORKTREE_PATH);
    sqlite.prepare('INSERT INTO schedules (id, target_session_id, status) VALUES (?, ?, ?)')
      .run('sch-1', 'task-1', 'active');
    sqlite.prepare('INSERT INTO schedules (id, target_session_id, status) VALUES (?, ?, ?)')
      .run('sch-2', 'task-1', 'active');

    expect(await hasActiveBoundAutomationForSession('task-1', h.db as never)).toBe(true);
    expect(await isSessionStillRemovable('task-1', h.db as never)).toBe(true);
    expect(await isSessionWorktreeStillRecyclable('task-1', h.db as never)).toBe(false);
    await recycleWorktreeForRemovedSession('task-1', { db: h.db as never });
    expect(h.removeWorktreeForSession).not.toHaveBeenCalled();

    sqlite.prepare("UPDATE schedules SET status = 'paused' WHERE id = 'sch-1'").run();
    expect(await isSessionStillRemovable('task-1', h.db as never)).toBe(true);
    expect(await isSessionWorktreeStillRecyclable('task-1', h.db as never)).toBe(false);

    sqlite.prepare("UPDATE schedules SET status = 'expired' WHERE id = 'sch-2'").run();
    expect(await hasActiveBoundAutomationForSession('task-1', h.db as never)).toBe(false);
    expect(await isSessionStillRemovable('task-1', h.db as never)).toBe(true);
    expect(await isSessionWorktreeStillRecyclable('task-1', h.db as never)).toBe(true);
    await recycleWorktreeForRemovedSession('task-1', { db: h.db as never });
    expect(h.removeWorktreeForSession).toHaveBeenCalledOnce();
  });

  it('still recycles a deleted session even if an active schedule row still references it', async () => {
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('task-1', 'deleted', 'desktop', WORKTREE_PATH, WORKTREE_PATH);
    sqlite.prepare('INSERT INTO schedules (id, target_session_id, status) VALUES (?, ?, ?)')
      .run('sch-1', 'task-1', 'active');

    expect(await isSessionStillRemovable('task-1', h.db as never)).toBe(true);
    expect(await isSessionWorktreeStillRecyclable('task-1', h.db as never)).toBe(true);
    await recycleWorktreeForRemovedSession('task-1', { db: h.db as never });
    expect(h.removeWorktreeForSession).toHaveBeenCalledOnce();
  });

  it('fails closed and preserves archived worktrees when the schedule lookup errors', async () => {
    sqlite.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('task-1', 'archived', 'desktop', WORKTREE_PATH, WORKTREE_PATH);
    const brokenDb = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === schema.schedules) {
              return { limit: async () => { throw new Error('SQLITE_BUSY'); } };
            }
            return Promise.resolve([{ status: 'archived', source: 'desktop' }]);
          },
        }),
      }),
    };

    expect(await hasActiveBoundAutomationForSession('task-1', brokenDb as never)).toBe(true);
    expect(await isSessionStillRemovable('task-1', brokenDb as never)).toBe(true);
    expect(await isSessionWorktreeStillRecyclable('task-1', brokenDb as never)).toBe(false);
  });

  it('distinguishes deletion retention from restore occupancy for shared archived active-automation tasks', async () => {
    const sharedRefs: LocalWorktreeReference[] = [
      {
        id: 'owner-a',
        status: 'archived',
        source: 'desktop',
        workingDir: WORKTREE_PATH,
        worktreePath: WORKTREE_PATH,
        hasActiveAutomation: true,
        currentDatabase: true,
      },
      {
        id: 'sharer-b',
        status: 'archived',
        source: 'desktop',
        workingDir: WORKTREE_PATH,
        worktreePath: WORKTREE_PATH,
        hasActiveAutomation: true,
        currentDatabase: true,
      },
    ];
    const target = { path: WORKTREE_PATH };

    const retentionKeys = await loadLiveSessionPathKeys({
      excludeSessionId: 'owner-a',
      preloadedReferences: sharedRefs,
    });
    expect(hasLiveSessionReference(target, retentionKeys)).toBe(true);

    const restoreKeys = await loadLiveSessionPathKeys({
      excludeSessionId: 'owner-a',
      preloadedReferences: sharedRefs,
      mode: 'restore-occupancy',
    });
    expect(hasLiveSessionReference(target, restoreKeys)).toBe(false);

    const restoreKeysWithActivePeer = await loadLiveSessionPathKeys({
      excludeSessionId: 'owner-a',
      preloadedReferences: [
        ...sharedRefs,
        {
          id: 'active-c',
          status: 'active',
          source: 'desktop',
          workingDir: WORKTREE_PATH,
          worktreePath: WORKTREE_PATH,
          hasActiveAutomation: false,
          currentDatabase: true,
        },
      ],
      mode: 'restore-occupancy',
    });
    expect(hasLiveSessionReference(target, restoreKeysWithActivePeer)).toBe(true);
  });
});
