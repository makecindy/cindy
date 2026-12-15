import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindHookWorktree } from '../bindHookWorktree.js';
import { queryRoot } from '../projectAccess.js';

let sqlite: Database.Database;
let snapshot: { client: { drizzle: ReturnType<typeof drizzle> } };
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => snapshot,
}));

describe('project query promotion', () => {
  beforeEach(() => {
    sqlite = new Database(':memory:');
    snapshot = { client: { drizzle: drizzle(sqlite) } };
    sqlite.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, project_dir TEXT,
      remote_host_id TEXT, worktree_path TEXT, sdk_session_id TEXT, updated_at INTEGER, status TEXT);
      INSERT INTO sessions VALUES ('a','/scratch','/project',NULL,NULL,'old',0,'active');`);
  });
  afterEach(() => sqlite.close());

  const promote = (check: () => void = () => {}) =>
    bindHookWorktree('a', '/scratch', '/project', '/checkout', check);
  const promoteAsync = (authorize: () => Promise<void>) =>
    bindHookWorktree('a', '/scratch', '/project', '/checkout', () => {}, { authorize });
  const read = () => sqlite.prepare('SELECT * FROM sessions').get();

  it('moves both path fields exactly once, keeping the project and dropping the prior runtime id', async () => {
    await promote();
    expect(read()).toMatchObject({ working_dir: '/checkout', worktree_path: '/checkout', project_dir: '/project', sdk_session_id: null });
    await expect(promote()).rejects.toThrow();
  });

  it.each(["status = 'archived'", "working_dir = '/moved'", "worktree_path = '/attached'",
    "project_dir = '/other'", "remote_host_id = 'host'"])('rejects concurrent change %s', async set => {
    sqlite.exec('UPDATE sessions SET ' + set);
    const previous = read();
    await expect(promote()).rejects.toThrow();
    expect(read()).toEqual(previous);
  });

  it('does not touch the row when the dispatch scope expired', async () => {
    await expect(promote(() => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
    await expect(promoteAsync(async () => { throw new Error('expired'); })).rejects.toThrow('expired');
    expect(read()).toMatchObject({ working_dir: '/scratch', sdk_session_id: 'old' });
  });

  it('refuses a replacement snapshot queued by the final authorization check', async () => {
    const previous = read();
    const replacement = { client: { drizzle: drizzle(sqlite) } };
    await expect(promoteAsync(async () => {
      queueMicrotask(() => { snapshot = replacement; });
    })).rejects.toThrow('Project account changed');
    expect(snapshot).toBe(replacement);
    expect(read()).toEqual(previous);
  });

  it('only routes a query scratch directory back to its registered project', () => {
    const row = { workingDir: '/dialogue/2026-12-12/a', projectDir: '/project', workspaceKind: 'project' };
    expect(queryRoot('a', row)).toBe('/project');
    for (const patch of [{ worktreePath: '/attached' }, { source: 'bot' }, { workspaceKind: 'dialogue' },
      { workingDir: '/other/a' }, { workingDir: '/dialogue/2026-12-12/b' }]) {
      expect(queryRoot('a', { ...row, ...patch })).toBeUndefined();
    }
  });
});
